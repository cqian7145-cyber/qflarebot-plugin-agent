/**
 * 师尊专属管理员快捷入口（已接入 Control Plane V2.0：统一 Principal Resolver、
 * PromptService、Automation Center 与强制审计账本）。
 *
 * 安全边界：
 * - 仅 QQ 私聊（c2c）允许使用；
 * - 每条命令都用平台 Session.userId 与可信宿主 ctx.config / ctx.botAdmins 校验；
 * - 不依赖模型声明的身份，不依赖可伪造的“管理模式”会话状态；
 * - 全局记忆写入仍经过 MemoryPolicy，删除/停用要求显式 --confirm；
 * - 所有管理变更统一写入 `{control_audit}`（独立于 `enable_audit`）。
 */
import type { PluginContext, Session } from '@qqbot/sdk'
import type { AgentConfig } from './config/index.js'
import { createMemoryEngineFromContext } from './memory/engine.js'
import { resolvePrincipal, type ResolvedPrincipal } from './authorization/principal.js'
import { getControlPlane } from './control-plane/index.js'
import { PromptService } from './control-plane/services/prompt.js'
import { recordControlAudit } from './control-plane/audit.js'
import type { MemoryActor, MemoryCreateInput } from './memory/types.js'
import { getToolSettings } from './store/d1.js'
import { listAllPluginTools, setPluginToolEnabled } from './plugin-tools.js'
import {
  listAllFragments,
  removeFragment,
  upsertFragment,
} from './prompt-fragments.js'

const GLOBAL_PERSONA_KEY = 'admin:global-persona'
const GLOBAL_PERSONA_PRIORITY = 1_000

export function isBotAdminDirectMessage(session: Pick<Session, 'scene' | 'userId'>, botAdmins: readonly string[]): boolean {
  return session.scene === 'c2c' && Boolean(session.userId) && botAdmins.includes(session.userId)
}

function adminActor(session: Session): MemoryActor {
  return {
    userId: session.userId,
    scene: 'c2c',
    targetId: session.targetId,
    memberRole: 'owner',
    isBotAdmin: true,
  }
}

function helpText(): string {
  return [
    '师尊管理快捷入口（仅管理员 QQ 私聊可用）',
    '',
    '/admin status                                  查看系统状态与提示词来源',
    '/admin model [list|switch <别名>|test [别名]]   模型管理与连通测试',
    '/admin audit [数量]                             查看控制平面强制审计账本',
    '',
    '/admin memory list [关键词]                     查看全局核心记忆',
    '/admin memory add <内容>                        新增全局核心记忆',
    '/admin memory update <ID> <内容>                修改全局核心记忆',
    '/admin memory delete <ID> --confirm             软删除全局核心记忆',
    '',
    '/admin prompt show                              查看当前生效提示词及来源',
    '/admin prompt set <完整内容> [--confirm]        预览/应用新版本',
    '/admin prompt history                           查看历史版本',
    '/admin prompt proposals                         查看待确认的提示词提案',
    '/admin prompt reset --confirm                   回退到默认提示词',
    '/admin prompt apply <提案ID> --confirm          应用提示词提案',
    '/admin prompt rollback <版本> --confirm         回滚到指定版本',
    '',
    '/admin persona show                             查看全局人格规则',
    '/admin persona set <内容>                       设置全局人格规则',
    '/admin persona remove --confirm                 删除全局人格规则',
    '',
    '/admin tasks                                    查看全局定时任务',
    '/admin tasks pause <ID> --confirm               暂停任务',
    '/admin tasks resume <ID> --confirm              恢复任务（重校验授权）',
    '/admin tasks runs <ID>                          查看任务运行与投递回执',
    '/admin tasks redeliver <RunID> --confirm        仅重投已保存内容',
    '/admin tasks cancel <ID> --confirm              取消全局定时任务',
    '',
    '/admin tools                                    查看插件工具与开关',
    '/admin tools enable <完整工具名> --confirm',
    '/admin tools disable <完整工具名> --confirm',
    '',
    '每条命令都会重新校验管理员身份并记录控制平面审计；无需维持管理会话状态。',
  ].join('\n')
}

