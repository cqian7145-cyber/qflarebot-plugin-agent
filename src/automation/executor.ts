/**
 * Decoupled Scheduled Task Executor (resolves F-08, F-09, F-10).
 *
 * Execution flow:
 *   1. Deduplicate via `UNIQUE(task_id, scheduled_at)` run ledger
 *   2. Re-verify creator's CURRENT authority & target scope (fail closed if revoked!)
 *   3. Run Agent loop purely to research & generate content (NO dependency on model
 *      remembering to call `owner.send_group_message`!)
 *   4. Persist generated content & mark run `GENERATED`
 *   5. Enqueue message chunks into `{delivery_outbox}` with deterministic idempotency keys
 *   6. Invoke Delivery Engine to send to the structured destination & persist QQ receipt
 */
import type { Logger, PluginContext } from '@qqbot/sdk'
import type { AgentConfig } from '../config/index.js'
import type { LLMService } from '../llm/contract.js'
import type { ScheduleRow } from '../store/d1.js'
import { advanceSchedule } from '../store/d1.js'
import { LoopYieldError, runAgentLoop, type LoopCheckpoint } from '../agent/loop.js'
import { LLMCallError } from '../llm/client.js'
import { buildMessages } from '../agent/context.js'
import { buildRegistry, dayKey, hasR2 } from '../agent/run.js'
import { getToolSettings, bumpDailyStats } from '../store/d1.js'
import { PromptService } from '../control-plane/services/prompt.js'
import { recordControlAudit } from '../control-plane/audit.js'
import {
  deliverRunOutbox,
  enqueueDeliveryParts,
  type OutboxSender,
  type RunDeliverySummary,
} from '../delivery/dispatcher.js'
import { verifyTaskAuthority } from './authority.js'
import {
  claimScheduleRun,
  setTaskEnabled,
  toScheduledTaskRecord,
  updateScheduleRun,
} from './store.js'
import type { ScheduledTaskRecord, ScheduleRunRow } from './types.js'

const MAX_SCHEDULE_RESUMES = 6
const STALE_RUN_MS = 120_000
interface SavedScheduleCheckpoint { scope: string; prompt: string; state: LoopCheckpoint }


export interface TaskExecuteResult {
  runId: string
  skippedDuplicate?: boolean
  status:
    | 'QUEUED'
    | 'RUNNING'
    | 'GENERATED'
    | 'GENERATION_FAILED'
    | 'DELIVERED'
    | 'DELIVERY_FAILED'
    | 'DELIVERY_UNKNOWN'
    | 'DELIVERING'
    | 'AUTH_DENIED'
  content?: string
  delivery?: RunDeliverySummary
  error?: string
}

export function createQqOutboxSender(
  ctx: PluginContext<AgentConfig>,
): OutboxSender {
  return async (target) => {
    const dest = { scene: target.scene, id: target.id } as Parameters<
      typeof ctx.api.sendMessage
    >[0]
    const payload =
      target.format === 'markdown'
        ? { markdown: { content: target.content } }
        : target.content
    const result = await ctx.api.sendMessage(dest, payload)
    return {
      ok: result.ok,
      ...(result.messageId ? { messageId: result.messageId } : {}),
      ...(result.error ? { error: result.error } : {}),
    }
  }
}

