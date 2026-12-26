import type {
  JsonValue,
  MusicTrack,
  OperationContext,
  Page,
  PluginContext,
} from '@shiqianjiang/ceru-plugin-sdk'
import {
  KG_CONCEPT_APPID,
  KG_CONCEPT_CLIENTVER,
  KG_CONCEPT_SALT,
  KG_GRADE_CLIENTVER,
  KG_LISTEN_BASE,
  PROVIDER_ID,
} from '../constants.js'
import {
  md5Hex,
  rsaRawEncryptHex,
  signatureAndroidParams,
} from '../crypto/kugouCrypto.js'
import type {
  KgListeningChartBar,
  KgListeningReportState,
  KgScrobbleStatus,
  NormalizedTrackInfo,
  PluginRuntimeSettings,
} from '../types.js'
import type { KgAuthManager } from './auth.js'
import type { KugouCatalogApi } from './catalog.js'
import { KgApiError, type KugouClient } from './client.js'
import {
  getCachedTrackByHash,
  normalizeKgSong,
  toHubTrack,
  toSdkTrackItem,
} from './normalizer.js'

const STORAGE_RECENT_KEY = 'kg.recentTracks.v1'
const STORAGE_DAILY_SEC_KEY = 'kg.dailyListenSec.v1'
const MAX_LOCAL_RECENT = 60

interface ActivePlaySession {
  trackKey: string
  hash: string
  mixsongid: number
  title: string
  artist: string
  artworkUrl: string
  durationMs: number
  lastPositionMs: number
  accumulatedMs: number
  reportedMs: number
  playing: boolean
  lastTickAt: number
}

export class KugouListeningService {
  private loaded = false
  private localRecent: NormalizedTrackInfo[] = []
  private todayDateKey = ''
  private todayReportedSeconds = 0
  private activePlay: ActivePlaySession | null = null
  private scrobbleStatus: KgScrobbleStatus = {
    enabled: true,
    sessionReportedCount: 0,
    sessionReportedSeconds: 0,
  }

  constructor(
    private readonly ctx: PluginContext,
    private readonly client: KugouClient,
    private readonly auth: KgAuthManager,
    private readonly catalog: KugouCatalogApi,
    private readonly getSettings: () => PluginRuntimeSettings,
  ) {}

  private currentDateKey(): string {
    const d = new Date()
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    this.todayDateKey = this.currentDateKey()
    try {
      const savedRecent = (await this.ctx.storage.get(STORAGE_RECENT_KEY)) as {
        tracks?: NormalizedTrackInfo[]
      } | null
      if (Array.isArray(savedRecent?.tracks)) {
        this.localRecent = savedRecent.tracks.slice(0, MAX_LOCAL_RECENT)
      }
      const savedDaily = (await this.ctx.storage.get(STORAGE_DAILY_SEC_KEY)) as {
        date?: string
        seconds?: number
      } | null
      if (savedDaily?.date === this.todayDateKey && Number(savedDaily?.seconds) > 0) {
        this.todayReportedSeconds = Number(savedDaily.seconds)
      }
    } catch {
      // Ignore storage errors
    }
  }

  getScrobbleStatus(): KgScrobbleStatus {
    return {
      ...this.scrobbleStatus,
      enabled: this.getSettings().syncListeningHistory,
    }
  }

  getLocalRecentTracks(): NormalizedTrackInfo[] {
    return [...this.localRecent]
  }

  private async recordLocalRecent(track: NormalizedTrackInfo): Promise<void> {
    await this.ensureLoaded()
    this.localRecent = [
      track,
      ...this.localRecent.filter((t) => t.hash.toUpperCase() !== track.hash.toUpperCase()),
    ].slice(0, MAX_LOCAL_RECENT)
    await this.ctx.storage
      .set(STORAGE_RECENT_KEY, { tracks: this.localRecent } as unknown as JsonValue)
      .catch(() => {})
  }