function splitHead(input: string): { head: string; rest: string } {
  const value = input.trim()
  const index = value.search(/\s/)
  return index < 0 ? { head: value, rest: '' } : { head: value.slice(0, index), rest: value.slice(index).trim() }
}

function confirmed(value: string): boolean {
  return /(?:^|\s)--confirm\s*$/.test(value)
}

function stripConfirm(value: string): string {
  return value.replace(/\s+--confirm\s*$/, '').trim()
}

async function auditShortcut(
  ctx: PluginContext<AgentConfig>,
  principal: ResolvedPrincipal,
  operation: string,
  targetType: string,
  targetId: string,
  status: 'success' | 'failed' | 'denied',
  errorMessage?: string,
  after?: unknown,
): Promise<void> {
  if (!ctx.db || typeof ctx.db.run !== 'function') return
  await recordControlAudit(ctx.db, {
    actorId: principal.userId || '(missing)',
    actorRole: principal.role,
    entrypoint: 'admin_command',
    operation,
    targetType,
    targetId,
    status,
    ...(errorMessage ? { errorMessage } : {}),
    ...(after !== undefined ? { after } : {}),
  }).catch(() => undefined)
}

export async function handleAdminShortcut(
  session: Session,
  ctx: PluginContext<AgentConfig>,
  rawArgs: string,
): Promise<string> {
  const principal = resolvePrincipal(
    { scene: session.scene, userId: session.userId, targetId: session.targetId },
    ctx.config,
    ctx.botAdmins ?? [],
  )

  if (!isBotAdminDirectMessage(session, ctx.botAdmins ?? [])) {
    ctx.logger.warn('拒绝未授权的 Admin Shortcut 调用', {
      scene: session.scene,
      actorId: session.userId || '(missing)',
    })
    await auditShortcut(
      ctx,
      principal,
      'admin.shortcut',
      'command',
      rawArgs.slice(0, 60),
      'denied',
      '非 Bot Admin 私聊调用',
    )
    return session.scene === 'c2c'
      ? '师尊管理入口拒绝访问：当前 QQ 用户不在 Bot Admin 白名单中。'
      : '师尊管理入口只允许通过 QQ 私聊使用。'
  }

  const { head: area, rest } = splitHead(rawArgs)
  if (!area || area === 'help') return helpText()

  const plane = getControlPlane()

  try {
    switch (area.toLowerCase()) {
      case 'status': {
        const res = await plane.dispatch(
          'runtime.status',
          { ctx, principal, entrypoint: 'admin_command' },
          {},
        )
        if (!res.ok) return `读取状态失败：${res.error?.message}`
        const s = res.data as {
          model: string
          llmOk: boolean
          llmError?: string
          promptSource: string
          promptVersion: number | null
          tasks: { total: number; active: number; paused: number; failing: number }
        }
        return [
          '系统运行状态：',
          `- 当前模型：${s.model}（LLM：${s.llmOk ? '正常' : `异常：${s.llmError ?? '未知'}`}）`,
          `- 系统提示词来源：${s.promptSource}${s.promptVersion ? ` (v${s.promptVersion})` : ''}`,
          `- 定时任务：总计 ${s.tasks.total} / 启用 ${s.tasks.active} / 暂停 ${s.tasks.paused} / 异常 ${s.tasks.failing}`,
        ].join('\n')
      }
      case 'model':
        return handleModel(ctx, principal, rest)
      case 'audit':
        return handleAudit(ctx, principal, rest)
      case 'prompt':
        if (!principal.isVerifiedOwner) {
          await auditShortcut(ctx, principal, 'prompt', 'prompt', 'system_prompt', 'denied', '需要已验证 Owner 身份')
          return '系统提示词管理仅限已配置且通过 Bot Admin 白名单验证的 Owner 使用。请在 Agent 配置中设置 Owner QQ OpenID。'
        }
        return handleSystemPrompt(ctx, principal, rest)
      case 'memory':
        return handleMemory(session, ctx, principal, rest)
      case 'persona':
        return handlePersona(ctx, principal, rest)
      case 'tasks':
        return handleTasks(ctx, principal, rest)
      case 'tools':
        return handleTools(ctx, principal, rest)
      default:
        return `未知管理模块：${area}\n\n${helpText()}`
    }
  } catch (error) {
    ctx.logger.error('Admin Shortcut 执行失败', {
      area,
      error: error instanceof Error ? error.message : String(error),
    })
    return `管理操作失败：${error instanceof Error ? error.message : String(error)}`
  }
}

