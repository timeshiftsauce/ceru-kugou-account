import type {
  ContentEntity,
  MusicPlaylist,
  MusicTrack,
  OperationContext,
  Page,
  PlaylistTrackPage,
  ResourceRef,
} from '@shiqianjiang/ceru-plugin-sdk'
import { KG_APPID, KG_CLIENTVER, PLUGIN_ID, PROVIDER_ID } from '../constants.js'
import { decodeHtmlEntities, resolveKgCoverUrl, signParamsKey } from '../crypto/kugouCrypto.js'
import type { KgPlaylistSummary, NormalizedTrackInfo } from '../types.js'
import type { KgAuthManager } from './auth.js'
import type { KugouCatalogApi } from './catalog.js'
import { KgApiError, type KugouClient } from './client.js'
import {
  normalizeKgPlaylist,
  normalizeKgSong,
  toCategoryEntity,
  toSdkTrackItem,
} from './normalizer.js'

const PLAYLIST_CACHE_TTL_MS = 90_000

interface CachedPlaylistPage {
  summary?: KgPlaylistSummary
  tracks: NormalizedTrackInfo[]
  total: number
  hasMore: boolean
  fetchedAt: number
}

const FALLBACK_CATEGORY_ENTITIES: ContentEntity[] = [
  toCategoryEntity('0', '全部推荐', '精选分类', true),
  toCategoryEntity('11292', 'Hi-Res 专区', '主题专区', true),
  toCategoryEntity('9', '流行', '流派风格', true),
  toCategoryEntity('84', '国语', '语种', true),
  toCategoryEntity('21', '日语', '语种', true),
  toCategoryEntity('20', '英语', '语种', true),
  toCategoryEntity('85', '粤语', '语种', true),
  toCategoryEntity('23', '韩语', '语种', false),
  toCategoryEntity('15', '摇滚', '流派风格', false),
  toCategoryEntity('14', '民谣', '流派风格', false),
  toCategoryEntity('10', '电子', '流派风格', false),
  toCategoryEntity('27', '说唱', '流派风格', false),
  toCategoryEntity('13', '轻音乐', '流派风格', false),
  toCategoryEntity('35', '古风', '流派风格', false),
  toCategoryEntity('30', 'ACG', '主题专区', true),
  toCategoryEntity('780', '治愈', '心情', true),
  toCategoryEntity('57', '安静', '心情', false),
  toCategoryEntity('52', '伤感', '心情', false),
  toCategoryEntity('587', '学习', '场景', true),
  toCategoryEntity('660', '工作', '场景', false),
  toCategoryEntity('1104', '通勤', '场景', false),
  toCategoryEntity('69', '运动', '场景', true),
  toCategoryEntity('77', '助眠', '场景', false),
]

export class KugouPlaylistApi {
  private cachedCategories: { items: ContentEntity[]; fetchedAt: number } | null = null
  private readonly pageCache = new Map<string, CachedPlaylistPage>()
  private readonly inflightPages = new Map<string, Promise<CachedPlaylistPage>>()
  private readonly summaryHints = new Map<string, KgPlaylistSummary>()

  constructor(
    private readonly client: KugouClient,
    private readonly auth: KgAuthManager,
    private readonly catalog: KugouCatalogApi,
  ) {}

  invalidatePlaylistCache(playlistId?: string): void {
    if (!playlistId) {
      this.pageCache.clear()
      return
    }
    for (const key of [...this.pageCache.keys()]) {
      if (key.startsWith(`${playlistId}::`)) {
        this.pageCache.delete(key)
      }
    }
  }

  rememberPlaylistSummary(summary: KgPlaylistSummary): void {
    if (!summary?.id) return
    this.summaryHints.set(summary.id, summary)
    if (summary.globalCollectionId) this.summaryHints.set(summary.globalCollectionId, summary)
    if (summary.listid) this.summaryHints.set(`list_${summary.listid}`, summary)
    if (summary.specialid) this.summaryHints.set(`special_${summary.specialid}`, summary)
  }

  getPlaylistSummaryHint(id: string): KgPlaylistSummary | undefined {
    return this.summaryHints.get(id)
  }

