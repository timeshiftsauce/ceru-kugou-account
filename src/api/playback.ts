import type {
  LyricsDocument,
  OperationContext,
  ResolveResult,
  ResourceRef,
} from '@shiqianjiang/ceru-plugin-sdk'
import {
  KG_APPID,
  KG_CLIENTVER,
  KG_IMAGE_BASE,
  KG_LYRICS_BASE,
  KG_TO_QUALITY,
  KG_TRACKER_VER,
  QUALITIES,
  QUALITY_TO_KG,
  type KgQuality,
} from '../constants.js'
import { decryptKrcContent, parseKrcToDocument, parsePlainLrcToDocument } from '../crypto/krc.js'
import {
  ensureHttpsUrl,
  md5Hex,
  resolveKgCoverUrl,
  signCloudKey,
  signatureAndroidParams,
  upgradeKgArtworkUrl,
} from '../crypto/kugouCrypto.js'
import type { PluginRuntimeSettings } from '../types.js'
import type { KgAuthManager } from './auth.js'
import type { KugouClient } from './client.js'
import {
  applyRelateGoodsQualities,
  getCachedTrackByHash,
  rememberNormalizedTrack,
} from './normalizer.js'

interface ResolvedPrivilegePlan {
  baseHash: string
  mixsongid: number
  albumId: number
  audioId: number
  title: string
  qualityHashes: Partial<Record<KgQuality, string>>
  qualitySizes: Partial<Record<KgQuality, number>>
}

const QUALITY_FALLBACK_ORDER: KgQuality[] = [
  'master',
  'atmos_plus',
  'atmos',
  'hires',
  'flac',
  '320k',
  '192k',
  '128k',
]

const LOSSLESS_OR_SPATIAL_QUALITIES = new Set<KgQuality>([
  'master',
  'atmos_plus',
  'atmos',
  'hires',
  'flac',
])

export class KugouPlaybackApi {
  constructor(
    private readonly client: KugouClient,
    private readonly auth: KgAuthManager,
    private readonly getSettings: () => PluginRuntimeSettings,
  ) {}

  private extractTrackIdentifiers(resource: ResourceRef, songObj?: any): {
    hash: string
    mixsongid: number
    albumId: number
    audioId: number
    title: string
    artworkUrl: string
    durationMs: number
  } {
    const dataSong = (resource.data as any)?.song || songObj || {}
    const rawId = String(resource.id || '').trim()
    const candidateHash = [
      rawId,
      dataSong?.hash,
      dataSong?.songmid,
      (resource.data as any)?.hash,
    ]
      .map((v) => String(v || '').trim().toUpperCase())
      .find((v) => /^[0-9A-F]{32}$/.test(v)) || ''

    const cached = getCachedTrackByHash(candidateHash || rawId)
    const mixsongid =
      Number(
        dataSong?.mixsongid ??
          dataSong?.MixSongID ??
          dataSong?.album_audio_id ??
          cached?.mixsongid ??
          (/^\d+$/.test(rawId) ? rawId : 0),
      ) || 0
    const albumId = Number(dataSong?.albumId ?? dataSong?.album_id ?? cached?.albumId ?? 0) || 0
    const audioId = Number(dataSong?.audioId ?? dataSong?.audio_id ?? cached?.audioId ?? 0) || 0
    const title = String(
      dataSong?.name ||
        (cached ? `${cached.artists.map((a) => a.name).join('、')} - ${cached.title}` : ''),
    ).trim()
    const artworkUrl = String(dataSong?.img || cached?.artworkUrl || '').trim()
    const durationMs = Number(cached?.durationMs || 0)

    return {
      hash: candidateHash || cached?.hash || '',
      mixsongid,
      albumId,
      audioId,
      title,
      artworkUrl,
      durationMs,
    }
  }

