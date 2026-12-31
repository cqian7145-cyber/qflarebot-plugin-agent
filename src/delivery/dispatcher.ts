/**
 * Persistent QQ Delivery Engine / Outbox (resolves F-10).
 *
 * Guarantees:
 * - Deterministic idempotency key per part: `${runId}:${scene}:${targetId}:${partIndex}`
 * - Execution and delivery are completely decoupled: delivery retries use saved
 *   content in `{delivery_outbox}` and NEVER re-invoke the LLM.
 * - Lease-based claiming prevents concurrent cron ticks from double-sending.
 * - Explicit failure classification:
 *   - QQ API confirms `ok: true` -> `DELIVERED` (with `messageId` receipt)
 *   - Explicit non-retryable rejection (permission denied / invalid target) -> `FAILED` (stop retrying)
 *   - Explicit retryable error before acceptance (429 / 5xx) -> `FAILED` with exponential backoff
 *   - Thrown timeout / network error / expired lease during `DELIVERING` -> `UNKNOWN`
 *     (DO NOT blindly auto-retry when external outcome is uncertain!)
 */
import type { Logger, PluginDB } from '@qqbot/sdk'
import type { DeliveryOutboxRow, TaskDeliveryFormat } from '../automation/types.js'
import type { ReplyScene } from '../types.js'
import { splitDeliveryContent } from './chunk.js'

export interface OutboxSendResult {
  ok: boolean
  messageId?: string
  error?: string
  /** Optional explicit hint from adapter whether error occurred before acceptance. */
  retryable?: boolean
}

export type OutboxSender = (target: {
  scene: ReplyScene
  id: string
  format: TaskDeliveryFormat
  content: string
  idempotencyKey: string
}) => Promise<OutboxSendResult>

const NON_RETRYABLE_PATTERNS =
  /permission|forbidden|unauthorized|not allowed|invalid.*id|openid|blocked|403|401|400|no proactive|quota exceeded/i

const UNKNOWN_OUTCOME_PATTERNS =
  /timeout|timed out|abort|econnreset|socket hang up|network error|fetch failed/i

function isNonRetryableError(message: string): boolean {
  return NON_RETRYABLE_PATTERNS.test(message)
}

/**
 * Any exception thrown mid-send leaves external QQ acceptance ambiguous,
 * so classify conservatively as UNKNOWN (never blindly auto-retry).
 */
function isAmbiguousOutcomeError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error)
  return UNKNOWN_OUTCOME_PATTERNS.test(msg) || Boolean(msg)
}

export async function enqueueDeliveryParts(
  db: PluginDB,
  input: {
    runId: string
    taskId: string
    scene: ReplyScene
    targetId: string
    format: TaskDeliveryFormat
    content: string
    maxAttempts?: number
  },
): Promise<DeliveryOutboxRow[]> {
  const parts = splitDeliveryContent(input.content)
  if (!parts.length) return []

  const now = Date.now()
  const maxAttempts = Math.max(1, Math.min(5, Math.trunc(input.maxAttempts ?? 3)))

  // D1 batch is atomic: a crash cannot expose an incomplete set of chunks.
  await db.batch(parts.map((part, index) => ({
    sql: `INSERT OR IGNORE INTO {delivery_outbox}
         (idempotency_key, run_id, task_id, channel, scene, target_id, format, part_index,
          content, status, attempts, max_attempts, next_retry_at, created_at, updated_at)
       VALUES (?, ?, ?, 'qq', ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?, ?, ?)`,
    params: [
      `${input.runId}:${input.scene}:${input.targetId}:${index}`,
      input.runId, input.taskId, input.scene, input.targetId, input.format,
      index, part, maxAttempts, now, now, now,
    ],
  })))

  return db.all<DeliveryOutboxRow>(
    `SELECT * FROM {delivery_outbox} WHERE run_id = ? ORDER BY part_index ASC`,
    input.runId,
  )
}

export async function listOutboxForRun(db: PluginDB, runId: string): Promise<DeliveryOutboxRow[]> {
  return db.all<DeliveryOutboxRow>(
    `SELECT * FROM {delivery_outbox} WHERE run_id = ? ORDER BY part_index ASC`,
    runId,
  )
}

