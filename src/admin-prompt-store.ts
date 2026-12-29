import type { PluginDB } from '@qqbot/sdk'

export const MAX_SYSTEM_PROMPT_CHARS = 24_000

export interface SystemPromptVersion {
  version: number
  content: string
  created_by: string
  created_at: number
  reason?: string
  idempotency_key?: string | null
}

export class PromptConflictError extends Error {
  readonly code = 'version_conflict'
  readonly currentVersion: number | null
  readonly expectedVersion: number | null

  constructor(expectedVersion: number | null, currentVersion: number | null) {
    super(
      `系统提示词版本冲突：期望 ${expectedVersion === null ? '无 D1 版本' : `v${expectedVersion}`}，当前实际为 ${currentVersion === null ? '无 D1 版本' : `v${currentVersion}`}。请刷新后重试。`,
    )
    this.name = 'PromptConflictError'
    this.expectedVersion = expectedVersion
    this.currentVersion = currentVersion
  }
}

export async function getActiveSystemPrompt(db: PluginDB): Promise<SystemPromptVersion | null> {
  return db.first<SystemPromptVersion>(
    `SELECT v.version, v.content, v.created_by, v.created_at, v.reason, v.idempotency_key
     FROM {admin_prompt_state} s
     JOIN {admin_prompt_versions} v ON v.version = s.active_version
     WHERE s.key = 'system_prompt'
     LIMIT 1`,
  )
}

export async function getSystemPromptVersion(
  db: PluginDB,
  version: number,
): Promise<SystemPromptVersion | null> {
  return db.first<SystemPromptVersion>(
    `SELECT version, content, created_by, created_at, reason, idempotency_key
     FROM {admin_prompt_versions}
     WHERE version = ?
     LIMIT 1`,
    version,
  )
}

export async function listSystemPromptVersions(db: PluginDB, limit = 20): Promise<SystemPromptVersion[]> {
  return db.all<SystemPromptVersion>(
    `SELECT version, content, created_by, created_at, reason, idempotency_key
     FROM {admin_prompt_versions}
     ORDER BY version DESC LIMIT ?`,
    Math.max(1, Math.min(50, Math.trunc(limit))),
  )
}

export interface CreateSystemPromptOptions {
  reason?: string
  idempotencyKey?: string
  /** Optional optimistic lock check: `null` means expect no D1 active version yet. */
  expectedVersion?: number | null
}

/**
 * Atomically create and activate a new system prompt version.
 *
 * Uses `db.batch()` (single SQLite/D1 transaction) so version insertion and active
 * pointer switching succeed or fail together with zero intermediate window.
 * Supports `expectedVersion` optimistic locking and `idempotencyKey` / `proposalId`.
 */
