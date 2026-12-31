/**
 * Comprehensive real-SQLite tests for Automation Center V2.0 & Decoupled Delivery Engine:
 * - Cron parser (timezone-aware, validation, day/month boundaries)
 * - F-08 / F-09: Task authority snapshot & revocation re-check (revoked Owner fails closed!)
 * - F-10: Execution decoupled from delivery (prompt has NO owner.send_group_message yet delivers automatically!)
 * - Delivery failure retry WITHOUT regenerating LLM output
 * - DELIVERY_UNKNOWN never blindly auto-retries
 * - Duplicate (taskId, scheduledAt) run prevention
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginContext } from '@qqbot/sdk'
import { defaultConfig, type AgentConfig } from '../config/index.js'
import { createTestDb } from '../store/sqlite-test-db.js'
import { resolvePrincipal } from '../authorization/principal.js'
import { nextCronRunAt, parseCronExpression, validateCronExpression } from './cron.js'
import { buildTaskAuthoritySnapshot, verifyTaskAuthority } from './authority.js'
import { createStructuredTask, getTaskById, listScheduleRuns } from './store.js'
import { executeStructuredTask } from './executor.js'
import {
  listOutboxForRun,
  recoverStaleOutboxLeases,
  requeueRunDelivery,
  deliverRunOutbox,
  listDueOutboxItems,
  deliverOutboxItem,
} from '../delivery/dispatcher.js'

const cleanup: Array<() => void> = []
afterEach(() => {
  cleanup.splice(0).forEach((fn) => fn())
})

function makeCtx(options: { ownerId?: string; botAdmins?: string[] } = {}) {
  const store = createTestDb()
  cleanup.push(() => store.close())
  const ctx = {
    plugin: { name: 'agent', version: '0.2.11' },
    botId: 'bot-1',
    botAdmins: options.botAdmins ?? ['owner-1'],
    config: {
      ...defaultConfig,
      owner_user_id: options.ownerId ?? 'owner-1',
      enable_schedule: true,
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    kv: {
      async get() { return null },
      async getJSON() { return null },
      async put() {},
      async delete() {},
      async list() { return [] },
    },
    db: store.db,
    api: {
      async sendMessage() {
        return { ok: true, messageId: 'qq-receipt-1' }
      },
    },
    service() {
      return {}
    },
  } as unknown as PluginContext<AgentConfig>
  return { ctx, store }
}

describe('Timezone-aware cron parser', () => {
  it('calculates daily 18:00 Asia/Shanghai as 10:00 UTC', () => {
    expect(validateCronExpression('0 18 * * *')).toBeNull()
    const after = Date.UTC(2026, 11, 28, 9, 0, 0) // 17:00 CST
    const next = nextCronRunAt('0 18 * * *', after, 'Asia/Shanghai')
    expect(next).toBe(Date.UTC(2026, 11, 28, 10, 0, 0)) // 18:00 CST
  })

  it('advances to next day if already past target time', () => {
    const after = Date.UTC(2026, 11, 28, 10, 5, 0) // 18:05 CST
    const next = nextCronRunAt('0 18 * * *', after, 'Asia/Shanghai')
    expect(next).toBe(Date.UTC(2026, 11, 29, 10, 0, 0))
  })

  it('rejects malformed expressions and unsupported ?', () => {
    expect(validateCronExpression('0 18 * * ?')).toContain("?")
    expect(validateCronExpression('0 18 *')).toContain('5 个字段')
    expect(validateCronExpression('65 18 * * *')).toContain('范围')
  })
})

describe('F-08 / F-09: Task authority snapshot & revocation re-check', () => {
  it('revoking Owner identity immediately denies cross-chat task execution and pauses it', async () => {
    const { ctx } = makeCtx({ ownerId: 'owner-1', botAdmins: ['owner-1'] })
    const owner = resolvePrincipal({ scene: 'c2c', userId: 'owner-1' }, ctx.config, ctx.botAdmins!)
    const task = await createStructuredTask(ctx.db, {
      name: '小满·全球情报晚报',
      conversation: 'group:target-group-1',
      scene: 'group',
      targetId: 'target-group-1',
      prompt: '搜索并生成今日全球情报晚报',
      cronExpr: '0 18 * * *',
      timezone: 'Asia/Shanghai',
      authority: buildTaskAuthoritySnapshot(owner, 'group:target-group-1', { allowProactiveDelivery: true }),
      delivery: { enabled: true, scene: 'group', targetId: 'target-group-1', format: 'markdown', retryLimit: 3 },
      createdBy: 'owner-1',
    })

    // Simulate Owner being changed to someone else later
    ctx.config.owner_user_id = 'new-owner-2'
    ;(ctx as unknown as { botAdmins: string[] }).botAdmins = ['new-owner-2']

    const result = await executeStructuredTask({
      ctx,
      config: ctx.config,
      llm: {} as never,
      task,
      scheduledAt: Date.now(),
      generateContent: async () => 'should never run',
    })

    expect(result.status).toBe('AUTH_DENIED')
    const afterTask = await getTaskById(ctx.db, task.id)
    expect(afterTask?.enabled).toBe(false)
    expect(afterTask?.status).toBe('paused')
  })

  it('legacy task without authority snapshot targeting cross-chat is safely paused', () => {
    const check = verifyTaskAuthority({
      task: {
        conversation: 'c2c:owner-1',
        scene: 'group',
        targetId: 'other-group',
        createdBy: 'owner-1',
        authority: null,
        delivery: { enabled: true, channel: 'qq', scene: 'group', targetId: 'other-group', format: 'markdown', retryLimit: 3 },
      },
      trustedConfig: { owner_user_id: 'owner-1' },
      botAdmins: ['owner-1'],
    })
    expect(check.allowed).toBe(false)
    expect(check.requiresDeliveryPause).toBe(true)
  })
})

describe('F-10: Decoupled execution & persistent Outbox delivery', () => {
  it('delivers automatically when prompt contains NO owner.send_group_message instruction and deduplicates duplicate tick', async () => {
    const { ctx } = makeCtx()
    const owner = resolvePrincipal({ scene: 'c2c', userId: 'owner-1' }, ctx.config, ctx.botAdmins!)
    const task = await createStructuredTask(ctx.db, {
      name: '每日晚报',
      conversation: 'group:g-news',
      scene: 'group',
      targetId: 'g-news',
      prompt: '生成今日科技与财经晚报',
      cronExpr: '0 18 * * *',
      timezone: 'Asia/Shanghai',
      authority: buildTaskAuthoritySnapshot(owner, 'group:g-news', { allowProactiveDelivery: true }),
      delivery: { enabled: true, scene: 'group', targetId: 'g-news', format: 'markdown', retryLimit: 3 },
      createdBy: 'owner-1',
    })

    const generateContent = vi.fn(async () => '# 今日晚报\n- 条目 1')
    const sender = vi.fn(async () => ({ ok: true, messageId: 'qq-msg-42' }))
    const scheduledAt = Date.UTC(2026, 11, 28, 10, 0, 0)

    const first = await executeStructuredTask({
      ctx,
      config: ctx.config,
      llm: {} as never,
      task,
      scheduledAt,
      generateContent,
      sender,
    })
    expect(first.status).toBe('DELIVERED')
    expect(first.delivery?.lastMessageId).toBe('qq-msg-42')
    expect(generateContent).toHaveBeenCalledTimes(1)
    expect(sender).toHaveBeenCalledTimes(1)

    // Duplicate trigger for same (taskId, scheduledAt) MUST NOT regenerate or resend
    const dup = await executeStructuredTask({
      ctx,
      config: ctx.config,
      llm: {} as never,
      task,
      scheduledAt,
      generateContent,
      sender,
    })
    expect(dup.skippedDuplicate).toBe(true)
    expect(generateContent).toHaveBeenCalledTimes(1)
    expect(sender).toHaveBeenCalledTimes(1)
  })

  it('delivery failure retries ONLY saved content without re-calling LLM', async () => {
    const { ctx } = makeCtx()
    const owner = resolvePrincipal({ scene: 'c2c', userId: 'owner-1' }, ctx.config, ctx.botAdmins!)
    const task = await createStructuredTask(ctx.db, {
      name: '每日英语',
      conversation: 'group:g-eng',
      scene: 'group',
      targetId: 'g-eng',
      prompt: '生成今日英语课程',
      cronExpr: '0 8 * * *',
      timezone: 'Asia/Shanghai',
      authority: buildTaskAuthoritySnapshot(owner, 'group:g-eng', { allowProactiveDelivery: true }),
      delivery: { enabled: true, scene: 'group', targetId: 'g-eng', format: 'markdown', retryLimit: 3 },
      createdBy: 'owner-1',
    })

    const generateContent = vi.fn(async () => 'Today phrase: resilience')
    const failSender = vi.fn(async () => ({ ok: false, error: 'HTTP 429 rate limit', retryable: true }))

    const first = await executeStructuredTask({
      ctx,
      config: ctx.config,
      llm: {} as never,
      task,
      scheduledAt: Date.now(),
      generateContent,
      sender: failSender,
    })
    expect(first.status).toBe('DELIVERY_FAILED')
    expect(generateContent).toHaveBeenCalledTimes(1)

    // Requeue & redeliver without regenerating
    const requeued = await requeueRunDelivery(ctx.db, first.runId)
    expect(requeued.requeued).toBe(1)

    const okSender = vi.fn(async () => ({ ok: true, messageId: 'qq-retry-ok' }))
    const redelivered = await deliverRunOutbox(ctx.db, first.runId, okSender, 'retry-worker', ctx.logger)
    expect(redelivered.status).toBe('DELIVERED')
    expect(redelivered.lastMessageId).toBe('qq-retry-ok')
    expect(generateContent).toHaveBeenCalledTimes(1) // STILL 1!

    const runs = await listScheduleRuns(ctx.db, task.id)
    expect(runs[0]?.status).toBe('DELIVERED')
    expect(runs[0]?.last_message_id).toBe('qq-retry-ok')
  })

  it('thrown timeout marks DELIVERY_UNKNOWN and refuses blind auto-retry', async () => {
    const { ctx } = makeCtx()
    const owner = resolvePrincipal({ scene: 'c2c', userId: 'owner-1' }, ctx.config, ctx.botAdmins!)
    const task = await createStructuredTask(ctx.db, {
      name: '鳗门夜话',
      conversation: 'group:g-night',
      scene: 'group',
      targetId: 'g-night',
      prompt: '生成今晚夜话',
      cronExpr: '30 21 * * *',
      timezone: 'Asia/Shanghai',
      authority: buildTaskAuthoritySnapshot(owner, 'group:g-night', { allowProactiveDelivery: true }),
      delivery: { enabled: true, scene: 'group', targetId: 'g-night', format: 'text', retryLimit: 3 },
      createdBy: 'owner-1',
    })

    const res = await executeStructuredTask({
      ctx,
      config: ctx.config,
      llm: {} as never,
      task,
      scheduledAt: Date.now(),
      generateContent: async () => '晚安',
      sender: async () => { throw new Error('network timeout after request sent') },
    })
    expect(res.status).toBe('DELIVERY_UNKNOWN')

    const items = await listOutboxForRun(ctx.db, res.runId)
    expect(items[0]?.status).toBe('UNKNOWN')
    expect(items[0]?.next_retry_at).toBeNull()

    // Default redeliver MUST refuse UNKNOWN without allowUnknown=true
    const blocked = await requeueRunDelivery(ctx.db, res.runId)
    expect(blocked.requeued).toBe(0)
    expect(blocked.blockedUnknown).toBe(1)

    // Explicit operator override allows redelivery
    const forced = await requeueRunDelivery(ctx.db, res.runId, { allowUnknown: true })
    expect(forced.requeued).toBe(1)
  })

  it('recovers stale DELIVERING outbox leases to UNKNOWN instead of blind retry', async () => {
    const { ctx } = makeCtx()
    const now = Date.now()
    await ctx.db.run(
      `INSERT INTO {delivery_outbox}
         (idempotency_key, run_id, task_id, channel, scene, target_id, format, part_index,
          content, status, attempts, max_attempts, lease_owner, lease_expires_at, created_at, updated_at)
       VALUES ('k1', 'r1', 't1', 'qq', 'group', 'g1', 'text', 0, 'hi', 'DELIVERING', 1, 3, 'dead-worker', ?, ?, ?)`,
      now - 5_000,
      now - 60_000,
      now - 60_000,
    )
    const recovered = await recoverStaleOutboxLeases(ctx.db, now)
    expect(recovered).toBe(1)
    const items = await listOutboxForRun(ctx.db, 'r1')
    expect(items[0]?.status).toBe('UNKNOWN')
  })
})

describe('Scheduler reliability regressions', () => {
  it('handles sparse leap-day expressions, Sunday ranges with steps, and invalid numeric syntax', () => {
    expect(nextCronRunAt('0 0 29 2 *', Date.UTC(2025, 2, 1), 'Asia/Shanghai')).toBe(Date.UTC(2028, 1, 28, 16))
    expect([...parseCronExpression('0 9 * * 1-7/2').daysOfWeek]).toEqual([1, 3, 5, 0])
    expect([...parseCronExpression('5/15 * * * *').minutes]).toEqual([5, 20, 35, 50])
    expect(validateCronExpression('0x1 9 * * *')).not.toBeNull()
  })

  it('allows just one concurrent executor to enter generation for the same occurrence', async () => {
    const { ctx } = makeCtx()
    const owner = resolvePrincipal({ scene: 'c2c', userId: 'owner-1' }, ctx.config, ctx.botAdmins!)
    const task = await createStructuredTask(ctx.db, {
      conversation: 'group:g', scene: 'group', targetId: 'g',
      prompt: '生成课程', dueAt: Date.now(), createdBy: 'owner-1',
      authority: buildTaskAuthoritySnapshot(owner, 'group:g', { allowProactiveDelivery: true }),
      delivery: { enabled: true, scene: 'group', targetId: 'g', format: 'text' },
    })
    const generateContent = vi.fn(async () => '课程正文')
    const sender = vi.fn(async () => ({ ok: true, messageId: 'one' }))
    const input = { ctx, config: ctx.config, llm: {} as never, task, scheduledAt: task.dueAt, generateContent, sender }
    const results = await Promise.all([executeStructuredTask(input), executeStructuredTask(input)])
    expect(results.filter((r) => r.skippedDuplicate)).toHaveLength(1)
    expect(generateContent).toHaveBeenCalledTimes(1)
    expect(sender).toHaveBeenCalledTimes(1)
  })

  it('does not bypass retry backoff or deliver later QQ chunks before earlier ones', async () => {
    const { ctx } = makeCtx()
    const owner = resolvePrincipal({ scene: 'c2c', userId: 'owner-1' }, ctx.config, ctx.botAdmins!)
    const task = await createStructuredTask(ctx.db, {
      conversation: 'group:g', scene: 'group', targetId: 'g',
      prompt: '生成长报告', dueAt: Date.now(), createdBy: 'owner-1',
      authority: buildTaskAuthoritySnapshot(owner, 'group:g', { allowProactiveDelivery: true }),
      delivery: { enabled: true, scene: 'group', targetId: 'g', format: 'text' },
    })
    const sender = vi.fn(async () => ({ ok: false, error: 'HTTP 429', retryable: true }))
    const result = await executeStructuredTask({
      ctx, config: ctx.config, llm: {} as never, task, scheduledAt: task.dueAt,
      generateContent: async () => 'a'.repeat(8000), sender,
    })
    const items = await listOutboxForRun(ctx.db, result.runId)
    expect(items).toHaveLength(3)
    expect(await listDueOutboxItems(ctx.db, Date.now())).toHaveLength(0)
    expect(await deliverOutboxItem(ctx.db, items[0]!, sender, 'retry', ctx.logger)).toBe('SKIPPED')
    expect(await deliverOutboxItem(ctx.db, items[1]!, sender, 'retry', ctx.logger)).toBe('SKIPPED')
    expect(sender).toHaveBeenCalledTimes(1)
    await requeueRunDelivery(ctx.db, result.runId)
    const due = await listDueOutboxItems(ctx.db, Date.now())
    expect(due.map((item) => item.part_index)).toEqual([0])
  })
})

describe('Durable generation checkpoint recovery', () => {
  it('queues a retryable upstream failure and resumes the same run without losing the scheduled occurrence', async () => {
    const { ctx } = makeCtx()
    const owner = resolvePrincipal({ scene: 'c2c', userId: 'owner-1' }, ctx.config, ctx.botAdmins!)
    const task = await createStructuredTask(ctx.db, {
      conversation: 'group:g', scene: 'group', targetId: 'g',
      prompt: '生成课程', dueAt: Date.now(), timeoutMs: 45_000, createdBy: 'owner-1',
      authority: buildTaskAuthoritySnapshot(owner, 'group:g', { allowProactiveDelivery: true }),
      delivery: { enabled: true, scene: 'group', targetId: 'g', format: 'text' },
    })
    const config = { ...ctx.config, enable_tools: false }
    const chat = vi.fn().mockRejectedValueOnce(Object.assign(new Error('upstream timeout'), { code: 'timeout' }))
      .mockResolvedValueOnce({ text: '恢复后的课程正文', alias: 'chat', provider: 'fake', model: 'fake', latency_ms: 1 })
    const sender = vi.fn(async () => ({ ok: true, messageId: 'one' }))
    const input = { ctx, config, llm: { chat } as never, task, scheduledAt: task.dueAt, sender }
    const first = await executeStructuredTask(input)
    expect(first.status).toBe('QUEUED')
    const queued = (await listScheduleRuns(ctx.db, task.id))[0]!
    expect(queued.checkpoint_json).toBeTruthy()
    expect(queued.resume_count).toBe(1)
    expect(sender).not.toHaveBeenCalled()
    const resumed = await executeStructuredTask(input)
    expect(resumed.runId).toBe(first.runId)
    expect(resumed.status).toBe('DELIVERED')
    expect(chat).toHaveBeenCalledTimes(2)
    expect(sender).toHaveBeenCalledTimes(1)
    expect((await listScheduleRuns(ctx.db, task.id))[0]?.checkpoint_json).toBeNull()
  })
})
