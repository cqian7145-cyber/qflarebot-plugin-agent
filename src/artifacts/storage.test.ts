import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginDB, ScopedR2, StoredObject } from '@qqbot/sdk'
import { createTestDb, type SqliteTestDb } from '../store/sqlite-test-db.js'
import { utf8Decode } from './binary.js'
import { ArtifactStorage, ArtifactImmutableKeyConflictError } from './storage.js'
import { createDefaultArtifactRegistry } from './providers/index.js'
import type { ArtifactCreateSpecByFormat, ArtifactFormat } from './types.js'

const open: SqliteTestDb[] = []
function makeDb(): SqliteTestDb {
  const db = createTestDb()
  open.push(db)
  return db
}
afterEach(() => {
  while (open.length) open.pop()?.close()
})

function memoryR2() {
  const objects = new Map<string, Uint8Array>()
  const put = vi.fn(async (key: string, value: Uint8Array) => { objects.set(key, value.slice()) })
  const r2: ScopedR2 = {
    async get(key) { return objects.get(key)?.slice().buffer as ArrayBuffer ?? null },
    async getText(key) { const value = objects.get(key); return value ? utf8Decode(value) : null },
    async getJSON<T>(key: string) { const value = objects.get(key); return value ? JSON.parse(utf8Decode(value)) as T : null },
    async getStream(key) { const value = objects.get(key); return value ? new Response(value.slice()).body : null },
    async put(key, value) {
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(await new Response(value as BodyInit).arrayBuffer())
      await put(key, bytes)
    },
    async delete(key) { for (const item of Array.isArray(key) ? key : [key]) objects.delete(item) },
    async head(key): Promise<StoredObject | null> {
      const value = objects.get(key)
      return value ? { key, size: value.byteLength, uploadedAt: new Date() } : null
    },
    async list(prefix = '') { return [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, size: value.byteLength, uploadedAt: new Date() })) },
  }
  return { r2, objects, put }
}

async function verifyProviderStorageRecovery<F extends ArtifactFormat>(
  format: F,
  filename: string,
  spec: ArtifactCreateSpecByFormat[F],
  expectedText: string,
): Promise<void> {
  const provider = createDefaultArtifactRegistry().require(format)
  const generated = await provider.create({ format, filename, spec })
  const db = makeDb()
  const bucket = memoryR2()
  bucket.put.mockRejectedValueOnce(new Error('injected R2 transient failure'))
  const storage = new ArtifactStorage({ db: db.db, r2: bucket.r2 })
  const key = `artifacts/test/fault-injection/v1/${filename}`

  await expect(storage.putBinary({ r2Key: key, bytes: generated.bytes, contentType: generated.mimeType }))
    .rejects.toThrow('injected R2 transient failure')
  const stored = await storage.putBinary({ r2Key: key, bytes: generated.bytes, contentType: generated.mimeType })
  const recovered = await storage.getBinary(key, stored.checksum)

  expect(recovered).toEqual(generated.bytes)
  expect((await provider.validate({ format, bytes: recovered! })).valid).toBe(true)
  expect((await provider.read({ format, bytes: recovered! })).text).toContain(expectedText)
}

