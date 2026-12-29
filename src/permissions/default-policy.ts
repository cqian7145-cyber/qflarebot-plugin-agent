/**
 * 默认权限策略（V2.0 RBAC + Capability-based 授权）。
 *
 * 严格区分不同身份主体，避免把群主/群管理员/定时任务混淆为 Bot Owner：
 * - `BOT_OWNER`（仅已验证 Owner 私聊）：level 4 + 含 `message:send`、`control:manage`
 * - `BOT_ADMIN`：level 4 + 常规管理 scope（不含 `message:send`）
 * - `GROUP_OWNER` / `GROUP_ADMIN`：level 4 + 群内工具 scope（不含跨会话主动发消息 `message:send`）
 * - `SCHEDULER`：
 *   - 携带经过后端重新校验的 `context.taskAuthority` 时，严格使用「创建时授权 ∩ 当前有效授权」；
 *   - 禁止通过 Scheduler 隐式提升为通用 Owner 或绕过投递引擎直接获取 `message:send`。
 * - `DIRECT_USER`（普通私聊）：level 3 + `DIRECT_CHAT_SCOPES`
 * - `GROUP_MEMBER`：level 2 + `MEMBER_SCOPES`
 * - `UNKNOWN`：level 1 + 只读 `workspace:read`
 */
import type { PermissionLevel, ToolExecutionContext } from '../tools/types.js'
import type { ResolvedPolicy } from './policy-types.js'

/** 仅经过后端验证的 Bot Owner（私聊）：允许控制平面管理与主动消息发送 */
export const BOT_OWNER_SCOPES = [
  'workspace:read',
  'workspace:write',
  'web:search',
  'http:request',
  'schedule:read',
  'schedule:write',
  'plugin:use',
  'message:send',
  'control:manage',
] as const

/** 群主与群管理员 / 普通 Bot Admin：不隐式授予跨会话主动发送 `message:send` */
export const GROUP_ADMIN_SCOPES = [
  'workspace:read',
  'workspace:write',
  'web:search',
  'http:request',
  'schedule:read',
  'schedule:write',
  'plugin:use',
] as const

/** 定时任务默认安全基线（无授权快照时仅允许生成/查询，不授予跨会话 message:send 或 control:manage） */
export const SCHEDULER_SAFE_SCOPES = [
  'workspace:read',
  'workspace:write',
  'web:search',
  'http:request',
  'schedule:read',
  'schedule:write',
  'plugin:use',
] as const

/** 普通成员：只能读写工作区与使用已授权插件工具 */
export const MEMBER_SCOPES = ['workspace:read', 'workspace:write', 'plugin:use'] as const

/**
 * 单聊（1:1 信道）用户的基线：能读写工作区，也能建定时任务、发 HTTP。
 */
export const DIRECT_CHAT_SCOPES = [
  'workspace:read',
  'workspace:write',
  'schedule:read',
  'schedule:write',
  'http:request',
  'plugin:use',
] as const

/** 陌生人（群里角色未知）：只读 */
export const UNKNOWN_SCOPES = ['workspace:read'] as const

const DIRECT_CHAT_SCENES = ['c2c', 'guild_dm']

export function resolveDefaultPolicy(context: ToolExecutionContext): ResolvedPolicy {
  // 1. 定时任务：严格受重校验后的 taskAuthority 交集约束，禁止提升为通用 Owner
  if (context.principalRole === 'SCHEDULER' || context.actorId === 'scheduler') {
    if (context.taskAuthority) {
      // 投递始终由后端 Delivery Engine 执行，不向 Scheduler 模型开放通用 message:send / control:manage
      const filtered = context.taskAuthority.effectiveCapabilities.filter(
        (cap) => cap !== 'message:send' && cap !== 'control:manage',
      )
      return policy(3, filtered, `task-authority:${context.taskAuthority.creatorRole}:v${context.taskAuthority.policyVersion}`)
    }
    return policy(3, [...SCHEDULER_SAFE_SCOPES], 'default:scheduler')
  }

  // 2. 显式 V2.0 principalRole 分发
  if (context.principalRole === 'BOT_OWNER') {
    if (context.isVerifiedOwnerDirect || context.scene === 'c2c') {
      return policy(4, [...BOT_OWNER_SCOPES], 'default:principal:BOT_OWNER:c2c')
    }
    // 群聊中的 Owner 不直接暴露跨群管理 / message:send，需回私聊执行
    return policy(4, [...GROUP_ADMIN_SCOPES], 'default:principal:BOT_OWNER:group')
  }

  if (context.principalRole === 'BOT_ADMIN') {
    return policy(4, [...GROUP_ADMIN_SCOPES], 'default:principal:BOT_ADMIN')
  }

  if (context.principalRole === 'GROUP_OWNER' || context.principalRole === 'GROUP_ADMIN') {
    return policy(4, [...GROUP_ADMIN_SCOPES], `default:principal:${context.principalRole}`)
  }

  if (context.principalRole === 'GROUP_MEMBER') {
    return policy(2, [...MEMBER_SCOPES], 'default:principal:GROUP_MEMBER')
  }

  if (context.principalRole === 'DIRECT_USER') {
    return policy(3, [...DIRECT_CHAT_SCOPES], 'default:principal:DIRECT_USER')
  }

  if (context.principalRole === 'UNKNOWN') {
    return policy(1, [...UNKNOWN_SCOPES], 'default:principal:UNKNOWN')
  }

  // 3. 兼容仅传 legacy actorRole 的调用方（群角色不隐式获得 message:send）
  if (context.actorRole === 'owner' || context.actorRole === 'admin') {
    if (context.actorRole === 'owner' && context.isVerifiedOwnerDirect) {
      return policy(4, [...BOT_OWNER_SCOPES], 'default:verified-owner-direct')
    }
    return policy(4, [...GROUP_ADMIN_SCOPES], `default:role:${context.actorRole}`)
  }

  if (context.actorRole === 'member') {
    return policy(2, [...MEMBER_SCOPES], 'default:role:member')
  }

  if (isDirectChat(context.scene)) {
    return policy(3, [...DIRECT_CHAT_SCOPES], 'default:direct-chat')
  }

  return policy(1, [...UNKNOWN_SCOPES], 'default:unknown')
}

function isDirectChat(scene: string): boolean {
  return DIRECT_CHAT_SCENES.includes(scene)
}

function policy(maxLevel: PermissionLevel, scopes: string[], source: string): ResolvedPolicy {
  return { maxLevel, scopes, sources: [source] }
}
