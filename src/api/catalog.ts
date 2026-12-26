import type {
  MusicChart,
  MusicPlaylist,
  MusicTrack,
  OperationContext,
  Page,
} from '@shiqianjiang/ceru-plugin-sdk'
import {
  KG_APPID,
  KG_CLIENTVER,
  KG_IMAGE_BASE,
  KG_MOBILECDN_BASE,
  KG_OPENAPI_BASE,
  PLUGIN_ID,
  PROVIDER_ID,
  QUALITIES,
  type KgQuality,
} from '../constants.js'
import {
  decodeHtmlEntities,
  resolveKgCoverUrl,
  signParamsKey,
  signatureAndroidParams,
} from '../crypto/kugouCrypto.js'
import type {
  HostCommentItem,
  HostCommentPage,
  KgAlbumSummary,
  KgArtistSummary,
  NormalizedTrackInfo,
} from '../types.js'
import type { KgAuthManager } from './auth.js'
import type { KugouClient } from './client.js'
import {
  applyRelateGoodsQualities,
  getCachedTrackByHash,
  normalizeKgAlbum,
  normalizeKgArtist,
  normalizeKgPlaylist,
  normalizeKgSong,
  rememberNormalizedTrack,
  toSdkTrackItem,
} from './normalizer.js'

export class KugouCatalogApi {
  constructor(
    private readonly client: KugouClient,
    private readonly auth: KgAuthManager,
  ) {}

  /**
   * Batch-enriches missing song artwork URLs via `expendablekmr.kugou.com/v2/author_image/audio`
   * so `kg` tracks always carry fresh HTTPS covers out-of-the-box without slow per-song `getPic` loops.
   */
  async enrichMissingTrackCovers(
    tracks: NormalizedTrackInfo[],
    operation: OperationContext,
  ): Promise<void> {
    const missing = tracks.filter((t) => !t.artworkUrl && t.hash).slice(0, 25)
    if (missing.length === 0) return

    try {
      const data = missing.map((t) => ({
        audio_id: t.audioId || 0,
        hash: t.hash.toLowerCase(),
        album_audio_id: t.mixsongid || 0,
        filename: '',
      }))
      const paramsMap: Record<string, unknown> = {
        appid: KG_APPID,
        clientver: KG_CLIENTVER,
        count: 1,
        data,
        isCdn: 1,
        publish_time: 1,
        show_authors: 1,
      }
      const query = Object.keys(paramsMap)
        .sort()
        .map((k) => {
          const val = paramsMap[k]
          return `${k}=${encodeURIComponent(typeof val === 'object' ? JSON.stringify(val) : String(val))}`
        })
        .join('&')
      const signature = signatureAndroidParams(paramsMap)

      const res = await this.client.request<any>({
        baseURL: KG_IMAGE_BASE,
        path: `/v2/author_image/audio?${query}`,
        method: 'GET',
        params: { signature },
        encryptType: 'none',
        clearDefaultParams: true,
        operation,
        silentPermission: true,
        timeoutMs: 4000,
      })

      const list = Array.isArray(res?.data) ? res.data : []
      list.forEach((entry: any, idx: number) => {
        const target = missing[idx]
        if (!target) return
        const albumImg = Array.isArray(entry?.album) ? entry.album[0]?.sizable_cover : ''
        const authorImg = Array.isArray(entry?.author) ? entry.author[0]?.sizable_avatar : ''
        const url = resolveKgCoverUrl(albumImg || authorImg, 480)
        if (url) {
          target.artworkUrl = url
          rememberNormalizedTrack(target)
        }
      })
    } catch {
      // Optional cover enrichment never blocks track listing
    }
  }