describe('ArtifactStorage immutable key ledger', () => {
  it('recovers a generated DOCX after a transient R2 write failure', async () => {
    await verifyProviderStorageRecovery('docx', 'recovery.docx', {
      title: 'DOCX fault recovery',
      blocks: [{ type: 'paragraph', text: 'DOCX_RECOVERED_CONTENT' }],
    }, 'DOCX_RECOVERED_CONTENT')
  })

  it('recovers a generated PDF after a transient R2 write failure', async () => {
    await verifyProviderStorageRecovery('pdf', 'recovery.pdf', {
      title: 'PDF fault recovery',
      blocks: [{ type: 'paragraph', text: 'PDF_RECOVERED_CONTENT' }],
    }, 'PDF_RECOVERED_CONTENT')
  })

  it('recovers a generated PPTX after a transient R2 write failure', async () => {
    await verifyProviderStorageRecovery('pptx', 'recovery.pptx', {
      title: 'PPTX fault recovery',
      slides: [{ layout: 'cover', title: 'PPTX_RECOVERED_CONTENT' }],
    }, 'PPTX_RECOVERED_CONTENT')
  })

  it('recovers a generated XLSX after a transient R2 write failure', async () => {
    await verifyProviderStorageRecovery('xlsx', 'recovery.xlsx', {
      title: 'XLSX fault recovery',
      sheets: [{ name: 'Recovery', headers: ['Status'], rows: [['XLSX_RECOVERED_CONTENT']] }],
    }, 'XLSX_RECOVERED_CONTENT')
  })


  it('stores once and treats identical retries as idempotent without rewriting R2', async () => {
    const db = makeDb()
    const bucket = memoryR2()
    const storage = new ArtifactStorage({ db: db.db, r2: bucket.r2 })
    const bytes = new TextEncoder().encode('immutable report')

    const first = await storage.putBinary({ r2Key: 'artifacts/u1/a1/v1/report.docx', bytes, contentType: 'application/test' })
    const retry = await storage.putBinary({ r2Key: 'artifacts/u1/a1/v1/report.docx', bytes, contentType: 'application/test' })

    expect(retry.checksum).toBe(first.checksum)
    expect(bucket.put).toHaveBeenCalledTimes(1)
    expect(utf8Decode(bucket.objects.get(first.r2Key)!)).toBe('immutable report')
  })

  it('rejects different bytes for an existing immutable key and preserves original bytes', async () => {
    const db = makeDb()
    const bucket = memoryR2()
    const storage = new ArtifactStorage({ db: db.db, r2: bucket.r2 })
    await storage.putBinary({ r2Key: 'artifacts/u1/a1/v1/report.docx', bytes: new TextEncoder().encode('version one'), contentType: 'application/test' })

    await expect(storage.putBinary({
      r2Key: 'artifacts/u1/a1/v1/report.docx',
      bytes: new TextEncoder().encode('different content'),
      contentType: 'application/test',
    })).rejects.toBeInstanceOf(ArtifactImmutableKeyConflictError)

    expect(utf8Decode(bucket.objects.get('artifacts/u1/a1/v1/report.docx')!)).toBe('version one')
    expect(bucket.put).toHaveBeenCalledTimes(1)
  })

  it('allows a retry after an R2 outage only when the reserved checksum matches', async () => {
    const db = makeDb()
    const bucket = memoryR2()
    bucket.put.mockRejectedValueOnce(new Error('temporary R2 outage'))
    const storage = new ArtifactStorage({ db: db.db, r2: bucket.r2 })
    const bytes = new TextEncoder().encode('recoverable write')

    await expect(storage.putBinary({ r2Key: 'artifacts/u1/a2/v1/file.pdf', bytes, contentType: 'application/test' })).rejects.toThrow('temporary R2 outage')
    await expect(storage.putBinary({ r2Key: 'artifacts/u1/a2/v1/file.pdf', bytes, contentType: 'application/test' })).resolves.toMatchObject({ byteSize: bytes.byteLength })
  })

  it('recovers the reserved bytes after an interrupted metadata commit', async () => {
    const db = makeDb()
    const bucket = memoryR2()
    const storage = new ArtifactStorage({ db: db.db, r2: bucket.r2 })
    const bytes = new TextEncoder().encode('already uploaded before D1 commit')
    const saved = await storage.putBinary({ r2Key: 'artifacts/u1/recovery/v1/report.pdf', bytes, contentType: 'application/test' })

    const recovered = await storage.getReservedBinary(saved.r2Key, 'application/test')
    expect(recovered?.checksum).toBe(saved.checksum)
    expect(recovered?.bytes).toEqual(bytes)
  })

  it('releases an immutable reservation only after the R2 object is confirmed deleted', async () => {
    const db = makeDb()
    const bucket = memoryR2()
    const storage = new ArtifactStorage({ db: db.db, r2: bucket.r2 })
    const key = 'artifacts/u1/release/v1/report.docx'
    await storage.putBinary({ r2Key: key, bytes: new TextEncoder().encode('old bytes'), contentType: 'application/test' })

    await storage.deleteBinary(key)
    await expect(storage.putBinary({
      r2Key: key,
      bytes: new TextEncoder().encode('replacement bytes'),
      contentType: 'application/test',
    })).resolves.toMatchObject({ r2Key: key })
  })

  it('serializes competing different payloads for the same key through D1', async () => {
    const db = makeDb()
    const bucket = memoryR2()
    const storage = new ArtifactStorage({ db: db.db, r2: bucket.r2 })
    const results = await Promise.allSettled([
      storage.putBinary({ r2Key: 'artifacts/u1/a3/v1/file.xlsx', bytes: new TextEncoder().encode('alpha'), contentType: 'application/test' }),
      storage.putBinary({ r2Key: 'artifacts/u1/a3/v1/file.xlsx', bytes: new TextEncoder().encode('beta'), contentType: 'application/test' }),
    ])

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
    expect(bucket.objects.size).toBe(1)
  })
})
