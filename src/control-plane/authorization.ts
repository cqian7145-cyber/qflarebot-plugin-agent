/**
 * Control Plane authorization gate (RBAC + capability + entrypoint + confirmation).
 */
import type { ResolvedPrincipal } from '../authorization/principal.js'
import type { ControlEntrypoint, ControlOperationMeta } from './contracts.js'

export interface ControlAuthDecision {
  allowed: boolean
  code?: string
  reason?: string
}

const ROLE_CAPABILITIES: Readonly<Record<ResolvedPrincipal['role'], readonly string[]>> = {
  BOT_OWNER: [
    'control:read',
    'control:manage',
    'prompt:read',
    'prompt:write',
    'persona:read',
    'persona:write',
    'model:read',
    'model:write',
    'memory:read',
    'memory:write',
    'mcp:read',
    'mcp:write',
    'skills:read',
    'skills:write',
    'tools:read',
    'tools:write',
    'tasks:read',
    'tasks:write',
    'audit:read',
    'message:send',
  ],
  BOT_ADMIN: [
    'control:read',
    'control:manage',
    'prompt:read',
    'prompt:write',
    'persona:read',
    'persona:write',
    'model:read',
    'model:write',
    'memory:read',
    'memory:write',
    'mcp:read',
    'mcp:write',
    'skills:read',
    'skills:write',
    'tools:read',
    'tools:write',
    'tasks:read',
    'tasks:write',
    'audit:read',
  ],
  GROUP_OWNER: [],
  GROUP_ADMIN: [],
  GROUP_MEMBER: [],
  DIRECT_USER: [],
  SCHEDULER: [],
  UNKNOWN: [],
}

export function getPrincipalControlCapabilities(principal: ResolvedPrincipal): readonly string[] {
  return ROLE_CAPABILITIES[principal.role] ?? []
}

export function authorizeControlOperation(
  principal: ResolvedPrincipal,
  entrypoint: ControlEntrypoint,
  meta: ControlOperationMeta,
  confirmed?: boolean,
): ControlAuthDecision {
  // 1. Entrypoint allowlist check
  if (entrypoint === 'owner_tool' && !meta.allowOwnerTool) {
    return {
      allowed: false,
      code: 'entrypoint_denied',
      reason: `操作 ${meta.name} 不允许通过 Owner 自然语言工具直接调用。`,
    }
  }
  if (entrypoint === 'dashboard' && !meta.allowDashboard) {
    return {
      allowed: false,
      code: 'entrypoint_denied',
      reason: `操作 ${meta.name} 不允许通过 Web 面板接口调用。`,
    }
  }
  if (entrypoint === 'admin_command' && !meta.allowAdminCommand) {
    return {
      allowed: false,
      code: 'entrypoint_denied',
      reason: `操作 ${meta.name} 不允许通过 /admin 命令调用。`,
    }
  }

  // 2. Identity & scene verification
  if (entrypoint === 'owner_tool') {
    if (!principal.isDirectOwner) {
      return {
        allowed: false,
        code: 'owner_required',
        reason: 'Owner 自然语言控制平面仅允许经过后端双重验证的 Owner 在 QQ 私聊中使用。',
      }
    }
  } else if (entrypoint === 'admin_command') {
    if (principal.scene !== 'c2c' || !principal.isBotAdmin) {
      return {
        allowed: false,
        code: 'admin_dm_required',
        reason: '/admin 管理入口仅允许 Bot Admin 在 QQ 私聊中使用。',
      }
    }
    if (meta.domain === 'prompt' && meta.risk !== 'read' && !principal.isVerifiedOwner) {
      return {
        allowed: false,
        code: 'owner_required',
        reason: '系统提示词变更仅限已配置且通过 Bot Admin 白名单验证的 Owner 执行。',
      }
    }
    if (meta.domain === 'qq' && !principal.isVerifiedOwner) {
      return {
        allowed: false,
        code: 'owner_required',
        reason: '主动跨群消息发送仅限已验证的 Owner 执行。',
      }
    }
  } else if (entrypoint === 'dashboard') {
    if (principal.role !== 'BOT_ADMIN' && principal.role !== 'BOT_OWNER') {
      return {
        allowed: false,
        code: 'admin_required',
        reason: '该操作需要宿主管理员鉴权。',
      }
    }
  }

  // 3. Capability check
  const caps = new Set(getPrincipalControlCapabilities(principal))
  for (const required of meta.requiredCapabilities) {
    if (!caps.has(required)) {
      return {
        allowed: false,
        code: 'capability_denied',
        reason: `当前身份（${principal.role}）缺少权限：${required}`,
      }
    }
  }

  // 4. High-risk confirmation check
  if (meta.requiresConfirmation && !confirmed) {
    return {
      allowed: false,
      code: 'confirmation_required',
      reason: `操作 ${meta.name} 属于高风险操作，需要明确确认后才能执行。`,
    }
  }

  return { allowed: true }
}
