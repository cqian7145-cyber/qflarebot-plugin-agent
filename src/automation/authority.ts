/**
 * Scheduled Task Authority Snapshot & Runtime Re-Verification (resolves F-08 & F-09).
 *
 * Security rules:
 * 1. Tasks persist a `TaskAuthoritySnapshot` at creation time.
 * 2. The snapshot is NEVER treated as permanent authority.
 * 3. Every run re-checks the creator's CURRENT effective role & capabilities against
 *    the current `ctx.config.owner_user_id` and `ctx.botAdmins`, returning the
 *    INTERSECTION of creation snapshot and current effective capabilities.
 * 4. If a Bot Owner or Admin is revoked, their proactive cross-chat tasks FAIL CLOSED.
 * 5. Legacy tasks without an authority snapshot targeting a different conversation
 *    (cross-chat) are safely denied and flagged for Owner review instead of running
 *    with escalated privileges.
 */
import type { AgentConfig } from '../config/index.js'
import { resolveAuthoritativeOwnerId, resolvePrincipal, type PrincipalRole, type ResolvedPrincipal } from '../authorization/principal.js'
import { TASK_POLICY_VERSION, type TaskAuthoritySnapshot, type TaskDeliveryConfig } from './types.js'
import type { ReplyScene } from '../types.js'

const TASK_GENERATION_BASE_CAPS = [
  'workspace:read',
  'workspace:write',
  'web:search',
  'http:request',
  'schedule:read',
  'plugin:use',
] as const

export function currentCapabilitiesForRole(role: PrincipalRole): string[] {
  switch (role) {
    case 'BOT_OWNER':
      return [...TASK_GENERATION_BASE_CAPS, 'schedule:write', 'message:send']
    case 'BOT_ADMIN':
      return [...TASK_GENERATION_BASE_CAPS, 'schedule:write', 'message:send']
    case 'GROUP_OWNER':
    case 'GROUP_ADMIN':
      return [...TASK_GENERATION_BASE_CAPS, 'schedule:write']
    case 'DIRECT_USER':
      return ['workspace:read', 'workspace:write', 'http:request', 'schedule:read', 'schedule:write', 'plugin:use']
    case 'GROUP_MEMBER':
      return ['workspace:read', 'workspace:write', 'plugin:use']
    default:
      return []
  }
}

export function buildTaskAuthoritySnapshot(
  principal: ResolvedPrincipal,
  targetScope: string,
  options?: { allowProactiveDelivery?: boolean; requestedCapabilities?: readonly string[] },
): TaskAuthoritySnapshot {
  const maxCaps = currentCapabilitiesForRole(principal.role)
  const allowedSet = new Set(maxCaps)

  let granted: string[]
  if (options?.requestedCapabilities?.length) {
    granted = options.requestedCapabilities.filter((cap) => allowedSet.has(cap))
  } else {
    granted = [...maxCaps]
  }

  if (!options?.allowProactiveDelivery) {
    granted = granted.filter((cap) => cap !== 'message:send')
  }

  return {
    creatorId: principal.userId,
    creatorRole: principal.role,
    grantedCapabilities: [...new Set(granted)],
    targetScope,
    policyVersion: TASK_POLICY_VERSION,
    createdAt: Date.now(),
  }
}

export interface TaskAuthorityCheckResult {
  allowed: boolean
  reason?: string
  requiresDeliveryPause?: boolean
  effectiveCapabilities: string[]
  creatorRoleNow: PrincipalRole
  targetScope: string
  checkedAt: number
}

/**
 * Re-verify whether a scheduled task is still authorized to execute and deliver.
 */
