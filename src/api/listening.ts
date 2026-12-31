import type {
  JsonValue,
  MusicTrack,
  OperationContext,
  Page,
  PluginContext,
} from '@shiqianjiang/ceru-plugin-sdk'
import {
  KG_ANDROID_SALT,
  KG_APPID,
  KG_CLIENTVER,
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
  KgSessionRecord,
  NormalizedTrackInfo,
  PluginRuntimeSettings,
} from '../types.js'
import type { KgAuthManager } from './auth.js'
import type { KugouCatalogApi } from './catalog.js'
import { KgApiError, type KugouClient } from './client.js'
import {
  getCachedTrackByHash,
  normalizeKgSong,
  stripAudioFileExtension,
  stripRedundantArtistPrefix,
  toHubTrack,
  toSdkTrackItem,
} from './normalizer.js'

const STORAGE_RECENT_KEY = 'kg.recentTracks.v1'
const STORAGE_DAILY_SEC_KEY = 'kg.dailyListenSec.v1'
const MAX_LOCAL_RECENT = 60
const START_REPORT_DELAY_MS = 3500
const PERIODIC_CHECKPOINT_MS = 45_000
const DEPARTED_RECONCILE_WINDOW_MS = 20_000

type KgGradeEdition = 'standard' | 'lite'

interface GradeLedgerState {
  ledgerSec: number
  lastServerSec: number
  unconfirmedCount: number
}

interface GradeRpcOutcome {
  accepted: boolean
  errCode: number
  errMsg: string
  edition: KgGradeEdition
  grade: GradeQueryResult | null
}

export interface TrackPlaybackSnapshot {
  hash: string
  mixsongid: number
  title: string
  artist: string
  artworkUrl: string
  durationMs: number
}

interface ActivePlaySession {
  sessionId: number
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
  hasProgressTicks: boolean
  historyUploaded: boolean
  countedInSession: boolean
  startReportPending: boolean
}

interface GradeQueryResult {
  level: number
  durationSec: number
  nextDurationSec: number
  progressPercent?: number
}

function makeLabelKey(title: unknown, artist: unknown): string {
  const t = stripAudioFileExtension(title).toLowerCase()
  const a = String(artist || '')
    .trim()
    .toLowerCase()
  return `${t}|${a}`
}

