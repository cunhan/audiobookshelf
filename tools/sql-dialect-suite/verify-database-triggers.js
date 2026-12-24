#!/usr/bin/env node
// End-to-end verification of server/Database.js triggers & TextSearchQuery on
// SQLite and a real PostgreSQL instance (isolated temporary PG schema).
// Run with NODE_PATH pointing to this suite's node_modules so Database.js can
// load 'sequelize' without installing root dependencies.

const assert = require('assert')
const Module = require('module')
const sqlite3 = require('sqlite3')
const pg = require('pg')
const { getSqlDialect } = require('../../server/utils/queries/sqlDialect')

// Stub heavy server modules that are not needed for trigger DDL generation
const originalLoad = Module._load
const STUBS = new Set(['./libs/fsExtra', './Logger', './utils/migrations/dbMigration', './Auth', './managers/MigrationManager'])
Module._load = function (request, parent, isMain) {
  if (parent && parent.filename && parent.filename.replace(/\\/g, '/').endsWith('/server/Database.js') && STUBS.has(request)) {
    if (request === './Logger') return { info() {}, debug() {}, warn() {}, error() {} }
    return {}
  }
  return originalLoad.apply(this, arguments)
}

const DatabaseClass = require('../../server/Database').constructor

function makeSqliteAdapter() {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(':memory:', (err) => {
      if (err) return reject(err)
      resolve({
        exec: (sql) => new Promise((res, rej) => db.exec(sql, (e) => (e ? rej(e) : res()))),
        all: (sql) => new Promise((res, rej) => db.all(sql, [], (e, rows) => (e ? rej(e) : res(rows)))),
        run: (sql) => new Promise((res, rej) => db.run(sql, (e) => (e ? rej(e) : res()))),
        close: () => new Promise((res) => db.close(() => res()))
      })
    })
  })
}

async function makePgAdapter(pgUrl) {
  const schema = `abs_trg_verify_${process.pid}_${Date.now().toString(36)}`
  const client = new pg.Client({ connectionString: pgUrl })
  await client.connect()
  await client.query(`CREATE SCHEMA "${schema}"`)
  await client.query(`SET search_path TO "${schema}", public`)
  try {
    await client.query('CREATE EXTENSION IF NOT EXISTS unaccent')
  } catch (_) { /* optional */ }
  return {
    schema,
    exec: (sql) => client.query(sql).then(() => {}),
    all: (sql) => client.query(sql).then((r) => r.rows),
    close: async () => {
      try {
        await client.query('SET search_path TO public')
        await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
      } catch (_) { /* best effort */ }
      await client.end()
    }
  }
}

const SQLITE_SCHEMA = `
CREATE TABLE "authors" ("id" TEXT PRIMARY KEY, "name" TEXT, "lastFirst" TEXT);
CREATE TABLE "books" ("id" TEXT PRIMARY KEY, "title" TEXT, "titleIgnorePrefix" TEXT);
CREATE TABLE "podcasts" ("id" TEXT PRIMARY KEY, "title" TEXT, "titleIgnorePrefix" TEXT);
CREATE TABLE "libraryItems" ("id" TEXT PRIMARY KEY, "mediaId" TEXT, "title" TEXT, "titleIgnorePrefix" TEXT, "authorNamesFirstLast" TEXT, "authorNamesLastFirst" TEXT);
CREATE TABLE "bookAuthors" ("id" TEXT PRIMARY KEY, "bookId" TEXT, "authorId" TEXT, "createdAt" TEXT);
`
const PG_SCHEMA = `
CREATE TABLE "authors" ("id" TEXT PRIMARY KEY, "name" TEXT, "lastFirst" TEXT);
CREATE TABLE "books" ("id" TEXT PRIMARY KEY, "title" TEXT, "titleIgnorePrefix" TEXT);
CREATE TABLE "podcasts" ("id" TEXT PRIMARY KEY, "title" TEXT, "titleIgnorePrefix" TEXT);
CREATE TABLE "libraryItems" ("id" TEXT PRIMARY KEY, "mediaId" TEXT, "title" TEXT, "titleIgnorePrefix" TEXT, "authorNamesFirstLast" TEXT, "authorNamesLastFirst" TEXT);
CREATE TABLE "bookAuthors" ("id" TEXT PRIMARY KEY, "bookId" TEXT, "authorId" TEXT, "createdAt" TIMESTAMPTZ);
`

