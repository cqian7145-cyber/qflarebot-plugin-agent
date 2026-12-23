import { describe, expect, it, vi } from 'vitest'
import type { PluginDB } from '@qqbot/sdk'
import { recoverExpiredArtifactJobs } from './recovery.js'

function recoveryDb(changes: number) {
  return {
    exec: vi.fn().mockResolvedValue(undefined),
    run: vi.fn().mockResolvedValue({ changes }),
  } as unknown as PluginDB & { exec: ReturnType<typeof vi.fn>; run: ReturnType<typeof vi.fn> }
}

describe('artifact job crash recovery', () => {
  it('requeues expired running leases and marks exhausted jobs failed in SQL', async () => {
    const db = recoveryDb(2)
    await expect(recoverExpiredArtifactJobs(db, 500_000, 20)).resolves.toBe(2)
    expect(db.exec).toHaveBeenCalled()
    const call = db.run.mock.calls[0]!
    const [sql, nextRunAt, completedAt, updatedAt, leaseExpiredAt, limit] = call
    expect(sql).toContain("status=CASE WHEN attempt>=max_attempts THEN 'failed' ELSE 'queued' END")
    expect(sql).toContain("lease_owner=NULL,lease_expires_at=NULL")
    expect(sql).toContain("status='running'")
    expect([nextRunAt, completedAt, updatedAt, leaseExpiredAt, limit]).toEqual([500_000, 500_000, 500_000, 500_000, 20])
  })

  it('clamps recovery batch size to a safe maximum', async () => {
    const db = recoveryDb(0)
    await recoverExpiredArtifactJobs(db, 100, 10_000)
    expect(db.run.mock.calls[0]![5]).toBe(100)
  })
})
