/**
 * 师尊专属管理员快捷入口。
 *
 * 安全边界：
 * - 仅 QQ 私聊（c2c）允许使用；
 * - 每条命令都用平台 Session.userId 与宿主注入的 ctx.botAdmins 校验；
 * - 不依赖模型声明的身份，不依赖可伪造的“管理模式”会话状态；
 * - 全局记忆写入仍经过 MemoryPolicy，删除/停用要求显式 --confirm。
 */
import type { PluginContext, Session } from '@qqbot/sdk'
import type { AgentConfig } from './config/index.js'
import { createMemoryEngineFromContext } from './memory/engine.js'
import { activateSystemPromptVersion, createSystemPromptVersion, getActiveSystemPrompt, listSystemPromptVersions, resetSystemPromptOverride } from './admin-prompt-store.js'
import { isVerifiedOwner } from './owner-authority.js'
import { claimSystemPromptProposal, getSystemPromptProposal, listSystemPromptProposals, markSystemPromptProposalApplied, releaseSystemPromptProposal } from './admin-prompt-tools.js'
import type { MemoryActor, MemoryCreateInput } from './memory/types.js'
import { listAllSchedules } from './store/d1.js'
import { getToolSettings } from './store/d1.js'
import { listAllPluginTools, setPluginToolEnabled } from './plugin-tools.js'
import {
  listAllFragments,
  removeFragment,
  setFragmentEnabled,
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
    '/admin memory list [关键词]       查看全局核心记忆',
    '/admin memory add <内容>          新增全局核心记忆',
    '/admin memory update <ID> <内容>  修改全局核心记忆',
    '/admin memory delete <ID> --confirm 软删除全局核心记忆',
    '',
    '/admin prompt show                 查看当前系统提示词',
    '/admin prompt set <完整内容>       提议替换系统提示词',
    '/admin prompt set <完整内容> --confirm 应用新版本',
    '/admin prompt history              查看历史版本',
    '/admin prompt proposals            查看待确认的提示词提案',
    '/admin prompt reset --confirm      回退到插件配置中的基础提示词',
    '/admin prompt apply <提案ID> --confirm 应用小满提出的提示词提案',
    '/admin prompt rollback <版本> --confirm 回滚版本',
    '',
    '/admin persona show               查看全局人格规则',
    '/admin persona set <内容>         设置全局人格规则',
    '/admin persona remove --confirm   删除全局人格规则',
    '',
    '/admin tasks                      查看全局定时任务',
    '/admin tasks cancel <ID> --confirm 取消全局定时任务',
    '',
    '/admin tools                      查看插件工具与开关',
    '/admin tools enable <完整工具名> --confirm',
    '/admin tools disable <完整工具名> --confirm',
    '',
    '每条命令都会重新校验管理员身份；不需要维持一个可被伪造的管理会话。',
  ].join('\n')
}

function splitHead(input: string): { head: string; rest: string } {
  const value = input.trim()
  const index = value.search(/\s/)
  return index < 0 ? { head: value, rest: '' } : { head: value.slice(0, index), rest: value.slice(index).trim() }
}

function confirmed(value: string): boolean {
  return /(?:^|\s)--confirm(?:\s|$)/.test(value)
}

function stripConfirm(value: string): string {
  return value.replace(/(?:^|\s)--confirm(?=\s|$)/g, ' ').trim()
}