export async function listDueOutboxItems(
  db: PluginDB,
  now: number,
  limit = 10,
): Promise<DeliveryOutboxRow[]> {
  return db.all<DeliveryOutboxRow>(
    `SELECT * FROM {delivery_outbox}
     AS item
     WHERE item.status IN ('PENDING', 'FAILED')
       AND item.attempts < item.max_attempts
       AND item.next_retry_at IS NOT NULL
       AND item.next_retry_at <= ?
       AND NOT EXISTS (
         SELECT 1 FROM {delivery_outbox} AS prior
         WHERE prior.run_id = item.run_id AND prior.part_index < item.part_index
           AND prior.status != 'DELIVERED'
       )
     ORDER BY item.next_retry_at ASC, item.part_index ASC
     LIMIT ?`,
    now,
    Math.max(1, Math.min(50, Math.trunc(limit))),
  )
}

/**
 * Recover stale DELIVERING leases as UNKNOWN (never blindly auto-retry).
 */
export async function recoverStaleOutboxLeases(
  db: PluginDB,
  now: number,
  limit = 25,
): Promise<number> {
  const stale = await db.all<{ idempotency_key: string; run_id: string }>(
    `SELECT idempotency_key, run_id FROM {delivery_outbox}
     WHERE status = 'DELIVERING' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?
     LIMIT ?`,
    now,
    limit,
  )
  let updated = 0
  for (const row of stale) {
    const res = await db.run(
      `UPDATE {delivery_outbox}
       SET status = 'UNKNOWN', lease_owner = NULL, lease_expires_at = NULL,
           next_retry_at = NULL,
           error_message = COALESCE(error_message, '投递租约过期，外部请求结果未知，请核验后人工决定是否重投。'),
           updated_at = ?
       WHERE idempotency_key = ? AND status = 'DELIVERING' AND lease_expires_at < ?`,
      now,
      row.idempotency_key,
      now,
    )
    updated += res.changes
    if (res.changes > 0) await syncRunStatusFromOutbox(db, row.run_id, now)
  }
  return updated
}

async function claimOutboxItem(
  db: PluginDB,
  item: DeliveryOutboxRow,
  workerId: string,
  now: number,
  leaseMs = 60_000,
): Promise<boolean> {
  const res = await db.run(
    `UPDATE {delivery_outbox}
     SET status = 'DELIVERING',
         attempts = attempts + 1,
         lease_owner = ?,
         lease_expires_at = ?,
         updated_at = ?
     WHERE idempotency_key = ?
       AND status IN ('PENDING', 'FAILED')
       AND attempts < max_attempts
       AND attempts = ?
       AND next_retry_at IS NOT NULL AND next_retry_at <= ?
       AND NOT EXISTS (
         SELECT 1 FROM {delivery_outbox} AS prior
         WHERE prior.run_id = ? AND prior.part_index < ?
           AND prior.status != 'DELIVERED'
       )`,
    workerId,
    now + leaseMs,
    now,
    item.idempotency_key,
    item.attempts,
    now,
    item.run_id,
    item.part_index,
  )
  return res.changes > 0
}

export interface RunDeliverySummary {
  runId: string
  status: 'DELIVERED' | 'DELIVERY_FAILED' | 'DELIVERY_UNKNOWN' | 'DELIVERING'
  deliveredParts: number
  failedParts: number
  unknownParts: number
  totalParts: number
  lastMessageId?: string
  errorMessage?: string
}

export async function summarizeRunDelivery(
  db: PluginDB,
  runId: string,
): Promise<RunDeliverySummary> {
  const items = await listOutboxForRun(db, runId)
  const delivered = items.filter((i) => i.status === 'DELIVERED')
  const failed = items.filter((i) => i.status === 'FAILED')
  const unknown = items.filter((i) => i.status === 'UNKNOWN')
  const active = items.filter((i) => i.status === 'PENDING' || i.status === 'DELIVERING')

  const lastMessageId = [...delivered].reverse().find((i) => i.message_id)?.message_id ?? undefined
  const errorMessage =
    unknown[0]?.error_message ?? failed[0]?.error_message ?? undefined

  let status: RunDeliverySummary['status']
  if (items.length > 0 && delivered.length === items.length) {
    status = 'DELIVERED'
  } else if (unknown.length > 0) {
    status = 'DELIVERY_UNKNOWN'
  } else if (failed.length > 0) {
    // Later PENDING chunks are blocked by the failed earlier chunk; do not
    // report a permanently blocked run as DELIVERING forever.
    status = 'DELIVERY_FAILED'
  } else if (active.length > 0) {
    status = 'DELIVERING'
  } else {
    status = 'DELIVERY_FAILED'
  }

  return {
    runId,
    status,
    deliveredParts: delivered.length,
    failedParts: failed.length,
    unknownParts: unknown.length,
    totalParts: items.length,
    ...(lastMessageId ? { lastMessageId } : {}),
    ...(errorMessage ? { errorMessage } : {}),
  }
}

