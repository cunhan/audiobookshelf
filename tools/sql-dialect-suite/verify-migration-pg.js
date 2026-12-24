/**
 * Verify MigrationManager PostgreSQL guard (plan A) and v2.17.5 feed URL migration.
 *
 * Covers:
 *  1. PG upgrade path runs migrations without touching absdatabase.sqlite (success: backup removed, version updated)
 *  2. PG failure path throws (no process.exit), keeps backup, keeps version, leaves no .failed.sqlite
 *  3. Missing pg_dump is non-fatal (warning + migration still applied)
 *  4. SQLite path behavior unchanged (file backup copied then removed, version updated)
 *  5. v2.17.5 up/down SQL equivalence SQLite vs PostgreSQL
 *
 * Usage:
 *   NODE_PATH=tools/sql-dialect-suite/node_modules node tools/sql-dialect-suite/verify-migration-pg.js [pg-admin-url]
 */
const assert = require('assert')
const path = require('path')
const fs = require('fs')
const os = require('os')
const { Client } = require('pg')
const { Sequelize } = require('sequelize')

const MigrationManager = require('../../server/managers/MigrationManager')
const feedMigration = require('../../server/migrations/v2.17.5-remove-host-from-feed-urls')

const ADMIN_URL = process.argv[2] || 'postgresql://postgres:postgres@192.168.2.139:5432/'
const SERVER_VERSION = '2.29.0'
const OLD_VERSION = '2.17.3'
const TS = Date.now()
const DB_NAME = `abs_mig_guard_${TS}`
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-mig-guard-'))
const logger = { info() {}, warn() {}, error() {}, debug() {} }

const OK_MIGRATION = `
module.exports = {
  up: async ({ context: { queryInterface } }) => {
    await queryInterface.sequelize.query('CREATE TABLE "pg_guard_probe" ("id" TEXT PRIMARY KEY, "note" TEXT)')
  },
  down: async ({ context: { queryInterface } }) => {
    await queryInterface.sequelize.query('DROP TABLE IF EXISTS "pg_guard_probe"')
  }
}
`
const FAILING_MIGRATION = `
module.exports = {
  up: async ({ context: { queryInterface } }) => {
    await queryInterface.sequelize.query('CREATE TABLE "pg_guard_probe" ("id" TEXT PRIMARY KEY)')
    await queryInterface.sequelize.query('SELECT * FROM "table_that_does_not_exist"')
  },
  down: async () => {}
}
`

function mkConfig(name) {
  const dir = path.join(TMP_ROOT, name)
  fs.mkdirSync(path.join(dir, 'migrations'), { recursive: true })
  return dir
}
function writeMigration(configDir, version, content) {
  const file = path.join(configDir, 'migrations', `v${version}-test-pg-guard.js`)
  fs.writeFileSync(file, content)
  return file
}