async function handleModel(
  ctx: PluginContext<AgentConfig>,
  principal: ResolvedPrincipal,
  raw: string,
): Promise<string> {
  const plane = getControlPlane()
  const { head: action, rest } = splitHead(raw)
  if (!action || action === 'list') {
    const res = await plane.dispatch('model.list', { ctx, principal, entrypoint: 'admin_command' }, {})
    if (!res.ok) return `读取模型失败：${res.error?.message}`
    const d = res.data as { current: string; configured: string; models: Array<{ alias: string; provider: string; model: string }> }
    return [
      `当前模型：${d.current}${d.current !== d.configured ? `（配置默认：${d.configured}）` : ''}`,
      ...d.models.map((m) => `- ${m.alias} (${m.provider}/${m.model})`),
    ].join('\n')
  }
  if (action === 'switch') {
    const alias = stripConfirm(rest)
    if (!alias) return '用法：/admin model switch <别名> --confirm'
    if (!confirmed(rest)) return `即将把默认模型切换为「${alias}」。确认后执行：/admin model switch ${alias} --confirm`
    const res = await plane.dispatch('model.switch', { ctx, principal, entrypoint: 'admin_command', confirmed: true }, { alias })
    return res.ok ? `默认模型已切换为「${alias}」。` : `切换失败：${res.error?.message}`
  }
  if (action === 'test') {
    const alias = rest.trim() || undefined
    const res = await plane.dispatch('model.test', { ctx, principal, entrypoint: 'admin_command' }, { alias })
    if (!res.ok) return `测试失败：${res.error?.message}`
    const d = res.data as { alias: string; reachable: boolean; latencyMs?: number; error?: string }
    return d.reachable
      ? `模型 ${d.alias} 连通正常（延迟 ${d.latencyMs ?? 0}ms）。`
      : `模型 ${d.alias} 测试失败：${d.error ?? '未知错误'}`
  }
  return '支持：list、switch <别名> --confirm、test [别名]。'
}

async function handleAudit(
  ctx: PluginContext<AgentConfig>,
  principal: ResolvedPrincipal,
  raw: string,
): Promise<string> {
  const limit = Math.max(1, Math.min(30, Number(raw.trim()) || 10))
  const res = await getControlPlane().dispatch(
    'audit.list',
    { ctx, principal, entrypoint: 'admin_command' },
    { limit },
  )
  if (!res.ok) return `查询审计失败：${res.error?.message}`
  const rows = (res.data as Array<{
    operation: string
    actor_id: string
    entrypoint: string
    status: string
    target_id: string
    created_at: number
  }>) ?? []
  if (!rows.length) return '暂无控制平面审计记录。'
  return [
    `最近 ${rows.length} 条控制平面审计记录：`,
    ...rows.map((r) => `[${r.status}] ${new Date(r.created_at).toISOString()} | ${r.entrypoint} | ${r.operation} | ${r.target_id || '-'}`),
  ].join('\n')
}

