const { getSqlDialect } = require('../utils/queries/sqlDialect')

/**
 * @typedef MigrationContext
 * @property {import('sequelize').QueryInterface} queryInterface - a suquelize QueryInterface object.
 * @property {import('../Logger')} logger - A Logger object.
 *
 * @typedef MigrationOptions
 * @property {MigrationContext} context - an object containing the migration context.
 */

/**
 * PostgreSQL foreign key action codes (pg_constraint.confdeltype / confupdtype).
 */
const PG_FK_ACTION = {
  a: 'NO ACTION',
  r: 'RESTRICT',
  c: 'CASCADE',
  n: 'SET NULL',
  d: 'SET DEFAULT'
}

/**
 * This upward migration script changes foreign key constraints for the
 * libraryItems, feeds, mediaItemShares, playbackSessions, playlistMediaItems, and mediaProgresses tables.
 *
 * @param {MigrationOptions} options - an object containing the migration context.
 * @returns {Promise<void>} - A promise that resolves when the migration is complete.
 */
async function up({ context: { queryInterface, logger } }) {
  const d = getSqlDialect()
  // Upwards migration script
  logger.info('[2.17.3 migration] UPGRADE BEGIN: 2.17.3-fk-constraints')

  const plans = [
    {
      tableName: 'libraryItems',
      constraints: [
        { field: 'libraryId', onDelete: 'SET NULL', onUpdate: 'CASCADE' },
        { field: 'libraryFolderId', onDelete: 'SET NULL', onUpdate: 'CASCADE' }
      ]
    },
    {
      tableName: 'feeds',
      constraints: [{ field: 'userId', onDelete: 'SET NULL', onUpdate: 'CASCADE' }]
    },
    {
      tableName: 'mediaItemShares',
      constraints: [{ field: 'userId', onDelete: 'SET NULL', onUpdate: 'CASCADE' }],
      skipIfMissing: true
    },
    {
      tableName: 'playbackSessions',
      constraints: [
        { field: 'deviceId', onDelete: 'SET NULL', onUpdate: 'CASCADE' },
        { field: 'libraryId', onDelete: 'SET NULL', onUpdate: 'CASCADE' },
        { field: 'userId', onDelete: 'SET NULL', onUpdate: 'CASCADE' }
      ]
    },
    {
      tableName: 'playlistMediaItems',
      constraints: [{ field: 'playlistId', onDelete: 'CASCADE', onUpdate: 'CASCADE' }]
    },
    {
      tableName: 'mediaProgresses',
      constraints: [{ field: 'userId', onDelete: 'CASCADE', onUpdate: 'CASCADE' }]
    }
  ]

  if (d.isPostgres) {
    await upPostgres(queryInterface, logger, plans)
    logger.info('[2.17.3 migration] UPGRADE END: 2.17.3-fk-constraints')
    return
  }

  const execQuery = queryInterface.sequelize.query.bind(queryInterface.sequelize)

  // Disable foreign key constraints for the next sequence of operations
  await execQuery(d.foreignKeysPragma(false))

  try {
    await execQuery(`BEGIN TRANSACTION;`)

    for (const plan of plans) {
      if (plan.skipIfMissing && !(await queryInterface.tableExists(plan.tableName))) {
        logger.info(`[2.17.3 migration] ${plan.tableName} table does not exist, skipping column change`)
        continue
      }
      logger.info(`[2.17.3 migration] Updating ${plan.tableName} constraints`)
      if (await changeConstraints(queryInterface, plan.tableName, plan.constraints)) {
        logger.info(`[2.17.3 migration] Finished updating ${plan.tableName} constraints`)
      } else {
        logger.info(`[2.17.3 migration] No changes needed for ${plan.tableName} constraints`)
      }
    }

    await execQuery(`COMMIT;`)
  } catch (error) {
    logger.error(`[2.17.3 migration] Migration failed - rolling back. Error:`, error)
    await execQuery(`ROLLBACK;`)
  }

  await execQuery(d.foreignKeysPragma(true))

  // Completed migration
  logger.info('[2.17.3 migration] UPGRADE END: 2.17.3-fk-constraints')
}

/**
 * PostgreSQL path: rewrite foreign key actions with ALTER TABLE instead of rebuilding tables.
 *
 * @param {import('sequelize').QueryInterface} queryInterface
 * @param {import('../Logger')} logger
 * @param {{ tableName: string, constraints: ConstraintUpdateObj[], skipIfMissing?: boolean }[]} plans
 */
