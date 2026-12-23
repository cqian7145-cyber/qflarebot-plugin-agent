import { describe, expect, it, vi } from 'vitest'
import type { PluginDB } from '@qqbot/sdk'
import { claimArtifactDelivery, finishArtifactDelivery, listDueArtifactDeliveries, recoverStaleArtifactDeliveries } from './store.js'

function mockDb(changes: number) {
  return { run: vi.fn().mockResolvedValue({ changes }) } as unknown as PluginDB & { run: ReturnType<typeof vi.fn> }
}

describe('artifact delivery ledger', () => {
  it('atomically claims only completed jobs awaiting delivery', async () => {
    const db = mockDb(1)
    await expect(claimArtifactDelivery(db, 'job-1', 'worker-a', 123, 90_000)).resolves.toBe(true)
    expect(db.run).toHaveBeenCalledWith(expect.stringContaining("delivery_status IN ('pending','failed')"), 'worker-a', 90_123, 123, 'job-1')
  })

  it('does not claim a job already claimed by another worker', async () => {
    const db = mockDb(0)
    await expect(claimArtifactDelivery(db, 'job-1', 'worker-b', 123, 90_000)).resolves.toBe(false)
  })

  it('records delivery success without changing generation status', async () => {
    const db = mockDb(1)
    await expect(finishArtifactDelivery(db, 'job-1', { ok: true }, 456)).resolves.toBe(true)
    const call = db.run.mock.calls[0]!
    const [sql, status, error, deliveredAt, , nextRunAt] = call
    expect(sql).toContain("status='completed' AND delivery_status='sending'")
    expect(status).toBe('delivered')
    expect(error).toBeNull()
    expect(deliveredAt).toBe(456)
    expect(nextRunAt).toBe(456)
  })

  it('records delivery failure independently from generation and backs off for 60 seconds', async () => {
    const db = mockDb(1)
    await finishArtifactDelivery(db, 'job-1', { ok: false, error: 'QQ timeout' }, 456)
    const call = db.run.mock.calls[0]!
    const [, status, error, deliveredAt, , , nextRunAt] = call
    expect(status).toBe('failed')
    expect(error).toBe('QQ timeout')
    expect(deliveredAt).toBeNull()
    expect(nextRunAt).toBe(60_456)
  })
  it('recovers stale sending attempts as failed without touching generated artifact state', async () => {
    const db = mockDb(2)
    await expect(recoverStaleArtifactDeliveries(db, 300_000, 120_000, 25)).resolves.toBe(2)
    const call = db.run.mock.calls[0]!
    expect(call[0]).toContain("delivery_status='sending'")
    expect(call[0]).toContain('delivery_lease_expires_at<=?')
    expect(call[0]).toContain('delivery_lease_owner=NULL')
    expect(call[0]).toContain("status='completed'")
    expect(call.slice(1)).toEqual([300_000, 300_000, 300_000, 25])
  })

  it('excludes jobs whose delivery retry budget is exhausted', async () => {
    const db = { all: vi.fn().mockResolvedValue([]) } as unknown as PluginDB & { all: ReturnType<typeof vi.fn> }
    await listDueArtifactDeliveries(db, 900, 5)
    expect(db.all.mock.calls[0]![0]).toContain('delivery_attempt<delivery_max_attempts')
  })

  it('lists only due generated jobs awaiting delivery', async () => {
    const db = { all: vi.fn().mockResolvedValue([]) } as unknown as PluginDB & { all: ReturnType<typeof vi.fn> }
    await expect(listDueArtifactDeliveries(db, 900, 5)).resolves.toEqual([])
    expect(db.all).toHaveBeenCalledWith(expect.stringContaining("delivery_status IN ('pending','failed')"), 900, 5)
  })
})
