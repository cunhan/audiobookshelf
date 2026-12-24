const Sequelize = require('sequelize')
const Logger = require('../../Logger')
const Database = require('../../Database')
const libraryItemsBookFilters = require('./libraryItemsBookFilters')
const { getSqlDialect } = require('./sqlDialect')

module.exports = {
  decode(text) {
    return Buffer.from(decodeURIComponent(text), 'base64').toString()
  },

  /**
   * Get series filtered and sorted
   *
   * @param {import('../../models/Library')} library
   * @param {import('../../models/User')} user
   * @param {string} filterBy
   * @param {string} sortBy
   * @param {boolean} sortDesc
   * @param {string[]} include
   * @param {number} limit
   * @param {number} offset
   * @returns {Promise<{ series:object[], count:number }>}
   */
  async getFilteredSeries(library, user, filterBy, sortBy, sortDesc, include, limit, offset) {
    const d = getSqlDialect()
    let filterValue = null
    let filterGroup = null
    if (filterBy) {
      const searchGroups = ['genres', 'tags', 'authors', 'progress', 'narrators', 'publishers', 'languages']
      const group = searchGroups.find((_group) => filterBy.startsWith(_group + '.'))
      filterGroup = group || filterBy
      filterValue = group ? this.decode(filterBy.replace(`${group}.`, '')) : null
    }

    const seriesIncludes = []
    if (include.includes('rssfeed')) {
      seriesIncludes.push({
        model: Database.feedModel
      })
    }

    const userPermissionBookWhere = libraryItemsBookFilters.getUserPermissionBookWhereQuery(user)

    const seriesWhere = [
      {
        libraryId: library.id
      }
    ]

    // Handle library setting to hide single book series
    // TODO: Merge with existing query
    const books = `${d.table('books')} b`
    const bookSeries = `${d.table('bookSeries')} bs`
    const mediaProgresses = `${d.table('mediaProgresses')} mp`
    const bookSeriesCondition = `${d.ref('bs.seriesId')} = ${d.ref('series.id')} AND ${d.ref('bs.bookId')} = ${d.ref('b.id')}`
    const bookSeriesFrom = `${books}, ${bookSeries} WHERE ${bookSeriesCondition}`
    const boolFalse = d.bool(0)
    const boolTrue = d.bool(1)

    if (library.settings.hideSingleBookSeries) {
      seriesWhere.push(
        Sequelize.where(Sequelize.literal(`(SELECT count(*) FROM ${bookSeriesFrom})`), {
          [Sequelize.Op.gt]: 1
        })
      )
    }

    // Handle filters
    // TODO: Simplify and break-out
    let attrQuery = null
    if (['genres', 'tags', 'narrators'].includes(filterGroup)) {
      const groupColumn = d.ref(`b.${filterGroup}`)
      const groupFilter = d.jsonValueCountSubquery(groupColumn, `${d.jsonEachValue()} = :filterValue`)
      attrQuery = `SELECT count(*) FROM ${bookSeriesFrom} AND ${groupFilter} > 0`
      userPermissionBookWhere.replacements.filterValue = filterValue
    } else if (filterGroup === 'authors') {
      attrQuery = `SELECT count(*) FROM ${books}, ${bookSeries}, ${d.table('bookAuthors')} ba WHERE ${d.ref('ba.bookId')} = ${d.ref('b.id')} AND ${bookSeriesCondition} AND ${d.ref('ba.authorId')} = :filterValue`
      userPermissionBookWhere.replacements.filterValue = filterValue
    } else if (filterGroup === 'publishers') {
      attrQuery = `SELECT count(*) FROM ${bookSeriesFrom} AND ${d.ref('b.publisher')} = :filterValue`
      userPermissionBookWhere.replacements.filterValue = filterValue
    } else if (filterGroup === 'languages') {
      attrQuery = `SELECT count(*) FROM ${bookSeriesFrom} AND ${d.ref('b.language')} = :filterValue`
      userPermissionBookWhere.replacements.filterValue = filterValue
    } else if (filterGroup === 'progress') {
      // PG does not allow a LEFT JOIN ON clause to reference a comma-separated table;
      // explicit JOIN chain is semantically identical on SQLite.
      const progressJoin = `${books} JOIN ${bookSeries} ON ${d.ref('bs.bookId')} = ${d.ref('b.id')} LEFT OUTER JOIN ${mediaProgresses} ON ${d.ref('mp.mediaItemId')} = ${d.ref('b.id')} AND ${d.ref('mp.userId')} = :userId WHERE ${d.ref('bs.seriesId')} = ${d.ref('series.id')}`
      if (filterValue === 'not-finished') {
        attrQuery = `SELECT count(*) FROM ${progressJoin} AND (${d.ref('mp.isFinished')} IS NULL OR ${d.ref('mp.isFinished')} = ${boolFalse})`
        userPermissionBookWhere.replacements.userId = user.id
      } else if (filterValue === 'finished') {
        const progQuery = `SELECT count(*) FROM ${progressJoin} AND (${d.ref('mp.isFinished')} IS NULL OR ${d.ref('mp.isFinished')} = ${boolFalse})`
        seriesWhere.push(Sequelize.where(Sequelize.literal(`(${progQuery})`), 0))
        userPermissionBookWhere.replacements.userId = user.id
      } else if (filterValue === 'not-started') {
        const progQuery = `SELECT count(*) FROM ${progressJoin} AND (${d.ref('mp.isFinished')} = ${boolTrue} OR ${d.ref('mp.currentTime')} > 0)`
        seriesWhere.push(Sequelize.where(Sequelize.literal(`(${progQuery})`), 0))
        userPermissionBookWhere.replacements.userId = user.id
      } else if (filterValue === 'in-progress') {
        attrQuery = `SELECT count(*) FROM ${progressJoin} AND (${d.ref('mp.currentTime')} > 0 OR ${d.ref('mp.ebookProgress')} > 0) AND ${d.ref('mp.isFinished')} = ${boolFalse}`
        userPermissionBookWhere.replacements.userId = user.id
      }
    }

    // Handle user permissions to only include series with at least 1 book
    // TODO: Simplify to a single query
    if (userPermissionBookWhere.bookWhere.length) {
      if (!attrQuery) attrQuery = `SELECT count(*) FROM ${bookSeriesFrom}`

      if (!user.canAccessExplicitContent) {
        attrQuery += ` AND ${d.ref('b.explicit')} = ${boolFalse}`
      }
      if (!user.permissions?.accessAllTags && user.permissions?.itemTagsSelected?.length) {
        const tagCountExpr = d.jsonValueCountSubquery(d.ref('tags'), `${d.jsonEachValue()} IN (:userTagsSelected)`)
        if (user.permissions.selectedTagsNotAccessible) {
          attrQuery += ` AND ${tagCountExpr} = 0`
        } else {
          attrQuery += ` AND ${tagCountExpr} > 0`
        }
      }
    }

    if (attrQuery) {
      seriesWhere.push(
        Sequelize.where(Sequelize.literal(`(${attrQuery})`), {
          [Sequelize.Op.gt]: 0
        })
      )
    }

    const order = []
    let seriesAttributes = {
      include: []
    }

    // Handle sort order
    const dir = sortDesc ? 'DESC' : 'ASC'
    if (sortBy === 'numBooks') {
      seriesAttributes.include.push([Sequelize.literal(`(SELECT count(*) FROM ${d.table('bookSeries')} bs WHERE ${d.ref('bs.seriesId')} = ${d.ref('series.id')})`), 'numBooks'])
      order.push(['numBooks', dir])
    } else if (sortBy === 'addedAt') {
      order.push(['createdAt', dir])
    } else if (sortBy === 'name') {
      if (global.ServerSettings.sortingIgnorePrefix) {
        order.push([Sequelize.literal(d.nocase('nameIgnorePrefix')), dir])
      } else {
        order.push([Sequelize.literal(d.nocase(d.ref('series.name', { quoteSqlite: true }))), dir])
      }
    } else if (sortBy === 'totalDuration') {
      seriesAttributes.include.push([Sequelize.literal(`(SELECT SUM(${d.ref('b.duration')}) FROM ${bookSeriesFrom})`), 'totalDuration'])
      order.push(['totalDuration', dir])
    } else if (sortBy === 'lastBookAdded') {
      seriesAttributes.include.push([Sequelize.literal(`(SELECT MAX(${d.ref('b.createdAt')}) FROM ${bookSeriesFrom})`), 'mostRecentBookAdded'])
      order.push(['mostRecentBookAdded', dir])
    } else if (sortBy === 'lastBookUpdated') {
      seriesAttributes.include.push([Sequelize.literal(`(SELECT MAX(${d.ref('b.updatedAt')}) FROM ${bookSeriesFrom})`), 'mostRecentBookUpdated'])
      order.push(['mostRecentBookUpdated', dir])
    } else if (sortBy === 'random') {
      order.push(Database.sequelize.random())
    }

    const { rows: series, count } = await Database.seriesModel.findAndCountAll({
      where: seriesWhere,
      limit,
      offset,
      distinct: true,
      subQuery: false,
      attributes: seriesAttributes,
      replacements: userPermissionBookWhere.replacements,
      include: [
        {
          model: Database.bookSeriesModel,
          include: {
            model: Database.bookModel,
            where: userPermissionBookWhere.bookWhere,
            include: [
              {
                model: Database.libraryItemModel
              },
              {
                model: Database.authorModel
              },
              {
                model: Database.seriesModel
              }
            ]
          },
          separate: true
        },
        ...seriesIncludes
      ],
      order
    })

    // Map series to old series
    const allOldSeries = []
    for (const s of series) {
      const oldSeries = s.toOldJSON()

      if (s.dataValues.totalDuration) {
        oldSeries.totalDuration = s.dataValues.totalDuration
      }

      if (s.feeds?.length) {
        oldSeries.rssFeed = s.feeds[0].toOldJSONMinified()
      }

      // TODO: Sort books by sequence in query
      s.bookSeries.sort((a, b) => {
        if (!a.sequence) return 1
        if (!b.sequence) return -1
        return a.sequence.localeCompare(b.sequence, undefined, {
          numeric: true,
          sensitivity: 'base'
        })
      })
      oldSeries.books = s.bookSeries.map((bs) => {
        const libraryItem = bs.book.libraryItem
        delete bs.book.libraryItem
        libraryItem.media = bs.book
        const oldLibraryItem = libraryItem.toOldJSONMinified()
        return oldLibraryItem
      })
      allOldSeries.push(oldSeries)
    }

    return {
      series: allOldSeries,
      count
    }
  }
}
