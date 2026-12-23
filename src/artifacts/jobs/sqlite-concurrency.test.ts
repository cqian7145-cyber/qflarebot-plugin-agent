import { describe, expect, it } from 'vitest'
import { createTestDb } from '../../../store/sqlite-test-db.js'
import { claimArtifactJob } from './worker.js'
import { ensureArtifactJobSchema, insertArtifactJob, claimArtifactDelivery, finishArtifactDelivery, listDueArtifactDeliveries } from './store.js'
import type { ArtifactJobPayload } from './state.js'

const payload: ArtifactJobPayload = {
  format: 'docx',
  spec: { title: 'SQLite concurrency' },
  deliver: true,
  actor: { userId: 'user-1', conversationId: 'group-1', scene: 'group', targetId: 'group-1', runId: 'run-1' },
}

describe('artifact jobs: real SQLite concurrency and delivery lifecycle', () => {
  it('serializes concurrent generation claims so only one worker owns a job', async () => {
    const harness = createTestDb()
    try {
      await ensureArtifactJobSchema(harness.db)
      await insertArtifactJob(harness.db, { id: 'job-concurrent', payload, now: 1_000 })
      const results = await Promise.all([
        claimArtifactJob(harness.db, 'worker-a', 90_000, 1_001),
        claimArtifactJob(harness.db, 'worker-b', 90_000, 1_001),
      ])
      expect(results.filter(Boolean)).toHaveLength(1)
      const row = await harness.db.first<{ status: string; lease_owner: string }>(
        'SELECT status, lease_owner FROM {artifact_async_jobs} WHERE id=?', 'job-concurrent',
      )
      expect(row?.status).toBe('running')
      expect(['worker-a', 'worker-b']).toContain(row?.lease_owner)
    } finally {
      harness.close()
    }
  })

  it('claims a delivery once, persists success, and excludes it from future retries', async () => {
    const harness = createTestDb()
    try {
      await ensureArtifactJobSchema(harness.db)
      await insertArtifactJob(harness.db, { id: 'job-delivery', payload, now: 1_000 })
      await harness.db.run(
        `UPDATE {artifact_async_jobs} SET status='completed',artifact_id='art-1',delivery_status='pending' WHERE id=?`,
        'job-delivery',
      )
      const claims = await Promise.all([
        claimArtifactDelivery(harness.db, 'job-delivery', 'delivery-a', 2_000, 90_000),
        claimArtifactDelivery(harness.db, 'job-delivery', 'delivery-b', 2_000, 90_000),
      ])
      expect(claims.filter(Boolean)).toHaveLength(1)
      await expect(finishArtifactDelivery(harness.db, 'job-delivery', { ok: true }, 3_000)).resolves.toBe(true)
      const row = await harness.db.first<{ delivery_status: string; delivery_lease_owner: string|null; delivered_at: number }>(
        'SELECT delivery_status,delivery_lease_owner,delivered_at FROM {artifact_async_jobs} WHERE id=?',
        'job-delivery',
      )
      expect(row).toMatchObject({ delivery_status: 'delivered', delivery_lease_owner: null, delivered_at: 3_000 })
      await expect(listDueArtifactDeliveries(harness.db, 4_000, 10)).resolves.toHaveLength(0)
    } finally {
      harness.close()
    }
  })
})
