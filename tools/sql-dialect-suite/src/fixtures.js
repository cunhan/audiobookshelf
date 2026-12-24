// Minimal fixture schema mirroring the real Sequelize models (camelCase table names).
// Data is identical across dialects; only storage types differ.

const SCHEMA = {
  sqlite: [
    `CREATE TABLE "books" (
      "id" TEXT PRIMARY KEY, "title" TEXT, "titleIgnorePrefix" TEXT, "subtitle" TEXT,
      "publishedYear" TEXT, "duration" REAL, "narrators" TEXT, "tags" TEXT,
      "genres" TEXT, "audioFiles" TEXT, "createdAt" TEXT, "updatedAt" TEXT
    )`,
    `CREATE TABLE "libraryItems" (
      "id" TEXT PRIMARY KEY, "mediaId" TEXT, "mediaType" TEXT, "libraryId" TEXT,
      "title" TEXT, "titleIgnorePrefix" TEXT, "authorNamesFirstLast" TEXT,
      "authorNamesLastFirst" TEXT, "size" INTEGER, "tags" TEXT, "genres" TEXT,
      "narrators" TEXT, "libraryFiles" TEXT, "createdAt" TEXT
    )`,
    `CREATE TABLE "authors" ("id" TEXT PRIMARY KEY, "name" TEXT, "lastFirst" TEXT)`,
    `CREATE TABLE "bookAuthors" ("id" TEXT PRIMARY KEY, "bookId" TEXT, "authorId" TEXT, "createdAt" TEXT)`,
    `CREATE TABLE "series" ("id" TEXT PRIMARY KEY, "name" TEXT, "nameIgnorePrefix" TEXT)`,
    `CREATE TABLE "bookSeries" ("id" TEXT PRIMARY KEY, "bookId" TEXT, "seriesId" TEXT, "sequence" TEXT, "createdAt" TEXT)`,
    `CREATE TABLE "mediaProgresses" (
      "id" TEXT PRIMARY KEY, "mediaItemId" TEXT, "userId" TEXT, "isFinished" INTEGER,
      "currentTime" REAL, "createdAt" TEXT, "updatedAt" TEXT
    )`,
    `CREATE TABLE "users" ("id" TEXT PRIMARY KEY, "username" TEXT, "extraData" TEXT)`,
    `CREATE TABLE "podcasts" ("id" TEXT PRIMARY KEY, "title" TEXT, "author" TEXT, "tags" TEXT, "genres" TEXT)`,
    `CREATE TABLE "podcastEpisodes" ("id" TEXT PRIMARY KEY, "podcastId" TEXT, "title" TEXT, "audioFile" TEXT)`
  ],
  postgres: [
    `CREATE TABLE "books" (
      "id" TEXT PRIMARY KEY, "title" TEXT, "titleIgnorePrefix" TEXT, "subtitle" TEXT,
      "publishedYear" TEXT, "duration" DOUBLE PRECISION, "narrators" JSONB, "tags" JSONB,
      "genres" JSONB, "audioFiles" JSONB, "createdAt" TIMESTAMPTZ, "updatedAt" TIMESTAMPTZ
    )`,
    `CREATE TABLE "libraryItems" (
      "id" TEXT PRIMARY KEY, "mediaId" TEXT, "mediaType" TEXT, "libraryId" TEXT,
      "title" TEXT, "titleIgnorePrefix" TEXT, "authorNamesFirstLast" TEXT,
      "authorNamesLastFirst" TEXT, "size" BIGINT, "tags" JSONB, "genres" JSONB,
      "narrators" JSONB, "libraryFiles" JSONB, "createdAt" TIMESTAMPTZ
    )`,
    `CREATE TABLE "authors" ("id" TEXT PRIMARY KEY, "name" TEXT, "lastFirst" TEXT)`,
    `CREATE TABLE "bookAuthors" ("id" TEXT PRIMARY KEY, "bookId" TEXT, "authorId" TEXT, "createdAt" TIMESTAMPTZ)`,
    `CREATE TABLE "series" ("id" TEXT PRIMARY KEY, "name" TEXT, "nameIgnorePrefix" TEXT)`,
    `CREATE TABLE "bookSeries" ("id" TEXT PRIMARY KEY, "bookId" TEXT, "seriesId" TEXT, "sequence" TEXT, "createdAt" TIMESTAMPTZ)`,
    `CREATE TABLE "mediaProgresses" (
      "id" TEXT PRIMARY KEY, "mediaItemId" TEXT, "userId" TEXT, "isFinished" BOOLEAN,
      "currentTime" DOUBLE PRECISION, "createdAt" TIMESTAMPTZ, "updatedAt" TIMESTAMPTZ
    )`,
    `CREATE TABLE "users" ("id" TEXT PRIMARY KEY, "username" TEXT, "extraData" JSONB)`,
    `CREATE TABLE "podcasts" ("id" TEXT PRIMARY KEY, "title" TEXT, "author" TEXT, "tags" JSONB, "genres" JSONB)`,
    `CREATE TABLE "podcastEpisodes" ("id" TEXT PRIMARY KEY, "podcastId" TEXT, "title" TEXT, "audioFile" JSONB)`
  ]
}

