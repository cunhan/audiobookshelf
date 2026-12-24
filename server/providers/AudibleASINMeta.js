const axios = require('axios').default
const fs = require('fs').promises
const Path = require('path')
const Logger = require('../Logger')
const { isValidASIN } = require('../utils/index')

// Local Everything HTTP Server metadata directory. Requests must bypass HTTP_PROXY (see asinSearch).
const DEFAULT_BASE = 'http://192.168.2.219:18888/E:/PortableApp/_KindleTools/audible-cli-1/audible_meta/'

/**
 * Built-in metadata provider backed by a directory of {ASIN}.json files
 * in the audnex format (the same shape returned by https://api.audnex.us/books/{asin}).
 *
 * This provider only resolves an explicit ASIN: the scanner extracts the ASIN
 * from the audiobook filename/path and passes it in, so no keyword search or
 * fuzzy matching is performed. ASINs not present in the local library simply
 * return no results.
 *
 * Two source modes, selected automatically from AUDIBLE_ASIN_META_BASE_URL
 * (LOCAL_META_BASE_URL is still accepted as a backwards-compatible alias):
 *   - HTTP URL (http://... / https://...): fetch {ASIN}.json over the network,
 *     e.g. from the Everything HTTP server (the original behaviour).
 *   - Anything else is treated as a local directory, e.g.
 *     /metadata/audible_meta (Docker) or E:/.../audible_meta (Windows).
 *     {ASIN}.json is read straight from disk - faster and no server needed.
 *     When ABS runs in Docker this must be the path *inside the container*;
 *     mount the metadata directory into the container to use this mode.
 *
 * Use a plain filesystem path for local mode (no percent-encoding such as E%3A).
 */
class AudibleASINMeta {
  #responseTimeout = 15000
  #baseUrl
  #baseDir = null
  #sourceType = 'http'

  constructor() {
    const configured = (process.env.AUDIBLE_ASIN_META_BASE_URL || process.env.LOCAL_META_BASE_URL || DEFAULT_BASE).trim()
    this.#sourceType = /^https?:\/\//i.test(configured) ? 'http' : 'local'
    if (this.#sourceType === 'local') {
      this.#baseDir = configured.replace(/[\\/]+$/, '')
      this.#baseUrl = configured
    } else {
      this.#baseUrl = configured.endsWith('/') ? configured : configured + '/'
    }
  }

  get baseUrl() {
    return this.#baseUrl
  }

  get sourceType() {
    return this.#sourceType
  }

  get baseDir() {
    return this.#baseDir
  }

  /**
   * Audible sometimes sends sequences like "Book 1" or "2, Dramatized Adaptation".
   * Mirrors Audible.cleanSeriesSequence so behaviour is identical.
   * @param {string} sequence
   * @returns {string}
   */
  cleanSeriesSequence(sequence) {
    if (!sequence) return ''
    const numberFound = String(sequence).match(/\.\d+|\d+(?:\.\d+)?/)
    return numberFound ? numberFound[0] : sequence
  }

  /**
   * Map a raw audnex record into the book shape BookFinder/Audiobookshelf expects.
   * Mirrors Audible.cleanResult.
   * @param {Object} item
   * @returns {Object}
   */
  cleanResult(item) {
    const { title, subtitle, asin, authors, narrators, publisherName, description, summary, releaseDate, image, genres, seriesPrimary, seriesSecondary, language, runtimeLengthMin, formatType, isbn } = item

    const series = []
    if (seriesPrimary) {
      series.push({
        series: seriesPrimary.name,
        sequence: this.cleanSeriesSequence(seriesPrimary.position || '')
      })
    }
    if (seriesSecondary) {
      series.push({
        series: seriesSecondary.name,
        sequence: this.cleanSeriesSequence(seriesSecondary.position || '')
      })
    }

    const genresFiltered = genres ? genres.filter((g) => g.type == 'genre').map((g) => g.name) : []
    const tagsFiltered = genres ? genres.filter((g) => g.type == 'tag').map((g) => g.name) : []

    return {
      title,
      subtitle: subtitle || null,
      author: authors ? authors.map(({ name }) => name).join(', ') : null,
      narrator: narrators ? narrators.map(({ name }) => name).join(', ') : null,
      publisher: publisherName,
      publishedYear: releaseDate ? releaseDate.split('-')[0] : null,
      // The audnex-style files carry the clean synopsis in `description` (merchandising_summary)
      // and a publisher-expanded version in `summary` (which may append the imprint, e.g. "（講談社文庫）").
      // Prefer `description` so the match dialog shows the real description field; fall back to `summary`
      // for records that only carry the audnex `summary`.
      description: description || summary || null,
      cover: image,
      asin,
      isbn,
      genres: genresFiltered.length ? genresFiltered : null,
      tags: tagsFiltered.length ? tagsFiltered.join(', ') : null,
      series: series.length ? series : null,
      language: language ? language.charAt(0).toUpperCase() + language.slice(1) : null,
      duration: runtimeLengthMin && !isNaN(runtimeLengthMin) ? Number(runtimeLengthMin) : 0,
      region: item.region || null,
      rating: item.rating || null,
      abridged: formatType === 'abridged'
    }
  }