export async function handleAdminShortcut(
  session: Session,
  ctx: PluginContext<AgentConfig>,
  rawArgs: string,
): Promise<string> {
  if (!isBotAdminDirectMessage(session, ctx.botAdmins ?? [])) {
    ctx.logger.warn('拒绝未授权的 Admin Shortcut 调用', {
      scene: session.scene,
      actorId: session.userId || '(missing)',
    })
    return session.scene === 'c2c'
      ? '师尊管理入口拒绝访问：当前 QQ 用户不在 Bot Admin 白名单中。'
      : '师尊管理入口只允许通过 QQ 私聊使用。'
  }

  const { head: area, rest } = splitHead(rawArgs)
  if (!area || area === 'help') return helpText()

  try {
    switch (area.toLowerCase()) {
      case 'prompt':
        if (!isVerifiedOwner(session, ctx.config, ctx.botAdmins ?? [])) {
          return '系统提示词管理仅限已配置且通过 Bot Admin 白名单验证的 Owner 使用。请在 Agent 配置中设置 Owner QQ OpenID。'
        }
        return handleSystemPrompt(ctx, session.userId, rest)
      case 'memory':
        return handleMemory(session, ctx, rest)
      case 'persona':
        return handlePersona(ctx, rest)
      case 'tasks':
        return handleTasks(ctx, rest)
      case 'tools':
        return handleTools(ctx, rest)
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

async function handleMemory(session: Session, ctx: PluginContext<AgentConfig>, raw: string): Promise<string> {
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
    return deleted ? `全局核心记忆已软删除：${id}` : '删除失败：记忆不存在。'
  }

  return '支持：list、add、update、delete。\n' + helpText()
}

async function handlePersona(ctx: PluginContext<AgentConfig>, raw: string): Promise<string> {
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
    return '全局人格规则已保存，并将在后续 Agent 对话中注入。'
  }
  if (action === 'remove') {
    if (!confirmed(rest)) return '删除全局人格规则会影响所有会话。确认后执行：/admin persona remove --confirm'
    if (!existing) return '当前没有全局人格规则。'
    await removeFragment(ctx.db, GLOBAL_PERSONA_KEY)
    return '全局人格规则已删除。'
  }
  return '支持：show、set、remove。'
}

async function handleTasks(ctx: PluginContext<AgentConfig>, raw: string): Promise<string> {
  const { head: action, rest } = splitHead(raw)
  if (!action) {
    const rows = await listAllSchedules(ctx.db, 50)
    if (!rows.length) return '当前没有活动中的定时任务。'
    return ['全局活动定时任务：', ...rows.map((row) =>
      `[${row.id}] ${new Date(row.due_at).toISOString()} | ${row.scene}:${row.target_id} | ${row.prompt}`,
    )].join('\n')
  }
  if (action === 'cancel') {
    const id = stripConfirm(rest)
    if (!id) return '用法：/admin tasks cancel <ID> --confirm'
    if (!confirmed(rest)) return `即将取消全局定时任务 ${id}。确认后执行：/admin tasks cancel ${id} --confirm`
    const result = await ctx.db.run(
      `UPDATE {schedules} SET status = 'cancelled' WHERE id = ? AND status = 'active'`,
      id,
    )
    return result.changes > 0 ? `已取消定时任务：${id}` : '任务不存在、已结束或已取消。'
  }
  return '支持：查看任务、cancel。'
}

async function handleTools(ctx: PluginContext<AgentConfig>, raw: string): Promise<string> {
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
    return `插件工具 ${fullName} 已${action === 'enable' ? '启用' : '停用'}。`
  }
  return '支持：查看、enable、disable。'
}


