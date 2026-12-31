/**
 * Structured Scheduled Task store & Run Ledger (Automation Center V2.0).
 *
 * Stores tasks in the existing `{schedules}` table (zero breaking migration) and
 * tracks execution + delivery separately in `{schedule_runs}` and `{delivery_outbox}`.
 */
import type { PluginDB } from '@qqbot/sdk'
import type { ReplyScene } from '../types.js'
import type { ScheduleRow } from '../store/d1.js'
import { isValidTimeZone } from '../tools/time.js'
import { nextCronRunAt, validateCronExpression } from './cron.js'
import type {
  ScheduledTaskRecord,
  ScheduleRunRow,
  TaskAuthoritySnapshot,
  TaskDeliveryConfig,
  TaskDeliveryFormat,
  TaskRunStatus,
} from './types.js'

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return (JSON.parse(raw) ?? fallback) as T
  } catch {
    return fallback
  }
}

export function isStructuredDeliveryTask(row: ScheduleRow): boolean {
  const delivery = safeJsonParse<Partial<TaskDeliveryConfig>>(row.delivery_json, {})
  return Boolean(delivery.targetId)
}

export function toScheduledTaskRecord(row: ScheduleRow): ScheduledTaskRecord {
  const rawAuthority = safeJsonParse<Partial<TaskAuthoritySnapshot>>(row.authority_json, {})
  const authority: TaskAuthoritySnapshot | null =
    rawAuthority.creatorId && rawAuthority.creatorRole
      ? {
          creatorId: rawAuthority.creatorId,
          creatorRole: rawAuthority.creatorRole,
          grantedCapabilities: Array.isArray(rawAuthority.grantedCapabilities)
            ? rawAuthority.grantedCapabilities
            : [],
          targetScope: rawAuthority.targetScope ?? `${row.scene}:${row.target_id}`,
          policyVersion: rawAuthority.policyVersion ?? 1,
          createdAt: rawAuthority.createdAt ?? row.created_at,
        }
      : null

  const rawDelivery = safeJsonParse<Partial<TaskDeliveryConfig>>(row.delivery_json, {})
  const delivery: TaskDeliveryConfig | null =
    rawDelivery.targetId
      ? {
          enabled: rawDelivery.enabled !== false,
          channel: 'qq',
          scene: (rawDelivery.scene ?? row.scene) as ReplyScene,
          targetId: rawDelivery.targetId,
          format: rawDelivery.format === 'text' ? 'text' : 'markdown',
          retryLimit:
            typeof rawDelivery.retryLimit === 'number' && Number.isFinite(rawDelivery.retryLimit)
              ? Math.max(1, Math.min(5, Math.trunc(rawDelivery.retryLimit)))
              : 3,
        }
      : null

  const allowedTools = safeJsonParse<string[]>(row.allowed_tools_json, [])
  const skills = safeJsonParse<string[]>(row.skills_json, [])

  return {
    id: row.id,
    name: row.name?.trim() || '',
    conversation: row.conversation,
    scene: row.scene,
    targetId: row.target_id,
    prompt: row.prompt,
    dueAt: row.due_at,
    repeatSeconds: row.repeat_seconds,
    cronExpr: row.cron_expr?.trim() || null,
    timezone: row.timezone?.trim() || 'Asia/Shanghai',
    model: row.model?.trim() || null,
    allowedTools: Array.isArray(allowedTools) ? allowedTools : [],
    skills: Array.isArray(skills) ? skills : [],
    timeoutMs: typeof row.timeout_ms === 'number' && row.timeout_ms > 0 ? row.timeout_ms : 25_000,
    authority,
    delivery,
    status: row.status,
    enabled: row.enabled !== 0 && row.status === 'active',
    createdBy: row.created_by,
    createdAt: row.created_at,
    lastRunAt: row.last_run_at,
    lastSuccessAt: row.last_success_at ?? null,
    lastDeliveryAt: row.last_delivery_at ?? null,
    consecutiveFailures: row.consecutive_failures ?? 0,
    lastError: row.last_error ?? null,
    updatedAt: row.updated_at || row.created_at,
  }
}