export async function createSystemPromptVersion(
  db: PluginDB,
  content: string,
  actorId: string,
  proposalId?: string,
  options?: CreateSystemPromptOptions,
): Promise<SystemPromptVersion> {
  const normalized = content.trim()
  if (!normalized) throw new Error('系统提示词不能为空')
  if (normalized.length > MAX_SYSTEM_PROMPT_CHARS) {
    throw new Error(`系统提示词超过 ${MAX_SYSTEM_PROMPT_CHARS} 字符上限`)
  }

  const reason = (options?.reason ?? '').trim().slice(0, 500)
  const idempotencyKey = options?.idempotencyKey?.trim() || null

  // Idempotency by proposalId
  if (proposalId) {
    const existing = await db.first<SystemPromptVersion>(
      `SELECT version, content, created_by, created_at, reason, idempotency_key
       FROM {admin_prompt_versions} WHERE proposal_id = ?`,
      proposalId,
    )
    if (existing) {
      await db.run(
        `INSERT INTO {admin_prompt_state} (key, active_version, updated_at)
         VALUES ('system_prompt', ?, ?)
         ON CONFLICT(key) DO UPDATE SET active_version = excluded.active_version, updated_at = excluded.updated_at`,
        existing.version,
        Date.now(),
      )
      return existing
    }
  }

  // Idempotency by explicit idempotencyKey
  if (idempotencyKey) {
    const existing = await db.first<SystemPromptVersion>(
      `SELECT version, content, created_by, created_at, reason, idempotency_key
       FROM {admin_prompt_versions} WHERE idempotency_key = ?`,
      idempotencyKey,
    )
    if (existing) return existing
  }

  // Pre-check optimistic lock if provided
  if (options && 'expectedVersion' in options && options.expectedVersion !== undefined) {
    const current = await getActiveSystemPrompt(db)
    const currentVersion = current?.version ?? null
    if (currentVersion !== options.expectedVersion) {
      throw new PromptConflictError(options.expectedVersion, currentVersion)
    }
  }

  const createdAt = Date.now()
  const hasBatch = typeof db.batch === 'function'

  if (hasBatch) {
    // Atomic transaction: allocate next version + insert + update active pointer together.
    // Conditional WHERE enforces optimistic lock inside the same transaction if expectedVersion was specified.
    const expectGuardSql =
      options && 'expectedVersion' in options && options.expectedVersion !== undefined
        ? options.expectedVersion === null
          ? `WHERE NOT EXISTS (SELECT 1 FROM {admin_prompt_state} WHERE key = 'system_prompt')`
          : `WHERE EXISTS (SELECT 1 FROM {admin_prompt_state} WHERE key = 'system_prompt' AND active_version = ?)`
        : ''
    const expectParams =
      options &&
      'expectedVersion' in options &&
      options.expectedVersion !== undefined &&
      options.expectedVersion !== null
        ? [options.expectedVersion]
        : []

    const batchResults = await db.batch([
      {
        sql: `INSERT INTO {admin_prompt_versions} (version, content, created_by, created_at, proposal_id, reason, idempotency_key)
              SELECT COALESCE(MAX(version), 0) + 1, ?, ?, ?, ?, ?, ?
              FROM {admin_prompt_versions}
              ${expectGuardSql}`,
        params: [normalized, actorId, createdAt, proposalId ?? null, reason, idempotencyKey, ...expectParams],
      },
      {
        sql: `INSERT INTO {admin_prompt_state} (key, active_version, updated_at)
              SELECT 'system_prompt', v, ?
              FROM (SELECT MAX(version) AS v FROM {admin_prompt_versions})
              WHERE v IS NOT NULL AND changes() > 0
              ON CONFLICT(key) DO UPDATE SET active_version = excluded.active_version, updated_at = excluded.updated_at`,
        params: [createdAt],
      },
    ])

    const insertedChanges = batchResults[0]?.changes ?? 0
    if (insertedChanges === 0) {
      const current = await getActiveSystemPrompt(db)
      throw new PromptConflictError(options?.expectedVersion ?? null, current?.version ?? null)
    }

    const active = await getActiveSystemPrompt(db)
    if (active) return active
    throw new Error('系统提示词版本原子激活失败')
  }

  // Fallback for minimal mock DBs without batch()
  const allocated = await db.first<{ version: number }>(
    `INSERT INTO {admin_prompt_versions} (version, content, created_by, created_at, proposal_id, reason, idempotency_key)
     SELECT COALESCE(MAX(version), 0) + 1, ?, ?, ?, ?, ?, ? FROM {admin_prompt_versions}
     RETURNING version`,
    normalized,
    actorId,
    createdAt,
    proposalId ?? null,
    reason,
    idempotencyKey,
  )
  if (!allocated) throw new Error('系统提示词版本分配失败')
  const version = allocated.version
  await db.run(
    `INSERT INTO {admin_prompt_state} (key, active_version, updated_at)
     VALUES ('system_prompt', ?, ?)
     ON CONFLICT(key) DO UPDATE SET active_version = excluded.active_version, updated_at = excluded.updated_at`,
    version,
    createdAt,
  )
  return { version, content: normalized, created_by: actorId, created_at: createdAt, reason, idempotency_key: idempotencyKey }
}

export async function activateSystemPromptVersion(
  db: PluginDB,
  version: number,
  expectedVersion?: number | null,
): Promise<SystemPromptVersion | null> {
  const row = await getSystemPromptVersion(db, version)
  if (!row) return null

  if (expectedVersion !== undefined) {
    const current = await getActiveSystemPrompt(db)
    const currentVersion = current?.version ?? null
    if (currentVersion !== expectedVersion) {
      throw new PromptConflictError(expectedVersion, currentVersion)
    }
    const result =
      expectedVersion === null
        ? await db.run(
            `INSERT INTO {admin_prompt_state} (key, active_version, updated_at)
             SELECT 'system_prompt', ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM {admin_prompt_state} WHERE key = 'system_prompt')`,
            version,
            Date.now(),
          )
        : await db.run(
            `UPDATE {admin_prompt_state}
             SET active_version = ?, updated_at = ?
             WHERE key = 'system_prompt' AND active_version = ?`,
            version,
            Date.now(),
            expectedVersion,
          )
    if (result.changes === 0) {
      const latest = await getActiveSystemPrompt(db)
      throw new PromptConflictError(expectedVersion, latest?.version ?? null)
    }
    return row
  }

  await db.run(
    `INSERT INTO {admin_prompt_state} (key, active_version, updated_at)
     VALUES ('system_prompt', ?, ?)
     ON CONFLICT(key) DO UPDATE SET active_version = excluded.active_version, updated_at = excluded.updated_at`,
    version,
    Date.now(),
  )
  return row
}

/** 删除 D1 覆盖指针，回退到插件配置中的 system_prompt；历史版本保留。 */
export async function resetSystemPromptOverride(
  db: PluginDB,
  expectedVersion?: number | null,
): Promise<void> {
  if (expectedVersion !== undefined) {
    const current = await getActiveSystemPrompt(db)
    const currentVersion = current?.version ?? null
    if (currentVersion !== expectedVersion) {
      throw new PromptConflictError(expectedVersion, currentVersion)
    }
  }
  await db.run(`DELETE FROM {admin_prompt_state} WHERE key = 'system_prompt'`)
}
