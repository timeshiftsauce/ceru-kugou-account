import type {
  MusicTrack,
  OperationContext,
  PluginContext,
} from '@shiqianjiang/ceru-plugin-sdk'
import { PERMISSION_KEYS, PROVIDER_ID } from '../constants.js'
import type { KugouClient } from '../api/client.js'
import { getCachedTrackByHash, toSdkTrackItem } from '../api/normalizer.js'
import type { KugouRecommendService } from '../api/recommend.js'
import type { NormalizedTrackInfo, RadioSnapshot } from '../types.js'
import { toPlainJson } from '../utils/plain.js'

const MAX_SEEN_WINDOW = 500

export class KgRadioController {
  private active = false
  private mode: 'fm' | 'ai' | 'current' = 'fm'
  private batchCount = 0
  private totalAppended = 0
  private seedTrack: any = null
  private seedTitle?: string
  private similarPage = 1
  private backupQueue: { items: any[]; currentTrackRef?: any } | null = null
  private readonly seenHashes: string[] = []
  private readonly seenSet = new Set<string>()
  private readonly radioTrackHashes = new Set<string>()
  private appending = false
  private onStateChange?: () => void

  constructor(
    private readonly ctx: PluginContext,
    private readonly client: KugouClient,
    private readonly recommend: KugouRecommendService,
  ) {}

  setOnStateChange(cb: () => void): void {
    this.onStateChange = cb
  }

  getSnapshot(currentTrackId?: string): RadioSnapshot {
    return {
      active: this.active,
      mode: this.mode,
      batchCount: this.batchCount,
      totalAppended: this.totalAppended,
      ...(this.seedTitle ? { seedTitle: this.seedTitle } : {}),
      ...(currentTrackId ? { currentTrackId } : {}),
      canRestore: Boolean(this.backupQueue && this.backupQueue.items.length > 0),
    }
  }

  private markSeen(hash: string): boolean {
    const key = hash.toUpperCase()
    if (this.seenSet.has(key)) return false
    this.seenSet.add(key)
    this.seenHashes.push(key)
    while (this.seenHashes.length > MAX_SEEN_WINDOW) {
      const evicted = this.seenHashes.shift()
      if (evicted) this.seenSet.delete(evicted)
    }
    return true
  }

  private filterFresh(tracks: NormalizedTrackInfo[]): NormalizedTrackInfo[] {
    const out: NormalizedTrackInfo[] = []
    for (const t of tracks) {
      if (this.markSeen(t.hash)) out.push(t)
    }
    return out
  }

  async start(
    mode: 'fm' | 'ai' | 'current',
    operation: OperationContext,
    explicitSeedTrack?: any,
  ): Promise<RadioSnapshot> {
    await this.client.ensurePermission(PERMISSION_KEYS.PLAYER_CONTROL, operation, {
      required: true,
      contextLabel: '开启酷狗私人漫游电台',
      forceToast: true,
    })
    const canReadPlayer = await this.client
      .ensurePermission(PERMISSION_KEYS.PLAYER_READ, operation, {
        required: false,
        silentToast: true,
      })
      .catch(() => false)

    const readCall = { permissionKey: PERMISSION_KEYS.PLAYER_READ, operation }
    let playerState: any = null

    if (canReadPlayer) {
      const [pState, currentQueue] = await Promise.all([
        this.ctx.player.getState(readCall).catch(() => null),
        this.ctx.queue.get(readCall).catch(() => null),
      ])
      playerState = pState
      if (!this.active && currentQueue && Array.isArray(currentQueue.items) && currentQueue.items.length > 0) {
        this.backupQueue = {
          items: toPlainJson(currentQueue.items),
          currentTrackRef: pState?.track?.ref ? toPlainJson(pState.track.ref) : undefined,
        }
      }
    }

    this.mode = mode
    this.similarPage = 1
    this.seedTrack = null
    this.seedTitle = undefined
    this.radioTrackHashes.clear()

    let seedSdkItem: MusicTrack | null = null

    if (mode === 'current') {
      const seed = explicitSeedTrack
        ? toPlainJson(explicitSeedTrack)
        : playerState?.track
          ? toPlainJson(playerState.track)
          : null
      if (seed) {
        this.seedTrack = seed
        this.seedTitle = String(seed.title || seed.name || '').trim() || undefined
        const seedHash = String(seed.hash || seed.id || seed.ref?.id || seed.songmid || '')
          .trim()
          .toUpperCase()
        if (seedHash) {
          this.markSeen(seedHash)
          const cached = getCachedTrackByHash(seedHash)
          if (cached) {
            seedSdkItem = toSdkTrackItem(cached)
          } else if (/^[0-9A-F]{32}$/.test(seedHash) || seed.ref?.kind === 'track') {
            seedSdkItem = {
              ref: {
                scope: 'provider',
                providerId: PROVIDER_ID,
                kind: 'track',
                id: seedHash,
              },
              title: this.seedTitle || '种子歌曲',
              subtitle: String(seed.artist || seed.subtitle || seed.singer || '未知歌手'),
              playable: true,
              capabilities: ['music.resolve@1', 'music.lyrics@1'],
              metadata: {
                hash: seedHash,
                artists: [String(seed.artist || seed.subtitle || seed.singer || '未知歌手')],
                ...(seed.artworkUrl || seed.img ? { artworkUrl: seed.artworkUrl || seed.img } : {}),
                qualities: ['128k', '320k', 'flac'],
              },
            }
          }
        }
      }
    }

    const rawBatch =
      mode === 'current' && this.seedTrack
        ? await this.recommend.fetchSimilarRoamBatch(this.seedTrack, this.similarPage++, operation)
        : await this.recommend.fetchPersonalFmBatch(mode === 'ai' ? 'ai' : 'normal', operation)

    let fresh = this.filterFresh(rawBatch)
    if (fresh.length === 0 && rawBatch.length > 0) {
      this.seenSet.clear()
      this.seenHashes.length = 0
      fresh = this.filterFresh(rawBatch)
    }

    const queueItems: MusicTrack[] = toPlainJson([
      ...(seedSdkItem ? [seedSdkItem] : []),
      ...fresh.map((t) => toSdkTrackItem(t)),
    ])

    if (queueItems.length === 0) {
      throw new Error('暂未获取到可用的酷狗电台推荐曲目，请稍后重试')
    }

    for (const item of queueItems) {
      this.radioTrackHashes.add(item.ref.id.toUpperCase())
    }

    this.active = true
    this.batchCount = 1
    this.totalAppended = queueItems.length

    const controlCall = { permissionKey: PERMISSION_KEYS.PLAYER_CONTROL, operation }
    await this.ctx.queue.replace(queueItems, controlCall)
    await this.ctx.player.play(queueItems[0].ref, controlCall)

    this.client.log('info', '[radio] 已开启酷狗私人漫游电台', {
      mode,
      seedTitle: this.seedTitle || '',
      initialCount: queueItems.length,
    })

    this.onStateChange?.()
    return this.getSnapshot(queueItems[0]?.ref.id)
  }