async function syncRunStatusFromOutbox(
  db: PluginDB,
  runId: string,
  now: number,
): Promise<RunDeliverySummary> {
  const summary = await summarizeRunDelivery(db, runId)
  const runStatus =
    summary.status === 'DELIVERED'
      ? 'DELIVERED'
      : summary.status === 'DELIVERY_UNKNOWN'
        ? 'DELIVERY_UNKNOWN'
        : summary.status === 'DELIVERING'
          ? 'DELIVERING'
          : 'DELIVERY_FAILED'

  const items = await listOutboxForRun(db, runId)
  const totalAttempts = items.reduce((sum, i) => sum + i.attempts, 0)

  await db.run(
    `UPDATE {schedule_runs}
     SET status = ?,
         delivery_attempts = ?,
         last_message_id = COALESCE(?, last_message_id),
         error_message = ?,
         delivered_at = CASE WHEN ? = 'DELIVERED' THEN COALESCE(delivered_at, ?) ELSE delivered_at END,
         updated_at = ?
     WHERE id = ?`,
    runStatus,
    totalAttempts,
    summary.lastMessageId ?? null,
    summary.status === 'DELIVERED' ? null : (summary.errorMessage ?? null),
    runStatus,
    now,
    now,
    runId,
  )

  if (items[0]) {
    const taskId = items[0].task_id
    if (runStatus === 'DELIVERED') {
      await db.run(
        `UPDATE {schedules}
         SET last_delivery_at = ?, consecutive_failures = 0, last_error = NULL, updated_at = ?
         WHERE id = ?`,
        now,
        now,
        taskId,
      )
    } else if (runStatus === 'DELIVERY_FAILED' || runStatus === 'DELIVERY_UNKNOWN') {
      await db.run(
        `UPDATE {schedules}
         SET consecutive_failures = consecutive_failures + 1,
             last_error = ?,
             updated_at = ?
         WHERE id = ?`,
        summary.errorMessage ?? runStatus,
        now,
        taskId,
      )
    }
  }

  return summary
}

/**
 * Deliver a single claimed outbox item and persist the exact receipt/outcome.
 */
