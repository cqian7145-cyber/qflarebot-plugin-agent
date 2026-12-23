import type { PluginDB } from '@qqbot/sdk'
import { computeSha256Hex, utf8Encode } from '../binary.js'
import type { ArtifactJobPayload, ArtifactJobRecord, ArtifactJobStatus } from './state.js'
import { ensureArtifactJobSchema, insertArtifactJob } from './store.js'

export interface EnqueueArtifactJobOptions {
  /** Stable host invocation identity; raw value is hashed before persistence. */
  idempotencyKey?: string
  maxAttempts?: number
}

export interface EnqueuedArtifactJob {
  jobId: string
  status: ArtifactJobStatus
  artifactId: string | null
  filename: string | null
  deduplicated: boolean
}

export async function enqueueArtifactJob(
  db: PluginDB,
  payload: ArtifactJobPayload,
  options: EnqueueArtifactJobOptions = {},
): Promise<EnqueuedArtifactJob> {
  await ensureArtifactJobSchema(db)

  const payloadJson = JSON.stringify(payload)
  const requestHash = await computeSha256Hex(utf8Encode(payloadJson))
  const jobId = options.idempotencyKey
    ? `art_${(await computeSha256Hex(utf8Encode(options.idempotencyKey))).slice(0, 48)}`
    : `art_${crypto.randomUUID().replace(/-/g, '')}`

  await insertArtifactJob(db, {
    id: jobId,
    payload,
    now: Date.now(),
    maxAttempts: options.maxAttempts,
    ...(options.idempotencyKey ? { requestHash } : {}),
  })

  const persisted = await db.first<ArtifactJobRecord>(
    'SELECT * FROM {artifact_async_jobs} WHERE id = ? LIMIT 1',
    jobId,
  )
  if (!persisted) {
    throw new Error('Artifact generation ledger write was not visible after enqueue')
  }

  if (
    options.idempotencyKey &&
    (persisted.request_hash !== requestHash ||
      persisted.user_id !== payload.actor.userId ||
      persisted.user_conversation !== payload.actor.conversationId)
  ) {
    throw new Error('Artifact idempotency conflict: invocation identity was reused with a different payload or scope')
  }

  return {
    jobId: persisted.id,
    status: persisted.status,
    artifactId: persisted.artifact_id,
    filename: persisted.filename,
    deduplicated: persisted.created_at !== persisted.updated_at || persisted.attempt > 0 || persisted.status !== 'queued',
  }
}