  /**
   * Batch-discovers full 8-tier KuGou audio qualities — including `master` (`viper_clear` 192kHz/24bit ~3600kbps),
   * `atmos` (`viper_atmos` 蝰蛇全景声), `atmos_plus` (`viper_surround`), `hires`, and `flac` —
   * plus missing `albumId` and `mixsongid` via `/v2/get_res_privilege/lite` (`media.store.kugou.com`).
   */
  async enrichTracksPrivilege(
    tracks: NormalizedTrackInfo[],
    operation: OperationContext,
  ): Promise<void> {
    const pending: NormalizedTrackInfo[] = []
    const seen = new Set<string>()
    for (const t of tracks) {
      if (!t?.hash || t.privilegeEnriched) continue
      const cached = getCachedTrackByHash(t.hash)
      if (cached?.privilegeEnriched) {
        t.qualities = [...cached.qualities]
        t.qualitySizes = { ...cached.qualitySizes, ...t.qualitySizes }
        t.qualityHashes = { ...(cached.qualityHashes || {}), ...(t.qualityHashes || {}) }
        t.mixsongid = t.mixsongid || cached.mixsongid
        t.albumId = t.albumId || cached.albumId
        t.privilegeEnriched = true
        continue
      }
      const upper = t.hash.toUpperCase()
      if (!seen.has(upper)) {
        seen.add(upper)
        pending.push(t)
      }
    }
    if (pending.length === 0) return

    const chunkSize = 35
    for (let start = 0; start < pending.length; start += chunkSize) {
      if (operation?.signal?.aborted) return
      const chunk = pending.slice(start, start + chunkSize)
      try {
        const res = await this.client.request<any>({
          path: '/v2/get_res_privilege/lite',
          method: 'POST',
          router: 'media.store.kugou.com',
          data: {
            appid: KG_APPID,
            area_code: 1,
            behavior: 'play',
            clientver: KG_CLIENTVER,
            need_hash_offset: 1,
            relate: 1,
            support_verify: 1,
            resource: chunk.map((t) => ({
              type: 'audio',
              page_id: 0,
              hash: t.hash.toLowerCase(),
              album_id: Number(t.albumId || 0) || 0,
            })),
            qualities: [
              '128',
              '320',
              'flac',
              'high',
              'super',
              'viper_atmos',
              'viper_clear',
            ],
          },
          operation,
          silentPermission: true,
          timeoutMs: 4500,
        })

        const items = Array.isArray(res?.data) ? res.data : []
        const byHash = new Map<string, any>()
        for (const entry of items) {
          const eh = String(entry?.hash || '').trim().toUpperCase()
          if (eh) byHash.set(eh, entry)
          if (Array.isArray(entry?.relate_goods)) {
            for (const g of entry.relate_goods) {
              const gh = String(g?.hash || '').trim().toUpperCase()
              if (gh && !byHash.has(gh)) byHash.set(gh, entry)
            }
          }
        }

        for (let idx = 0; idx < chunk.length; idx++) {
          const target = chunk[idx]
          const entry = byHash.get(target.hash.toUpperCase()) || items[idx]
          if (!entry || typeof entry !== 'object') continue

          const qHashes: Partial<Record<KgQuality, string>> = {
            ...(target.qualityHashes || {}),
          }
          const qSizes: Partial<Record<KgQuality, number>> = {
            ...target.qualitySizes,
          }
          applyRelateGoodsQualities(entry.relate_goods, qHashes, qSizes)

          const nextQualities = QUALITIES.filter((q) => Boolean(qHashes[q]))
          if (nextQualities.length > 0) {
            target.qualities = nextQualities
          }
          target.qualityHashes = qHashes
          target.qualitySizes = qSizes
          if (!target.mixsongid && Number(entry.album_audio_id) > 0) {
            target.mixsongid = Number(entry.album_audio_id)
          }
          const resolvedAid =
            Number(entry.album_id) > 0
              ? Number(entry.album_id)
              : Number(entry.recommend_album_id) > 0
                ? Number(entry.recommend_album_id)
                : 0
          if ((!target.albumId || target.albumId === '0') && resolvedAid > 0) {
            target.albumId = String(resolvedAid)
          }
          if (!target.albumTitle && typeof entry.albumname === 'string' && entry.albumname.trim()) {
            target.albumTitle = entry.albumname.trim()
          }
          target.privilegeEnriched = true
          rememberNormalizedTrack(target)
        }

        // Propagate enriched fields to any duplicate hashes in `tracks`
        for (const t of tracks) {
          if (t.privilegeEnriched) continue
          const cached = getCachedTrackByHash(t.hash)
          if (cached?.privilegeEnriched) {
            t.qualities = [...cached.qualities]
            t.qualitySizes = { ...cached.qualitySizes, ...t.qualitySizes }
            t.qualityHashes = { ...(cached.qualityHashes || {}), ...(t.qualityHashes || {}) }
            t.mixsongid = t.mixsongid || cached.mixsongid
            t.albumId = t.albumId || cached.albumId
            t.privilegeEnriched = true
          }
        }
      } catch {
        // Optional batch quality enrichment never blocks track listing
      }
    }
  }

  async enrichTracksFull(
    tracks: NormalizedTrackInfo[],
    operation: OperationContext,
  ): Promise<void> {
    if (!tracks.length) return
    await Promise.all([
      this.enrichMissingTrackCovers(tracks, operation),
      this.enrichTracksPrivilege(tracks, operation),
    ])
  }

