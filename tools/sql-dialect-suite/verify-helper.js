#!/usr/bin/env node
// Verifies server/utils/queries/sqlDialect.js:
//  1. SQLite output is byte-identical to the original SQL in libraryItemsBookFilters.js
//  2. PostgreSQL output executes on a real PG instance and returns equivalent rows
// Runs inside an isolated temporary PG schema and cleans up afterwards.

const assert = require('assert')
const path = require('path')
const { createSqlDialect } = require('../../server/utils/queries/sqlDialect')
const { createFixtures } = require('./src/fixtures')

const sqlite3 = require('sqlite3')
const pg = require('pg')
pg.types.setTypeParser(20, (v) => Number(v))
pg.types.setTypeParser(1700, (v) => Number(v))

const S = createSqlDialect('sqlite')
const P = createSqlDialect('postgres')

function normValue(v) {
  if (v === null || v === undefined) return null
  if (v instanceof Date) return v.toISOString()
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'number') return Math.abs(v) < 1e-9 ? 0 : Math.round(v * 1e6) / 1e6
  if (typeof v === 'string') {
    if ((v.startsWith('[') && v.endsWith(']')) || (v.startsWith('{') && v.endsWith('}'))) {
      try { return JSON.stringify(JSON.parse(v)) } catch (_) { /* keep raw */ }
    }
    return v
  }
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}
function normRows(rows, ordered = false) {
  const out = rows.map((r) => {
    const o = {}
    for (const [k, v] of Object.entries(r)) o[k] = normValue(v)
    return o
  })
  if (!ordered) out.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  return out
}

// SQL is parameterized with :libraryId / :limit / :offset / :userId / :filterValue / :userTagsSelected
// Replace with literals for direct driver execution.
function bindParams(sql, params = {}) {
  for (const [key, v] of Object.entries(params)) {
    const replacement = Array.isArray(v)
      ? v.map((x) => `'${String(x).replace(/'/g, "''")}'`).join(', ')
      : typeof v === 'number'
        ? String(v) // embedded inside a quoted date literal, e.g. ":nextYear-01-01"
        : `'${String(v).replace(/'/g, "''")}'`
    sql = sql.replace(new RegExp(`(?<!:):${key}\\b`, 'g'), replacement)
  }
  return sql
}

function makeSqliteAdapter() {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(':memory:', (err) => {
      if (err) return reject(err)
      resolve({
        exec: (sql, params = []) => new Promise((res, rej) => db.run(sql, params, function (e) { e ? rej(e) : res() })),
        all: (sql) => new Promise((res, rej) => db.all(sql, [], (e, rows) => e ? rej(e) : res(rows))),
        close: () => new Promise((res) => db.close(() => res()))
      })
    })
  })
}