function parseAdmin(url) {
  const u = new URL(url)
  return {
    host: u.hostname,
    port: Number(u.port || 5432),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.replace(/^\//, '') || 'postgres')
  }
}

async function createMetaTable(seq) {
  const qi = seq.getQueryInterface()
  await qi.createTable('migrationsMeta', {
    key: { type: Sequelize.STRING, allowNull: false },
    value: { type: Sequelize.STRING, allowNull: false }
  })
  await seq.query(`INSERT INTO "migrationsMeta" ("key", "value") VALUES ('version', '${OLD_VERSION}'), ('maxVersion', '${SERVER_VERSION}')`)
}

async function getMeta(seq) {
  const rows = await seq.query('SELECT "key", "value" FROM "migrationsMeta" ORDER BY "key"', { type: Sequelize.QueryTypes.SELECT })
  const out = {}
  for (const r of rows) out[r.key] = r.value
  return out
}

async function tableExists(seq, name) {
  if (seq.getDialect() === 'postgres') {
    const rows = await seq.query(`SELECT to_regclass('public.${name}') IS NOT NULL AS ok`, { type: Sequelize.QueryTypes.SELECT })
    return Boolean(rows[0].ok)
  }
  const rows = await seq.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${name}'`, { type: Sequelize.QueryTypes.SELECT })
  return rows.length > 0
}

async function resetProbe(seq) {
  await seq.query('DROP TABLE IF EXISTS "pg_guard_probe"')
  await seq.query('DROP TABLE IF EXISTS "SequelizeMeta"')
}

async function testPostgresGuard(admin) {
  const adminClient = new Client({ connectionString: ADMIN_URL })
  await adminClient.connect()
  await adminClient.query(`CREATE DATABASE "${DB_NAME}"`)
  await adminClient.end()

  const seq = new Sequelize({
    dialect: 'postgres',
    host: admin.host,
    port: admin.port,
    database: DB_NAME,
    username: admin.user,
    password: admin.password,
    logging: false
  })
  const configDir = mkConfig('pg')
  const backupPath = path.join(configDir, 'absdatabase.pgbackup.sql')
  const prevDumpPath = process.env.PG_DUMP_PATH

  try {
    // ---------- 1. success path ----------
    await createMetaTable(seq)
    writeMigration(configDir, SERVER_VERSION, OK_MIGRATION)
    let manager = new MigrationManager(seq, false, configDir)
    await manager.init(SERVER_VERSION)
    let backupCalls = 0
    const realCreateBackup = manager.createPostgresBackup.bind(manager)
    manager.createPostgresBackup = async () => {
      backupCalls++
      fs.writeFileSync(backupPath, '-- fake pg_dump output')
      return backupPath
    }
    await manager.runMigrations()
    assert.strictEqual(backupCalls, 1, 'PG path should attempt backup once')
    assert.ok(await tableExists(seq, 'pg_guard_probe'), 'migration DDL should run on PG')
    let meta = await getMeta(seq)
    assert.strictEqual(meta.version, SERVER_VERSION, 'database version should be updated')
    assert.ok(!fs.existsSync(backupPath), 'backup file should be removed after success')
    assert.ok(!fs.existsSync(path.join(configDir, 'absdatabase.sqlite')), 'PG path must not create sqlite file')
    assert.ok(!fs.existsSync(path.join(configDir, 'absdatabase.failed.sqlite')), 'PG path must not create failed sqlite file')
    console.log('PG guard success path: OK (backup removed, version updated)')

    // ---------- 2. failure path ----------
    await resetProbe(seq)
    await seq.query(`UPDATE "migrationsMeta" SET "value" = '${OLD_VERSION}' WHERE "key" = 'version'`)
    writeMigration(configDir, SERVER_VERSION, FAILING_MIGRATION)
    manager = new MigrationManager(seq, false, configDir)
    await manager.init(SERVER_VERSION)
    manager.createPostgresBackup = async () => {
      fs.writeFileSync(backupPath, '-- fake pg_dump output for failure')
      return backupPath
    }
    let failed = false
    try {
      await manager.runMigrations()
    } catch (e) {
      failed = true
      assert.match(e.message, /PostgreSQL migration failed/i)
    }
    assert.ok(failed, 'PG migration failure should reject, not process.exit')
    meta = await getMeta(seq)
    assert.strictEqual(meta.version, OLD_VERSION, 'version must stay unchanged on failure')
    assert.ok(fs.existsSync(backupPath), 'backup file should be kept on failure')
    assert.ok(!fs.existsSync(path.join(configDir, 'absdatabase.failed.sqlite')), 'PG failure must not create failed sqlite file')
    console.log('PG guard failure path: OK (rejects, backup kept, version unchanged)')

    // ---------- 3. missing pg_dump is non-fatal ----------
    await resetProbe(seq)
    await seq.query(`UPDATE "migrationsMeta" SET "value" = '${OLD_VERSION}' WHERE "key" = 'version'`)
    fs.rmSync(backupPath, { force: true })
    writeMigration(configDir, SERVER_VERSION, OK_MIGRATION)
    process.env.PG_DUMP_PATH = path.join(TMP_ROOT, 'no-such-pg_dump_binary')
    manager = new MigrationManager(seq, false, configDir)
    await manager.init(SERVER_VERSION)
    await assert.rejects(() => manager.createPostgresBackup(), /ENOENT|no-such-pg_dump_binary|spawn/i)
    // createPostgresBackup rejects; runMigrations should warn and continue
    manager = new MigrationManager(seq, false, configDir)
    await manager.init(SERVER_VERSION)
    await manager.runMigrations()
    assert.ok(await tableExists(seq, 'pg_guard_probe'), 'migration should still run without pg_dump')
    meta = await getMeta(seq)
    assert.strictEqual(meta.version, SERVER_VERSION)
    assert.ok(!fs.existsSync(path.join(configDir, 'absdatabase.sqlite')))
    console.log('PG guard missing pg_dump: OK (non-fatal, migration applied)')
  } finally {
    if (prevDumpPath === undefined) delete process.env.PG_DUMP_PATH
    else process.env.PG_DUMP_PATH = prevDumpPath
    await seq.close().catch(() => {})
    const c = new Client({ connectionString: ADMIN_URL })
    await c.connect()
    await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB_NAME}' AND pid <> pg_backend_pid()`)
    await c.query(`DROP DATABASE IF EXISTS "${DB_NAME}"`)
    await c.end()
  }
}