  async searchTracks(
    query: string,
    cursor: string | undefined,
    limit = 30,
    operation: OperationContext,
  ): Promise<Page<MusicTrack>> {
    const keyword = query.trim()
    if (!keyword) return { items: [] }
    const page = Math.max(1, Number.parseInt(cursor || '1', 10) || 1)
    const pagesize = Math.min(60, Math.max(1, limit || 30))

    const resp = await this.client.request<any>({
      path: '/v2/search/song',
      method: 'GET',
      router: 'complexsearch.kugou.com',
      params: {
        keyword,
        page,
        pagesize,
        platform: 'AndroidFilter',
        iscorrection: 1,
        privilegefilter: 0,
        area_code: 1,
        dopicfull: 1,
      },
      operation,
      permissionContext: '搜索酷狗音乐单曲',
    })

    const rawList = Array.isArray(resp?.data?.lists) ? resp.data.lists : []
    const total = Number(resp?.data?.total || 0)
    const normalized: NormalizedTrackInfo[] = []
    for (const raw of rawList) {
      const track = normalizeKgSong(raw)
      if (track) normalized.push(track)
    }
    await this.enrichTracksFull(normalized, operation)

    const items = normalized.map((t) => toSdkTrackItem(t))
    const hasMore = page * pagesize < total && items.length > 0
    return {
      items,
      ...(total > 0 ? { totalEstimate: total } : {}),
      ...(hasMore ? { nextCursor: String(page + 1) } : {}),
    }
  }

  async searchPlaylists(
    query: string,
    cursor: string | undefined,
    limit = 30,
    operation: OperationContext,
  ): Promise<Page<MusicPlaylist>> {
    const keyword = query.trim()
    if (!keyword) return { items: [] }
    const page = Math.max(1, Number.parseInt(cursor || '1', 10) || 1)
    const pagesize = Math.min(50, Math.max(1, limit || 30))

    const resp = await this.client.request<any>({
      path: '/v1/search/special',
      method: 'GET',
      router: 'complexsearch.kugou.com',
      params: {
        albumhide: 0,
        iscorrection: 1,
        keyword,
        nocollect: 0,
        page,
        pagesize,
        platform: 'AndroidFilter',
      },
      operation,
      permissionContext: '搜索酷狗音乐歌单',
    })

    const rawList = Array.isArray(resp?.data?.lists) ? resp.data.lists : []
    const total = Number(resp?.data?.total || 0)
    const items: MusicPlaylist[] = []
    for (const raw of rawList) {
      const pl = normalizeKgPlaylist(raw)
      if (!pl) continue
      items.push({
        ref: {
          pluginId: PLUGIN_ID,
          providerId: PROVIDER_ID,
          kind: 'playlist',
          id: pl.globalCollectionId,
        },
        title: pl.name,
        subtitle: pl.author,
        capabilities: ['music.playlists@1'],
        playlist: {
          author: pl.author,
          trackCount: pl.trackCount,
          description: pl.description,
          ...(pl.artworkUrl ? { artworkUrl: pl.artworkUrl } : {}),
        },
      })
    }

    const hasMore = page * pagesize < total && items.length > 0
    return {
      items,
      ...(total > 0 ? { totalEstimate: total } : {}),
      ...(hasMore ? { nextCursor: String(page + 1) } : {}),
    }
  }

  async searchArtistsAndAlbums(
    keyword: string,
    operation: OperationContext,
    limit = 12,
  ): Promise<{ artists: KgArtistSummary[]; albums: KgAlbumSummary[] }> {
    const kw = keyword.trim()
    if (!kw) return { artists: [], albums: [] }

    const [artistRes, albumRes] = await Promise.all([
      this.client
        .request<any>({
          path: '/v1/search/author',
          method: 'GET',
          router: 'complexsearch.kugou.com',
          params: {
            albumhide: 0,
            iscorrection: 1,
            keyword: kw,
            nocollect: 0,
            page: 1,
            pagesize: limit,
            platform: 'AndroidFilter',
          },
          operation,
        })
        .catch(() => null),
      this.client
        .request<any>({
          path: '/v1/search/album',
          method: 'GET',
          router: 'complexsearch.kugou.com',
          params: {
            keyword: kw,
            page: 1,
            pagesize: limit,
            platform: 'AndroidFilter',
            iscorrection: 1,
            category: '1',
            sorttype: 0,
            searchsong: 0,
          },
          operation,
        })
        .catch(() => null),
    ])

    const artists = (Array.isArray(artistRes?.data?.lists) ? artistRes.data.lists : [])
      .map(normalizeKgArtist)
      .filter((x: KgArtistSummary | null): x is KgArtistSummary => Boolean(x))
    const albums = (Array.isArray(albumRes?.data?.lists) ? albumRes.data.lists : [])
      .map(normalizeKgAlbum)
      .filter((x: KgAlbumSummary | null): x is KgAlbumSummary => Boolean(x))

    return { artists, albums }
  }

