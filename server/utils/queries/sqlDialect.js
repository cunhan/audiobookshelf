'use strict'

/**
 * Minimal SQL dialect abstraction for raw SQL inside query builders.
 *
 * Default dialect is SQLite so existing deployments keep byte-identical SQL.
 * When the Sequelize instance uses PostgreSQL (or DB_DIALECT=postgres), the
 * same call sites emit PostgreSQL-compatible SQL.
 *
 * Intentionally dependency-free so it can also be exercised by the standalone
 * read-only SQL dialect consistency suite in tools/sql-dialect-suite/.
 */

const DEFAULT_DIALECT = 'sqlite'

function detectDialect() {
  if (process.env.DB_DIALECT) {
    const d = process.env.DB_DIALECT.trim().toLowerCase()
    return d === 'postgres' || d === 'postgresql' ? 'postgres' : 'sqlite'
  }
  if (process.env.DATABASE_URL && /^postgres(?:ql)?:\/\//i.test(process.env.DATABASE_URL)) return 'postgres'
  try {
    const Database = require('../../Database')
    const d = Database?.sequelize?.getDialect?.()
    if (d === 'postgres' || d === 'postgresql') return 'postgres'
  } catch (_) {
    // Standalone / test context without the full server runtime
  }
  return DEFAULT_DIALECT
}

function quoteDouble(name) {
  return `"${String(name).replace(/"/g, '""')}"`
}

function quoteBacktick(name) {
  return `\`${String(name).replace(/`/g, '``')}\``
}

function sqlStringLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

function jsonPathAccessor(path) {
  const keys = String(path).replace(/^\$\.?/, '').split('.')
  if (!keys.length || keys.some((k) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))) {
    throw new Error(`Unsupported JSON path: ${path}`)
  }
  return keys.length === 1 ? `->> '${keys[0]}'` : `#>> '{${keys.join(',')}}'`
}

