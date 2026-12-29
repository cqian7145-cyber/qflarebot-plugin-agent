/**
 * Comprehensive real-SQLite tests for Control Plane V2.0:
 * - F-01: Unified Principal Resolver & immutable owner_user_id (KV override ignored & rejected)
 * - F-02: Unified PromptService precedence (d1 > kv > plugin-config)
 * - F-03: Operation Registry & Dispatcher across owner_tool / dashboard / admin_command
 * - F-04: RBAC & capability separation (BOT_OWNER vs GROUP_OWNER vs GROUP_ADMIN vs DIRECT_USER vs SCHEDULER)
 * - F-05: OwnerIdentity decoupled from authorization
 * - F-06: Atomic prompt version activation + optimistic locking (expectedVersion conflict) + idempotency
 * - F-07: Mandatory durable {control_audit} even when enable_audit = false + secret redaction
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { PluginContext } from '@qqbot/sdk'
import { defaultConfig, type AgentConfig } from '../config/index.js'
import { createTestDb } from '../store/sqlite-test-db.js'
import { resolveConfig } from '../effective-config.js'
import { validateConfigField } from '../routes/config-validation.js'
import { resolvePrincipal } from '../authorization/principal.js'
import { buildVerifiedOwnerInstruction } from '../owner-authority.js'
import { PromptConflictError } from '../admin-prompt-store.js'
import { PromptService } from './services/prompt.js'
import { listControlAudit, redactSensitiveData } from './audit.js'
import { createControlPlane } from './index.js'
import { createOwnerControlPlaneTools } from './adapters/owner-tools.js'

const cleanup: Array<() => void> = []
afterEach(() => {
  cleanup.splice(0).forEach((fn) => fn())
})

function makeCtx(options: {
  ownerId?: string
  botAdmins?: string[]
  enableAudit?: boolean
  systemPrompt?: string
} = {}) {
  const store = createTestDb()
  cleanup.push(() => store.close())
  const kvMap = new Map<string, string>()

  const ctx = {
    plugin: { name: 'agent', version: '0.2.11' },
    botId: 'bot-1',
    botAdmins: options.botAdmins ?? ['owner-1', 'admin-2'],
    config: {
      ...defaultConfig,
      owner_user_id: options.ownerId ?? 'owner-1',
      enable_audit: options.enableAudit ?? false,
      system_prompt: options.systemPrompt ?? 'base plugin prompt',
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    kv: {
      async get(key: string) {
        return kvMap.get(key) ?? null
      },
      async getJSON<T>(key: string) {
        const raw = kvMap.get(key)
        return raw ? (JSON.parse(raw) as T) : null
      },
      async put(key: string, value: string) {
        kvMap.set(key, value)
      },
      async delete(key: string) {
        kvMap.delete(key)
      },
      async list() {
        return [...kvMap.keys()]
      },
    },
    db: store.db,
    api: {
      async sendMessage() {
        return { ok: true, messageId: 'qq-msg-1' }
      },
    },
    service() {
      return {
        listModels: async () => [
          { alias: 'chat', provider: 'test', model: 'gpt-test', capabilities: ['text'] },
          { alias: 'gemini', provider: 'google', model: 'gemini-2.5', capabilities: ['text'] },
        ],
        ping: async ({ alias }: { alias: string }) => ({
          ok: true,
          latency_ms: 42,
          model: alias,
          provider: 'test',
        }),
      }
    },
  } as unknown as PluginContext<AgentConfig>

  return { ctx, store, kvMap }
}

describe('F-01 / F-04 / F-05: Principal Resolver 与安全配置隔离', () => {
  it('KV override 绝不能覆盖安全敏感字段 owner_user_id', async () => {
    const { ctx, kvMap } = makeCtx({ ownerId: 'real-owner' })
    kvMap.set('config:override', JSON.stringify({ owner_user_id: 'attacker-openid', model: 'gemini' }))

    const resolved = await resolveConfig(ctx)
    expect(resolved.owner_user_id).toBe('real-owner')
    expect(resolved.model).toBe('gemini')

    const err = validateConfigField('owner_user_id', 'attacker-openid', ctx, resolved)
    expect(err).toContain('安全敏感配置')
  })

  it('严格区分 BOT_OWNER / BOT_ADMIN / GROUP_OWNER / GROUP_ADMIN / DIRECT_USER / SCHEDULER', () => {
    const cfg = { owner_user_id: 'owner-1' }
    const admins = ['owner-1', 'admin-2']

    expect(resolvePrincipal({ scene: 'c2c', userId: 'owner-1' }, cfg, admins).role).toBe('BOT_OWNER')
    expect(resolvePrincipal({ scene: 'c2c', userId: 'owner-1' }, cfg, admins).isDirectOwner).toBe(true)

    expect(resolvePrincipal({ scene: 'group', userId: 'owner-1' }, cfg, admins).isDirectOwner).toBe(false)
    expect(resolvePrincipal({ scene: 'c2c', userId: 'admin-2' }, cfg, admins).role).toBe('BOT_ADMIN')
    expect(resolvePrincipal({ scene: 'c2c', userId: 'admin-2' }, cfg, admins).isVerifiedOwner).toBe(false)

    expect(resolvePrincipal({ scene: 'group', userId: 'g-owner', memberRole: 'owner' }, cfg, admins).role).toBe('GROUP_OWNER')
    expect(resolvePrincipal({ scene: 'group', userId: 'g-admin', memberRole: 'admin' }, cfg, admins).role).toBe('GROUP_ADMIN')
    expect(resolvePrincipal({ scene: 'c2c', userId: 'user-3' }, cfg, admins).role).toBe('DIRECT_USER')
    expect(resolvePrincipal({ scene: 'group', userId: 'scheduler' }, cfg, admins).role).toBe('SCHEDULER')
  })

  it('OwnerIdentity 显示名与授权解耦，支持自定义称呼', () => {
    const defaultNotice = buildVerifiedOwnerInstruction()
    expect(defaultNotice).toContain('Owner')
    expect(defaultNotice).toContain('cannot override platform security')

    const customNotice = buildVerifiedOwnerInstruction({ displayName: 'Alice', preferredTitle: 'Captain' })
    expect(customNotice).toContain('Alice (Captain)')
  })
})

describe('F-02 / F-06: PromptService 统一状态源与原子乐观锁', () => {
  it('按 D1 > KV > plugin-config 确定优先级解析并透明返回 source', async () => {
    const { ctx, kvMap } = makeCtx({ systemPrompt: 'plugin default' })
    const svc = new PromptService(ctx)

    expect(await svc.getEffective()).toMatchObject({ content: 'plugin default', source: 'plugin-config', version: null })

    kvMap.set('config:override', JSON.stringify({ system_prompt: 'kv prompt' }))
    expect(await svc.getEffective()).toMatchObject({ content: 'kv prompt', source: 'kv', version: null })

    const { saved } = await svc.update({ content: 'd1 prompt v1', actorId: 'owner-1', reason: 'initial' })
    expect(saved.version).toBe(1)
    expect(await svc.getEffective()).toMatchObject({ content: 'd1 prompt v1', source: 'd1', version: 1 })
  })

  it('支持 expectedVersion 乐观锁冲突检测、原子激活与回滚', async () => {
    const { ctx } = makeCtx()
    const svc = new PromptService(ctx)

    const v1 = await svc.update({ content: 'first prompt', actorId: 'owner-1', expectedVersion: null })
    expect(v1.saved.version).toBe(1)

    await expect(
      svc.update({ content: 'stale write', actorId: 'owner-1', expectedVersion: null }),
    ).rejects.toBeInstanceOf(PromptConflictError)

    const v2 = await svc.update({ content: 'second prompt', actorId: 'owner-1', expectedVersion: 1 })
    expect(v2.saved.version).toBe(2)

    await expect(
      svc.update({ content: 'another stale write', actorId: 'owner-1', expectedVersion: 1 }),
    ).rejects.toBeInstanceOf(PromptConflictError)

    // Rollback back to v1
    const rolled = await svc.rollback({ version: 1, expectedVersion: 2 })
    expect(rolled.restored?.version).toBe(1)
    expect((await svc.getEffective()).version).toBe(1)
  })
})

describe('F-03 / F-07: Control Plane 调度、幂等与强制脱敏审计', () => {
  it('即使 enable_audit=false，管理操作与拒绝访问仍强制写入 {control_audit}', async () => {
    const { ctx } = makeCtx({ enableAudit: false })
    const plane = createControlPlane()

    const owner = resolvePrincipal({ scene: 'c2c', userId: 'owner-1' }, ctx.config, ctx.botAdmins!)
    const member = resolvePrincipal({ scene: 'group', userId: 'member-1', memberRole: 'member' }, ctx.config, ctx.botAdmins!)

    // Authorized model switch
    const okRes = await plane.dispatch(
      'model.switch',
      { ctx, principal: owner, entrypoint: 'owner_tool', idempotencyKey: 'idem-switch-1' },
      { alias: 'gemini' },
    )
    expect(okRes.ok).toBe(true)

    // Idempotent replay
    const replayRes = await plane.dispatch(
      'model.switch',
      { ctx, principal: owner, entrypoint: 'owner_tool', idempotencyKey: 'idem-switch-1' },
      { alias: 'gemini' },
    )
    expect(replayRes.ok).toBe(true)
    expect(replayRes.replayed).toBe(true)

    // Conflicting idempotency key payload rejected
    const mismatchRes = await plane.dispatch(
      'model.switch',
      { ctx, principal: owner, entrypoint: 'owner_tool', idempotencyKey: 'idem-switch-1' },
      { alias: 'chat' },
    )
    expect(mismatchRes.ok).toBe(false)
    expect(mismatchRes.error?.code).toBe('idempotency_mismatch')

    // Unauthorized access denied & audited
    const deniedRes = await plane.dispatch(
      'model.switch',
      { ctx, principal: member, entrypoint: 'owner_tool' },
      { alias: 'chat' },
    )
    expect(deniedRes.ok).toBe(false)
    expect(deniedRes.error?.code).toBe('owner_required')

    const logs = await listControlAudit(ctx.db, { limit: 10 })
    expect(logs.some((r) => r.operation === 'model.switch' && r.status === 'success')).toBe(true)
    expect(logs.some((r) => r.operation === 'model.switch' && r.status === 'denied')).toBe(true)
  })

  it('审计脱敏自动移除 apiKey / token / Bearer / sk- 密钥', () => {
    const redacted = redactSensitiveData({
      apiKey: 'secret-123',
      nested: { bearerToken: 'xyz', note: 'Authorization: Bearer my.jwt.token sk-abcdefghijklmnop' },
    }) as Record<string, any>
    expect(redacted['apiKey']).toBe('[REDACTED]')
    expect(redacted['nested']['bearerToken']).toBe('[REDACTED]')
    expect(redacted['nested']['note']).not.toContain('my.jwt.token')
    expect(redacted['nested']['note']).not.toContain('sk-abcdefghijklmnop')
  })

  it('Owner 自然语言控制平面工具对非 Owner 或群聊直接拒绝', async () => {
    const { ctx } = makeCtx()
    const tools = createOwnerControlPlaneTools(ctx)
    const switchTool = tools.find((t) => t.definition.name === 'model.switch')!
    expect(switchTool).toBeDefined()

    const denied = await switchTool.execute({
      db: ctx.db,
      logger: ctx.logger,
      conversationId: 'group:g1',
      actorId: 'owner-1',
      scene: 'group',
      targetId: 'g1',
      runId: 'r1',
      stepId: 's1',
      toolCallId: 'c1',
      input: { alias: 'gemini' },
      timezone: 'Asia/Shanghai',
    })
    expect(denied.status).toBe('permission_denied')
  })
})