export async function deliverOutboxItem(
  db: PluginDB,
  item: DeliveryOutboxRow,
  sender: OutboxSender,
  workerId: string,
  logger: Logger,
): Promise<'DELIVERED' | 'FAILED' | 'UNKNOWN' | 'SKIPPED'> {
  const now = Date.now()
  const claimed = await claimOutboxItem(db, item, workerId, now)
  if (!claimed) return 'SKIPPED'

  try {
    const result = await sender({
      scene: item.scene,
      id: item.target_id,
      format: item.format,
      content: item.content,
      idempotencyKey: item.idempotency_key,
    })

    const finishedAt = Date.now()
    if (result.ok) {
      await db.run(
        `UPDATE {delivery_outbox}
         SET status = 'DELIVERED',
             message_id = ?,
             error_message = NULL,
             next_retry_at = NULL,
             lease_owner = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE idempotency_key = ?`,
        result.messageId ?? null,
        finishedAt,
        item.idempotency_key,
      )
      await syncRunStatusFromOutbox(db, item.run_id, finishedAt)
      return 'DELIVERED'
    }

    const errText = result.error ?? 'QQ API 返回发送失败'
    const ambiguous = result.retryable !== true && UNKNOWN_OUTCOME_PATTERNS.test(errText)
    const canRetry =
      !ambiguous && result.retryable !== false &&
      !isNonRetryableError(errText) &&
      item.attempts + 1 < item.max_attempts
    const backoffMs = Math.min(30 * 60_000, 60_000 * Math.pow(2, item.attempts))
    await db.run(
      `UPDATE {delivery_outbox}
       SET status = ?,
           error_message = ?,
           next_retry_at = ?,
           lease_owner = NULL,
           lease_expires_at = NULL,
           updated_at = ?
       WHERE idempotency_key = ?`,
      ambiguous ? 'UNKNOWN' : 'FAILED',
      errText.slice(0, 500),
      canRetry ? finishedAt + backoffMs : null,
      finishedAt,
      item.idempotency_key,
    )
    logger.warn('定时任务 Outbox 投递失败', {
      runId: item.run_id,
      taskId: item.task_id,
      target: `${item.scene}:${item.target_id}`,
      canRetry,
      error: errText,
    })
    await syncRunStatusFromOutbox(db, item.run_id, finishedAt)
    return ambiguous ? 'UNKNOWN' : 'FAILED'
  } catch (error) {
    const finishedAt = Date.now()
    const errText = error instanceof Error ? error.message : String(error)
    // Network/timeout exception during send leaves external outcome uncertain: mark UNKNOWN, NO blind retry!
    const ambiguous = isAmbiguousOutcomeError(error)
    await db.run(
      `UPDATE {delivery_outbox}
       SET status = ?,
           error_message = ?,
           next_retry_at = NULL,
           lease_owner = NULL,
           lease_expires_at = NULL,
           updated_at = ?
       WHERE idempotency_key = ?`,
      ambiguous ? 'UNKNOWN' : 'FAILED',
      errText.slice(0, 500),
      finishedAt,
      item.idempotency_key,
    )
    logger.warn('定时任务 Outbox 投递结果未知，已停止自动重试', {
      runId: item.run_id,
      taskId: item.task_id,
      target: `${item.scene}:${item.target_id}`,
      error: errText,
    })
    await syncRunStatusFromOutbox(db, item.run_id, finishedAt)
    return ambiguous ? 'UNKNOWN' : 'FAILED'
  }
}

export async function deliverRunOutbox(
  db: PluginDB,
  runId: string,
  sender: OutboxSender,
  workerId: string,
  logger: Logger,
): Promise<RunDeliverySummary> {
  const items = await listOutboxForRun(db, runId)
  for (const item of items) {
    if (item.status === 'DELIVERED') continue
    if (item.status === 'UNKNOWN' || item.status === 'DELIVERING') break
    if (item.next_retry_at === null || item.next_retry_at > Date.now()) break
    const outcome = await deliverOutboxItem(db, item, sender, workerId, logger)
    // Stop sending later parts immediately if an earlier part failed/unknown
    if (outcome !== 'DELIVERED') break
  }
  return summarizeRunDelivery(db, runId)
}

/**
 * Re-queue delivery for an already-generated run WITHOUT re-invoking the LLM.
 * By default refuses to re-send UNKNOWN items unless `allowUnknown === true`
 * (explicit operator confirmation after verifying the group didn't receive it).
 */
export async function requeueRunDelivery(
  db: PluginDB,
  runId: string,
  options?: { allowUnknown?: boolean },
): Promise<{ requeued: number; blockedUnknown: number }> {
  const items = await listOutboxForRun(db, runId)
  const now = Date.now()
  let requeued = 0
  let blockedUnknown = 0

  for (const item of items) {
    if (item.status === 'DELIVERED' || item.status === 'DELIVERING') continue
    if (item.status === 'UNKNOWN' && !options?.allowUnknown) {
      blockedUnknown += 1
      continue
    }
    const res = await db.run(
      `UPDATE {delivery_outbox}
       SET status = 'PENDING',
           attempts = 0,
           next_retry_at = ?,
           lease_owner = NULL,
           lease_expires_at = NULL,
           updated_at = ?
       WHERE idempotency_key = ? AND status = ?`,
      now,
      now,
      item.idempotency_key,
      item.status,
    )
    requeued += res.changes
  }

  if (requeued > 0) {
    await db.run(
      `UPDATE {schedule_runs} SET status = 'GENERATED', updated_at = ? WHERE id = ?`,
      now,
      runId,
    )
  }

  return { requeued, blockedUnknown }
}