async function upPostgres(queryInterface, logger, plans) {
  await queryInterface.sequelize.transaction(async (transaction) => {
    for (const plan of plans) {
      if (plan.skipIfMissing && !(await queryInterface.tableExists(plan.tableName, { transaction }))) {
        logger.info(`[2.17.3 migration] ${plan.tableName} table does not exist, skipping column change`)
        continue
      }
      logger.info(`[2.17.3 migration] Updating ${plan.tableName} constraints`)
      if (await changeConstraintsPostgres(queryInterface, plan.tableName, plan.constraints, transaction)) {
        logger.info(`[2.17.3 migration] Finished updating ${plan.tableName} constraints`)
      } else {
        logger.info(`[2.17.3 migration] No changes needed for ${plan.tableName} constraints`)
      }
    }
  })
}

/**
 * Read single-column foreign keys of a table from pg_constraint.
 *
 * @param {import('sequelize').QueryInterface} queryInterface
 * @param {string} tableName
 * @param {import('sequelize').Transaction} transaction
 */
async function getPostgresForeignKeys(queryInterface, tableName, transaction) {
  return queryInterface.sequelize.query(
    `SELECT con.conname AS "constraintName",
            att.attname AS "from",
            ref.relname AS "table",
            refatt.attname AS "to",
            con.confdeltype AS "onDeleteCode",
            con.confupdtype AS "onUpdateCode"
     FROM pg_constraint con
     JOIN pg_class tbl ON tbl.oid = con.conrelid
     JOIN pg_namespace ns ON ns.oid = tbl.relnamespace AND ns.nspname = current_schema()
     JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = con.conkey[1]
     JOIN pg_class ref ON ref.oid = con.confrelid
     JOIN pg_attribute refatt ON refatt.attrelid = con.confrelid AND refatt.attnum = con.confkey[1]
     WHERE con.contype = 'f'
       AND array_length(con.conkey, 1) = 1
       AND tbl.relname = :tableName
     ORDER BY con.conname`,
    {
      replacements: { tableName },
      transaction,
      type: queryInterface.sequelize.QueryTypes.SELECT
    }
  )
}

/**
 * @param {import('sequelize').QueryInterface} queryInterface
 * @param {string} tableName
 * @param {ConstraintUpdateObj[]} constraints
 * @param {import('sequelize').Transaction} transaction
 * @returns {Promise<boolean>} - Return false if no changes are needed, true otherwise
 */
async function changeConstraintsPostgres(queryInterface, tableName, constraints, transaction) {
  const foreignKeys = await getPostgresForeignKeys(queryInterface, tableName, transaction)
  const quote = (name) => queryInterface.quoteIdentifier(name)
  const updates = []

  for (const fk of foreignKeys) {
    const onDelete = PG_FK_ACTION[fk.onDeleteCode] || fk.onDeleteCode
    const onUpdate = PG_FK_ACTION[fk.onUpdateCode] || fk.onUpdateCode
    const constraint = constraints.find((c) => c.field === fk.from)
    if (constraint && (constraint.onDelete !== onDelete || constraint.onUpdate !== onUpdate)) {
      updates.push({ ...fk, onDelete: constraint.onDelete, onUpdate: constraint.onUpdate })
    }
  }

  if (!updates.length) return false

  for (const fk of updates) {
    const tableQ = quote(tableName)
    const constraintQ = quote(fk.constraintName)
    await queryInterface.sequelize.query(`ALTER TABLE ${tableQ} DROP CONSTRAINT ${constraintQ};`, { transaction })
    await queryInterface.sequelize.query(
      `ALTER TABLE ${tableQ} ADD CONSTRAINT ${constraintQ} FOREIGN KEY (${quote(fk.from)}) REFERENCES ${quote(fk.table)} (${quote(fk.to)}) ON DELETE ${fk.onDelete} ON UPDATE ${fk.onUpdate};`,
      { transaction }
    )
  }

  return true
}

/**
 * This downward migration script is a no-op.
 *
 * @param {MigrationOptions} options - an object containing the migration context.
 * @returns {Promise<void>} - A promise that resolves when the migration is complete.
 */
async function down({ context: { queryInterface, logger } }) {
  // Downward migration script
  logger.info('[2.17.3 migration] DOWNGRADE BEGIN: 2.17.3-fk-constraints')

  // This migration is a no-op
  logger.info('[2.17.3 migration] No action required for downgrade')

  // Completed migration
  logger.info('[2.17.3 migration] DOWNGRADE END: 2.17.3-fk-constraints')
}

/**
 * @typedef ConstraintUpdateObj
 * @property {string} field - The field to update
 * @property {string} onDelete - The onDelete constraint
 * @property {string} onUpdate - The onUpdate constraint
 */

/**
 * @typedef SequelizeFKObj
 * @property {{ model: string, key: string }} references
 * @property {string} onDelete
 * @property {string} onUpdate
 */

