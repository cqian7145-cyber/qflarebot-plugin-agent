/**
 * Mandatory durable audit ledger for privileged Control Plane operations.
 *
 * Unlike ordinary tool audit (`{tool_audit}` controlled by `enable_audit`),
 * Control Plane audit ALWAYS persists high-privilege changes and access denials
 * to `{control_audit}` with automatic secret redaction.
 */
import type { PluginDB } from '@qqbot/sdk'
import type { ControlEntrypoint } from './contracts.js'

export interface ControlAuditRow {
  id: string
  actor_id: string
  actor_role: string
  entrypoint: ControlEntrypoint
  operation: string
  target_type: string
  target_id: string
  before_json: string | null
  after_json: string | null
  status: string
  error_code: string | null
  error_message: string | null
  run_id: string | null
  idempotency_key: string | null
  created_at: number
}

export interface ControlAuditInput {
  id?: string
  actorId: string
  actorRole: string
  entrypoint: ControlEntrypoint
  operation: string
  targetType?: string
  targetId?: string
  before?: unknown
  after?: unknown
  status: 'success' | 'failed' | 'denied' | 'conflict'
  errorCode?: string
  errorMessage?: string
  runId?: string
  idempotencyKey?: string
  createdAt?: number
}

const SENSITIVE_KEY_PATTERN =
  /api[-_]?key|token|secret|password|authorization|cookie|credential|bearer|private[-_]?key|auth[-_]?json/i

const MAX_AUDIT_JSON_CHARS = 4_000

/**
 * Recursively redact secrets before writing any payload to durable audit storage.
 */
export function redactSensitiveData(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[TRUNCATED]'
  if (value === null || value === undefined) return value
  if (typeof value === 'string') {
    // Mask Bearer tokens or obvious sk-* secrets embedded in strings
    return value
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
      .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactSensitiveData(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]'
      } else {
        out[k] = redactSensitiveData(v, depth + 1)
      }
    }
    return out
  }
  return String(value)
}

function safeSerialize(value: unknown): string | null {
  if (value === undefined) return null
  try {
    const json = JSON.stringify(redactSensitiveData(value))
    if (!json) return null
    return json.length > MAX_AUDIT_JSON_CHARS
      ? `${json.slice(0, MAX_AUDIT_JSON_CHARS)}...[truncated]`
      : json
  } catch {
    return '[UNSERIALIZABLE]'
  }
}

export async function recordControlAudit(
  db: PluginDB,
  input: ControlAuditInput,
): Promise<string> {
  const id = input.id ?? crypto.randomUUID()
  const createdAt = input.createdAt ?? Date.now()
  await db.run(
    `INSERT INTO {control_audit}
       (id, actor_id, actor_role, entrypoint, operation, target_type, target_id,
        before_json, after_json, status, error_code, error_message, run_id, idempotency_key, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.actorId,
    input.actorRole,
    input.entrypoint,
    input.operation,
    input.targetType ?? '',
    input.targetId ?? '',
    safeSerialize(input.before),
    safeSerialize(input.after),
    input.status,
    input.errorCode ?? null,
    input.errorMessage ? String(redactSensitiveData(input.errorMessage)).slice(0, 500) : null,
    input.runId ?? null,
    input.idempotencyKey ?? null,
    createdAt,
  )
  return id
}

export async function listControlAudit(
  db: PluginDB,
  options?: { limit?: number; operation?: string; status?: string },
): Promise<ControlAuditRow[]> {
  const clauses: string[] = []
  const params: unknown[] = []
  if (options?.operation) {
    clauses.push('operation = ?')
    params.push(options.operation)
  }
  if (options?.status) {
    clauses.push('status = ?')
    params.push(options.status)
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
  const limit = Math.max(1, Math.min(200, Math.trunc(options?.limit ?? 50)))
  return db.all<ControlAuditRow>(
    `SELECT * FROM {control_audit} ${where} ORDER BY created_at DESC LIMIT ?`,
    ...params,
    limit,
  )
}

export async function getControlAudit(
  db: PluginDB,
  id: string,
): Promise<ControlAuditRow | null> {
  return db.first<ControlAuditRow>(
    `SELECT * FROM {control_audit} WHERE id = ? LIMIT 1`,
    id,
  )
}

export async function pruneControlAudit(db: PluginDB, olderThan: number): Promise<number> {
  const res = await db.run(`DELETE FROM {control_audit} WHERE created_at < ?`, olderThan)
  return res.changes
}
