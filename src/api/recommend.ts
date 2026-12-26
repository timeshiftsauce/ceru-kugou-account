import type { OperationContext } from '@shiqianjiang/ceru-plugin-sdk'
import { KG_APPID, KG_CLIENTVER, KG_RELATED_BASE } from '../constants.js'
import {
  buildFmUInfo,
  signParamsKey,
  signatureAndroidParams,
} from '../crypto/kugouCrypto.js'
import type { KgPlaylistSummary, NormalizedTrackInfo } from '../types.js'
import type { KgAuthManager } from './auth.js'
import type { KugouCatalogApi } from './catalog.js'
import { KgApiError, type KugouClient } from './client.js'
import { normalizeKgPlaylist, normalizeKgSong } from './normalizer.js'
import type { KugouPlaylistApi } from './playlist.js'

export class KugouRecommendService {
  private radarCardIndex = 0
  private cachedDaily: { userid: string; tracks: NormalizedTrackInfo[]; fetchedAt: number } | null = null
  private cachedRadar: { tracks: NormalizedTrackInfo[]; fetchedAt: number } | null = null
  private readonly cachedNewSongs = new Map<number, { tracks: NormalizedTrackInfo[]; fetchedAt: number }>()

  constructor(
    private readonly client: KugouClient,
    private readonly auth: KgAuthManager,
    private readonly catalog: KugouCatalogApi,
    private readonly playlistApi: KugouPlaylistApi,
  ) {}

  invalidate(): void {
    this.cachedDaily = null
    this.cachedRadar = null
    this.cachedNewSongs.clear()
  }

  async fetchDailyRecommend(
    operation: OperationContext,
    force = false,
  ): Promise<NormalizedTrackInfo[]> {
    const active = await this.auth.getActiveSession()
    if (!active) return []

    if (
      !force &&
      this.cachedDaily &&
      this.cachedDaily.userid === active.userid &&
      Date.now() - this.cachedDaily.fetchedAt < 10 * 60_000
    ) {
      return this.cachedDaily.tracks
    }

    return this.auth.withAuthRetry(operation, async ({ session, credential }) => {
      if (!session) return []
      const resp = await this.client.request<any>({
        path: '/everyday_song_recommend',
        method: 'POST',
        router: 'everydayrec.service.kugou.com',
        params: { platform: 'android' },
        data: {
          platform: 'android',
          userid: session.userid,
        },
        session,
        credential,
        operation,
        permissionContext: '获取酷狗每日推荐歌曲',
      })

      const rawList = Array.isArray(resp?.data?.song_list)
        ? resp.data.song_list
        : Array.isArray(resp?.data?.lists)
          ? resp.data.lists
          : []
      const tracks: NormalizedTrackInfo[] = []
      for (const raw of rawList) {
        const t = normalizeKgSong(raw)
        if (t) tracks.push(t)
      }
      await this.catalog.enrichMissingTrackCovers(tracks, operation)
      if (tracks.length > 0) {
        this.cachedDaily = { userid: session.userid, tracks, fetchedAt: Date.now() }
      }
      return tracks
    })
  }