  async getSearchTips(
    keyword: string,
    operation: OperationContext,
  ): Promise<{
    order: ('songs' | 'artists' | 'albums' | 'playlists')[]
    songs: { name: string; artist: { name: string } }[]
    artists: { name: string }[]
    albums: { name: string; artist: { name: string } }[]
    playlists: { name: string }[]
  }> {
    const kw = keyword.trim()
    if (!kw) return { order: [], songs: [], artists: [], albums: [], playlists: [] }

    const [tipRes, entities] = await Promise.all([
      this.client
        .request<any>({
          path: '/v2/getSearchTip',
          method: 'GET',
          router: 'searchtip.kugou.com',
          params: {
            keyword: kw,
            AlbumTipCount: 5,
            CorrectTipCount: 5,
            MVTipCount: 2,
            MusicTipCount: 8,
            radiotip: 1,
          },
          operation,
        })
        .catch(() => null),
      this.searchArtistsAndAlbums(kw, operation, 4).catch(() => ({ artists: [], albums: [] })),
    ])

    const songs: { name: string; artist: { name: string } }[] = []
    const playlists: { name: string }[] = []
    const seenSongs = new Set<string>()
    const seenPlaylists = new Set<string>()
    const groups = Array.isArray(tipRes?.data) ? tipRes.data : []
    for (const grp of groups) {
      const records = Array.isArray(grp?.RecordDatas) ? grp.RecordDatas : []
      const label = String(grp?.LableName || '').toLowerCase()
      for (const rec of records) {
        const hint = decodeHtmlEntities(rec?.HintInfo ?? '').trim()
        if (!hint) continue
        if (label.includes('歌单') || Number(rec?.IsSpecial) === 1) {
          if (!seenPlaylists.has(hint)) {
            seenPlaylists.add(hint)
            playlists.push({ name: hint })
          }
        } else if (!seenSongs.has(hint)) {
          seenSongs.add(hint)
          const sepIdx = hint.indexOf(' - ')
          if (sepIdx > 0) {
            const artistName = hint.slice(0, sepIdx).trim()
            const songName = hint.slice(sepIdx + 3).trim()
            songs.push({ name: songName || hint, artist: { name: artistName } })
          } else {
            songs.push({ name: hint, artist: { name: '' } })
          }
        }
      }
    }

    const artists = entities.artists.slice(0, 5).map((a) => ({ name: a.name }))
    const albums = entities.albums.slice(0, 5).map((a) => ({
      name: a.title,
      artist: { name: a.artistName || '' },
    }))
    const cappedSongs = songs.slice(0, 8)
    const cappedPlaylists = playlists.slice(0, 4)

    const order = (['songs', 'artists', 'albums', 'playlists'] as const).filter((k) =>
      k === 'songs'
        ? cappedSongs.length > 0
        : k === 'artists'
          ? artists.length > 0
          : k === 'albums'
            ? albums.length > 0
            : cappedPlaylists.length > 0,
    )

    return {
      order,
      songs: cappedSongs,
      artists,
      albums,
      playlists: cappedPlaylists,
    }
  }

  async getHotSearch(
    operation: OperationContext,
  ): Promise<{ keyword: string; reason?: string }[]> {
    const resp = await this.client.request<any>({
      path: '/api/v3/search/hot_tab',
      method: 'GET',
      router: 'msearch.kugou.com',
      params: { navid: 1, plat: 2 },
      operation,
    })

    const out: { keyword: string; reason?: string }[] = []
    const seen = new Set<string>()
    const lists = Array.isArray(resp?.data?.list) ? resp.data.list : []
    for (const tab of lists) {
      const keywords = Array.isArray(tab?.keywords) ? tab.keywords : []
      for (const item of keywords) {
        const kw = decodeHtmlEntities(item?.keyword ?? '').trim()
        if (!kw || seen.has(kw)) continue
        seen.add(kw)
        const reason = decodeHtmlEntities(item?.reason ?? '').trim()
        out.push({ keyword: kw, ...(reason && reason !== kw ? { reason } : {}) })
        if (out.length >= 25) return out
      }
    }
    return out
  }

  async getCharts(operation: OperationContext): Promise<Page<MusicChart>> {
    const resp = await this.client.request<any>({
      path: '/ocean/v6/rank/list',
      method: 'GET',
      params: { plat: 2, withsong: 1, parentid: 0 },
      operation,
      permissionContext: '读取酷狗排行榜列表',
    })

    const rawList = Array.isArray(resp?.data?.info) ? resp.data.info : []
    const charts: MusicChart[] = []
    for (const item of rawList) {
      const rankId = String(item?.rankid ?? '').trim()
      const title = decodeHtmlEntities(item?.rankname ?? '').trim()
      if (!rankId || !title) continue
      const artworkUrl = resolveKgCoverUrl(
        item?.imgurl || item?.album_img_9 || item?.banner_9 || item?.bannerurl,
        480,
      )
      const updateFreq = decodeHtmlEntities(item?.update_frequency ?? '').trim()
      const intro = decodeHtmlEntities(item?.intro ?? '').trim()
      charts.push({
        ref: {
          pluginId: PLUGIN_ID,
          providerId: PROVIDER_ID,
          kind: 'chart',
          id: rankId,
        },
        title,
        subtitle: updateFreq || intro || '酷狗官方榜',
        capabilities: ['music.charts@1'],
        chart: {
          ...(updateFreq ? { updateFrequency: updateFreq } : {}),
          ...(artworkUrl ? { artworkUrl } : {}),
        },
      })
    }
    return {
      items: charts,
      totalEstimate: charts.length,
    }
  }