  private async addDailySeconds(deltaSec: number): Promise<void> {
    const today = this.currentDateKey()
    if (this.todayDateKey !== today) {
      this.todayDateKey = today
      this.todayReportedSeconds = 0
    }
    this.todayReportedSeconds += Math.max(0, deltaSec)
    await this.ctx.storage
      .set(STORAGE_DAILY_SEC_KEY, {
        date: this.todayDateKey,
        seconds: this.todayReportedSeconds,
      } as unknown as JsonValue)
      .catch(() => {})
  }

  private extractPlayerTrack(track: any): {
    hash: string
    mixsongid: number
    title: string
    artist: string
    artworkUrl: string
    durationMs: number
  } | null {
    if (!track) return null
    const ref = track.ref || track.pluginResource || {}
    const providerId = String(ref.providerId || track.source || '').trim()
    if (providerId !== PROVIDER_ID) return null

    const rawId = String(ref.id || track.songmid || track.hash || track.id || '')
      .trim()
      .toUpperCase()
    if (!rawId) return null

    const cached = getCachedTrackByHash(rawId)
    const hash = /^[0-9A-F]{32}$/.test(rawId) ? rawId : cached?.hash || ''
    const mixsongid = Number(track.mixsongid ?? cached?.mixsongid ?? (/^\d+$/.test(rawId) ? rawId : 0)) || 0
    const title = String(track.title || track.name || cached?.title || '未知歌曲').trim()
    const artist = String(
      track.subtitle ||
        track.singer ||
        (Array.isArray(track.metadata?.artists) ? track.metadata.artists.join('、') : '') ||
        (cached ? cached.artists.map((a) => a.name).join('、') : ''),
    ).trim()
    const artworkUrl = String(track.metadata?.artworkUrl || track.img || cached?.artworkUrl || '').trim()
    const durationMs = Number(track.metadata?.durationMs || track.durationMs || cached?.durationMs || 0)

    return { hash, mixsongid, title, artist, artworkUrl, durationMs }
  }

  async onPlayerStateChanged(
    state: {
      playing?: boolean
      positionMs?: number
      durationMs?: number
      track?: any
    },
    operation: OperationContext,
  ): Promise<void> {
    await this.ensureLoaded()
    const info = this.extractPlayerTrack(state?.track)
    const now = Date.now()
    const posMs = Math.max(0, Number(state?.positionMs || 0))
    const durMs = Math.max(0, Number(state?.durationMs || info?.durationMs || 0))
    const isPlaying = Boolean(state?.playing)

    // Flush previous track if switched away
    const nextKey = info ? `${info.hash}:${info.mixsongid}:${info.title}` : ''
    if (this.activePlay && this.activePlay.trackKey !== nextKey) {
      const prev = this.activePlay
      this.activePlay = null
      await this.flushScrobbleCheckpoint(prev, operation, 'switch')
    }

    if (!info) return

    // Save to local recent immediately when a `kg` track begins playing
    const cachedNorm =
      (info.hash ? getCachedTrackByHash(info.hash) : undefined) ||
      ({
        hash: info.hash || `MIX_${info.mixsongid}`,
        mixsongid: info.mixsongid,
        audioId: 0,
        title: info.title,
        artists: [{ id: '', name: info.artist || '未知歌手' }],
        albumId: '',
        albumTitle: '',
        durationMs: durMs,
        artworkUrl: info.artworkUrl,
        payType: 0,
        vip: false,
        qualities: ['128k'],
        qualitySizes: {},
      } satisfies NormalizedTrackInfo)
    if (isPlaying && (!this.activePlay || this.activePlay.accumulatedMs === 0)) {
      void this.recordLocalRecent(cachedNorm)
    }

    if (!this.activePlay) {
      this.activePlay = {
        trackKey: nextKey,
        hash: info.hash,
        mixsongid: info.mixsongid,
        title: info.title,
        artist: info.artist,
        artworkUrl: info.artworkUrl,
        durationMs: durMs,
        lastPositionMs: posMs,
        accumulatedMs: 0,
        reportedMs: 0,
        playing: isPlaying,
        lastTickAt: now,
      }
      return
    }

    const cur = this.activePlay
    const posDelta = posMs - cur.lastPositionMs
    const wallDelta = now - cur.lastTickAt
    if (posDelta > 0 && posDelta <= Math.max(wallDelta * 2 + 3000, 15_000)) {
      cur.accumulatedMs += posDelta
    } else if (cur.playing && wallDelta > 0 && wallDelta <= 10_000 && posDelta >= -1000) {
      cur.accumulatedMs += wallDelta
    }
    cur.lastPositionMs = posMs
    cur.durationMs = durMs || cur.durationMs
    cur.lastTickAt = now

    const wasPlaying = cur.playing
    cur.playing = isPlaying

    // Checkpoint flush on pause when >= 10s unreported
    if (wasPlaying && !isPlaying && cur.accumulatedMs - cur.reportedMs >= 10_000) {
      await this.flushScrobbleCheckpoint(cur, operation, 'pause')
    }
  }

