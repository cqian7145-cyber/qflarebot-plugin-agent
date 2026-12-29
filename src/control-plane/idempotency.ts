/**
 * Control Plane operation idempotency ledger.
 *
 * Ensures retried management mutations return the original result without
 * re-executing side effects, and rejects reusing an idempotency key with
 * conflicting parameters.
 */
import type { PluginDB } from '@qqbot/sdk'
import type { ControlResult } from './contracts.js'

interface IdempotencyRow {
  idempotency_key: string
  operation: string
  actor_id: string
  request_hash: string
  status: string
  result_json: string | null
  created_at: number
  updated_at: number
}

async function hashRequest(operation: string, actorId: string, input: unknown): Promise<string> {
  const payload = JSON.stringify({ operation, actorId, input: sortKeys(input) })
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function sortKeys(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(sortKeys)
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    out[key] = sortKeys((value as Record<string, unknown>)[key])
  }
  return out
}

export async function runWithControlIdempotency<T>(
  db: PluginDB,
  input: {
    idempotencyKey?: string
    operation: string
    actorId: string
    payload: unknown
  },
  fn: () => Promise<ControlResult<T>>,
): Promise<ControlResult<T>> {
  const key = input.idempotencyKey?.trim()
  if (!key) return fn()

  const requestHash = await hashRequest(input.operation, input.actorId, input.payload)
  const now = Date.now()

  const claim = await db.run(
    `INSERT OR IGNORE INTO {control_idempotency}
       (idempotency_key, operation, actor_id, request_hash, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'in_progress', ?, ?)`,
    key,
    input.operation,
    input.actorId,
    requestHash,
    now,
    now,
  )

  if (claim.changes === 0) {
    const existing = await db.first<IdempotencyRow>(
      `SELECT * FROM {control_idempotency} WHERE idempotency_key = ? LIMIT 1`,
      key,
    )
    if (!existing) {
      return { ok: false, error: { code: 'idempotency_conflict', message: '幂等状态冲突，请重试。', retryable: true } }
    }
    if (existing.operation !== input.operation || existing.actor_id !== input.actorId || existing.request_hash !== requestHash) {
      return {
        ok: false,
        error: {
          code: 'idempotency_mismatch',
          message: '该 idempotencyKey 已被不同参数或身份的请求使用。',
          retryable: false,
        },
      }
    }
    if (existing.status === 'completed' && existing.result_json) {
      try {
        const parsed = JSON.parse(existing.result_json) as ControlResult<T>
        return { ...parsed, replayed: true }
      } catch {
        return { ok: true, replayed: true }
      }
    }
    return {
      ok: false,
      error: {
        code: 'idempotency_in_progress',
        message: '相同幂等键的请求正在处理中，请稍后查询结果。',
        retryable: true,
      },
    }
  }

  try {
    const result = await fn()
    if (result.ok) {
      await db.run(
        `UPDATE {control_idempotency}
         SET status = 'completed', result_json = ?, updated_at = ?
         WHERE idempotency_key = ?`,
        JSON.stringify(result),
        Date.now(),
        key,
      )
    } else {
      // Failed operations release the idempotency slot so the caller can fix and retry.
      await db.run(`DELETE FROM {control_idempotency} WHERE idempotency_key = ?`, key)
    }
    return result
  } catch (error) {
    await db.run(`DELETE FROM {control_idempotency} WHERE idempotency_key = ?`, key).catch(() => undefined)
    throw error
  }
}

export async function pruneControlIdempotency(db: PluginDB, olderThan: number): Promise<number> {
  const res = await db.run(`DELETE FROM {control_idempotency} WHERE created_at < ?`, olderThan)
  return res.changes
}