  async getChartTracks(
    rankId: string,
    cursor: string | undefined,
    operation: OperationContext,
  ): Promise<Page<MusicTrack>> {
    const page = Math.max(1, Number.parseInt(cursor || '1', 10) || 1)
    const pagesize = 50

    const resp = await this.client.request<any>({
      path: '/openapi/kmr/v2/rank/audio',
      method: 'POST',
      headers: { 'kg-tid': '369' },
      data: {
        show_portrait_mv: 1,
        show_type_total: 1,
        filter_original_remarks: 1,
        area_code: 1,
        pagesize,
        rank_cid: 0,
        type: 1,
        page,
        rank_id: Number(rankId) || rankId,
      },
      operation,
      permissionContext: '读取酷狗排行榜曲目',
    })

    const rawSongs = Array.isArray(resp?.data?.songlist) ? resp.data.songlist : []
    const total = Number(resp?.data?.total || rawSongs.length)
    const normalized: NormalizedTrackInfo[] = []
    for (const raw of rawSongs) {
      const t = normalizeKgSong(raw)
      if (t) normalized.push(t)
    }
    await this.enrichTracksFull(normalized, operation)
    const items = normalized.map((t) => toSdkTrackItem(t))
    const hasMore = page * pagesize < total && items.length >= pagesize
    return {
      items,
      ...(total > 0 ? { totalEstimate: total } : {}),
      ...(hasMore ? { nextCursor: String(page + 1) } : {}),
    }
  }