  async getCategories(operation: OperationContext): Promise<Page<ContentEntity>> {
    if (this.cachedCategories && Date.now() - this.cachedCategories.fetchedAt < 30 * 60_000) {
      return {
        items: this.cachedCategories.items,
        totalEstimate: this.cachedCategories.items.length,
      }
    }

    try {
      const resp = await this.client.request<any>({
        path: '/pubsongs/v1/get_tags_by_type',
        method: 'POST',
        data: { tag_type: 'collection', tag_id: 0, source: 3 },
        operation,
      })

      const rawGroups = Array.isArray(resp?.data?.tag_info)
        ? resp.data.tag_info
        : Array.isArray(resp?.data)
          ? resp.data
          : []

      if (rawGroups.length > 0) {
        const items: ContentEntity[] = [
          toCategoryEntity('0', '全部推荐', '精选分类', true),
          toCategoryEntity('11292', 'Hi-Res 专区', '主题专区', true),
        ]
        const seenIds = new Set<string>(['0', '11292'])
        let hotCount = 2
        const hotTitles = new Set(['流行', '国语', '粤语', '英语', '日语', '治愈', '经典', '学习', 'ACG', '运动'])

        for (const grp of rawGroups) {
          const grpTitle = decodeHtmlEntities(grp?.tag_name || grp?.name || '').trim()
          const sons = Array.isArray(grp?.son) ? grp.son : []
          if (!grpTitle || sons.length === 0) continue

          for (const s of sons) {
            const cid = String(s?.tag_id || '').trim()
            const ctitle = decodeHtmlEntities(s?.tag_name || '').trim()
            if (!cid || !ctitle || seenIds.has(cid)) continue
            seenIds.add(cid)
            const isHot = hotCount < 10 && hotTitles.has(ctitle)
            if (isHot) hotCount++
            items.push(toCategoryEntity(cid, ctitle, grpTitle, isHot))
          }
        }

        if (items.length > 5) {
          this.cachedCategories = { items, fetchedAt: Date.now() }
          return { items, totalEstimate: items.length }
        }
      }
    } catch {
      // Fallback to built-in curated category entities
    }

    return {
      items: FALLBACK_CATEGORY_ENTITIES,
      totalEstimate: FALLBACK_CATEGORY_ENTITIES.length,
    }
  }

