#!/usr/bin/env node
const fs = require('fs')
const path = require('path')
const { scanServer } = require('./src/scan')
const { runSuite } = require('./src/runner')

const DEFAULT_SERVER = path.resolve(__dirname, '../../server')

function parseArgs(argv) {
  const opts = {
    pgUrl: process.env.PG_URL || null,
    mode: 'all',
    literal: false,
    json: null,
    serverDir: DEFAULT_SERVER,
    sqliteExt: null,
    help: false
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') opts.help = true
    else if (a === '--pg-url') opts.pgUrl = argv[++i]
    else if (a === '--mode') opts.mode = argv[++i] || 'all'
    else if (a === '--literal') opts.literal = true
    else if (a === '--json') opts.json = argv[++i]
    else if (a === '--server-dir') opts.serverDir = argv[++i]
    else if (a === '--sqlite-ext') opts.sqliteExt = argv[++i]
  }
  const defaultExt = path.resolve(opts.serverDir, '../libnusqlite3.so')
  if (opts.sqliteExt === null && process.platform !== 'win32' && fs.existsSync(defaultExt)) opts.sqliteExt = defaultExt
  return opts
}

function printHelp() {
  console.log(`SQL dialect consistency suite (read-only; never touches production DB)

Usage:
  node run.js [--mode all|static|compat] [--pg-url postgres://...] [--literal] [--json report.json]

Options:
  --mode static   Only scan server/ for SQLite-specific SQL and model definitions
  --mode compat   Only run fixture-based SQLite vs PostgreSQL comparison
  --mode all      Both (default)
  --pg-url        PostgreSQL connection string (or set PG_URL env var)
  --literal       Also send original SQLite SQL verbatim to PG and record SQLSTATE errors
  --json <path>   Write full JSON report
  --server-dir    Path to server/ (default: ${DEFAULT_SERVER})
  --sqlite-ext    Path to libnusqlite3.so (auto-detected next to server/ if present)

Safety:
  - Never opens absdatabase.sqlite or any configured production database
  - Fixtures are created in an in-memory SQLite DB and a dedicated PG schema
  - No project source files or dependencies are modified
`)
}

function pad(s, n) {
  const str = String(s)
  return str.length >= n ? str : str + ' '.repeat(n - str.length)
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) return printHelp()

  const report = { generatedAt: new Date().toISOString(), serverDir: opts.serverDir, static: null, suite: null }

  if (opts.mode === 'all' || opts.mode === 'static') {
    report.static = scanServer(opts.serverDir)
    const s = report.static
    console.log('=== Static scan ===')
    console.log(`Scanned ${s.filesScanned} JS files, ${s.carrierCount} raw-SQL carrier lines, ${s.hits.length} dialect hits`)
    console.log('')
    console.log(pad('RULE', 24) + pad('HITS', 6) + pad('FILES', 7) + pad('SEVERITY', 11) + 'PG EQUIVALENT')
    for (const r of s.summary) {
      console.log(pad(r.rule, 24) + pad(r.count, 6) + pad(r.fileCount, 7) + pad(r.severity, 11) + r.pg)
    }
    console.log('')
    console.log('Model definitions:', JSON.stringify(s.modelStats))
    console.log('')
    console.log('Top files by blocking hits:')
    for (const f of s.topFiles) {
      console.log(`  ${pad(f.blockingHits, 4)} ${f.file}  [${f.rules.join(', ')}]`)
    }
    console.log('')
  }

  if (opts.mode === 'all' || opts.mode === 'compat') {
    runSuite({ pgUrl: opts.pgUrl, includeLiteral: opts.literal, sqliteExt: opts.sqliteExt }).then((suite) => {
      report.suite = suite
      printSuite(suite, opts)
      if (opts.json) fs.writeFileSync(opts.json, JSON.stringify(report, null, 2), 'utf8')
      const failed = suite.results.filter((r) => ['DIFF', 'ERROR', 'EXPECTED_MISMATCH', 'SQLITE_ERROR'].includes(r.status)).length
      if (failed > 0) process.exitCode = 1
    }).catch((err) => {
      console.error('[suite] Fatal error:', err)
      process.exitCode = 1
    })
  } else {
    if (opts.json) fs.writeFileSync(opts.json, JSON.stringify(report, null, 2), 'utf8')
  }
}

function printSuite(suite, opts) {
  console.log('=== Fixture-based consistency ===')
  if (suite.pgError) {
    console.log(`PG connection failed: ${suite.pgError.sqlstate || ''} ${suite.pgError.message}`)
  }
  if (!suite.pgConfigured || suite.pgError) {
    console.log('PostgreSQL not connected: SQLite baseline captured only.')
    console.log('To enable comparison: node run.js --pg-url postgres://user:pass@host:5432/db [--literal]')
  }
  const counts = {}
  for (const r of suite.results) counts[r.status] = (counts[r.status] || 0) + 1
  console.log('Status counts:', JSON.stringify(counts))
  console.log('')
  console.log(pad('STATUS', 26) + pad('CASE', 30) + 'SOURCE')
  for (const r of suite.results) {
    console.log(pad(r.status, 26) + pad(r.id, 30) + r.source)
    if (r.status === 'DIFF' || r.status === 'ERROR' || r.status === 'EXPECTED_MISMATCH' || r.status === 'SQLITE_ERROR') {
      if (r.sqliteError) console.log('  sqlite error:', r.sqliteError.message)
      if (r.pgError) console.log('  pg error:    ', `${r.pgError.sqlstate || ''} ${r.pgError.message}`)
      if (r.sqliteRows) console.log('  sqlite rows: ', JSON.stringify(r.sqliteRows))
      if (r.pgRows) console.log('  pg rows:     ', JSON.stringify(r.pgRows))
      if (r.expected) console.log('  expected:    ', JSON.stringify(r.expected))
    }
    if (r.status === 'EXPECTED_INCOMPATIBILITY') {
      console.log('  pg error (expected):', `${r.pgError.sqlstate || ''} ${r.pgError.message}`)
    }
  }
  const literalProbes = suite.results.filter((r) => r.literalProbe)
  if (literalProbes.length) {
    console.log('')
    console.log('=== Verbatim SQLite SQL sent to PG (camelCase fixtures, --literal) ===')
    for (const r of literalProbes) {
      const p = r.literalProbe
      console.log(pad(r.id, 30) + (p.failed ? `FAIL ${p.sqlstate || ''} ${p.message}` : 'OK'))
    }
  }
  const lowerProbes = suite.results.filter((r) => r.literalProbeLowercased)
  if (lowerProbes.length) {
    console.log('')
    console.log('=== Verbatim SQLite SQL sent to PG (lowercase fixtures: isolates non-identifier issues) ===')
    for (const r of lowerProbes) {
      const p = r.literalProbeLowercased
      console.log(pad(r.id, 30) + (p.failed ? `FAIL ${p.sqlstate || ''} ${p.message}` : 'OK'))
    }
  }
  console.log('')
  console.log('Report mode:', opts.mode, '| literal:', opts.literal, '| pg:', suite.pgConfigured ? 'configured' : 'not configured',
    '| pg unaccent:', suite.pgUnaccentEnabled ? 'enabled' : 'unavailable',
    '| nusqlite3:', suite.sqliteExtLoaded ? 'loaded' : (suite.sqliteExtError ? `failed (${suite.sqliteExtError})` : 'not loaded'))
}

main()
