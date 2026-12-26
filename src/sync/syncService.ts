import type {
  ContentEntity,
  MusicTrack,
  OperationContext,
  Page,
  PlaylistReference,
  PluginContext,
} from '@shiqianjiang/ceru-plugin-sdk'
import { PERMISSION_KEYS, PROVIDER_ID } from '../constants.js'
import type { KgAuthManager } from '../api/auth.js'
import type { KugouClient } from '../api/client.js'
import type { KugouLibraryApi } from '../api/library.js'
import { normalizeKgSong, toSdkTrackItem } from '../api/normalizer.js'
import type { KugouPlaylistApi } from '../api/playlist.js'
import type { NormalizedTrackInfo, PluginRuntimeSettings } from '../types.js'
import { toPlainJson } from '../utils/plain.js'

export class KgLibrarySyncService {
  private readonly suppressedEchoIds = new Map<string, number>()
  private lastHeartRequestAt = 0
  private lastHeartErrorToastAt = 0
  private onLibraryMutated?: () => void

  constructor(
    private readonly ctx: PluginContext,
    private readonly client: KugouClient,
    private readonly auth: KgAuthManager,
    private readonly libraryApi: KugouLibraryApi,
    private readonly playlistApi: KugouPlaylistApi,
    private readonly getSettings: () => PluginRuntimeSettings,
  ) {}

  setOnLibraryMutated(cb: () => void): void {
    this.onLibraryMutated = cb
  }

  private suppressSelfEcho(hash: string): void {
    const key = hash.toUpperCase()
    this.suppressedEchoIds.set(key, Date.now() + 8000)
  }

  private isSelfEchoSuppressed(hash: string): boolean {
    const key = hash.toUpperCase()
    const until = this.suppressedEchoIds.get(key)
    if (!until) return false
    if (Date.now() > until) {
      this.suppressedEchoIds.delete(key)
      return false
    }
    return true
  }