  async getArtistDetail(
    idOrKeyword: string,
    operation: OperationContext,
    songLimit = 30,
  ): Promise<{
    artist: KgArtistSummary
    topTracks: NormalizedTrackInfo[]
    albums: KgAlbumSummary[]
  }> {
    let artistId = idOrKeyword.trim()
    let fallbackArtist: KgArtistSummary | null = null

    if (!/^\d+$/.test(artistId)) {
      const found = await this.searchArtistsAndAlbums(artistId, operation, 3)
      if (found.artists[0]) {
        fallbackArtist = found.artists[0]
        artistId = found.artists[0].id
      }
    }

    if (!/^\d+$/.test(artistId)) {
      // Fallback: search songs by artist name directly
      const searchRes = await this.client.request<any>({
        path: '/v2/search/song',
        method: 'GET',
        router: 'complexsearch.kugou.com',
        params: {
          keyword: idOrKeyword.trim(),
          page: 1,
          pagesize: songLimit,
          platform: 'AndroidFilter',
          iscorrection: 1,
          privilegefilter: 0,
          area_code: 1,
          dopicfull: 1,
        },
        operation,
      })
      const topTracks = (Array.isArray(searchRes?.data?.lists) ? searchRes.data.lists : [])
        .map((r: any) => normalizeKgSong(r))
        .filter((x: NormalizedTrackInfo | null): x is NormalizedTrackInfo => Boolean(x))
      await this.enrichTracksFull(topTracks, operation)
      const firstId = topTracks[0]?.artists?.[0]?.id || idOrKeyword.trim()
      return {
        artist: {
          id: firstId,
          name: idOrKeyword.trim(),
          avatarUrl: topTracks[0]?.artworkUrl || '',
          songCount: topTracks.length,
        },
        topTracks,
        albums: [],
      }
    }

    const clienttime = Math.floor(Date.now() / 1000)
    const mid = this.client.getDevice().mid

    const [detailRes, audiosRes, albumsRes] = await Promise.all([
      this.client
        .request<any>({
          path: '/kmr/v3/author',
          method: 'POST',
          router: 'openapi.kugou.com',
          headers: { 'kg-tid': '36' },
          data: { author_id: Number(artistId) },
          operation,
        })
        .catch(() => null),
      this.client
        .request<any>({
          path: '/kmr/v1/audio_group/author',
          method: 'POST',
          router: 'openapi.kugou.com',
          headers: { 'kg-tid': '220' },
          data: {
            appid: KG_APPID,
            clientver: KG_CLIENTVER,
            mid,
            clienttime,
            key: signParamsKey(clienttime),
            author_id: Number(artistId),
            pagesize: songLimit,
            page: 1,
            sort: 1,
            area_code: 'all',
          },
          operation,
        })
        .catch(() => null),
      this.client
        .request<any>({
          path: '/kmr/v1/author/albums',
          method: 'POST',
          router: 'openapi.kugou.com',
          headers: { 'kg-tid': '36' },
          data: {
            author_id: Number(artistId),
            pagesize: 24,
            page: 1,
            sort: 3,
            category: 1,
            area_code: 'all',
          },
          operation,
        })
        .catch(() => null),
    ])

    const artist =
      normalizeKgArtist(detailRes?.data) ||
      fallbackArtist || {
        id: artistId,
        name: `歌手 ${artistId}`,
        avatarUrl: '',
      }

    const rawSongs = Array.isArray(audiosRes?.data)
      ? audiosRes.data
      : Array.isArray(audiosRes?.data?.songs)
        ? audiosRes.data.songs
        : []
    let topTracks = rawSongs
      .map((r: any) => normalizeKgSong(r))
      .filter((x: NormalizedTrackInfo | null): x is NormalizedTrackInfo => Boolean(x))

    if (topTracks.length === 0 && artist.name && !/^歌手 \d+$/.test(artist.name)) {
      const fallbackSearch = await this.client
        .request<any>({
          path: '/v2/search/song',
          method: 'GET',
          router: 'complexsearch.kugou.com',
          params: {
            keyword: artist.name,
            page: 1,
            pagesize: songLimit,
            platform: 'AndroidFilter',
            iscorrection: 1,
            privilegefilter: 0,
            area_code: 1,
            dopicfull: 1,
          },
          operation,
        })
        .catch(() => null)
      const searched = (Array.isArray(fallbackSearch?.data?.lists) ? fallbackSearch.data.lists : [])
        .map((r: any) => normalizeKgSong(r))
        .filter((x: NormalizedTrackInfo | null): x is NormalizedTrackInfo => Boolean(x))
      const matched = searched.filter((t: NormalizedTrackInfo) =>
        t.artists.some(
          (a) =>
            a.id === artistId ||
            a.name.toLowerCase().includes(artist.name.toLowerCase()) ||
            artist.name.toLowerCase().includes(a.name.toLowerCase()),
        ),
      )
      topTracks = matched.length >= 3 ? matched : searched
    }

    await this.enrichTracksFull(topTracks, operation)

    const rawAlbums = Array.isArray(albumsRes?.data)
      ? albumsRes.data
      : Array.isArray(albumsRes?.data?.info)
        ? albumsRes.data.info
        : []
    const albums = rawAlbums
      .map(normalizeKgAlbum)
      .filter((x: KgAlbumSummary | null): x is KgAlbumSummary => Boolean(x))

    this.client.log('info', '[catalog] 读取歌手主页完成', {
      artistId: artist.id,
      artistName: artist.name,
      topTracks: topTracks.length,
      albums: albums.length,
    })

    return { artist, topTracks, albums }
  }

  async resolveAlbumIdByHash(hashInput: string, operation: OperationContext): Promise<string> {
    const clean = String(hashInput || '').trim().toUpperCase()
    if (!/^[0-9A-F]{32}$/.test(clean)) return ''
    const cached = getCachedTrackByHash(clean)
    if (cached?.albumId && cached.albumId !== '0') return cached.albumId

    const priv = await this.client
      .request<any>({
        path: '/v2/get_res_privilege/lite',
        method: 'POST',
        router: 'media.store.kugou.com',
        data: {
          appid: KG_APPID,
          area_code: 1,
          behavior: 'play',
          clientver: KG_CLIENTVER,
          need_hash_offset: 1,
          relate: 1,
          support_verify: 1,
          resource: [{ type: 'audio', page_id: 0, hash: clean.toLowerCase(), album_id: 0 }],
          qualities: ['128', '320', 'flac', 'high'],
        },
        operation,
      })
      .catch(() => null)
    const item = priv?.data?.[0]
    const aid =
      Number(item?.album_id) > 0
        ? Number(item.album_id)
        : Number(item?.recommend_album_id) > 0
          ? Number(item.recommend_album_id)
          : 0
    return aid > 0 ? String(aid) : ''
  }

