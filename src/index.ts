import {
  defineNativeView,
  definePlugin,
  type JsonObject,
  type JsonValue,
  type MusicPlaylist,
  type MusicTrack,
  type NativeViewSection,
  type OperationContext,
  type ResourceRef,
} from '@shiqianjiang/ceru-plugin-sdk'
import {
  ACCOUNT_ID,
  IMPORTER_ID,
  KG_GATEWAY_BASE,
  LYRIC_CONVERTER_ID,
  PERMISSION_KEYS,
  PROVIDER_ID,
} from './constants.js'
import { decryptKrcContent, parseKrcToDocument } from './crypto/krc.js'
import { createFallbackPngDataUrl } from './crypto/kugouCrypto.js'
import {
  KgAuthManager,
  type KgQrChallenge,
} from './api/auth.js'
import { KugouCatalogApi } from './api/catalog.js'
import { KgApiError, KugouClient } from './api/client.js'
import { KugouLibraryApi } from './api/library.js'
import { KugouListeningService } from './api/listening.js'
import {
  getCachedTrackByHash,
  toHubTrack,
  toSdkTrackItem,
} from './api/normalizer.js'
import { KugouPlaybackApi } from './api/playback.js'
import { KugouPlaylistApi } from './api/playlist.js'
import { KugouRecommendService } from './api/recommend.js'
import { KgRadioController } from './sync/radio.js'
import { KgLibrarySyncService } from './sync/syncService.js'
import type {
  AuthExpiryNotice,
  DiscoverSerializedPlaylist,
  DiscoverViewState,
  HubViewState,
  KgListeningReportState,
  KgPlaylistSummary,
  KgSessionRecord,
  LoginModalCustomState,
  PluginRuntimeSettings,
  SettingsViewState,
} from './types.js'
import { toPlainJson } from './utils/plain.js'

const STORAGE_SETTINGS_KEY = 'kg.settings.v1'

