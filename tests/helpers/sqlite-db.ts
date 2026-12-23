import { createRequire } from 'node:module'
import type { PluginDB } from '@qqbot/sdk'

interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint }
  all(...params: unknown[]): unknown[]
  get(...params: unknown[]): unknown
}

interface SqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): SqliteStatement
  close(): void
}

const require = createRequire(import.meta.url)
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (path: string) => SqliteDatabase
}

/**
 * SQLite-backed PluginDB test adapter.
 *
 * Mirrors QFlareBot's scoped D1 contract: {table} placeholders are rewritten
 * to p_agent_table, and batch() executes atomically.
 */
export function createSqlitePluginDb(): PluginDB & { close(): void } {
  const sqlite = new DatabaseSync(':memory:')
  const rewrite = (sql: string) => sql.replace(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, 'p_agent_$1')
  const params = (values: unknown[]) => values as (string | number | bigint | Uint8Array | null)[]

  const db = {
    async exec(sql: string): Promise<void> {
      sqlite.exec(rewrite(sql))
    },
    async run(sql: string, ...values: unknown[]): Promise<{ changes: number }> {
      const result = sqlite.prepare(rewrite(sql)).run(...params(values))
      return { changes: Number(result.changes) }
    },
    async all<T = Record<string, unknown>>(sql: string, ...values: unknown[]): Promise<T[]> {
      return sqlite.prepare(rewrite(sql)).all(...params(values)) as T[]
    },
    async first<T = Record<string, unknown>>(sql: string, ...values: unknown[]): Promise<T | null> {
      return (sqlite.prepare(rewrite(sql)).get(...params(values)) as T | undefined) ?? null
    },
    async batch<T = Record<string, unknown>>(
      statements: readonly { sql: string; params?: unknown[] }[],
    ): Promise<Array<{ changes: number; results: T[] }>> {
      sqlite.exec('BEGIN')
      try {
        const output: Array<{ changes: number; results: T[] }> = []
        for (const item of statements) {
          const statement = sqlite.prepare(rewrite(item.sql))
          const values = params(item.params ?? [])
          const isRead = /^\s*(SELECT|PRAGMA|WITH)\b/i.test(item.sql)
          if (isRead) {
            const results = statement.all(...values) as T[]
            output.push({ changes: 0, results })
          } else {
            const result = statement.run(...values)
            output.push({ changes: Number(result.changes), results: [] })
          }
        }
        sqlite.exec('COMMIT')
        return output
      } catch (error) {
        sqlite.exec('ROLLBACK')
        throw error
      }
    },
    close() {
      sqlite.close()
    },
  }
  return db as unknown as PluginDB & { close(): void }
}
