const sqlite3 = require('sqlite3')
const { createFixtures } = require('./fixtures')
const { CASES } = require('./cases')

function makeSqliteAdapter(extensionPath = null) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(':memory:', (err) => {
      if (err) return reject(err)
      const adapter = {
        dialect: 'sqlite',
        extLoaded: false,
        extError: null,
        exec: (sql, params = []) =>
          new Promise((res, rej) => db.run(sql, params, function (e) { e ? rej(e) : res() })),
        all: (sql, params = []) =>
          new Promise((res, rej) => db.all(sql, params, (e, rows) => e ? rej(e) : res(rows))),
        close: () => new Promise((res) => db.close(() => res()))
      }
      if (!extensionPath) return resolve(adapter)
      db.loadExtension(extensionPath, (extErr) => {
        adapter.extLoaded = !extErr
        adapter.extError = extErr ? extErr.message : null
        resolve(adapter)
      })
    })
  })
}

async function makePgAdapter(pgUrl) {
  const pg = require('pg')
  // int8 (count(*)) and numeric (sum(bigint)) return string by default; normalize to Number
  pg.types.setTypeParser(20, (v) => Number(v))
  pg.types.setTypeParser(1700, (v) => Number(v))
  const token = `${process.pid}_${Date.now().toString(36)}`
  const schema = `abs_sql_probe_${token}`
  const lowerSchema = `abs_sql_probe_lower_${token}`
  const client = new pg.Client({ connectionString: pgUrl })
  await client.connect()
  await client.query(`CREATE SCHEMA "${schema}"`)
  await client.query(`CREATE SCHEMA "${lowerSchema}"`)
  let unaccentEnabled = false
  try {
    await client.query(`CREATE EXTENSION IF NOT EXISTS unaccent SCHEMA "${schema}"`)
    unaccentEnabled = true
  } catch (_) { /* requires superuser; optional */ }
  await client.query(`SET search_path TO "${schema}", public`)
  return {
    dialect: 'postgres',
    schema,
    lowerSchema,
    unaccentEnabled,
    client,
    exec: (sql, params = []) => client.query(sql, params).then(() => {}),
    all: (sql, params = []) => client.query(sql, params).then((r) => r.rows),
    close: async () => {
      try {
        await client.query('SET search_path TO public')
        await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
        await client.query(`DROP SCHEMA IF EXISTS "${lowerSchema}" CASCADE`)
      } catch (_) { /* best effort cleanup */ }
      await client.end()
    }
  }
}

function normValue(v) {
  if (v === null || v === undefined) return null
  if (v instanceof Date) return v.toISOString()
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'number') return Math.abs(v) < 1e-9 ? 0 : Math.round(v * 1e6) / 1e6
  if (typeof v === 'string') {
    const t = v.trim()
    if ((t.startsWith('[') && t.endsWith(']')) || (t.startsWith('{') && t.endsWith('}'))) {
      try { return JSON.stringify(JSON.parse(t)) } catch (_) { /* keep raw */ }
    }
    return v
  }
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

function normRows(rows, ordered = false) {
  const out = rows.map((row) => {
    const o = {}
    for (const [k, v] of Object.entries(row)) o[k] = normValue(v)
    return o
  })
  if (!ordered) out.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  return out
}

function errInfo(err) {
  return { sqlstate: err.code || null, message: String(err.message || err).split('\n')[0] }
}