async function handleSystemPrompt(
  ctx: PluginContext<AgentConfig>,
  actorId: string,
  raw: string,
): Promise<string> {
  const { head: action, rest } = splitHead(raw)

  if (!action || action === 'show') {
    const active = await getActiveSystemPrompt(ctx.db)
    if (!active) {
      return `当前使用插件配置中的基础系统提示词（尚无 D1 覆盖版本）。\n\n${ctx.config.system_prompt}`
    }
    return `当前生效系统提示词：v${active.version}\n创建者：${active.created_by}\n更新时间：${new Date(active.created_at).toISOString()}\n\n${active.content}`
  }

  if (action === 'proposals') {
    const proposals = await listSystemPromptProposals(ctx.db, 10)
    if (!proposals.length) return '当前没有待确认的系统提示词提案。'
    return [
      '待确认的系统提示词提案：',
      ...proposals.map((item) => `[${item.id}] ${item.reason || '未填写原因'} | ${item.content.length} 字符 | ${new Date(item.created_at).toISOString()}`),
    ].join('\n')
  }

  if (action === 'history') {
    const versions = await listSystemPromptVersions(ctx.db, 20)
    if (!versions.length) return '尚无系统提示词历史版本。'
    const active = await getActiveSystemPrompt(ctx.db)
    return [
      `系统提示词版本（当前：${active ? `v${active.version}` : '插件默认配置'}）：`,
      ...versions.map((item) => `v${item.version} | ${new Date(item.created_at).toISOString()} | ${item.created_by} | ${item.content.length} 字符`),
    ].join('\n')
  }

  if (action === 'set' || action === 'replace') {
    const content = stripConfirm(rest)
    if (!content) return '用法：/admin prompt set <完整系统提示词>，先预览，再追加 --confirm 应用。'
    if (!confirmed(rest)) {
      const active = await getActiveSystemPrompt(ctx.db)
      const current = active?.content ?? ctx.config.system_prompt
      const excerpt = content.length > 1200 ? content.slice(0, 1200) + '\n……（预览截断）' : content
      return [
        '系统提示词修改预览（尚未写入）：',
        `当前版本：${active ? `v${active.version}` : '插件配置'}`,
        `当前长度：${current.length} 字符`,
        `新版本长度：${content.length} 字符`,
        '安全边界：后端身份认证、工具权限与平台安全规则不会因提示词修改而改变。',
        '',
        '新提示词内容：',
        excerpt,
        '',
        '确认应用请重复完整命令并追加 --confirm。',
      ].join('\n')
    }
    const saved = await createSystemPromptVersion(ctx.db, content, actorId)
    ctx.logger.info('Owner 更新系统提示词', { actorId, version: saved.version, chars: saved.content.length })
    return `系统提示词已更新为 v${saved.version}。从下一轮新任务开始生效；运行中的任务与已保存检查点不变。可用 /admin prompt history 查看历史版本并选择回滚目标。`
  }

  if (action === 'apply') {
    const { head: proposalId, rest: confirmText } = splitHead(rest)
    if (!proposalId) return '用法：/admin prompt apply <提案ID> --confirm'
    const proposal = await getSystemPromptProposal(ctx.db, proposalId)
    if (!proposal || proposal.created_by !== actorId) return '没有找到由当前 Owner 创建的待确认提案。'
    if (proposal.status === 'applied') return '这个提示词提案已经应用过。'
    if (proposal.status !== 'pending' && proposal.status !== 'applying') return `提案当前状态为 ${proposal.status}，不能应用。`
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
    const claimed = await claimSystemPromptProposal(ctx.db, proposalId, actorId)
    if (!claimed) return '提案已被处理或状态已变化，请重新查看提案。'
    try {
      const saved = await createSystemPromptVersion(ctx.db, proposal.content, actorId, proposalId)
      await markSystemPromptProposalApplied(ctx.db, proposalId)
      ctx.logger.info('Owner 批准并应用小满的系统提示词提案', {
        actorId,
        proposalId,
        version: saved.version,
      })
      return `提案已批准，系统提示词更新为 v${saved.version}。从下一轮新任务开始生效。`
    } catch (error) {
      await releaseSystemPromptProposal(ctx.db, proposalId).catch(() => undefined)
      throw error
    }
  }

  if (action === 'reset') {
    if (!confirmed(rest)) return '这会停用 D1 中的系统提示词覆盖版本，回退到 Agent 插件配置里的基础 system_prompt；历史版本会保留。确认后执行：/admin prompt reset --confirm'
    await resetSystemPromptOverride(ctx.db)
    ctx.logger.info('Owner 重置系统提示词覆盖，回退到插件配置', { actorId })
    return '系统提示词覆盖已停用，下一轮新任务将使用插件配置中的基础 system_prompt。历史版本已保留。'
  }

  if (action === 'rollback') {
    const versionText = stripConfirm(rest)
    const version = Number(versionText)
    if (!Number.isSafeInteger(version) || version < 1) return '用法：/admin prompt rollback <版本号> --confirm'
    if (!confirmed(rest)) return `即将切换到系统提示词 v${version}。确认后执行：/admin prompt rollback ${version} --confirm`
    const restored = await activateSystemPromptVersion(ctx.db, version)
    if (!restored) return `系统提示词 v${version} 不存在。`
    ctx.logger.info('Owner 回滚系统提示词', { actorId, version })
    return `已将系统提示词切换到 v${version}。从下一轮新任务开始生效。`
  }

  return '支持：show、set、proposals、apply、history、rollback、reset。'
}
