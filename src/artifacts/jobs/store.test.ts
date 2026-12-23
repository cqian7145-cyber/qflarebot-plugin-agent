import { describe, expect, it, vi } from 'vitest'
import type { PluginDB } from '@qqbot/sdk'
import { ensureArtifactJobSchema } from './store.js'

function schemaDb(exec: ReturnType<typeof vi.fn>) {
  return { exec } as unknown as PluginDB
}

describe('artifact job schema upgrades', () => {
  it('ignores only the expected duplicate-column error on repeat initialization', async () => {
    const exec = vi.fn()
      .mockResolvedValueOnce(undefined) // create table
      .mockRejectedValueOnce(new Error('duplicate column name: delivery_max_attempts'))
      .mockResolvedValue(undefined) // indexes
    await expect(ensureArtifactJobSchema(schemaDb(exec))).resolves.toBeUndefined()
    expect(exec).toHaveBeenCalledTimes(7)
  })

  it('propagates D1 failures instead of silently continuing with an invalid schema', async () => {
    const outage = new Error('D1_ERROR: database is temporarily unavailable')
    const exec = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(outage)
    await expect(ensureArtifactJobSchema(schemaDb(exec))).rejects.toBe(outage)
    expect(exec).toHaveBeenCalledTimes(2)
  })
})
