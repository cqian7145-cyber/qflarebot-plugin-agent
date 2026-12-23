#!/usr/bin/env node
/**
 * Opt-in real Cloudflare D1 contention smoke test.
 * Requires a dedicated NON-PRODUCTION D1 database.
 */
import { randomUUID } from 'node:crypto'

const token = process.env.CLOUDFLARE_API_TOKEN
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID
const databaseId = process.env.D1_TEST_DATABASE_ID

if (!token || !accountId || !databaseId) {
  throw new Error('Missing CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, or D1_TEST_DATABASE_ID; no D1 request was sent.')
}

const endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`
const table = `artifact_claim_probe_${randomUUID().replaceAll('-', '')}`

const databaseResponse = await fetch(
  `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}`,
  { headers: { Authorization: `Bearer ${token}` } },
)
const databaseBody = await databaseResponse.json()
if (!databaseResponse.ok || databaseBody.success !== true) {
  throw new Error(`Unable to verify D1 test database metadata (HTTP ${databaseResponse.status})`)
}
const databaseName = String(databaseBody.result?.name ?? '').toLowerCase()
if (!databaseName.includes('test') || /prod|production/.test(databaseName)) {
  throw new Error('Refusing to run: D1_TEST_DATABASE_ID must identify a dedicated database whose name includes "test" and excludes "prod".')
}

async function query(sql, params = []) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ sql, params: params.map(String) }),
  })
  const body = await response.json()
  if (!response.ok || body.success !== true || body.errors?.length) {
    throw new Error(`Cloudflare D1 query failed (HTTP ${response.status}): ${JSON.stringify(body.errors ?? body)}`)
  }
  return body.result?.[0] ?? { meta: { changes: 0 }, results: [] }
}

let createAttempted = false
let cleanupConfirmed = false
try {
  createAttempted = true
  await query(`CREATE TABLE "${table}" (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    user_conversation TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    stage TEXT NOT NULL DEFAULT 'queued',
    attempt INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    lease_owner TEXT,
    lease_expires_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    next_run_at INTEGER NOT NULL
  ) WITHOUT ROWID`)

  const now = Date.now()
  const payload = ['job-stable-invocation', 'test-user', 'test-conversation', 'sha256:fixture', 'queued', 0, 3, now, now, now]
  const insertSql = `INSERT INTO "${table}"
    (id,user_id,user_conversation,request_hash,status,attempt,max_attempts,created_at,updated_at,next_run_at)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`
  const insertResults = await Promise.all(
    Array.from({ length: 12 }, () => query(insertSql, payload)),
  )
  const insertChanges = insertResults.reduce((sum, item) => sum + (item.meta?.changes ?? 0), 0)
  if (insertChanges !== 1) throw new Error(`Expected exactly one idempotent insert winner, got ${insertChanges}`)

  const rows = await query(`SELECT id, request_hash, status, attempt FROM "${table}"`)
  if (rows.results?.length !== 1 || rows.results[0].request_hash !== 'sha256:fixture') {
    throw new Error('Generation ledger insert/readback invariant failed')
  }
  const conflictingReplay = await query(insertSql, [...payload.slice(0, 3), 'sha256:different-payload', ...payload.slice(4)])
  if ((conflictingReplay.meta?.changes ?? 0) !== 0) throw new Error('A conflicting invocation unexpectedly replaced the ledger row')
  const afterConflict = await query(`SELECT request_hash FROM "${table}" WHERE id=?`, ['job-stable-invocation'])
  if (afterConflict.results?.[0]?.request_hash !== 'sha256:fixture') throw new Error('A conflicting replay changed the stored request digest')

  const claimSql = `UPDATE "${table}"
    SET status='running', stage='generating', lease_owner=?, lease_expires_at=?, attempt=attempt+1, updated_at=?
    WHERE id=(SELECT id FROM "${table}"
      WHERE status IN ('queued','retry_wait') AND next_run_at<=?
        AND (lease_expires_at IS NULL OR lease_expires_at<=?)
      ORDER BY created_at LIMIT 1)
      AND status IN ('queued','retry_wait')
    RETURNING id, status, stage, lease_owner, attempt`

  const claims = await Promise.all(
    Array.from({ length: 16 }, (_, index) =>
      query(claimSql, [`worker-${index}`, now + 90_000, now + index, now + 100, now + 100]),
    ),
  )
  const winners = claims.flatMap((item) => item.results ?? [])
  if (winners.length !== 1) {
    throw new Error(`Expected exactly one D1 claim winner across 16 concurrent workers, got ${winners.length}`)
  }
  if (winners[0].attempt !== 1) throw new Error(`Unexpected claim attempt counter: ${winners[0].attempt}`)

  const final = await query(`SELECT status, stage, attempt, lease_owner FROM "${table}" WHERE id=?`, ['job-stable-invocation'])
  if (final.results?.[0]?.status !== 'running' || final.results[0].stage !== 'generating' || final.results[0].attempt !== 1) {
    throw new Error('D1 claim state did not persist as expected')
  }

  console.log(JSON.stringify({
    result: 'passed',
    database: 'dedicated D1 test database (identifier redacted)',
    concurrentInsertCalls: 12,
    insertWinners: insertChanges,
    concurrentClaimCalls: 16,
    claimWinners: winners.length,
    persistedAttempt: final.results[0].attempt,
  }, null, 2))
} finally {
  if (createAttempted) {
    try {
      await query(`DROP TABLE IF EXISTS "${table}"`)
      const remaining = await query('SELECT name FROM sqlite_master WHERE type = ? AND name = ?', ['table', table])
      cleanupConfirmed = remaining.results?.length === 0
      if (!cleanupConfirmed) throw new Error('Temporary D1 probe table still exists after DROP TABLE')
      console.log(JSON.stringify({ cleanup: 'confirmed', temporaryTableRemoved: true }))
    } catch (error) {
      console.error('D1 smoke-test cleanup failed; inspect the dedicated test database:', String(error))
      process.exitCode = 1
    }
  }
}