async function makePgAdapter(pgUrl) {
  const schema = `abs_helper_verify_${process.pid}_${Date.now().toString(36)}`
  const client = new pg.Client({ connectionString: pgUrl })
  await client.connect()
  await client.query(`CREATE SCHEMA "${schema}"`)
  await client.query(`SET search_path TO "${schema}"`)
  return {
    exec: (sql, params = []) => client.query(sql, params).then(() => {}),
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

// Each case: exact original SQLite SQL (regression baseline) + helper-built SQL for both dialects
const cases = [
  {
    id: 'user-tag-permission',
    original: `(SELECT count(*) FROM json_each(tags) WHERE json_valid(tags) AND json_each.value IN (:userTagsSelected))`,
    build: (d) => d.jsonValueCountSubquery(d.ref('tags'), `${d.jsonEachValue()} IN (:userTagsSelected)`),
    params: { userTagsSelected: ['SF', 'History'] },
    wrap: (d, sql) => `SELECT b.id FROM ${d.table('books')} b WHERE ${sql} >= 1 ORDER BY b.id`
  },
  {
    id: 'group-tag-filter',
    original: `(SELECT count(*) FROM json_each(tags) WHERE json_valid(tags) AND json_each.value = :filterValue)`,
    build: (d) => d.jsonValueCountSubquery(d.ref('tags'), `${d.jsonEachValue()} = :filterValue`),
    params: { filterValue: 'Classic' },
    wrap: (d, sql) => `SELECT id FROM ${d.table('books')} WHERE ${sql} >= 1 ORDER BY id`
  },
  {
    id: 'json-array-length',
    original: 'json_array_length(audioFiles)',
    build: (d) => d.jsonArrayLength(d.ref('audioFiles')),
    wrap: (d, sql) => `SELECT id FROM ${d.table('books')} WHERE ${sql} > 1 ORDER BY id`
  },
  {
    id: 'published-decades-cast',
    original: 'CAST(`book`.`publishedYear` AS INTEGER)',
    build: (d) => d.castInteger(d.ref('book.publishedYear', { quoteSqlite: true })),
    wrap: (d, sql) => `SELECT id FROM ${d.table('books')} book WHERE ${sql} BETWEEN 2020 AND 2029 ORDER BY id`
  },
  {
    id: 'title-nocase-order',
    original: '`libraryItem`.`titleIgnorePrefix` COLLATE NOCASE',
    build: (d) => d.nocase(d.ref('libraryItem.titleIgnorePrefix', { quoteSqlite: true })),
    wrap: (d, sql) => `SELECT ${d.alias('title')} FROM ${d.table('libraryItems')} ${d.tableAlias('libraryItem')} ORDER BY ${sql}`
  },
  {
    id: 'sequence-float-order',
    original: 'CAST(`series.bookSeries.sequence` AS FLOAT) ASC NULLS LAST',
    build: (d) => `${d.castFloat(d.ident('series.bookSeries.sequence'))} ASC NULLS LAST`,
    wrap: (d, sql) => `SELECT * FROM (SELECT sequence AS ${d.ident('series.bookSeries.sequence')} FROM ${d.table('bookSeries')}) t ORDER BY ${sql}`
  },
  {
    id: 'display-title-ifnull',
    original: 'IFNULL((SELECT s.nameIgnorePrefix FROM bookSeries AS bs, series AS s WHERE bs.seriesId = s.id AND bs.bookId = book.id AND bs.id IN ("bs1")), `libraryItem`.`titleIgnorePrefix`)',
    build: (d) => {
      const seriesIds = ['bs1'].map((v) => d.str(v)).join(', ')
      return d.ifnull(
        `(SELECT ${d.ref('s.nameIgnorePrefix')} FROM ${d.table('bookSeries')} AS ${d.tableAlias('bs')}, ${d.table('series')} AS ${d.tableAlias('s')} WHERE ${d.ref('bs.seriesId')} = ${d.ref('s.id')} AND ${d.ref('bs.bookId')} = ${d.ref('book.id')} AND ${d.ref('bs.id')} IN (${seriesIds}))`,
        d.ref('libraryItem.titleIgnorePrefix', { quoteSqlite: true })
      )
    },
    wrap: (d, sql) => `SELECT ${sql} AS ${d.alias('display_title')} FROM ${d.table('books')} book, ${d.table('libraryItems')} ${d.tableAlias('libraryItem')} WHERE ${d.ref('book.id')} = ${d.ref('libraryItem.mediaId')} ORDER BY ${d.alias('display_title')}`
  },
  {
    id: 'search-narrators',
    original: `SELECT value, count(*) AS numBooks FROM books b, libraryItems li, json_each(b.narrators) WHERE json_valid(b.narrators) AND json_each.value LIKE '%ali%' AND b.id = li.mediaId AND li.libraryId = :libraryId GROUP BY value`,
    build: (d) => d.buildJsonValueCountQuery({
      column: d.ref('b.narrators'),
      alias: 'numBooks',
      matchExpression: d.adaptMatchExpression(`${d.jsonEachValue()} LIKE '%ali%'`)
    }),
    params: { libraryId: 'lib1' }
  },
  {
    id: 'genres-with-count',
    original: `SELECT value, count(*) AS numItems FROM books b, libraryItems li, json_each(b.genres) WHERE json_valid(b.genres) AND b.id = li.mediaId AND li.libraryId = :libraryId GROUP BY value ORDER BY numItems DESC`,
    build: (d) => d.buildJsonValueCountQuery({
      column: d.ref('b.genres'),
      alias: 'numItems',
      orderBy: d.orderByAlias('numItems', 'DESC')
    }),
    params: { libraryId: 'lib1' },
    ordered: true
  },
  {
    id: 'book-library-stats',
    original: `SELECT SUM(li.size) AS totalSize, SUM(b.duration) AS totalDuration, SUM(json_array_length(b.audioFiles)) AS numAudioFiles, COUNT(*) AS totalItems FROM libraryItems li, books b WHERE b.id = li.mediaId AND li.libraryId = :libraryId`,
    build: (d) => `SELECT SUM(${d.ref('li.size')}) AS ${d.alias('totalSize')}, SUM(${d.ref('b.duration')}) AS ${d.alias('totalDuration')}, SUM(${d.jsonArrayLength(d.ref('b.audioFiles'))}) AS ${d.alias('numAudioFiles')}, COUNT(*) AS ${d.alias('totalItems')} FROM ${d.table('libraryItems')} li, ${d.table('books')} b WHERE ${d.ref('b.id')} = ${d.ref('li.mediaId')} AND ${d.ref('li.libraryId')} = :libraryId`,
    params: { libraryId: 'lib1' }
  },
  {
    id: 'json-text-like',
    original: `libraryFiles LIKE '%cafe.m4b%'`,
    build: (d) => d.jsonTextLike(d.ref('libraryFiles'), '%cafe.m4b%'),
    wrap: (d, sql) => `SELECT id FROM ${d.table('libraryItems')} WHERE ${sql} ORDER BY id`
  },
  {
    id: 'boolean-literal',
    original: `mp.isFinished = 1`,
    build: (d) => `${d.ref('mp.isFinished')} = ${d.bool(1)}`,
    wrap: (d, sql) => `SELECT count(*) AS ${d.alias('c')} FROM ${d.table('mediaProgresses')} mp WHERE ${sql}`
  },
  {
    id: 'podcast-search-tags',
    original: `SELECT value, count(*) AS numItems FROM podcasts p, libraryItems li, json_each(p.tags) WHERE json_valid(p.tags) AND json_each.value LIKE '%te%' AND p.id = li.mediaId AND li.libraryId = :libraryId GROUP BY value ORDER BY numItems DESC`,
    build: (d) => d.buildJsonValueCountQuery({
      column: d.ref('p.tags'),
      alias: 'numItems',
      matchExpression: d.adaptMatchExpression(`${d.jsonEachValue()} LIKE '%te%'`),
      orderBy: d.orderByAlias('numItems', 'DESC'),
      fromTable: 'podcasts',
      fromAlias: 'p'
    }),
    params: { libraryId: 'lib1' },
    ordered: true
  },
  {
    id: 'podcast-genres-with-count',
    original: `SELECT value, count(*) AS numItems FROM podcasts p, libraryItems li, json_each(p.genres) WHERE json_valid(p.genres) AND p.id = li.mediaId AND li.libraryId = :libraryId GROUP BY value ORDER BY numItems DESC`,
    build: (d) => d.buildJsonValueCountQuery({
      column: d.ref('p.genres'),
      alias: 'numItems',
      orderBy: d.orderByAlias('numItems', 'DESC'),
      fromTable: 'podcasts',
      fromAlias: 'p'
    }),
    params: { libraryId: 'lib1' },
    ordered: true
  },
  {
    id: 'podcast-library-stats',
    original: `SELECT SUM(json_extract(pe.audioFile, '$.duration')) AS totalDuration, COUNT(DISTINCT(li.id)) AS totalItems, COUNT(pe.id) AS numAudioFiles FROM libraryItems li, podcasts p LEFT OUTER JOIN podcastEpisodes pe ON pe.podcastId = p.id WHERE p.id = li.mediaId AND li.libraryId = :libraryId`,
    build: (d) => `SELECT SUM(${d.jsonExtractNumber(d.ref('pe.audioFile'), '$.duration')}) AS ${d.alias('totalDuration')}, COUNT(DISTINCT(${d.ref('li.id')})) AS ${d.alias('totalItems')}, COUNT(${d.ref('pe.id')}) AS ${d.alias('numAudioFiles')} FROM ${d.table('libraryItems')} li, ${d.table('podcasts')} p LEFT OUTER JOIN ${d.table('podcastEpisodes')} pe ON ${d.ref('pe.podcastId')} = ${d.ref('p.id')} WHERE ${d.ref('p.id')} = ${d.ref('li.mediaId')} AND ${d.ref('li.libraryId')} = :libraryId`,
    params: { libraryId: 'lib1' }
  },
  {
    id: 'podcast-library-size',
    original: `SELECT SUM(li.size) AS totalSize FROM libraryItems li WHERE li.mediaType = "podcast" AND li.libraryId = :libraryId`,
    build: (d) => `SELECT SUM(${d.ref('li.size')}) AS ${d.alias('totalSize')} FROM ${d.table('libraryItems')} li WHERE ${d.ref('li.mediaType')} = ${d.str('podcast')} AND ${d.ref('li.libraryId')} = :libraryId`,
    params: { libraryId: 'lib1' }
  },
  {
    id: 'longest-podcasts-subquery',
    original: `(SELECT SUM(json_extract(pe.audioFile, '$.duration')) FROM podcastEpisodes pe WHERE pe.podcastId = podcast.id)`,
    build: (d) => `(SELECT SUM(${d.jsonExtractNumber(d.ref('pe.audioFile'), '$.duration')}) FROM ${d.table('podcastEpisodes')} pe WHERE ${d.ref('pe.podcastId')} = ${d.ref('podcast.id')})`,
    wrap: (d, sql) => `SELECT podcast.title, ${sql} AS ${d.alias('duration')} FROM ${d.table('podcasts')} ${d.tableAlias('podcast')} GROUP BY ${d.ref('podcast.id')}, ${d.ref('podcast.title')} ORDER BY ${d.ref('podcast.title')}`
  },
  {
    id: 'podcast-author-nocase-order',
    original: '`podcast`.`author` COLLATE NOCASE ASC NULLS LAST',
    build: (d) => `${d.nocase(d.ref('podcast.author', { quoteSqlite: true }))} ASC NULLS LAST`,
    wrap: (d, sql) => `SELECT title FROM ${d.table('podcasts')} ${d.tableAlias('podcast')} ORDER BY ${sql}`
  },
  {
    id: 'series-hide-single-book',
    original: `SELECT count(*) FROM books b, bookSeries bs WHERE bs.seriesId = series.id AND bs.bookId = b.id`,
    build: (d) => `SELECT count(*) FROM ${d.table('books')} b, ${d.table('bookSeries')} bs WHERE ${d.ref('bs.seriesId')} = ${d.ref('series.id')} AND ${d.ref('bs.bookId')} = ${d.ref('b.id')}`,
    wrap: (d, sql) => `SELECT name FROM ${d.table('series')} series WHERE (${sql}) > 1 ORDER BY name`
  },
  {
    id: 'series-attr-group-filter',
    original: `SELECT count(*) FROM books b, bookSeries bs WHERE bs.seriesId = series.id AND bs.bookId = b.id AND (SELECT count(*) FROM json_each(b.tags) WHERE json_valid(b.tags) AND json_each.value = :filterValue) > 0`,
    build: (d) => {
      const groupColumn = d.ref('b.tags')
      const groupFilter = d.jsonValueCountSubquery(groupColumn, `${d.jsonEachValue()} = :filterValue`)
      return `SELECT count(*) FROM ${d.table('books')} b, ${d.table('bookSeries')} bs WHERE ${d.ref('bs.seriesId')} = ${d.ref('series.id')} AND ${d.ref('bs.bookId')} = ${d.ref('b.id')} AND ${groupFilter} > 0`
    },
    params: { filterValue: 'SF' },
    wrap: (d, sql) => `SELECT name FROM ${d.table('series')} series WHERE (${sql}) > 0 ORDER BY name`
  },
  {
    id: 'series-progress-not-finished',
    // Original SQLite form used `books b, bookSeries bs LEFT OUTER JOIN ... ON mp.mediaItemId = b.id`;
    // PG rejects that ON reference, so both dialects now use an explicit JOIN chain.
    original: `SELECT count(*) FROM books b JOIN bookSeries bs ON bs.bookId = b.id LEFT OUTER JOIN mediaProgresses mp ON mp.mediaItemId = b.id AND mp.userId = :userId WHERE bs.seriesId = series.id AND (mp.isFinished IS NULL OR mp.isFinished = 0)`,
    build: (d) => `SELECT count(*) FROM ${d.table('books')} b JOIN ${d.table('bookSeries')} bs ON ${d.ref('bs.bookId')} = ${d.ref('b.id')} LEFT OUTER JOIN ${d.table('mediaProgresses')} mp ON ${d.ref('mp.mediaItemId')} = ${d.ref('b.id')} AND ${d.ref('mp.userId')} = :userId WHERE ${d.ref('bs.seriesId')} = ${d.ref('series.id')} AND (${d.ref('mp.isFinished')} IS NULL OR ${d.ref('mp.isFinished')} = ${d.bool(0)})`,
    params: { userId: 'u1' },
    wrap: (d, sql) => `SELECT name FROM ${d.table('series')} series WHERE (${sql}) > 0 ORDER BY name`
  },
  {
    id: 'series-num-books-subquery',
    original: `(SELECT count(*) FROM bookSeries bs WHERE bs.seriesId = series.id)`,
    build: (d) => `(SELECT count(*) FROM ${d.table('bookSeries')} bs WHERE ${d.ref('bs.seriesId')} = ${d.ref('series.id')})`,
    wrap: (d, sql) => `SELECT name, ${sql} AS ${d.alias('numBooks')} FROM ${d.table('series')} series ORDER BY name`
  },
  {
    id: 'series-name-nocase-order',
    original: '`series`.`name` COLLATE NOCASE',
    build: (d) => d.nocase(d.ref('series.name', { quoteSqlite: true })),
    wrap: (d, sql) => `SELECT name FROM ${d.table('series')} ${d.tableAlias('series')} ORDER BY ${sql}`
  },
  {
    id: 'author-nocase-order',
    original: 'name COLLATE NOCASE',
    build: (d) => d.nocase('name'),
    wrap: (d, sql) => `SELECT name FROM ${d.table('authors')} ORDER BY ${sql}`
  },
  {
    id: 'narrators-json-array-length',
    original: 'json_array_length(`narrators`)',
    build: (d) => d.jsonArrayLength(d.ref('narrators', { quoteSqlite: true })),
    wrap: (d, sql) => `SELECT id FROM ${d.table('books')} WHERE ${sql} > 0 ORDER BY id`
  },
  {
    id: 'controller-metadata-filename',
    original: `(SELECT count(*) FROM json_each(libraryFiles) WHERE json_valid(libraryFiles) AND json_extract(json_each.value, "$.metadata.filename") = "cafe.m4b")`,
    build: (d) => d.jsonValueCountSubquery(d.ref('libraryFiles'), `${d.jsonExtractText(d.jsonEachValue(), '$.metadata.filename')} = ${d.str('cafe.m4b')}`),
    wrap: (d, sql) => `SELECT id FROM ${d.table('libraryItems')} WHERE ${sql} >= 1 ORDER BY id`
  },
  {
    id: 'admin-stats-for-year',
    original: `SELECT SUM(li.size) AS totalSize, SUM(b.duration) AS totalDuration, COUNT(*) AS totalItems FROM libraryItems li, books b WHERE b.id = li.mediaId AND li.mediaType = 'book' AND li.createdAt < ":nextYear-01-01";`,
    build: (d) => `SELECT SUM(${d.ref('li.size')}) AS ${d.alias('totalSize')}, SUM(${d.ref('b.duration')}) AS ${d.alias('totalDuration')}, COUNT(*) AS ${d.alias('totalItems')} FROM ${d.table('libraryItems')} li, ${d.table('books')} b WHERE ${d.ref('b.id')} = ${d.ref('li.mediaId')} AND ${d.ref('li.mediaType')} = 'book' AND ${d.ref('li.createdAt')} < ${d.str(':nextYear-01-01')};`,
    params: { nextYear: 2027 }
  },
  {
    id: 'admin-total-size',
    original: `SELECT li.mediaType, SUM(li.size) AS totalSize, COUNT(*) AS numItems FROM libraryItems li group by li.mediaType;`,
    build: (d) => `SELECT ${d.ref('li.mediaType')}, SUM(${d.ref('li.size')}) AS ${d.alias('totalSize')}, COUNT(*) AS ${d.alias('numItems')} FROM ${d.table('libraryItems')} li group by ${d.ref('li.mediaType')};`
  },
  {
    id: 'admin-num-audio-files',
    original: `SELECT SUM(json_array_length(b.audioFiles)) AS numAudioFiles FROM books b;`,
    build: (d) => `SELECT SUM(${d.jsonArrayLength(d.ref('b.audioFiles'))}) AS ${d.alias('numAudioFiles')} FROM ${d.table('books')} b;`
  },
  {
    id: 'library-scanner-inode-match',
    original: `(SELECT count(*) FROM json_each(libraryFiles) WHERE json_valid(json_each.value) AND json_each.value->>"$.ino" = :inode)`,
    build: (d) => `(SELECT count(*) FROM ${d.jsonEachFrom(d.ref('libraryFiles'))} WHERE ${d.jsonEachValueIsObject()} AND ${d.jsonArrowText(d.jsonEachValue(), '$.ino')} = :inode)`,
    params: { inode: '111' },
    wrap: (d, sql) => `SELECT id FROM ${d.table('libraryItems')} WHERE ${sql} > 0 ORDER BY id`
  },
  {
    id: 'book-scanner-join-table-order',
    original: 'bookAuthor.createdAt ASC',
    build: (d) => `${d.ref('bookAuthor.createdAt')} ASC`,
    wrap: (d, sql) => `SELECT ${d.ref('bookAuthor.id')} FROM ${d.table('bookAuthors')} ${d.tableAlias('bookAuthor')} ORDER BY ${sql}`
  },
  {
    id: 'book-scanner-authors-removed',
    original: `(SELECT count(*) FROM bookAuthors ba WHERE ba.authorId = author.id)`,
    build: (d) => `(SELECT count(*) FROM ${d.table('bookAuthors')} ba WHERE ${d.ref('ba.authorId')} = ${d.ref('author.id')})`,
    wrap: (d, sql) => `SELECT name FROM ${d.table('authors')} author WHERE ${sql} = 0 ORDER BY name`
  },
  {
    id: 'misc-controller-json-array-length',
    original: 'json_array_length(`tags`)',
    build: (d) => d.jsonArrayLength(d.ref('tags', { quoteSqlite: true })),
    wrap: (d, sql) => `SELECT id FROM ${d.table('books')} WHERE ${sql} > 0 ORDER BY id`
  },
  {
    id: 'user-openid-sub-arrow',
    original: `extraData->>"authOpenIDSub"`,
    build: (d) => d.jsonArrowText(d.ref('extraData'), 'authOpenIDSub'),
    wrap: (d, sql) => `SELECT username FROM ${d.table('users')} WHERE ${sql} = 'sub-123' ORDER BY username`
  },
  {
    id: 'model-qualified-ref-order',
    // Original used a single backtick pair containing a dot (`bookSeries.sequence`,
    // `collectionBook.order`); splitting into two quoted parts is semantically identical and PG-safe.
    original: '`bookSeries`.`sequence` ASC NULLS LAST',
    build: (d) => `${d.ref('bookSeries.sequence', { quoteSqlite: true })} ASC NULLS LAST`,
    wrap: (d, sql) => `SELECT ${d.ref('bookSeries.sequence')} FROM ${d.table('bookSeries')} ORDER BY ${sql}`
  }
]

async function main() {
  const pgUrl = process.argv[2] || process.env.PG_URL
  if (!pgUrl) {
    console.error('Usage: node verify-helper.js postgres://user:pass@host:5432/db')
    process.exit(1)
  }
  const sqlite = await makeSqliteAdapter()
  const pgc = await makePgAdapter(pgUrl)
  let failed = 0
  try {
    await createFixtures(sqlite.exec, 'sqlite')
    await createFixtures(pgc.exec, 'postgres')
    // Extra podcast libraryItem so podcast stats/size queries return non-empty rows
    const liCols = '("id","mediaId","mediaType","libraryId","title","size","tags","genres","narrators","libraryFiles","createdAt")'
    await sqlite.exec(`INSERT INTO "libraryItems" ${liCols} VALUES ('li4','p1','podcast','lib1','Café Podcast',5000,'["Tech"]','["News"]','[]','[]','2026-05-01T00:00:00.000Z')`)
    await pgc.exec(`INSERT INTO "libraryItems" ${liCols} VALUES ('li4','p1','podcast','lib1','Café Podcast',5000,'["Tech"]','["News"]','[]','[]','2026-05-01T00:00:00.000Z')`)
    // PG unaccent extension for the search-narrators case
    try {
      await pgc.exec(`CREATE EXTENSION IF NOT EXISTS unaccent`)
    } catch (_) { /* may need superuser; case will report PG error */ }

    console.log('=== sqlDialect.js verification ===')
    for (const c of cases) {
      const sqliteBuilt = c.build(S)
      const pgBuilt = c.build(P)
      const baselineOk = sqliteBuilt === c.original
      if (!baselineOk) failed++
      console.log(`${pad(c.id, 26)} ${baselineOk ? 'BASELINE_OK' : 'BASELINE_DIFF'}`)
      if (!baselineOk) {
        console.log('  expected:', c.original)
        console.log('  actual:  ', sqliteBuilt)
      }
      try {
        const sSql = bindParams(c.wrap ? c.wrap(S, sqliteBuilt) : sqliteBuilt, c.params || {})
        const pSql = bindParams(c.wrap ? c.wrap(P, pgBuilt) : pgBuilt, c.params || {})
        const sRows = normRows(await sqlite.all(sSql), Boolean(c.ordered))
        const pRows = normRows(await pgc.all(pSql), Boolean(c.ordered))
        const eq = JSON.stringify(sRows) === JSON.stringify(pRows)
        if (!eq) failed++
        console.log(`${pad('', 26)} ${eq ? 'RESULT_EQUAL' : 'RESULT_DIFF'}  sqlite=${JSON.stringify(sRows)}  pg=${JSON.stringify(pRows)}`)
      } catch (err) {
        failed++
        console.log(`${pad('', 26)} EXEC_ERROR  ${err.message}`)
      }
    }
    console.log('')
    console.log(failed === 0 ? 'ALL HELPER CHECKS PASSED' : `${failed} HELPER CHECK(S) FAILED`)
    if (failed) process.exitCode = 1
  } finally {
    await sqlite.close()
    await pgc.close()
  }
}

function pad(s, n) {
  return s.length >= n ? s : s + ' '.repeat(n - s.length)
}

main().catch((err) => {
  console.error('[verify-helper] Fatal:', err)
  process.exitCode = 1
})