  async onTrackFinished(
    payload: { track?: any; playedMs?: number; durationMs?: number },
    operation: OperationContext,
  ): Promise<void> {
    await this.ensureLoaded()
    const info = this.extractPlayerTrack(payload?.track)
    const active = this.activePlay
    if (active && (!info || active.hash === info.hash || active.title === info.title)) {
      this.activePlay = null
      if (Number(payload?.playedMs) > active.accumulatedMs) {
        active.accumulatedMs = Number(payload.playedMs)
      }
      await this.flushScrobbleCheckpoint(active, operation, 'finish')
      return
    }
    if (info && Number(payload?.playedMs || 0) >= 5000) {
      await this.flushScrobbleCheckpoint(
        {
          trackKey: `${info.hash}:${info.mixsongid}`,
          hash: info.hash,
          mixsongid: info.mixsongid,
          title: info.title,
          artist: info.artist,
          artworkUrl: info.artworkUrl,
          durationMs: Number(payload?.durationMs || info.durationMs || 0),
          lastPositionMs: Number(payload?.playedMs || 0),
          accumulatedMs: Number(payload?.playedMs || 0),
          reportedMs: 0,
          playing: false,
          lastTickAt: Date.now(),
        },
        operation,
        'finish',
      )
    }
  }

  private async flushScrobbleCheckpoint(
    play: ActivePlaySession,
    operation: OperationContext,
    trigger: 'pause' | 'switch' | 'finish',
  ): Promise<void> {
    if (!this.getSettings().syncListeningHistory) return
    const deltaMs = play.accumulatedMs - play.reportedMs
    const deltaSec = Math.floor(deltaMs / 1000)
    if (deltaSec < 5) return

    play.reportedMs += deltaSec * 1000
    await this.addDailySeconds(deltaSec)

    const session = await this.auth.getActiveSession()
    if (!session) return

    try {
      let mixsongid = play.mixsongid
      if (!mixsongid && play.hash) {
        mixsongid = await this.catalog.resolveMixSongId({ hash: play.hash }, operation).catch(() => 0)
      }

      await this.auth.withAuthRetry(operation, async ({ session: sess, credential }) => {
        if (!sess) return
        const nowSec = Math.floor(Date.now() / 1000)
        const device = this.client.getDevice()

        // 1. Report cloud play history (`/playhistory/v1/upload_songs` + Concept `/playhistory/youth/v1/upload_songs`)
        if (mixsongid > 0) {
          const youthData = {
            songs: [{ mxid: mixsongid, ot: nowSec, pc: 1, op: 1 }],
            userid: Number(sess.userid),
            token: sess.token,
            type: 1,
          }
          const youthQuery: Record<string, unknown> = {
            dfid: device.dfid || '-',
            appid: KG_CONCEPT_APPID,
            mid: device.mid,
            clientver: KG_CONCEPT_CLIENTVER,
            clienttime: nowSec,
            uuid: '-',
          }
          youthQuery.signature = signatureAndroidParams(youthQuery, JSON.stringify(youthData), true)

          await Promise.all([
            this.client
              .request<any>({
                path: '/playhistory/v1/upload_songs',
                method: 'POST',
                params: { plat: 3 },
                data: {
                  songs: [{ mxid: mixsongid, op: 1, ot: nowSec, pc: 1 }],
                  token: sess.token,
                  userid: sess.userid,
                },
                session: sess,
                credential,
                operation,
                silentPermission: true,
              })
              .catch(() => null),
            this.client
              .request<any>({
                path: '/playhistory/youth/v1/upload_songs',
                method: 'POST',
                params: youthQuery,
                data: youthData,
                encryptType: 'none',
                clearDefaultParams: true,
                headers: {
                  'User-Agent': `Android16-1070-${KG_CONCEPT_CLIENTVER}-130-0-HistoryCloudUploadSongsProtocol`,
                  'Content-Type': 'application/json; charset=utf-8',
                },
                session: sess,
                credential,
                operation,
                silentPermission: true,
              })
              .catch(() => null),
          ])
        }

        // 2. Sync incremental listening seconds (`diff_sec`) to KuGou's official listening grade server (`/v2/get_grade_info`)
        let baseSec = this.scrobbleStatus.serverBaseDurationSec
        if (baseSec === undefined) {
          const gradeInfo = await this.queryOrReportGradeInfo(sess, credential, operation)
          if (gradeInfo) {
            baseSec = gradeInfo.durationSec
            this.scrobbleStatus.serverBaseDurationSec = gradeInfo.durationSec
            this.scrobbleStatus.serverGradeLevel = gradeInfo.level
          }
        }
        if (baseSec !== undefined && baseSec >= 0) {
          const updatedGrade = await this.queryOrReportGradeInfo(sess, credential, operation, {
            d_sec: baseSec,
            diff_sec: deltaSec,
          })
          this.scrobbleStatus.serverBaseDurationSec =
            updatedGrade && updatedGrade.durationSec >= baseSec
              ? updatedGrade.durationSec
              : baseSec + deltaSec
          if (updatedGrade?.level) {
            this.scrobbleStatus.serverGradeLevel = updatedGrade.level
          }
        }
      })

      this.scrobbleStatus = {
        ...this.scrobbleStatus,
        enabled: true,
        sessionReportedCount: this.scrobbleStatus.sessionReportedCount + 1,
        sessionReportedSeconds: this.scrobbleStatus.sessionReportedSeconds + deltaSec,
        lastTrackTitle: play.title,
        lastTrackSeconds: deltaSec,
        lastReportedAt: Date.now(),
        lastError: undefined,
      }
      this.client.log('info', '[scrobble] 已向酷狗云端同步听歌记录与时长', {
        title: play.title,
        mixsongid,
        deltaSec,
        trigger,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.scrobbleStatus.lastError = msg
      this.client.log('warn', '[scrobble] 同步酷狗听歌时长异常', {
        title: play.title,
        deltaSec,
        message: msg,
      })
    }
  }

  /**
   * Queries or increments KuGou official listening grade duration (`/v2/get_grade_info`, `userinfo.user.kugou.com`).
   */
  private async queryOrReportGradeInfo(
    session: any,
    credential: any,
    operation: OperationContext,
    reportDelta?: { d_sec: number; diff_sec: number },
  ): Promise<{ level: number; durationSec: number; nextDurationSec: number } | null> {
    const device = this.client.getDevice()
    const clienttime = Math.floor(Date.now() / 1000)
    const userid = Number(session.userid)
    const key = md5Hex(`3116${KG_CONCEPT_SALT}${KG_GRADE_CLIENTVER}${clienttime}`)

    const dataMap: Record<string, unknown> = {
      mid: device.mid,
      type: 1,
      uuid: device.guid,
      userid,
      appid: '3116',
      clientver: KG_GRADE_CLIENTVER,
      clienttime,
      key,
    }

    if (reportDelta) {
      const d_sec = Math.max(0, Math.floor(reportDelta.d_sec))
      const diff_sec = Math.max(1, Math.floor(reportDelta.diff_sec))
      const checkMd5 = md5Hex(`${d_sec}${diff_sec}00`)
      dataMap.p = rsaRawEncryptHex({ token: session.token, md5: checkMd5 }, true).toUpperCase()
      dataMap.d_sec = d_sec
      dataMap.diff_sec = diff_sec
      dataMap.y_type = 0
      dataMap.m_type = 0
    } else {
      dataMap.p = rsaRawEncryptHex(JSON.stringify({ clienttime, userid }), true).toUpperCase()
    }

    const thash = Math.floor(Math.random() * 0xfffffff)
      .toString(16)
      .padStart(7, '0')

    const resp = await this.client
      .request<any>({
        path: '/v2/get_grade_info',
        method: 'POST',
        router: 'userinfo.user.kugou.com',
        params: { dfid: device.dfid || '-' },
        data: dataMap,
        encryptType: 'none',
        clearDefaultParams: true,
        headers: {
          'Content-Type': 'text/plain; charset=ISO-8859-1',
          'User-Agent': `Android15-1070-${KG_GRADE_CLIENTVER}-201-0-get_user_grade_info-wifi`,
          'KG-THash': thash,
          'KG-Rec': '1',
          'KG-RC': '1',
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
      })

    const d = resp?.data
    if (!d || typeof d !== 'object') return null
    const durationSec = Number(d.duration ?? d.d_sec ?? d.total_duration ?? 0) || 0
    const level = Number(d.grade ?? d.level ?? d.listen_grade ?? 0) || 0
    const nextDurationSec = Number(d.next_duration ?? d.next_grade_duration ?? 0) || 0
    return { level, durationSec, nextDurationSec }
  }

  /**
   * Builds the full Listening Report for `MusicHubDrawer.vue` & `kg_listening_report` AI tool.
   */
  async fetchListeningReport(
    playlistCount: number,
    operation: OperationContext,
  ): Promise<KgListeningReportState> {
    await this.ensureLoaded()
    return this.auth.withAuthRetry(
      operation,
      async ({ session, credential }) => {
        if (!session) throw new KgApiError('AUTH_REQUIRED', '请先登录酷狗音乐账号')

        const clienttime = Math.floor(Date.now() / 1000)
        const device = this.client.getDevice()
        const listenRsaP = rsaRawEncryptHex({ clienttime, token: session.token }).toUpperCase()

        const youthQuery: Record<string, unknown> = {
          dfid: device.dfid || '-',
          appid: KG_CONCEPT_APPID,
          mid: device.mid,
          clientver: KG_CONCEPT_CLIENTVER,
          type: 1,
          clienttime,
          userid: Number(session.userid),
          uuid: '-',
          token: session.token,
        }
        youthQuery.signature = signatureAndroidParams(youthQuery, '', true)

        const [gradeInfo, rankRes, youthHistRes, appHistRes] = await Promise.all([
          this.queryOrReportGradeInfo(session, credential, operation),
          this.client
            .request<any>({
              baseURL: KG_LISTEN_BASE,
              path: '/v2/get_list',
              method: 'POST',
              params: { clienttime, plat: 0 },
              data: {
                t_userid: session.userid,
                userid: session.userid,
                list_type: 0,
                area_code: 1,
                cover: 2,
                p: listenRsaP,
              },
              session,
              credential: null,
              operation,
            })
            .catch((err) => {
              if (err instanceof KgApiError && (err.code === 'AUTH_EXPIRED' || err.code === 'PERMISSION_DENIED')) {
                throw err
              }
              return null
            }),
          this.client
            .request<any>({
              path: '/playhistory/youth/v1/get_songs',
              method: 'GET',
              params: youthQuery,
              encryptType: 'none',
              clearDefaultParams: true,
              headers: {
                'User-Agent': `Android16-1070-${KG_CONCEPT_CLIENTVER}-130-0-HistoryFetchProtocol`,
              },
              session,
              credential,
              operation,
            })
            .catch(() => null),
          this.client
            .request<any>({
              path: '/playhistory/v1/get_songs',
              method: 'POST',
              data: {
                token: session.token,
                userid: session.userid,
                source_classify: 'app',
                to_subdivide_sr: 1,
              },
              session,
              credential,
              operation,
            })
            .catch(() => null),
        ])

        if (gradeInfo) {
          this.scrobbleStatus.serverBaseDurationSec = gradeInfo.durationSec
          this.scrobbleStatus.serverGradeLevel = gradeInfo.level
        }

        const rankRawList = Array.isArray(rankRes?.data?.lists)
          ? rankRes.data.lists
          : Array.isArray(rankRes?.data?.info)
            ? rankRes.data.info
            : []
        const rankTracks: NormalizedTrackInfo[] = []
        for (const raw of rankRawList) {
          const t = normalizeKgSong(raw)
          if (t) {
            const pc = Number(raw?.play_count ?? raw?.num ?? raw?.count ?? 0)
            if (pc > 0) t.playCount = pc
            rankTracks.push(t)
          }
        }

        // Resolve cloud recent history (`youth/v1/get_songs` or `playhistory/v1/get_songs`)
        const cloudHistRaw = [
          ...(Array.isArray(youthHistRes?.data?.songs) ? youthHistRes.data.songs : []),
          ...(Array.isArray(appHistRes?.data?.songs) ? appHistRes.data.songs : []),
          ...(Array.isArray(appHistRes?.data?.info) ? appHistRes.data.info : []),
        ]

        const mergedRecent: NormalizedTrackInfo[] = [...this.localRecent]
        const seenRecent = new Set(mergedRecent.map((t) => t.hash.toUpperCase()))

        // Cloud history items may carry full song info or `{ mxid, info }`
        for (const item of cloudHistRaw) {
          const candidate = item?.info || item
          const t = normalizeKgSong(candidate)
          if (t && !seenRecent.has(t.hash.toUpperCase())) {
            seenRecent.add(t.hash.toUpperCase())
            mergedRecent.push(t)
          }
          if (mergedRecent.length >= 40) break
        }

        await this.catalog.enrichMissingTrackCovers(
          [...rankTracks.slice(0, 20), ...mergedRecent.slice(0, 20)],
          operation,
        )

        const totalSec = gradeInfo?.durationSec ?? this.scrobbleStatus.serverBaseDurationSec ?? this.todayReportedSeconds
        const totalMinutes = Math.max(0, Math.round(totalSec / 60))
        const nextSec = gradeInfo?.nextDurationSec || (totalSec > 0 ? Math.round(totalSec * 1.25) : 3600)
        const nextLevelMinutes = Math.max(totalMinutes, Math.round(nextSec / 60))
        const level =
          gradeInfo?.level ||
          this.scrobbleStatus.serverGradeLevel ||
          Math.min(12, Math.max(1, Math.floor(Math.log2(Math.max(1, totalMinutes / 30 + 1))) + 1))
        const progress =
          nextLevelMinutes > 0
            ? Math.min(100, Math.max(5, Math.round((totalMinutes / nextLevelMinutes) * 100)))
            : 100

        const todayMinutes = Math.max(
          Math.round(this.todayReportedSeconds / 60),
          Math.round(this.scrobbleStatus.sessionReportedSeconds / 60),
        )

        // Compute top artist spotlight & distribution bars
        const artistCounter = new Map<string, { count: number; cover: string }>()
        for (const t of [...rankTracks, ...mergedRecent]) {
          const name = t.artists[0]?.name
          if (!name || name === '未知歌手') continue
          const prev = artistCounter.get(name) || { count: 0, cover: '' }
          prev.count += t.playCount || 1
          if (!prev.cover && t.artworkUrl) prev.cover = t.artworkUrl
          artistCounter.set(name, prev)
        }
        const topArtists = [...artistCounter.entries()].sort((a, b) => b[1].count - a[1].count)
        const topArtistName = topArtists[0]?.[0]
        const topArtistCover = topArtists[0]?.[1]?.cover

        const bars: KgListeningChartBar[] = topArtists.slice(0, 6).map(([label, v]) => ({
          label: label.slice(0, 8),
          value: v.count,
        }))
        if (bars.length === 0) {
          bars.push(
            { label: '今日(分)', value: todayMinutes },
            { label: '最近播放', value: mergedRecent.length },
            { label: '个人歌单', value: playlistCount },
          )
        }

        const listenSongs = Number(rankRes?.data?.total || rankTracks.length || mergedRecent.length)

        return {
          loaded: true,
          updatedAt: Date.now(),
          level,
          totalMinutes,
          nextLevelMinutes,
          progress,
          todayMinutes,
          listenSongs,
          playlistCount,
          ...(topArtistName ? { topArtistName } : {}),
          ...(topArtistCover ? { topArtistCover } : {}),
          bars,
          recentTracks: mergedRecent.slice(0, 30).map(toHubTrack),
          rankTracks: rankTracks.slice(0, 30).map(toHubTrack),
        }
      },
      { required: true },
    )
  }

  async fetchAccountHistoryPage(
    cursor: string | undefined,
    operation: OperationContext,
    options?: { accountScoped?: boolean; connectionId?: string },
  ): Promise<Page<MusicTrack>> {
    await this.ensureLoaded()
    const page = Math.max(1, Number.parseInt(cursor || '1', 10) || 1)
    if (page > 1) return { items: [] }

    const scopeOpts = options?.accountScoped
      ? {
          pluginId: this.ctx.plugin.id,
          accountScoped: true,
          ...(options.connectionId ? { connectionId: options.connectionId } : {}),
        }
      : undefined

    try {
      const report = await this.fetchListeningReport(0, operation)
      const combined = report.recentTracks.length > 0 ? report.recentTracks : report.rankTracks
      const items: MusicTrack[] = combined.map((t) => {
        const cached = getCachedTrackByHash(t.hash)
        if (cached) return toSdkTrackItem(cached, scopeOpts)
        return {
          ref: scopeOpts
            ? {
                pluginId: this.ctx.plugin.id,
                providerId: PROVIDER_ID,
                kind: 'track',
                id: t.hash.toUpperCase(),
                ...(scopeOpts.connectionId ? { connectionId: scopeOpts.connectionId } : {}),
              }
            : {
                scope: 'provider',
                providerId: PROVIDER_ID,
                kind: 'track',
                id: t.hash.toUpperCase(),
              },
          title: t.title,
          subtitle: t.artist,
          ...(t.durationMs > 0 ? { durationMs: t.durationMs } : {}),
          playable: true,
          capabilities: ['music.resolve@1', 'music.lyrics@1'],
          metadata: {
            hash: t.hash,
            ...(t.durationMs > 0 ? { durationMs: t.durationMs } : {}),
            artists: t.artists.map((a) => a.name),
            ...(t.albumTitle ? { album: { id: t.albumMid || undefined, title: t.albumTitle } } : {}),
            ...(t.artworkUrl ? { artworkUrl: t.artworkUrl } : {}),
            qualities: t.qualities.length > 0 ? t.qualities : ['128k'],
          },
        }
      })
      return { items, totalEstimate: items.length }
    } catch {
      const items = this.localRecent.map((t) => toSdkTrackItem(t, scopeOpts))
      return { items, totalEstimate: items.length }
    }
  }
}