async function handleMemory(
  session: Session,
  ctx: PluginContext<AgentConfig>,
  principal: ResolvedPrincipal,
  raw: string,
): Promise<string> {
  const { head: action, rest } = splitHead(raw)
  const engine = await createMemoryEngineFromContext(ctx)
  const actor = adminActor(session)

  if (!action || action === 'list') {
    const rows = await engine.store.queryMemories({
      scopeType: 'global',
      scopeId: 'bot',
      memoryType: 'core',
      status: 'active',
      search: rest || undefined,
      limit: 20,
    })
    if (!rows.length) return '当前没有匹配的全局核心记忆。'
    return ['全局核心记忆：', ...rows.map((row, i) =>
      `${i + 1}. [${row.id}] ${row.content}`,
    )].join('\n')
  }

  if (action === 'add') {
    if (!rest) return '用法：/admin memory add <内容>'
    const input: MemoryCreateInput = engine.policy.enforceCreateInput(actor, {
      userId: 'bot',
      scopeType: 'global',
      scopeId: 'bot',
      memoryType: 'core',
      content: rest,
      sourceType: 'admin',
      originScene: 'admin',
      originTargetId: 'bot',
      importance: 1,
      confidence: 1,
    })
    const saved = await engine.store.createMemory(input, session.userId)
    await auditShortcut(ctx, principal, 'memory.add', 'memory', saved.id, 'success', undefined, { chars: rest.length })
    return `全局核心记忆已保存。\nID：${saved.id}`
  }

  if (action === 'update') {
    const { head: id, rest: content } = splitHead(rest)
    if (!id || !content) return '用法：/admin memory update <ID> <内容>'
    const existing = await engine.store.getMemory(id)
    if (!existing || existing.status === 'deleted' || existing.scopeType !== 'global' || existing.scopeId !== 'bot') {
      return '未找到对应的全局核心记忆。'
    }
    const auth = engine.policy.authorizeMutation(actor, existing)
    if (!auth.allowed) return `权限拒绝：${auth.reason}`
    const updated = await engine.store.updateMemory(id, { content, memoryType: 'core' }, session.userId, 'admin-shortcut')
    await auditShortcut(ctx, principal, 'memory.update', 'memory', id, updated ? 'success' : 'failed')
    return updated ? `全局核心记忆已更新。\nID：${updated.id}` : '更新失败：记忆不存在。'
  }

  if (action === 'delete') {
    const id = stripConfirm(rest)
    if (!id) return '用法：/admin memory delete <ID> --confirm'
    if (!confirmed(rest)) return `即将软删除全局记忆 ${id}。确认后执行：/admin memory delete ${id} --confirm`
    const existing = await engine.store.getMemory(id)
    if (!existing || existing.status === 'deleted' || existing.scopeType !== 'global' || existing.scopeId !== 'bot') {
      return '未找到对应的全局核心记忆。'
    }
    const auth = engine.policy.authorizeMutation(actor, existing)
    if (!auth.allowed) return `权限拒绝：${auth.reason}`
    const deleted = await engine.store.deleteMemory(id, session.userId, false)
    await auditShortcut(ctx, principal, 'memory.delete', 'memory', id, deleted ? 'success' : 'failed')
    return deleted ? `全局核心记忆已软删除：${id}` : '删除失败：记忆不存在。'
  }

  return '支持：list、add、update、delete。\n' + helpText()
}