  /**
   * Read a single ASIN record from the configured source.
   * @param {string} asin
   * @param {number} [timeout]
   * @returns {Promise<Object|null>} raw audnex record, or null when not found
   */
  async asinSearch(asin, timeout = this.#responseTimeout) {
    if (!asin || !isValidASIN(asin)) return null

    const requestAsin = asin.toUpperCase()

    // Local directory mode: read {ASIN}.json straight from disk.
    if (this.#sourceType === 'local') {
      const filepath = Path.join(this.#baseDir, `${requestAsin}.json`)
      Logger.debug(`[AudibleASINMeta] Reading local metadata file: ${filepath}`)
      try {
        const raw = await fs.readFile(filepath, 'utf8')
        if (!raw || !raw.trim()) return null
        const data = JSON.parse(raw)
        if (!data?.asin) return null
        return data
      } catch (err) {
        // A missing file is an expected miss; malformed JSON / permission issues are errors.
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
          Logger.debug(`[AudibleASINMeta] No local metadata for ASIN ${asin}`)
        } else {
          Logger.error(`[AudibleASINMeta] Failed reading local metadata for ${asin} (${filepath})`, err)
        }
        return null
      }
    }

    // HTTP mode: original axios behaviour.
    // proxy:false keeps this LAN request off HTTP_PROXY/HTTPS_PROXY (e.g. a sandbox proxy that
    // answers 403 to private addresses); the metadata server must be reached directly.
    if (!timeout || isNaN(timeout)) timeout = this.#responseTimeout
    const url = `${this.#baseUrl}${encodeURIComponent(requestAsin)}.json`
    Logger.debug(`[AudibleASINMeta] ASIN url: ${url}`)
    return axios
      .get(url, { timeout, proxy: false })
      .then((res) => {
        if (!res?.data?.asin) return null
        return res.data
      })
      .catch((error) => {
        // A missing local file is an expected miss, not an error worth spamming.
        const status = error?.response?.status
        if (status === 404) {
          Logger.debug(`[AudibleASINMeta] No local metadata for ASIN ${asin}`)
        } else {
          Logger.error(`[AudibleASINMeta] ASIN search error for ${asin}`, error)
        }
        return null
      })
  }

  /**
   * BookFinder provider entry point. Resolves strictly by ASIN; author is ignored.
   * The ASIN may arrive explicitly, or as the title when the scanner could not
   * parse one from the filename/path (matching the original Audible behaviour
   * of treating an ASIN-shaped title as an ASIN).
   *
   * @param {string} title
   * @param {string} author
   * @param {string} asin
   * @param {number} [timeout]
   * @returns {Promise<Object[]>}
   */
  async search(title, author, asin, timeout = this.#responseTimeout) {
    let lookupAsin = asin
    if (!isValidASIN(lookupAsin) && isValidASIN(title?.toUpperCase())) {
      lookupAsin = title.toUpperCase()
      Logger.debug(`[AudibleASINMeta] Using ASIN from title: ${lookupAsin}`)
    }
    if (!isValidASIN(lookupAsin)) return []
    const item = await this.asinSearch(lookupAsin, timeout)
    return item ? [this.cleanResult(item)] : []
  }
}

module.exports = AudibleASINMeta
