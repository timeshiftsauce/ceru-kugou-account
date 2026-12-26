import type { OperationContext } from '@shiqianjiang/ceru-plugin-sdk'
import { KG_APPID, KG_CLIENTVER, KG_CLOUD_BASE } from '../constants.js'
import {
  decodeKgAesOrJsonBytes,
  playlistAesEncrypt,
  playlistAesEncryptCloudPage,
  rsaPkcs1EncryptHex,
  signParamsKey,
  toUint8Bytes,
} from '../crypto/kugouCrypto.js'
import type {
  KgCloudDriveState,
  KgPlaylistSummary,
  NormalizedTrackInfo,
} from '../types.js'
import type { KgAuthManager } from './auth.js'
import type { KugouCatalogApi } from './catalog.js'
import { KgApiError, type KugouClient } from './client.js'
import {
  getCachedTrackByHash,
  normalizeKgPlaylist,
  normalizeKgSong,
  toHubTrack,
} from './normalizer.js'
import type { KugouPlaylistApi } from './playlist.js'

export class KugouLibraryApi {
  constructor(
    private readonly client: KugouClient,
    private readonly auth: KgAuthManager,
    private readonly catalog: KugouCatalogApi,
    private readonly playlistApi: KugouPlaylistApi,
  ) {}

  async listUserPlaylists(operation: OperationContext): Promise<KgPlaylistSummary[]> {
    return this.auth.withAuthRetry(
      operation,
      async ({ session, credential }) => {
        if (!session) throw new KgApiError('AUTH_REQUIRED', '请先登录酷狗音乐账号')

        const resp = await this.client.request<any>({
          path: '/v7/get_all_list',
          method: 'POST',
          router: 'cloudlist.service.kugou.com',
          params: {
            plat: 1,
            userid: Number(session.userid),
            token: session.token,
          },
          data: {
            userid: session.userid,
            token: session.token,
            total_ver: 979,
            type: 2,
            page: 1,
            pagesize: 100,
          },
          session,
          credential,
          operation,
          permissionContext: '读取酷狗音乐个人歌单',
        })

        const rawInfo = Array.isArray(resp?.data?.info) ? resp.data.info : []
        const out: KgPlaylistSummary[] = []
        for (const raw of rawInfo) {
          // Filter out empty system default folders other than「我喜欢」
          const name = String(raw?.name || '').trim()
          if (name === '默认收藏' && Number(raw?.count || 0) === 0) continue
          const normalized = normalizeKgPlaylist(raw, session.userid)
          if (normalized) {
            // Use `list_<listid>` as primary ID for user-owned playlists without public collection_ GID
            if (normalized.owned && normalized.listid && !normalized.globalCollectionId.startsWith('collection_')) {
              normalized.id = `list_${normalized.listid}`
              normalized.globalCollectionId = normalized.id
            }
            this.playlistApi.rememberPlaylistSummary(normalized)
            out.push(normalized)
          }
        }

        // Put「我喜欢」first, followed by owned playlists, then subscribed playlists
        out.sort((a, b) => {
          if (a.isFavorite !== b.isFavorite) return a.isFavorite ? -1 : 1
          if (a.owned !== b.owned) return a.owned ? -1 : 1
          return 0
        })
        return out
      },
      { required: true },
    )
  }

  async resolveFavoritesPlaylist(operation: OperationContext): Promise<KgPlaylistSummary> {
    const lists = await this.listUserPlaylists(operation)
    const fav = lists.find((p) => p.isFavorite || p.listid === 2 || p.name === '我喜欢')
    if (fav && fav.listid) return fav
    // Standard KuGou account default favorite `listid` is `2`
    return {
      id: 'list_2',
      globalCollectionId: 'list_2',
      listid: 2,
      name: '我喜欢',
      author: '我',
      artworkUrl: '',
      description: '酷狗音乐我喜欢',
      trackCount: 0,
      owned: true,
      isFavorite: true,
    }
  }