async function testSqlitePath() {
  const configDir = mkConfig('sqlite')
  const originalDb = path.join(configDir, 'absdatabase.sqlite')
  fs.writeFileSync(originalDb, 'dummy sqlite placeholder')
  writeMigration(configDir, SERVER_VERSION, OK_MIGRATION)

  const seq = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
  try {
    await createMetaTable(seq)
    const manager = new MigrationManager(seq, false, configDir)
    await manager.init(SERVER_VERSION)
    await manager.runMigrations()
    assert.ok(await tableExists(seq, 'pg_guard_probe'), 'sqlite migration should run')
    const meta = await getMeta(seq)
    assert.strictEqual(meta.version, SERVER_VERSION)
    assert.ok(fs.existsSync(originalDb), 'sqlite original file should remain')
    assert.ok(!fs.existsSync(path.join(configDir, 'absdatabase.backup.sqlite')), 'backup file should be cleaned after success')
    assert.ok(!fs.existsSync(path.join(configDir, 'absdatabase.failed.sqlite')), 'no failed file on success')
    console.log('SQLite path regression: OK (backup copied & cleaned, version updated)')
  } finally {
    await seq.close()
  }
}

async function testFeedUrlMigration() {
  // ---- SQLite baseline ----
  const sqliteSeq = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
  const qiSqlite = sqliteSeq.getQueryInterface()
  await sqliteSeq.query('CREATE TABLE feeds (id TEXT PRIMARY KEY, serverAddress TEXT, feedUrl TEXT, imageUrl TEXT, siteUrl TEXT)')
  await sqliteSeq.query('CREATE TABLE feedEpisodes (id TEXT PRIMARY KEY, feedId TEXT, siteUrl TEXT, enclosureUrl TEXT)')
  await sqliteSeq.query(`INSERT INTO feeds VALUES ('f1','https://host.example','https://host.example/feed.xml','https://host.example/img.png','https://host.example/site')`)
  await sqliteSeq.query(`INSERT INTO feeds VALUES ('f2',NULL,'http://other/feed.xml','http://other/img.png','http://other/site')`)
  await sqliteSeq.query(`INSERT INTO feedEpisodes VALUES ('e1','f1','https://host.example/ep1','https://host.example/ep1.mp3')`)
  await sqliteSeq.query(`INSERT INTO feedEpisodes VALUES ('e2','f2','http://other/ep2','http://other/ep2.mp3')`)

  await feedMigration.up({ context: { queryInterface: qiSqlite, logger } })
  const sqliteUp = {
    feeds: await sqliteSeq.query('SELECT id, serverAddress, feedUrl, imageUrl, siteUrl FROM feeds ORDER BY id', { type: Sequelize.QueryTypes.SELECT }),
    episodes: await sqliteSeq.query('SELECT id, feedId, siteUrl, enclosureUrl FROM feedEpisodes ORDER BY id', { type: Sequelize.QueryTypes.SELECT })
  }
  await feedMigration.down({ context: { queryInterface: qiSqlite, logger } })
  const sqliteDown = {
    feeds: await sqliteSeq.query('SELECT id, serverAddress, feedUrl, imageUrl, siteUrl FROM feeds ORDER BY id', { type: Sequelize.QueryTypes.SELECT }),
    episodes: await sqliteSeq.query('SELECT id, feedId, siteUrl, enclosureUrl FROM feedEpisodes ORDER BY id', { type: Sequelize.QueryTypes.SELECT })
  }
  await sqliteSeq.close()

  // ---- PostgreSQL ----
  const admin = parseAdmin(ADMIN_URL)
  const schema = `v2175_${TS}`
  const adminClient = new Client({ connectionString: ADMIN_URL })
  await adminClient.connect()
  await adminClient.query(`CREATE SCHEMA "${schema}"`)
  try {
    const pgSeq = new Sequelize({
      dialect: 'postgres',
      host: admin.host,
      port: admin.port,
      database: admin.database,
      username: admin.user,
      password: admin.password,
      logging: false,
      dialectOptions: { options: `-c search_path=${schema},public` }
    })
    await pgSeq.query(`CREATE TABLE "${schema}"."feeds" ("id" TEXT PRIMARY KEY, "serverAddress" TEXT, "feedUrl" TEXT, "imageUrl" TEXT, "siteUrl" TEXT)`)
    await pgSeq.query(`CREATE TABLE "${schema}"."feedEpisodes" ("id" TEXT PRIMARY KEY, "feedId" TEXT, "siteUrl" TEXT, "enclosureUrl" TEXT)`)
    await pgSeq.query(`INSERT INTO "${schema}"."feeds" VALUES ('f1','https://host.example','https://host.example/feed.xml','https://host.example/img.png','https://host.example/site')`)
    await pgSeq.query(`INSERT INTO "${schema}"."feeds" VALUES ('f2',NULL,'http://other/feed.xml','http://other/img.png','http://other/site')`)
    await pgSeq.query(`INSERT INTO "${schema}"."feedEpisodes" VALUES ('e1','f1','https://host.example/ep1','https://host.example/ep1.mp3')`)
    await pgSeq.query(`INSERT INTO "${schema}"."feedEpisodes" VALUES ('e2','f2','http://other/ep2','http://other/ep2.mp3')`)

    process.env.DB_DIALECT = 'postgres'
    try {
      await feedMigration.up({ context: { queryInterface: pgSeq.getQueryInterface(), logger } })
    } finally {
      delete process.env.DB_DIALECT
    }
    const pgUp = {
      feeds: await pgSeq.query(`SELECT "id", "serverAddress", "feedUrl", "imageUrl", "siteUrl" FROM "${schema}"."feeds" ORDER BY "id"`, { type: Sequelize.QueryTypes.SELECT }),
      episodes: await pgSeq.query(`SELECT "id", "feedId", "siteUrl", "enclosureUrl" FROM "${schema}"."feedEpisodes" ORDER BY "id"`, { type: Sequelize.QueryTypes.SELECT })
    }
    process.env.DB_DIALECT = 'postgres'
    try {
      await feedMigration.down({ context: { queryInterface: pgSeq.getQueryInterface(), logger } })
    } finally {
      delete process.env.DB_DIALECT
    }
    const pgDown = {
      feeds: await pgSeq.query(`SELECT "id", "serverAddress", "feedUrl", "imageUrl", "siteUrl" FROM "${schema}"."feeds" ORDER BY "id"`, { type: Sequelize.QueryTypes.SELECT }),
      episodes: await pgSeq.query(`SELECT "id", "feedId", "siteUrl", "enclosureUrl" FROM "${schema}"."feedEpisodes" ORDER BY "id"`, { type: Sequelize.QueryTypes.SELECT })
    }
    await pgSeq.close()

    assert.deepStrictEqual(sqliteUp, pgUp, 'v2.17.5 up() SQLite/PG result mismatch')
    assert.deepStrictEqual(sqliteDown, pgDown, 'v2.17.5 down() SQLite/PG result mismatch')
    assert.strictEqual(pgUp.feeds[0].feedUrl, '/feed.xml')
    assert.strictEqual(pgUp.episodes[0].siteUrl, '/ep1')
    assert.strictEqual(pgDown.feeds[0].feedUrl, 'https://host.example/feed.xml')
    console.log('v2.17.5 feed URL migration: OK (SQLite/PG up+down results equal)')
  } finally {
    await adminClient.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await adminClient.end()
  }
}

;(async () => {
  const admin = parseAdmin(ADMIN_URL)
  try {
    await testPostgresGuard(admin)
    await testSqlitePath()
    await testFeedUrlMigration()
    console.log('ALL MIGRATION GUARD CHECKS PASSED')
  } finally {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true })
  }
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