export async function executeStructuredTask(input: {
  ctx: PluginContext<AgentConfig>
  config: AgentConfig
  llm: LLMService
  task: ScheduledTaskRecord
  scheduledAt: number
  /** If true, advances `{schedules}.due_at` after a durable terminal result or outbox enqueue. False for manual "trigger now". */
  advance?: boolean
  scheduleRow?: ScheduleRow
  sender?: OutboxSender
  deadline?: number
  logger?: Logger
  /** Optional override for content generation (used in unit tests). */
  generateContent?: (task: ScheduledTaskRecord) => Promise<string>
}): Promise<TaskExecuteResult> {
  const { ctx, config, llm, task, scheduledAt } = input
  const logger = input.logger ?? ctx.logger
  const sender = input.sender ?? createQqOutboxSender(ctx)

  // INSERT alone does not claim QUEUED execution: competing cron ticks may read the
  // same queued row. Only the winner of the atomic status transition generates.
  const claimed = await claimScheduleRun(ctx.db, task.id, scheduledAt)
  const runId = claimed.run.id
  const startedAt = Date.now()
  // A stale worker can be recovered only from a persisted checkpoint. The
  // loop itself refuses an unknown in-flight write, so it cannot repeat it.
  const claim = await ctx.db.run(
    `UPDATE {schedule_runs} SET status = 'RUNNING', started_at = COALESCE(started_at, ?), updated_at = ?, resume_count = resume_count + CASE WHEN status = 'RUNNING' THEN 1 ELSE 0 END
     WHERE id = ? AND (status = 'QUEUED' OR
       (status = 'RUNNING' AND updated_at < ? AND checkpoint_json IS NOT NULL AND resume_count < ?))`,
    startedAt, startedAt, runId, startedAt - STALE_RUN_MS, MAX_SCHEDULE_RESUMES,
  )
  const activeRun = claim.changes > 0 ? await ctx.db.first<ScheduleRunRow>(
    `SELECT * FROM {schedule_runs} WHERE id = ?`, runId,
  ) : null
  const advance = async () => {
    if (input.advance && input.scheduleRow) {
      await advanceSchedule(ctx.db, input.scheduleRow, Date.now())
    }
  }
  if (claim.changes === 0) {
    // A completed run whose schedule advancement failed must not block the next
    // occurrence. A crashed RUNNING invocation is recorded as failed, not blindly
    // regenerated (the agent may have performed tool side effects).
    const current = await ctx.db.first<import('./types.js').ScheduleRunRow>(
      `SELECT * FROM {schedule_runs} WHERE id = ?`, runId,
    )
    const status = current?.status ?? claimed.run.status
    if (status === 'RUNNING' && current && current.updated_at < startedAt - STALE_RUN_MS) {
      const expired = await ctx.db.run(
        `UPDATE {schedule_runs} SET status = 'GENERATION_FAILED', error_message = ?, checkpoint_json = NULL, updated_at = ?
         WHERE id = ? AND status = 'RUNNING' AND updated_at = ?`,
        '上次执行中断或超时，未自动重跑以防重复工具副作用', startedAt, runId, current.updated_at,
      )
      if (expired.changes > 0) {
        await ctx.db.run(
          `UPDATE {schedules} SET consecutive_failures = consecutive_failures + 1, last_error = ?, updated_at = ? WHERE id = ?`,
          '上次定时执行中断或超时', startedAt, task.id,
        )
        await advance()
        return { runId, skippedDuplicate: true, status: 'GENERATION_FAILED', error: '上次执行中断或超时' }
      }
    } else if (status !== 'RUNNING' && status !== 'QUEUED') {
      // GENERATED can still be between persistence and outbox enqueue; give the
      // live invocation time to finish, then expose it for manual recovery.
      if (status !== 'GENERATED') await advance()
      else if (current && current.updated_at < startedAt - 120_000) {
        const auth = verifyTaskAuthority({ task, trustedConfig: ctx.config, botAdmins: ctx.botAdmins ?? [] })
        // Restore a missing/partial outbox from persisted content, never rerun the model.
        // Scope is bound to the original generation, so an edited destination cannot receive it.
        const originalScope = (() => { try { return JSON.parse(current.authority_check_json ?? '{}').targetScope } catch { return null } })()
        if (auth.allowed && originalScope === auth.targetScope && task.delivery?.enabled && current.generated_content) {
          await enqueueDeliveryParts(ctx.db, { runId, taskId: task.id, scene: task.delivery.scene, targetId: task.delivery.targetId, format: task.delivery.format, content: current.generated_content, maxAttempts: task.delivery.retryLimit })
        }
        await advance()
      }
      return { runId, skippedDuplicate: true, status }
    }
    return { runId, skippedDuplicate: true, status: 'RUNNING' }
  }

  // 2. Re-verify authority at execution time (against trusted ctx.config + botAdmins!)
  const authCheck = verifyTaskAuthority({
    task,
    trustedConfig: ctx.config,
    botAdmins: ctx.botAdmins ?? [],
  })

  if (!authCheck.allowed) {
    await updateScheduleRun(ctx.db, runId, {
      status: 'AUTH_DENIED',
      errorMessage: authCheck.reason ?? '任务授权校验未通过',
      authorityCheck: authCheck,
    })
    await ctx.db.run(`UPDATE {schedule_runs} SET checkpoint_json = NULL WHERE id = ?`, runId)
    if (authCheck.requiresDeliveryPause) {
      await setTaskEnabled(ctx.db, task.id, false, authCheck.reason).catch(() => undefined)
    }
    if (!authCheck.requiresDeliveryPause) await advance()
    await recordControlAudit(ctx.db, {
      actorId: 'scheduler',
      actorRole: 'SCHEDULER',
      entrypoint: 'system',
      operation: 'task.execute',
      targetType: 'task',
      targetId: task.id,
      after: { runId, reason: authCheck.reason, targetScope: authCheck.targetScope },
      status: 'denied',
      errorCode: 'task_authority_denied',
      errorMessage: authCheck.reason,
      runId,
    }).catch(() => undefined)
    logger.warn('定时任务授权复核未通过，已拒绝执行', {
      taskId: task.id,
      runId,
      reason: authCheck.reason,
    })
    return {
      runId,
      status: 'AUTH_DENIED',
      error: authCheck.reason,
    }
  }

  // 3. Mark RUNNING and generate content (model ONLY handles research/generation)
  await updateScheduleRun(ctx.db, runId, {
    status: 'RUNNING',
    authorityCheck: authCheck,
    startedAt,
  })

  let content: string
  let checkpointPersisted = Boolean(activeRun?.checkpoint_json)
  try {
    if (input.generateContent) {
      content = (await input.generateContent(task)).trim()
    } else {
      const r2Ready = config.enable_tools && config.enable_vfs ? await hasR2(ctx) : false
      const toolSettings = await getToolSettings(ctx.db).catch(() => undefined)
      const allowedTools = task.allowedTools.length > 0 ? task.allowedTools : undefined
      // Never register owner.send_group_message for scheduler generation runs
      const registry = await buildRegistry(
        ctx,
        config,
        r2Ready,
        new Set([...(toolSettings?.disabled ?? []), 'owner.send_group_message']),
        allowedTools,
        toolSettings?.config ?? {},
        null,
        new Set(toolSettings?.enabled ?? []),
      )
      const promptState = await new PromptService(ctx).getEffective()
      const taskInstruction = [
        task.prompt,
        '',
        '【执行说明】请直接输出需要发送给用户的最终内容本身。后端投递引擎会自动按已配置的目标与格式发送，不需要调用任何发送消息工具。',
      ].join('\n')
      const messages = buildMessages(
        {
          conversation: task.conversation,
          userId: 'scheduler',
          userName: '',
          text: taskInstruction,
          displayText: task.prompt,
          attachments: [],
          scene: task.scene,
          targetId: task.targetId,
          receivedAt: startedAt,
        },
        [],
        {
          systemPrompt: promptState.content,
          timezone: task.timezone || config.timezone,
          historyLimit: 0,
          supportsVision: false,
          toolNames: registry.list().map((t) => t.definition.name),
          exposeSenderId: false,
          exposeDatetime: true,
        },
      )

      const saved: SavedScheduleCheckpoint | null = activeRun?.checkpoint_json ? JSON.parse(activeRun.checkpoint_json) : null
      if (saved && (saved.scope !== authCheck.targetScope || saved.prompt !== task.prompt)) {
        throw new Error('任务提示词或目标在执行期间发生变化，已停止旧任务接续')
      }
      const loopResult = await runAgentLoop({
        ...(saved ? { checkpoint: saved.state } : {}),
        onCheckpoint: async (state) => {
          const checkpoint = JSON.stringify({ scope: authCheck.targetScope, prompt: task.prompt, state })
          if (new TextEncoder().encode(checkpoint).length > 750_000) throw new Error('定时任务检查点超过安全大小，请缩短任务')
          const stored = await ctx.db.run(
            `UPDATE {schedule_runs} SET checkpoint_json = ?, updated_at = ? WHERE id = ? AND status = 'RUNNING'`,
            checkpoint, Date.now(), runId,
          )
          if (stored.changes !== 1) throw new Error('定时任务运行权已变更')
          checkpointPersisted = true
        },
        llm,
        registry,
        logger,
        model: task.model || config.model,
        messages,
        maxModelSteps: Math.min(config.max_model_steps, 8),
        maxToolCalls: Math.min(config.max_tool_calls, 10),
        requestTimeoutMs: Math.min(task.timeoutMs, Math.max(config.request_timeout_ms, 40_000)),
        deadline: Math.min(input.deadline ?? Infinity, startedAt + task.timeoutMs),
        toolContext: {
          db: ctx.db,
          logger,
          conversationId: task.conversation,
          actorId: 'scheduler',
          actorRole: 'unknown',
          principalRole: 'SCHEDULER',
          taskAuthority: {
            creatorId: task.authority?.creatorId ?? task.createdBy,
            creatorRole: task.authority?.creatorRole ?? authCheck.creatorRoleNow,
            effectiveCapabilities: authCheck.effectiveCapabilities,
            targetScope: authCheck.targetScope,
            policyVersion: task.authority?.policyVersion ?? 1,
          },
          scene: task.scene,
          targetId: task.targetId,
          runId,
          stepId: `sched-${runId}`,
          timezone: task.timezone || config.timezone,
        },
      })

      await bumpDailyStats(ctx.db, dayKey(config.timezone), {
        runs: 1,
        toolCalls: loopResult.toolCalls,
        inputTokens: loopResult.usage.inputTokens,
        cachedTokens: loopResult.usage.cachedTokens,
        outputTokens: loopResult.usage.outputTokens,
      }).catch(() => undefined)

      content = (loopResult.reply ?? '').trim()
    }

    if (!content) {
      throw new Error('模型未生成可交付的正文内容')
    }
  } catch (error) {
    const errText = error instanceof Error ? error.message : String(error)
    const now = Date.now()
    const canResume = checkpointPersisted && (error instanceof LoopYieldError || (error instanceof LLMCallError && error.retryable))
    if (canResume && (activeRun?.resume_count ?? 0) < MAX_SCHEDULE_RESUMES) {
      const queued = await ctx.db.run(
        `UPDATE {schedule_runs} SET status = 'QUEUED', resume_count = resume_count + 1, error_message = ?, updated_at = ?
         WHERE id = ? AND status = 'RUNNING' AND resume_count < ?`,
        errText.slice(0, 500), now, runId, MAX_SCHEDULE_RESUMES,
      )
      if (queued.changes > 0) {
        logger.info('定时任务已保存检查点，下一次 Cron 接续', { taskId: task.id, runId })
        return { runId, status: 'QUEUED', error: errText }
      }
    }
    await updateScheduleRun(ctx.db, runId, {
      status: 'GENERATION_FAILED',
      errorMessage: errText.slice(0, 500),
    })
    await ctx.db.run(
      `UPDATE {schedules}
       SET consecutive_failures = consecutive_failures + 1,
           last_error = ?,
           updated_at = ?
       WHERE id = ?`,
      errText.slice(0, 500),
      now,
      task.id,
    ).catch(() => undefined)
    await ctx.db.run(`UPDATE {schedule_runs} SET checkpoint_json = NULL WHERE id = ?`, runId)
    await advance()
    logger.warn('定时任务内容生成失败', { taskId: task.id, runId, error: errText })
    return { runId, status: 'GENERATION_FAILED', error: errText }
  }

  // 4. Persist generated content BEFORE touching external delivery
  const generatedAt = Date.now()
  await updateScheduleRun(ctx.db, runId, {
    status: 'GENERATED',
    generatedContent: content,
    errorMessage: null,
    generatedAt,
  })
  await ctx.db.run(`UPDATE {schedule_runs} SET checkpoint_json = NULL WHERE id = ?`, runId)
  await ctx.db.run(
    `UPDATE {schedules} SET last_success_at = ?, updated_at = ? WHERE id = ?`,
    generatedAt,
    generatedAt,
    task.id,
  ).catch(() => undefined)

  // If delivery is explicitly disabled, stop at GENERATED
  if (!task.delivery?.enabled || !task.delivery.targetId) {
    await ctx.db.run(
      `UPDATE {schedules} SET consecutive_failures = 0, last_error = NULL, updated_at = ? WHERE id = ?`,
      generatedAt, task.id,
    ).catch(() => undefined)
    await advance()
    return { runId, status: 'GENERATED', content }
  }

  // 5. Enqueue message chunks into persistent Outbox & deliver deterministically
  await enqueueDeliveryParts(ctx.db, {
    runId,
    taskId: task.id,
    scene: task.delivery.scene,
    targetId: task.delivery.targetId,
    format: task.delivery.format,
    content,
    maxAttempts: task.delivery.retryLimit,
  })

  // Advance only after generated content and the complete outbox are durable.
  await advance()
  // Cron invocation has a separate outbox phase; do not spend the remaining
  // generation budget on an unbounded series of QQ sends.
  if (input.deadline !== undefined && Date.now() + 8_000 >= input.deadline) {
    return { runId, status: 'GENERATED', content }
  }
  const delivery = await deliverRunOutbox(
    ctx.db,
    runId,
    sender,
    `scheduler:${runId}`,
    logger,
  )

  return {
    runId,
    status: delivery.status,
    content,
    delivery,
    ...(delivery.errorMessage ? { error: delivery.errorMessage } : {}),
  }
}

export async function runStructuredScheduleRow(input: {
  ctx: PluginContext<AgentConfig>
  config: AgentConfig
  llm: LLMService
  row: ScheduleRow
  deadline?: number
}): Promise<TaskExecuteResult> {
  const task = toScheduledTaskRecord(input.row)
  return executeStructuredTask({
    ctx: input.ctx,
    config: input.config,
    llm: input.llm,
    task,
    scheduledAt: input.row.due_at,
    advance: true,
    scheduleRow: input.row,
    ...(input.deadline ? { deadline: input.deadline } : {}),
  })
}