  /**
   * Queries `/v2/get_res_privilege/lite` (`media.store.kugou.com`) to discover exact per-quality hashes
   * (`128`, `320`, `flac`, `high`, `viper_atmos`, `viper_surround`, `viper_clear`, `super`) and `mixsongid`
   * even when a playlist track was persisted with only a single 32-hex `hash`!
   */
  private async resolvePrivilegePlan(
    resource: ResourceRef,
    operation: OperationContext,
    songObj?: any,
  ): Promise<ResolvedPrivilegePlan> {
    const ids = this.extractTrackIdentifiers(resource, songObj)
    const cached = ids.hash ? getCachedTrackByHash(ids.hash) : undefined
    const qualityHashes: Partial<Record<KgQuality, string>> = {
      ...(cached?.qualityHashes || {}),
    }
    const qualitySizes: Partial<Record<KgQuality, number>> = {
      ...(cached?.qualitySizes || {}),
    }
    if (ids.hash && !qualityHashes['128k']) {
      qualityHashes['128k'] = ids.hash
    }

    let mixsongid = ids.mixsongid
    let albumId = ids.albumId

    if (ids.hash && (!cached?.privilegeEnriched || !mixsongid)) {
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
            resource: [
              {
                type: 'audio',
                page_id: 0,
                hash: ids.hash.toLowerCase(),
                album_id: albumId || 0,
              },
            ],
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
        })
        .catch(() => null)

