const fs = require('fs')
const path = require('path')

// Rules derived from the actual SQLite-specific syntax found in this fork
const RULES = [
  { id: 'JSON_EACH', severity: 'blocking', re: /\bjson_each\s*\(/i, pg: 'jsonb_array_elements_text(col::jsonb) / jsonb_array_elements' },
  { id: 'JSON_VALID', severity: 'blocking', re: /\bjson_valid\s*\(/i, pg: 'remove (PG validates JSON on write)' },
  { id: 'JSON_EXTRACT', severity: 'blocking', re: /\bjson_extract\s*\(/i, pg: 'col::jsonb #>> \'{path}\'' },
  { id: 'JSON_ARRAY_LENGTH', severity: 'blocking', re: /\bjson_array_length\s*\(|['"]json_array_length['"]/i, pg: 'jsonb_array_length(col::jsonb)' },
  { id: 'JSON_GROUP_ARRAY', severity: 'blocking', re: /\bjson_group_array\s*\(/i, pg: 'jsonb_agg(value)::text / json_agg' },
  { id: 'JSON_ARROW_PATH', severity: 'blocking', re: /->>\s*["'](?:\$\.)?[A-Za-z_]/, pg: 'value::jsonb ->> \'key\'' },
  { id: 'COLLATE_NOCASE', severity: 'blocking', re: /\bCOLLATE\s+NOCASE\b/i, pg: 'custom ICU collation or LOWER() expression index' },
  { id: 'GROUP_CONCAT', severity: 'blocking', re: /\bGROUP_CONCAT\s*\(/i, pg: 'STRING_AGG(expr, \', \' ORDER BY ...)' },
  { id: 'IFNULL', severity: 'medium', re: /(?<![\w.])IFNULL\s*\(/i, pg: 'COALESCE()' },
  { id: 'PRAGMA', severity: 'blocking', re: /\bPRAGMA\b/i, pg: 'PG server settings / remove' },
  { id: 'SQLITE_MASTER', severity: 'blocking', re: /\bsqlite_master\b/i, pg: 'pg_catalog.pg_trigger / information_schema' },
  { id: 'CREATE_TRIGGER', severity: 'rewrite', re: /\bCREATE\s+TRIGGER\b/i, pg: 'CREATE FUNCTION + CREATE TRIGGER ... EXECUTE FUNCTION' },
  { id: 'REINDEX', severity: 'blocking', re: /\bREINDEX\s+NOCASE\b/i, pg: 'REINDEX INDEX / rebuild collation-aware indexes' },
  { id: 'BACKTICK_IDENT', severity: 'blocking', re: /`[A-Za-z_][A-Za-z0-9_.]*`/, context: /\b(?:SELECT|FROM|WHERE|ORDER BY|CAST|COLLATE|ASC|DESC|literal\s*\()/i, pg: 'double-quoted identifier or unquoted' },
  { id: 'DOUBLE_QUOTED_LITERAL', severity: 'blocking', re: /=\s*"[^"\n]+"|\bIN\s*\("[^"\n]+"\)/, context: /\b(?:SELECT|FROM|WHERE|UPDATE|INSERT|DELETE|SET|VALUES|AND|OR)\b/i, pg: 'single-quoted string literal (PG treats " as identifier)' },
  { id: 'UNQUOTED_CAMEL_TABLE', severity: 'blocking', re: /\b(FROM|JOIN|INTO|UPDATE)\s+(libraryItems|mediaProgresses|bookSeries|bookAuthors|podcastEpisodes|customMetadataProviders|playbackSessions|mediaItemShares|libraryFolders|playlistMediaItems|collectionBooks|feedEpisodes|Feeds|FeedEpisodes)\b/, pg: 'double-quote camelCase/PascalCase table names (PG folds unquoted names to lowercase)' },
  { id: 'IMPLICIT_LATERAL', severity: 'blocking', re: /\bFROM\s+json_each\s*\(/, pg: 'LATERAL jsonb_array_elements_text(...)' },
  { id: 'INT_BOOLEAN', severity: 'medium', re: /\bisFinished\s*=\s*[01]\b/, pg: 'isFinished = TRUE / FALSE (boolean column)' },
  { id: 'ANALYZE', severity: 'notice', re: /\bANALYZE\b/i, pg: 'supported, but cannot run inside a transaction block' }
]

const SQL_CARRIER = /(Sequelize\.literal|sequelize\.literal|sequelize\.query|queryInterface\.sequelize\.query)/

// A line may opt out with a trailing `// dialect-ok: <reason>` comment when the
// construct is intentionally SQLite-only (guarded by a dialect branch), valid on
// both engines, or otherwise verified. Log calls are never SQL carriers.
const LINE_IGNORE = /\/\/\s*dialect-ok\b/i
const LOG_CALL_LINE = /^\s*(?:Logger|logger)\.(?:debug|info|warn|error|verbose)\s*\(/

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'libs' || entry.name === 'node_modules') continue
      walk(full, out)
    } else if (entry.name.endsWith('.js')) {
      // The dialect adapter intentionally contains both SQLite and PG syntax
      if (entry.name === 'sqlDialect.js') continue
      out.push(full)
    }
  }
  return out
}

function scanServer(serverDir) {
  const files = walk(serverDir)
  const hits = []
  const carriers = []

  for (const file of files) {
    const rel = path.relative(path.dirname(serverDir), file).replace(/\\/g, '/')
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const trimmed = line.trim()
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue
      if (LINE_IGNORE.test(line) || LOG_CALL_LINE.test(trimmed)) continue
      if (SQL_CARRIER.test(line)) {
        carriers.push({ file: rel, line: i + 1, snippet: trimmed.slice(0, 160) })
      }
      for (const rule of RULES) {
        if (rule.re.test(line) && (!rule.context || rule.context.test(line))) {
          hits.push({
            rule: rule.id,
            severity: rule.severity,
            pg: rule.pg,
            file: rel,
            line: i + 1,
            snippet: trimmed.slice(0, 160)
          })
        }
      }
    }
  }

  const byRule = {}
  for (const h of hits) {
    if (!byRule[h.rule]) byRule[h.rule] = { count: 0, severity: h.severity, pg: h.pg, files: new Set() }
    byRule[h.rule].count++
    byRule[h.rule].files.add(h.file)
  }
  const summary = Object.entries(byRule)
    .map(([rule, v]) => ({ rule, count: v.count, severity: v.severity, pg: v.pg, fileCount: v.files.size }))
    .sort((a, b) => b.count - a.count)

  const modelsDir = path.join(serverDir, 'models')
  const modelStats = { nocaseIndexes: 0, jsonColumns: 0, uuidColumns: 0, dateColumns: 0, files: 0 }
  if (fs.existsSync(modelsDir)) {
    for (const file of fs.readdirSync(modelsDir).filter((f) => f.endsWith('.js'))) {
      modelStats.files++
      const text = fs.readFileSync(path.join(modelsDir, file), 'utf8')
      modelStats.nocaseIndexes += (text.match(/collate:\s*'NOCASE'/gi) || []).length
      modelStats.jsonColumns += (text.match(/DataTypes\.JSON\b/g) || []).length
      modelStats.uuidColumns += (text.match(/DataTypes\.UUID\b/g) || []).length
      modelStats.dateColumns += (text.match(/DataTypes\.DATE\b/g) || []).length
    }
  }

  const fileCounts = {}
  for (const h of hits) {
    if (h.severity !== 'blocking') continue
    if (!fileCounts[h.file]) fileCounts[h.file] = { file: h.file, blockingHits: 0, rules: new Set() }
    fileCounts[h.file].blockingHits++
    fileCounts[h.file].rules.add(h.rule)
  }
  const topFiles = Object.values(fileCounts)
    .map((f) => ({ file: f.file, blockingHits: f.blockingHits, rules: [...f.rules].sort() }))
    .sort((a, b) => b.blockingHits - a.blockingHits)
    .slice(0, 15)

  return { filesScanned: files.length, carrierCount: carriers.length, summary, hits, modelStats, topFiles }
}

module.exports = { RULES, scanServer }
