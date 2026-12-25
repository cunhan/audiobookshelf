#!/usr/bin/env node
'use strict'

/**
 * One-time importer: copy an existing Audiobookshelf SQLite database into a
 * PostgreSQL database whose schema was already created by the app's sync().
 *
 * - SQLite is opened READ-ONLY and is never modified.
 * - Runs inside a single PostgreSQL transaction; any error rolls everything back.
 * - Values are converted according to the target PostgreSQL column types
 *   (TINYINT 0/1 -> boolean, DATETIME text -> timestamptz, JSON text -> json).
 * - Target tables must be empty unless --replace is passed (then they are
 *   truncated first). `migrationsMeta` is skipped by default because the target
 *   database already carries its own migration version metadata.
 *
 * Usage:
 *   node tools/sqlite-to-pg-import.js \
 *     --sqlite E:/path/to/config/absdatabase.sqlite \
 *     --pg postgresql://postgres:postgres@host:5432/audiobookshelf \
 *     [--replace] [--dry-run]
 */

const sqlite3 = require('sqlite3')
const { Client } = require('pg')

function parseArgs(argv) {
  const args = { replace: false, dryRun: false, batch: 200, skip: ['migrationsMeta'] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--sqlite') args.sqlite = argv[++i]
    else if (a === '--pg') args.pg = argv[++i]
    else if (a === '--replace') args.replace = true
    else if (a === '--dry-run') args.dryRun = true
    else if (a === '--batch') args.batch = parseInt(argv[++i], 10)
    else if (a === '--skip') args.skip = argv[++i].split(',').map((s) => s.trim()).filter(Boolean)
    else if (a === '--help' || a === '-h') args.help = true
    else throw new Error(`Unknown argument: ${a}`)
  }
  return args
}

function openSqlite(file) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(file, sqlite3.OPEN_READONLY, (err) => (err ? reject(err) : resolve(db)))
  })
}

function sqliteAll(db, sql, params = []) {
  return new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))))
}

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"'
}

// Parent-first order; every table not listed is appended alphabetically.
const TABLE_ORDER = [
  'users',
  'libraries',
  'libraryFolders',
  'series',
  'authors',
  'books',
  'podcasts',
  'libraryItems',
  'bookAuthors',
  'bookSeries',
  'podcastEpisodes',
  'collections',
  'collectionBooks',
  'playlists',
  'playlistMediaItems',
  'mediaProgresses',
  'devices',
  'playbackSessions',
  'feeds',
  'feedEpisodes',
  'customMetadataProviders',
  'mediaItemShares',
  'apiKeys',
  'sessions',
  'settings'
]