  async fetchStyleRadar(
    operation: OperationContext,
    force = false,
  ): Promise<NormalizedTrackInfo[]> {
    if (!force && this.cachedRadar && Date.now() - this.cachedRadar.fetchedAt < 5 * 60_000) {
      return this.cachedRadar.tracks
    }

    const cardIds = [1, 3, 4, 2]
    const cardId = cardIds[this.radarCardIndex % cardIds.length]
    this.radarCardIndex++

    const tracks = await this.auth.withAuthRetry(operation, async ({ session, credential }) => {
      const nowMs = Date.now()
      const mid = this.client.getDevice().mid
      const fakem = '60f7ebf1f812edbac3c63a7310001701760f'

      const [cardRes, styleRes] = await Promise.all([
        this.client
          .request<any>({
            path: '/singlecardrec.service/v1/single_card_recommend',
            method: 'POST',
            params: { card_id: cardId, fakem, area_code: 1, platform: 'ios' },
            data: {
              appid: KG_APPID,
              clientver: KG_CLIENTVER,
              platform: 'android',
              clienttime: nowMs,
              userid: session ? Number(session.userid) : 0,
              key: signParamsKey(nowMs),
              fakem,
              area_code: 1,
              mid,
              uuid: '-',
              client_playlist: [],
              u_info: session ? buildFmUInfo(session.token) : 'a0c35cd40af564444b5584c2754dedec',
            },
            session,
            credential,
            operation,
          })
          .catch((err) => {
            if (err instanceof KgApiError && (err.code === 'AUTH_EXPIRED' || err.code === 'PERMISSION_DENIED')) {
              throw err
            }
            return null
          }),
        session && force
          ? this.client
              .request<any>({
                path: '/everydayrec.service/everyday_style_recommend',
                method: 'POST',
                params: { tagids: '' },
                data: { platform: 'android' },
                session,
                credential,
                operation,
              })
              .catch(() => null)
          : Promise.resolve(null),
      ])

      const combinedRaw = [
        ...(Array.isArray(styleRes?.data?.song_list) ? styleRes.data.song_list : []),
        ...(Array.isArray(cardRes?.data?.song_list) ? cardRes.data.song_list : []),
        ...(Array.isArray(cardRes?.data?.lists) ? cardRes.data.lists : []),
      ]

      const seen = new Set<string>()
      const out: NormalizedTrackInfo[] = []
      for (const raw of combinedRaw) {
        const t = normalizeKgSong(raw)
        if (t && !seen.has(t.hash)) {
          seen.add(t.hash)
          out.push(t)
        }
      }
      await this.catalog.enrichMissingTrackCovers(out, operation)
      return out
    })

    if (tracks.length > 0) {
      this.cachedRadar = { tracks, fetchedAt: Date.now() }
    }
    return tracks
  }

  async fetchNewSongs(
    areaRankId = 0,
    operation: OperationContext,
    limit = 20,
    force = false,
  ): Promise<NormalizedTrackInfo[]> {
    const hit = this.cachedNewSongs.get(areaRankId)
    if (!force && hit && Date.now() - hit.fetchedAt < 10 * 60_000) {
      return hit.tracks.slice(0, limit)
    }

    const resp = await this.client.request<any>({
      path: '/musicadservice/container/v1/newsong_publish',
      method: 'POST',
      data: {
        show_video: 1,
        filter_original_remarks: 1,
        user_id: 0,
        page: 1,
        pagesize: Math.max(limit, 30),
        rank_id: areaRankId,
        area_code: '1',
      },
      operation,
    })

    const rawList = Array.isArray(resp?.data) ? resp.data : []
    const tracks: NormalizedTrackInfo[] = []
    for (const raw of rawList) {
      const t = normalizeKgSong(raw)
      if (t) tracks.push(t)
    }
    await this.catalog.enrichMissingTrackCovers(tracks, operation)
    if (tracks.length > 0) {
      this.cachedNewSongs.set(areaRankId, { tracks, fetchedAt: Date.now() })
    }
    return tracks.slice(0, limit)
  }

  async fetchRecommendedPlaylists(
    operation: OperationContext,
    limit = 12,
  ): Promise<KgPlaylistSummary[]> {
    const nowSecStr = String(Math.floor(Date.now() / 1000))
    const mid = this.client.getDevice().mid

    const resp = await this.client
      .request<any>({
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
          page: 1,
          pagesize: limit,
          key: signParamsKey(nowSecStr),
          special_recommend: {
            withtag: 1,
            withsong: 0,
            sort: 1,
            ugc: 1,
            is_selected: 0,
            withrecommend: 1,
            area_code: 1,
            categoryid: 0,
          },
          req_multi: 1,
          retrun_min: 5,
          return_special_falg: 1,
        },
        operation,
      })
      .catch(() => null)