async function runSuite({ pgUrl = null, includeLiteral = false, sqliteExt = null } = {}) {
  const sqlite = await makeSqliteAdapter(sqliteExt)
  let pg = null
  let pgError = null
  if (pgUrl) {
    try {
      pg = await makePgAdapter(pgUrl)
    } catch (err) {
      pgError = errInfo(err)
    }
  }

  const results = []
  try {
    await createFixtures(sqlite.exec, 'sqlite')
    if (pg) await createFixtures(pg.exec, 'postgres')

    for (const c of CASES) {
      const item = {
        id: c.id,
        title: c.title,
        category: c.category,
        source: c.source,
        status: 'SKIP',
        note: c.note || null
      }
      if (c.skip) {
        results.push(item)
        continue
      }
      if (c.requiresUnaccent && !sqlite.extLoaded) {
        if (pg && pg.unaccentEnabled) {
          try {
            const pgRows = normRows(await pg.all(c.pg), /ORDER\s+BY/i.test(c.pg))
            item.status = 'PG_ONLY_PASS'
            item.pgRows = pgRows
            item.note = 'SQLite side skipped (libnusqlite3.so unavailable on Windows); PG side verified with CREATE EXTENSION unaccent'
          } catch (err) {
            item.status = 'PG_ONLY_ERROR'
            item.pgError = errInfo(err)
            item.note = 'SQLite side skipped (libnusqlite3.so unavailable on Windows)'
          }
        } else {
          item.status = 'SKIP_NO_EXT'
          item.note = 'Requires libnusqlite3.so (not available on Windows); enable via --sqlite-ext on Linux'
        }
        results.push(item)
        continue
      }
      if (!pg) {
        item.status = 'SQLITE_BASELINE_ONLY'
        try {
          const rows = await sqlite.all(c.sqlite)
          item.sqliteRows = normRows(rows, /ORDER\s+BY/i.test(c.sqlite))
          if (c.expected) {
            const exp = normRows(c.expected, /ORDER\s+BY/i.test(c.sqlite))
            item.expectedMatches = JSON.stringify(item.sqliteRows) === JSON.stringify(exp)
            if (!item.expectedMatches) {
              item.status = 'EXPECTED_MISMATCH'
              item.expected = exp
            }
          }
        } catch (err) {
          item.status = 'SQLITE_ERROR'
          item.error = errInfo(err)
        }
        results.push(item)
        continue
      }

      let sqliteRows, pgRows
      try { sqliteRows = normRows(await sqlite.all(c.sqlite), /ORDER\s+BY/i.test(c.sqlite)) }
      catch (err) { item.status = 'SQLITE_ERROR'; item.sqliteError = errInfo(err) }
      try { pgRows = normRows(await pg.all(c.pg), /ORDER\s+BY/i.test(c.pg)) }
      catch (err) { item.pgError = errInfo(err) }

      if (item.pgError && c.expectPgError) {
        item.status = 'EXPECTED_INCOMPATIBILITY'
        if (sqliteRows) item.sqliteRows = sqliteRows
      } else if (item.sqliteError || item.pgError) {
        item.status = 'ERROR'
      } else if (JSON.stringify(sqliteRows) !== JSON.stringify(pgRows)) {
        item.status = 'DIFF'
        item.sqliteRows = sqliteRows
        item.pgRows = pgRows
      } else if (c.expected) {
        const exp = normRows(c.expected, /ORDER\s+BY/i.test(c.sqlite))
        if (JSON.stringify(sqliteRows) !== JSON.stringify(exp)) {
          item.status = 'EXPECTED_MISMATCH'
          item.sqliteRows = sqliteRows
          item.expected = exp
        } else {
          item.status = 'PASS'
        }
      } else {
        item.status = 'PASS'
      }
      results.push(item)
    }

    if (includeLiteral && pg) {
      // Probe 1: verbatim SQLite SQL against camelCase fixtures (matches Sequelize schema)
      for (const c of CASES) {
        if (c.skip) continue
        const target = results.find((r) => r.id === c.id)
        try {
          await pg.all(c.sqlite)
          target.literalProbe = { failed: false, message: 'SQLite SQL executed on PG (unexpected)' }
        } catch (err) {
          target.literalProbe = { failed: true, ...errInfo(err) }
        }
      }
      // Probe 2: same SQL against lowercased fixtures to isolate non-identifier incompatibilities
      await pg.exec(`SET search_path TO "${pg.lowerSchema}", public`)
      const { SCHEMA, DATA, adaptValue } = require('./fixtures')
      const lowerSchemaDDL = SCHEMA.postgres.map((ddl) =>
        ddl.replace(/"[A-Za-z_][A-Za-z0-9_]*"/g, (m) => m.toLowerCase())
      )
      for (const ddl of lowerSchemaDDL) await pg.exec(ddl)
      for (const [table, rows] of Object.entries(DATA)) {
        const t = table.toLowerCase()
        for (const row of rows) {
          const origCols = Object.keys(row)
          const cols = origCols.map((c) => c.toLowerCase())
          const values = origCols.map((c) => adaptValue('postgres', table, c, row[c]))
          const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ')
          await pg.exec(`INSERT INTO "${t}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${placeholders})`, values)
        }
      }
      for (const c of CASES) {
        if (c.skip) continue
        const target = results.find((r) => r.id === c.id)
        try {
          await pg.all(c.sqlite)
          target.literalProbeLowercased = { failed: false, message: 'SQLite SQL executed on PG (unexpected)' }
        } catch (err) {
          target.literalProbeLowercased = { failed: true, ...errInfo(err) }
        }
      }
      await pg.exec(`SET search_path TO "${pg.schema}", public`)
    }
  } finally {
    await sqlite.close()
    if (pg) await pg.close()
  }

  return {
    results,
    pgError,
    pgConfigured: Boolean(pgUrl),
    pgUnaccentEnabled: pg ? pg.unaccentEnabled : false,
    sqliteExtLoaded: sqlite.extLoaded,
    sqliteExtError: sqlite.extError
  }
}

module.exports = { runSuite }