  async checkAutoAppend(operation: OperationContext, playerState?: any): Promise<void> {
    if (!this.active || this.appending) return
    const currentRef = playerState?.track?.ref
    if (
      currentRef &&
      (currentRef.providerId !== PROVIDER_ID ||
        !this.radioTrackHashes.has(String(currentRef.id || '').toUpperCase()))
    ) {
      return
    }

    const canRead =
      (await this.ctx.permissions.query({ key: PERMISSION_KEYS.PLAYER_READ })).status === 'granted'
    const canControl =
      (await this.ctx.permissions.query({ key: PERMISSION_KEYS.PLAYER_CONTROL })).status === 'granted'
    if (!canRead || !canControl) return

    const q = await this.ctx.queue
      .get({ permissionKey: PERMISSION_KEYS.PLAYER_READ, operation })
      .catch(() => null)
    if (!q || !Array.isArray(q.items) || q.items.length === 0) return

    const curId = String(currentRef?.id || '').toUpperCase()
    const idx = curId
      ? q.items.findIndex(
          (item: any) =>
            item?.ref?.providerId === PROVIDER_ID &&
            String(item?.ref?.id || '').toUpperCase() === curId,
        )
      : Number((q as any).currentIndex ?? 0)
    const remaining = q.items.length - 1 - Math.max(0, idx)
    if (remaining > 2) return

    this.appending = true
    try {
      const rawBatch =
        this.mode === 'current' && this.seedTrack
          ? await this.recommend.fetchSimilarRoamBatch(this.seedTrack, this.similarPage++, operation)
          : await this.recommend.fetchPersonalFmBatch(this.mode === 'ai' ? 'ai' : 'normal', operation)

      const fresh = this.filterFresh(rawBatch)
      if (fresh.length === 0) return

      const items = toPlainJson(fresh.map((t) => toSdkTrackItem(t)))
      for (const item of items) {
        this.radioTrackHashes.add(item.ref.id.toUpperCase())
      }
      await this.ctx.queue.append(items, {
        permissionKey: PERMISSION_KEYS.PLAYER_CONTROL,
        operation,
      })
      this.batchCount++
      this.totalAppended += items.length
      this.client.log('info', '[radio] 酷狗电台已无感续歌', {
        mode: this.mode,
        appended: items.length,
        batchCount: this.batchCount,
      })
      this.onStateChange?.()
    } catch (err) {
      this.client.log('warn', '[radio] 酷狗电台自动续歌失败', {
        message: err instanceof Error ? err.message : String(err),
      })
    } finally {
      this.appending = false
    }
  }

  async stop(restoreQueue = true, operation?: OperationContext): Promise<RadioSnapshot> {
    const wasActive = this.active
    this.active = false
    const backup = this.backupQueue
    this.backupQueue = null
    this.radioTrackHashes.clear()

    if (wasActive && restoreQueue && backup && backup.items.length > 0 && operation) {
      const granted = await this.client
        .ensurePermission(PERMISSION_KEYS.PLAYER_CONTROL, operation, {
          required: false,
          silentToast: true,
        })
        .catch(() => false)
      if (granted) {
        const controlCall = { permissionKey: PERMISSION_KEYS.PLAYER_CONTROL, operation }
        await this.ctx.queue.replace(toPlainJson(backup.items), controlCall).catch(() => {})
        const targetRef = backup.currentTrackRef || backup.items[0]?.ref
        if (targetRef) {
          await this.ctx.player.play(toPlainJson(targetRef), controlCall).catch(() => {})
        }
      }
    }

    this.onStateChange?.()
    return this.getSnapshot()
  }
}