async function handlePersona(
  ctx: PluginContext<AgentConfig>,
  principal: ResolvedPrincipal,
  raw: string,
): Promise<string> {
  const { head: action, rest } = splitHead(raw)
  const existing = (await listAllFragments(ctx.db)).find((item) => item.plugin === GLOBAL_PERSONA_KEY)

  if (!action || action === 'show') {
    return existing?.enabled
      ? `当前全局人格规则：\n${existing.fragment}`
      : '尚未设置全局人格规则。使用 /admin persona set <内容> 设置。'
  }
  if (action === 'set') {
    if (!rest) return '用法：/admin persona set <内容>'
    await upsertFragment(ctx.db, {
      plugin: GLOBAL_PERSONA_KEY,
      fragment: rest,
      priority: GLOBAL_PERSONA_PRIORITY,
    })
    await auditShortcut(ctx, principal, 'persona.set_global', 'prompt_fragment', GLOBAL_PERSONA_KEY, 'success')
    return '全局人格规则已保存，并将在后续 Agent 对话中注入。'
  }
  if (action === 'remove') {
    if (!confirmed(rest)) return '删除全局人格规则会影响所有会话。确认后执行：/admin persona remove --confirm'
    if (!existing) return '当前没有全局人格规则。'
    await removeFragment(ctx.db, GLOBAL_PERSONA_KEY)
    await auditShortcut(ctx, principal, 'persona.remove_global', 'prompt_fragment', GLOBAL_PERSONA_KEY, 'success')
    return '全局人格规则已删除。'
  }
  return '支持：show、set、remove。'
}

async function handleTasks(
  ctx: PluginContext<AgentConfig>,
  principal: ResolvedPrincipal,
  raw: string,
): Promise<string> {
  const plane = getControlPlane()
  const { head: action, rest } = splitHead(raw)
  if (!action || action === 'list') {
    const res = await plane.dispatch('task.list', { ctx, principal, entrypoint: 'admin_command' }, { limit: 50 })
    if (!res.ok) return `读取任务失败：${res.error?.message}`
    const rows = (res.data as Array<{
      id: string
      name: string
      dueAt: number
      cronExpr: string | null
      timezone: string
      enabled: boolean
      delivery: { enabled: boolean; scene: string; targetId: string; format: string } | null
      consecutiveFailures: number
      prompt: string
    }>) ?? []
    if (!rows.length) return '当前没有定时任务。'
    return ['全局定时任务：', ...rows.map((row) => {
      const label = row.name ? `${row.name} ` : ''
      const scheduleText = row.cronExpr ? `cron:${row.cronExpr}(${row.timezone})` : new Date(row.dueAt).toISOString()
      const targetText = row.delivery?.enabled ? `→ ${row.delivery.scene}:${row.delivery.targetId}(${row.delivery.format})` : '→ 本会话'
      const failText = row.consecutiveFailures > 0 ? ` | 连续失败:${row.consecutiveFailures}` : ''
      return `[${row.enabled ? '启用' : '暂停'}] ${label}[${row.id}] ${scheduleText} ${targetText}${failText}\n  ${row.prompt.slice(0, 80)}`
    })].join('\n')
  }
  if (action === 'pause' || action === 'resume' || action === 'cancel') {
    const id = stripConfirm(rest)
    if (!id) return `用法：/admin tasks ${action} <ID> --confirm`
    if (!confirmed(rest)) return `即将 ${action} 定时任务 ${id}。确认后执行：/admin tasks ${action} ${id} --confirm`
    const res = await plane.dispatch(`task.${action}`, { ctx, principal, entrypoint: 'admin_command', confirmed: true }, { id })
    return res.ok ? `定时任务已执行 ${action}：${id}` : `操作失败：${res.error?.message}`
  }
  if (action === 'runs') {
    const id = rest.trim()
    if (!id) return '用法：/admin tasks runs <任务ID>'
    const res = await plane.dispatch('task.runs', { ctx, principal, entrypoint: 'admin_command' }, { id, limit: 10 })
    if (!res.ok) return `查询运行历史失败：${res.error?.message}`
    const runs = (res.data as Array<{
      id: string
      status: string
      scheduled_at: number
      last_message_id: string | null
      error_message: string | null
    }>) ?? []
    if (!runs.length) return '该任务暂无运行记录。'
    return [
      `任务 ${id} 最近运行记录：`,
      ...runs.map((r) => `[${r.status}] run=${r.id} | ${new Date(r.scheduled_at).toISOString()}${r.last_message_id ? ` | msgId=${r.last_message_id}` : ''}${r.error_message ? ` | 错误：${r.error_message}` : ''}`),
    ].join('\n')
  }
  if (action === 'redeliver') {
    const runId = stripConfirm(rest)
    if (!runId) return '用法：/admin tasks redeliver <RunID> --confirm'
    if (!confirmed(rest)) return `将重新投递运行记录 ${runId} 的已保存内容（不重新调模型）。确认后执行：/admin tasks redeliver ${runId} --confirm`
    const res = await plane.dispatch('task.redeliver', { ctx, principal, entrypoint: 'admin_command', confirmed: true }, { runId })
    return res.ok ? `已重新投递运行记录：${runId}` : `重投失败：${res.error?.message}`
  }
  return '支持：list、pause、resume、runs、redeliver、cancel。'
}