/**
 * @param {Object} fk - The foreign key object from PRAGMA foreign_key_list
 * @returns {SequelizeFKObj} - The foreign key object formatted for Sequelize
 */
const formatFKsPragmaToSequelizeFK = (fk) => {
  return {
    references: {
      model: fk.table,
      key: fk.to
    },
    onDelete: fk['on_delete'],
    onUpdate: fk['on_update']
  }
}

/**
 *
 * @param {import('sequelize').QueryInterface} queryInterface
 * @param {string} tableName
 * @param {ConstraintUpdateObj[]} constraints
 * @returns {Promise<Record<string, SequelizeFKObj>|null>}
 */
async function getUpdatedForeignKeys(queryInterface, tableName, constraints) {
  const d = getSqlDialect()
  const execQuery = queryInterface.sequelize.query.bind(queryInterface.sequelize)
  const quotedTableName = queryInterface.quoteIdentifier(tableName)

  const foreignKeys = await execQuery(d.foreignKeyListSql(quotedTableName))

  let hasUpdates = false
  const foreignKeysByColName = foreignKeys.reduce((prev, curr) => {
    const fk = formatFKsPragmaToSequelizeFK(curr)

    const constraint = constraints.find((c) => c.field === curr.from)
    if (constraint && (constraint.onDelete !== fk.onDelete || constraint.onUpdate !== fk.onUpdate)) {
      fk.onDelete = constraint.onDelete
      fk.onUpdate = constraint.onUpdate
      hasUpdates = true
    }

    return { ...prev, [curr.from]: fk }
  }, {})

  return hasUpdates ? foreignKeysByColName : null
}

/**
 * Extends the Sequelize describeTable function to include the updated foreign key constraints
 *
 * @param {import('sequelize').QueryInterface} queryInterface
 * @param {String} tableName
 * @param {Record<string, SequelizeFKObj>} updatedForeignKeys
 */
async function describeTableWithFKs(queryInterface, tableName, updatedForeignKeys) {
  const tableDescription = await queryInterface.describeTable(tableName)

  const tableDescriptionWithFks = Object.entries(tableDescription).reduce((prev, [col, attributes]) => {
    let extendedAttributes = attributes

    if (updatedForeignKeys[col]) {
      extendedAttributes = {
        ...extendedAttributes,
        ...updatedForeignKeys[col]
      }
    }
    return { ...prev, [col]: extendedAttributes }
  }, {})

  return tableDescriptionWithFks
}

/**
 * @see https://www.sqlite.org/lang_altertable.html#otheralter
 * @see https://sequelize.org/docs/v6/other-topics/query-interface/#changing-and-removing-columns-in-sqlite
 *
 * @param {import('sequelize').QueryInterface} queryInterface
 * @param {string} tableName
 * @param {ConstraintUpdateObj[]} constraints
 * @returns {Promise<boolean>} - Return false if no changes are needed, true otherwise
 */
async function changeConstraints(queryInterface, tableName, constraints) {
  const d = getSqlDialect()
  const updatedForeignKeys = await getUpdatedForeignKeys(queryInterface, tableName, constraints)
  if (!updatedForeignKeys) {
    return false
  }

  const execQuery = queryInterface.sequelize.query.bind(queryInterface.sequelize)
  const quotedTableName = queryInterface.quoteIdentifier(tableName)

  const backupTableName = `${tableName}_${Math.round(Math.random() * 100)}_backup`
  const quotedBackupTableName = queryInterface.quoteIdentifier(backupTableName)

  try {
    const tableDescriptionWithFks = await describeTableWithFKs(queryInterface, tableName, updatedForeignKeys)

    const attributes = queryInterface.queryGenerator.attributesToSQL(tableDescriptionWithFks)

    // Create the backup table
    await queryInterface.createTable(backupTableName, attributes)

    const attributeNames = Object.keys(attributes)
      .map((attr) => queryInterface.quoteIdentifier(attr))
      .join(', ')

    // Copy all data from the target table to the backup table
    await execQuery(`INSERT INTO ${quotedBackupTableName} SELECT ${attributeNames} FROM ${quotedTableName};`)

    // Drop the old (original) table
    await queryInterface.dropTable(tableName)

    // Rename the backup table to the original table's name
    await queryInterface.renameTable(backupTableName, tableName)

    // Validate that all foreign key constraints are correct
    const result = await execQuery(d.foreignKeyCheckSql(quotedTableName), {
      type: queryInterface.sequelize.Sequelize.QueryTypes.SELECT
    })

    // There are foreign key violations, exit
    if (result.length) {
      return Promise.reject(`Foreign key violations detected: ${JSON.stringify(result, null, 2)}`)
    }

    return true
  } catch (error) {
    return Promise.reject(error)
  }
}

module.exports = { up, down }