export function verifyTaskAuthority(input: {
  task: {
    conversation: string
    scene: ReplyScene
    targetId: string
    createdBy: string
    authority: TaskAuthoritySnapshot | null
    delivery: TaskDeliveryConfig | null
  }
  trustedConfig: Pick<AgentConfig, 'owner_user_id'>
  botAdmins: readonly string[]
}): TaskAuthorityCheckResult {
  const now = Date.now()
  const targetScene = input.task.delivery?.enabled ? input.task.delivery.scene : input.task.scene
  const targetId = input.task.delivery?.enabled ? input.task.delivery.targetId : input.task.targetId
  const targetScope = `${targetScene}:${targetId}`
  const sameConversation = targetScope === input.task.conversation
  const wantsProactiveDelivery = Boolean(input.task.delivery?.enabled)
  const isCrossChat = !sameConversation

  // Legacy task without persisted authority snapshot
  if (!input.task.authority) {
    if (isCrossChat) {
      return {
        allowed: false,
        requiresDeliveryPause: true,
        reason: '旧版定时任务缺少授权快照且目标为跨会话投递，已安全暂停，请 Owner 重新确认授权。',
        effectiveCapabilities: [],
        creatorRoleNow: 'UNKNOWN',
        targetScope,
        checkedAt: now,
      }
    }
    return {
      allowed: true,
      effectiveCapabilities: [...TASK_GENERATION_BASE_CAPS, 'schedule:write'],
      creatorRoleNow: 'UNKNOWN',
      targetScope,
      checkedAt: now,
    }
  }

  const snap = input.task.authority

  // Scope binding check: delivery target must match the authorized snapshot scope
  if (snap.targetScope && snap.targetScope !== targetScope) {
    return {
      allowed: false,
      requiresDeliveryPause: true,
      reason: `任务目标作用域（${targetScope}）与授权快照（${snap.targetScope}）不一致，已拒绝执行。`,
      effectiveCapabilities: [],
      creatorRoleNow: 'UNKNOWN',
      targetScope,
      checkedAt: now,
    }
  }

  // Dashboard-created tasks (`admin` / BOT_ADMIN) remain authorized while admin panel is the creator
  if (snap.creatorRole === 'BOT_ADMIN' && snap.creatorId === 'admin') {
    const currentCaps = new Set(currentCapabilitiesForRole('BOT_ADMIN'))
    const effective = snap.grantedCapabilities.filter((cap) => currentCaps.has(cap))
    if (wantsProactiveDelivery && !effective.includes('message:send')) {
      return {
        allowed: false,
        requiresDeliveryPause: true,
        reason: '该任务缺少主动消息投递授权（message:send）。',
        effectiveCapabilities: effective,
        creatorRoleNow: 'BOT_ADMIN',
        targetScope,
        checkedAt: now,
      }
    }
    return {
      allowed: true,
      effectiveCapabilities: effective,
      creatorRoleNow: 'BOT_ADMIN',
      targetScope,
      checkedAt: now,
    }
  }

  // Re-resolve the creator's CURRENT role against current host config & botAdmins allowlist
  const currentPrincipal = resolvePrincipal(
    {
      scene: snap.creatorRole === 'BOT_OWNER' || snap.creatorRole === 'DIRECT_USER' || snap.creatorRole === 'BOT_ADMIN'
        ? 'c2c'
        : input.task.scene,
      userId: snap.creatorId,
      targetId: input.task.targetId,
    },
    input.trustedConfig,
    input.botAdmins,
  )

  // Critical revocation check: if created as BOT_OWNER, creator MUST STILL be the authoritative Owner
  if (snap.creatorRole === 'BOT_OWNER') {
    const authoritativeOwner = resolveAuthoritativeOwnerId(input.trustedConfig)
    if (!currentPrincipal.isVerifiedOwner || snap.creatorId !== authoritativeOwner) {
      return {
        allowed: false,
        requiresDeliveryPause: true,
        reason: '任务创建者的 Owner 身份已变更或已被撤销，定时任务已停止执行。',
        effectiveCapabilities: [],
        creatorRoleNow: currentPrincipal.role,
        targetScope,
        checkedAt: now,
      }
    }
  }

  // If created as BOT_ADMIN, creator MUST STILL be in botAdmins allowlist
  if (snap.creatorRole === 'BOT_ADMIN' && !currentPrincipal.isBotAdmin) {
    return {
      allowed: false,
      requiresDeliveryPause: true,
      reason: '任务创建者已不在 Bot Admin 白名单中，定时任务已停止执行。',
      effectiveCapabilities: [],
      creatorRoleNow: currentPrincipal.role,
      targetScope,
      checkedAt: now,
    }
  }

  // Compute strict intersection: creation snapshot ∩ current effective capabilities
  const currentCaps = new Set(currentCapabilitiesForRole(currentPrincipal.role))
  const effectiveCapabilities = snap.grantedCapabilities.filter((cap) => currentCaps.has(cap))

  if (isCrossChat && !effectiveCapabilities.includes('message:send')) {
    return {
      allowed: false,
      requiresDeliveryPause: true,
      reason: '跨会话主动投递需要当前有效的 message:send 授权。',
      effectiveCapabilities,
      creatorRoleNow: currentPrincipal.role,
      targetScope,
      checkedAt: now,
    }
  }

  if (wantsProactiveDelivery && isCrossChat && !currentPrincipal.isVerifiedOwner && !currentPrincipal.isBotAdmin) {
    return {
      allowed: false,
      requiresDeliveryPause: true,
      reason: '非 Owner/Admin 身份不允许跨会话主动投递。',
      effectiveCapabilities,
      creatorRoleNow: currentPrincipal.role,
      targetScope,
      checkedAt: now,
    }
  }

  return {
    allowed: true,
    effectiveCapabilities,
    creatorRoleNow: currentPrincipal.role,
    targetScope,
    checkedAt: now,
  }
}
