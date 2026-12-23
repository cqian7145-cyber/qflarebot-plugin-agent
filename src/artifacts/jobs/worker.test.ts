import { describe, expect, it, vi } from 'vitest'
import type { PluginDB } from '@qqbot/sdk'
import { claimArtifactJob, runOneArtifactJob } from './worker.js'
import type { ArtifactJobRecord } from './state.js'

const job = {
  id: 'job-1', user_id: 'u1', user_conversation: 'c1', request_hash: '', status: 'queued',
  stage: 'queued', payload_json: JSON.stringify({ format: 'docx', spec: {}, deliver: false, actor: { userId: 'u1', conversationId: 'c1', scene: 'c2c', targetId: 'u1', runId: 'r1', isBotAdmin: false } }),
  artifact_id: null, filename: null, error_message: null, attempt: 1, max_attempts: 3,
  lease_owner: null, lease_expires_at: null, progress: 0, created_at: 1, updated_at: 1,
  next_run_at: 1, completed_at: null,
} as ArtifactJobRecord

function dbMock(first: (...args: unknown[]) => Promise<unknown>, run = vi.fn().mockResolvedValue({ changes: 1 })) {
  return {
    exec: vi.fn().mockResolvedValue(undefined),
    first: vi.fn(first),
    run,
  } as unknown as PluginDB & { first: ReturnType<typeof vi.fn>; run: ReturnType<typeof vi.fn> }
}

describe('artifact worker reliability', () => {
  it('allows only one winner when concurrent workers race to claim', async () => {
    let claimed = false
    const db = dbMock(async () => {
      if (claimed) return null
      claimed = true
      return { ...job, status: 'running', lease_owner: 'worker-a' }
    })
    const results = await Promise.all([
      claimArtifactJob(db, 'worker-a', 90_000, 10),
      claimArtifactJob(db, 'worker-b', 90_000, 10),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
  })

  it('moves provider failures to retry_wait and persists backoff', async () => {
    const run = vi.fn().mockResolvedValue({ changes: 1 })
    const db = dbMock(async () => ({ ...job, attempt: 1 }), run)
    const processor = { process: vi.fn().mockRejectedValue(new Error('provider unavailable')) }
    await expect(runOneArtifactJob({ db, processor, workerId: 'worker-a', now: () => 10 })).resolves.toBe(true)
    expect(processor.process).toHaveBeenCalledOnce()
    const sql = String(run.mock.calls[0]?.[0])
    expect(sql).toContain('status = ?')
    expect(run.mock.calls[0]?.slice(1)).toContain('retry_wait')
    expect(run.mock.calls[0]?.slice(1)).toContain('provider unavailable')
  })

  it('marks provider failures terminal after the retry budget is exhausted', async () => {
    const run = vi.fn().mockResolvedValue({ changes: 1 })
    const db = dbMock(async () => ({ ...job, attempt: 3, max_attempts: 3 }), run)
    const processor = { process: vi.fn().mockRejectedValue(new Error('permanent provider error')) }
    await runOneArtifactJob({ db, processor, workerId: 'worker-a', now: () => 10 })
    expect(run.mock.calls[0]?.slice(1)).toContain('failed')
  })

  it('does not call Provider again when persisting completion fails after generation', async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(new Error('D1 write failed'))
      .mockResolvedValueOnce({ changes: 1 })
    const db = dbMock(async () => ({ ...job }), run)
    const processor = { process: vi.fn().mockResolvedValue({ artifactId: 'artifact-1', filename: 'test.docx', deliveryStatus: 'pending' as const }) }
    await expect(runOneArtifactJob({ db, processor, workerId: 'worker-a', now: () => 10 })).resolves.toBe(true)
    expect(processor.process).toHaveBeenCalledOnce()
    // Completion persistence failed, so the worker records retry_wait; it must not regenerate in this attempt.
    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls[1]?.slice(1)).toContain('retry_wait')
    expect(run.mock.calls[1]?.slice(1)).toContain('D1 write failed')
  })
})
