const { getSqlDialect } = require('../utils/queries/sqlDialect')

/**
 * @typedef MigrationContext
 * @property {import('sequelize').QueryInterface} queryInterface - a suquelize QueryInterface object.
 * @property {import('../Logger')} logger - A Logger object.
 *
 * @typedef MigrationOptions
 * @property {MigrationContext} context - an object containing the migration context.
 */

const migrationVersion = '2.17.5'
const migrationName = `${migrationVersion}-remove-host-from-feed-urls`
const loggerPrefix = `[${migrationVersion} migration]`

/**
 * This upward migration removes the host (serverAddress) from URL columns in the feeds and feedEpisodes tables.
 *
 * @param {MigrationOptions} options - an object containing the migration context.
 * @returns {Promise<void>} - A promise that resolves when the migration is complete.
 */
async function up({ context: { queryInterface, logger } }) {
  const d = getSqlDialect(queryInterface.sequelize.getDialect())
  const feeds = d.table('feeds')
  const feedEpisodes = d.table('feedEpisodes')
  const serverAddress = d.ref('serverAddress')
  const feedUrl = d.ref('feedURL')
  const imageUrl = d.ref('imageURL')
  const siteUrl = d.ref('siteURL')
  const enclosureUrl = d.ref('enclosureURL')
  const id = d.ref('id')
  const feedId = d.ref('feedId')

  // Upwards migration script
  logger.info(`${loggerPrefix} UPGRADE BEGIN: ${migrationName}`)

  logger.info(`${loggerPrefix} Removing serverAddress from Feeds table URLs`)
  await queryInterface.sequelize.query(`
    UPDATE ${feeds}
    SET ${feedUrl} = REPLACE(${feedUrl}, COALESCE(${serverAddress}, ''), ''),
        ${imageUrl} = REPLACE(${imageUrl}, COALESCE(${serverAddress}, ''), ''),
        ${siteUrl} = REPLACE(${siteUrl}, COALESCE(${serverAddress}, ''), '');
  `)
  logger.info(`${loggerPrefix} Removed serverAddress from Feeds table URLs`)

  logger.info(`${loggerPrefix} Removing serverAddress from FeedEpisodes table URLs`)
  await queryInterface.sequelize.query(`
    UPDATE ${feedEpisodes}
      SET ${siteUrl} = REPLACE(${siteUrl}, (SELECT COALESCE(${serverAddress}, '') FROM ${feeds} WHERE ${feeds}.${id} = ${feedEpisodes}.${feedId}), ''),
          ${enclosureUrl} = REPLACE(${enclosureUrl}, (SELECT COALESCE(${serverAddress}, '') FROM ${feeds} WHERE ${feeds}.${id} = ${feedEpisodes}.${feedId}), '');
  `)
  logger.info(`${loggerPrefix} Removed serverAddress from FeedEpisodes table URLs`)

  logger.info(`${loggerPrefix} UPGRADE END: ${migrationName}`)
}

/**
 * This downward migration script adds the host (serverAddress) back to URL columns in the feeds and feedEpisodes tables.
 *
 * @param {MigrationOptions} options - an object containing the migration context.
 * @returns {Promise<void>} - A promise that resolves when the migration is complete.
 */
async function down({ context: { queryInterface, logger } }) {
  const d = getSqlDialect(queryInterface.sequelize.getDialect())
  const feeds = d.table('feeds')
  const feedEpisodes = d.table('feedEpisodes')
  const serverAddress = d.ref('serverAddress')
  const feedUrl = d.ref('feedURL')
  const imageUrl = d.ref('imageURL')
  const siteUrl = d.ref('siteURL')
  const enclosureUrl = d.ref('enclosureURL')
  const id = d.ref('id')
  const feedId = d.ref('feedId')

  // Downward migration script
  logger.info(`${loggerPrefix} DOWNGRADE BEGIN: ${migrationName}`)

  logger.info(`${loggerPrefix} Adding serverAddress back to Feeds table URLs`)
  await queryInterface.sequelize.query(`
    UPDATE ${feeds}
    SET ${feedUrl} = COALESCE(${serverAddress}, '') || ${feedUrl},
        ${imageUrl} = COALESCE(${serverAddress}, '') || ${imageUrl},
        ${siteUrl} = COALESCE(${serverAddress}, '') || ${siteUrl};
  `)
  logger.info(`${loggerPrefix} Added serverAddress back to Feeds table URLs`)

  logger.info(`${loggerPrefix} Adding serverAddress back to FeedEpisodes table URLs`)
  await queryInterface.sequelize.query(`
    UPDATE ${feedEpisodes}
      SET ${siteUrl} = (SELECT COALESCE(${serverAddress}, '') || ${feedEpisodes}.${siteUrl} FROM ${feeds} WHERE ${feeds}.${id} = ${feedEpisodes}.${feedId}),
          ${enclosureUrl} = (SELECT COALESCE(${serverAddress}, '') || ${feedEpisodes}.${enclosureUrl} FROM ${feeds} WHERE ${feeds}.${id} = ${feedEpisodes}.${feedId});
  `)
  logger.info(`${loggerPrefix} Added serverAddress back to FeedEpisodes table URLs`)

  logger.info(`${loggerPrefix} DOWNGRADE END: ${migrationName}`)
}

module.exports = { up, down }