async function handleTools(
  ctx: PluginContext<AgentConfig>,
  principal: ResolvedPrincipal,
  raw: string,
): Promise<string> {
  const { head: action, rest } = splitHead(raw)
  if (!action) {
    const [tools, settings] = await Promise.all([
      listAllPluginTools(ctx.db),
      getToolSettings(ctx.db),
    ])
    if (!tools.length) return '当前没有注册的插件工具。'
    return [
      '插件工具（不包含 MCP 远程工具）：',
      ...tools.map((tool) =>
        `[${tool.enabled && !settings.disabled.includes(tool.fullName) ? '启用' : '停用'}] ${tool.fullName} | level=${tool.level} | ${tool.sideEffect}`,
      ),
      '',
      '使用 /admin tools enable|disable <完整工具名> --confirm 修改插件工具开关。',
    ].join('\n')
  }

  if (action === 'enable' || action === 'disable') {
    if (!confirmed(rest)) return `修改工具权限属于全局操作。确认后执行：/admin tools ${action} ${rest} --confirm`
    const fullName = stripConfirm(rest)
    if (!fullName) return `用法：/admin tools ${action} <完整工具名> --confirm`
    const tools = await listAllPluginTools(ctx.db)
    if (!tools.some((tool) => tool.fullName === fullName)) return '没有找到这个插件工具。'
    await setPluginToolEnabled(ctx.db, fullName, action === 'enable')
    await auditShortcut(ctx, principal, `tool.${action}`, 'tool', fullName, 'success')
    return `插件工具 ${fullName} 已${action === 'enable' ? '启用' : '停用'}。`
  }
  return '支持：查看、enable、disable。'
}