function createSqlDialect(dialect = detectDialect()) {
  const isPostgres = dialect === 'postgres' || dialect === 'postgresql'
  const name = isPostgres ? 'postgres' : 'sqlite'

  return {
    dialect: name,
    isPostgres,

    /** Quote one identifier verbatim (may contain dots, e.g. Sequelize alias `series.bookSeries.sequence`). */
    ident(path) {
      return isPostgres ? quoteDouble(path) : quoteBacktick(path)
    },

    /**
     * Quote a dotted column/table reference.
     * On SQLite, original raw SQL left ordinary names unquoted; `quoteSqlite: true`
     * is available where the original SQL explicitly used backticks.
     */
    ref(path, { quoteSqlite = false } = {}) {
      const parts = String(path).split('.')
      if (!isPostgres) return quoteSqlite ? parts.map(quoteBacktick).join('.') : parts.join('.')
      return parts.map(quoteDouble).join('.')
    },

    /** Table name in FROM / JOIN (SQLite keeps camelCase unquoted as before). */
    table(path) {
      return this.ref(path)
    },

    /** Table alias in FROM / JOIN (unquoted on SQLite, quoted on PG). */
    tableAlias(name) {
      return isPostgres ? quoteDouble(name) : String(name)
    },

    /** Result column alias (PG folds unquoted aliases to lowercase; Sequelize reads camelCase keys). */
    alias(name) {
      return isPostgres ? quoteDouble(name) : String(name)
    },

    /** ORDER BY alias (SQLite allows bare alias; PG quotes preserve case). */
    orderByAlias(name, dir = 'DESC') {
      return `${this.alias(name)} ${dir}`
    },

    /** String literal: SQLite code historically used double quotes for ID lists; PG must use single quotes. */
    str(value) {
      return isPostgres ? sqlStringLiteral(value) : `"${String(value).replace(/"/g, '""')}"`
    },

    /** Standard single-quoted string literal, valid on both SQLite and PostgreSQL. */
    stringLiteral(value) {
      return sqlStringLiteral(value)
    },

    /** Boolean literal for raw SQL comparisons (isFinished = 1/0 vs TRUE/FALSE). */
    bool(value) {
      return isPostgres ? (value ? 'TRUE' : 'FALSE') : (value ? '1' : '0')
    },

    /** Boolean JS value for Sequelize `$association.col$` where clauses. */
    boolValue(value) {
      return isPostgres ? Boolean(value) : (value ? 1 : 0)
    },

    /** Case-insensitive comparison/sort expression. */
    nocase(expr) {
      return isPostgres ? `LOWER(${expr})` : `${expr} COLLATE NOCASE`
    },

    castInteger(expr) {
      return `CAST(${expr} AS INTEGER)`
    },

    castFloat(expr) {
      if (!isPostgres) return `CAST(${expr} AS FLOAT)`
      // SQLite's CAST('上' AS FLOAT) yields 0.0 (and '1.5x' yields 1.5) while PostgreSQL
      // rejects non-numeric text (22P02). Parse the leading numeric prefix and fall back to 0
      // for non-numeric text, keeping NULL as NULL.
      const text = `(${expr})::text`
      return `CASE WHEN ${text} IS NULL THEN NULL ELSE COALESCE(CAST(NULLIF(substring(${text} from '^[[:space:]]*[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?'), '') AS DOUBLE PRECISION), 0) END`
    },

    /**
     * ORDER BY a numeric value that is selected under an alias.
     * SQLite resolves output aliases inside CAST(); PostgreSQL only allows an output
     * alias to stand alone in ORDER BY, so PG orders by the joined source column instead.
     */
    orderByNumericAlias(aliasPath, sourcePath, direction = 'ASC NULLS LAST') {
      const expr = isPostgres ? this.castFloat(this.ref(sourcePath)) : this.castFloat(this.ident(aliasPath))
      return `${expr} ${direction}`
    },

    /** Compare UUID (PG) / TEXT (SQLite) id columns against text values coming from JSON. */
    castText(expr) {
      return `CAST(${expr} AS TEXT)`
    },

    ifnull(a, b) {
      return isPostgres ? `COALESCE(${a}, ${b})` : `IFNULL(${a}, ${b})`
    },

    /** Ordered delimited aggregation: SQLite GROUP_CONCAT(x, sep ORDER BY y) / PG STRING_AGG(x, sep ORDER BY y). */
    groupConcatOrdered(expr, orderBy, separator = "', '") {
      return `${isPostgres ? 'STRING_AGG' : 'GROUP_CONCAT'}(${expr}, ${separator} ORDER BY ${orderBy})`
    },

    /** SQLite PRAGMA assignment; PostgreSQL has no equivalent (returns null so callers skip it). */
    pragmaSet(name, value) {
      if (isPostgres) return null
      return `PRAGMA ${name} = ${value}`
    },

    pragmaGet(name) {
      if (isPostgres) return null
      return `PRAGMA ${name}`
    },

    /** SQLite foreign_keys toggle; PostgreSQL migrations rebuild constraints with ALTER TABLE instead. */
    foreignKeysPragma(enabled) {
      if (isPostgres) return null
      return `PRAGMA foreign_keys = ${enabled ? 'ON' : 'OFF'};`
    },

    /** SQLite PRAGMA table inspection (returns null on PG; use pg_constraint queries there). */
    foreignKeyListSql(quotedTableName) {
      if (isPostgres) return null
      return `PRAGMA foreign_key_list(${quotedTableName});`
    },

    foreignKeyCheckSql(quotedTableName) {
      if (isPostgres) return null
      return `PRAGMA foreign_key_check(${quotedTableName});`
    },

    /** SQLite REINDEX NOCASE repairs corruption from a broken extension; PG has no NOCASE collation. */
    reindexNocaseSql() {
      return isPostgres ? null : 'REINDEX NOCASE;'
    },

    /** Trigger existence probe returning one `count` column. */
    triggerExistsSql(triggerName) {
      const literal = sqlStringLiteral(triggerName)
      return isPostgres
        ? `SELECT COUNT(*) as count FROM pg_trigger WHERE tgname = ${literal} AND NOT tgisinternal`
        : `SELECT COUNT(*) as count FROM sqlite_master WHERE type='trigger' AND name=${literal}`
    },

    dropTriggerSql(triggerName, tableName = null) {
      if (!isPostgres || !tableName) return `DROP TRIGGER IF EXISTS ${triggerName}`
      return `DROP TRIGGER IF EXISTS ${triggerName} ON ${this.table(tableName)}`
    },

    /**
     * Build trigger DDL for both dialects.
     * `event` is e.g. `INSERT ON "bookAuthors"` or `UPDATE OF "title" ON "books"`.
     * `body` should use `d.ref()`/`d.table()` so the same text is valid on both engines.
     */
    createTriggerDdl({ triggerName, event, timing = 'AFTER', body }) {
      const bodySql = String(body).trim().replace(/;?\s*$/, ';')
      if (!isPostgres) {
        return [`CREATE TRIGGER ${triggerName}\n  ${timing} ${event}\n  FOR EACH ROW\n  BEGIN\n${bodySql}\n  END;`]
      }
      const fnName = `trg_fn_${triggerName}`
      return [
        `CREATE OR REPLACE FUNCTION ${fnName}() RETURNS trigger AS $$\nBEGIN\n${bodySql}\n  RETURN NULL;\nEND;\n$$ LANGUAGE plpgsql;`,
        `CREATE TRIGGER ${triggerName}\n  ${timing} ${event}\n  FOR EACH ROW\n  EXECUTE FUNCTION ${fnName}();`
      ]
    },

    /** JSON array length function. */
    jsonArrayLength(expr) {
      return isPostgres ? `jsonb_array_length((${expr})::jsonb)` : `json_array_length(${expr})`
    },

    /** Table-valued JSON array source for FROM clauses; PG requires explicit LATERAL. */
    jsonEachFrom(expr, valueAlias = 'value') {
      return isPostgres
        ? `LATERAL jsonb_array_elements_text((${expr})::jsonb) AS ${quoteDouble(valueAlias)}`
        : `json_each(${expr})`
    },

    /** Expression referencing the value produced by jsonEachFrom(). */
    jsonEachValue(valueAlias = 'value') {
      return isPostgres ? quoteDouble(valueAlias) : 'json_each.value'
    },

    /** Aggregate values into a JSON array text (SQLite json_group_array / PG jsonb_agg). */
    jsonArrayAgg(expr) {
      return isPostgres ? `jsonb_agg(${expr})::text` : `json_group_array(${expr})`
    },

    /** Guard equivalent to json_valid() for array columns. */
    jsonIsArray(expr) {
      return isPostgres ? `jsonb_typeof((${expr})::jsonb) = 'array'` : `json_valid(${expr})`
    },

    /** Guard for json_each.value being a valid JSON object (elements of a JSON array of objects). */
    jsonEachValueIsObject(valueAlias = 'value') {
      const expr = this.jsonEachValue(valueAlias)
      return isPostgres ? `jsonb_typeof((${expr})::jsonb) = 'object'` : `json_valid(${expr})`
    },

    /** SQLite `expr->>"$.key"` JSON arrow text extraction. */
    jsonArrowText(expr, path) {
      if (!isPostgres) return `${expr}->>${this.str(path)}`
      return `((${expr})::jsonb ${jsonPathAccessor(path)})`
    },

    /** Extract a text JSON path (e.g. '$.metadata.filename') for string comparison. */
    jsonExtractText(expr, path) {
      if (!isPostgres) return `json_extract(${expr}, ${this.str(path)})`
      return `((${expr})::jsonb ${jsonPathAccessor(path)})`
    },

    /** Extract a numeric JSON path (e.g. '$.duration') as a number for SUM(). */
    jsonExtractNumber(expr, path) {
      if (!isPostgres) return `json_extract(${expr}, '${path}')`
      return `((${expr})::jsonb ${jsonPathAccessor(path)})::double precision`
    },

    /** Cast a JSON column to text for substring / NOT LIKE checks. */
    jsonTextCast(expr) {
      return isPostgres ? `(${expr})::text` : String(expr)
    },

    /** LIKE / NOT LIKE on serialized JSON text. */
    jsonTextLike(expr, pattern, negate = false) {
      const op = negate ? 'NOT LIKE' : 'LIKE'
      return `${this.jsonTextCast(expr)} ${op} ${sqlStringLiteral(pattern)}`
    },

    /**
     * `(SELECT count(*) FROM json_each(col) WHERE ... AND predicate)`
     * Used by tag permission checks and genre/tag/narrator filters.
     */
    jsonValueCountSubquery(column, predicate, valueAlias = 'value') {
      return `(SELECT count(*) FROM ${this.jsonEachFrom(column, valueAlias)} WHERE ${this.jsonIsArray(column)} AND ${predicate})`
    },

    /**
     * `SELECT value, count(*) AS <alias> FROM <fromTable> <fromAlias>, libraryItems li, json_each(...) ...`
     * Shared by search() and getGenresWithCount() in book and podcast filters.
     */
    buildJsonValueCountQuery({ column, alias, matchExpression = null, orderBy = '', extraWhere = '', fromTable = 'books', fromAlias = 'b' }) {
      const from = `${this.table(fromTable)} ${this.tableAlias(fromAlias)}, ${this.table('libraryItems')} li, ${this.jsonEachFrom(column)}`
      const conditions = [
        this.jsonIsArray(column),
        matchExpression,
        `${this.ref(`${fromAlias}.id`)} = ${this.ref('li.mediaId')}`,
        `${this.ref('li.libraryId')} = :libraryId`,
        extraWhere
      ].filter(Boolean).join(' AND ')
      const order = orderBy ? ` ORDER BY ${orderBy}` : ''
      return `SELECT ${this.alias('value')}, count(*) AS ${this.alias(alias)} FROM ${from} WHERE ${conditions} GROUP BY ${this.alias('value')}${order}`
    },

    /** Adapt a TextSearchQuery.matchExpression() result: SQLite LIKE is case-insensitive, PG needs ILIKE. */
    adaptMatchExpression(expr) {
      return isPostgres ? String(expr).replace(/\sLIKE\s/i, ' ILIKE ') : expr
    }
  }
}

function getSqlDialect(dialectOverride = null) {
  return createSqlDialect(dialectOverride || detectDialect())
}

/**
 * Model index field for columns SQLite indexes with COLLATE NOCASE.
 * PostgreSQL has no NOCASE collation, so `sync()` must emit a plain field;
 * case-insensitive matching/ordering is handled at query time via LOWER().
 */
function nocaseIndexField(name, isPostgres) {
  return isPostgres ? { name } : { name, collate: 'NOCASE' }
}

module.exports = { createSqlDialect, getSqlDialect, detectDialect, nocaseIndexField }