  async getAlbumDetail(
    albumId: string,
    operation: OperationContext,
    page = 1,
    pagesize = 60,
    fallbackTrackHash?: string,
  ): Promise<{
    album: KgAlbumSummary
    tracks: NormalizedTrackInfo[]
    total: number
  }> {
    let cleanId = String(albumId || '').trim()
    if ((!cleanId || cleanId === '0') && fallbackTrackHash) {
      cleanId = await this.resolveAlbumIdByHash(fallbackTrackHash, operation)
    }
    if (!cleanId || cleanId === '0') {
      return {
        album: { id: '0', title: '未知专辑', artistName: '未知歌手', artworkUrl: '' },
        tracks: [],
        total: 0,
      }
    }

    // If a non-numeric album title was passed, resolve numeric album_id via album search first
    if (!/^\d+$/.test(cleanId)) {
      const searched = await this.searchArtistsAndAlbums(cleanId, operation, 3).catch(() => ({
        artists: [],
        albums: [],
      }))
      if (searched.albums[0]?.id) {
        cleanId = searched.albums[0].id
      }
    }

    const [detailRes, songsRes] = await Promise.all([
      this.client
        .request<any>({
          path: '/kmr/v2/albums',
          method: 'POST',
          router: 'openapi.kugou.com',
          headers: { 'kg-tid': '255' },
          data: {
            data: [{ album_id: Number(cleanId) || cleanId }],
            is_buy: 0,
            fields:
              'album_id,album_name,publish_date,sizable_cover,intro,language,is_publish,heat,type,quality,authors,exclusive,author_name,trans_param',
          },
          operation,
        })
        .catch(() => null),
      this.client
        .request<any>({
          path: '/v1/album_audio/lite',
          method: 'POST',
          router: 'openapi.kugou.com',
          headers: { 'kg-tid': '255' },
          data: {
            album_id: Number(cleanId) || cleanId,
            is_buy: '',
            page,
            pagesize,
          },
          operation,
        })
        .catch(() => null),
    ])

    const albumNode = Array.isArray(detailRes?.data) ? detailRes?.data[0] : detailRes?.data
    let parsedAlbum = normalizeKgAlbum(albumNode)

    let rawSongs = Array.isArray(songsRes?.data?.songs)
      ? songsRes.data.songs
      : Array.isArray(songsRes?.data)
        ? songsRes.data
        : []
    let usedCdnFallback = false
    let cdnTotal = 0

    // Dual-redundancy fallback via `mobilecdn.kugou.com/api/v3/album/{info,song}` if `openapi` rate-limits (`20028`)
    if (!parsedAlbum || rawSongs.length === 0) {
      const [cdnInfo, cdnSongs] = await Promise.all([
        !parsedAlbum
          ? this.client
              .request<any>({
                baseURL: KG_MOBILECDN_BASE,
                path: '/api/v3/album/info',
                method: 'GET',
                params: { version: 9108, albumid: cleanId, plat: 0 },
                encryptType: 'none',
                clearDefaultParams: true,
                clearDefaultHeaders: true,
                operation,
                timeoutMs: 5000,
              })
              .catch(() => null)
          : Promise.resolve(null),
        rawSongs.length === 0
          ? this.client
              .request<any>({
                baseURL: KG_MOBILECDN_BASE,
                path: '/api/v3/album/song',
                method: 'GET',
                params: {
                  version: 9108,
                  albumid: cleanId,
                  plat: 0,
                  pagesize,
                  area_code: 1,
                  page,
                },
                encryptType: 'none',
                clearDefaultParams: true,
                clearDefaultHeaders: true,
                operation,
                timeoutMs: 5000,
              })
              .catch(() => null)
          : Promise.resolve(null),
      ])

      if (!parsedAlbum && cdnInfo?.data) {
        parsedAlbum = normalizeKgAlbum(cdnInfo.data)
      }
      if (rawSongs.length === 0 && Array.isArray(cdnSongs?.data?.info) && cdnSongs.data.info.length > 0) {
        rawSongs = cdnSongs.data.info
        cdnTotal = Number(cdnSongs?.data?.total || rawSongs.length)
        usedCdnFallback = true
      }
    }

    const album: KgAlbumSummary = parsedAlbum || {
      id: cleanId,
      title: `专辑 ${cleanId}`,
      artistName: '未知歌手',
      artworkUrl: '',
    }

    const tracks = rawSongs
      .map((r: any) =>
        normalizeKgSong({
          ...r,
          album_id: r?.album_id || r?.base?.album_id || album.id,
          album_name: r?.album_name || r?.base?.album_name || album.title,
          author_name:
            r?.author_name ||
            r?.base?.author_name ||
            (album.artistName !== '未知歌手' ? album.artistName : undefined),
          sizable_cover: r?.sizable_cover || r?.trans_param?.union_cover || album.artworkUrl,
        }),
      )
      .filter((x: NormalizedTrackInfo | null): x is NormalizedTrackInfo => Boolean(x))

    await this.enrichTracksFull(tracks, operation)
    if (!album.artworkUrl && tracks[0]?.artworkUrl) {
      album.artworkUrl = tracks[0].artworkUrl
    }

    const total = Number(songsRes?.data?.total || cdnTotal || tracks.length)
    this.client.log('info', '[catalog] 读取专辑详情完成', {
      albumId: album.id,
      albumTitle: album.title,
      tracks: tracks.length,
      total,
      usedCdnFallback,
    })

    return { album, tracks, total }
  }

