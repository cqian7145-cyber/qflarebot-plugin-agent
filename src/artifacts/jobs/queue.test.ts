import { afterEach, describe, expect, it } from 'vitest'
import type { ArtifactJobPayload } from './state.js'
import { enqueueArtifactJob } from './queue.js'
import { createTestDb, type SqliteTestDb } from '../../store/sqlite-test-db.js'

const open: SqliteTestDb[] = []
function makeDb(): SqliteTestDb {
  const db = createTestDb()
  open.push(db)
  return db
}
afterEach(() => {
  while (open.length) open.pop()?.close()
})

const payload: ArtifactJobPayload = {
  format: 'docx',
  spec: { title: 'Stable request', blocks: [{ type: 'paragraph', text: 'hello' }] },
  deliver: true,
  actor: { userId: 'user-1', conversationId: 'conversation-1', scene: 'c2c', targetId: 'user-1', runId: 'run-1' },
}

describe('artifact generation ledger', () => {
  it('returns the same job for a replayed invocation and creates only one row', async () => {
    const h = makeDb()
    const first = await enqueueArtifactJob(h.db, payload, { idempotencyKey: 'run-1:step-2:call-3' })
    const replay = await enqueueArtifactJob(h.db, payload, { idempotencyKey: 'run-1:step-2:call-3' })

    expect(replay.jobId).toBe(first.jobId)
    expect(replay.status).toBe('queued')
    const rows = await h.db.all<{ id: string }>('SELECT id FROM {artifact_async_jobs}')
    expect(rows).toHaveLength(1)
  })

  it('rejects a reused invocation identity when the payload changes', async () => {
    const h = makeDb()
    await enqueueArtifactJob(h.db, payload, { idempotencyKey: 'run-1:step-2:call-4' })

    await expect(enqueueArtifactJob(h.db, {
      ...payload,
      spec: { title: 'Different payload' },
    }, { idempotencyKey: 'run-1:step-2:call-4' })).rejects.toThrow(/idempotency.*conflict/i)
  })

  it('rejects reuse of an invocation identity across owners or conversations', async () => {
    const h = makeDb()
    await enqueueArtifactJob(h.db, payload, { idempotencyKey: 'run-1:step-2:call-5' })

    await expect(enqueueArtifactJob(h.db, {
      ...payload,
      actor: { ...payload.actor, userId: 'user-2' },
    }, { idempotencyKey: 'run-1:step-2:call-5' })).rejects.toThrow(/idempotency.*conflict/i)
  })

  it('returns the persisted terminal status and artifact reference on replay', async () => {
    const h = makeDb()
    const queued = await enqueueArtifactJob(h.db, payload, { idempotencyKey: 'run-1:step-2:call-6' })
    await h.db.run(
      "UPDATE {artifact_async_jobs} SET status='completed',artifact_id='artifact-123',filename='final.docx' WHERE id=?",
      queued.jobId,
    )

    const replay = await enqueueArtifactJob(h.db, payload, { idempotencyKey: 'run-1:step-2:call-6' })
    expect(replay).toMatchObject({ jobId: queued.jobId, status: 'completed', artifactId: 'artifact-123', filename: 'final.docx' })
  })
})
