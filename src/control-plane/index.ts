/**
 * Xiaoman Control Plane V2.0 — Unified Operation Registry & Dispatcher.
 *
 * Registers domain operations shared across all three entrypoints:
 *   1. Owner QQ private chat natural-language tools (`owner_tool`)
 *   2. Web dashboard HTTP routes (`dashboard`)
 *   3. QQ `/admin` shortcut commands (`admin_command`)
 *
 * Explicitly EXCLUDES high-risk host actions:
 * - Changing `owner_user_id` or Bot Admin membership
 * - Reading/exporting credentials or secrets
 * - Uninstalling plugins or destructive bulk deletes
 * - Modifying platform security settings
 */
import type { LLMService } from '../llm/contract.js'
import type { AgentConfig } from '../config/index.js'
import { resolveConfig } from '../effective-config.js'
import { patchConfigOverride } from '../runtime-config.js'
import { listPersonaBindings, setPersonaBinding } from '../persona.js'
import { getToolSettings, setToolSettings, listDailyStats } from '../store/d1.js'
import { createMCPGateway } from '../mcp/index.js'
import { SkillRegistry } from '../skills/registry.js'
import { createMemoryEngineFromContext } from '../memory/engine.js'
import {
  buildTaskAuthoritySnapshot,
  verifyTaskAuthority,
} from '../automation/authority.js'
import {
  cancelTaskById,
  createStructuredTask,
  getScheduleRunById,
  getTaskById,
  listScheduleRuns,
  listTasks,
  setTaskEnabled,
  updateStructuredTask,
} from '../automation/store.js'
import {
  createQqOutboxSender,
  executeStructuredTask,
} from '../automation/executor.js'
import { deliverRunOutbox, listOutboxForRun, requeueRunDelivery } from '../delivery/dispatcher.js'
import { PromptService } from './services/prompt.js'
import { getControlAudit, listControlAudit } from './audit.js'
import { OperationRegistry } from './operation-registry.js'
import { ControlPlaneDispatcher } from './dispatcher.js'
import type { ControlDispatchContext, ControlResult } from './contracts.js'
import type { ReplyScene } from '../types.js'
import type { TaskDeliveryFormat } from '../automation/types.js'

export interface ControlPlane {
  registry: OperationRegistry
  dispatcher: ControlPlaneDispatcher
  dispatch: <TInput = Record<string, unknown>, TOutput = unknown>(
    operation: string,
    context: ControlDispatchContext,
    input: TInput,
  ) => Promise<ControlResult<TOutput>>
}

let cachedPlane: ControlPlane | null = null