  async addTracksToPlaylist(
    listid: number,
    tracks: Array<{
      hash: string
      title?: string
      artist?: string
      albumId?: string | number
      mixsongid?: number
    }>,
    operation: OperationContext,
  ): Promise<{ added: number }> {
    if (!tracks.length) return { added: 0 }

    return this.auth.withAuthRetry(
      operation,
      async ({ session, credential }) => {
        if (!session) throw new KgApiError('AUTH_REQUIRED', '请先登录酷狗音乐账号')

        const resources: any[] = []
        for (const item of tracks) {
          const cleanHash = String(item.hash || '').trim().toUpperCase()
          if (!/^[0-9A-F]{32}$/.test(cleanHash)) continue
          const cached = getCachedTrackByHash(cleanHash)
          const mixId =
            item.mixsongid ||
            cached?.mixsongid ||
            (await this.catalog.resolveMixSongId({ hash: cleanHash }, operation).catch(() => 0))
          const albumNum = Number(item.albumId ?? cached?.albumId ?? 0) || 0
          const artist = item.artist || cached?.artists.map((a) => a.name).join('、') || ''
          const title = item.title || cached?.title || cleanHash.slice(0, 8)
          const fullName = artist ? `${artist} - ${title}` : title

          resources.push({
            number: 1,
            name: fullName,
            hash: cleanHash.toLowerCase(),
            size: cached?.qualitySizes?.['128k'] || 0,
            sort: 0,
            timelen: cached?.durationMs || 0,
            bitrate: 128,
            album_id: albumNum,
            mixsongid: mixId || 0,
          })
        }

        if (resources.length === 0) return { added: 0 }

        const clienttime = Math.floor(Date.now() / 1000)
        // KuGou supports up to 100 songs per batch
        let added = 0
        for (let i = 0; i < resources.length; i += 80) {
          const batch = resources.slice(i, i + 80)
          const resp = await this.client.request<any>({
            path: '/cloudlist.service/v6/add_song',
            method: 'POST',
            params: {
              last_time: clienttime,
              last_area: 'gztx',
              userid: session.userid,
              token: session.token,
            },
            data: {
              userid: session.userid,
              token: session.token,
              listid: Number(listid),
              list_ver: 0,
              type: 0,
              slow_upload: 1,
              scene: 'false;null',
              data: batch,
            },
            session,
            credential,
            operation,
            permissionContext: '添加歌曲到酷狗歌单',
          })

          if (Number(resp?.status) === 0 && Number(resp?.error_code) > 0) {
            throw new KgApiError('NETWORK_ERROR', resp?.error_msg || `添加歌曲到酷狗歌单失败 (${resp?.error_code})`)
          }
          added += batch.length
        }

        this.playlistApi.invalidatePlaylistCache(`list_${listid}`)
        this.playlistApi.invalidatePlaylistCache()
        this.client.log('info', '[library] 已向酷狗歌单添加歌曲', { listid, added })
        return { added }
      },
      { required: true },
    )
  }

  async removeTracksFromPlaylist(
    listid: number,
    targets: Array<{ hash?: string; fileId?: number }>,
    operation: OperationContext,
  ): Promise<{ removed: number }> {
    if (!targets.length) return { removed: 0 }

    return this.auth.withAuthRetry(
      operation,
      async ({ session, credential }) => {
        if (!session) throw new KgApiError('AUTH_REQUIRED', '请先登录酷狗音乐账号')

        const fileIds = new Set<number>()
        const unresolvedHashes = new Set<string>()
        for (const t of targets) {
          if (t.fileId && t.fileId > 0) {
            fileIds.add(t.fileId)
          } else if (t.hash) {
            const upper = t.hash.trim().toUpperCase()
            const cached = getCachedTrackByHash(upper)
            if (cached?.fileId && cached.fileId > 0) {
              fileIds.add(cached.fileId)
            } else if (/^[0-9A-F]{32}$/.test(upper)) {
              unresolvedHashes.add(upper)
            }
          }
        }

        // Resolve `fileid` from user's cloud playlist if only `hash` was provided (e.g. heart toggle)
        if (unresolvedHashes.size > 0) {
          const pageRes = await this.playlistApi
            .fetchPlaylistPage(`list_${listid}`, 1, 300, operation, {
              force: true,
              listid,
            })
            .catch(() => null)
          for (const tr of pageRes?.tracks || []) {
            if (unresolvedHashes.has(tr.hash.toUpperCase()) && tr.fileId) {
              fileIds.add(tr.fileId)
            }
          }
        }

        if (fileIds.size === 0) return { removed: 0 }

        const resp = await this.client.request<any>({
          path: '/v4/delete_songs',
          method: 'POST',
          router: 'cloudlist.service.kugou.com',
          data: {
            listid: Number(listid),
            userid: session.userid,
            data: [...fileIds].map((fid) => ({ fileid: fid })),
            type: 0,
            token: session.token,
            list_ver: 0,
          },
          session,
          credential,
          operation,
          permissionContext: '从酷狗歌单移除歌曲',
        })

        if (Number(resp?.status) === 0 && Number(resp?.error_code) > 0) {
          throw new KgApiError('NETWORK_ERROR', resp?.error_msg || '从酷狗歌单移除歌曲失败')
        }

        this.playlistApi.invalidatePlaylistCache(`list_${listid}`)
        this.playlistApi.invalidatePlaylistCache()
        this.client.log('info', '[library] 已从酷狗歌单移除歌曲', { listid, removed: fileIds.size })
        return { removed: fileIds.size }
      },
      { required: true },
    )
  }