const DATA = {
  books: [
    {
      id: 'b1', title: 'Café au Lait', titleIgnorePrefix: 'Café au Lait', subtitle: 'Édition spéciale',
      publishedYear: '2020', duration: 3600.5, narrators: ['Alice', 'Bob'], tags: ['SF', 'Classic'],
      genres: ['Fiction'], audioFiles: [{ duration: 1800 }, { duration: 1800.5 }],
      createdAt: '2026-01-15T10:00:00.000Z', updatedAt: '2026-01-20T10:00:00.000Z'
    },
    {
      id: 'b2', title: 'apple', titleIgnorePrefix: 'apple', subtitle: null,
      publishedYear: '2024', duration: 1200, narrators: ['Carol'], tags: ['Classic'],
      genres: ['Fiction', 'History'], audioFiles: [{ duration: 1200 }],
      createdAt: '2027-03-01T10:00:00.000Z', updatedAt: '2027-03-01T10:00:00.000Z'
    },
    {
      id: 'b3', title: 'Banana', titleIgnorePrefix: 'Banana', subtitle: 'Vol. 2',
      publishedYear: '2024', duration: 900, narrators: [], tags: [],
      genres: [], audioFiles: [{ duration: 900 }],
      createdAt: '2026-06-10T10:00:00.000Z', updatedAt: '2026-06-10T10:00:00.000Z'
    }
  ],
  libraryItems: [
    {
      id: 'li1', mediaId: 'b1', mediaType: 'book', libraryId: 'lib1', title: 'Café au Lait',
      titleIgnorePrefix: 'Café au Lait', authorNamesFirstLast: 'Zoe Alpha, Adam Beta',
      authorNamesLastFirst: 'Alpha, Zoe, Beta, Adam', size: 1000, tags: ['SF', 'Classic'],
      genres: ['Fiction'], narrators: ['Alice', 'Bob'],
      libraryFiles: [{ ino: '111', metadata: { filename: 'cafe.m4b' } }],
      createdAt: '2026-01-15T10:00:00.000Z'
    },
    {
      id: 'li2', mediaId: 'b2', mediaType: 'book', libraryId: 'lib1', title: 'apple',
      titleIgnorePrefix: 'apple', authorNamesFirstLast: 'Charlie Delta',
      authorNamesLastFirst: 'Delta, Charlie', size: 2000, tags: ['Classic'],
      genres: ['Fiction', 'History'], narrators: ['Carol'],
      libraryFiles: [{ ino: '222', metadata: { filename: 'apple.m4b' } }],
      createdAt: '2027-03-01T10:00:00.000Z'
    },
    {
      id: 'li3', mediaId: 'b3', mediaType: 'book', libraryId: 'lib1', title: 'Banana',
      titleIgnorePrefix: 'Banana', authorNamesFirstLast: 'Eve Zeta',
      authorNamesLastFirst: 'Zeta, Eve', size: 3000, tags: [], genres: [], narrators: [],
      libraryFiles: [{ ino: '333', metadata: { filename: 'banana.m4b' } }],
      createdAt: '2026-06-10T10:00:00.000Z'
    }
  ],
  authors: [
    { id: 'a1', name: 'Zoe Alpha', lastFirst: 'Alpha, Zoe' },
    { id: 'a2', name: 'Adam Beta', lastFirst: 'Beta, Adam' },
    { id: 'a3', name: 'Charlie Delta', lastFirst: 'Delta, Charlie' }
  ],
  bookAuthors: [
    { id: 'ba1', bookId: 'b1', authorId: 'a1', createdAt: '2026-01-15T10:00:00.000Z' },
    { id: 'ba2', bookId: 'b1', authorId: 'a2', createdAt: '2026-01-15T10:01:00.000Z' }
  ],
  series: [
    { id: 's1', name: 'The Café Series', nameIgnorePrefix: 'Café Series' },
    { id: 's2', name: 'alpha', nameIgnorePrefix: 'alpha' }
  ],
  bookSeries: [
    { id: 'bs1', bookId: 'b1', seriesId: 's1', sequence: '2.5', createdAt: '2026-01-15T10:00:00.000Z' },
    { id: 'bs2', bookId: 'b2', seriesId: 's1', sequence: '10', createdAt: '2027-03-01T10:00:00.000Z' },
    { id: 'bs3', bookId: 'b3', seriesId: 's2', sequence: null, createdAt: '2026-06-10T10:00:00.000Z' }
  ],
  mediaProgresses: [
    { id: 'mp1', mediaItemId: 'b1', userId: 'u1', isFinished: 1, currentTime: 3600, createdAt: '2026-01-16T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z' },
    { id: 'mp2', mediaItemId: 'b2', userId: 'u1', isFinished: 0, currentTime: 120, createdAt: '2027-03-02T00:00:00.000Z', updatedAt: '2027-03-05T00:00:00.000Z' }
  ],
  users: [
    { id: 'u1', username: 'root', extraData: { authOpenIDSub: 'sub-123', seriesHideFromContinueListening: ['s1', 'missing-series'] } },
    { id: 'u2', username: 'guest', extraData: {} }
  ],
  podcasts: [
    { id: 'p1', title: 'Café Podcast', author: 'Host', tags: ['Tech'], genres: ['News'] }
  ],
  podcastEpisodes: [
    { id: 'pe1', podcastId: 'p1', title: 'Episode 1', audioFile: { duration: 600 } }
  ]
}