export function createControlPlane(): ControlPlane {
  const registry = new OperationRegistry()

  // ==================== Prompt Domain ====================
  registry.register({
    meta: {
      name: 'prompt.get',
      title: '读取当前系统提示词',
      description: '读取当前生效的系统提示词、版本号及配置来源（d1 / kv / plugin-config）。',
      domain: 'prompt',
      risk: 'read',
      requiredCapabilities: ['prompt:read'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'prompt',
    },
    execute: async ({ ctx }) => {
      const data = await new PromptService(ctx).getEffective()
      return { ok: true, data }
    },
  })

  registry.register({
    meta: {
      name: 'prompt.history',
      title: '查看系统提示词版本历史',
      description: '列出最近的系统提示词历史版本。',
      domain: 'prompt',
      risk: 'read',
      requiredCapabilities: ['prompt:read'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'prompt',
    },
    execute: async ({ ctx }, input: { limit?: number }) => {
      const rows = await new PromptService(ctx).history(input?.limit ?? 20)
      return {
        ok: true,
        data: rows.map((r) => ({
          version: r.version,
          createdBy: r.created_by,
          createdAt: r.created_at,
          reason: r.reason ?? '',
          chars: r.content.length,
        })),
      }
    },
  })

  registry.register({
    meta: {
      name: 'prompt.diff',
      title: '对比系统提示词版本差异',
      description: '对比两个系统提示词版本的行级差异（version 为空时代表当前生效版本）。',
      domain: 'prompt',
      risk: 'read',
      requiredCapabilities: ['prompt:read'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'prompt',
    },
    execute: async ({ ctx }, input: { fromVersion?: number | null; toVersion?: number | null }) => {
      const diff = await new PromptService(ctx).diff(
        input?.fromVersion ?? null,
        input?.toVersion ?? null,
      )
      return { ok: true, data: diff }
    },
  })

  registry.register({
    meta: {
      name: 'prompt.update',
      title: '更新系统提示词',
      description: '原子创建并激活新的系统提示词版本（支持 expectedVersion 乐观锁）。',
      domain: 'prompt',
      risk: 'write',
      requiredCapabilities: ['prompt:write'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: true,
      targetType: 'prompt',
    },
    getTargetId: (_input, output) => {
      const out = output as { version?: number } | undefined
      return out?.version ? `v${out.version}` : 'system_prompt'
    },
    readBefore: async ({ ctx }) => {
      const prev = await new PromptService(ctx).getEffective()
      return { version: prev.version, source: prev.source, chars: prev.content.length }
    },
    describeAfter: (output) => {
      const out = output as { version?: number; chars?: number; reason?: string }
      return { version: out.version, chars: out.chars, reason: out.reason }
    },
    execute: async (
      { ctx, principal, idempotencyKey },
      input: { content: string; reason?: string; expectedVersion?: number | null },
    ) => {
      const svc = new PromptService(ctx)
      const { saved, previous } = await svc.update({
        content: input.content,
        actorId: principal.userId,
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
      })
      return {
        ok: true,
        data: {
          version: saved.version,
          previousVersion: previous.version,
          previousSource: previous.source,
          chars: saved.content.length,
          reason: saved.reason ?? '',
        },
      }
    },
  })

  registry.register({
    meta: {
      name: 'prompt.rollback',
      title: '回滚系统提示词',
      description: '将生效系统提示词切换回指定历史版本。',
      domain: 'prompt',
      risk: 'write',
      requiredCapabilities: ['prompt:write'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: true,
      targetType: 'prompt',
    },
    getTargetId: (input: { version?: number }) => (input?.version ? `v${input.version}` : 'system_prompt'),
    readBefore: async ({ ctx }) => {
      const prev = await new PromptService(ctx).getEffective()
      return { version: prev.version, source: prev.source }
    },
    execute: async ({ ctx }, input: { version: number; expectedVersion?: number | null }) => {
      const version = Number(input?.version)
      if (!Number.isSafeInteger(version) || version < 1) {
        return { ok: false, error: { code: 'invalid_input', message: '版本号必须是正整数。' } }
      }
      const { restored, previous } = await new PromptService(ctx).rollback({
        version,
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
      })
      if (!restored) {
        return { ok: false, error: { code: 'not_found', message: `系统提示词 v${version} 不存在。` } }
      }
      return {
        ok: true,
        data: {
          version: restored.version,
          previousVersion: previous.version,
          chars: restored.content.length,
        },
      }
    },
  })

  registry.register({
    meta: {
      name: 'prompt.reset',
      title: '重置系统提示词覆盖',
      description: '停用 D1 中的系统提示词覆盖版本，回退到 KV 或插件配置中的默认提示词（保留历史）。',
      domain: 'prompt',
      risk: 'high_risk',
      requiredCapabilities: ['prompt:write'],
      allowOwnerTool: false,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: true,
      requiresConfirmation: true,
      targetType: 'prompt',
    },
    readBefore: async ({ ctx }) => {
      const prev = await new PromptService(ctx).getEffective()
      return { version: prev.version, source: prev.source }
    },
    execute: async ({ ctx }, input: { expectedVersion?: number | null }) => {
      const svc = new PromptService(ctx)
      await svc.reset(input?.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : undefined)
      const next = await svc.getEffective()
      return { ok: true, data: { source: next.source, version: next.version } }
    },
  })

  // ==================== Model Domain ====================
  registry.register({
    meta: {
      name: 'model.list',
      title: '列出可用模型别名',
      description: '从宿主 LLM 服务读取当前可用模型别名列表及当前生效模型。',
      domain: 'model',
      risk: 'read',
      requiredCapabilities: ['model:read'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'model',
    },
    execute: async ({ ctx }) => {
      const config = await resolveConfig(ctx)
      const llm = ctx.service<LLMService>('llm')
      const models = await llm.listModels()
      return {
        ok: true,
        data: {
          current: config.model,
          configured: ctx.config.model,
          models: models.map((m) => ({ alias: m.alias, provider: m.provider, model: m.model, capabilities: m.capabilities })),
        },
      }
    },
  })

  registry.register({
    meta: {
      name: 'model.get',
      title: '查看当前模型配置',
      description: '返回当前生效的模型别名及是否被运行时覆盖。',
      domain: 'model',
      risk: 'read',
      requiredCapabilities: ['model:read'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'model',
    },
    execute: async ({ ctx }) => {
      const config = await resolveConfig(ctx)
      return {
        ok: true,
        data: {
          current: config.model,
          configured: ctx.config.model,
          overridden: config.model !== ctx.config.model,
        },
      }
    },
  })

  registry.register({
    meta: {
      name: 'model.switch',
      title: '切换默认模型别名',
      description: '将运行时默认模型切换为宿主 LLM 服务已配置的模型别名。',
      domain: 'model',
      risk: 'write',
      requiredCapabilities: ['model:write'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: true,
      targetType: 'model',
    },
    getTargetId: (input: { alias?: string }) => input?.alias?.trim() ?? '',
    readBefore: async ({ ctx }) => ({ model: (await resolveConfig(ctx)).model }),
    execute: async ({ ctx }, input: { alias: string }) => {
      const alias = input?.alias?.trim()
      if (!alias) return { ok: false, error: { code: 'invalid_input', message: '模型别名不能为空。' } }
      const llm = ctx.service<LLMService>('llm')
      const models = await llm.listModels()
      if (!models.some((m) => m.alias === alias)) {
        return {
          ok: false,
          error: {
            code: 'unknown_model',
            message: `未找到模型别名「${alias}」。可用别名：${models.map((m) => m.alias).join('、') || '无'}`,
          },
        }
      }
      await patchConfigOverride(ctx.kv, { model: alias }, ctx.config)
      return { ok: true, data: { model: alias } }
    },
  })

  registry.register({
    meta: {
      name: 'model.test',
      title: '测试模型连通性',
      description: '调用宿主 LLM ping 接口测试指定或当前模型的连通性与延迟。',
      domain: 'model',
      risk: 'read',
      requiredCapabilities: ['model:read'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'model',
    },
    execute: async ({ ctx }, input: { alias?: string }) => {
      const config = await resolveConfig(ctx)
      const alias = input?.alias?.trim() || config.model
      const llm = ctx.service<LLMService>('llm')
      const result = await llm.ping({ alias })
      return {
        ok: true,
        data: {
          alias,
          reachable: result.ok,
          latencyMs: result.latency_ms,
          model: result.model,
          provider: result.provider,
          ...(result.error ? { error: result.error } : {}),
        },
      }
    },
  })

  // ==================== Persona Domain ====================
  registry.register({
    meta: {
      name: 'persona.list',
      title: '列出人格与会话绑定',
      description: '查看当前配置的人格列表、默认人格以及各会话的人格绑定状态。',
      domain: 'persona',
      risk: 'read',
      requiredCapabilities: ['persona:read'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'persona',
    },
    execute: async ({ ctx }) => {
      const config = await resolveConfig(ctx)
      const bindings = await listPersonaBindings(ctx.db, 50).catch(() => [])
      return {
        ok: true,
        data: {
          defaultPersona: config.default_persona || '',
          personas: (config.personas ?? []).map((p) => ({
            name: p.name,
            promptChars: p.prompt.length,
            hasToolsFilter: p.tools !== undefined,
            hasSkillsFilter: p.skills !== undefined,
          })),
          bindings: bindings.map((b) => ({ conversation: b.conversation, persona: b.persona, updatedAt: b.updated_at })),
        },
      }
    },
  })

  registry.register({
    meta: {
      name: 'persona.bind',
      title: '绑定会话人格',
      description: '为指定会话绑定或清除人格（persona 传空字符串表示清除）。',
      domain: 'persona',
      risk: 'write',
      requiredCapabilities: ['persona:write'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: true,
      targetType: 'persona_binding',
    },
    getTargetId: (input: { conversation?: string }) => input?.conversation ?? '',
    execute: async ({ ctx }, input: { conversation: string; persona?: string }) => {
      const conversation = input?.conversation?.trim()
      if (!conversation) return { ok: false, error: { code: 'invalid_input', message: '缺少 conversation。' } }
      const persona = input?.persona?.trim() ?? ''
      if (persona) {
        const config = await resolveConfig(ctx)
        if (!(config.personas ?? []).some((p) => p.name.trim() === persona)) {
          return { ok: false, error: { code: 'not_found', message: `没有名为「${persona}」的人格。` } }
        }
      }
      await setPersonaBinding(ctx.db, conversation, persona || undefined)
      return { ok: true, data: { conversation, persona: persona || null } }
    },
  })

  // ==================== Tools Domain ====================
  registry.register({
    meta: {
      name: 'tool.list',
      title: '查看全局工具开关状态',
      description: '列出全局停用与显式启用的工具名单。',
      domain: 'tools',
      risk: 'read',
      requiredCapabilities: ['tools:read'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'tool',
    },
    execute: async ({ ctx }) => {
      const settings = await getToolSettings(ctx.db)
      return { ok: true, data: { disabled: settings.disabled, enabled: settings.enabled ?? [] } }
    },
  })

  registry.register({
    meta: {
      name: 'tool.enable',
      title: '启用指定工具',
      description: '从全局禁用名单中移除工具（插件工具同时加入显式启用名单）。',
      domain: 'tools',
      risk: 'write',
      requiredCapabilities: ['tools:write'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: true,
      targetType: 'tool',
    },
    getTargetId: (input: { name?: string }) => input?.name?.trim() ?? '',
    execute: async ({ ctx }, input: { name: string }) => {
      const name = input?.name?.trim()
      if (!name) return { ok: false, error: { code: 'invalid_input', message: '工具名不能为空。' } }
      const current = await getToolSettings(ctx.db)
      const disabled = current.disabled.filter((item) => item !== name)
      const enabled = name.includes('.')
        ? Array.from(new Set([...(current.enabled ?? []), name]))
        : (current.enabled ?? [])
      await setToolSettings(ctx.db, { ...current, disabled, enabled })
      return { ok: true, data: { name, enabled: true } }
    },
  })

  registry.register({
    meta: {
      name: 'tool.disable',
      title: '停用指定工具',
      description: '将指定工具加入全局禁用名单，立即在后续 Agent run 生效。',
      domain: 'tools',
      risk: 'write',
      requiredCapabilities: ['tools:write'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: true,
      targetType: 'tool',
    },
    getTargetId: (input: { name?: string }) => input?.name?.trim() ?? '',
    execute: async ({ ctx }, input: { name: string }) => {
      const name = input?.name?.trim()
      if (!name) return { ok: false, error: { code: 'invalid_input', message: '工具名不能为空。' } }
      const current = await getToolSettings(ctx.db)
      const disabled = Array.from(new Set([...current.disabled, name]))
      const enabled = (current.enabled ?? []).filter((item) => item !== name)
      await setToolSettings(ctx.db, { ...current, disabled, enabled })
      return { ok: true, data: { name, enabled: false } }
    },
  })

  // ==================== MCP Domain ====================
  registry.register({
    meta: {
      name: 'mcp.list',
      title: '列出已配置的 MCP 服务',
      description: '返回已脱敏的 MCP 服务列表与健康状态（不含密钥）。',
      domain: 'mcp',
      risk: 'read',
      requiredCapabilities: ['mcp:read'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'mcp_server',
    },
    execute: async ({ ctx }) => {
      const gateway = createMCPGateway({ db: ctx.db, logger: ctx.logger })
      const servers = await gateway.store.listPublicServers()
      return { ok: true, data: servers }
    },
  })

  registry.register({
    meta: {
      name: 'mcp.test',
      title: '测试并刷新 MCP 服务',
      description: '执行真实 MCP 握手与工具列表同步，返回连接状态与发现工具数。',
      domain: 'mcp',
      risk: 'write',
      requiredCapabilities: ['mcp:write'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: true,
      targetType: 'mcp_server',
    },
    getTargetId: (input: { id?: string }) => input?.id?.trim() ?? '',
    execute: async ({ ctx }, input: { id: string }) => {
      const id = input?.id?.trim()
      if (!id) return { ok: false, error: { code: 'invalid_input', message: '缺少 MCP 服务 id。' } }
      const gateway = createMCPGateway({ db: ctx.db, logger: ctx.logger })
      try {
        const result = await gateway.manager.testAndSyncServer(id)
        return { ok: result.ok, data: result, ...(!result.ok ? { error: { code: 'mcp_test_failed', message: result.error ?? '连接测试失败' } } : {}) }
      } finally {
        await gateway.close().catch(() => undefined)
      }
    },
  })

  registry.register({
    meta: {
      name: 'mcp.toggle',
      title: '启用或停用 MCP 服务',
      description: '切换指定 MCP 服务的启用状态。',
      domain: 'mcp',
      risk: 'write',
      requiredCapabilities: ['mcp:write'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: true,
      targetType: 'mcp_server',
    },
    getTargetId: (input: { id?: string }) => input?.id?.trim() ?? '',
    execute: async ({ ctx }, input: { id: string; enabled: boolean }) => {
      const id = input?.id?.trim()
      if (!id || typeof input?.enabled !== 'boolean') {
        return { ok: false, error: { code: 'invalid_input', message: '需要 id 和 boolean 类型 enabled。' } }
      }
      const gateway = createMCPGateway({ db: ctx.db, logger: ctx.logger })
      await gateway.store.setServerEnabled(id, input.enabled)
      return { ok: true, data: { id, enabled: input.enabled } }
    },
  })

  // ==================== Skills Domain ====================
  registry.register({
    meta: {
      name: 'skill.list',
      title: '列出 Skills 目录',
      description: '查看所有已注册的内置与自定义 Skills 及启停状态。',
      domain: 'skills',
      risk: 'read',
      requiredCapabilities: ['skills:read'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'skill',
    },
    execute: async ({ ctx }) => {
      const registryObj = new SkillRegistry({ db: ctx.db })
      const skills = await registryObj.listMetadata({ includeDisabled: true })
      return {
        ok: true,
        data: skills.map((s) => ({
          id: s.id,
          name: s.name,
          category: s.category,
          sourceKind: s.sourceKind,
          enabled: s.enabled,
        })),
      }
    },
  })

  registry.register({
    meta: {
      name: 'skill.toggle',
      title: '启用或停用 Skill',
      description: '切换指定技能的启用状态。',
      domain: 'skills',
      risk: 'write',
      requiredCapabilities: ['skills:write'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: true,
      targetType: 'skill',
    },
    getTargetId: (input: { id?: string }) => input?.id?.trim() ?? '',
    execute: async ({ ctx, principal }, input: { id: string; enabled: boolean }) => {
      const id = input?.id?.trim()
      if (!id || typeof input?.enabled !== 'boolean') {
        return { ok: false, error: { code: 'invalid_input', message: '需要 id 和 boolean 类型 enabled。' } }
      }
      const skillRegistry = new SkillRegistry({ db: ctx.db })
      const ok = await skillRegistry.setSkillEnabled(
        {
          userId: principal.userId,
          role: 'owner',
          scene: principal.scene,
          isBotAdmin: principal.isBotAdmin,
        },
        id,
        input.enabled,
      )
      return ok
        ? { ok: true, data: { id, enabled: input.enabled } }
        : { ok: false, error: { code: 'not_found', message: `未找到技能「${id}」。` } }
    },
  })

  // ==================== Memory Domain ====================
  registry.register({
    meta: {
      name: 'memory.stats',
      title: '查看长期记忆统计',
      description: '返回长期记忆总数、状态分布及向量索引状态。',
      domain: 'memory',
      risk: 'read',
      requiredCapabilities: ['memory:read'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'memory',
    },
    execute: async ({ ctx }) => {
      const engine = await createMemoryEngineFromContext(ctx)
      const [stats, embedding, vectorStore] = await Promise.all([
        engine.store.getStats(),
        engine.embeddingProvider.status(),
        engine.vectorStore.status('memory'),
      ])
      return { ok: true, data: { stats, embedding, vectorStore } }
    },
  })

  registry.register({
    meta: {
      name: 'memory.search',
      title: '检索长期记忆',
      description: '按关键词、作用域或用户 ID 查询长期记忆条目。',
      domain: 'memory',
      risk: 'read',
      requiredCapabilities: ['memory:read'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'memory',
    },
    execute: async ({ ctx }, input: { search?: string; scopeType?: 'user' | 'group' | 'global'; limit?: number }) => {
      const engine = await createMemoryEngineFromContext(ctx)
      const items = await engine.store.queryMemories({
        ...(input?.search ? { search: input.search } : {}),
        ...(input?.scopeType ? { scopeType: input.scopeType } : {}),
        status: 'active',
        limit: Math.max(1, Math.min(30, input?.limit ?? 15)),
      })
      return {
        ok: true,
        data: items.map((m) => ({
          id: m.id,
          scopeType: m.scopeType,
          scopeId: m.scopeId,
          memoryType: m.memoryType,
          content: m.content,
          updatedAt: m.updatedAt,
        })),
      }
    },
  })

  // ==================== Tasks / Automation Center Domain ====================
  registry.register({
    meta: {
      name: 'task.list',
      title: '列出全局定时任务',
      description: '列出所有活动和已暂停的定时任务，含投递目标、格式、最近成功与失败次数。',
      domain: 'tasks',
      risk: 'read',
      requiredCapabilities: ['tasks:read'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'task',
    },
    execute: async ({ ctx }, input: { includeCancelled?: boolean; limit?: number }) => {
      const tasks = await listTasks(ctx.db, {
        includePaused: true,
        includeCancelled: Boolean(input?.includeCancelled),
        limit: input?.limit ?? 50,
      })
      return { ok: true, data: tasks }
    },
  })

  registry.register({
    meta: {
      name: 'task.create',
      title: '创建结构化定时任务',
      description: '创建执行与投递解耦的定时任务。prompt 只描述生成内容；delivery 指定 QQ 目标与格式，由后端自动投递。',
      domain: 'tasks',
      risk: 'write',
      requiredCapabilities: ['tasks:write'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: true,
      targetType: 'task',
    },
    getTargetId: (_input, output) => (output as { id?: string } | undefined)?.id ?? '',
    execute: async (
      { ctx, principal },
      input: {
        name?: string
        prompt: string
        cron?: string
        timezone?: string
        dueAt?: number
        repeatSeconds?: number
        model?: string
        allowedTools?: string[]
        skills?: string[]
        timeoutMs?: number
        delivery?: {
          enabled?: boolean
          scene: ReplyScene
          targetId: string
          format?: TaskDeliveryFormat
          retryLimit?: number
        }
      },
    ) => {
      const config = await resolveConfig(ctx)
      const deliveryEnabled = input.delivery?.enabled !== false && Boolean(input.delivery?.targetId?.trim())
      const scene = (input.delivery?.scene ?? (principal.scene === 'admin' ? 'group' : principal.scene)) as ReplyScene
      const targetId = input.delivery?.targetId?.trim() || principal.targetId || principal.userId
      const targetScope = `${scene}:${targetId}`
      const authority = buildTaskAuthoritySnapshot(principal, targetScope, {
        allowProactiveDelivery: deliveryEnabled,
      })
      const task = await createStructuredTask(ctx.db, {
        ...(input.name ? { name: input.name } : {}),
        conversation: `${scene}:${targetId}`,
        scene,
        targetId,
        prompt: input.prompt,
        ...(input.cron ? { cronExpr: input.cron } : {}),
        ...(input.dueAt !== undefined ? { dueAt: input.dueAt } : {}),
        ...(input.repeatSeconds !== undefined ? { repeatSeconds: input.repeatSeconds } : {}),
        timezone: input.timezone || config.timezone,
        ...(input.model ? { model: input.model } : {}),
        ...(input.allowedTools ? { allowedTools: input.allowedTools } : {}),
        ...(input.skills ? { skills: input.skills } : {}),
        ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
        authority,
        delivery: deliveryEnabled
          ? {
              enabled: true,
              scene,
              targetId,
              format: input.delivery?.format === 'text' ? 'text' : 'markdown',
              retryLimit: input.delivery?.retryLimit ?? 3,
            }
          : null,
        createdBy: principal.userId,
      })
      return { ok: true, data: task }
    },
  })

  registry.register({
    meta: {
      name: 'task.update',
      title: '编辑定时任务',
      description: '修改任务名称、时间表（cron/timezone）、prompt、模型或交付目标与格式。',
      domain: 'tasks',
      risk: 'write',
      requiredCapabilities: ['tasks:write'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: true,
      targetType: 'task',
    },
    getTargetId: (input: { id?: string }) => input?.id ?? '',
    readBefore: async ({ ctx }, input: { id: string }) => {
      const existing = await getTaskById(ctx.db, input.id)
      return existing ? { name: existing.name, cronExpr: existing.cronExpr, delivery: existing.delivery, enabled: existing.enabled } : null
    },
    execute: async (
      { ctx, principal },
      input: {
        id: string
        name?: string
        prompt?: string
        cron?: string | null
        timezone?: string
        model?: string | null
        allowedTools?: string[]
        skills?: string[]
        timeoutMs?: number
        enabled?: boolean
        delivery?: {
          enabled: boolean
          scene: ReplyScene
          targetId: string
          format?: TaskDeliveryFormat
          retryLimit?: number
        } | null
      },
    ) => {
      const existing = await getTaskById(ctx.db, input.id)
      if (!existing) return { ok: false, error: { code: 'not_found', message: '未找到该定时任务。' } }

      const nextDelivery =
        input.delivery === undefined
          ? existing.delivery
          : input.delivery === null
            ? null
            : {
                enabled: input.delivery.enabled,
                channel: 'qq' as const,
                scene: input.delivery.scene,
                targetId: input.delivery.targetId.trim(),
                format: (input.delivery.format === 'text' ? 'text' : 'markdown') as TaskDeliveryFormat,
                retryLimit: Math.max(1, Math.min(5, Math.trunc(input.delivery.retryLimit ?? 3))),
              }

      const nextTargetScope = nextDelivery?.enabled
        ? `${nextDelivery.scene}:${nextDelivery.targetId}`
        : `${existing.scene}:${existing.targetId}`

      const updatedAuthority =
        input.delivery !== undefined
          ? buildTaskAuthoritySnapshot(principal, nextTargetScope, {
              allowProactiveDelivery: Boolean(nextDelivery?.enabled),
            })
          : undefined

      const updated = await updateStructuredTask(ctx.db, input.id, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        ...(input.cron !== undefined ? { cronExpr: input.cron } : {}),
        ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.allowedTools !== undefined ? { allowedTools: input.allowedTools } : {}),
        ...(input.skills !== undefined ? { skills: input.skills } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.delivery !== undefined ? { delivery: nextDelivery } : {}),
        ...(updatedAuthority ? { authority: updatedAuthority } : {}),
      })
      return { ok: true, data: updated }
    },
  })

  registry.register({
    meta: {
      name: 'task.pause',
      title: '暂停定时任务',
      description: '暂停指定的定时任务，保留任务定义与历史记录。',
      domain: 'tasks',
      risk: 'write',
      requiredCapabilities: ['tasks:write'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: true,
      targetType: 'task',
    },
    getTargetId: (input: { id?: string }) => input?.id ?? '',
    execute: async ({ ctx }, input: { id: string }) => {
      const ok = await setTaskEnabled(ctx.db, input.id, false)
      return ok
        ? { ok: true, data: { id: input.id, enabled: false } }
        : { ok: false, error: { code: 'not_found', message: '任务不存在或已取消。' } }
    },
  })

  registry.register({
    meta: {
      name: 'task.resume',
      title: '恢复定时任务',
      description: '恢复已暂停的定时任务（先校验授权有效性）。',
      domain: 'tasks',
      risk: 'write',
      requiredCapabilities: ['tasks:write'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: true,
      targetType: 'task',
    },
    getTargetId: (input: { id?: string }) => input?.id ?? '',
    execute: async ({ ctx }, input: { id: string }) => {
      const task = await getTaskById(ctx.db, input.id)
      if (!task) return { ok: false, error: { code: 'not_found', message: '任务不存在。' } }
      const auth = verifyTaskAuthority({
        task,
        trustedConfig: ctx.config,
        botAdmins: ctx.botAdmins ?? [],
      })
      if (!auth.allowed) {
        return { ok: false, error: { code: 'task_authority_denied', message: auth.reason ?? '授权校验未通过，无法恢复。' } }
      }
      const ok = await setTaskEnabled(ctx.db, input.id, true)
      return ok
        ? { ok: true, data: { id: input.id, enabled: true } }
        : { ok: false, error: { code: 'not_found', message: '任务不存在或已取消。' } }
    },
  })

  registry.register({
    meta: {
      name: 'task.cancel',
      title: '取消定时任务',
      description: '永久取消指定的定时任务。',
      domain: 'tasks',
      risk: 'write',
      requiredCapabilities: ['tasks:write'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: true,
      targetType: 'task',
    },
    getTargetId: (input: { id?: string }) => input?.id ?? '',
    execute: async ({ ctx }, input: { id: string }) => {
      const ok = await cancelTaskById(ctx.db, input.id)
      return ok
        ? { ok: true, data: { id: input.id, cancelled: true } }
        : { ok: false, error: { code: 'not_found', message: '任务不存在、已结束或已取消。' } }
    },
  })

  registry.register({
    meta: {
      name: 'task.runs',
      title: '查看定时任务运行历史',
      description: '查看指定定时任务的执行与交付历史（含生成状态、QQ 回执、错误原因）。',
      domain: 'tasks',
      risk: 'read',
      requiredCapabilities: ['tasks:read'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'task',
    },
    execute: async ({ ctx }, input: { id: string; limit?: number }) => {
      const runs = await listScheduleRuns(ctx.db, input.id, input.limit ?? 20)
      const enriched = await Promise.all(
        runs.map(async (run) => ({
          ...run,
          outbox: await listOutboxForRun(ctx.db, run.id).catch(() => []),
        })),
      )
      return { ok: true, data: enriched }
    },
  })

  registry.register({
    meta: {
      name: 'task.trigger',
      title: '立即执行定时任务',
      description: '立即手动触发一次定时任务（不影响其正常 cron 排期）。',
      domain: 'tasks',
      risk: 'write',
      requiredCapabilities: ['tasks:write'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: true,
      targetType: 'task',
    },
    getTargetId: (input: { id?: string }) => input?.id ?? '',
    execute: async ({ ctx }, input: { id: string }) => {
      const task = await getTaskById(ctx.db, input.id)
      if (!task) return { ok: false, error: { code: 'not_found', message: '任务不存在。' } }
      const config = await resolveConfig(ctx)
      const llm = ctx.service<LLMService>('llm')
      const result = await executeStructuredTask({
        ctx,
        config,
        llm,
        task,
        scheduledAt: Date.now(),
        advance: false,
      })
      return {
        ok: result.status !== 'AUTH_DENIED' && result.status !== 'GENERATION_FAILED',
        data: result,
        ...(result.error && (result.status === 'AUTH_DENIED' || result.status === 'GENERATION_FAILED')
          ? { error: { code: result.status.toLowerCase(), message: result.error } }
          : {}),
      }
    },
  })

  registry.register({
    meta: {
      name: 'task.redeliver',
      title: '仅重新投递已生成内容',
      description: '不重新调用模型，直接重新投递已持久化保存在 Outbox 中的内容。默认拒绝重发结果未知（UNKNOWN）的条目。',
      domain: 'tasks',
      risk: 'write',
      requiredCapabilities: ['tasks:write'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: true,
      targetType: 'schedule_run',
    },
    getTargetId: (input: { runId?: string }) => input?.runId ?? '',
    execute: async ({ ctx }, input: { runId: string; allowUnknown?: boolean }) => {
      const run = await getScheduleRunById(ctx.db, input.runId)
      if (!run) return { ok: false, error: { code: 'not_found', message: '未找到该运行记录。' } }
      const requeued = await requeueRunDelivery(ctx.db, input.runId, {
        allowUnknown: Boolean(input.allowUnknown),
      })
      if (requeued.requeued === 0) {
        return {
          ok: false,
          error: {
            code: requeued.blockedUnknown > 0 ? 'delivery_unknown_blocked' : 'nothing_to_redeliver',
            message:
              requeued.blockedUnknown > 0
                ? '存在结果未知（UNKNOWN）的投递分片，请核验群内未收到后再显式传入 allowUnknown=true 重投。'
                : '没有需要重新投递的失败分片。',
          },
        }
      }
      const summary = await deliverRunOutbox(
        ctx.db,
        input.runId,
        createQqOutboxSender(ctx),
        `redeliver:${run.id}`,
        ctx.logger,
      )
      return { ok: summary.status === 'DELIVERED', data: { ...requeued, delivery: summary } }
    },
  })

  // ==================== Runtime & Diagnostics Domain ====================
  registry.register({
    meta: {
      name: 'runtime.status',
      title: '查看系统运行状态',
      description: '聚合当前模型、提示词来源、工具/记忆/MCP/定时任务开关与健康状态。',
      domain: 'runtime',
      risk: 'read',
      requiredCapabilities: ['control:read'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'runtime',
    },
    execute: async ({ ctx }) => {
      const config = await resolveConfig(ctx)
      const prompt = await new PromptService(ctx).getEffective()
      const tasks = await listTasks(ctx.db, { includePaused: true, limit: 100 }).catch(() => [])
      let llmOk = false
      let llmError: string | undefined
      try {
        await ctx.service<LLMService>('llm').listModels()
        llmOk = true
      } catch (error) {
        llmError = error instanceof Error ? error.message : String(error)
      }
      return {
        ok: true,
        data: {
          model: config.model,
          llmOk,
          ...(llmError ? { llmError } : {}),
          promptSource: prompt.source,
          promptVersion: prompt.version,
          features: {
            tools: config.enable_tools,
            vfs: config.enable_vfs,
            schedule: config.enable_schedule,
            skills: config.enable_skills,
            memory: config.enable_memory,
            mcp: config.enable_mcp,
            artifacts: config.enable_artifacts,
            toolAudit: config.enable_audit,
          },
          tasks: {
            total: tasks.length,
            active: tasks.filter((t) => t.enabled).length,
            paused: tasks.filter((t) => !t.enabled).length,
            failing: tasks.filter((t) => t.consecutiveFailures > 0).length,
          },
        },
      }
    },
  })

  registry.register({
    meta: {
      name: 'runtime.metrics',
      title: '查看近期用量统计',
      description: '返回最近 7 天的对话、失败、工具调用和 token 用量统计。',
      domain: 'runtime',
      risk: 'read',
      requiredCapabilities: ['control:read'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'runtime',
    },
    execute: async ({ ctx }) => {
      const stats = await listDailyStats(ctx.db, 7).catch(() => [])
      return { ok: true, data: stats }
    },
  })

  // ==================== Audit Domain ====================
  registry.register({
    meta: {
      name: 'audit.list',
      title: '查询控制平面审计账本',
      description: '查询强制记录的高权限管理操作审计日志（独立于 enable_audit）。',
      domain: 'audit',
      risk: 'read',
      requiredCapabilities: ['audit:read'],
      allowOwnerTool: true,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'control_audit',
    },
    execute: async ({ ctx }, input: { limit?: number; operation?: string; status?: string }) => {
      const rows = await listControlAudit(ctx.db, {
        limit: input?.limit ?? 30,
        ...(input?.operation ? { operation: input.operation } : {}),
        ...(input?.status ? { status: input.status } : {}),
      })
      return { ok: true, data: rows }
    },
  })

  registry.register({
    meta: {
      name: 'audit.get',
      title: '查看单条审计详情',
      description: '按 ID 查询控制平面审计日志详情。',
      domain: 'audit',
      risk: 'read',
      requiredCapabilities: ['audit:read'],
      allowOwnerTool: false,
      allowDashboard: true,
      allowAdminCommand: true,
      auditRequired: false,
      targetType: 'control_audit',
    },
    execute: async ({ ctx }, input: { id: string }) => {
      const row = await getControlAudit(ctx.db, input.id)
      return row
        ? { ok: true, data: row }
        : { ok: false, error: { code: 'not_found', message: '未找到该审计记录。' } }
    },
  })

  const dispatcher = new ControlPlaneDispatcher(registry)
  return {
    registry,
    dispatcher,
    dispatch: (operation, context, input) => dispatcher.dispatch(operation, context, input),
  }
}

export function getControlPlane(): ControlPlane {
  cachedPlane ??= createControlPlane()
  return cachedPlane
}

/** Helper to read effective config with immutable owner_user_id guarantee. */
export async function getEffectiveControlConfig(
  ctx: { kv: Parameters<typeof resolveConfig>[0]['kv']; config: AgentConfig },
): Promise<AgentConfig> {
  return resolveConfig(ctx as Parameters<typeof resolveConfig>[0])
}
