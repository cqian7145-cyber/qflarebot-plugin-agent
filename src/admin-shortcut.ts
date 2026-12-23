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