export interface CreateStructuredTaskInput {
  id?: string
  name?: string
  conversation: string
  scene: ReplyScene
  targetId: string
  prompt: string
  dueAt?: number
  repeatSeconds?: number | null
  cronExpr?: string | null
  timezone?: string
  model?: string | null
  allowedTools?: string[]
  skills?: string[]
  timeoutMs?: number
  authority: TaskAuthoritySnapshot
  delivery?: {
    enabled: boolean
    scene: ReplyScene
    targetId: string
    format?: TaskDeliveryFormat
    retryLimit?: number
  } | null
  createdBy: string
  enabled?: boolean
}

export async function createStructuredTask(
  db: PluginDB,
  input: CreateStructuredTaskInput,
): Promise<ScheduledTaskRecord> {
  const prompt = input.prompt.trim()
  if (!prompt) throw new Error('任务 prompt 不能为空')

  const timezone = input.timezone?.trim() || 'Asia/Shanghai'
  if (!isValidTimeZone(timezone)) {
    throw new Error(`不支持的时区：${timezone}`)
  }

  const cronExpr = input.cronExpr?.trim() || null
  let dueAt = input.dueAt
  if (cronExpr) {
    const err = validateCronExpression(cronExpr)
    if (err) throw new Error(err)
    const next = nextCronRunAt(cronExpr, Date.now(), timezone)
    if (next === null) throw new Error(`Cron 表达式在未来 4 年内没有可执行时间：${cronExpr}`)
    dueAt = dueAt ?? next
  }
  if (typeof dueAt !== 'number' || !Number.isFinite(dueAt)) {
    throw new Error('必须提供有效的 dueAt 或 cron 表达式')
  }

  const repeatSeconds =
    !cronExpr && typeof input.repeatSeconds === 'number' && Number.isInteger(input.repeatSeconds) && input.repeatSeconds >= 60
      ? input.repeatSeconds
      : null

  const delivery: TaskDeliveryConfig | null = input.delivery
    ? {
        enabled: input.delivery.enabled,
        channel: 'qq',
        scene: input.delivery.scene,
        targetId: input.delivery.targetId.trim(),
        format: input.delivery.format === 'text' ? 'text' : 'markdown',
        retryLimit: Math.max(1, Math.min(5, Math.trunc(input.delivery.retryLimit ?? 3))),
      }
    : null
  if (delivery?.enabled && !delivery.targetId) {
    throw new Error('启用自动投递时必须填写有效的 targetId（如 QQ group_openid）')
  }

  const id = input.id?.trim() || crypto.randomUUID()
  const now = Date.now()
  const enabled = input.enabled !== false ? 1 : 0
  const status = enabled ? 'active' : 'paused'
  const timeoutMs = Math.max(5_000, Math.min(50_000, Math.trunc(input.timeoutMs ?? 25_000)))

  await db.run(
    `INSERT INTO {schedules}
       (id, conversation, scene, target_id, prompt, due_at, repeat_seconds, status, created_by, created_at,
        name, cron_expr, timezone, model, allowed_tools_json, skills_json, timeout_ms,
        authority_json, delivery_json, enabled, consecutive_failures, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    id,
    input.conversation,
    input.scene,
    input.targetId,
    prompt,
    dueAt,
    repeatSeconds,
    status,
    input.createdBy,
    now,
    (input.name ?? '').trim().slice(0, 120),
    cronExpr,
    timezone,
    input.model?.trim() || null,
    JSON.stringify(input.allowedTools ?? []),
    JSON.stringify(input.skills ?? []),
    timeoutMs,
    JSON.stringify(input.authority),
    JSON.stringify(delivery ?? {}),
    enabled,
    now,
  )

  const created = await getTaskById(db, id)
  if (!created) throw new Error('定时任务创建后读取失败')
  return created
}

export async function getTaskById(db: PluginDB, id: string): Promise<ScheduledTaskRecord | null> {
  const row = await db.first<ScheduleRow>(`SELECT * FROM {schedules} WHERE id = ? LIMIT 1`, id)
  return row ? toScheduledTaskRecord(row) : null
}

export async function listTasks(
  db: PluginDB,
  options?: { includePaused?: boolean; includeCancelled?: boolean; limit?: number },
): Promise<ScheduledTaskRecord[]> {
  const statuses = ['active']
  if (options?.includePaused !== false) statuses.push('paused')
  if (options?.includeCancelled) statuses.push('cancelled', 'done')
  const placeholders = statuses.map(() => '?').join(', ')
  const limit = Math.max(1, Math.min(100, Math.trunc(options?.limit ?? 50)))
  const rows = await db.all<ScheduleRow>(
    `SELECT * FROM {schedules}
     WHERE status IN (${placeholders})
     ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, due_at ASC
     LIMIT ?`,
    ...statuses,
    limit,
  )
  return rows.map(toScheduledTaskRecord)
}

export interface UpdateStructuredTaskPatch {
  name?: string
  prompt?: string
  cronExpr?: string | null
  timezone?: string
  dueAt?: number
  repeatSeconds?: number | null
  model?: string | null
  allowedTools?: string[]
  skills?: string[]
  timeoutMs?: number
  delivery?: TaskDeliveryConfig | null
  authority?: TaskAuthoritySnapshot
  enabled?: boolean
}

export async function updateStructuredTask(
  db: PluginDB,
  id: string,
  patch: UpdateStructuredTaskPatch,
): Promise<ScheduledTaskRecord | null> {
  const existing = await getTaskById(db, id)
  if (!existing) return null

  const timezone = patch.timezone !== undefined ? patch.timezone.trim() : existing.timezone
  if (!isValidTimeZone(timezone)) throw new Error(`不支持的时区：${timezone}`)

  const cronExpr = patch.cronExpr !== undefined ? (patch.cronExpr?.trim() || null) : existing.cronExpr
  if (cronExpr) {
    const err = validateCronExpression(cronExpr)
    if (err) throw new Error(err)
  }

  let dueAt = patch.dueAt !== undefined ? patch.dueAt : existing.dueAt
  if ((patch.cronExpr !== undefined || patch.timezone !== undefined || (patch.enabled === true && !existing.enabled)) && cronExpr && patch.dueAt === undefined) {
    const next = nextCronRunAt(cronExpr, Date.now(), timezone)
    if (next === null) throw new Error(`Cron 表达式在未来 4 年内没有可执行时间：${cronExpr}`)
    dueAt = next
  }

  if (!Number.isFinite(dueAt)) throw new Error('必须提供有效的 dueAt')
  if (patch.prompt !== undefined && !patch.prompt.trim()) throw new Error('任务 prompt 不能为空')
  const enabled = patch.enabled !== undefined ? patch.enabled : existing.enabled
  const status =
    existing.status === 'cancelled'
      ? 'cancelled'
      : enabled
        ? 'active'
        : 'paused'

  const delivery = patch.delivery !== undefined ? patch.delivery : existing.delivery
  const authority = patch.authority !== undefined ? patch.authority : existing.authority
  const now = Date.now()

  await db.run(
    `UPDATE {schedules}
     SET name = ?, prompt = ?, cron_expr = ?, timezone = ?, due_at = ?, repeat_seconds = ?,
         model = ?, allowed_tools_json = ?, skills_json = ?, timeout_ms = ?,
         delivery_json = ?, authority_json = ?, enabled = ?, status = ?, updated_at = ?
     WHERE id = ?`,
    (patch.name !== undefined ? patch.name : existing.name).trim().slice(0, 120),
    (patch.prompt !== undefined ? patch.prompt : existing.prompt).trim(),
    cronExpr,
    timezone,
    dueAt,
    cronExpr ? null : (patch.repeatSeconds !== undefined ? patch.repeatSeconds : existing.repeatSeconds),
    patch.model !== undefined ? (patch.model?.trim() || null) : existing.model,
    JSON.stringify(patch.allowedTools ?? existing.allowedTools),
    JSON.stringify(patch.skills ?? existing.skills),
    patch.timeoutMs !== undefined ? Math.max(5_000, Math.min(50_000, Math.trunc(patch.timeoutMs))) : existing.timeoutMs,
    JSON.stringify(delivery ?? {}),
    JSON.stringify(authority ?? {}),
    enabled ? 1 : 0,
    status,
    now,
    id,
  )

  return getTaskById(db, id)
}

export async function setTaskEnabled(
  db: PluginDB,
  id: string,
  enabled: boolean,
  reason?: string,
): Promise<boolean> {
  const now = Date.now()
  const res = await db.run(
    `UPDATE {schedules}
     SET enabled = ?,
         status = ?,
         last_error = CASE WHEN ? IS NOT NULL THEN ? ELSE last_error END,
         updated_at = ?
     WHERE id = ? AND status IN ('active', 'paused')`,
    enabled ? 1 : 0,
    enabled ? 'active' : 'paused',
    reason ?? null,
    reason ?? null,
    now,
    id,
  )
  return res.changes > 0
}

export async function cancelTaskById(db: PluginDB, id: string): Promise<boolean> {
  const res = await db.run(
    `UPDATE {schedules}
     SET status = 'cancelled', enabled = 0, updated_at = ?
     WHERE id = ? AND status IN ('active', 'paused')`,
    Date.now(),
    id,
  )
  return res.changes > 0
}

/**
 * Create a unique task run keyed by `(taskId, scheduledAt)` to prevent duplicate execution.
 */
export async function claimScheduleRun(
  db: PluginDB,
  taskId: string,
  scheduledAt: number,
): Promise<{ created: boolean; run: ScheduleRunRow }> {
  const id = crypto.randomUUID()
  const key = `${taskId}:${scheduledAt}`
  const now = Date.now()
  const res = await db.run(
    `INSERT OR IGNORE INTO {schedule_runs}
       (id, task_id, scheduled_at, idempotency_key, status, delivery_attempts, updated_at)
     VALUES (?, ?, ?, ?, 'QUEUED', 0, ?)`,
    id,
    taskId,
    scheduledAt,
    key,
    now,
  )
  const run = await db.first<ScheduleRunRow>(
    `SELECT * FROM {schedule_runs} WHERE idempotency_key = ? LIMIT 1`,
    key,
  )
  if (!run) throw new Error('创建定时任务运行记录失败')
  return { created: res.changes > 0, run }
}

export async function updateScheduleRun(
  db: PluginDB,
  runId: string,
  patch: {
    status: TaskRunStatus
    generatedContent?: string
    errorMessage?: string | null
    authorityCheck?: unknown
    startedAt?: number
    generatedAt?: number
    deliveredAt?: number
    lastMessageId?: string
  },
): Promise<void> {
  const now = Date.now()
  await db.run(
    `UPDATE {schedule_runs}
     SET status = ?,
         generated_content = COALESCE(?, generated_content),
         error_message = ?,
         authority_check_json = COALESCE(?, authority_check_json),
         started_at = COALESCE(?, started_at),
         generated_at = COALESCE(?, generated_at),
         delivered_at = COALESCE(?, delivered_at),
         last_message_id = COALESCE(?, last_message_id),
         updated_at = ?
     WHERE id = ?`,
    patch.status,
    patch.generatedContent ?? null,
    patch.errorMessage ?? null,
    patch.authorityCheck ? JSON.stringify(patch.authorityCheck) : null,
    patch.startedAt ?? null,
    patch.generatedAt ?? null,
    patch.deliveredAt ?? null,
    patch.lastMessageId ?? null,
    now,
    runId,
  )
}

export async function getScheduleRunById(
  db: PluginDB,
  runId: string,
): Promise<ScheduleRunRow | null> {
  return db.first<ScheduleRunRow>(
    `SELECT * FROM {schedule_runs} WHERE id = ? LIMIT 1`,
    runId,
  )
}

export async function listScheduleRuns(
  db: PluginDB,
  taskId: string,
  limit = 20,
): Promise<ScheduleRunRow[]> {
  return db.all<ScheduleRunRow>(
    `SELECT * FROM {schedule_runs}
     WHERE task_id = ?
     ORDER BY scheduled_at DESC
     LIMIT ?`,
    taskId,
    Math.max(1, Math.min(100, Math.trunc(limit))),
  )
}