      const item = Array.isArray(priv?.data) ? priv.data[0] : null
      if (item) {
        if (!mixsongid && Number(item.album_audio_id) > 0) {
          mixsongid = Number(item.album_audio_id)
        }
        const resolvedAid =
          Number(item.album_id) > 0
            ? Number(item.album_id)
            : Number(item.recommend_album_id) > 0
              ? Number(item.recommend_album_id)
              : 0
        if (!albumId && resolvedAid > 0) {
          albumId = resolvedAid
        }
        applyRelateGoodsQualities(item.relate_goods, qualityHashes, qualitySizes)
        if (cached) {
          rememberNormalizedTrack({
            ...cached,
            mixsongid: mixsongid || cached.mixsongid,
            albumId: albumId ? String(albumId) : cached.albumId,
            qualities: QUALITIES.filter((q) => Boolean(qualityHashes[q])),
            qualityHashes,
            qualitySizes,
            privilegeEnriched: true,
          })
        } else if (ids.hash) {
          const rawName = String(item.name || ids.title || '').trim()
          const dashIdx = rawName.indexOf(' - ')
          const parsedArtist = String(
            item.singername || item.author_name || (dashIdx > 0 ? rawName.slice(0, dashIdx) : ''),
          ).trim()
          const parsedTitle = String(
            dashIdx > 0 ? rawName.slice(dashIdx + 3) : rawName || ids.hash,
          ).trim()
          const rawDur = Number(item.info?.duration || ids.durationMs || 0)
          const durationMs = rawDur > 0 && rawDur < 3600 ? rawDur * 1000 : Math.max(0, rawDur)
          rememberNormalizedTrack({
            hash: ids.hash,
            mixsongid,
            audioId: Number(item.audio_id || ids.audioId || 0) || 0,
            title: parsedTitle || '未知歌曲',
            artists: [{ id: '', name: parsedArtist || '未知歌手' }],
            albumId: albumId ? String(albumId) : '',
            albumTitle: String(item.album_name || ''),
            durationMs,
            artworkUrl: ids.artworkUrl,
            payType: 0,
            vip: false,
            qualities: QUALITIES.filter((q) => Boolean(qualityHashes[q])),
            qualityHashes,
            qualitySizes,
            privilegeEnriched: true,
          })
        }
      }
    }

    // If user requested `atmos_plus` (`全景增强`) and track has `atmos` (`viper_atmos`), share its hash
    if (!qualityHashes['atmos_plus'] && qualityHashes['atmos']) {
      qualityHashes['atmos_plus'] = qualityHashes['atmos']
    }

    return {
      baseHash: ids.hash,
      mixsongid,
      albumId,
      audioId: ids.audioId,
      title: ids.title,
      qualityHashes,
      qualitySizes,
    }
  }

  private buildCandidateChain(requested: string | undefined, plan: ResolvedPrivilegePlan): {
    quality: KgQuality
    kgQuality: string
    hash: string
  }[] {
    const target: KgQuality = QUALITIES.includes(requested as KgQuality)
      ? (requested as KgQuality)
      : '320k'
    const startIdx = Math.max(0, QUALITY_FALLBACK_ORDER.indexOf(target))
    const ordered = QUALITY_FALLBACK_ORDER.slice(startIdx)
    const out: { quality: KgQuality; kgQuality: string; hash: string }[] = []
    const seen = new Set<string>()

    for (const q of ordered) {
      const h = (plan.qualityHashes[q] || (q === '128k' ? plan.baseHash : '')).toLowerCase()
      if (!h) continue
      const kgQ = QUALITY_TO_KG[q]
      const sig = `${kgQ}:${h}`
      if (seen.has(sig)) continue
      seen.add(sig)
      out.push({ quality: q, kgQuality: kgQ, hash: h })
    }

    if (out.length === 0 && plan.baseHash) {
      out.push({ quality: '128k', kgQuality: '128', hash: plan.baseHash.toLowerCase() })
    }
    return out
  }

  async resolveTrack(
    resource: ResourceRef,
    requestedQuality: string | undefined,
    operation: OperationContext,
    failureHelper: (fault: any) => ResolveResult,
  ): Promise<ResolveResult> {
    const settings = this.getSettings()
    const plan = await this.resolvePrivilegePlan(resource, operation)
    if (!plan.baseHash) {
      this.client.log('error', '[playback] 歌曲缺少有效的 32 位酷狗音频 Hash', {
        resourceId: String(resource.id || ''),
      })
      return failureHelper({
        code: 'not-found',
        reason: '歌曲缺少有效的酷狗音频 Hash，无法解析播放地址',
      })
    }

    const candidates = this.buildCandidateChain(requestedQuality, plan)
    const discoveredQualities = QUALITIES.filter((q) => Boolean(plan.qualityHashes[q]))
    let lastStatus = 0
    let sawVipBlock = false

    const resolved = await this.auth.withAuthRetry(operation, async ({ session, credential }) => {
      const cached = getCachedTrackByHash(plan.baseHash)
      this.client.log('info', '[playback] 开始解析酷狗音频播放地址', {
        hashPrefix: plan.baseHash.slice(0, 10),
        title: plan.title || cached?.title || '',
        requestedQuality: requestedQuality || '320k',
        discoveredQualities: discoveredQualities.join(','),
        candidateChain: candidates.map((c) => `${c.quality}(${c.kgQuality})`).join(' -> '),
        signedIn: Boolean(session),
        vipLevel: session?.vipLevel || 'GUEST',
      })

      // 1. Personal Cloud Disk priority if track is flagged as cloud
      if (session && settings.preferCloudDrive && cached?.cloud) {
        const cloudUrl = await this.tryResolveCloudUrl(
          plan.baseHash,
          plan.mixsongid,
          plan.audioId,
          plan.title,
          session,
          credential,
          operation,
        )
        if (cloudUrl) {
          this.client.log('info', '[playback] 命中酷狗个人音乐云盘直链播放', {
            hashPrefix: plan.baseHash.slice(0, 10),
          })
          return {
            url: cloudUrl,
            quality: requestedQuality || 'flac',
          }
        }
      }

      const isPreviewClip = (url: string, timeLenSec: number): boolean => {
        if (settings.allowTrialFallback) return false
        if (url.includes('/yp/clip/')) return true
        const trackDurMs = cached?.durationMs || 0
        if (timeLenSec > 0 && timeLenSec <= 65 && (trackDurMs === 0 || trackDurMs > 95_000)) {
          return true
        }
        return false
      }

      const isSilentMp3Downgrade = (
        targetQuality: KgQuality,
        extName: string,
        bitRateBps: number,
        url: string,
      ): boolean => {
        if (!LOSSLESS_OR_SPATIAL_QUALITIES.has(targetQuality)) return false
        const ext = extName.trim().toLowerCase()
        if (ext === 'mp3' || /\.mp3(?:\?|$)/i.test(url)) return true
        if (bitRateBps > 0 && bitRateBps <= 325_000) return true
        return false
      }

      const tryV6PrivUrl = async (cand: {
        quality: KgQuality
        kgQuality: string
        hash: string
      }): Promise<{ url: string; quality: KgQuality; format?: string } | null> => {
        if (!session) return null
        const mid = this.client.getDevice().mid
        const privUrlRes = await this.client
          .request<any>({
            path: '/v6/priv_url',
            method: 'POST',
            router: 'tracker.kugou.com',
            data: {
              area_code: '1',
              behavior: 'play',
              qualities: [cand.kgQuality],
              resource: {
                album_audio_id: plan.mixsongid || 0,
                collect_list_id: '3',
                collect_time: Date.now(),
                hash: cand.hash,
                id: 0,
                page_id: 1,
                type: 'audio',
              },
              token: session.token,
              tracker_param: {
                all_m: 1,
                auth: '',
                is_free_part: settings.allowTrialFallback ? 1 : 0,
                key: md5Hex(
                  `${cand.hash}185672dd44712f60bb1736df5a377e82${KG_APPID}${mid}${session.userid}`,
                ),
                module_id: 0,
                need_climax: 0,
                need_xcdn: 1,
                open_time: '',
                pid: '411',
                pidversion: '3001',
                priv_vip_type: '6',
                viptoken: session.vipToken || '',
              },
              userid: String(session.userid),
              vip: session.vipType || 0,
            },
            session,
            credential,
            operation,
            permissionContext: '解析酷狗会员高音质/母带播放地址',
          })
          .catch((err) => {
            if (
              err &&
              typeof err === 'object' &&
              (err.code === 'AUTH_EXPIRED' || err.code === 'PERMISSION_DENIED')
            ) {
              throw err
            }
            return null
          })

        const dataArr = Array.isArray(privUrlRes?.data) ? privUrlRes.data : []
        for (const entry of dataArr) {
          if (Array.isArray(entry?.fail_process) && entry.fail_process.length > 0) {
            sawVipBlock = true
          }
          const rawUrl =
            entry?.info?.tracker_url?.[0] ||
            entry?.url?.[0] ||
            (typeof entry?.url === 'string' ? entry.url : '')
          const u = ensureHttpsUrl(rawUrl)
          if (!u) continue
          const durSec = Number(entry?.info?.duration ?? 0)
          const bitRate = Number(entry?.info?.bitrate ?? 0)
          const ext = String(entry?.info?.extname || '')
          if (isPreviewClip(u, durSec > 1000 ? Math.round(durSec / 1000) : durSec)) {
            sawVipBlock = true
            continue
          }
          if (isSilentMp3Downgrade(cand.quality, ext, bitRate > 10000 ? bitRate : bitRate * 1000, u)) {
            continue
          }
          this.client.log('info', '[playback] 酷狗音频流解析成功 (/v6/priv_url)', {
            hashPrefix: cand.hash.slice(0, 10),
            requestedQuality: requestedQuality || '320k',
            actualQuality: cand.quality,
            kgQuality: cand.kgQuality,
            extName: ext,
            bitRate,
          })
          return {
            url: u,
            quality: cand.quality,
            ...(ext ? { format: ext } : {}),
          }
        }
        return null
      }

      const tryV5Url = async (
        cand: { quality: KgQuality; kgQuality: string; hash: string },
        conceptMode: boolean,
      ): Promise<{ url: string; quality: KgQuality; format?: string } | null> => {
        const resp = await this.client
          .request<any>({
            path: '/v5/url',
            method: 'GET',
            router: 'trackercdn.kugou.com',
            params: {
              album_id: plan.albumId || 0,
              area_code: 1,
              hash: cand.hash,
              ssa_flag: 'is_fromtrack',
              version: KG_TRACKER_VER,
              page_id: conceptMode ? 967177915 : 151369488,
              quality: cand.kgQuality,
              album_audio_id: plan.mixsongid || 0,
              behavior: 'play',
              pid: conceptMode ? 411 : 2,
              cmd: 26,
              pidversion: 3001,
              IsFreePart: settings.allowTrialFallback ? 1 : 0,
              ppage_id: conceptMode
                ? '356753938,823673182,967485191'
                : '463467626,350369493,788954147',
              cdnBackup: 1,
              module: '',
              clientver: KG_TRACKER_VER,
            },
            encryptType: conceptMode ? 'concept' : 'android',
            encryptKey: true,
            liteSignKey: conceptMode,
            ignoreAuthExpiry: conceptMode,
            session,
            credential,
            operation,
            permissionContext: '解析酷狗音乐音频播放地址',
          })
          .catch((err) => {
            if (
              err &&
              typeof err === 'object' &&
              (err.code === 'PERMISSION_DENIED' || (!conceptMode && err.code === 'AUTH_EXPIRED'))
            ) {
              throw err
            }
            return null
          })

        lastStatus = Number(resp?.status ?? lastStatus)
        if (
          Array.isArray(resp?.fail_process) ||
          Number(resp?.priv_status) > 0 ||
          lastStatus === 2 ||
          lastStatus === 3
        ) {
          sawVipBlock = true
        }

        const urls: string[] = [
          ...(Array.isArray(resp?.url)
            ? resp.url
            : typeof resp?.url === 'string'
              ? [resp.url]
              : []),
          ...(Array.isArray(resp?.backupUrl) ? resp.backupUrl : []),
        ]
          .map((u) => ensureHttpsUrl(u))
          .filter(Boolean)

        if (!urls.length) return null
        const ext = String(resp?.extName || '')
        const bitRate = Number(resp?.bitRate || 0)
        const timeLen = Number(resp?.timeLength || 0)
        if (isPreviewClip(urls[0], timeLen)) {
          sawVipBlock = true
          return null
        }
        if (isSilentMp3Downgrade(cand.quality, ext, bitRate, urls[0])) {
          this.client.log('debug', '[playback] 拦截上游高音质静默降级为 MP3，继续尝试高权通道', {
            candidateQuality: cand.quality,
            kgQuality: cand.kgQuality,
            returnedExt: ext,
            returnedBitRate: bitRate,
            conceptMode,
          })
          return null
        }

        this.client.log(
          'info',
          `[playback] 酷狗音频流解析成功 (/v5/url${conceptMode ? ' concept' : ''})`,
          {
            hashPrefix: cand.hash.slice(0, 10),
            requestedQuality: requestedQuality || '320k',
            actualQuality: cand.quality,
            kgQuality: cand.kgQuality,
            extName: ext,
            bitRate,
            signedIn: Boolean(session),
          },
        )
        return {
          url: urls[0],
          quality: cand.quality,
          ...(ext ? { format: ext } : {}),
        }
      }

      // 2. Cascade through each quality tier from requested quality downwards!
      // For signed-in lossless / spatial / master (`viper_clear`) tiers, try `/v6/priv_url` (with `viptoken`)
      // AND Concept VIP (`pid=411`) AT THAT TIER before dropping to a lower quality!
      for (const cand of candidates) {
        if (session && LOSSLESS_OR_SPATIAL_QUALITIES.has(cand.quality)) {
          const viaPriv = await tryV6PrivUrl(cand)
          if (viaPriv) return viaPriv

          const viaStd = await tryV5Url(cand, false)
          if (viaStd) return viaStd

          const viaConcept = await tryV5Url(cand, true)
          if (viaConcept) return viaConcept
        } else {
          const viaStd = await tryV5Url(cand, false)
          if (viaStd) return viaStd

          if (session) {
            const viaConcept = await tryV5Url(cand, true)
            if (viaConcept) return viaConcept

            const viaPriv = await tryV6PrivUrl(cand)
            if (viaPriv) return viaPriv
          }
        }
      }

      // 3. Last-chance Cloud Disk lookup if user uploaded this track to KuGou Cloud!
      if (session && settings.preferCloudDrive) {
        const cloudUrl = await this.tryResolveCloudUrl(
          plan.baseHash,
          plan.mixsongid,
          plan.audioId,
          plan.title,
          session,
          credential,
          operation,
        )
        if (cloudUrl) {
          this.client.log('info', '[playback] 标准版权受限，成功回退至酷狗个人音乐云盘直链', {
            hashPrefix: plan.baseHash.slice(0, 10),
          })
          return {
            url: cloudUrl,
            quality: '320k',
          }
        }
      }

      return null
    })

    if (resolved) {
      return {
        ok: true,
        url: resolved.url,
      }
    }

    this.client.log('warn', '[playback] 未能解析酷狗歌曲可用音频流', {
      hashPrefix: plan.baseHash.slice(0, 10),
      requestedQuality: requestedQuality || '320k',
      lastStatus,
      sawVipBlock,
    })

    const activeSess = await this.auth.getActiveSession()
    if (!activeSess && sawVipBlock) {
      return failureHelper({
        code: 'AUTH_REQUIRED',
        message: '该酷狗歌曲需要登录会员账号（或开启试听片段回退）后播放',
      })
    }
    if (sawVipBlock) {
      return failureHelper({
        code: 'ENTITLEMENT_EXPIRED',
        message: '当前酷狗账号会员权益不足以播放该付费曲目（可在「我的酷狗音乐」尝试签到领取概念版畅听 VIP）',
      })
    }
    return failureHelper({
      code: 'NOT_FOUND',
      message: `未能获取酷狗歌曲播放链接 (状态码 ${lastStatus || '无可用源'})`,
    })
  }

  private async tryResolveCloudUrl(
    hash: string,
    mixsongid: number,
    audioId: number,
    title: string,
    session: any,
    credential: any,
    operation: OperationContext,
  ): Promise<string | null> {
    const lowerHash = hash.toLowerCase()
    const res = await this.client
      .request<any>({
        path: '/bsstrackercdngz/v2/query_musicclound_url',
        method: 'GET',
        params: {
          hash: lowerHash,
          ssa_flag: 'is_fromtrack',
          version: '20102',
          ssl: 1,
          album_audio_id: mixsongid || 0,
          pid: 20026,
          audio_id: audioId || 0,
          kv_id: 2,
          key: signCloudKey(lowerHash, 20026),
          bucket: 'musicclound',
          name: title || '',
          with_res_tag: 0,
        },
        session,
        credential,
        operation,
      })
      .catch(() => null)

    const urls = Array.isArray(res?.url) ? res.url : typeof res?.url === 'string' ? [res.url] : []
    const https = ensureHttpsUrl(urls[0] || res?.backup_url?.[0])
    return https || null
  }

  async getLyrics(resource: ResourceRef, operation: OperationContext): Promise<LyricsDocument> {
    const emptyDoc: LyricsDocument = {
      format: 'crlyric',
      version: 1,
      track: resource,
      offsetMs: 0,
      lines: [],
    }
    const ids = this.extractTrackIdentifiers(resource)
    if (!ids.hash && !ids.title) {
      return emptyDoc
    }

    const searchParams: Record<string, unknown> = {
      album_audio_id: ids.mixsongid || 0,
      appid: KG_APPID,
      clientver: KG_CLIENTVER,
      duration: ids.durationMs || 240_000,
      hash: ids.hash.toLowerCase(),
      keyword: ids.title || '',
      lrctxt: 1,
      man: 'no',
    }

    const searchRes = await this.client
      .request<any>({
        baseURL: KG_LYRICS_BASE,
        path: '/v1/search',
        method: 'GET',
        params: searchParams,
        encryptType: 'android',
        clearDefaultParams: true,
        operation,
      })
      .catch(() => null)

    const candidates = Array.isArray(searchRes?.candidates) ? searchRes.candidates : []
    const best = candidates[0]
    if (!best?.id || !best?.accesskey) {
      return emptyDoc
    }

    const settings = this.getSettings()
    const dlRes = await this.client
      .request<any>({
        baseURL: KG_LYRICS_BASE,
        path: '/download',
        method: 'GET',
        params: {
          ver: 1,
          client: 'android',
          id: best.id,
          accesskey: best.accesskey,
          fmt: 'krc',
          charset: 'utf8',
        },
        encryptType: 'android',
        operation,
      })
      .catch(() => null)

    if (dlRes?.content) {
      try {
        const krcText = decryptKrcContent(String(dlRes.content))
        const doc = parseKrcToDocument(
          krcText,
          {
            enableWordTiming: settings.enableKrcWordTiming,
            enableTranslation: settings.enableTranslation,
            enableRomanization: settings.enableRomanization,
          },
          resource,
        )
        if (doc.lines.length > 0) return doc
      } catch (err) {
        this.client.log('warn', '[lyrics] KRC 逐字歌词解密失败，尝试回退 LRC', {
          id: String(best.id),
          message: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // Fallback to `fmt=lrc`
    const lrcRes = await this.client
      .request<any>({
        baseURL: KG_LYRICS_BASE,
        path: '/download',
        method: 'GET',
        params: {
          ver: 1,
          client: 'pc',
          id: best.id,
          accesskey: best.accesskey,
          fmt: 'lrc',
          charset: 'utf8',
        },
        encryptType: 'android',
        operation,
      })
      .catch(() => null)

    if (lrcRes?.content) {
      const lrcText = decryptKrcContent(String(lrcRes.content))
      return parsePlainLrcToDocument(lrcText, resource)
    }

    return emptyDoc
  }

  /**
   * Resolves fresh song cover URL (`artwork.get` / `tracks.artwork`).
   */
  async getArtworkUrl(
    resourceOrSong: any,
    operation: OperationContext,
    targetSize = 480,
  ): Promise<string | undefined> {
    const existing =
      resourceOrSong?.img ||
      resourceOrSong?.artworkUrl ||
      resourceOrSong?.data?.song?.img
    if (typeof existing === 'string' && existing.trim()) {
      return resolveKgCoverUrl(existing, targetSize)
    }

    const rawHash = String(
      resourceOrSong?.hash ||
        resourceOrSong?.songmid ||
        resourceOrSong?.id ||
        resourceOrSong?.pluginResource?.id ||
        '',
    )
      .trim()
      .toUpperCase()
    if (!/^[0-9A-F]{32}$/.test(rawHash)) return undefined

    const cached = getCachedTrackByHash(rawHash)
    if (cached?.artworkUrl) {
      return upgradeKgArtworkUrl(cached.artworkUrl, targetSize) || cached.artworkUrl
    }

    const paramsMap: Record<string, unknown> = {
      appid: KG_APPID,
      clientver: KG_CLIENTVER,
      count: 1,
      data: [{ audio_id: 0, hash: rawHash.toLowerCase(), album_audio_id: 0, filename: '' }],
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

    const res = await this.client
      .request<any>({
        baseURL: KG_IMAGE_BASE,
        path: `/v2/author_image/audio?${query}`,
        method: 'GET',
        params: { signature },
        encryptType: 'none',
        clearDefaultParams: true,
        operation,
      })
      .catch(() => null)

    const entry = Array.isArray(res?.data) ? res.data[0] : null
    const rawCover =
      (Array.isArray(entry?.album) && entry.album[0]?.sizable_cover) ||
      (Array.isArray(entry?.author) && entry.author[0]?.sizable_avatar) ||
      ''
    return resolveKgCoverUrl(rawCover, targetSize) || undefined
  }

  /**
   * Pure zero-network URL dimension upgrade for `tracks.artworkHires` (SMTC high-res artwork protocol),
   * falling back to `getArtworkUrl(..., 1080)` only when no cover URL is present on the track yet.
   */
  async getHiresArtworkUrl(
    resource: ResourceRef,
    request: { artworkUrl?: string; song?: any },
    operation: OperationContext,
  ): Promise<string | undefined> {
    const direct =
      upgradeKgArtworkUrl(request?.artworkUrl, 1080) ??
      (typeof request?.song?.img === 'string'
        ? upgradeKgArtworkUrl(request.song.img, 1080)
        : undefined)
    if (direct) return direct
    return this.getArtworkUrl(request?.song || resource, operation, 1080)
  }
}