    const rawList = Array.isArray(resp?.data?.special_list) ? resp.data.special_list : []
    const out: KgPlaylistSummary[] = []
    for (const raw of rawList) {
      const pl = normalizeKgPlaylist(raw)
      if (pl) {
        this.playlistApi.rememberPlaylistSummary(pl)
        out.push(pl)
      }
      if (out.length >= limit) break
    }
    return out
  }

  /**
   * Fetches a batch of KuGou Personal FM tracks (`/v2/personal_recommend`, `persnfm.service.kugou.com`),
   * gracefully falling back to `single_card_recommend` when in guest mode.
   */
  async fetchPersonalFmBatch(
    mode: 'normal' | 'ai',
    operation: OperationContext,
  ): Promise<NormalizedTrackInfo[]> {
    const fmTracks = await this.auth.withAuthRetry(operation, async ({ session, credential }) => {
      const nowMs = Date.now()
      const mid = this.client.getDevice().mid
      const payload: Record<string, unknown> = {
        appid: KG_APPID,
        clienttime: nowMs,
        mid,
        action: 'play',
        recommend_source_locked: 0,
        song_pool_id: mode === 'ai' ? 1 : 0,
        callerid: 0,
        m_type: 1,
        platform: 'android',
        area_code: 1,
        remain_songcnt: 0,
        clientver: KG_CLIENTVER,
        is_overplay: 0,
        mode: mode === 'ai' ? 'ai' : 'normal',
        fakem: 'ca981cfc583a4c37f28d2d49000013c16a0a',
        key: signParamsKey(nowMs),
      }
      if (session) {
        payload.userid = Number(session.userid)
        payload.kguid = Number(session.userid)
        payload.token = session.token
        payload.vip_type = session.vipType || 0
        payload.u_info = buildFmUInfo(session.token)
      }

      const resp = await this.client
        .request<any>({
          path: '/v2/personal_recommend',
          method: 'POST',
          router: 'persnfm.service.kugou.com',
          data: payload,
          session,
          credential,
          operation,
          permissionContext: '获取酷狗私人 FM 推荐曲目',
        })
        .catch((err) => {
          if (err instanceof KgApiError && (err.code === 'AUTH_EXPIRED' || err.code === 'PERMISSION_DENIED')) {
            throw err
          }
          return null
        })

      const rawSongs = Array.isArray(resp?.data?.song_list)
        ? resp.data.song_list
        : Array.isArray(resp?.data?.songs)
          ? resp.data.songs
          : Array.isArray(resp?.data)
            ? resp.data
            : []
      const out: NormalizedTrackInfo[] = []
      for (const raw of rawSongs) {
        const t = normalizeKgSong(raw)
        if (t) out.push(t)
      }
      if (out.length > 0) {
        await this.catalog.enrichMissingTrackCovers(out, operation)
        return out
      }
      return []
    })

    if (fmTracks.length > 0) return fmTracks
    return this.fetchStyleRadar(operation, true)
  }

  /**
   * Fetches similar songs for a seed track (`listkmrp3cdnretry.kugou.com/v3/album_audio/related`)
   * for「以这首歌开始漫游」. Automatically resolves `mixsongid` from `hash` if needed!
   */
  async fetchSimilarRoamBatch(
    seedInput: any,
    page: number,
    operation: OperationContext,
  ): Promise<NormalizedTrackInfo[]> {
    const mixsongid = await this.catalog.resolveMixSongId(seedInput, operation)
    if (mixsongid > 0) {
      const paramsMap: Record<string, unknown> = {
        album_audio_id: mixsongid,
        appid: 1005,
        area_code: 1,
        clientver: 12329,
        page: Math.max(1, page),
        pagesize: 25,
        show_input: 1,
        show_type: 0,
        sort: 1,
        type: 0,
        version: 1,
      }
      paramsMap.signature = signatureAndroidParams(paramsMap)

      const resp = await this.client
        .request<any>({
          baseURL: KG_RELATED_BASE,
          path: '/v3/album_audio/related',
          method: 'GET',
          params: paramsMap,
          encryptType: 'none',
          clearDefaultParams: true,
          operation,
        })
        .catch(() => null)

      const rawList = Array.isArray(resp?.data?.lists)
        ? resp.data.lists
        : Array.isArray(resp?.data)
          ? resp.data
          : []
      const out: NormalizedTrackInfo[] = []
      for (const raw of rawList) {
        const t = normalizeKgSong(raw)
        if (t) out.push(t)
      }
      if (out.length > 0) {
        await this.catalog.enrichMissingTrackCovers(out, operation)
        return out
      }
    }

    // Fallback to Personal FM / Style Radar if related list is exhausted
    return this.fetchPersonalFmBatch('normal', operation)
  }
}
