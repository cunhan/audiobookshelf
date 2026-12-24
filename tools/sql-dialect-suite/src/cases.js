// Each case runs the same semantic query on SQLite and PostgreSQL with identical fixtures.
// `sqlite` is taken from (or closely models) real SQL in this fork; `pg` is the proposed translation.
// All cases are SELECT-only.

const CASES = [
  {
    id: 'json_each-tag-filter',
    category: 'JSON1',
    source: 'server/utils/queries/libraryItemsBookFilters.js:30,192',
    title: 'Tag filter via json_each + json_valid',
    sqlite: `SELECT value, count(*) AS numItems FROM books b, libraryItems li, json_each(b.tags) WHERE json_valid(b.tags) AND json_each.value IN ('SF','Classic') AND b.id = li.mediaId AND li.libraryId = 'lib1' GROUP BY value ORDER BY numItems DESC, value`,
    pg: `SELECT value, count(*) AS "numItems" FROM "books" b, "libraryItems" li, jsonb_array_elements_text(b.tags) AS value WHERE jsonb_typeof(b.tags) = 'array' AND value IN ('SF','Classic') AND b.id = li."mediaId" AND li."libraryId" = 'lib1' GROUP BY value ORDER BY "numItems" DESC, value`,
    expected: [{ value: 'Classic', numItems: 2 }, { value: 'SF', numItems: 1 }]
  },
  {
    id: 'json_each-lateral-subquery',
    category: 'JSON1 / LATERAL',
    source: 'server/controllers/LibraryController.js:1349',
    title: 'Correlated json_each subquery with json_extract',
    sqlite: `SELECT count(*) AS c FROM libraryItems WHERE libraryId = 'lib1' AND (SELECT count(*) FROM json_each(libraryFiles) WHERE json_valid(libraryFiles) AND json_extract(json_each.value, '$.metadata.filename') = 'cafe.m4b') >= 1`,
    pg: `SELECT count(*) AS c FROM "libraryItems" WHERE "libraryId" = 'lib1' AND (SELECT count(*) FROM LATERAL jsonb_array_elements_text("libraryFiles"::jsonb) AS j WHERE "libraryFiles" IS NOT NULL AND j::jsonb #>> '{metadata,filename}' = 'cafe.m4b') >= 1`,
    expected: [{ c: 1 }]
  },
  {
    id: 'json_arrow-inode',
    category: 'JSON1 / ->>',
    source: 'server/scanner/LibraryScanner.js:682',
    title: 'Inode lookup via json_each.value ->> "$.ino"',
    sqlite: `SELECT count(*) AS c FROM libraryItems WHERE libraryId = 'lib1' AND (SELECT count(*) FROM json_each(libraryFiles) WHERE json_valid(json_each.value) AND json_each.value->>'$.ino' = '222') > 0`,
    pg: `SELECT count(*) AS c FROM "libraryItems" WHERE "libraryId" = 'lib1' AND (SELECT count(*) FROM LATERAL jsonb_array_elements_text("libraryFiles"::jsonb) AS j WHERE jsonb_typeof(j::jsonb) = 'object' AND j::jsonb ->> 'ino' = '222') > 0`,
    expected: [{ c: 1 }]
  },
  {
    id: 'json_arrow-top-key',
    category: 'JSON operator',
    source: 'server/models/User.js:449',
    title: 'Top-level key extraction extraData ->> "authOpenIDSub"',
    sqlite: `SELECT username FROM users WHERE extraData->>'authOpenIDSub' = 'sub-123'`,
    pg: `SELECT "username" FROM "users" WHERE "extraData"->>'authOpenIDSub' = 'sub-123'`,
    expected: [{ username: 'root' }]
  },
  {
    id: 'json_group_array',
    category: 'JSON1 aggregate',
    source: 'server/Server.js:481',
    title: 'Aggregate array of JSON values with json_group_array',
    sqlite: `SELECT u.id, json_group_array(value) AS ids FROM users u, json_each(u.extraData->'seriesHideFromContinueListening') GROUP BY u.id ORDER BY u.id`,
    pg: `SELECT u."id", jsonb_agg(value)::text AS ids FROM "users" u, LATERAL jsonb_array_elements_text(u."extraData"->'seriesHideFromContinueListening') AS value GROUP BY u."id" ORDER BY u."id"`,
    expected: [{ id: 'u1', ids: '["s1","missing-series"]' }]
  },
  {
    id: 'json_array_length',
    category: 'JSON1',
    source: 'server/utils/queries/adminStats.js:208',
    title: 'Count audio file entries with json_array_length',
    sqlite: `SELECT sum(json_array_length(b.audioFiles)) AS numAudioFiles FROM books b`,
    pg: `SELECT sum(jsonb_array_length(b."audioFiles")) AS "numAudioFiles" FROM "books" b`,
    expected: [{ numAudioFiles: 4 }]
  },
  {
    id: 'json_extract-duration',
    category: 'JSON1',
    source: 'server/utils/queries/libraryItemsPodcastFilters.js:571,614',
    title: 'Sum duration from JSON audioFile',
    sqlite: `SELECT sum(json_extract(pe.audioFile, '$.duration')) AS totalDuration FROM podcastEpisodes pe`,
    pg: `SELECT sum((pe."audioFile"::jsonb ->> 'duration')::double precision) AS "totalDuration" FROM "podcastEpisodes" pe`,
    expected: [{ totalDuration: 600 }]
  },
  {
    id: 'case-insensitive-order',
    category: 'Collation',
    source: 'server/utils/queries/libraryItemsBookFilters.js:259,279',
    title: 'Case-insensitive sort order (apple vs Banana vs Café)',
    sqlite: `SELECT title FROM libraryItems ORDER BY title COLLATE NOCASE`,
    pg: `SELECT "title" FROM "libraryItems" ORDER BY LOWER("title")`,
    expected: [{ title: 'apple' }, { title: 'Banana' }, { title: 'Café au Lait' }],
    note: 'PG has no built-in NOCASE collation; LOWER() is used here, a custom ICU collation is needed to keep index support'
  },
  {
    id: 'like-case-fold',
    category: 'LIKE / case',
    source: 'server/Database.js:992',
    title: 'LIKE search is case-insensitive in SQLite by default',
    sqlite: `SELECT title FROM books WHERE title LIKE '%apple%' ORDER BY title`,
    pg: `SELECT "title" FROM "books" WHERE "title" ILIKE '%apple%' ORDER BY "title"`,
    expected: [{ title: 'apple' }]
  },
  {
    id: 'unaccent-like',
    category: 'Accent folding',
    source: 'server/Database.js:966,994',
    title: 'unaccent() + LIKE on accented query',
    sqlite: `SELECT title FROM books WHERE unaccent(title) LIKE '%cafe%' ORDER BY title`,
    pg: `SELECT "title" FROM "books" WHERE unaccent("title") ILIKE '%cafe%' ORDER BY "title"`,
    expected: [{ title: 'Café au Lait' }],
    requiresUnaccent: true,
    note: 'SQLite uses libnusqlite3; PG requires CREATE EXTENSION unaccent'
  },
  {
    id: 'group_concat-ordered',
    category: 'Aggregate',
    source: 'server/Database.js:889',
    title: 'Ordered GROUP_CONCAT of author names',
    sqlite: `SELECT li.id, GROUP_CONCAT(a.name, ', ' ORDER BY ba.createdAt ASC) AS authorNames FROM libraryItems li JOIN bookAuthors ba ON ba.bookId = li.mediaId JOIN authors a ON a.id = ba.authorId GROUP BY li.id ORDER BY li.id`,
    pg: `SELECT li."id", STRING_AGG(a."name", ', ' ORDER BY ba."createdAt" ASC) AS "authorNames" FROM "libraryItems" li JOIN "bookAuthors" ba ON ba."bookId" = li."mediaId" JOIN "authors" a ON a."id" = ba."authorId" GROUP BY li."id" ORDER BY li."id"`,
    expected: [{ id: 'li1', authorNames: 'Zoe Alpha, Adam Beta' }]
  },
  {
    id: 'ifnull-display-title',
    category: 'Function',
    source: 'server/utils/queries/libraryItemsBookFilters.js:598',
    title: 'IFNULL fallback to libraryItem title',
    sqlite: `SELECT IFNULL((SELECT s.name FROM bookSeries bs, series s WHERE bs.seriesId = s.id AND bs.bookId = b.id), li.title) AS display_title FROM books b JOIN libraryItems li ON li.mediaId = b.id ORDER BY b.id`,
    pg: `SELECT COALESCE((SELECT s."name" FROM "bookSeries" bs, "series" s WHERE bs."seriesId" = s."id" AND bs."bookId" = b."id"), li."title") AS "display_title" FROM "books" b JOIN "libraryItems" li ON li."mediaId" = b."id" ORDER BY b."id"`,
    expected: [{ display_title: 'The Café Series' }, { display_title: 'The Café Series' }, { display_title: 'alpha' }]
  },
  {
    id: 'backtick-identifier',
    category: 'Identifier quoting',
    source: 'server/utils/queries/libraryItemsBookFilters.js:239',
    title: 'Backtick-quoted identifier in CAST',
    sqlite: `SELECT id FROM books \`book\` WHERE CAST(\`book\`.\`publishedYear\` AS INTEGER) >= 2020 ORDER BY id`,
    pg: `SELECT "id" FROM "books" "book" WHERE CAST("book"."publishedYear" AS INTEGER) >= 2020 ORDER BY "id"`,
    expected: [{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }]
  },
  {
    id: 'double-quoted-string',
    category: 'String literal',
    source: 'server/utils/queries/libraryItemsPodcastFilters.js:566',
    title: 'Double-quoted string literal becomes identifier in PG',
    sqlite: `SELECT sum(li.size) AS totalSize FROM libraryItems li WHERE li.mediaType = "book" AND li.libraryId = 'lib1'`,
    pg: `SELECT sum(li."size") AS "totalSize" FROM "libraryItems" li WHERE li."mediaType" = 'book' AND li."libraryId" = 'lib1'`,
    expected: [{ totalSize: 6000 }]
  },
  {
    id: 'cast-float-nulls-last',
    category: 'CAST / NULLS',
    source: 'server/utils/queries/seriesFilters.js:131,164',
    title: 'CAST sequence AS FLOAT with NULLS LAST',
    sqlite: `SELECT sequence FROM bookSeries ORDER BY CAST(sequence AS FLOAT) ASC NULLS LAST`,
    pg: `SELECT "sequence" FROM "bookSeries" ORDER BY CAST("sequence" AS FLOAT) ASC NULLS LAST`,
    expected: [{ sequence: '2.5' }, { sequence: '10' }, { sequence: null }]
  },
  {
    id: 'date-string-compare',
    category: 'Date type',
    source: 'server/utils/queries/adminStats.js:148',
    title: 'ISO string comparison against createdAt',
    sqlite: `SELECT count(*) AS c FROM libraryItems WHERE createdAt < '2027-01-01'`,
    pg: `SELECT count(*) AS c FROM "libraryItems" WHERE "createdAt" < '2027-01-01'::timestamptz`,
    expected: [{ c: 2 }]
  },
  {
    id: 'boolean-int-compare',
    category: 'Boolean type',
    source: 'server/utils/queries/libraryItemsBookFilters.js:738,746',
    title: 'isFinished = 1 / 0 comparison',
    sqlite: `SELECT count(*) AS c FROM mediaProgresses WHERE userId = 'u1' AND isFinished = 1`,
    pg: `SELECT count(*) AS c FROM "mediaProgresses" WHERE "userId" = 'u1' AND "isFinished" = TRUE`,
    expected: [{ c: 1 }]
  },
  {
    id: 'count-subquery',
    category: 'Scalar subquery',
    source: 'server/utils/queries/seriesFilters.js:125',
    title: 'Scalar count subquery as attribute',
    sqlite: `SELECT name, (SELECT count(*) FROM bookSeries bs WHERE bs.seriesId = series.id) AS numBooks FROM series ORDER BY name COLLATE BINARY`,
    pg: `SELECT "name", (SELECT count(*) FROM "bookSeries" bs WHERE bs."seriesId" = series."id") AS "numBooks" FROM "series" ORDER BY "name" COLLATE "C"`,
    expected: [{ name: 'The Café Series', numBooks: 2 }, { name: 'alpha', numBooks: 1 }],
    note: 'Default ORDER BY collation differs between SQLite (BINARY) and PG (locale-dependent); explicit C/BINARY keeps determinism'
  },
  {
    id: 'unquoted-camelcase-table',
    category: 'Identifier folding',
    source: 'server/utils/queries/libraryItemsBookFilters.js 等大量 raw SQL',
    title: 'Unquoted camelCase table name in raw SQL',
    sqlite: `SELECT count(*) AS c FROM libraryItems`,
    pg: `SELECT count(*) AS c FROM libraryItems`,
    expectPgError: true,
    note: 'SQLite ignores case; PG folds unquoted identifiers to lowercase and fails with relation "libraryitems" does not exist'
  }
]

module.exports = { CASES }