const INITIAL_DML = [
  `INSERT INTO "authors" ("id", "name", "lastFirst") VALUES ('a1','Alice','Alice, A'),('a2','Bob','Bob, B')`,
  `INSERT INTO "books" ("id", "title", "titleIgnorePrefix") VALUES ('b1','Old Title','Old Title'),('b2','Second','Second')`,
  `INSERT INTO "podcasts" ("id", "title", "titleIgnorePrefix") VALUES ('p1','Old Pod','Old Pod')`,
  `INSERT INTO "libraryItems" ("id", "mediaId", "title", "titleIgnorePrefix") VALUES ('li1','b1','Old Title','Old Title'),('li2','p1','Old Pod','Old Pod'),('li3','b2','Second','Second')`,
  `INSERT INTO "bookAuthors" ("id", "bookId", "authorId", "createdAt") VALUES ('ba1','b1','a1','2026-01-01T00:00:00.000Z'),('ba2','b1','a2','2026-01-02T00:00:00.000Z')`
]
const DML_SEQUENCE = [
  `UPDATE "books" SET "title" = 'New Title', "titleIgnorePrefix" = 'New Title' WHERE "id" = 'b1'`,
  `UPDATE "podcasts" SET "title" = 'New Pod', "titleIgnorePrefix" = 'New Pod' WHERE "id" = 'p1'`,
  `UPDATE "authors" SET "name" = 'Alicia', "lastFirst" = 'Alicia, A' WHERE "id" = 'a1'`,
  `DELETE FROM "bookAuthors" WHERE "id" = 'ba2'`
]
const EXPECTED_FINAL = {
  li1: { title: 'New Title', titleIgnorePrefix: 'New Title', authorNamesFirstLast: 'Alicia', authorNamesLastFirst: 'Alicia, A' },
  li2: { title: 'New Pod', titleIgnorePrefix: 'New Pod' },
  li3: { title: 'Second', titleIgnorePrefix: 'Second', authorNamesFirstLast: null, authorNamesLastFirst: null }
}
const TRIGGER_NAMES = [
  'update_library_items_title',
  'update_library_items_title_ignore_prefix',
  'update_library_items_title_from_podcasts_title',
  'update_library_items_title_ignore_prefix_from_podcasts_title_ignore_prefix',
  'update_library_items_author_names_on_book_authors_insert',
  'update_library_items_author_names_on_book_authors_delete',
  'update_library_items_author_names_on_authors_update'
]

function makeDbFacade(adapter, dialect) {
  const db = Object.create(DatabaseClass.prototype)
  db.getDialect = () => dialect
  db.sequelize = {
    getDialect: () => dialect,
    escape: (v) => (dialect === 'postgres' ? `'${String(v).replace(/'/g, "''")}'` : `'${String(v).replace(/'/g, "''")}'`),
    query: async (sql) => [await adapter.all(sql)]
  }
  db.supportsUnaccent = true
  return db
}