  /**
   * Resolves `mixsongid` (`album_audio_id`) for a track even when only a 32-hex `hash` was saved!
   */
  async resolveMixSongId(songInput: any, operation: OperationContext): Promise<number> {
    const direct = Number(
      songInput?.mixsongid ??
        songInput?.MixSongID ??
        songInput?.album_audio_id ??
        songInput?.data?.mixsongid ??
        0,
    )
    if (Number.isFinite(direct) && direct > 0) return direct

    const hash = String(
      songInput?.hash ?? songInput?.songmid ?? songInput?.id ?? songInput?.pluginResource?.id ?? '',
    )
      .trim()
      .toUpperCase()
    const cached = getCachedTrackByHash(hash)
    if (cached?.mixsongid) return cached.mixsongid

    if (/^[0-9A-F]{32}$/.test(hash)) {
      const priv = await this.client
        .request<any>({
          path: '/v2/get_res_privilege/lite',
          method: 'POST',
          router: 'media.store.kugou.com',
          data: {
            appid: KG_APPID,
            area_code: 1,
            behavior: 'play',
            clientver: KG_CLIENTVER,
            need_hash_offset: 1,
            relate: 1,
            support_verify: 1,
            resource: [{ type: 'audio', page_id: 0, hash: hash.toLowerCase(), album_id: 0 }],
            qualities: ['128', '320', 'flac', 'high'],
          },
          operation,
        })
        .catch(() => null)
      const mixId = Number(priv?.data?.[0]?.album_audio_id || 0)
      if (mixId > 0) return mixId
    }

    if (/^\d+$/.test(hash)) return Number(hash)
    return 0
  }

  async getComments(
    songInput: any,
    kind: 'hot' | 'latest',
    page = 1,
    limit = 20,
    operation: OperationContext,
  ): Promise<HostCommentPage> {
    const safePage = Math.max(1, Number(page) || 1)
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20))
    const mixsongid = await this.resolveMixSongId(songInput, operation)
    if (!mixsongid) {
      return { source: PROVIDER_ID, comments: [], total: 0, page: safePage, limit: safeLimit, maxPage: 0 }
    }

    const resp = await this.client.request<any>({
      path: '/mcomment/v1/cmtlist',
      method: 'POST',
      params: {
        ver: 6,
        mixsongid,
        need_show_image: 1,
        p: safePage,
        pagesize: safeLimit,
        show_classify: 1,
        show_hotword_list: 1,
        extdata: '0',
        code: 'fc4be23b4e972707f36b8a828a93ba8a',
      },
      operation,
    })

    const rawList =
      kind === 'hot'
        ? Array.isArray(resp?.weight_list) && resp.weight_list.length > 0
          ? resp.weight_list
          : safePage === 1 && Array.isArray(resp?.list)
            ? [...resp.list].sort((a: any, b: any) => Number(b?.like?.likenum || 0) - Number(a?.like?.likenum || 0))
            : []
        : Array.isArray(resp?.list)
          ? resp.list
          : []

    const comments: HostCommentItem[] = rawList.map((c: any) => {
      const images: string[] = Array.isArray(c?.images)
        ? c.images.map((im: any) => resolveKgCoverUrl(im?.url || im, 480)).filter(Boolean)
        : []
      const reply: HostCommentItem['reply'] = []
      if (c?.pcontent && c?.puser) {
        reply.push({
          id: String(c?.pid || `${c?.id}_p`),
          userId: String(c?.puser_id || ''),
          userName: decodeHtmlEntities(c.puser),
          avatar: '',
          text: decodeHtmlEntities(c.pcontent),
        })
      }
      return {
        id: String(c?.id || ''),
        userId: String(c?.user_id || ''),
        userName: decodeHtmlEntities(c?.user_name || '酷狗听友'),
        avatar: resolveKgCoverUrl(c?.user_pic, 165),
        timeStr: String(c?.addtime || ''),
        text: decodeHtmlEntities(c?.content || ''),
        images,
        likedCount: Number(c?.like?.likenum ?? c?.likenum ?? 0) || 0,
        reply,
      }
    })

    const total =
      kind === 'hot'
        ? Number(resp?.weight_total || comments.length)
        : Number(resp?.count || comments.length)
    const maxPage = total > 0 ? Math.ceil(total / safeLimit) : 0

    return {
      source: PROVIDER_ID,
      comments,
      total,
      page: safePage,
      limit: safeLimit,
      maxPage,
    }
  }
}