function normalizeUuid32(guid: string): string {
  const stripped = String(guid || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase()
  if (stripped.length === 32) return stripped
  return md5Hex(guid || 'ceru-kg-device')
}

export class KugouListeningService {
  private loaded = false
  private localRecent: NormalizedTrackInfo[] = []
  private todayDateKey = ''
  private todayReportedSeconds = 0
  private nextSessionId = 1
  private activePlay: ActivePlaySession | null = null
  private lastDeparted: { session: ActivePlaySession; departedAt: number } | null = null
  private startTimer: ReturnType<typeof setTimeout> | null = null
  private periodicTimer: ReturnType<typeof setInterval> | null = null
  private flushChain: Promise<void> = Promise.resolve()
  private readonly snapshotByHash = new Map<string, TrackPlaybackSnapshot>()
  private readonly snapshotByLabel = new Map<string, TrackPlaybackSnapshot>()
  private readonly gradeEditionByToken = new Map<string, KgGradeEdition>()
  private readonly unsupportedConceptTokens = new Set<string>()
  private readonly gradeLedgerByUser = new Map<string, GradeLedgerState>()
  private lastKnownKgTrack: TrackPlaybackSnapshot | null = null
  private onStatusChange?: (status: KgScrobbleStatus) => void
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

  setOnStatusChange(listener: (status: KgScrobbleStatus) => void): void {
    this.onStatusChange = listener
  }

  resetAccountState(): void {
    this.gradeLedgerByUser.clear()
    this.scrobbleStatus = {
      ...this.scrobbleStatus,
      serverBaseDurationSec: undefined,
      serverGradeLevel: undefined,
    }
    this.emitStatusChange()
  }

  dispose(): void {
    this.clearStartTimer()
    this.stopPeriodicTimer()
  }

  private emitStatusChange(): void {
    try {
      this.onStatusChange?.(this.getScrobbleStatus())
    } catch {
      // Ignore UI observer errors
    }
  }

  private clearStartTimer(): void {
    if (this.startTimer) {
      clearTimeout(this.startTimer)
      this.startTimer = null
    }
  }

  private startPeriodicTimer(): void {
    if (this.periodicTimer) return
    this.periodicTimer = setInterval(() => {
      const cur = this.activePlay
      if (!cur || !cur.playing || !this.getSettings().syncListeningHistory) return
      const now = Date.now()
      // On mobile background / lock-screen where `player.progress` ticks may be suspended while
      // native audio continues playing, advance conservatively up to track duration on checkpoint.
      const wallElapsed = Math.max(0, now - cur.lastTickAt)
      if (!cur.hasProgressTicks && wallElapsed >= PERIODIC_CHECKPOINT_MS - 2000) {
        const maxRemaining =
          cur.durationMs > cur.accumulatedMs
            ? cur.durationMs - cur.accumulatedMs
            : Math.min(wallElapsed, 300_000)
        if (maxRemaining > 0) {
          cur.accumulatedMs += Math.min(wallElapsed, maxRemaining)
          cur.lastTickAt = now
        }
      }
      if (cur.accumulatedMs - cur.reportedMs >= PERIODIC_CHECKPOINT_MS) {
        this.enqueueFlush(cur, this.makeSystemOp('periodic'), 'checkpoint')
      }
    }, 15_000)
    ;(this.periodicTimer as any).unref?.()
  }

  private stopPeriodicTimer(): void {
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer)
      this.periodicTimer = null
    }
  }

  private makeSystemOp(tag: string): OperationContext {
    return {
      id: `kg-scrobble-${tag}-${Date.now().toString(36)}`,
      deadlineAt: Date.now() + 25_000,
      signal: new AbortController().signal,
    }
  }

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
        this.localRecent = savedRecent.tracks.slice(0, MAX_LOCAL_RECENT).map((t) => {
          const artistNames = Array.isArray(t.artists) ? t.artists.map((a) => a.name) : []
          const cleanedTitle =
            stripRedundantArtistPrefix(t.title, artistNames.join('、'), artistNames) ||
            stripAudioFileExtension(t.title) ||
            t.title
          return {
            ...t,
            title: cleanedTitle,
          }
        })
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

  /**
   * Registers a known `kg` track snapshot from `tracks.resolve`, `play` actions, or `player.changed`
   * so `track.started` and `track.finished` (`ListeningTrack = { title, artist, source }` without `hash`)
   * always resolve back to the exact `hash` and `mixsongid`.
   */
  rememberTrackSnapshot(trackInput: any): TrackPlaybackSnapshot | null {
    if (!trackInput) return null
    const ref =
      trackInput.ref ||
      trackInput.pluginResource ||
      (trackInput.kind === 'track' ? trackInput : {})
    const providerId = String(ref.providerId || trackInput.source || PROVIDER_ID).trim()
    if (providerId && providerId !== PROVIDER_ID) return null

    const rawData = (ref.data || trackInput.data || {}) as Record<string, any>
    const rawId = String(
      ref.id ||
        trackInput.hash ||
        trackInput.songmid ||
        rawData.hash ||
        rawData.song?.hash ||
        trackInput.id ||
        '',
    )
      .trim()
      .toUpperCase()

    const cached = rawId ? getCachedTrackByHash(rawId) : undefined
    const hash = /^[0-9A-F]{32}$/.test(rawId) ? rawId : cached?.hash || ''
    const mixsongid =
      Number(
        trackInput.mixsongid ??
          rawData.mixsongid ??
          rawData.song?.mixsongid ??
          cached?.mixsongid ??
          (/^\d+$/.test(rawId) ? rawId : 0),
      ) || 0

    const artistList: string[] = Array.isArray(trackInput.metadata?.artists)
      ? trackInput.metadata.artists.filter(Boolean).map(String)
      : Array.isArray(trackInput.artists)
        ? trackInput.artists
            .map((a: any) => (typeof a === 'string' ? a : a?.name))
            .filter(Boolean)
        : cached
          ? cached.artists.map((a) => a.name).filter(Boolean)
          : []

    const artist = String(
      trackInput.subtitle ||
        trackInput.artist ||
        trackInput.singer ||
        artistList.join('、') ||
        '',
    ).trim()

    const rawTitleCandidate =
      trackInput.title ||
      trackInput.name ||
      rawData.song?.name ||
      cached?.title ||
      ''
    const title =
      stripRedundantArtistPrefix(rawTitleCandidate, artist, artistList) ||
      stripAudioFileExtension(rawTitleCandidate)

    const artworkUrl = String(
      trackInput.metadata?.artworkUrl ||
        trackInput.artworkUrl ||
        trackInput.img ||
        cached?.artworkUrl ||
        '',
    ).trim()

    const durationMs =
      Number(
        trackInput.durationMs ||
          trackInput.metadata?.durationMs ||
          cached?.durationMs ||
          0,
      ) || 0

    if (!hash && !mixsongid) return null

    const snap: TrackPlaybackSnapshot = {
      hash,
      mixsongid,
      title: title || cached?.title || hash || String(mixsongid),
      artist,
      artworkUrl,
      durationMs,
    }

    const prevByHash = hash ? this.snapshotByHash.get(hash) : undefined
    if (prevByHash) {
      if (!snap.mixsongid && prevByHash.mixsongid) snap.mixsongid = prevByHash.mixsongid
      if ((!snap.title || snap.title === hash) && prevByHash.title) snap.title = prevByHash.title
      if (!snap.artist && prevByHash.artist) snap.artist = prevByHash.artist
      if (!snap.artworkUrl && prevByHash.artworkUrl) snap.artworkUrl = prevByHash.artworkUrl
      if (!snap.durationMs && prevByHash.durationMs) snap.durationMs = prevByHash.durationMs
    }

    if (hash) {
      if (this.snapshotByHash.size >= 160 && !this.snapshotByHash.has(hash)) {
        const oldest = this.snapshotByHash.keys().next().value
        if (oldest) this.snapshotByHash.delete(oldest)
      }
      this.snapshotByHash.set(hash, snap)
    }

    if (snap.title) {
      const candidateArtists = new Set<string>([
        snap.artist,
        artistList.join('、'),
        artistList.join(' / '),
        artistList.join(', '),
        artistList.join('/'),
        artistList[0] || '',
        '',
      ])
      for (const a of candidateArtists) {
        const key = makeLabelKey(snap.title, a)
        if (this.snapshotByLabel.size >= 320 && !this.snapshotByLabel.has(key)) {
          const oldest = this.snapshotByLabel.keys().next().value
          if (oldest) this.snapshotByLabel.delete(oldest)
        }
        this.snapshotByLabel.set(key, snap)
      }
    }

    this.lastKnownKgTrack = snap
    return snap
  }

  private extractPlayerTrack(track: any): TrackPlaybackSnapshot | null {
    if (!track) return null
    const ref = track.ref || track.pluginResource || {}
    const providerId = String(ref.providerId || track.source || '').trim()
    if (providerId && providerId !== PROVIDER_ID) return null
    if (!providerId && !ref.id && !track.hash && !track.songmid) return null

    // 1. Direct extraction (e.g. `PlayerState.track` with `ref.id`)
    const remembered = this.rememberTrackSnapshot(track)
    if (remembered) return remembered

    // 2. Host `ListeningTrack` (`{ title, artist, source: 'kg' }` on `track.started` / `track.finished`)
    const artist = String(track.artist || track.subtitle || track.singer || '').trim()
    const rawTitle = String(track.title || track.name || '').trim()
    const title = stripRedundantArtistPrefix(rawTitle, artist) || stripAudioFileExtension(rawTitle)
    if (title) {
      const matched =
        this.snapshotByLabel.get(makeLabelKey(title, artist)) ||
        this.snapshotByLabel.get(makeLabelKey(title, artist.split(/[、/,&]/)[0]?.trim() || '')) ||
        this.snapshotByLabel.get(makeLabelKey(title, ''))
      if (matched) return matched
    }

    if (
      this.lastKnownKgTrack &&
      (!title || this.lastKnownKgTrack.title.toLowerCase() === title.toLowerCase())
    ) {
      return this.lastKnownKgTrack
    }

    if (title && providerId === PROVIDER_ID) {
      return {
        hash: '',
        mixsongid: 0,
        title,
        artist,
        artworkUrl: '',
        durationMs: Number(track.durationMs || 0) || 0,
      }
    }
    return null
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

  private makeTrackKey(info: TrackPlaybackSnapshot): string {
    if (info.hash) return `hash:${info.hash.toUpperCase()}`
    if (info.mixsongid > 0) return `mix:${info.mixsongid}`
    return `label:${makeLabelKey(info.title, info.artist)}`
  }

  private matchesPlaySession(
    session: ActivePlaySession,
    info: TrackPlaybackSnapshot | null,
  ): boolean {
    if (!info) return true
    if (session.hash && info.hash) return session.hash.toUpperCase() === info.hash.toUpperCase()
    if (session.mixsongid > 0 && info.mixsongid > 0) return session.mixsongid === info.mixsongid
    if (session.title && info.title) {
      return session.title.trim().toLowerCase() === info.title.trim().toLowerCase()
    }
    return false
  }

  private scheduleStartReport(session: ActivePlaySession): void {
    this.clearStartTimer()
    if (!this.getSettings().syncListeningHistory) return
    if (session.historyUploaded) return
    this.startTimer = setTimeout(() => {
      this.startTimer = null
      if (
        this.activePlay &&
        this.activePlay.sessionId === session.sessionId &&
        this.activePlay.playing
      ) {
        void this.reportActivePlaybackStart(this.activePlay, this.makeSystemOp('start'))
      }
    }, START_REPORT_DELAY_MS)
    ;(this.startTimer as any).unref?.()
  }

  async onPlayerStateChanged(
    state: {
      status?: 'playing' | 'paused' | 'idle' | string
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
    const isPlaying =
      state?.status === 'playing' || (state?.status === undefined && Boolean(state?.playing))

    const nextKey = info ? this.makeTrackKey(info) : ''

    // 1. Flush departing `kg` track when switching songs or clearing playback
    if (this.activePlay && this.activePlay.trackKey !== nextKey) {
      const prev = this.activePlay
      this.activePlay = null
      this.clearStartTimer()

      if (prev.playing) {
        const wallDelta = Math.max(0, now - prev.lastTickAt)
        // Mobile lock-screen / background playback catch-up: if WebView `player.progress` ticks
        // were suspended while native audio played through the song, credit elapsed wall time
        // bounded by the track's remaining duration.
        if (!prev.hasProgressTicks || wallDelta > 2500) {
          const fallbackDur = prev.durationMs > 0 ? prev.durationMs : 300_000
          const maxRemaining = Math.max(0, fallbackDur - prev.lastPositionMs)
          prev.accumulatedMs += Math.min(wallDelta, maxRemaining)
        }
        prev.playing = false
      }

      this.lastDeparted = { session: prev, departedAt: now }
      if (!info || !isPlaying) {
        this.stopPeriodicTimer()
      }
      this.enqueueFlush(prev, operation, 'switch')
    }

    if (!info) {
      this.stopPeriodicTimer()
      return
    }

    // 2. Record local recent immediately when a `kg` track starts playing
    const cachedNorm =
      (info.hash ? getCachedTrackByHash(info.hash) : undefined) ||
      ({
        hash: info.hash || `MIX_${info.mixsongid || Date.now()}`,
        mixsongid: info.mixsongid,
        audioId: 0,
        title: info.title || '未知歌曲',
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

    // 3. Create new active play session
    if (!this.activePlay) {
      const created: ActivePlaySession = {
        sessionId: this.nextSessionId++,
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
        hasProgressTicks: false,
        historyUploaded: false,
        countedInSession: false,
        startReportPending: false,
      }
      this.activePlay = created
      if (isPlaying) {
        this.scheduleStartReport(created)
        this.startPeriodicTimer()
      }
      return
    }

    // 4. Update existing active play session
    const cur = this.activePlay
    if (!cur.hash && info.hash) cur.hash = info.hash
    if (!cur.mixsongid && info.mixsongid) cur.mixsongid = info.mixsongid
    if (durMs > 0) cur.durationMs = durMs

    this.sampleSessionPosition(cur, posMs, durMs, now, operation, true)

    const wasPlaying = cur.playing
    cur.playing = isPlaying

    if (!wasPlaying && isPlaying) {
      void this.recordLocalRecent(cachedNorm)
      this.scheduleStartReport(cur)
      this.startPeriodicTimer()
    } else if (wasPlaying && !isPlaying) {
      this.clearStartTimer()
      this.stopPeriodicTimer()
      if (cur.accumulatedMs - cur.reportedMs >= 10_000) {
        this.enqueueFlush(cur, operation, 'pause')
      }
    }
  }

  async onPlayerProgress(
    progress: { positionMs?: number; durationMs?: number },
    operation: OperationContext,
  ): Promise<void> {
    const cur = this.activePlay
    if (!cur) return
    const posMs = Number(progress?.positionMs)
    const durMs = Number(progress?.durationMs || 0)
    if (!Number.isFinite(posMs) || posMs < 0) return

    cur.hasProgressTicks = true
    if (!cur.playing) {
      cur.playing = true
      this.startPeriodicTimer()
    }

    this.sampleSessionPosition(cur, posMs, durMs, Date.now(), operation, false)

    if (
      cur.accumulatedMs >= START_REPORT_DELAY_MS &&
      !cur.historyUploaded &&
      !cur.startReportPending
    ) {
      this.clearStartTimer()
      void this.reportActivePlaybackStart(cur, operation)
    }

    if (cur.accumulatedMs - cur.reportedMs >= PERIODIC_CHECKPOINT_MS) {
      this.enqueueFlush(cur, operation, 'checkpoint')
    }
  }

  async onTrackStarted(
    event: { track?: any },
    operation: OperationContext,
  ): Promise<void> {
    await this.ensureLoaded()
    if (event?.track?.source && event.track.source !== PROVIDER_ID) return
    const info = this.extractPlayerTrack(event?.track)
    if (!info) return

    if (!this.activePlay || !this.matchesPlaySession(this.activePlay, info)) {
      await this.onPlayerStateChanged(
        {
          status: 'playing',
          positionMs: 0,
          durationMs: info.durationMs,
          track: event?.track,
        },
        operation,
      )
    }

    if (this.activePlay && this.matchesPlaySession(this.activePlay, info)) {
      this.activePlay.playing = true
      this.startPeriodicTimer()
      this.scheduleStartReport(this.activePlay)
    }
  }

  async onTrackFinished(
    payload: { track?: any; playedMs?: number; durationMs?: number; completed?: boolean },
    operation: OperationContext,
  ): Promise<void> {
    await this.ensureLoaded()
    if (payload?.track?.source && payload.track.source !== PROVIDER_ID) return

    const info = this.extractPlayerTrack(payload?.track)
    const playedMs = Math.max(0, Number(payload?.playedMs || 0))

    // Case 1: Active play session is still the finishing track
    const active = this.activePlay
    if (active && this.matchesPlaySession(active, info)) {
      this.activePlay = null
      this.clearStartTimer()
      this.stopPeriodicTimer()
      if (playedMs > active.accumulatedMs) {
        active.accumulatedMs = playedMs
      }
      if (!active.hash && info?.hash) active.hash = info.hash
      if (!active.mixsongid && info?.mixsongid) active.mixsongid = info.mixsongid
      this.lastDeparted = null
      this.enqueueFlush(active, operation, 'finish')
      await this.flushChain
      return
    }

    // Case 2: `player.changed` already rotated `activePlay` to the next track milliseconds ago;
    // reconcile against `lastDeparted` so exact `playedMs` is reported without double-counting!
    const departed = this.lastDeparted
    if (
      departed &&
      Date.now() - departed.departedAt <= DEPARTED_RECONCILE_WINDOW_MS &&
      this.matchesPlaySession(departed.session, info)
    ) {
      this.lastDeparted = null
      const sess = departed.session
      if (playedMs > sess.accumulatedMs) {
        sess.accumulatedMs = playedMs
      }
      if (!sess.hash && info?.hash) sess.hash = info.hash
      if (!sess.mixsongid && info?.mixsongid) sess.mixsongid = info.mixsongid
      this.enqueueFlush(sess, operation, 'finish')
      await this.flushChain
      return
    }

    // Case 3: Standalone `track.finished` event with no prior `player.changed`
    if (info && playedMs >= 5000) {
      const standalone: ActivePlaySession = {
        sessionId: this.nextSessionId++,
        trackKey: this.makeTrackKey(info),
        hash: info.hash,
        mixsongid: info.mixsongid,
        title: info.title,
        artist: info.artist,
        artworkUrl: info.artworkUrl,
        durationMs: Number(payload?.durationMs || info.durationMs || 0),
        lastPositionMs: playedMs,
        accumulatedMs: playedMs,
        reportedMs: 0,
        playing: false,
        lastTickAt: Date.now(),
        hasProgressTicks: false,
        historyUploaded: false,
        countedInSession: false,
        startReportPending: false,
      }
      this.enqueueFlush(standalone, operation, 'finish')
      await this.flushChain
    }
  }

  private sampleSessionPosition(
    cur: ActivePlaySession,
    posMs: number,
    durMs: number,
    now: number,
    operation: OperationContext,
    fromStateChange: boolean,
  ): void {
    if (durMs > 0) cur.durationMs = durMs

    // Single-track repeat loop restart (`lastPositionMs > 30s` -> `posMs < 5s`)
    if (
      cur.lastPositionMs > 30_000 &&
      posMs < 5_000 &&
      cur.accumulatedMs >= 15_000
    ) {
      const completedLoop: ActivePlaySession = { ...cur }
      cur.sessionId = this.nextSessionId++
      cur.accumulatedMs = 0
      cur.reportedMs = 0
      cur.lastPositionMs = posMs
      cur.lastTickAt = now
      cur.historyUploaded = false
      cur.countedInSession = false
      cur.startReportPending = false
      this.enqueueFlush(completedLoop, operation, 'loop')
      if (cur.playing) {
        this.scheduleStartReport(cur)
      }
      return
    }

    const posDelta = posMs - cur.lastPositionMs
    const wallDelta = Math.max(0, now - cur.lastTickAt)

    if (posDelta > 0) {
      if (posDelta <= Math.max(wallDelta * 1.8 + 4000, fromStateChange ? 60_000 : 15_000)) {
        cur.accumulatedMs += fromStateChange
          ? posDelta
          : Math.min(posDelta, Math.max(posDelta, wallDelta + 1500))
      }
    } else if (
      cur.playing &&
      !cur.hasProgressTicks &&
      wallDelta > 0 &&
      wallDelta <= 15_000 &&
      posDelta >= -1000
    ) {
      cur.accumulatedMs += wallDelta
    }

    cur.lastPositionMs = posMs
    cur.lastTickAt = now
  }

  private async resolvePlayMixSongId(
    play: ActivePlaySession,
    operation: OperationContext,
  ): Promise<number> {
    if (play.mixsongid > 0) return play.mixsongid

    if (play.hash) {
      const cached = getCachedTrackByHash(play.hash) || this.snapshotByHash.get(play.hash)
      if (cached?.mixsongid && cached.mixsongid > 0) {
        play.mixsongid = cached.mixsongid
        return play.mixsongid
      }
      const resolved = await this.catalog
        .resolveMixSongId({ hash: play.hash }, operation)
        .catch(() => 0)
      if (resolved > 0) {
        play.mixsongid = resolved
        this.rememberTrackSnapshot(play)
        return resolved
      }
    }

    // Fallback when only `ListeningTrack` (`title` + `artist`) was available
    if (play.title) {
      const keyword = [play.title, play.artist].filter(Boolean).join(' ').trim()
      if (keyword) {
        const searchPage = await this.catalog
          .searchTracks(keyword, '1', 5, operation)
          .catch(() => null)
        for (const item of searchPage?.items || []) {
          const id = String(item?.ref?.id || '').toUpperCase()
          const c = id ? getCachedTrackByHash(id) : undefined
          if (c?.mixsongid && c.mixsongid > 0) {
            if (!play.hash) play.hash = c.hash
            play.mixsongid = c.mixsongid
            this.rememberTrackSnapshot(play)
            return c.mixsongid
          }
        }
      }
    }

    return 0
  }

  /**
   * Immediately uploads the active playing song to KuGou Standard & Concept Cloud Play History
   * (`>= 3.5s` active playback) so the track appears at the top of KuGou's "最近播放" right away.
   */
  private async reportActivePlaybackStart(
    play: ActivePlaySession,
    operation: OperationContext,
  ): Promise<void> {
    if (!this.getSettings().syncListeningHistory) return
    if (play.startReportPending || play.historyUploaded) return
    play.startReportPending = true

    try {
      const session = await this.auth.getActiveSession()
      if (!session) return

      const mixsongid = await this.resolvePlayMixSongId(play, operation)
      if (mixsongid <= 0) return

      await this.auth.withAuthRetry(operation, async ({ session: sess, credential }) => {
        if (!sess || play.historyUploaded) return
        const ok = await this.uploadCloudPlayHistory(sess, credential, mixsongid, operation)
        if (ok) play.historyUploaded = true
      })

      if (play.historyUploaded) {
        this.scrobbleStatus = {
          ...this.scrobbleStatus,
          enabled: true,
          lastTrackTitle: play.title,
          lastReportedAt: Date.now(),
          lastError: undefined,
        }
        this.emitStatusChange()
        this.client.log('info', '[scrobble] 已向酷狗云端实时同步在听历史', {
          title: play.title,
          mixsongid,
        })
      }
    } catch (err) {
      this.client.log('debug', '[scrobble] 开播即时同步酷狗听歌历史跳过', {
        title: play.title,
        message: err instanceof Error ? err.message : String(err),
      })
    } finally {
      play.startReportPending = false
    }
  }

  private enqueueFlush(
    play: ActivePlaySession,
    operation: OperationContext,
    trigger: 'pause' | 'switch' | 'finish' | 'checkpoint' | 'loop',
  ): void {
    this.flushChain = this.flushChain
      .then(() => this.flushScrobbleCheckpoint(play, operation, trigger))
      .catch(() => {})
  }

  private resolveInitialGradeEdition(session: KgSessionRecord): KgGradeEdition {
    const cached = session.token ? this.gradeEditionByToken.get(session.token) : undefined
    if (cached) return cached
    return 'standard'
  }

  private canUseConceptYouthEndpoints(session: KgSessionRecord): boolean {
    if (!session.token) return false
    return !this.unsupportedConceptTokens.has(session.token)
  }

  private noteConceptYouthResponse(session: KgSessionRecord, res: any): void {
    if (!session.token || !res || typeof res !== 'object') return
    const errCode = Number(res.error_code ?? res.errcode ?? res.err_code ?? 0)
    if (errCode === 20017 || errCode === 20018 || errCode === 51002) {
      this.unsupportedConceptTokens.add(session.token)
    }
  }

  private async flushScrobbleCheckpoint(
    play: ActivePlaySession,
    operation: OperationContext,
    trigger: 'pause' | 'switch' | 'finish' | 'checkpoint' | 'loop',
  ): Promise<void> {
    if (!this.getSettings().syncListeningHistory) return
    const deltaMs = Math.max(0, play.accumulatedMs - play.reportedMs)
    const deltaSec = Math.floor(deltaMs / 1000)
    const totalPlayedMs = Math.max(play.accumulatedMs, play.reportedMs)
    const needHistory = !play.historyUploaded && totalPlayedMs >= 5000

    if (deltaSec < 5 && !needHistory) return

    if (deltaSec >= 5) {
      play.reportedMs += deltaSec * 1000
      await this.addDailySeconds(deltaSec)
    }

    const session = await this.auth.getActiveSession()
    if (!session) return

    try {
      const mixsongid = await this.resolvePlayMixSongId(play, operation)
      let gradeAccepted = deltaSec < 5
      let gradeRejectCode = 0
      let usedEdition: KgGradeEdition = this.resolveInitialGradeEdition(session)

      await this.auth.withAuthRetry(operation, async ({ session: sess, credential }) => {
        if (!sess) return

        const historyTask =
          mixsongid > 0 && !play.historyUploaded
            ? this.uploadCloudPlayHistory(sess, credential, mixsongid, operation).then(
                (uploaded) => {
                  if (uploaded) play.historyUploaded = true
                },
              )
            : Promise.resolve()

        const gradeTask =
          deltaSec >= 5
            ? (async () => {
                const queryOutcome = await this.queryOrReportGradeInfo(sess, credential, operation)
                usedEdition = queryOutcome.edition
                const gradeInfo = queryOutcome.grade
                const serverBase = gradeInfo?.durationSec

                if (gradeInfo?.level) {
                  this.scrobbleStatus.serverGradeLevel = gradeInfo.level
                }

                let baseSec: number | undefined
                if (serverBase !== undefined && serverBase >= 0) {
                  const prevLedger = this.gradeLedgerByUser.get(sess.userid)
                  let nextLedger: GradeLedgerState
                  if (!prevLedger || serverBase >= prevLedger.ledgerSec) {
                    nextLedger = {
                      ledgerSec: serverBase,
                      lastServerSec: serverBase,
                      unconfirmedCount: 0,
                    }
                  } else if (serverBase > prevLedger.lastServerSec) {
                    nextLedger = {
                      ledgerSec: prevLedger.ledgerSec,
                      lastServerSec: serverBase,
                      unconfirmedCount: 0,
                    }
                  } else if (prevLedger.unconfirmedCount >= 2) {
                    nextLedger = {
                      ledgerSec: serverBase,
                      lastServerSec: serverBase,
                      unconfirmedCount: prevLedger.unconfirmedCount,
                    }
                  } else {
                    nextLedger = { ...prevLedger }
                  }
                  this.gradeLedgerByUser.set(sess.userid, nextLedger)
                  baseSec = nextLedger.ledgerSec
                  this.scrobbleStatus.serverBaseDurationSec = nextLedger.ledgerSec
                } else {
                  baseSec = this.scrobbleStatus.serverBaseDurationSec
                }

                if (baseSec !== undefined && baseSec >= 0) {
                  const reportOutcome = await this.queryOrReportGradeInfo(
                    sess,
                    credential,
                    operation,
                    {
                      d_sec: baseSec,
                      diff_sec: deltaSec,
                    },
                  )
                  usedEdition = reportOutcome.edition
                  if (reportOutcome.accepted) {
                    gradeAccepted = true
                    const updatedGrade = reportOutcome.grade
                    const returnedSec = updatedGrade?.durationSec
                    if (
                      returnedSec !== undefined &&
                      (reportOutcome.edition !== queryOutcome.edition ||
                        returnedSec >= baseSec + deltaSec)
                    ) {
                      this.gradeLedgerByUser.set(sess.userid, {
                        ledgerSec: returnedSec,
                        lastServerSec: returnedSec,
                        unconfirmedCount: 0,
                      })
                      this.scrobbleStatus.serverBaseDurationSec = returnedSec
                    } else {
                      const prevLedger = this.gradeLedgerByUser.get(sess.userid)
                      const nextUnconfirmed = (prevLedger?.unconfirmedCount ?? 0) + 1
                      const observedServerSec = returnedSec ?? serverBase ?? baseSec
                      const nextLedgerSec =
                        nextUnconfirmed <= 2 ? baseSec + deltaSec : observedServerSec
                      this.gradeLedgerByUser.set(sess.userid, {
                        ledgerSec: nextLedgerSec,
                        lastServerSec: observedServerSec,
                        unconfirmedCount: nextUnconfirmed,
                      })
                      this.scrobbleStatus.serverBaseDurationSec = nextLedgerSec
                    }
                    if (updatedGrade?.level) {
                      this.scrobbleStatus.serverGradeLevel = updatedGrade.level
                    }
                  } else {
                    gradeAccepted = false
                    gradeRejectCode = reportOutcome.errCode
                    if (serverBase !== undefined && serverBase >= 0) {
                      this.scrobbleStatus.serverBaseDurationSec = serverBase
                    }
                  }
                }
              })()
            : Promise.resolve()

        await Promise.all([historyTask, gradeTask])
      })

      const countIncrement = !play.countedInSession ? 1 : 0
      play.countedInSession = true

      this.scrobbleStatus = {
        ...this.scrobbleStatus,
        enabled: true,
        sessionReportedCount: this.scrobbleStatus.sessionReportedCount + countIncrement,
        sessionReportedSeconds:
          this.scrobbleStatus.sessionReportedSeconds + (deltaSec >= 5 ? deltaSec : 0),
        lastTrackTitle: play.title,
        lastTrackSeconds: Math.max(deltaSec, Math.round(totalPlayedMs / 1000)),
        lastReportedAt: Date.now(),
        lastError: undefined,
      }
      this.emitStatusChange()

      if (gradeAccepted) {
        this.client.log('info', '[scrobble] 已向酷狗云端同步听歌记录与等级时长', {
          title: play.title,
          mixsongid,
          deltaSec,
          totalSec: Math.round(totalPlayedMs / 1000),
          baseSec: this.scrobbleStatus.serverBaseDurationSec ?? 0,
          level: this.scrobbleStatus.serverGradeLevel ?? 0,
          edition: usedEdition,
          trigger,
        })
      } else {
        this.client.log('warn', '[scrobble] 酷狗云端在听历史已同步，等级时长增量未被上游记账', {
          title: play.title,
          mixsongid,
          deltaSec,
          totalSec: Math.round(totalPlayedMs / 1000),
          baseSec: this.scrobbleStatus.serverBaseDurationSec ?? 0,
          level: this.scrobbleStatus.serverGradeLevel ?? 0,
          edition: usedEdition,
          gradeErrCode: gradeRejectCode || undefined,
          trigger,
        })
      }
    } catch (err) {
      if (deltaSec >= 5) {
        play.reportedMs = Math.max(0, play.reportedMs - deltaSec * 1000)
      }
      const msg = err instanceof Error ? err.message : String(err)
      this.scrobbleStatus.lastError = msg
      this.emitStatusChange()
      this.client.log('warn', '[scrobble] 同步酷狗听歌时长异常', {
        title: play.title,
        deltaSec,
        message: msg,
      })
    }
  }

  private async uploadCloudPlayHistory(
    sess: KgSessionRecord,
    credential: any,
    mixsongid: number,
    operation: OperationContext,
  ): Promise<boolean> {
    if (mixsongid <= 0) return false
    const nowSec = Math.floor(Date.now() / 1000)
    const numUid = Number(sess.userid) || sess.userid
    const device = this.client.getDevice()
    const useConcept = this.canUseConceptYouthEndpoints(sess)

    const stdTask = this.client
      .request<any>({
        path: '/playhistory/v1/upload_songs',
        method: 'POST',
        params: { plat: 3 },
        data: {
          songs: [{ mxid: mixsongid, op: 1, ot: nowSec, pc: 1 }],
          token: sess.token,
          userid: numUid,
        },
        session: sess,
        credential,
        operation,
        silentPermission: true,
        ignoreAuthExpiry: true,
      })
      .catch(() => null)

    if (!useConcept) {
      const stdRes = await stdTask
      return Boolean(stdRes && Number(stdRes.status ?? 1) !== 0)
    }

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

    const [stdRes, youthRes, listenSongRes] = await Promise.all([
      stdTask,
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
          ignoreAuthExpiry: true,
          allowErrorCodes: [20017, 20018, 51002],
        })
        .catch(() => null),
      this.client
        .request<any>({
          path: '/youth/v2/report/listen_song',
          method: 'POST',
          encryptType: 'concept',
          params: { clientver: 10566 },
          data: { mixsongid },
          headers: {
            'User-Agent': 'Android13-1070-10566-201-0-ReportPlaySongToServerProtocol-wifi',
            'Content-Type': 'application/json; charset=utf-8',
          },
          session: sess,
          credential,
          operation,
          silentPermission: true,
          ignoreAuthExpiry: true,
          allowErrorCodes: [20017, 20018, 51002],
        })
        .catch(() => null),
    ])

    this.noteConceptYouthResponse(sess, youthRes)
    this.noteConceptYouthResponse(sess, listenSongRes)

    const stdOk = Boolean(
      stdRes &&
        Number(stdRes.status ?? 1) !== 0 &&
        Number(stdRes.error_code ?? stdRes.errcode ?? 0) === 0,
    )
    const youthOk = Boolean(
      youthRes &&
        Number(youthRes.status ?? 1) !== 0 &&
        Number(youthRes.error_code ?? youthRes.errcode ?? 0) === 0,
    )
    return stdOk || youthOk
  }

  private parseGradePayloadData(d: any): GradeQueryResult | null {
    if (!d || typeof d !== 'object') return null

    const hasOfficialGradeSchema =
      d.d_sec != null || d.p_grade != null || d.p_current_point != null
    const durationSec =
      d.d_sec != null && Number(d.d_sec) >= 0
        ? Number(d.d_sec)
        : d.total_duration != null && Number(d.total_duration) >= 0
          ? Number(d.total_duration)
          : hasOfficialGradeSchema
            ? Math.max(0, Number(d.duration || 0) * 60)
            : Math.max(0, Number(d.duration || 0))

    const level =
      Number(d.p_grade ?? d.grade ?? d.level ?? d.listen_grade ?? 0) || 0

    const currentPoint = Number(d.p_current_point ?? 0) || 0
    const gradePoint = Number(d.p_grade_point ?? 0) || 0
    const nextGradePoint = Number(d.p_next_grade_point ?? 0) || 0

    let progressPercent: number | undefined
    if (nextGradePoint > gradePoint && currentPoint >= gradePoint) {
      progressPercent = Math.min(
        100,
        Math.max(1, Math.round(((currentPoint - gradePoint) / (nextGradePoint - gradePoint)) * 100)),
      )
    } else if (nextGradePoint > 0 && currentPoint > 0) {
      progressPercent = Math.min(100, Math.max(1, Math.round((currentPoint / nextGradePoint) * 100)))
    }

    const explicitNextSec = Number(d.next_duration ?? d.next_grade_duration ?? 0) || 0
    const nextDurationSec =
      explicitNextSec > 0
        ? explicitNextSec
        : nextGradePoint > currentPoint
          ? durationSec + (nextGradePoint - currentPoint) * 60
          : 0

    return {
      level,
      durationSec,
      nextDurationSec,
      ...(progressPercent !== undefined ? { progressPercent } : {}),
    }
  }

  private async sendSingleGradeRequest(
    session: KgSessionRecord,
    credential: any,
    operation: OperationContext,
    edition: KgGradeEdition,
    reportDelta?: { d_sec: number; diff_sec: number },
    suppressAuthMismatchWarn = false,
  ): Promise<GradeRpcOutcome> {
    const device = this.client.getDevice()
    const clienttime = Math.floor(Date.now() / 1000)
    const userid = Number(session.userid)
    const uuid32 = normalizeUuid32(device.guid)
    const isLite = edition === 'lite'
    const appid = isLite ? '3116' : String(KG_APPID)
    const clientver = isLite ? KG_GRADE_CLIENTVER : String(KG_CLIENTVER)
    const salt = isLite ? KG_CONCEPT_SALT : KG_ANDROID_SALT
    const key = md5Hex(`${appid}${salt}${clientver}${clienttime}`)
    const dfid = device.dfid || '-'

    const dataMap: Record<string, unknown> = {
      mid: device.mid,
      type: 1,
      uuid: uuid32,
      userid,
      appid,
      clientver,
      clienttime,
      key,
    }

    if (reportDelta) {
      const d_sec = Math.max(0, Math.floor(reportDelta.d_sec))
      const diff_sec = Math.max(1, Math.floor(reportDelta.diff_sec))
      const checkMd5 = md5Hex(`${d_sec}${diff_sec}00`)
      dataMap.p = rsaRawEncryptHex({ token: session.token, md5: checkMd5 }, isLite).toUpperCase()
      dataMap.d_sec = d_sec
      dataMap.diff_sec = diff_sec
      dataMap.y_type = 0
      dataMap.m_type = 0
    } else {
      dataMap.p = rsaRawEncryptHex(JSON.stringify({ clienttime, userid }), isLite).toUpperCase()
    }

    const makeHeaders = (withRouter: boolean): Record<string, string> => ({
      'Content-Type': 'text/plain; charset=ISO-8859-1',
      'User-Agent': `Android15-1070-${clientver}-201-0-get_user_grade_info-wifi`,
      dfid,
      clienttime: String(clienttime),
      mid: device.mid,
      'KG-THash': Math.floor(Math.random() * 0xfffffff)
        .toString(16)
        .padStart(7, '0'),
      'KG-Rec': '1',
      'KG-RC': '1',
      ...(withRouter ? { 'x-router': 'userinfo.user.kugou.com' } : {}),
    })

    const allowErrorCodes = suppressAuthMismatchWarn ? [20017, 20018] : undefined

    // Try HTTPS gateway router first; ONLY fall back to direct `http://userinfo.user.kugou.com`
    // when gateway transport failed (`resp === null`), NEVER when upstream already returned JSON!
    let resp = await this.client
      .request<any>({
        path: '/v2/get_grade_info',
        method: 'POST',
        params: { dfid },
        data: dataMap,
        encryptType: 'none',
        clearDefaultParams: true,
        clearDefaultHeaders: true,
        headers: makeHeaders(true),
        session,
        credential,
        operation,
        silentPermission: Boolean(reportDelta),
        ignoreAuthExpiry: true,
        allowErrorCodes,
      })
      .catch((err) => {
        if (err instanceof KgApiError && err.code === 'PERMISSION_DENIED') {
          throw err
        }
        return null
      })

    if (resp === null) {
      resp = await this.client
        .request<any>({
          baseURL: 'http://userinfo.user.kugou.com',
          path: '/v2/get_grade_info',
          method: 'POST',
          params: { dfid },
          data: dataMap,
          encryptType: 'none',
          clearDefaultParams: true,
          clearDefaultHeaders: true,
          headers: makeHeaders(false),
          session,
          credential: null,
          operation,
          silentPermission: Boolean(reportDelta),
          ignoreAuthExpiry: true,
          allowErrorCodes,
        })
        .catch((err) => {
          if (err instanceof KgApiError && err.code === 'PERMISSION_DENIED') {
            throw err
          }
          return null
        })
    }

    const errCode = Number(resp?.error_code ?? resp?.errcode ?? resp?.err_code ?? 0)
    const errMsg = String(resp?.error_msg || resp?.errmsg || resp?.error || resp?.msg || '')
    const accepted = Boolean(resp && Number(resp.status) === 1 && errCode === 0)
    const grade = this.parseGradePayloadData(resp?.data)

    return {
      accepted,
      errCode,
      errMsg,
      edition,
      grade,
    }
  }

  /**
   * Queries or increments KuGou official listening grade duration (`/v2/get_grade_info`, `userinfo.user.kugou.com`),
   * matching the active token's edition (`1005` Standard vs `3116` Concept Lite) with automatic cross-edition fallback!
   *
   * Upstream field semantics:
   * - `data.d_sec`: cumulative listening duration in **seconds** (e.g. `125755`) — MUST be sent back as `d_sec` baseline!
   * - `data.duration`: cumulative listening duration in **minutes** (e.g. `2095 = floor(125755 / 60)`).
   * - `data.p_grade`: official listening grade level (e.g. `3`), with `p_current_point`, `p_grade_point`, `p_next_grade_point`.
   */
  private async queryOrReportGradeInfo(
    session: KgSessionRecord,
    credential: any,
    operation: OperationContext,
    reportDelta?: { d_sec: number; diff_sec: number },
  ): Promise<GradeRpcOutcome> {
    const primaryEdition = this.resolveInitialGradeEdition(session)
    const hasConfirmedEdition = Boolean(
      session.token && this.gradeEditionByToken.has(session.token),
    )

    const first = await this.sendSingleGradeRequest(
      session,
      credential,
      operation,
      primaryEdition,
      reportDelta,
      Boolean(reportDelta && !hasConfirmedEdition),
    )

    if (first.accepted) {
      if (reportDelta && session.token) {
        this.gradeEditionByToken.set(session.token, primaryEdition)
      }
      return first
    }

    // If token-edition mismatch (`20017` / `20018`) occurred, probe the alternate edition once
    // (e.g. Concept `3116` Cookie user whose initial `'standard'` probe returned `20018`),
    // re-aligning `d_sec` to `altEdition`'s own server baseline first!
    if (reportDelta && (first.errCode === 20017 || first.errCode === 20018)) {
      const altEdition: KgGradeEdition = primaryEdition === 'standard' ? 'lite' : 'standard'
      const altBaseline = await this.sendSingleGradeRequest(
        session,
        credential,
        operation,
        altEdition,
        undefined,
        true,
      )
      const alignedReportDelta =
        altBaseline.grade && altBaseline.grade.durationSec >= 0
          ? { d_sec: altBaseline.grade.durationSec, diff_sec: reportDelta.diff_sec }
          : reportDelta
      const second = await this.sendSingleGradeRequest(
        session,
        credential,
        operation,
        altEdition,
        alignedReportDelta,
        false,
      )
      if (second.accepted) {
        this.gradeLedgerByUser.delete(session.userid)
        if (session.token) {
          this.gradeEditionByToken.set(session.token, altEdition)
          if (altEdition === 'standard') {
            this.unsupportedConceptTokens.add(session.token)
          }
        }
        return second
      }
      return second
    }

    return first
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
        const useConcept = this.canUseConceptYouthEndpoints(session)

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

        const [gradeOutcome, rankRes, youthHistRes, appHistRes] = await Promise.all([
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
              if (
                err instanceof KgApiError &&
                (err.code === 'AUTH_EXPIRED' || err.code === 'PERMISSION_DENIED')
              ) {
                throw err
              }
              return null
            }),
          useConcept
            ? this.client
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
                  allowErrorCodes: [20017, 20018, 51002],
                })
                .catch(() => null)
            : Promise.resolve(null),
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

        this.noteConceptYouthResponse(session, youthHistRes)
        const gradeInfo = gradeOutcome.grade

        if (gradeInfo) {
          const ledger = this.gradeLedgerByUser.get(session.userid)
          const authoritativeSec =
            ledger && ledger.unconfirmedCount < 2 && ledger.ledgerSec > gradeInfo.durationSec
              ? ledger.ledgerSec
              : gradeInfo.durationSec
          this.scrobbleStatus.serverBaseDurationSec = authoritativeSec
          if (gradeInfo.level > 0) {
            this.scrobbleStatus.serverGradeLevel = gradeInfo.level
          }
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

        const cloudHistRaw = [
          ...(Array.isArray(youthHistRes?.data?.songs) ? youthHistRes.data.songs : []),
          ...(Array.isArray(appHistRes?.data?.songs) ? appHistRes.data.songs : []),
          ...(Array.isArray(appHistRes?.data?.info) ? appHistRes.data.info : []),
        ]

        const mergedRecent: NormalizedTrackInfo[] = [...this.localRecent]
        const seenRecent = new Set(mergedRecent.map((t) => t.hash.toUpperCase()))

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

        const totalSec = Math.max(
          gradeInfo?.durationSec ?? 0,
          this.scrobbleStatus.serverBaseDurationSec ?? 0,
          this.todayReportedSeconds,
        )
        const totalMinutes = Math.max(0, Math.round(totalSec / 60))
        const nextSec =
          gradeInfo?.nextDurationSec || (totalSec > 0 ? Math.round(totalSec * 1.25) : 3600)
        const nextLevelMinutes = Math.max(totalMinutes, Math.round(nextSec / 60))
        const level =
          gradeInfo?.level ||
          this.scrobbleStatus.serverGradeLevel ||
          Math.min(12, Math.max(1, Math.floor(Math.log2(Math.max(1, totalMinutes / 30 + 1))) + 1))
        const progress =
          gradeInfo?.progressPercent ??
          (nextLevelMinutes > 0
            ? Math.min(100, Math.max(5, Math.round((totalMinutes / nextLevelMinutes) * 100)))
            : 100)

        const todayMinutes = Math.max(
          Math.round(this.todayReportedSeconds / 60),
          Math.round(this.scrobbleStatus.sessionReportedSeconds / 60),
        )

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