async function handleSystemPrompt(
  ctx: PluginContext<AgentConfig>,
  principal: ResolvedPrincipal,
  raw: string,
): Promise<string> {
  const plane = getControlPlane()
  const promptSvc = new PromptService(ctx)
  const { head: action, rest } = splitHead(raw)

  if (!action || action === 'show') {
    const effective = await promptSvc.getEffective()
    const sourceLabel =
      effective.source === 'd1'
        ? `D1 版本 v${effective.version}`
        : effective.source === 'kv'
          ? 'KV 运行时覆盖'
          : '宿主插件配置'
    return `当前生效系统提示词来源：${sourceLabel}\n\n${effective.content}`
  }

  if (action === 'proposals') {
    const proposals = await promptSvc.listProposals(10)
    if (!proposals.length) return '当前没有待确认的系统提示词提案。'
    return [
      '待确认的系统提示词提案：',
      ...proposals.map((item) => `[${item.id}] ${item.reason || '未填写原因'} | ${item.content.length} 字符 | ${new Date(item.created_at).toISOString()}`),
    ].join('\n')
  }

  if (action === 'history') {
    const [versions, effective] = await Promise.all([
      promptSvc.history(20),
      promptSvc.getEffective(),
    ])
    if (!versions.length) return '尚无系统提示词历史版本。'
    return [
      `系统提示词版本（当前：${effective.version ? `v${effective.version}` : effective.source}）：`,
      ...versions.map((item) => `v${item.version} | ${new Date(item.created_at).toISOString()} | ${item.created_by} | ${item.content.length} 字符`),
    ].join('\n')
  }

  if (action === 'set' || action === 'replace') {
    const content = stripConfirm(rest)
    if (!content) return '用法：/admin prompt set <完整系统提示词>，先预览，再追加 --confirm 应用。'
    if (!confirmed(rest)) {
      const effective = await promptSvc.getEffective()
      const excerpt = content.length > 1200 ? content.slice(0, 1200) + '\n……（预览截断）' : content
      return [
        '系统提示词修改预览（尚未写入）：',
        `当前来源：${effective.source}${effective.version ? ` v${effective.version}` : ''}`,
        `当前长度：${effective.content.length} 字符`,
        `新版本长度：${content.length} 字符`,
        '安全边界：后端身份认证、工具权限与平台安全规则不会因提示词修改而改变。',
        '',
        '新提示词内容：',
        excerpt,
        '',
        '确认应用请重复完整命令并追加 --confirm。',
      ].join('\n')
    }
    const res = await plane.dispatch(
      'prompt.update',
      { ctx, principal, entrypoint: 'admin_command', confirmed: true },
      { content, reason: '通过 /admin prompt set 更新' },
    )
    if (!res.ok) return `更新失败：${res.error?.message}`
    const data = res.data as { version: number }
    return `系统提示词已更新为 v${data.version}。从下一轮新任务开始生效；可用 /admin prompt history 查看历史版本并回滚。`
  }

  if (action === 'apply') {
    const { head: proposalId, rest: confirmText } = splitHead(rest)
    if (!proposalId) return '用法：/admin prompt apply <提案ID> --confirm'
    const proposal = await promptSvc.getProposal(proposalId)
    if (!proposal || proposal.created_by !== principal.userId) return '没有找到由当前 Owner 创建的待确认提案。'
    if (!confirmed(confirmText)) {
      return [
        `待应用系统提示词提案：${proposal.id}`,
        `修改原因：${proposal.reason || '未填写'}`,
        `新提示词长度：${proposal.content.length} 字符`,
        '',
        proposal.content.slice(0, 1800),
        '',
        `确认后执行：/admin prompt apply ${proposal.id} --confirm`,
      ].join('\n')
    }
    const { saved } = await promptSvc.applyProposal({ proposalId, actorId: principal.userId })
    await auditShortcut(ctx, principal, 'prompt.apply_proposal', 'prompt', `v${saved.version}`, 'success', undefined, { proposalId })
    return `提案已批准，系统提示词更新为 v${saved.version}。从下一轮新任务开始生效。`
  }

  if (action === 'reset') {
    if (!confirmed(rest)) return '这会停用 D1 中的系统提示词覆盖版本，回退到默认 system_prompt；历史版本会保留。确认后执行：/admin prompt reset --confirm'
    const res = await plane.dispatch(
      'prompt.reset',
      { ctx, principal, entrypoint: 'admin_command', confirmed: true },
      {},
    )
    if (!res.ok) return `重置失败：${res.error?.message}`
    return '系统提示词覆盖已停用，下一轮新任务将使用默认 system_prompt。历史版本已保留。'
  }

  if (action === 'rollback') {
    const versionText = stripConfirm(rest)
    const version = Number(versionText)
    if (!Number.isSafeInteger(version) || version < 1) return '用法：/admin prompt rollback <版本号> --confirm'
    if (!confirmed(rest)) return `即将切换到系统提示词 v${version}。确认后执行：/admin prompt rollback ${version} --confirm`
    const res = await plane.dispatch(
      'prompt.rollback',
      { ctx, principal, entrypoint: 'admin_command', confirmed: true },
      { version },
    )
    if (!res.ok) return `回滚失败：${res.error?.message}`
    return `已将系统提示词切换到 v${version}。从下一轮新任务开始生效。`
  }

  return '支持：show、set、proposals、apply、history、rollback、reset。'
}