const JSON_COLUMNS = new Set([
  'books.narrators', 'books.tags', 'books.genres', 'books.audioFiles',
  'libraryItems.tags', 'libraryItems.genres', 'libraryItems.narrators', 'libraryItems.libraryFiles',
  'users.extraData', 'podcasts.tags', 'podcasts.genres', 'podcastEpisodes.audioFile'
])

const BOOL_COLUMNS = new Set(['mediaProgresses.isFinished'])

function adaptValue(dialect, table, column, value) {
  if (value === null || value === undefined) return null
  if (JSON_COLUMNS.has(`${table}.${column}`)) {
    return dialect === 'sqlite' ? JSON.stringify(value) : JSON.stringify(value)
  }
  if (BOOL_COLUMNS.has(`${table}.${column}`)) {
    return dialect === 'sqlite' ? (value ? 1 : 0) : Boolean(value)
  }
  return value
}

async function createFixtures(exec, dialect) {
  for (const ddl of SCHEMA[dialect]) {
    await exec(ddl)
  }
  for (const [table, rows] of Object.entries(DATA)) {
    for (const row of rows) {
      const cols = Object.keys(row)
      const values = cols.map((c) => adaptValue(dialect, table, c, row[c]))
      const placeholders = dialect === 'sqlite' ? cols.map(() => '?').join(', ') : cols.map((_, i) => `$${i + 1}`).join(', ')
      const quoted = cols.map((c) => `"${c}"`).join(', ')
      await exec(`INSERT INTO "${table}" (${quoted}) VALUES (${placeholders})`, values)
    }
  }
}

module.exports = { SCHEMA, DATA, createFixtures, adaptValue }
