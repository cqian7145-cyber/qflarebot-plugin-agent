/**
 * Unified Principal Resolver & authorization types (Control Plane V2.0).
 *
 * Single source of truth for identity resolution across:
 * - Web dashboard routes
 * - QQ /admin commands
 * - Agent runtime & Owner natural-language tools
 * - Scheduled task authority snapshots & re-verification
 *
 * Security-sensitive fields (like `owner_user_id`) MUST come from trusted host
 * configuration (`ctx.config`), never from ordinary runtime KV overrides.
 */
import type { AgentConfig } from '../config/index.js'

export type PrincipalRole =
  | 'BOT_OWNER'
  | 'BOT_ADMIN'
  | 'GROUP_OWNER'
  | 'GROUP_ADMIN'
  | 'GROUP_MEMBER'
  | 'DIRECT_USER'
  | 'SCHEDULER'
  | 'UNKNOWN'

export interface OwnerIdentity {
  userId: string
  displayName: string
  preferredTitle: string
}

export interface ResolvedPrincipal {
  userId: string
  scene: string
  targetId: string
  role: PrincipalRole
  isBotAdmin: boolean
  isVerifiedOwner: boolean
  isDirectOwner: boolean
  /** Legacy role compatibility for existing modules (`ToolExecutionContext.actorRole`). */
  legacyRole: 'owner' | 'admin' | 'member' | 'unknown'
}

/**
 * Configuration keys that cannot be overridden through ordinary runtime KV settings
 * (`POST /api/settings`). Changes must go through host plugin configuration.
 */
export const SECURITY_SENSITIVE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'owner_user_id',
])

export function isSecuritySensitiveConfigKey(key: string): boolean {
  return SECURITY_SENSITIVE_CONFIG_KEYS.has(key)
}

export interface PrincipalInput {
  scene: string
  userId: string
  targetId?: string
  memberRole?: 'owner' | 'admin' | 'member' | 'unknown'
  /** Set true ONLY for authenticated host admin dashboard requests. */
  isAdminPanel?: boolean
}

const DIRECT_CHAT_SCENES = new Set(['c2c', 'guild_dm'])

export function isDirectChatScene(scene: string): boolean {
  return DIRECT_CHAT_SCENES.has(scene)
}

/**
 * Extract the authoritative Owner ID strictly from trusted host configuration.
 * Never reads from KV overrides.
 */
export function resolveAuthoritativeOwnerId(
  trustedConfig: Pick<AgentConfig, 'owner_user_id'>,
): string {
  return trustedConfig.owner_user_id?.trim() ?? ''
}

/**
 * Check whether an identity is the verified Bot Owner (requires both
 * matching `owner_user_id` from trusted host config AND presence in `botAdmins`).
 */
export function isVerifiedOwnerPrincipal(
  input: Pick<PrincipalInput, 'scene' | 'userId'>,
  trustedConfig: Pick<AgentConfig, 'owner_user_id'>,
  botAdmins: readonly string[],
): boolean {
  const ownerId = resolveAuthoritativeOwnerId(trustedConfig)
  return Boolean(
    input.scene &&
    input.userId &&
    ownerId &&
    input.userId === ownerId &&
    botAdmins.includes(input.userId),
  )
}

/**
 * Resolve the unified Principal for any entrypoint.
 */
export function resolvePrincipal(
  input: PrincipalInput,
  trustedConfig: Pick<AgentConfig, 'owner_user_id'>,
  botAdmins: readonly string[],
): ResolvedPrincipal {
  const userId = input.userId?.trim() ?? ''
  const scene = input.scene ?? 'unknown'
  const targetId = input.targetId ?? ''

  if (input.isAdminPanel) {
    return {
      userId: userId || 'admin',
      scene: 'admin',
      targetId,
      role: 'BOT_ADMIN',
      isBotAdmin: true,
      isVerifiedOwner: false,
      isDirectOwner: false,
      legacyRole: 'admin',
    }
  }

  if (userId === 'scheduler') {
    return {
      userId: 'scheduler',
      scene,
      targetId,
      role: 'SCHEDULER',
      isBotAdmin: false,
      isVerifiedOwner: false,
      isDirectOwner: false,
      legacyRole: 'unknown',
    }
  }

  const isBotAdmin = Boolean(userId) && botAdmins.includes(userId)
  const isVerifiedOwner = isVerifiedOwnerPrincipal({ scene, userId }, trustedConfig, botAdmins)
  const isDirectOwner = isVerifiedOwner && scene === 'c2c'

  if (isVerifiedOwner) {
    return {
      userId,
      scene,
      targetId,
      role: 'BOT_OWNER',
      isBotAdmin: true,
      isVerifiedOwner: true,
      isDirectOwner,
      legacyRole: isDirectOwner ? 'owner' : (input.memberRole ?? 'owner'),
    }
  }

  if (isBotAdmin && isDirectChatScene(scene)) {
    return {
      userId,
      scene,
      targetId,
      role: 'BOT_ADMIN',
      isBotAdmin: true,
      isVerifiedOwner: false,
      isDirectOwner: false,
      legacyRole: 'admin',
    }
  }

  if (input.memberRole === 'owner') {
    return {
      userId,
      scene,
      targetId,
      role: 'GROUP_OWNER',
      isBotAdmin,
      isVerifiedOwner: false,
      isDirectOwner: false,
      legacyRole: 'owner',
    }
  }

  if (input.memberRole === 'admin') {
    return {
      userId,
      scene,
      targetId,
      role: 'GROUP_ADMIN',
      isBotAdmin,
      isVerifiedOwner: false,
      isDirectOwner: false,
      legacyRole: 'admin',
    }
  }

  if (input.memberRole === 'member') {
    return {
      userId,
      scene,
      targetId,
      role: 'GROUP_MEMBER',
      isBotAdmin,
      isVerifiedOwner: false,
      isDirectOwner: false,
      legacyRole: 'member',
    }
  }

  if (isDirectChatScene(scene)) {
    return {
      userId,
      scene,
      targetId,
      role: 'DIRECT_USER',
      isBotAdmin,
      isVerifiedOwner: false,
      isDirectOwner: false,
      legacyRole: 'unknown',
    }
  }

  return {
    userId,
    scene,
    targetId,
    role: 'UNKNOWN',
    isBotAdmin,
    isVerifiedOwner: false,
    isDirectOwner: false,
    legacyRole: 'unknown',
  }
}