async function main() {
  const pgUrl = process.argv[2] || process.env.PG_URL
  if (!pgUrl) {
    console.error('Usage: NODE_PATH=<suite>/node_modules node verify-database-triggers.js postgres://user:pass@host:5432/db')
    process.exit(1)
  }

  const sqlite = await makeSqliteAdapter()
  const pgc = await makePgAdapter(pgUrl)
  try {
    await sqlite.exec(SQLITE_SCHEMA)
    await pgc.exec(PG_SCHEMA)

    const sqliteDb = makeDbFacade(sqlite, 'sqlite')
    const pgDb = makeDbFacade(pgc, 'postgres')

    console.log('=== addTriggers() ===')
    await sqliteDb.addTriggers()
    await pgDb.addTriggers()

    // Idempotency check
    await sqliteDb.addTriggers()
    await pgDb.addTriggers()

    for (const name of TRIGGER_NAMES) {
      const s = await sqliteDb.triggerExists(name)
      const p = await pgDb.triggerExists(name)
      assert.strictEqual(s, true, `SQLite trigger missing: ${name}`)
      assert.strictEqual(p, true, `PG trigger missing: ${name}`)
      console.log(`  ${name}: OK`)
    }

    for (const sql of INITIAL_DML) {
      await sqlite.run(sql)
      await pgc.exec(sql)
    }
    const selectSql = 'SELECT "id", "title", "titleIgnorePrefix", "authorNamesFirstLast", "authorNamesLastFirst" FROM "libraryItems" ORDER BY "id"'
    const afterInitS = (await sqlite.all(selectSql)).map((r) => ({ ...r }))
    const afterInitP = (await pgc.all(selectSql)).map((r) => ({ ...r }))
    assert.deepStrictEqual(afterInitP, afterInitS, 'Initial trigger results differ')
    console.log('  after bookAuthors INSERT: RESULT_EQUAL', JSON.stringify(afterInitS.find((r) => r.id === 'li1')))

    for (const sql of DML_SEQUENCE) {
      await sqlite.run(sql)
      await pgc.exec(sql)
    }
    const finalS = (await sqlite.all(selectSql)).map((r) => ({ ...r }))
    const finalP = (await pgc.all(selectSql)).map((r) => ({ ...r }))
    assert.deepStrictEqual(finalP, finalS, 'Final trigger results differ')
    for (const [id, exp] of Object.entries(EXPECTED_FINAL)) {
      const row = finalP.find((r) => r.id === id)
      for (const [k, v] of Object.entries(exp)) assert.strictEqual(row[k], v, `${id}.${k} mismatch: ${row[k]} != ${v}`)
    }
    console.log('  after UPDATE/DELETE sequence: RESULT_EQUAL', JSON.stringify(finalP))

    // TextSearchQuery dialect expressions
    const TextSearchQuery = new DatabaseClass().TextSearchQuery
    const sq = new TextSearchQuery(sqliteDb.sequelize, true, 'cafe', false)
    const pq = new TextSearchQuery(pgDb.sequelize, true, 'cafe', true)
    assert.strictEqual(sq.matchExpression('book.title'), "unaccent(book.title) LIKE '%cafe%'")
    assert.strictEqual(pq.matchExpression('\"book\".\"title\"'), "unaccent(\"book\".\"title\") ILIKE '%cafe%'")
    const unaccentCheck = await pgc.all("SELECT unaccent('Café') AS v")
    assert.strictEqual(unaccentCheck[0].v, 'Cafe')
    console.log('=== TextSearchQuery: SQLITE/PG expressions OK, PG unaccent OK ===')

    // connect() branches: SQLite default + PG DATABASE_URL
    const savedUrl = process.env.DATABASE_URL
    const savedDialect = process.env.DB_DIALECT
    try {
      delete process.env.DATABASE_URL
      delete process.env.DB_DIALECT
      const sqliteConn = Object.create(DatabaseClass.prototype)
      sqliteConn.dbPath = ':memory:'
      assert.strictEqual(await sqliteConn.connect(), true, 'SQLite connect failed')
      assert.strictEqual(sqliteConn.sequelize.getDialect(), 'sqlite')
      assert.strictEqual(sqliteConn.sequelize.options.transactionType, 'IMMEDIATE')
      await sqliteConn.disconnect()

      process.env.DATABASE_URL = pgUrl
      const pgConn = Object.create(DatabaseClass.prototype)
      assert.strictEqual(await pgConn.connect(), true, 'PG connect failed')
      assert.strictEqual(pgConn.sequelize.getDialect(), 'postgres')
      assert.strictEqual(pgConn.supportsUnaccent, true)
      await pgConn.disconnect()
      console.log('=== connect(): SQLite default + PG DATABASE_URL + unaccent OK ===')
    } finally {
      if (savedUrl === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = savedUrl
      if (savedDialect === undefined) delete process.env.DB_DIALECT
      else process.env.DB_DIALECT = savedDialect
    }

    console.log('ALL DATABASE TRIGGER CHECKS PASSED')
  } finally {
    await sqlite.close()
    await pgc.close()
  }
}

main().catch((err) => {
  console.error('[verify-database-triggers] FAILED:', err)
  process.exitCode = 1
})
