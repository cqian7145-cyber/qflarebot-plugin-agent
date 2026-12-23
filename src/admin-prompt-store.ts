import type { PluginDB } from '@qqbot/sdk'

export const MAX_SYSTEM_PROMPT_CHARS = 24_000

export interface SystemPromptVersion {
  version: number
  content: string
  created_by: string
  created_at: number
}

export async function getActiveSystemPrompt(db: PluginDB): Promise<SystemPromptVersion | null> {
  return db.first<SystemPromptVersion>(
    `SELECT v.version, v.content, v.created_by, v.created_at
     FROM {admin_prompt_state} s
     JOIN {admin_prompt_versions} v ON v.version = s.active_version
     WHERE s.key = 'system_prompt'
     LIMIT 1`,
  )
}

export async function listSystemPromptVersions(db: PluginDB, limit = 20): Promise<SystemPromptVersion[]> {
  return db.all<SystemPromptVersion>(
    `SELECT version, content, created_by, created_at
     FROM {admin_prompt_versions}
     ORDER BY version DESC LIMIT ?`,
    Math.max(1, Math.min(50, Math.trunc(limit))),
  )
}

export async function createSystemPromptVersion(
  db: PluginDB,
  content: string,
  actorId: string,
  proposalId?: string,
): Promise<SystemPromptVersion> {
  const normalized = content.trim()
  if (!normalized) throw new Error('系统提示词不能为空')
  if (normalized.length > MAX_SYSTEM_PROMPT_CHARS) {
    throw new Error(`系统提示词超过 ${MAX_SYSTEM_PROMPT_CHARS} 字符上限`)
  }

  if (proposalId) {
    const existing = await db.first<SystemPromptVersion>(
      `SELECT version, content, created_by, created_at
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

  const createdAt = Date.now()
  // INSERT ... SELECT ... RETURNING 在单条 SQLite 语句中分配并返回版本号，
  // 避免并发 Owner 操作先读 MAX 再写入造成版本号竞争。
  const allocated = await db.first<{ version: number }>(
    `INSERT INTO {admin_prompt_versions} (version, content, created_by, created_at, proposal_id)
     SELECT COALESCE(MAX(version), 0) + 1, ?, ?, ?, ? FROM {admin_prompt_versions}
     RETURNING version`,
    normalized,
    actorId,
    createdAt,
    proposalId ?? null,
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
  return { version, content: normalized, created_by: actorId, created_at: createdAt }
}

export async function activateSystemPromptVersion(
  db: PluginDB,
  version: number,
): Promise<SystemPromptVersion | null> {
  const row = await db.first<SystemPromptVersion>(
    `SELECT version, content, created_by, created_at
     FROM {admin_prompt_versions} WHERE version = ?`,
    version,
  )
  if (!row) return null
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
export async function resetSystemPromptOverride(db: PluginDB): Promise<void> {
  await db.run(`DELETE FROM {admin_prompt_state} WHERE key = 'system_prompt'`)
}