  async createPlaylist(name: string, operation: OperationContext): Promise<KgPlaylistSummary> {
    const cleanName = name.trim()
    if (!cleanName) throw new KgApiError('INVALID_INPUT', '请输入新歌单名称')

    return this.auth.withAuthRetry(
      operation,
      async ({ session, credential }) => {
        if (!session) throw new KgApiError('AUTH_REQUIRED', '请先登录酷狗音乐账号')
        const clienttime = Math.floor(Date.now() / 1000)

        const resp = await this.client.request<any>({
          path: '/cloudlist.service/v5/add_list',
          method: 'POST',
          params: {
            last_time: clienttime,
            last_area: 'gztx',
            userid: session.userid,
            token: session.token,
          },
          data: {
            userid: session.userid,
            token: session.token,
            total_ver: 0,
            name: cleanName,
            type: 0,
            source: 1,
            is_pri: 0,
            from_shupinmv: 0,
          },
          session,
          credential,
          operation,
          permissionContext: '在酷狗音乐新建自建歌单',
        })

        if (Number(resp?.status) !== 1 || !resp?.data) {
          throw new KgApiError('NETWORK_ERROR', resp?.error_msg || '新建酷狗歌单失败')
        }

        const created = normalizeKgPlaylist(resp.data, session.userid) || {
          id: `list_${resp.data.listid}`,
          globalCollectionId: resp.data.global_collection_id || `list_${resp.data.listid}`,
          listid: Number(resp.data.listid),
          name: cleanName,
          author: session.nickname || '我',
          artworkUrl: '',
          description: '',
          trackCount: 0,
          owned: true,
        }
        this.playlistApi.rememberPlaylistSummary(created)
        this.client.log('info', '[library] 已创建酷狗自建歌单', {
          name: cleanName,
          listid: created.listid || 0,
        })
        return created
      },
      { required: true },
    )
  }

  async deletePlaylist(listid: number, operation: OperationContext): Promise<void> {
    if (!listid || listid === 2) {
      throw new KgApiError('INVALID_INPUT', '无法删除「我喜欢」或无效的歌单 ID')
    }

    await this.auth.withAuthRetry(
      operation,
      async ({ session, credential }) => {
        if (!session) throw new KgApiError('AUTH_REQUIRED', '请先登录酷狗音乐账号')
        const clienttime = Math.floor(Date.now() / 1000)
        const aes = playlistAesEncrypt({
          listid: Number(listid),
          total_ver: 0,
          type: 1,
        })
        const p = rsaPkcs1EncryptHex({
          aes: aes.key,
          uid: Number(session.userid) || session.userid,
          token: session.token,
        }).toUpperCase()

        const rawBuf = await this.client.request<ArrayBuffer>({
          path: '/v2/delete_list',
          method: 'POST',
          router: 'cloudlist.service.kugou.com',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          params: {
            clienttime,
            key: signParamsKey(String(clienttime)),
            last_area: 'gztx',
            clientver: KG_CLIENTVER,
            appid: KG_APPID,
            last_time: clienttime,
            p,
          },
          data: aes.str,
          responseMode: 'arraybuffer',
          session,
          credential,
          operation,
          permissionContext: '删除酷狗音乐自建歌单',
        })

        const bytes = toUint8Bytes(rawBuf)
        if (bytes.length > 0) {
          let decoded: any = null
          try {
            decoded = decodeKgAesOrJsonBytes(bytes, aes.key)
          } catch {
            decoded = null
          }
          const errCode = Number(decoded?.error_code ?? decoded?.errcode ?? 0)
          if (decoded && typeof decoded === 'object' && Number(decoded.status) === 0 && errCode > 0) {
            if ([20006, 20018, 20019, 30001].includes(errCode)) {
              throw new KgApiError('AUTH_EXPIRED', decoded.error_msg || '酷狗登录状态已过期', errCode)
            }
            this.client.log('warn', '[library] 删除酷狗自建歌单被网关拒绝', {
              listid,
              errCode,
              errMsg: String(decoded.error_msg || ''),
            })
            throw new KgApiError('NETWORK_ERROR', decoded.error_msg || `删除酷狗歌单失败 (${errCode})`, errCode)
          }
        }
        this.playlistApi.invalidatePlaylistCache(`list_${listid}`)
        this.playlistApi.invalidatePlaylistCache()
        this.client.log('info', '[library] 已删除酷狗自建歌单', { listid })
      },
      { required: true },
    )
  }