  async listPlaylists(
    categoryOrId: ResourceRef | string | undefined,
    cursor: string | undefined,
    operation: OperationContext,
    limit = 30,
  ): Promise<Page<MusicPlaylist>> {
    const page = Math.max(1, Number.parseInt(cursor || '1', 10) || 1)
    const pagesize = Math.min(50, Math.max(1, limit || 30))
    const rawCatId =
      typeof categoryOrId === 'string'
        ? categoryOrId
        : categoryOrId && typeof categoryOrId === 'object'
          ? String(categoryOrId.id || '')
          : ''
    const catNum = rawCatId === 'all' ? 0 : Number(rawCatId || 0) || 0
    const nowSecStr = String(Math.floor(Date.now() / 1000))
    const mid = this.client.getDevice().mid

    const resp = await this.client.request<any>({
      path: '/v2/special_recommend',
      method: 'POST',
      router: 'specialrec.service.kugou.com',
      data: {
        appid: KG_APPID,
        mid,
        clientver: KG_CLIENTVER,
        platform: 'android',
        clienttime: nowSecStr,
        userid: 0,
        module_id: 1,
        page,
        pagesize,
        key: signParamsKey(nowSecStr),
        special_recommend: {
          withtag: 1,
          withsong: 0,
          sort: 1,
          ugc: 1,
          is_selected: 0,
          withrecommend: 1,
          area_code: 1,
          categoryid: catNum,
        },
        req_multi: 1,
        retrun_min: 5,
        return_special_falg: 1,
      },
      operation,
      permissionContext: '浏览酷狗歌单分类广场',
    })

    const rawList = Array.isArray(resp?.data?.special_list)
      ? resp.data.special_list
      : Array.isArray(resp?.data?.list)
        ? resp.data.list
        : []

    const items: MusicPlaylist[] = []
    for (const raw of rawList) {
      const pl = normalizeKgPlaylist(raw)
      if (!pl) continue
      this.rememberPlaylistSummary(pl)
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

    const hasMore = items.length >= Math.min(10, pagesize)
    return {
      items,
      ...(hasMore ? { nextCursor: String(page + 1) } : {}),
    }
  }

  /**
   * Resolves a numeric `specialid` (e.g. from `www.kugou.com/yy/special/single/3957557.html`)
   * into a `global_collection_id` if possible, or fetches via `/pubsongs/v2/get_other_list_file_nofilt`.
   */
  private async resolveGlobalCollectionId(
    rawId: string,
    operation: OperationContext,
  ): Promise<{ gid: string; listid?: number }> {
    const trimmed = rawId.trim()
    if (trimmed.startsWith('list_')) {
      const listid = Number(trimmed.slice(5))
      return { gid: trimmed, ...(Number.isFinite(listid) && listid > 0 ? { listid } : {}) }
    }
    if (trimmed.startsWith('collection_')) {
      return { gid: trimmed }
    }
    const specialMatch = trimmed.match(/^(?:special_)?(\d+)$/)
    if (specialMatch) {
      const specialId = specialMatch[1]
      // Check cached hint first
      const hint = this.summaryHints.get(`special_${specialId}`) || this.summaryHints.get(specialId)
      if (hint?.globalCollectionId && hint.globalCollectionId.startsWith('collection_')) {
        return { gid: hint.globalCollectionId, listid: hint.listid }
      }
      // Try mobile H5 JSON detail to map specialid -> global_collection_id
      const h5 = await this.client
        .request<any>({
          baseURL: 'https://m.kugou.com',
          path: `/plist/list/${specialId}`,
          method: 'GET',
          params: { json: 'true' },
          encryptType: 'none',
          clearDefaultParams: true,
          clearDefaultHeaders: true,
          headers: {
            'User-Agent':
              'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
          },
          operation,
        })
        .catch(() => null)
      const h5Gid = String(
        h5?.info?.list?.global_collection_id || h5?.info?.list?.gid || '',
      ).trim()
      if (h5Gid) return { gid: h5Gid }
      return { gid: specialId }
    }
    return { gid: trimmed }
  }

  /**
   * Shared 90s SWR playlist page fetcher used across Host `playlists.get`, Hub 0ms detail view,
   * card hover `playlist.prefetch`, and direct card `playlist.play`.
   */
  async fetchPlaylistPage(
    playlistId: string,
    page = 1,
    pagesize = 60,
    operation: OperationContext,
    options?: { force?: boolean; listid?: number },
  ): Promise<CachedPlaylistPage> {
    const safePage = Math.max(1, Number(page) || 1)
    const safeSize = Math.min(300, Math.max(1, Number(pagesize) || 60))
    const cacheKey = `${playlistId}::${safePage}::${safeSize}`

    if (!options?.force) {
      const hit = this.pageCache.get(cacheKey)
      if (hit && Date.now() - hit.fetchedAt < PLAYLIST_CACHE_TTL_MS) {
        return hit
      }
      const inflight = this.inflightPages.get(cacheKey)
      if (inflight) return inflight
    }

    const task = (async (): Promise<CachedPlaylistPage> => {
      const hint = this.getPlaylistSummaryHint(playlistId)
      const resolved = await this.resolveGlobalCollectionId(playlistId, operation)
      const targetListId =
        options?.listid ?? resolved.listid ?? (hint?.owned ? hint.listid : undefined)

      // Path A: User's own / cloud playlist with `listid` (`/v4/get_list_all_file_v3`)
      if (targetListId) {
        const result = await this.auth.withAuthRetry(operation, async ({ session, credential }) => {
          const resp = await this.client.request<any>({
            path: '/v4/get_list_all_file_v3',
            method: 'POST',
            router: 'cloudlist.service.kugou.com',
            data: {
              listid: Number(targetListId),
              userid: session?.userid || '0',
              type: 0,
              page: safePage,
              pagesize: safeSize,
              area_code: 1,
              allplatform: 1,
              show_cover: 1,
              token: session?.token || '0',
            },
            session,
            credential,
            operation,
            permissionContext: '读取酷狗个人歌单曲目',
          })

          const rawFiles = Array.isArray(resp?.data?.info)
            ? resp.data.info
            : Array.isArray(resp?.data?.songs)
              ? resp.data.songs
              : []
          const total = Number(resp?.data?.count ?? hint?.trackCount ?? rawFiles.length)
          const tracks: NormalizedTrackInfo[] = []
          for (const raw of rawFiles) {
            const t = normalizeKgSong(raw)
            if (t) tracks.push(t)
          }
          await this.catalog.enrichTracksFull(tracks, operation)

          return {
            summary: hint,
            tracks,
            total,
            hasMore: safePage * safeSize < total && tracks.length > 0,
            fetchedAt: Date.now(),
          }
        })

        this.pageCache.set(cacheKey, result)
        return result
      }

      // Path B: Public / `global_collection_id` playlist (`/v3/get_list_info` + `/pubsongs/v2/get_other_list_file_nofilt`)
      const gid = resolved.gid
      if (/^\d+$/.test(gid)) {
        // Fallback mobile H5 JSON for legacy numeric specialid without collection_ GID
        const h5 = await this.client.request<any>({
          baseURL: 'https://m.kugou.com',
          path: `/plist/list/${gid}`,
          method: 'GET',
          params: { json: 'true', page: safePage },
          encryptType: 'none',
          clearDefaultParams: true,
          clearDefaultHeaders: true,
          headers: {
            'User-Agent':
              'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
          },
          operation,
        })
        const infoNode = h5?.info?.list || {}
        const rawSongs = Array.isArray(h5?.list?.list?.info) ? h5.list.list.info : []
        const total = Number(h5?.list?.list?.total || infoNode?.songcount || rawSongs.length)
        const tracks = rawSongs
          .map((r: any) => normalizeKgSong(r))
          .filter((x: NormalizedTrackInfo | null): x is NormalizedTrackInfo => Boolean(x))
        await this.catalog.enrichTracksFull(tracks, operation)
        const summary = normalizeKgPlaylist({ ...infoNode, specialid: Number(gid) }) || hint
        if (summary) this.rememberPlaylistSummary(summary)
        const resObj: CachedPlaylistPage = {
          summary: summary || undefined,
          tracks,
          total,
          hasMore: safePage * 30 < total && tracks.length > 0,
          fetchedAt: Date.now(),
        }
        this.pageCache.set(cacheKey, resObj)
        return resObj
      }

      const [detailRes, tracksRes] = await Promise.all([
        safePage === 1
          ? this.client
              .request<any>({
                path: '/v3/get_list_info',
                method: 'POST',
                router: 'pubsongs.kugou.com',
                data: {
                  data: [{ global_collection_id: gid }],
                  userid: 0,
                  token: '',
                },
                operation,
              })
              .catch(() => null)
          : Promise.resolve(null),
        this.client.request<any>({
          path: '/pubsongs/v2/get_other_list_file_nofilt',
          method: 'GET',
          params: {
            area_code: 1,
            begin_idx: (safePage - 1) * safeSize,
            plat: 1,
            type: 1,
            mode: 1,
            personal_switch: 1,
            extend_fields: 'abtags,hot_cmt,popularization',
            pagesize: safeSize,
            global_collection_id: gid,
          },
          operation,
          permissionContext: '读取酷狗歌单曲目列表',
        }),
      ])

      const detailNode = Array.isArray(detailRes?.data) ? detailRes.data[0] : null
      const summary = (detailNode ? normalizeKgPlaylist(detailNode) : null) || hint
      if (summary) this.rememberPlaylistSummary(summary)

      const rawSongs = Array.isArray(tracksRes?.data?.songs)
        ? tracksRes.data.songs
        : Array.isArray(tracksRes?.data?.info)
          ? tracksRes.data.info
          : []
      const total = Number(
        tracksRes?.data?.count ??
          tracksRes?.data?.total ??
          summary?.trackCount ??
          rawSongs.length,
      )
      const tracks: NormalizedTrackInfo[] = []
      for (const raw of rawSongs) {
        const t = normalizeKgSong(raw)
        if (t) tracks.push(t)
      }
      await this.catalog.enrichTracksFull(tracks, operation)

      const out: CachedPlaylistPage = {
        summary: summary || undefined,
        tracks,
        total,
        hasMore: safePage * safeSize < total && tracks.length > 0,
        fetchedAt: Date.now(),
      }
      this.pageCache.set(cacheKey, out)
      return out
    })().finally(() => {
      this.inflightPages.delete(cacheKey)
    })

    this.inflightPages.set(cacheKey, task)
    return task
  }

  async getPlaylistContentPage(
    playlistId: string,
    cursor: string | undefined,
    operation: OperationContext,
  ): Promise<PlaylistTrackPage> {
    const page = Math.max(1, Number.parseInt(cursor || '1', 10) || 1)
    const res = await this.fetchPlaylistPage(playlistId, page, 60, operation)
    const items = res.tracks.map((t) => toSdkTrackItem(t))
    return {
      items,
      ...(res.total > 0 ? { totalEstimate: res.total } : {}),
      ...(res.hasMore ? { nextCursor: String(page + 1) } : {}),
      ...(res.summary
        ? {
            name: res.summary.name,
            playlist: {
              author: res.summary.author,
              trackCount: res.summary.trackCount || res.total,
              description: res.summary.description,
              ...(res.summary.artworkUrl
                ? { artworkUrl: resolveKgCoverUrl(res.summary.artworkUrl, 480) }
                : {}),
            },
          }
        : {}),
    }
  }

  /**
   * Parses user-pasted KuGou playlist URLs, share text, short links (`t1.kugou.com` / `t.kugou.com`),
   * `collection_...` global IDs, or numeric `specialid`s.
   */
  async parsePlaylistInput(rawInput: string, operation: OperationContext): Promise<string> {
    const text = rawInput.trim()
    if (!text) {
      throw new KgApiError('INVALID_INPUT', '请输入酷狗歌单链接、分享文本或歌单 ID')
    }

    const directGid = text.match(/\b(collection_\d+_\d+_\d+_\d+)\b/i)
    if (directGid) return directGid[1]

    const listMatch = text.match(/^list_(\d+)$/i)
    if (listMatch) return `list_${listMatch[1]}`

    if (/^\d{4,15}$/.test(text)) {
      return text
    }

    const urlMatch = text.match(/https?:\/\/[^\s"'<>]+/i)
    if (urlMatch) {
      const urlStr = urlMatch[0]
      const gidInUrl = urlStr.match(/(?:global_collection_id|global_specialid|gid)=(collection_[0-9_]+)/i)
      if (gidInUrl) return gidInUrl[1]

      const specialInUrl =
        urlStr.match(/\/special\/single\/(\d+)/i) ||
        urlStr.match(/\/plist\/list\/(\d+)/i) ||
        urlStr.match(/[?&]specialid=(\d+)/i)
      if (specialInUrl && Number(specialInUrl[1]) > 0) {
        return specialInUrl[1]
      }

      // Resolve short link (`t1.kugou.com` / `t.kugou.com` / `m.kugou.com/share`) HTML payload
      if (/(?:t1?\.kugou\.com|kugou\.com)/i.test(urlStr)) {
        const html = await this.client
          .request<string>({
            baseURL: new URL(urlStr).origin,
            path: new URL(urlStr).pathname + new URL(urlStr).search,
            method: 'GET',
            encryptType: 'none',
            clearDefaultParams: true,
            clearDefaultHeaders: true,
            responseMode: 'text',
            operation,
          })
          .catch(() => '')

        const htmlGid = html.match(/\b(collection_\d+_\d+_\d+_\d+)\b/i)
        if (htmlGid) return htmlGid[1]

        const htmlSpecial =
          html.match(/"specialid"\s*:\s*"?(\d{4,15})"?/i) ||
          html.match(/special\/single\/(\d{4,15})/i)
        if (htmlSpecial && Number(htmlSpecial[1]) > 0) {
          return htmlSpecial[1]
        }
      }
    }

    throw new KgApiError(
      'INVALID_INPUT',
      '未能识别有效的酷狗歌单链接或 ID（支持 collection_... 全局 ID、网页歌单链接或分享链接）',
    )
  }

  async importPlaylistFull(
    rawInput: string,
    operation: OperationContext,
  ): Promise<{
    id: string
    name: string
    description?: string
    artworkUrl?: string
    tracks: MusicTrack[]
  }> {
    const parsedId = await this.parsePlaylistInput(rawInput, operation)
    const allTracks: NormalizedTrackInfo[] = []
    const seen = new Set<string>()
    let summary: KgPlaylistSummary | undefined
    let page = 1
    const maxPages = 20

    while (page <= maxPages) {
      if (operation.signal?.aborted) throw new KgApiError('CANCELLED', '导入已取消')
      const res = await this.fetchPlaylistPage(parsedId, page, 100, operation)
      if (!summary && res.summary) summary = res.summary
      for (const t of res.tracks) {
        if (!seen.has(t.hash)) {
          seen.add(t.hash)
          allTracks.push(t)
        }
      }
      if (!res.hasMore || res.tracks.length === 0) break
      page++
    }

    if (allTracks.length === 0) {
      throw new KgApiError('NOT_FOUND', '该酷狗歌单为空或需要登录对应账号后访问')
    }

    return {
      id: summary?.globalCollectionId || parsedId,
      name: summary?.name || `酷狗歌单 ${parsedId}`,
      ...(summary?.description ? { description: summary.description } : {}),
      ...(summary?.artworkUrl ? { artworkUrl: summary.artworkUrl } : {}),
      tracks: allTracks.map((t) => toSdkTrackItem(t)),
    }
  }
}