  /**
   * Real-time heart interception hook (`track.like`)
   * with self-echo suppression, rate-limit spacing, and native Host Toast feedback!
   */
  async handleInterceptedFavorite(
    kind: 'add' | 'remove',
    tracks: any[],
    operation: OperationContext,
  ): Promise<void> {
    if (!this.getSettings().syncLikeOnHeart) return
    const session = await this.auth.getActiveSession()
    if (!session) return

    const kgTargets: Array<{ hash: string; title?: string; artist?: string }> = []
    for (const item of tracks) {
      const ref = item?.ref || item?.pluginResource || item
      const providerId = String(ref?.providerId || item?.source || '').trim()
      if (providerId !== PROVIDER_ID) continue
      const hash = String(ref?.id || item?.hash || item?.songmid || '')
        .trim()
        .toUpperCase()
      if (!/^[0-9A-F]{32}$/.test(hash)) continue
      if (this.isSelfEchoSuppressed(hash)) continue
      kgTargets.push({
        hash,
        title: item?.title || item?.name,
        artist: item?.subtitle || item?.singer,
      })
    }

    if (kgTargets.length === 0) return

    const waitMs = 900 - (Date.now() - this.lastHeartRequestAt)
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs))
    }
    this.lastHeartRequestAt = Date.now()

    try {
      const favList = await this.libraryApi.resolveFavoritesPlaylist(operation)
      const listid = favList.listid || 2
      if (kind === 'add') {
        await this.libraryApi.addTracksToPlaylist(listid, kgTargets, operation)
        void this.ctx.ui
          .toast({
            level: 'success',
            message:
              kgTargets.length === 1
                ? '已同步收藏至酷狗音乐「我喜欢」'
                : `已同步收藏 ${kgTargets.length} 首歌曲至酷狗音乐「我喜欢」`,
          })
          .catch(() => {})
      } else {
        await this.libraryApi.removeTracksFromPlaylist(
          listid,
          kgTargets.map((t) => ({ hash: t.hash })),
          operation,
        )
        void this.ctx.ui
          .toast({
            level: 'info',
            message: '已从酷狗音乐「我喜欢」移除收藏',
          })
          .catch(() => {})
      }
      this.onLibraryMutated?.()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.client.log('warn', '[sync] 同步红心状态到酷狗失败', {
        kind,
        count: kgTargets.length,
        message: msg,
      })
      if (Date.now() - this.lastHeartErrorToastAt >= 12_000) {
        this.lastHeartErrorToastAt = Date.now()
        void this.ctx.ui
          .toast({
            level: 'warning',
            message: `同步红心到酷狗失败：${msg}`,
          })
          .catch(() => {})
      }
    }
  }

  private async listAllLocalFavorites(operation: OperationContext): Promise<ContentEntity[]> {
    const all: ContentEntity[] = []
    let cursor = ''
    const readCall = { permissionKey: PERMISSION_KEYS.LIBRARY_READ, operation }
    for (let guard = 0; guard < 50; guard++) {
      const page: Page<ContentEntity> = await this.ctx.favorites.list(cursor, readCall)
      const items = Array.isArray(page?.items) ? page.items : []
      all.push(...items)
      if (!page?.nextCursor || page.nextCursor === cursor || items.length === 0) break
      cursor = String(page.nextCursor)
    }
    return all
  }

  async syncKgFavoritesToLocal(
    removeStale: boolean,
    operation: OperationContext,
  ): Promise<{ added: number; removed: number; totalKgLikes: number }> {
    await this.client.ensurePermission(PERMISSION_KEYS.LIBRARY_READ, operation, {
      required: true,
      contextLabel: '读取澜音本地「我的喜欢」',
      forceToast: true,
    })
    await this.client.ensurePermission(PERMISSION_KEYS.LIBRARY_WRITE, operation, {
      required: true,
      contextLabel: '同步酷狗「我喜欢」到本地收藏',
      forceToast: true,
    })
    if (removeStale) {
      await this.client.ensurePermission(PERMISSION_KEYS.LIBRARY_DELETE, operation, {
        required: true,
        contextLabel: '清理本地已取消收藏的酷狗曲目',
        forceToast: true,
      })
    }

    const favSummary = await this.libraryApi.resolveFavoritesPlaylist(operation)
    const listid = favSummary.listid || 2
    const kgTracks: NormalizedTrackInfo[] = []
    const kgHashSet = new Set<string>()

    for (let page = 1; page <= 15; page++) {
      const res = await this.playlistApi.fetchPlaylistPage(`list_${listid}`, page, 200, operation, {
        force: page === 1,
        listid,
      })
      for (const t of res.tracks) {
        const upper = t.hash.toUpperCase()
        if (!kgHashSet.has(upper)) {
          kgHashSet.add(upper)
          kgTracks.push(t)
        }
      }
      if (!res.hasMore || res.tracks.length === 0) break
    }

    const favCap = await this.ctx.capabilities.get('favorites').catch(() => ({
      available: false,
      methods: [] as string[],
    }))
    const hasModernFavorites =
      Boolean(favCap?.available) &&
      (!favCap.methods || ['list', 'add', 'remove'].every((m) => favCap.methods!.includes(m)))

    const writeCall = { permissionKey: PERMISSION_KEYS.LIBRARY_WRITE, operation }

    if (hasModernFavorites && this.ctx.favorites) {
      const localFavs = await this.listAllLocalFavorites(operation)
      const localKgHashes = new Set<string>()
      const staleLocalTargets: ContentEntity[] = []

      for (const item of localFavs) {
        if (item?.ref?.providerId !== PROVIDER_ID) continue
        const upper = String(item.ref.id || '').trim().toUpperCase()
        if (!upper) continue
        localKgHashes.add(upper)
        if (removeStale && !kgHashSet.has(upper)) {
          staleLocalTargets.push(item)
        }
      }

      const toAdd = kgTracks.filter((t) => !localKgHashes.has(t.hash.toUpperCase()))
      for (const t of toAdd) this.suppressSelfEcho(t.hash)
      for (const item of staleLocalTargets) this.suppressSelfEcho(item.ref.id)

      if (toAdd.length > 0) {
        const sdkItems = toPlainJson(toAdd.map((t) => toSdkTrackItem(t)))
        for (let i = 0; i < sdkItems.length; i += 100) {
          await this.ctx.favorites.add(sdkItems.slice(i, i + 100), writeCall)
        }
      }

      if (staleLocalTargets.length > 0) {
        const plainStale = toPlainJson(staleLocalTargets)
        for (let i = 0; i < plainStale.length; i += 100) {
          await this.ctx.favorites.remove(plainStale.slice(i, i + 100), writeCall)
        }
      }

      this.client.log('info', '[sync] 已同步酷狗我喜欢到本地我的喜欢', {
        added: toAdd.length,
        removed: staleLocalTargets.length,
        totalKgLikes: kgTracks.length,
      })
      return {
        added: toAdd.length,
        removed: staleLocalTargets.length,
        totalKgLikes: kgTracks.length,
      }
    }

    // Fallback via `ctx.library.playlists`
    const localPlaylists = await this.listHostLocalPlaylists(operation, { interactive: true })
    const favPlaylist = localPlaylists.find(
      (p) => p.location === 'local' && (p.name === '我的喜欢' || p.name === '我喜欢的音乐'),
    )
    if (!favPlaylist) {
      throw new Error('未找到澜音本地「我的喜欢」歌单，请先在歌单页点一次红心创建它')
    }
    const targetRef: PlaylistReference = { id: favPlaylist.id, location: 'local' }
    const existing = await this.readAllPlaylistTracks(targetRef, operation)
    const localKgHashes = new Set<string>()
    const stale: ContentEntity[] = []
    for (const item of existing) {
      if (item?.ref?.providerId === PROVIDER_ID) {
        const upper = String(item.ref.id || '').toUpperCase()
        localKgHashes.add(upper)
        if (removeStale && !kgHashSet.has(upper)) stale.push(item)
      }
    }
    const missing = kgTracks.filter((t) => !localKgHashes.has(t.hash.toUpperCase()))
    let added = 0
    if (missing.length > 0) {
      const res = await this.ctx.library.playlists.import({
        target: targetRef,
        suggestedName: favPlaylist.name,
        items: toPlainJson(missing.map((t) => toSdkTrackItem(t))),
        requestId: `kg-fav-${Date.now().toString(36)}`,
        permissionKey: PERMISSION_KEYS.LIBRARY_WRITE,
        operation,
      })
      if (res && !res.cancelled) added = Number(res.added || 0)
    }
    let removed = 0
    if (removeStale && stale.length > 0) {
      const delRes = await this.ctx.library.playlists.removeTracks({
        target: targetRef,
        items: toPlainJson(stale),
        permissionKey: PERMISSION_KEYS.LIBRARY_DELETE,
        operation,
      })
      removed = Number(delRes?.removed || 0)
    }
    return { added, removed, totalKgLikes: kgTracks.length }
  }

  /**
   * Lists CeruMusic local/cloud playlists and probes `getTracks(cursor='0', limit=1)` when `trackCount` is omitted
   * so local playlists never display `0 首` inaccurately!
   */
  async listHostLocalPlaylists(
    operation: OperationContext,
    options?: { interactive?: boolean },
  ): Promise<{ id: string; name: string; trackCount: number; location: 'local' | 'cloud' }[]> {
    const granted = await this.client
      .ensurePermission(PERMISSION_KEYS.LIBRARY_READ, operation, {
        required: Boolean(options?.interactive),
        silentToast: !options?.interactive,
        skipPrompt: !options?.interactive,
      })
      .catch(() => false)
    if (!granted || !this.ctx.library?.playlists) return []

    const entries: {
      id: string
      name: string
      trackCount: number
      hasExplicitCount: boolean
      location: 'local' | 'cloud'
    }[] = []
    const seenKeys = new Set<string>()

    const collectLocation = async (location: 'local' | 'cloud') => {
      let cursor: string | undefined
      for (let guard = 0; guard < 20; guard++) {
        const page = await this.ctx.library.playlists.list({
          location,
          ...(cursor ? { cursor } : {}),
          permissionKey: PERMISSION_KEYS.LIBRARY_READ,
          operation,
        })
        for (const item of page.items || []) {
          const loc: 'local' | 'cloud' = item.ref.location === 'cloud' ? 'cloud' : 'local'
          const key = `${loc}:${item.ref.id}`
          if (seenKeys.has(key)) continue
          seenKeys.add(key)
          const hasExplicitCount =
            typeof item.trackCount === 'number' && Number.isFinite(item.trackCount)
          entries.push({
            id: item.ref.id,
            name: item.name,
            trackCount: hasExplicitCount ? Math.max(0, Math.floor(item.trackCount!)) : 0,
            hasExplicitCount,
            location: loc,
          })
        }
        if (!page.nextCursor || page.nextCursor === cursor) break
        cursor = page.nextCursor
      }
    }

    await collectLocation('local').catch(() => {})
    await collectLocation('cloud').catch(() => {})

    const missing = entries.filter((e) => !e.hasExplicitCount)
    for (let i = 0; i < missing.length; i += 6) {
      const batch = missing.slice(i, i + 6)
      await Promise.all(
        batch.map(async (entry) => {
          try {
            const probe = await this.ctx.library.playlists.getTracks({
              target: { id: entry.id, location: entry.location },
              cursor: '0',
              limit: 1,
              permissionKey: PERMISSION_KEYS.LIBRARY_READ,
              operation,
            })
            const total =
              typeof probe?.totalEstimate === 'number' && Number.isFinite(probe.totalEstimate)
                ? probe.totalEstimate
                : Array.isArray(probe?.items)
                  ? probe.items.length
                  : 0
            entry.trackCount = Math.max(0, Math.floor(total))
          } catch {
            // Keep 0 if unreadable
          }
        }),
      )
    }

    return entries.map(({ id, name, trackCount, location }) => ({
      id,
      name,
      trackCount,
      location,
    }))
  }

  private async readAllPlaylistTracks(
    target: PlaylistReference,
    operation: OperationContext,
  ): Promise<ContentEntity[]> {
    const out: ContentEntity[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 50; guard++) {
      const page = await this.ctx.library.playlists.getTracks({
        target,
        ...(cursor ? { cursor } : {}),
        limit: 100,
        permissionKey: PERMISSION_KEYS.LIBRARY_READ,
        operation,
      })
      for (const item of page.items || []) out.push(item)
      if (!page.nextCursor || page.nextCursor === cursor) break
      cursor = page.nextCursor
    }
    return out
  }

  async pullKgPlaylistToLocal(
    playlistId: string,
    playlistName: string | undefined,
    operation: OperationContext,
  ): Promise<{ name: string; importedCount: number }> {
    await this.client.ensurePermission(PERMISSION_KEYS.LIBRARY_WRITE, operation, {
      required: true,
      contextLabel: '导入酷狗歌单到澜音本地歌单',
      forceToast: true,
    })

    const allTracks: NormalizedTrackInfo[] = []
    const seen = new Set<string>()
    let resolvedName = playlistName || ''

    for (let page = 1; page <= 15; page++) {
      const res = await this.playlistApi.fetchPlaylistPage(playlistId, page, 150, operation)
      if (!resolvedName && res.summary?.name) resolvedName = res.summary.name
      for (const t of res.tracks) {
        if (!seen.has(t.hash)) {
          seen.add(t.hash)
          allTracks.push(t)
        }
      }
      if (!res.hasMore || res.tracks.length === 0) break
    }

    if (allTracks.length === 0) {
      throw new Error('该酷狗歌单暂无可导入曲目')
    }

    const finalName = resolvedName || `酷狗歌单 ${playlistId}`
    const sdkItems: MusicTrack[] = toPlainJson(allTracks.map((t) => toSdkTrackItem(t)))
    const res = await this.ctx.library.playlists.import({
      suggestedName: finalName,
      items: sdkItems,
      requestId: `kg-pull-${playlistId}-${Date.now().toString(36)}`,
      permissionKey: PERMISSION_KEYS.LIBRARY_WRITE,
      operation,
    })

    const importedCount = res && !res.cancelled ? Number(res.added || sdkItems.length) : 0
    this.client.log('info', '[sync] 已拉取酷狗歌单到本地歌单', {
      playlistId,
      name: finalName,
      importedCount,
    })
    return { name: finalName, importedCount }
  }

  async pushLocalPlaylistToKg(
    localPlaylistId: string,
    targetKgListId: number,
    operation: OperationContext,
  ): Promise<{ pushedCount: number; skippedCount: number }> {
    await this.client.ensurePermission(PERMISSION_KEYS.LIBRARY_READ, operation, {
      required: true,
      contextLabel: '读取澜音本地歌单曲目',
      forceToast: true,
    })

    const localTracks = await this.readAllPlaylistTracks(
      { id: localPlaylistId, location: 'local' },
      operation,
    )

    const toPush: Array<{ hash: string; title?: string; artist?: string }> = []
    let skipped = 0

    for (const tr of localTracks) {
      if (tr?.ref?.providerId === PROVIDER_ID && /^[0-9A-F]{32}$/i.test(String(tr.ref.id || ''))) {
        toPush.push({
          hash: String(tr.ref.id).toUpperCase(),
          title: tr.title,
          artist: tr.subtitle,
        })
        continue
      }
      const query = `${tr?.title || ''} ${tr?.subtitle || ''}`.trim()
      if (!query) {
        skipped++
        continue
      }
      const searchRes = await this.client
        .request<any>({
          path: '/v2/search/song',
          method: 'GET',
          router: 'complexsearch.kugou.com',
          params: {
            keyword: query,
            page: 1,
            pagesize: 1,
            platform: 'AndroidFilter',
            iscorrection: 1,
            privilegefilter: 0,
            area_code: 1,
          },
          operation,
        })
        .catch(() => null)
      const matched = normalizeKgSong(searchRes?.data?.lists?.[0])
      if (matched?.hash) {
        toPush.push({
          hash: matched.hash,
          title: matched.title,
          artist: matched.artists.map((a) => a.name).join('、'),
        })
      } else {
        skipped++
      }
    }

    if (toPush.length === 0) {
      throw new Error('所选本地歌单中未找到可同步到酷狗的曲目')
    }

    await this.libraryApi.addTracksToPlaylist(targetKgListId, toPush, operation)
    this.onLibraryMutated?.()
    this.client.log('info', '[sync] 已推送本地歌单曲目到酷狗自建歌单', {
      localPlaylistId,
      targetKgListId,
      pushedCount: toPush.length,
      skippedCount: skipped,
    })
    return { pushedCount: toPush.length, skippedCount: skipped }
  }
}