  /**
   * Fetches the signed-in user's Personal Music Cloud Disk (`mcloudservice.kugou.com/v1/get_list`).
   */
  async fetchCloudDrive(
    page = 1,
    pagesize = 30,
    operation: OperationContext,
  ): Promise<KgCloudDriveState> {
    return this.auth.withAuthRetry(
      operation,
      async ({ session, credential }) => {
        if (!session) throw new KgApiError('AUTH_REQUIRED', '请先登录酷狗音乐账号')

        const dfid = await this.client.ensureDfid(operation)
        const clienttime = Math.floor(Date.now() / 1000)
        const mid = this.client.getDevice().mid
        const safePage = Math.max(1, page)
        const safeSize = Math.min(100, Math.max(1, pagesize))
        const aes = playlistAesEncryptCloudPage(safePage)
        const p = rsaPkcs1EncryptHex({
          aes: aes.key,
          uid: Number(session.userid) || session.userid,
          token: session.token,
        }).toUpperCase()

        const rawBuf = await this.client.request<ArrayBuffer>({
          baseURL: KG_CLOUD_BASE,
          path: '/v1/get_list',
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          params: {
            dfid,
            mid,
            uuid: '-',
            clienttime,
            key: signParamsKey(String(clienttime), KG_APPID),
            clientver: KG_CLIENTVER,
            appid: KG_APPID,
            pagesize: safeSize,
            getkmr: 1,
            p,
          },
          data: aes.utf8Body,
          encryptType: 'none',
          clearDefaultParams: true,
          responseMode: 'arraybuffer',
          session,
          credential,
          operation,
          permissionContext: '读取酷狗个人音乐云盘',
        })

        const bytes = toUint8Bytes(rawBuf)
        let decoded: any = {}
        if (bytes.length > 0) {
          try {
            decoded = decodeKgAesOrJsonBytes(bytes, aes.key)
          } catch (parseErr) {
            this.client.log('error', '[cloud] 酷狗个人云盘响应解密失败', {
              byteLength: bytes.length,
              message: parseErr instanceof Error ? parseErr.message : String(parseErr),
            })
            throw new KgApiError('NETWORK_ERROR', '解析酷狗个人音乐云盘数据失败')
          }
        }

        const errCode = Number(decoded?.error_code ?? decoded?.errcode ?? 0)
        if (decoded && typeof decoded === 'object' && errCode > 0) {
          if ([20006, 20017, 20018, 20019, 30001].includes(errCode)) {
            throw new KgApiError('AUTH_EXPIRED', '酷狗云盘登录状态已过期', errCode)
          }
          this.client.log('warn', '[cloud] 酷狗个人云盘接口返回错误码', {
            errCode,
            errMsg: String(decoded?.error_msg || decoded?.error || ''),
            page: safePage,
          })
          throw new KgApiError(
            'NETWORK_ERROR',
            String(decoded?.error_msg || decoded?.error || `读取酷狗个人音乐云盘失败 (错误码 ${errCode})`),
            errCode,
          )
        }

        const dataNode = decoded?.data && typeof decoded.data === 'object' ? decoded.data : {}
        const rawList = Array.isArray(dataNode?.info)
          ? dataNode.info
          : Array.isArray(dataNode?.list)
            ? dataNode.list
            : []
        const count = Number(dataNode?.list_count ?? dataNode?.total ?? rawList.length) || 0
        const availSize = Number(dataNode?.availble_size ?? dataNode?.available_size ?? 0)
        const maxSize = Number(dataNode?.max_size ?? 0)
        const usedSize =
          maxSize > 0 && availSize >= 0
            ? Math.max(0, maxSize - availSize)
            : Number(dataNode?.used_size || 0)

        const normalized: NormalizedTrackInfo[] = []
        for (const raw of rawList) {
          const t = normalizeKgSong(raw, { cloud: true })
          if (t) normalized.push(t)
        }
        await Promise.all([
          this.catalog.enrichMissingTrackCovers(normalized, operation),
          this.catalog.enrichTracksPrivilege(normalized, operation),
        ])

        this.client.log('info', '[cloud] 读取酷狗个人音乐云盘成功', {
          page: safePage,
          pageTracks: normalized.length,
          totalCount: count,
        })

        const stride = normalized.length > 0 ? Math.min(safeSize, normalized.length) : 30
        return {
          count,
          sizeBytes: usedSize,
          maxSizeBytes: maxSize,
          hasMore: normalized.length > 0 && (safePage - 1) * stride + normalized.length < count,
          tracks: normalized.map(toHubTrack),
        }
      },
      { required: true },
    )
  }
}
