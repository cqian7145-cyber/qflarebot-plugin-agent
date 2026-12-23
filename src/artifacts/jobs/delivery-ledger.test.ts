import { describe, expect, it, vi } from 'vitest'
import type { PluginDB } from '@qqbot/sdk'
import { claimArtifactDelivery, finishArtifactDelivery } from './store.js'

function mockDb(changes: number) {
  return { run: vi.fn().mockResolvedValue({ changes }) } as unknown as PluginDB & { run: ReturnType<typeof vi.fn> }
}

describe('artifact delivery ledger', () => {
  it('atomically claims only completed jobs awaiting delivery', async () => {
    const db = mockDb(1)
    await expect(claimArtifactDelivery(db, 'job-1', 123)).resolves.toBe(true)
    expect(db.run).toHaveBeenCalledWith(expect.stringContaining("delivery_status IN ('pending','failed')"), 123, 'job-1')
  })

  it('does not claim a job already claimed by another worker', async () => {
    const db = mockDb(0)
    await expect(claimArtifactDelivery(db, 'job-1', 123)).resolves.toBe(false)
  })

  it('records delivery success without changing generation status', async () => {
    const db = mockDb(1)
    await expect(finishArtifactDelivery(db, 'job-1', { ok: true }, 456)).resolves.toBe(true)
    const [sql, status, error, deliveredAt] = db.run.mock.calls[0]
    expect(sql).toContain("status='completed' AND delivery_status='sending'")
    expect(status).toBe('delivered')
    expect(error).toBeNull()
    expect(deliveredAt).toBe(456)
  })

  it('records delivery failure independently from generation', async () => {
    const db = mockDb(1)
    await finishArtifactDelivery(db, 'job-1', { ok: false, error: 'QQ timeout' }, 456)
    const [, status, error, deliveredAt] = db.run.mock.calls[0]
    expect(status).toBe('failed')
    expect(error).toBe('QQ timeout')
    expect(deliveredAt).toBeNull()
  })
})