export default definePlugin(async (ctx) => {
    let sysSeq = 0
    const systemOperation = (): OperationContext => ({
      id: `kg-sys-${++sysSeq}`,
      deadlineAt: Date.now() + 30_000,
      signal: new AbortController().signal,
    })

    // ==================== 1. Runtime Settings ====================
    const initialCfg = (await ctx.config.get().catch(() => ({}))) as Partial<PluginRuntimeSettings>
    const savedCfg = ((await ctx.storage.get(STORAGE_SETTINGS_KEY).catch(() => null)) ||
      {}) as Partial<PluginRuntimeSettings>

    let runtimeSettings: PluginRuntimeSettings = {
      syncLikeOnHeart: savedCfg.syncLikeOnHeart ?? initialCfg.syncLikeOnHeart ?? true,
      syncListeningHistory: savedCfg.syncListeningHistory ?? initialCfg.syncListeningHistory ?? true,
      allowTrialFallback: savedCfg.allowTrialFallback ?? initialCfg.allowTrialFallback ?? false,
      preferCloudDrive: savedCfg.preferCloudDrive ?? initialCfg.preferCloudDrive ?? true,
      enableKrcWordTiming: savedCfg.enableKrcWordTiming ?? initialCfg.enableKrcWordTiming ?? true,
      enableTranslation: savedCfg.enableTranslation ?? initialCfg.enableTranslation ?? true,
      enableRomanization: savedCfg.enableRomanization ?? initialCfg.enableRomanization ?? true,
    }

    const getSettings = () => runtimeSettings

    // ==================== 2. Instantiate Core Services ====================
    const client = new KugouClient(ctx)
    const authManager = new KgAuthManager(ctx, client)
    const catalogApi = new KugouCatalogApi(client, authManager)
    const playlistApi = new KugouPlaylistApi(client, authManager, catalogApi)
    const playbackApi = new KugouPlaybackApi(client, authManager, getSettings)
    const recommendService = new KugouRecommendService(client, authManager, catalogApi, playlistApi)
    const libraryApi = new KugouLibraryApi(client, authManager, catalogApi, playlistApi)
    const listeningService = new KugouListeningService(
      ctx,
      client,
      authManager,
      catalogApi,
      getSettings,
    )
    const radioController = new KgRadioController(ctx, client, recommendService)
    const syncService = new KgLibrarySyncService(
      ctx,
      client,
      authManager,
      libraryApi,
      playlistApi,
      getSettings,
    )

    await Promise.all([
      client.ensureLoaded(),
      authManager.ensureLoaded(),
      listeningService.ensureLoaded(),
    ])

    // ==================== 3. View States & Standalone Auto-Relogin Lifecycle ====================
    let cachedUserPlaylists: KgPlaylistSummary[] = []
    let lastPlaylistsSyncAt = 0
    let cachedListeningReport: KgListeningReportState | undefined
    let lastReportSyncAt = 0
    let cachedCloudSummary: HubViewState['cloudSummary']
    let lastCloudSyncAt = 0
    let hubOpenSeq = 0

    let hubState: HubViewState = {
      signedIn: false,
      radio: radioController.getSnapshot(),
      settings: runtimeSettings,
      scrobbleStatus: listeningService.getScrobbleStatus(),
      activeTab: 'library',
      kgPlaylists: [],
      localPlaylists: [],
    }

    let discoverState: DiscoverViewState = {
      loaded: false,
      signedIn: false,
      radio: radioController.getSnapshot(),
      dailyTracks: [],
      radarTracks: [],
      newSongsAreaId: 0,
      newSongs: [],
      playlists: [],
      hotKeywords: [],
      updatedAt: 0,
    }

    let loginCustomState: LoginModalCustomState = {
      channel: 'kg',
      qrImage: '',
      status: 'loading',
      message: '正在加载酷狗扫码二维码…',
      expiresAt: 0,
    }

    let activeQrChallenge: KgQrChallenge | null = null
    let pendingCookieCredential: string | null = null
    let pendingCookieSession: KgSessionRecord | null = null
    let hostLoginActive = false
    let standaloneReloginOpen = false
    let standaloneReloginPending: AuthExpiryNotice | null = null
    let standalonePollTimer: ReturnType<typeof setInterval> | null = null
    let standalonePollBusy = false
    let lastExpiryToastAt = 0
    let lastExpiryModalOpenAt = 0
    let lastBackgroundMaintenanceAt = 0
    let silentPlaylistRefreshTimer: ReturnType<typeof setTimeout> | null = null

    let silentReportRefreshTimer: ReturnType<typeof setTimeout> | null = null
    ctx.effects.add(() => {
      if (silentReportRefreshTimer) {
        clearTimeout(silentReportRefreshTimer)
        silentReportRefreshTimer = null
      }
      listeningService.dispose()
    })

    function stopStandaloneReloginPolling() {
      if (standalonePollTimer) {
        clearInterval(standalonePollTimer)
        standalonePollTimer = null
      }
      standalonePollBusy = false
    }

    async function publishLoginModalState(patch: Partial<LoginModalCustomState>): Promise<void> {
      loginCustomState = { ...loginCustomState, ...patch }
      await ctx.ui.views
        .setState('login', {
          status: loginCustomState.status,
          qrImage: loginCustomState.qrImage,
          custom: loginCustomState,
        } as unknown as JsonObject)
        .catch(() => {})
    }

    async function publishSettingsViewState(): Promise<SettingsViewState> {
      const active = await authManager.getActiveSession()
      const expired = await authManager.getExpiredActiveSession()
      const st: SettingsViewState = {
        signedIn: Boolean(active),
        authExpired: Boolean(!active && expired),
        ...(active?.nickname ? { accountName: active.nickname } : {}),
        settings: runtimeSettings,
        scrobbleStatus: listeningService.getScrobbleStatus(),
      }
      await ctx.ui.views.setState('settings', st as unknown as JsonObject).catch(() => {})
      return st
    }

    listeningService.setOnStatusChange((scrobbleStatus) => {
      hubState = { ...hubState, scrobbleStatus }
      void ctx.ui.views.setState('hub', hubState as unknown as JsonObject).catch(() => {})
      void publishSettingsViewState().catch(() => {})
      if (hubState.activeTab === 'report') {
        lastReportSyncAt = 0
        if (silentReportRefreshTimer) clearTimeout(silentReportRefreshTimer)
        silentReportRefreshTimer = setTimeout(() => {
          silentReportRefreshTimer = null
          void refreshHubState(systemOperation(), {}, { forceReport: true, silent: true }).catch(
            () => {},
          )
        }, 1200)
        ;(silentReportRefreshTimer as any).unref?.()
      }
    })

    async function initChallengeForChannel(
      channel: 'kg' | 'wx' | 'cookie',
      op: OperationContext,
      reasonText?: string,
    ): Promise<KgQrChallenge | null> {
      const credGrant = await ctx.permissions.query({ key: PERMISSION_KEYS.CREDENTIAL })
      if (credGrant.status === 'denied') {
        const permMsg = client.notifyPermissionMissing(
          PERMISSION_KEYS.CREDENTIAL,
          '登录并保存酷狗音乐账号凭据',
          { force: true },
        )
        activeQrChallenge = null
        await publishLoginModalState({
          channel,
          qrImage: '',
          status: 'error',
          message: permMsg,
          ...(reasonText !== undefined ? { reason: reasonText } : {}),
        })
        return null
      }

      if (channel === 'cookie') {
        activeQrChallenge = null
        await publishLoginModalState({
          channel: 'cookie',
          status: 'waiting',
          message: '请粘贴包含 token 与 userid 的酷狗 Cookie 凭据',
          ...(reasonText !== undefined ? { reason: reasonText } : {}),
        })
        return null
      }

      await publishLoginModalState({
        channel,
        qrImage: '',
        status: 'loading',
        message: channel === 'kg' ? '正在生成酷狗扫码二维码…' : '正在生成微信扫码二维码…',
        ...(reasonText !== undefined ? { reason: reasonText } : {}),
      })

      try {
        const challenge =
          channel === 'kg'
            ? await authManager.createKgQrChallenge(op)
            : await authManager.createWxQrChallenge(op)
        activeQrChallenge = challenge
        await publishLoginModalState({
          channel,
          qrImage: challenge.qrImage,
          status: 'waiting',
          message:
            channel === 'kg'
              ? '打开手机酷狗音乐 App 扫一扫授权登录'
              : '打开手机微信扫一扫授权登录酷狗账号',
          expiresAt: challenge.expiresAt,
        })
        return challenge
      } catch (err) {
        activeQrChallenge = null
        const msg = err instanceof Error ? err.message : String(err)
        await publishLoginModalState({
          channel,
          qrImage: '',
          status: 'error',
          message: msg,
        })
        throw err
      }
    }

    async function completeStandaloneRelogin(
      freshSession: KgSessionRecord,
      op: OperationContext,
    ): Promise<void> {
      const targetConnId = standaloneReloginPending?.connectionId
      const adopted = await authManager.adoptStandaloneReloginSession(freshSession, op, targetConnId)
      stopStandaloneReloginPolling()
      standaloneReloginOpen = false
      standaloneReloginPending = null
      pendingCookieCredential = null
      pendingCookieSession = null
      activeQrChallenge = null

      await publishLoginModalState({
        status: 'confirmed',
        message: '重新登录成功，已恢复酷狗音乐账号会话',
        reason: '',
      })
      await ctx.ui.closeView('login').catch(() => {})
      void ctx.ui
        .toast({
          level: 'success',
          message: `已恢复酷狗音乐登录：${adopted.nickname || adopted.userid}`,
        })
        .catch(() => {})

      recommendService.invalidate()
      playlistApi.invalidatePlaylistCache()
      cachedUserPlaylists = []
      lastPlaylistsSyncAt = 0
      cachedListeningReport = undefined
      lastReportSyncAt = 0
      cachedCloudSummary = undefined
      lastCloudSyncAt = 0
      void ctx.entries.invalidate().catch(() => {})
      void refreshHubState(systemOperation(), {}, { forcePlaylists: true }).catch(() => {})
      void refreshRecommendState(systemOperation(), true).catch(() => {})
      void publishSettingsViewState().catch(() => {})
    }

    async function openStandaloneReloginModal(
      notice: AuthExpiryNotice,
      options?: { manual?: boolean },
    ): Promise<boolean> {
      if (hostLoginActive) return false
      const now = Date.now()
      if (!options?.manual && (standaloneReloginOpen || now - lastExpiryModalOpenAt < 20_000)) {
        return standaloneReloginOpen
      }
      lastExpiryModalOpenAt = now
      standaloneReloginPending = notice
      pendingCookieCredential = null
      pendingCookieSession = null

      const who =
        notice.nickname || notice.userid
          ? `账号「${notice.nickname || notice.userid}」`
          : '当前酷狗音乐账号'
      const reasonText = `${who}登录已过期且自动续期失败，请重新扫码或粘贴 Cookie 登录`

      await initChallengeForChannel('kg', systemOperation(), reasonText).catch(() => null)

      try {
        if (typeof ctx.ui.openView !== 'function') {
          throw new Error('openView unavailable')
        }
        await ctx.ui.openView('login')
        standaloneReloginOpen = true
        client.log('info', '[auth] 已自动弹出酷狗音乐重新登录窗口', {
          connectionId: notice.connectionId || '',
          userid: notice.userid || '',
          manual: Boolean(options?.manual),
        })
      } catch (err) {
        standaloneReloginOpen = false
        client.log('warn', '[auth] 打开独立重新登录弹窗失败，回退通知宿主账号过期状态', {
          message: err instanceof Error ? err.message : String(err),
        })
        if (notice.connectionId && notice.credential) {
          await ctx.accounts
            .reportExpired(ACCOUNT_ID, notice.connectionId, notice.credential)
            .catch(() => false)
        }
        return false
      }

      stopStandaloneReloginPolling()
      standalonePollTimer = setInterval(() => {
        if (!standaloneReloginOpen || hostLoginActive || standalonePollBusy) return
        standalonePollBusy = true
        const pollOp = systemOperation()
        void (async () => {
          if (pendingCookieSession) {
            const verified = pendingCookieSession
            pendingCookieSession = null
            pendingCookieCredential = null
            await completeStandaloneRelogin(verified, pollOp)
            return
          }
          if (loginCustomState.channel === 'cookie' || !activeQrChallenge) return
          if (Date.now() > activeQrChallenge.expiresAt) {
            await publishLoginModalState({
              status: 'expired',
              message: '二维码已过期，请点击「刷新二维码」',
            })
            return
          }
          const res =
            activeQrChallenge.channel === 'kg'
              ? await authManager.pollKgQrChallenge(activeQrChallenge, pollOp)
              : await authManager.pollWxQrChallenge(activeQrChallenge, pollOp)
          if (res.status === 'expired') {
            await publishLoginModalState({
              status: 'expired',
              message: '二维码已过期，请点击「刷新二维码」',
            })
          } else if (res.status === 'scanned') {
            await publishLoginModalState({
              status: 'scanned',
              message: '已扫码，请在手机上点击确认登录',
            })
          } else if (res.status === 'done') {
            await completeStandaloneRelogin(res.session, pollOp)
          }
        })()
          .catch((err) => {
            client.log('warn', '[auth] 独立重新登录轮询异常', {
              message: err instanceof Error ? err.message : String(err),
            })
          })
          .finally(() => {
            standalonePollBusy = false
          })
      }, 1600)
      ;(standalonePollTimer as any).unref?.()
      return true
    }

    if (ctx.ui?.views && typeof ctx.ui.views.on === 'function') {
      ctx.effects.add(
        ctx.ui.views.on('mounted', ({ viewId }) => {
          if (
            (viewId === 'hub' || viewId === 'recommend') &&
            Date.now() - lastBackgroundMaintenanceAt >= 10 * 60_000
          ) {
            lastBackgroundMaintenanceAt = Date.now()
            void authManager.runBackgroundMaintenance(systemOperation(), 'focus').catch(() => {})
          }
        }),
      )
      ctx.effects.add(
        ctx.ui.views.on('unmounted', ({ viewId }) => {
          if (viewId === 'login' && standaloneReloginOpen) {
            standaloneReloginOpen = false
            stopStandaloneReloginPolling()
            client.log('info', '[auth] 用户关闭了独立重新登录窗口，保留待重新登录提醒入口')
          }
        }),
      )
    }

    // 30-minute background Token Keeper timer
    const tokenKeeperTimer = setInterval(() => {
      void authManager.runBackgroundMaintenance(systemOperation(), 'timer').catch(() => {})
    }, 30 * 60_000)
    ;(tokenKeeperTimer as any).unref?.()
    ctx.effects.add(() => {
      clearInterval(tokenKeeperTimer)
      stopStandaloneReloginPolling()
      if (silentPlaylistRefreshTimer) clearTimeout(silentPlaylistRefreshTimer)
    })

    authManager.setAuthLifecycleHooks({
      async onSessionRefreshed(refreshed) {
        client.log('info', '[auth] 酷狗会话自动续期完成，正在同步插件视图缓存', {
          userid: refreshed.userid,
          connectionId: refreshed.connectionId || '',
        })
        recommendService.invalidate()
        playlistApi.invalidatePlaylistCache()
        void refreshHubState(
          systemOperation(),
          { authExpired: false, authExpiredAccountName: undefined },
          { silent: true },
        ).catch(() => {})
        void refreshRecommendState(systemOperation(), false).catch(() => {})
        void publishSettingsViewState().catch(() => {})
      },
      async onAuthExpired(notice) {
        recommendService.invalidate()
        playlistApi.invalidatePlaylistCache()
        cachedUserPlaylists = []
        lastPlaylistsSyncAt = 0
        cachedListeningReport = undefined
        lastReportSyncAt = 0
        cachedCloudSummary = undefined
        lastCloudSyncAt = 0
        void radioController.stop(false).catch(() => {})
        void ctx.entries.invalidate().catch(() => {})

        const expiredName = notice.nickname || notice.userid || undefined
        hubState = {
          ...hubState,
          signedIn: false,
          authExpired: true,
          authExpiredAccountName: expiredName,
          account: undefined,
          kgPlaylists: [],
          listeningReport: undefined,
          cloudSummary: undefined,
        }
        discoverState = {
          ...discoverState,
          signedIn: false,
          nickname: undefined,
          authExpired: true,
          authExpiredAccountName: expiredName,
          dailyTracks: [],
        }
        await Promise.all([
          ctx.ui.views.setState('hub', hubState as unknown as JsonObject).catch(() => {}),
          ctx.ui.views.setState('recommend', discoverState as unknown as JsonObject).catch(() => {}),
          publishSettingsViewState().catch(() => {}),
        ])

        const now = Date.now()
        if (now - lastExpiryToastAt >= 15_000) {
          lastExpiryToastAt = now
          const label = expiredName ? `「${expiredName}」` : ''
          void ctx.ui
            .toast({
              level: 'warning',
              message: `酷狗音乐账号${label}登录已过期且自动续期失败，请重新登录`,
            })
            .catch(() => {})
        }

        await openStandaloneReloginModal(notice)
      },
    })

    // ==================== 4. State Refresh Helpers ====================
    async function refreshRecommendState(
      op: OperationContext,
      force = false,
    ): Promise<DiscoverViewState> {
      const authCtx = await authManager.getAuthContext(op, { required: false })
      const areaId = discoverState.newSongsAreaId ?? 0

      const [daily, radar, newSongs, playlists, hotKeywords] = await Promise.all([
        authCtx.session
          ? recommendService.fetchDailyRecommend(op, force).catch(() => [])
          : Promise.resolve([]),
        recommendService.fetchStyleRadar(op, force).catch(() => []),
        recommendService.fetchNewSongs(areaId, op, 20, force).catch(() => []),
        recommendService.fetchRecommendedPlaylists(op, 12).catch(() => []),
        catalogApi.getHotSearch(op).catch(() => []),
      ])

      // Re-read post-RPC auth state so expired sessions caught during daily/radar RPCs never revert to signedIn: true
      const finalSess = await authManager.getActiveSession()
      const finalExpired = await authManager.getExpiredActiveSession()

      const serializedPlaylists: DiscoverSerializedPlaylist[] = playlists.map((p) => ({
        id: p.globalCollectionId,
        title: p.name,
        subtitle: p.author,
        author: p.author,
        description: p.description,
        artworkUrl: p.artworkUrl,
        trackCount: p.trackCount,
        playCount: p.playCount,
        ref: {
          pluginId: ctx.plugin.id,
          providerId: PROVIDER_ID,
          kind: 'playlist',
          id: p.globalCollectionId,
        },
      }))

      discoverState = {
        loaded: true,
        signedIn: Boolean(finalSess),
        authExpired: Boolean(!finalSess && finalExpired),
        authExpiredAccountName:
          !finalSess && finalExpired
            ? finalExpired.nickname || finalExpired.userid
            : undefined,
        nickname: finalSess?.nickname || finalSess?.userid,
        vipLevel: finalSess?.vipLevel,
        radio: radioController.getSnapshot(),
        dailyTracks: daily.map(toHubTrack),
        radarTracks: radar.map(toHubTrack),
        newSongsAreaId: areaId,
        newSongs: newSongs.map(toHubTrack),
        playlists: serializedPlaylists,
        hotKeywords,
        updatedAt: Date.now(),
      }
      await ctx.ui.views
        .setState('recommend', discoverState as unknown as JsonObject)
        .catch(() => {})
      return discoverState
    }

    async function refreshHubState(
      op: OperationContext,
      patch: Partial<HubViewState> = {},
      options?: {
        forcePlaylists?: boolean
        forceReport?: boolean
        silent?: boolean
      },
    ): Promise<HubViewState> {
      const targetTab = patch.activeTab || hubState.activeTab || 'library'
      const authCtx = await authManager.getAuthContext(op, { required: false })

      if (authCtx.session) {
        const now = Date.now()
        if (
          options?.forcePlaylists ||
          cachedUserPlaylists.length === 0 ||
          now - lastPlaylistsSyncAt >= 60_000
        ) {
          await libraryApi
            .listUserPlaylists(op)
            .then((lists) => {
              cachedUserPlaylists = lists
              lastPlaylistsSyncAt = Date.now()
            })
            .catch((err) => {
              client.log('warn', '[hub] 刷新用户歌单列表失败', {
                message: err instanceof Error ? err.message : String(err),
              })
            })
        }

        if (
          targetTab === 'library' &&
          (!cachedCloudSummary || now - lastCloudSyncAt >= 120_000 || options?.forcePlaylists)
        ) {
          await libraryApi
            .fetchCloudDrive(1, 1, op)
            .then((cloud) => {
              cachedCloudSummary = {
                count: cloud.count,
                sizeBytes: cloud.sizeBytes,
                maxSizeBytes: cloud.maxSizeBytes,
              }
              lastCloudSyncAt = Date.now()
            })
            .catch((err) => {
              client.log('warn', '[hub] 预取个人云盘容量摘要失败', {
                message: err instanceof Error ? err.message : String(err),
              })
            })
        }

        if (
          targetTab === 'report' &&
          (options?.forceReport || !cachedListeningReport || now - lastReportSyncAt >= 45_000)
        ) {
          await listeningService
            .fetchListeningReport(cachedUserPlaylists.length, op)
            .then((rep) => {
              cachedListeningReport = rep
              lastReportSyncAt = Date.now()
            })
            .catch((err) => {
              client.log('warn', '[hub] 刷新听歌等级报告失败', {
                message: err instanceof Error ? err.message : String(err),
              })
            })
        }
      }

      const localPlaylists = await syncService.listHostLocalPlaylists(op).catch(() => [])

      let currentPlaying = hubState.currentPlaying
      const playerReadGranted = await client
        .ensurePermission(PERMISSION_KEYS.PLAYER_READ, op, {
          required: false,
          silentToast: true,
          skipPrompt: true,
        })
        .catch(() => false)
      if (playerReadGranted) {
        const pState = await ctx.player
          .getState({ permissionKey: PERMISSION_KEYS.PLAYER_READ, operation: op })
          .catch(() => null)
        const tr: any = pState?.track
        if (tr && (tr.ref?.providerId === PROVIDER_ID || tr.source === PROVIDER_ID)) {
          const id = String(tr.ref?.id || tr.hash || tr.songmid || '').toUpperCase()
          const cached = getCachedTrackByHash(id)
          currentPlaying = {
            trackId: id,
            title: String(tr.title || tr.name || cached?.title || ''),
            artistName: String(
              tr.subtitle || tr.singer || cached?.artists?.[0]?.name || '未知歌手',
            ),
            artistId: cached?.artists?.[0]?.id || undefined,
            albumTitle: cached?.albumTitle || tr.metadata?.album?.title || undefined,
            albumId: cached?.albumId || tr.metadata?.album?.id || undefined,
            artworkUrl: tr.metadata?.artworkUrl || tr.img || cached?.artworkUrl || undefined,
          }
        }
      }

      // Re-read post-RPC auth state so expired sessions discovered during playlist/report RPCs reflect signedIn: false immediately!
      const finalSess = await authManager.getActiveSession()
      const finalExpired = await authManager.getExpiredActiveSession()
      const isSignedIn = Boolean(finalSess)

      hubState = {
        ...hubState,
        ...patch,
        activeTab: targetTab,
        signedIn: isSignedIn,
        authExpired: Boolean(!isSignedIn && finalExpired),
        authExpiredAccountName:
          !isSignedIn && finalExpired
            ? finalExpired.nickname || finalExpired.userid
            : undefined,
        account: finalSess
          ? {
              userid: finalSess.userid,
              nickname: finalSess.nickname || `酷狗用户 ${finalSess.userid}`,
              avatarUrl: finalSess.avatarUrl || '',
              vipLevel: finalSess.vipLevel || 'FREE',
              vipLabel:
                finalSess.vipLabel ||
                (finalSess.vipLevel === 'SVIP'
                  ? '超级 VIP'
                  : finalSess.vipLevel === 'VIP'
                    ? '豪华 VIP'
                    : '酷狗听友'),
              vipExpireAt: finalSess.vipExpireAt,
              loginType: finalSess.loginType,
            }
          : undefined,
        radio: radioController.getSnapshot(currentPlaying?.trackId),
        settings: runtimeSettings,
        scrobbleStatus: listeningService.getScrobbleStatus(),
        listeningReport: isSignedIn ? cachedListeningReport : undefined,
        cloudSummary: isSignedIn ? cachedCloudSummary : undefined,
        currentPlaying,
        kgPlaylists: isSignedIn ? cachedUserPlaylists : [],
        localPlaylists,
      }

      await ctx.ui.views.setState('hub', hubState as unknown as JsonObject).catch(() => {})
      return hubState
    }

    function scheduleSilentPlaylistsRefresh(delayMs = 600) {
      if (silentPlaylistRefreshTimer) clearTimeout(silentPlaylistRefreshTimer)
      silentPlaylistRefreshTimer = setTimeout(() => {
        silentPlaylistRefreshTimer = null
        void refreshHubState(systemOperation(), {}, { forcePlaylists: true, silent: true }).catch(
          () => {},
        )
      }, delayMs)
    }

    radioController.setOnStateChange(() => {
      hubState = { ...hubState, radio: radioController.getSnapshot() }
      discoverState = { ...discoverState, radio: radioController.getSnapshot() }
      void ctx.ui.views.setState('hub', hubState as unknown as JsonObject).catch(() => {})
      void ctx.ui.views
        .setState('recommend', discoverState as unknown as JsonObject)
        .catch(() => {})
    })

    syncService.setOnLibraryMutated(() => {
      scheduleSilentPlaylistsRefresh(500)
    })

    const SAFE_LOG_INPUT_KEYS = [
      'tab',
      'activeTab',
      'id',
      'listid',
      'playlistId',
      'localPlaylistId',
      'targetListId',
      'albumId',
      'idOrKeyword',
      'keyword',
      'query',
      'hash',
      'page',
      'pagesize',
      'limit',
      'areaId',
      'mode',
      'channel',
      'liked',
      'removeStale',
      'force',
      'section',
      'action',
    ] as const

    const SILENT_SUCCESS_ACTIONS = new Set([
      'ui.toast',
      'library.visible',
      'hub.poll',
      'radio.status',
      'login.state',
      'settings.state',
    ])

    function summarizeSafeInput(input: unknown): Record<string, unknown> {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
      const rec = input as Record<string, unknown>
      const out: Record<string, unknown> = {}
      for (const k of SAFE_LOG_INPUT_KEYS) {
        const val = rec[k]
        if (val === undefined || val === null || val === '') continue
        if (typeof val === 'string') {
          out[k] = val.length > 80 ? `${val.slice(0, 80)}…` : val
        } else if (typeof val === 'number' || typeof val === 'boolean') {
          out[k] = val
        }
      }
      if (!out.id && rec.ref && typeof rec.ref === 'object') {
        const refId = (rec.ref as Record<string, unknown>).id
        if (typeof refId === 'string' && refId) out.refId = refId
      }
      if (Array.isArray(rec.refs)) {
        out.refsCount = rec.refs.length
      }
      return out
    }

    function summarizeSafeResult(res: unknown): Record<string, unknown> {
      if (!res || typeof res !== 'object') return {}
      if (Array.isArray(res)) return { items: res.length }
      const r = res as Record<string, unknown>
      const out: Record<string, unknown> = {}
      if (typeof r.ok === 'boolean') out.ok = r.ok
      if (typeof r.count === 'number') out.count = r.count
      if (typeof r.total === 'number') out.total = r.total
      if (typeof r.totalEstimate === 'number') out.total = r.totalEstimate
      if (typeof r.hasMore === 'boolean') out.hasMore = r.hasMore
      if (typeof r.quality === 'string') out.quality = r.quality
      if (Array.isArray(r.items)) out.items = r.items.length
      if (Array.isArray(r.tracks)) out.tracks = r.tracks.length
      if (Array.isArray(r.list)) out.list = r.list.length
      if (Array.isArray(r.topTracks)) out.topTracks = r.topTracks.length
      if (Array.isArray(r.albums)) out.albums = r.albums.length
      if (Array.isArray(r.artists)) out.artists = r.artists.length
      return out
    }

    async function runWithPluginLog<T>(
      scopeTag: string,
      meta: Record<string, unknown>,
      op: OperationContext | undefined,
      fn: () => Promise<T> | T,
      opts?: { silentSuccess?: boolean },
    ): Promise<T> {
      const startedAt = Date.now()
      try {
        const res = await fn()
        if (!opts?.silentSuccess) {
          client.log('info', `${scopeTag} 完成`, {
            ...meta,
            ...summarizeSafeResult(res),
            elapsedMs: Date.now() - startedAt,
          })
        }
        return res
      } catch (err) {
        const elapsedMs = Date.now() - startedAt
        const aborted =
          Boolean(op?.signal?.aborted) ||
          (err instanceof Error &&
            (err.name === 'AbortError' || /abort|cancel/i.test(err.message)))
        const errCode = err instanceof KgApiError ? err.code : aborted ? 'ABORTED' : 'ERROR'
        const message = err instanceof Error ? err.message : String(err)
        client.log(aborted ? 'warn' : 'error', `${scopeTag} ${aborted ? '已取消' : '失败'}`, {
          ...meta,
          code: errCode,
          message,
          elapsedMs,
        })
        throw err
      }
    }

    // ==================== 5. Register Provider (`kg`) ====================
    ctx.effects.add(
      ctx.providers.register(PROVIDER_ID, {
        tracks: {
          suggest: (query, op) =>
            runWithPluginLog(
              '[provider:tracks.suggest]',
              { query: String(query || '').slice(0, 60) },
              op,
              async () => {
                const tips = await catalogApi.getSearchTips(query, op)
                return [
                  ...tips.songs.map((s) => (s.artist.name ? `${s.name} - ${s.artist.name}` : s.name)),
                  ...tips.artists.map((a) => a.name),
                  ...tips.albums.map((al) =>
                    al.artist.name ? `${al.name} - ${al.artist.name}` : al.name,
                  ),
                  ...tips.playlists.map((p) => p.name),
                ].slice(0, 12)
              },
              { silentSuccess: true },
            ),
          hotSearch: (op) =>
            runWithPluginLog('[provider:tracks.hotSearch]', {}, op, async () => {
              const list = await catalogApi.getHotSearch(op)
              return list.map((x) => x.keyword)
            }),
          search: (req, op) =>
            runWithPluginLog(
              '[provider:tracks.search]',
              { query: req.query, cursor: req.cursor || '1', limit: req.limit ?? 30 },
              op,
              () => catalogApi.searchTracks(req.query, req.cursor, req.limit ?? 30, op),
            ),
          resolve: (resource, quality, op) => {
            const desiredQuality =
              typeof quality === 'string' ? quality : (quality as any)?.quality
            if (runtimeSettings.syncListeningHistory) {
              void client
                .ensurePermission(PERMISSION_KEYS.PLAYER_READ, op, {
                  required: false,
                  notifyOnDenied: false,
                  silentToast: true,
                })
                .catch(() => false)
            }
            return runWithPluginLog(
              '[provider:tracks.resolve]',
              { id: resource.id, desiredQuality: desiredQuality || 'auto' },
              op,
              async () => {
                const res = await playbackApi.resolveTrack(resource, desiredQuality, op, (fault) =>
                  ctx.playback.failure(fault),
                )
                listeningService.rememberTrackSnapshot(resource)
                return res
              },
            )
          },
          lyrics: (resource, op) =>
            runWithPluginLog('[provider:tracks.lyrics]', { id: resource.id }, op, () =>
              playbackApi.getLyrics(resource, op),
            ),
          artwork: (resource, op) =>
            runWithPluginLog(
              '[provider:tracks.artwork]',
              { id: resource.id },
              op,
              () => playbackApi.getArtworkUrl(resource, op, 480),
              { silentSuccess: true },
            ),
          artworkHires: (resource, req, op) =>
            runWithPluginLog(
              '[provider:tracks.artworkHires]',
              { id: resource.id },
              op,
              () => playbackApi.getHiresArtworkUrl(resource, req || {}, op),
              { silentSuccess: true },
            ),
        },
        playlists: {
          categories: (op) =>
            runWithPluginLog('[provider:playlists.categories]', {}, op, () =>
              playlistApi.getCategories(op),
            ),
          list: (categoryRef, cursor, op) =>
            runWithPluginLog(
              '[provider:playlists.list]',
              { categoryId: categoryRef?.id || 'all', cursor: cursor || '1' },
              op,
              () => playlistApi.listPlaylists(categoryRef, cursor, op, 30),
            ),
          search: (req, op) =>
            runWithPluginLog(
              '[provider:playlists.search]',
              { query: req.query, cursor: req.cursor || '1', limit: req.limit ?? 30 },
              op,
              () => catalogApi.searchPlaylists(req.query, req.cursor, req.limit ?? 30, op),
            ),
          get: (resource, cursor, op) => {
            const cur = typeof cursor === 'string' ? cursor : (cursor as any)?.cursor
            return runWithPluginLog(
              '[provider:playlists.get]',
              { id: resource.id, cursor: cur || '1' },
              op,
              () => playlistApi.getPlaylistContentPage(resource.id, cur, op),
            )
          },
        },
        charts: {
          list: (op) =>
            runWithPluginLog('[provider:charts.list]', {}, op, () => catalogApi.getCharts(op)),
          getTracks: (resource, cursor, op) => {
            const cur = typeof cursor === 'string' ? cursor : (cursor as any)?.cursor
            return runWithPluginLog(
              '[provider:charts.getTracks]',
              { id: resource.id, cursor: cur || '1' },
              op,
              () => catalogApi.getChartTracks(resource.id, cur, op),
            )
          },
        },
      }),
    )

    // ==================== 6. Register Account (`kg`) ====================
    ctx.effects.add(
      ctx.accounts.register(ACCOUNT_ID, {
        async login(request, op) {
          stopStandaloneReloginPolling()
          standaloneReloginOpen = false
          standaloneReloginPending = null
          pendingCookieCredential = null
          pendingCookieSession = null
          activeQrChallenge = null
          await publishLoginModalState({ reason: '' })

          const credGrant = await ctx.permissions.query({ key: PERMISSION_KEYS.CREDENTIAL })
          if (credGrant.status === 'denied') {
            const msg = client.notifyPermissionMissing(
              PERMISSION_KEYS.CREDENTIAL,
              '登录并保存酷狗音乐账号凭据',
              { force: true },
            )
            if (request.method === 'form') {
              throw new KgApiError('PERMISSION_DENIED', msg)
            }
          }

          if (request.method === 'form') {
            const submitted = await request.auth.form({
              fields: [
                {
                  key: 'cookie',
                  type: 'password',
                  label: '酷狗音乐 Cookie（需包含 token 与 userid）或 JSON 凭据',
                },
              ],
            })
            if (!submitted) return null
            await client.ensurePermission(PERMISSION_KEYS.CREDENTIAL, op, {
              notifyOnDenied: true,
              contextLabel: '使用 Cookie 登录酷狗音乐',
              forceToast: true,
            })
            const parsed = authManager.sessionFromCookieString(String(submitted.cookie || ''))
            const verified = await authManager.enrichProfileAndVip(parsed, null, op, {
              preLoginVerify: true,
            })
            return {
              credential: authManager.getSessionCookieHeader(verified),
              binding: {
                origin: KG_GATEWAY_BASE,
                sendAs: 'cookie',
              },
            }
          }

          hostLoginActive = true
          op.signal.addEventListener(
            'abort',
            () => {
              hostLoginActive = false
            },
            { once: true },
          )

          let initialPng = createFallbackPngDataUrl()
          try {
            const kgChallenge = await initChallengeForChannel('kg', op, '')
            if (kgChallenge?.qrImage) initialPng = kgChallenge.qrImage
          } catch {
            // Keep valid fallback PNG so custom LoginModal.vue mounts and allows retry / WeChat / Cookie tab
          }

          try {
            return await request.auth.qrcode({
              image: initialPng,
              view: 'login',
              expiresInMs: 300_000,
              async poll(pollOp) {
                pollOp.signal.throwIfAborted()

                if (pendingCookieCredential) {
                  await client.ensurePermission(PERMISSION_KEYS.CREDENTIAL, pollOp, {
                    notifyOnDenied: true,
                    contextLabel: '保存酷狗音乐登录凭据',
                    forceToast: true,
                  })
                  const cred = pendingCookieCredential
                  pendingCookieCredential = null
                  pendingCookieSession = null
                  await publishLoginModalState({
                    status: 'confirmed',
                    message: 'Cookie 验证通过，正在完成登录…',
                  })
                  return {
                    status: 'done',
                    credential: cred,
                    binding: {
                      origin: KG_GATEWAY_BASE,
                      sendAs: 'cookie',
                    },
                  }
                }

                if (loginCustomState.channel === 'cookie' || !activeQrChallenge) {
                  return { status: 'waiting' }
                }

                if (Date.now() > activeQrChallenge.expiresAt) {
                  await publishLoginModalState({
                    status: 'expired',
                    message: '二维码已过期，请点击「刷新二维码」',
                  })
                  return { status: 'waiting' }
                }

                try {
                  const res =
                    activeQrChallenge.channel === 'kg'
                      ? await authManager.pollKgQrChallenge(activeQrChallenge, pollOp)
                      : await authManager.pollWxQrChallenge(activeQrChallenge, pollOp)

                  if (res.status === 'expired') {
                    await publishLoginModalState({
                      status: 'expired',
                      message: '二维码已过期，请点击「刷新二维码」',
                    })
                    return { status: 'waiting' }
                  }

                  if (res.status === 'scanned') {
                    await publishLoginModalState({
                      status: 'scanned',
                      message: '已扫码，请在手机上点击确认登录',
                    })
                    return { status: 'scanned' }
                  }

                  if (res.status === 'done') {
                    await client.ensurePermission(PERMISSION_KEYS.CREDENTIAL, pollOp, {
                      notifyOnDenied: true,
                      contextLabel: '完成酷狗音乐扫码登录',
                      forceToast: true,
                    })
                    await publishLoginModalState({
                      status: 'confirmed',
                      message: '登录成功，正在同步账号资料…',
                    })
                    return {
                      status: 'done',
                      credential: res.rawCookie,
                      binding: {
                        origin: KG_GATEWAY_BASE,
                        sendAs: 'cookie',
                      },
                    }
                  }

                  return { status: 'waiting' }
                } catch (err) {
                  pollOp.signal.throwIfAborted()
                  const msg = err instanceof Error ? err.message : String(err)
                  client.log('warn', '[auth] 轮询酷狗/微信扫码状态异常', { message: msg })
                  if (err instanceof KgApiError && err.code === 'PERMISSION_DENIED') {
                    activeQrChallenge = null
                    await publishLoginModalState({
                      status: 'error',
                      message: msg,
                    })
                  }
                  return { status: 'waiting' }
                }
              },
            })
          } finally {
            hostLoginActive = false
          }
        },

        history: {
          list: (account, request, op) =>
            runWithPluginLog(
              '[account:history.list]',
              { connectionId: account.id, cursor: request?.cursor || '1' },
              op,
              () =>
                listeningService.fetchAccountHistoryPage(request?.cursor, op, {
                  accountScoped: true,
                  connectionId: account.id,
                }),
            ),
        },

        profile: (account, op) =>
          runWithPluginLog('[account:profile]', { connectionId: account.id }, op, async () => {
            const { profile } = await authManager.bindSessionToConnection(
              account.id,
              account.credential,
              op,
            )
            recommendService.invalidate()
            cachedUserPlaylists = []
            cachedListeningReport = undefined
            cachedCloudSummary = undefined
            void ctx.entries.invalidate().catch(() => {})
            return profile
          }),

        validate: (account, op) =>
          runWithPluginLog('[account:validate]', { connectionId: account.id }, op, () =>
            authManager.validateConnection(account.id, account.credential, op),
          ),

        logout: (account, op) =>
          runWithPluginLog('[account:logout]', { connectionId: account.id }, op, async () => {
            stopStandaloneReloginPolling()
            standaloneReloginOpen = false
            standaloneReloginPending = null
            await authManager.removeConnection(account.id)
            recommendService.invalidate()
            playlistApi.invalidatePlaylistCache()
            cachedUserPlaylists = []
            lastPlaylistsSyncAt = 0
            cachedListeningReport = undefined
            lastReportSyncAt = 0
            cachedCloudSummary = undefined
            lastCloudSyncAt = 0
            void radioController.stop(false, op).catch(() => {})
            void ctx.entries.invalidate().catch(() => {})
          }),
      }),
    )

    // ==================== 7. Register Importer (`kg-playlist`) & Lyric Converter (`kg-krc`) ====================
    ctx.effects.add(
      ctx.playlistImporters.register(IMPORTER_ID, {
        getTracks: (request, op) =>
          runWithPluginLog(
            '[importer:kg-playlist]',
            { cursor: request.cursor || '1', limit: request.limit ?? 100 },
            op,
            async () => {
              const parsedId = await playlistApi.parsePlaylistInput(request.value, op)
              const page = Math.max(1, Number.parseInt(request.cursor || '1', 10) || 1)
              const limit = Math.max(1, Math.min(100, Number(request.limit) || 100))
              const res = await playlistApi.fetchPlaylistPage(parsedId, page, limit, op)
              return {
                items: res.tracks.map((t) => toSdkTrackItem(t)),
                ...(res.total > 0 ? { totalEstimate: res.total } : {}),
                ...(res.hasMore ? { nextCursor: String(page + 1) } : {}),
                ...(res.summary ? { name: res.summary.name } : {}),
              }
            },
          ),
      }),
    )

    ctx.effects.add(
      ctx.lyricConverters.register(LYRIC_CONVERTER_ID, {
        async parse(request, op) {
          op.signal.throwIfAborted()
          const decoded = decryptKrcContent(request.text)
          return parseKrcToDocument(
            decoded,
            {
              enableWordTiming: runtimeSettings.enableKrcWordTiming,
              enableTranslation: runtimeSettings.enableTranslation,
              enableRomanization: runtimeSettings.enableRomanization,
            },
            request.track,
          )
        },
        async export(request, op) {
          op.signal.throwIfAborted()
          const fmtTime = (ms: number) => {
            const clamped = Math.max(0, Math.round(ms))
            const mm = String(Math.floor(clamped / 60000)).padStart(2, '0')
            const ss = String(Math.floor((clamped % 60000) / 1000)).padStart(2, '0')
            const xxx = String(clamped % 1000).padStart(3, '0')
            return `${mm}:${ss}.${xxx}`
          }
          if (request.format === 'lrc' || request.format === 'enhanced-lrc') {
            const lines = (request.document.lines || []).map((line) => {
              const start = Number(line.startTimeMs ?? 0)
              if (request.format === 'enhanced-lrc' && Array.isArray(line.words) && line.words.length > 0) {
                const words = line.words
                  .map((w) => `<${fmtTime(Number(w.startTimeMs ?? start))}>${w.text}`)
                  .join('')
                return `[${fmtTime(start)}]${words}`
              }
              return `[${fmtTime(start)}]${line.text}`
            })
            return {
              format: request.format,
              text: lines.join('\n'),
              mime: 'text/plain',
              extension: 'lrc',
            }
          }
          if (request.format === 'yrc') {
            const lines = (request.document.lines || []).map((line) => {
              const start = Number(line.startTimeMs ?? 0)
              const end = Number(line.endTimeMs ?? start + 3000)
              const dur = Math.max(0, end - start)
              if (Array.isArray(line.words) && line.words.length > 0) {
                const wStr = line.words
                  .map((w) => `(${w.startTimeMs},${Math.max(0, w.endTimeMs - w.startTimeMs)},0)${w.text}`)
                  .join('')
                return `[${start},${dur}]${wStr}`
              }
              return `[${start},${dur}](${start},${dur},0)${line.text}`
            })
            return {
              format: 'yrc',
              text: lines.join('\n'),
              mime: 'text/plain',
              extension: 'yrc',
            }
          }
          throw new Error(`Unsupported lyric export format: ${request.format}`)
        },
      }),
    )

    // ==================== 8. Heart Interception Hook & Host Events ====================
    if (ctx.hooks && typeof ctx.hooks.on === 'function') {
      try {
        ctx.effects.add(
          ctx.hooks.on('track.like', (op: any) => {
            if (!runtimeSettings.syncLikeOnHeart) return
            const track = op?.input?.track
            const ref = track?.ref as ResourceRef | undefined
            if (!ref || ref.providerId !== PROVIDER_ID || !ref.id) return
            void syncService.handleInterceptedFavorite(
              op.input.liked ? 'add' : 'remove',
              [track],
              systemOperation(),
            )
          }),
        )
      } catch (err) {
        client.log('warn', '[hooks] 注册酷狗红心拦截 Hook 失败', {
          message: err instanceof Error ? err.message : String(err),
        })
      }
    }

    if (ctx.events && typeof ctx.events.on === 'function') {
      ctx.effects.add(
        ctx.events.on('account.changed', (event: any) => {
          if (event?.accountId && event.accountId !== ACCOUNT_ID) return
          listeningService.resetAccountState()
          recommendService.invalidate()
          playlistApi.invalidatePlaylistCache()
          cachedUserPlaylists = []
          lastPlaylistsSyncAt = 0
          cachedListeningReport = undefined
          lastReportSyncAt = 0
          cachedCloudSummary = undefined
          lastCloudSyncAt = 0
          void ctx.entries.invalidate().catch(() => {})
          void refreshHubState(systemOperation()).catch(() => {})
          void refreshRecommendState(systemOperation(), true).catch(() => {})
          void publishSettingsViewState().catch(() => {})
        }),
      )

      ctx.effects.add(
        ctx.events.on('account.expired', (event: any) => {
          if (event?.accountId && event.accountId !== ACCOUNT_ID) return
          listeningService.resetAccountState()
          recommendService.invalidate()
          playlistApi.invalidatePlaylistCache()
          cachedUserPlaylists = []
          cachedListeningReport = undefined
          void ctx.entries.invalidate().catch(() => {})
          void refreshHubState(systemOperation()).catch(() => {})
          void refreshRecommendState(systemOperation(), true).catch(() => {})
          void publishSettingsViewState().catch(() => {})
        }),
      )

      try {
        ctx.effects.add(
          ctx.events.on('player.changed', (playerState: any) => {
            const op = systemOperation()
            void listeningService.onPlayerStateChanged(playerState || {}, op)
            void radioController.checkAutoAppend(op, playerState)

            const tr: any = playerState?.track
            let nextPlaying: HubViewState['currentPlaying']
            if (tr && (tr.ref?.providerId === PROVIDER_ID || tr.source === PROVIDER_ID)) {
              const id = String(tr.ref?.id || tr.hash || tr.songmid || '').toUpperCase()
              const cached = id ? getCachedTrackByHash(id) : undefined
              if (id) {
                nextPlaying = {
                  trackId: id,
                  title: String(tr.title || tr.name || cached?.title || ''),
                  artistName: String(
                    tr.subtitle || tr.singer || cached?.artists?.[0]?.name || '未知歌手',
                  ),
                  artistId: cached?.artists?.[0]?.id || undefined,
                  albumTitle: cached?.albumTitle || tr.metadata?.album?.title || undefined,
                  albumId: cached?.albumId || tr.metadata?.album?.id || undefined,
                  artworkUrl: tr.metadata?.artworkUrl || tr.img || cached?.artworkUrl || undefined,
                }
              }
            }
            if (nextPlaying?.trackId !== hubState.currentPlaying?.trackId) {
              hubState = { ...hubState, currentPlaying: nextPlaying }
              void ctx.ui.views.setState('hub', hubState as unknown as JsonObject).catch(() => {})
            }
          }),
        )
        ctx.effects.add(
          ctx.events.on('player.progress', (progress: any) => {
            void listeningService.onPlayerProgress(progress || {}, systemOperation())
          }),
        )
        ctx.effects.add(
          ctx.events.on('track.started', (event: any) => {
            void listeningService.onTrackStarted(event || {}, systemOperation())
          }),
        )
        ctx.effects.add(
          ctx.events.on('track.finished', (event: any) => {
            void listeningService.onTrackFinished(event || {}, systemOperation())
          }),
        )
        ctx.effects.add(
          ctx.events.on('library.changed', () => {
            scheduleSilentPlaylistsRefresh(800)
          }),
        )
      } catch {
        // Optional events
      }
    }

    // ==================== 9. Register Actions ====================
    function registerAction<TIn = any, TOut = any>(
      id: string,
      handler: (input: TIn, op: OperationContext) => Promise<TOut> | TOut,
    ) {
      const silentSuccess = SILENT_SUCCESS_ACTIONS.has(id)
      ctx.effects.add(
        ctx.actions.register(id, ((input: TIn, op: OperationContext) =>
          runWithPluginLog(
            `[action:${id}]`,
            summarizeSafeInput(input),
            op,
            () => handler(input, op),
            { silentSuccess },
          )) as any),
      )
    }

    async function replaceAndPlayRefs(
      rawRefs: ResourceRef[],
      selectedRef: ResourceRef | undefined,
      op: OperationContext,
    ) {
      const validRefs = rawRefs.filter(
        (r) => r && r.providerId === PROVIDER_ID && r.kind === 'track' && typeof r.id === 'string' && r.id,
      )
      if (!validRefs.length) {
        throw new Error('没有可播放的酷狗音乐歌曲')
      }

      await client.ensurePermission(PERMISSION_KEYS.PLAYER_CONTROL, op, {
        required: true,
        contextLabel: '播放酷狗音乐歌曲',
        forceToast: true,
      })

      if (runtimeSettings.syncListeningHistory) {
        void client
          .ensurePermission(PERMISSION_KEYS.PLAYER_READ, op, {
            required: false,
            notifyOnDenied: false,
            silentToast: true,
          })
          .catch(() => false)
      }

      const entities: MusicTrack[] = []
      for (const r of validRefs) {
        const cached = getCachedTrackByHash(r.id)
        if (cached) {
          const entity = toSdkTrackItem(cached)
          listeningService.rememberTrackSnapshot(entity)
          entities.push(entity)
        } else {
          const entity: MusicTrack = {
            ref: {
              scope: 'provider',
              providerId: PROVIDER_ID,
              kind: 'track',
              id: r.id.toUpperCase(),
            },
            title: String((r.data as any)?.title || r.id),
            subtitle: String((r.data as any)?.artistName || '酷狗音乐'),
            playable: true,
            capabilities: ['music.resolve@1', 'music.lyrics@1'],
            metadata: {
              hash: r.id.toUpperCase(),
              artists: [(r.data as any)?.artistName ? String((r.data as any).artistName) : '酷狗音乐'],
              qualities: ['128k', '320k', 'flac'],
            },
          }
          listeningService.rememberTrackSnapshot(entity)
          entities.push(entity)
        }
      }

      await radioController.stop(false, op)
      const plainEntities = toPlainJson(entities)
      const target =
        selectedRef && plainEntities.some((e) => e.ref.id === selectedRef.id.toUpperCase())
          ? plainEntities.find((e) => e.ref.id === selectedRef.id.toUpperCase())!
          : plainEntities[0]

      const controlCall = { permissionKey: PERMISSION_KEYS.PLAYER_CONTROL, operation: op }
      await ctx.queue.replace(plainEntities, controlCall)
      await ctx.player.play(target.ref, controlCall)
      return { ok: true, count: plainEntities.length }
    }

    function toPlaylistEntity(p: KgPlaylistSummary): MusicPlaylist {
      return {
        ref: {
          pluginId: ctx.plugin.id,
          providerId: PROVIDER_ID,
          kind: 'playlist',
          id: p.id,
        },
        title: p.name,
        subtitle: `${p.trackCount} 首 · ${p.author}`,
        capabilities: ['music.playlists@1'],
        playlist: {
          author: p.author,
          trackCount: p.trackCount,
          description: p.description,
          ...(p.artworkUrl ? { artworkUrl: p.artworkUrl } : {}),
        },
      }
    }

    registerAction('ui.toast', async (input) => {
      const message = String(input?.message || '').trim()
      if (!message) return { ok: false }
      const level = ['info', 'success', 'warning', 'error'].includes(input?.level)
        ? input.level
        : 'info'
      await ctx.ui.toast({ level, message }).catch(() => {})
      return { ok: true }
    })

    registerAction('auth.openRelogin', async () => {
      const expired = await authManager.getExpiredActiveSession()
      const active = await authManager.getActiveSession()
      const opened = await openStandaloneReloginModal(
        {
          connectionId: expired?.connectionId || active?.connectionId,
          userid: expired?.userid || active?.userid,
          nickname: expired?.nickname || active?.nickname,
          reason: '手动触发重新登录',
        },
        { manual: true },
      )
      return { ok: opened }
    })

    // Host implicit action bridges (`musicSdk/service.ts`)
    registerAction('search.tips', async (input, op) => {
      const query = String(input?.query || input?.keyword || '')
      return catalogApi.getSearchTips(query, op) as unknown as JsonValue
    })

    registerAction('search.hot', async (_input, op) => {
      const list = await catalogApi.getHotSearch(op)
      return list.map((x) => x.keyword) as unknown as JsonValue
    })

    registerAction('artwork.get', async (input, op) => {
      const song = input?.song || input?.songInfo || input || {}
      const url = await playbackApi.getArtworkUrl(song, op, 480)
      return url || ''
    })

    registerAction('comments.hot', async (input, op) => {
      const song = input?.song || input?.songInfo || input
      return catalogApi.getComments(
        song,
        'hot',
        Number(input?.page) || 1,
        Number(input?.limit) || 20,
        op,
      ) as unknown as JsonValue
    })

    registerAction('comments.get', async (input, op) => {
      const song = input?.song || input?.songInfo || input
      return catalogApi.getComments(
        song,
        'latest',
        Number(input?.page) || 1,
        Number(input?.limit) || 20,
        op,
      ) as unknown as JsonValue
    })

    registerAction('album.list', async (input, op) => {
      const song = input?.song || input?.songInfo || input || {}
      const fallbackHash = String(
        input?.hash ||
          song?.hash ||
          song?.songmid ||
          song?.ref?.id ||
          song?.pluginResource?.id ||
          '',
      ).trim()
      const albumId = String(
        input?.albumId ||
          input?.id ||
          song?.albumId ||
          song?.album_id ||
          song?.albumMid ||
          song?.metadata?.album?.id ||
          getCachedTrackByHash(fallbackHash)?.albumId ||
          '',
      ).trim()
      if ((!albumId || albumId === '0') && !fallbackHash) {
        return { list: [], tracks: [], total: 0 }
      }
      const detail = await catalogApi.getAlbumDetail(
        albumId,
        op,
        Number(input?.page) || 1,
        Number(input?.limit) || 50,
        fallbackHash,
      )
      const items = detail.tracks.map((t) => toSdkTrackItem(t))
      return {
        album: detail.album,
        list: items,
        tracks: items,
        total: detail.total,
      } as unknown as JsonValue
    })

    registerAction('playlist.parse', async (input, op) => {
      const raw = String(input?.url || input?.value || input?.text || '')
      const id = await playlistApi.parsePlaylistInput(raw, op)
      return { id, providerId: PROVIDER_ID }
    })

    registerAction('library.visible', async () => {
      const sel = await ctx.entries.selection().catch(() => null)
      if (sel && (sel as any).selectedSource && (sel as any).selectedSource !== PROVIDER_ID) {
        return false
      }
      const sess = await authManager.getActiveSession()
      return Boolean(sess)
    })

    registerAction(
      'render.recommend',
      defineNativeView(async (_input, op) => {
        const st = await refreshRecommendState(op, false)
        return {
          type: 'page',
          title: '酷狗音乐推荐',
          description: st.signedIn
            ? `${st.nickname || '已登录'} · 专属每日推荐与私人 FM`
            : '酷狗精选推荐',
          actions: [
            { label: '开启私人 FM', action: 'radio.start', primary: true },
            { label: '刷新推荐', action: 'recommend.refresh' },
          ],
          sections: [],
        }
      }),
    )

    registerAction(
      'render.library',
      defineNativeView(async (_input, op) => {
        const sess = await authManager.getActiveSession()
        if (!sess) {
          return {
            type: 'page',
            title: '我的酷狗音乐歌单',
            description: '从右上角账号胶囊登录酷狗音乐后，这里会展示你的「我喜欢」、自建歌单与收藏歌单。',
            actions: [
              { label: '打开我的酷狗音乐', action: 'hub.open', primary: true },
              { label: '粘贴链接导入歌单', action: 'playlist.import.open' },
            ],
            sections: [],
          }
        }

        const all = await libraryApi.listUserPlaylists(op)
        cachedUserPlaylists = all
        lastPlaylistsSyncAt = Date.now()

        const owned = all.filter((p) => p.owned).map(toPlaylistEntity)
        const collected = all.filter((p) => !p.owned).map(toPlaylistEntity)
        const sections: NativeViewSection[] = []
        if (owned.length > 0) {
          sections.push({
            id: 'kg-owned-playlists',
            title: `我喜欢与自建歌单 (${owned.length})`,
            layout: 'grid',
            items: owned,
            onOpen: 'playlist.open',
            itemActions: [{ label: '导入到本地', action: 'playlist.import.card' }],
          })
        }
        if (collected.length > 0) {
          sections.push({
            id: 'kg-collected-playlists',
            title: `收藏的歌单 (${collected.length})`,
            layout: 'grid',
            items: collected,
            onOpen: 'playlist.open',
            itemActions: [{ label: '导入到本地', action: 'playlist.import.card' }],
          })
        }

        return {
          type: 'page',
          title: '我的酷狗音乐歌单',
          description: `${sess.nickname || sess.userid} · 共 ${all.length} 个歌单`,
          actions: [
            { label: '同步我喜欢到本地', action: 'library.syncFavorites', primary: true },
            { label: '管理歌单与云盘', action: 'hub.open', input: { tab: 'library' } },
            { label: '刷新', action: 'library.refresh' },
          ],
          sections,
        }
      }),
    )

    // Discover & Recommend actions
    registerAction('recommend.state', async (_input, op) => {
      const st = await refreshRecommendState(op, false)
      return st as unknown as JsonValue
    })

    registerAction('recommend.refresh', async (_input, op) => {
      recommendService.invalidate()
      const st = await refreshRecommendState(op, true)
      return st as unknown as JsonValue
    })

    registerAction('recommend.radarRefresh', async (_input, op) => {
      const radar = await recommendService.fetchStyleRadar(op, true)
      discoverState = {
        ...discoverState,
        radarTracks: radar.map(toHubTrack),
        updatedAt: Date.now(),
      }
      await ctx.ui.views
        .setState('recommend', discoverState as unknown as JsonObject)
        .catch(() => {})
      void ctx.ui.toast({ level: 'success', message: '已换一批酷狗风格雷达推荐' }).catch(() => {})
      return discoverState as unknown as JsonValue
    })

    registerAction('recommend.setNewSongArea', async (input, op) => {
      const areaId = Number(input?.areaId ?? 0) || 0
      discoverState = { ...discoverState, newSongsAreaId: areaId }
      const songs = await recommendService.fetchNewSongs(areaId, op, 20, false)
      discoverState = {
        ...discoverState,
        newSongs: songs.map(toHubTrack),
        updatedAt: Date.now(),
      }
      await ctx.ui.views
        .setState('recommend', discoverState as unknown as JsonObject)
        .catch(() => {})
      return discoverState as unknown as JsonValue
    })

    // Library & Playlist actions
    registerAction('library.refresh', async (_input, op) => {
      playlistApi.invalidatePlaylistCache()
      cachedUserPlaylists = await libraryApi.listUserPlaylists(op)
      lastPlaylistsSyncAt = Date.now()
      await refreshHubState(op, { kgPlaylists: cachedUserPlaylists }).catch(() => {})
      return { count: cachedUserPlaylists.length }
    })

    registerAction('library.syncFavorites', async (input, op) => {
      const removeStale = Boolean(input?.removeStale)
      const res = await syncService.syncKgFavoritesToLocal(removeStale, op)
      lastPlaylistsSyncAt = 0
      const msg = removeStale
        ? `已镜像同步酷狗「我喜欢」：新增 ${res.added} 首，清理 ${res.removed} 首`
        : `已增量同步酷狗「我喜欢」（共 ${res.totalKgLikes} 首）：补入本地 ${res.added} 首`
      await refreshHubState(op, { lastSyncSummary: msg }, { forcePlaylists: true }).catch(() => {})
      return { ...res, message: msg }
    })

    registerAction('playlist.prefetch', async (input, op) => {
      const id = String(input?.ref?.id || input?.id || '').trim()
      if (!id) return { ok: false }
      await playlistApi
        .fetchPlaylistPage(id, 1, 60, op, {
          listid: input?.listid ? Number(input.listid) : undefined,
        })
        .catch(() => null)
      return { ok: true }
    })

    registerAction('playlist.play', async (input, op) => {
      const id = String(input?.ref?.id || input?.id || '').trim()
      if (!id) throw new Error('歌单 ID 无效')
      const res = await playlistApi.fetchPlaylistPage(id, 1, 100, op, {
        listid: input?.listid ? Number(input.listid) : undefined,
      })
      if (!res.tracks.length) {
        throw new Error('该歌单暂无可播放曲目')
      }
      const items = res.tracks.map((t) => toSdkTrackItem(t))
      return replaceAndPlayRefs(
        items.map((t) => t.ref),
        items[0]?.ref,
        op,
      )
    })

    registerAction('playlist.open', async (input) => {
      const id = String(input?.ref?.id || input?.id || '').trim()
      if (!id) throw new Error('歌单引用无效')
      const hint = playlistApi.getPlaylistSummaryHint(id)
      const title = String(input?.title || hint?.name || '').trim()
      const cover = String(input?.cover || input?.artworkUrl || hint?.artworkUrl || '').trim()
      const author = String(input?.author || hint?.author || '').trim()
      const description = String(input?.description || hint?.description || '').trim()
      const total = Number(input?.trackCount ?? input?.total ?? hint?.trackCount ?? 0) || 0

      // Prewarm first-page SWR cache so entering `list.vue` resolves in 0ms!
      void playlistApi.fetchPlaylistPage(id, 1, 60, systemOperation()).catch(() => null)

      const details = {
        ...(title ? { title } : {}),
        ...(author ? { author } : {}),
        ...(cover ? { cover } : {}),
        ...(total > 0 ? { total } : {}),
        ...(description ? { description } : {}),
      }
      const targetRef: ResourceRef = {
        pluginId: ctx.plugin.id,
        providerId: PROVIDER_ID,
        kind: 'playlist',
        id,
        data: {
          id,
          ...(title ? { name: title, title } : {}),
          ...(cover ? { artworkUrl: cover, cover } : {}),
          ...(author ? { author } : {}),
          ...(description ? { description } : {}),
          ...(total > 0 ? { trackCount: total, total } : {}),
        },
      }

      await ctx.ui.navigation.open({
        page: 'playlist',
        ref: targetRef,
        ...details,
        details,
      } as any)
      return null
    })

    registerAction('playlist.import.open', async (input) => {
      await ctx.ui.playlistImport.open({
        importerId: IMPORTER_ID,
        ...(typeof input?.initialValue === 'string' ? { initialValue: input.initialValue } : {}),
        title: '导入酷狗音乐歌单',
      })
      return { ok: true }
    })

    registerAction('playlist.import.card', async (input, op) => {
      const id = String(input?.ref?.id || input?.id || '').trim()
      if (!id) throw new Error('歌单 ID 无效')
      return syncService.pullKgPlaylistToLocal(id, input?.title, op)
    })

    registerAction('track.likeKg', async (input, op) => {
      const hash = String(input?.hash || '').trim().toUpperCase()
      if (!/^[0-9A-F]{32}$/.test(hash)) {
        throw new Error('歌曲 Hash 无效')
      }
      const liked = input?.liked !== false
      const fav = await libraryApi.resolveFavoritesPlaylist(op)
      const listid = fav.listid || 2
      if (liked) {
        await libraryApi.addTracksToPlaylist(
          listid,
          [{ hash, title: input?.title, artist: input?.artist }],
          op,
        )
      } else {
        await libraryApi.removeTracksFromPlaylist(listid, [{ hash }], op)
      }
      scheduleSilentPlaylistsRefresh(400)
      const msg = liked ? '已收藏到酷狗音乐「我喜欢」' : '已从酷狗音乐「我喜欢」移除'
      return { ok: true, liked, message: msg }
    })

    registerAction('play', async (input, op) => {
      const refs: ResourceRef[] = Array.isArray(input?.refs)
        ? input.refs
        : input?.ref
          ? [input.ref]
          : []
      return replaceAndPlayRefs(refs, input?.ref, op)
    })

    // Radio actions
    registerAction('radio.start', async (input, op) => {
      const mode: 'fm' | 'ai' | 'current' =
        input?.mode === 'ai' ? 'ai' : input?.mode === 'current' ? 'current' : 'fm'
      return radioController.start(mode, op, input?.seedTrack) as unknown as Promise<JsonValue>
    })

    registerAction('radio.stop', async (input, op) => {
      const restore = input?.restore !== false
      return radioController.stop(restore, op) as unknown as Promise<JsonValue>
    })

    registerAction('radio.status', async () => {
      return radioController.getSnapshot() as unknown as JsonValue
    })

    // Login modal actions
    registerAction('login.state', async (_input, op) => {
      if (
        loginCustomState.channel !== 'cookie' &&
        !loginCustomState.qrImage &&
        loginCustomState.status !== 'error' &&
        !hostLoginActive
      ) {
        await initChallengeForChannel(loginCustomState.channel || 'kg', op).catch(() => null)
      }
      await ctx.ui.views
        .setState('login', {
          status: loginCustomState.status,
          qrImage: loginCustomState.qrImage,
          custom: loginCustomState,
        } as unknown as JsonObject)
        .catch(() => {})
      return loginCustomState as unknown as JsonValue
    })

    registerAction('login.switchChannel', async (input, op) => {
      const ch: 'kg' | 'wx' | 'cookie' =
        input?.channel === 'wx' ? 'wx' : input?.channel === 'cookie' ? 'cookie' : 'kg'
      await initChallengeForChannel(ch, op)
      return loginCustomState as unknown as JsonValue
    })

    registerAction('login.refreshQr', async (_input, op) => {
      const ch = loginCustomState.channel === 'wx' ? 'wx' : 'kg'
      await initChallengeForChannel(ch, op)
      return loginCustomState as unknown as JsonValue
    })

    registerAction('login.submitCookie', async (input, op) => {
      await client.ensurePermission(PERMISSION_KEYS.CREDENTIAL, op, {
        notifyOnDenied: true,
        contextLabel: '验证并保存酷狗音乐 Cookie 登录凭据',
        forceToast: true,
      })
      const raw = String(input?.cookie || '').trim()
      const parsed = authManager.sessionFromCookieString(raw)
      const verified = await authManager.enrichProfileAndVip(parsed, null, op, {
        preLoginVerify: true,
      })

      if (standaloneReloginOpen && !hostLoginActive) {
        await completeStandaloneRelogin(verified, op)
        return {
          ok: true,
          message: `已恢复酷狗音乐登录：${verified.nickname || verified.userid}`,
        }
      }

      pendingCookieSession = verified
      pendingCookieCredential = authManager.getSessionCookieHeader(verified)
      await publishLoginModalState({
        status: 'confirmed',
        message: `已验证账号「${verified.nickname || verified.userid}」，正在完成授权…`,
      })
      return {
        ok: true,
        message: `已验证酷狗账号：${verified.nickname || verified.userid}`,
      }
    })

    // Hub Drawer actions
    registerAction('hub.open', async (input, op) => {
      hubOpenSeq++
      const tab = (
        ['library', 'report', 'explore', 'settings'].includes(input?.tab) ? input.tab : hubState.activeTab
      ) as HubViewState['activeTab']
      const pendingTarget = input?.pendingExploreTarget
        ? { ...input.pendingExploreTarget, seq: hubOpenSeq }
        : undefined
      await refreshHubState(op, {
        activeTab: tab,
        openSeq: hubOpenSeq,
        pendingExploreTarget: pendingTarget,
      })
      if (typeof ctx.ui.openView === 'function') {
        await ctx.ui.openView('hub').catch(() => {})
      }
      return { ok: true }
    })

    registerAction('hub.openCurrentTrack', async (_input, op) => {
      hubOpenSeq++
      await refreshHubState(op, { activeTab: 'explore', openSeq: hubOpenSeq })
      if (typeof ctx.ui.openView === 'function') {
        await ctx.ui.openView('hub').catch(() => {})
      }
      return { ok: true }
    })

    registerAction('hub.state', async (input, op) => {
      const tab = ['library', 'report', 'explore', 'settings'].includes(input?.activeTab)
        ? input.activeTab
        : hubState.activeTab
      const force = Boolean(input?.force)
      const st = await refreshHubState(
        op,
        { activeTab: tab },
        { forcePlaylists: force, forceReport: force },
      )
      return st as unknown as JsonValue
    })

    registerAction('hub.poll', async (input, op) => {
      if (Date.now() - lastBackgroundMaintenanceAt >= 10 * 60_000) {
        lastBackgroundMaintenanceAt = Date.now()
        void authManager.runBackgroundMaintenance(op, 'poll').catch(() => {})
      }
      const tab = ['library', 'report', 'explore', 'settings'].includes(input?.activeTab)
        ? input.activeTab
        : hubState.activeTab
      const st = await refreshHubState(op, { activeTab: tab }, { silent: true })
      return st as unknown as JsonValue
    })

    registerAction('hub.refreshReport', async (_input, op) => {
      cachedListeningReport = await listeningService.fetchListeningReport(
        cachedUserPlaylists.length,
        op,
      )
      lastReportSyncAt = Date.now()
      const st = await refreshHubState(op, {
        activeTab: 'report',
        listeningReport: cachedListeningReport,
      })
      return st as unknown as JsonValue
    })

    registerAction('hub.claimYouthVip', async (_input, op) => {
      const res = await authManager.claimYouthDayVip(op)
      await refreshHubState(op, {}, { silent: true }).catch(() => {})
      return { ok: true, message: res.message }
    })

    registerAction('hub.fetchCloudTracks', async (input, op) => {
      const page = Math.max(1, Number(input?.page) || 1)
      const pagesize = Math.min(100, Math.max(1, Number(input?.pagesize) || 50))
      const cloud = await libraryApi.fetchCloudDrive(page, pagesize, op)
      cachedCloudSummary = {
        count: cloud.count,
        sizeBytes: cloud.sizeBytes,
        maxSizeBytes: cloud.maxSizeBytes,
      }
      lastCloudSyncAt = Date.now()
      return cloud as unknown as JsonValue
    })

    registerAction('hub.fetchPlaylistTracks', async (input, op) => {
      const id = String(input?.id || '').trim()
      if (!id) throw new Error('歌单 ID 不能为空')
      const page = Math.max(1, Number(input?.page) || 1)
      const pagesize = Math.min(200, Math.max(1, Number(input?.pagesize) || 60))
      const res = await playlistApi.fetchPlaylistPage(id, page, pagesize, op, {
        listid: input?.listid ? Number(input.listid) : undefined,
      })
      return {
        tracks: res.tracks.map(toHubTrack),
        total: res.total,
        hasMore: res.hasMore,
      } as unknown as JsonValue
    })

    registerAction('hub.exploreArtist', async (input, op) => {
      const kw = String(input?.idOrKeyword || input?.id || input?.keyword || '').trim()
      const detail = await catalogApi.getArtistDetail(kw, op)
      const serialized = {
        artist: detail.artist,
        topTracks: detail.topTracks.map(toHubTrack),
        albums: detail.albums,
      }
      await refreshHubState(op, { activeTab: 'explore', artistDetail: serialized })
      return serialized as unknown as JsonValue
    })

    registerAction('hub.fetchArtistDetail', async (input, op) => {
      const kw = String(input?.idOrKeyword || input?.id || input?.keyword || '').trim()
      const detail = await catalogApi.getArtistDetail(kw, op)
      return {
        artist: detail.artist,
        topTracks: detail.topTracks.map(toHubTrack),
        albums: detail.albums,
      } as unknown as JsonValue
    })

    registerAction('hub.exploreAlbum', async (input, op) => {
      const albumId = String(input?.albumId || input?.id || '').trim()
      const fallbackHash = String(input?.hash || input?.trackHash || '').trim()
      const detail = await catalogApi.getAlbumDetail(
        albumId,
        op,
        Number(input?.page) || 1,
        Number(input?.limit) || 100,
        fallbackHash,
      )
      const serialized = {
        album: detail.album,
        tracks: detail.tracks.map(toHubTrack),
      }
      await refreshHubState(op, { activeTab: 'explore', albumDetail: serialized })
      return serialized as unknown as JsonValue
    })

    registerAction('hub.fetchAlbumDetail', async (input, op) => {
      const albumId = String(input?.albumId || input?.id || '').trim()
      const fallbackHash = String(input?.hash || input?.trackHash || '').trim()
      const detail = await catalogApi.getAlbumDetail(
        albumId,
        op,
        Number(input?.page) || 1,
        Number(input?.limit) || 100,
        fallbackHash,
      )
      return {
        album: detail.album,
        tracks: detail.tracks.map(toHubTrack),
      } as unknown as JsonValue
    })

    registerAction('hub.searchArtistsAlbums', async (input, op) => {
      const keyword = String(input?.keyword || '').trim()
      const res = await catalogApi.searchArtistsAndAlbums(keyword, op)
      const searchResults = { keyword, artists: res.artists, albums: res.albums }
      await refreshHubState(op, { activeTab: 'explore', searchResults })
      return searchResults as unknown as JsonValue
    })

    registerAction('hub.playTracks', async (input, op) => {
      const refs: ResourceRef[] = Array.isArray(input?.refs)
        ? input.refs
        : input?.ref
          ? [input.ref]
          : []
      return replaceAndPlayRefs(refs, input?.ref, op)
    })

    registerAction('hub.pullPlaylistToLocal', async (input, op) => {
      const playlistId = String(input?.playlistId || input?.id || '').trim()
      const res = await syncService.pullKgPlaylistToLocal(playlistId, input?.name, op)
      await refreshHubState(op, {}, { silent: true }).catch(() => {})
      return res
    })

    registerAction('hub.pushLocalToKg', async (input, op) => {
      const localPlaylistId = String(input?.localPlaylistId || '').trim()
      const targetListId = Number(input?.targetListId || 0)
      const res = await syncService.pushLocalPlaylistToKg(localPlaylistId, targetListId, op)
      await refreshHubState(op, {}, { forcePlaylists: true }).catch(() => {})
      return res
    })

    registerAction('hub.createKgPlaylist', async (input, op) => {
      const created = await libraryApi.createPlaylist(String(input?.name || ''), op)
      await refreshHubState(op, {}, { forcePlaylists: true }).catch(() => {})
      return created as unknown as JsonValue
    })

    registerAction('hub.deleteKgPlaylist', async (input, op) => {
      const listid = Number(input?.listid || 0)
      await libraryApi.deletePlaylist(listid, op)
      cachedUserPlaylists = cachedUserPlaylists.filter((p) => p.listid !== listid)
      lastPlaylistsSyncAt = 0
      playlistApi.invalidatePlaylistCache()
      await refreshHubState(
        op,
        { kgPlaylists: cachedUserPlaylists },
        { forcePlaylists: true },
      ).catch(() => {})
      return { ok: true }
    })

    registerAction('hub.updateSettings', async (input, op) => {
      runtimeSettings = {
        ...runtimeSettings,
        ...(typeof input?.syncLikeOnHeart === 'boolean'
          ? { syncLikeOnHeart: input.syncLikeOnHeart }
          : {}),
        ...(typeof input?.syncListeningHistory === 'boolean'
          ? { syncListeningHistory: input.syncListeningHistory }
          : {}),
        ...(typeof input?.allowTrialFallback === 'boolean'
          ? { allowTrialFallback: input.allowTrialFallback }
          : {}),
        ...(typeof input?.preferCloudDrive === 'boolean'
          ? { preferCloudDrive: input.preferCloudDrive }
          : {}),
        ...(typeof input?.enableKrcWordTiming === 'boolean'
          ? { enableKrcWordTiming: input.enableKrcWordTiming }
          : {}),
        ...(typeof input?.enableTranslation === 'boolean'
          ? { enableTranslation: input.enableTranslation }
          : {}),
        ...(typeof input?.enableRomanization === 'boolean'
          ? { enableRomanization: input.enableRomanization }
          : {}),
      }
      await ctx.storage
        .set(STORAGE_SETTINGS_KEY, runtimeSettings as unknown as JsonValue)
        .catch(() => {})
      await Promise.all([
        refreshHubState(op, { settings: runtimeSettings }, { silent: true }).catch(() => {}),
        publishSettingsViewState().catch(() => {}),
      ])
      return runtimeSettings as unknown as JsonValue
    })

    registerAction('settings.state', async () => {
      const st = await publishSettingsViewState()
      return st as unknown as JsonValue
    })

    // ==================== 10. Register 5 Named AI Tools (`kg_*`) ====================
    function registerAiTool(
      id: string,
      handler: (input: any, op: OperationContext) => Promise<JsonObject>,
    ) {
      ctx.effects.add(
        ctx.aiTools.register(id, (input: any, op) =>
          runWithPluginLog(`[aiTool:${id}]`, summarizeSafeInput(input), op, () =>
            handler(input, op),
          ),
        ),
      )
    }

    registerAiTool('ai.daily', async (input: any, op) => {
      const section = String(input?.section || 'all')
      const limit = Math.min(30, Math.max(1, Number(input?.limit) || 10))
      const sess = await authManager.getActiveSession()

      const [daily, radar, newSongs, hot] = await Promise.all([
        (section === 'all' || section === 'daily') && sess
          ? recommendService.fetchDailyRecommend(op).catch(() => [])
          : Promise.resolve([]),
        section === 'all' || section === 'radar'
          ? recommendService.fetchStyleRadar(op).catch(() => [])
          : Promise.resolve([]),
        section === 'all' || section === 'new'
          ? recommendService.fetchNewSongs(0, op, limit).catch(() => [])
          : Promise.resolve([]),
        section === 'all' || section === 'hot'
          ? catalogApi.getHotSearch(op).catch(() => [])
          : Promise.resolve([]),
      ])

      const fmt = (list: any[]) =>
        list.slice(0, limit).map((t) => ({
          hash: t.hash,
          title: t.title,
          artist: t.artists.map((a: any) => a.name).join('、'),
          album: t.albumTitle,
        }))

      return {
        signedIn: Boolean(sess),
        ...(daily.length ? { dailyRecommend: fmt(daily) } : {}),
        ...(radar.length ? { styleRadar: fmt(radar) } : {}),
        ...(newSongs.length ? { newSongs: fmt(newSongs) } : {}),
        ...(hot.length ? { hotSearch: hot.slice(0, limit) } : {}),
      } as unknown as JsonObject
    })

    registerAiTool('ai.radio', async (input: any, op) => {
      const action = String(input?.action || 'start')
      if (action === 'status') {
        return radioController.getSnapshot() as unknown as JsonObject
      }
      if (action === 'stop') {
        return (await radioController.stop(true, op)) as unknown as JsonObject
      }
      const mode: 'fm' | 'ai' | 'current' =
        input?.mode === 'ai' ? 'ai' : input?.mode === 'current' ? 'current' : 'fm'
      return (await radioController.start(mode, op)) as unknown as JsonObject
    })

    registerAiTool('ai.artist', async (input: any, op) => {
      const keyword = String(input?.keyword || '').trim()
      const limit = Math.min(30, Math.max(1, Number(input?.limit) || 10))
      const detail = await catalogApi.getArtistDetail(keyword, op, limit)
      return {
        artist: detail.artist,
        topTracks: detail.topTracks.slice(0, limit).map((t) => ({
          hash: t.hash,
          title: t.title,
          artist: t.artists.map((a) => a.name).join('、'),
          album: t.albumTitle,
        })),
        albums: detail.albums.slice(0, 10),
      } as unknown as JsonObject
    })

    registerAiTool('ai.syncLikes', async (input: any, op) => {
      const removeStale = Boolean(input?.removeStale)
      const res = await syncService.syncKgFavoritesToLocal(removeStale, op)
      return res as unknown as JsonObject
    })

    registerAiTool('ai.listeningReport', async (input: any, op) => {
      const limit = Math.min(30, Math.max(1, Number(input?.limit) || 10))
      const report = await listeningService.fetchListeningReport(
        cachedUserPlaylists.length,
        op,
      )
      return {
        level: report.level,
        totalMinutes: report.totalMinutes,
        todayMinutes: report.todayMinutes,
        topArtistName: report.topArtistName || null,
        recentTracks: report.recentTracks.slice(0, limit).map((t) => ({
          hash: t.hash,
          title: t.title,
          artist: t.artist,
        })),
        rankTracks: report.rankTracks.slice(0, limit).map((t) => ({
          hash: t.hash,
          title: t.title,
          artist: t.artist,
          playCount: t.playCount || null,
        })),
      } as unknown as JsonObject
    })

    const bootSession = await authManager.getActiveSession().catch(() => null)
    const bootDevice = client.getDevice()
    client.log('info', `[boot] 酷狗音乐插件 v${ctx.plugin.version} 已激活就绪`, {
      providerId: PROVIDER_ID,
      signedIn: Boolean(bootSession),
      userid: bootSession?.userid || '',
      vipLevel: bootSession?.vipLevel || 'FREE',
      dfidReady: Boolean(bootDevice?.dfid && bootDevice.dfid !== '-'),
      dfidVerified: Boolean(bootDevice?.dfidVerified),
    })
})