function convertFactory(pgType) {
  const t = String(pgType).toLowerCase()
  if (t === 'boolean') {
    return (v) => {
      if (v === null || v === undefined) return null
      if (v === true || v === 1 || v === '1' || v === 'true' || v === 'TRUE') return true
      if (v === false || v === 0 || v === '0' || v === 'false' || v === 'FALSE') return false
      throw new Error(`Cannot convert ${JSON.stringify(v)} to boolean`)
    }
  }
  if (t === 'json' || t === 'jsonb') {
    return (v) => {
      if (v === null || v === undefined) return null
      if (typeof v !== 'string') return JSON.stringify(v)
      if (v.trim() === '') return null
      JSON.parse(v) // validate; PG stores the original text
      return v
    }
  }
  if (t.startsWith('timestamp') || t === 'date') {
    return (v) => {
      if (v === null || v === undefined) return null
      if (v instanceof Date) return v.toISOString()
      if (typeof v === 'number') return new Date(v).toISOString()
      const s = String(v).trim()
      // SQLite DATETIME format: "2025-09-20 09:30:34.643 +00:00"
      const iso = s.replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T').replace(/ ([+-]\d{2}:\d{2})$/, '$1')
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) throw new Error(`Cannot parse timestamp ${JSON.stringify(v)}`)
      return d.toISOString()
    }
  }
  if (t === 'bigint') {
    return (v) => {
      if (v === null || v === undefined) return null
      if (typeof v === 'bigint') return v.toString()
      if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Math.trunc(v))
      return String(v)
    }
  }
  if (t === 'integer' || t === 'smallint') {
    return (v) => {
      if (v === null || v === undefined) return null
      return typeof v === 'number' ? Math.trunc(v) : parseInt(String(v), 10)
    }
  }
  if (t === 'double precision' || t === 'real' || t === 'numeric' || t.startsWith('numeric') || t.startsWith('decimal')) {
    return (v) => {
      if (v === null || v === undefined) return null
      return typeof v === 'number' ? v : Number(v)
    }
  }
  if (t === 'uuid' || t === 'text' || t.startsWith('character') || t === 'bytea') {
    return (v) => {
      if (v === null || v === undefined) return null
      return v
    }
  }
  throw new Error(`Unsupported PostgreSQL column type: ${pgType}`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || !args.sqlite || !args.pg) {
    console.log('Usage: node tools/sqlite-to-pg-import.js --sqlite <absdatabase.sqlite> --pg <postgres-url> [--replace] [--dry-run] [--batch 200] [--skip table1,table2]')
    process.exit(args.help ? 0 : 1)
  }

  const src = await openSqlite(args.sqlite)
  const pg = new Client({ connectionString: args.pg })
  await pg.connect()

  try {
    const srcTables = (await sqliteAll(src, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")).map((r) => r.name)
    const pgColsRes = await pg.query(
      `SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ANY($1::text[])
        ORDER BY table_name, ordinal_position`,
      [srcTables]
    )
    const pgTables = new Set(pgColsRes.rows.map((r) => r.table_name))
    const missingTables = srcTables.filter((t) => !pgTables.has(t) && !args.skip.includes(t))
    if (missingTables.length) throw new Error(`Target PostgreSQL schema is missing tables: ${missingTables.join(', ')}`)

    const ordered = [
      ...TABLE_ORDER.filter((t) => srcTables.includes(t)),
      ...srcTables.filter((t) => !TABLE_ORDER.includes(t)).sort()
    ].filter((t) => !args.skip.includes(t) && pgTables.has(t))

    const tablePlans = []
    for (const table of ordered) {
      const sqCols = await sqliteAll(src, `PRAGMA table_info(${quoteIdent(table)})`)
      const pgCols = pgColsRes.rows.filter((r) => r.table_name === table)
      const pgByName = new Map(pgCols.map((c) => [c.column_name, c]))
      const sqNames = sqCols.map((c) => c.name)
      const missingCols = sqNames.filter((n) => !pgByName.has(n))
      if (missingCols.length) throw new Error(`Table "${table}": SQLite columns not present in PostgreSQL: ${missingCols.join(', ')}`)
      const extraPgCols = pgCols.filter((c) => !sqNames.includes(c.column_name))
      const unsatisfied = extraPgCols.filter((c) => c.is_nullable === 'NO' && !c.column_default)
      if (unsatisfied.length) throw new Error(`Table "${table}": NOT NULL PostgreSQL columns without default missing from SQLite: ${unsatisfied.map((c) => c.column_name).join(', ')}`)

      const cols = sqNames.map((name) => {
        const c = pgByName.get(name)
        const pgType = c.data_type === 'USER-DEFINED' ? c.udt_name : c.data_type
        return { name, pgType, convert: convertFactory(pgType) }
      })
      const countRow = await sqliteAll(src, `SELECT count(*) AS c FROM ${quoteIdent(table)}`)
      const targetRow = await pg.query(`SELECT count(*)::int AS c FROM ${quoteIdent(table)}`)
      tablePlans.push({ table, cols, expected: countRow[0].c, targetCount: targetRow.rows[0].c })
      if (extraPgCols.length) {
        console.log(`  note ${table}: extra PG columns left to defaults/null: ${extraPgCols.map((c) => `${c.column_name}(${c.data_type})`).join(', ')}`)
      }
    }

    const nonEmpty = tablePlans.filter((p) => p.targetCount > 0)
    if (nonEmpty.length && !args.replace) {
      throw new Error(`Target tables are not empty: ${nonEmpty.map((p) => `${p.table}=${p.targetCount}`).join(', ')}. Re-run with --replace to truncate them first.`)
    }

    if (args.dryRun) {
      console.log('DRY RUN (validating values, no writes)')
      for (const plan of tablePlans) {
        let checked = 0
        if (plan.expected > 0) {
          const rows = await sqliteAll(src, `SELECT ${plan.cols.map((c) => quoteIdent(c.name)).join(', ')} FROM ${quoteIdent(plan.table)}`)
          for (const row of rows) {
            for (const c of plan.cols) {
              try {
                c.convert(row[c.name])
              } catch (e) {
                throw new Error(`Table "${plan.table}" column "${c.name}" (${c.pgType}): ${e.message}`)
              }
            }
            checked++
          }
        }
        console.log(`  ${plan.table}: sqlite=${plan.expected} (validated ${checked}), target=${plan.targetCount}`)
      }
      console.log('Dry run OK')
      return
    }

    await pg.query('BEGIN')
    try {
      // Disable FK checks and user triggers during bulk load when permitted.
      try {
        await pg.query('SAVEPOINT sr')
        await pg.query("SET LOCAL session_replication_role = 'replica'")
        await pg.query('RELEASE SAVEPOINT sr')
        console.log('session_replication_role=replica: triggers/FK checks disabled for this transaction')
      } catch (e) {
        await pg.query('ROLLBACK TO SAVEPOINT sr')
        console.log('session_replication_role not permitted; continuing with ordered inserts and active triggers')
      }

      if (args.replace && tablePlans.length) {
        await pg.query(`TRUNCATE TABLE ${tablePlans.map((p) => quoteIdent(p.table)).join(', ')} RESTART IDENTITY CASCADE`)
        console.log(`Truncated ${tablePlans.length} target tables`)
      }

      for (const plan of tablePlans) {
        const colSql = plan.cols.map((c) => quoteIdent(c.name)).join(', ')
        const rows = plan.expected > 0
          ? await sqliteAll(src, `SELECT ${plan.cols.map((c) => quoteIdent(c.name)).join(', ')} FROM ${quoteIdent(plan.table)}`)
          : []
        let inserted = 0
        for (let offset = 0; offset < rows.length; offset += args.batch) {
          const slice = rows.slice(offset, offset + args.batch)
          const params = []
          const tuples = []
          for (const row of slice) {
            const ph = []
            for (const c of plan.cols) {
              params.push(c.convert(row[c.name]))
              ph.push('$' + params.length)
            }
            tuples.push('(' + ph.join(', ') + ')')
          }
          await pg.query(`INSERT INTO ${quoteIdent(plan.table)} (${colSql}) VALUES ${tuples.join(', ')}`, params)
          inserted += slice.length
        }
        console.log(`  imported ${plan.table}: ${inserted}/${plan.expected}`)
      }

      // Verify counts inside the same transaction before committing.
      for (const plan of tablePlans) {
        const r = await pg.query(`SELECT count(*)::int AS c FROM ${quoteIdent(plan.table)}`)
        if (r.rows[0].c !== plan.expected) {
          throw new Error(`Row count mismatch for "${plan.table}": sqlite=${plan.expected}, pg=${r.rows[0].c}`)
        }
      }
      await pg.query('COMMIT')
      console.log('Import committed successfully.')
    } catch (e) {
      await pg.query('ROLLBACK')
      throw e
    }
  } finally {
    src.close()
    await pg.end()
  }
}

main().catch((e) => {
  console.error('IMPORT FAILED:', e.message)
  process.exit(1)
})
