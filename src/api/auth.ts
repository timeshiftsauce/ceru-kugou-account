import type {
  CredentialRef,
  JsonValue,
  OperationContext,
  PluginAccountProfile,
  PluginContext,
} from '@shiqianjiang/ceru-plugin-sdk'
import QRCode from 'qrcode'
import {
  ACCOUNT_ID,
  KG_APPID,
  KG_LITE_T1_IV,
  KG_LITE_T1_KEY,
  KG_LITE_T2_IV,
  KG_LITE_T2_KEY,
  KG_LITE_TOKEN_REFRESH_IV,
  KG_LITE_TOKEN_REFRESH_KEY,
  KG_LOGIN_USER_BASE,
  KG_SRCAPPID,
  KG_TOKEN_REFRESH_IV,
  KG_TOKEN_REFRESH_KEY,
  KG_VIP_BASE,
  KG_WX_APPID,
  KG_WX_SECRET,
} from '../constants.js'
import {
  createFallbackPngDataUrl,
  decodeHtmlEntities,
  encodeQrPngFromModules,
  kgAesDecrypt,
  kgAesEncrypt,
  md5Hex,
  randomAlphaNum,
  resolveKgCoverUrl,
  rsaRawEncryptHex,
  sha1Hex,
} from '../crypto/kugouCrypto.js'
import type { AuthExpiryNotice, KgSessionRecord } from '../types.js'
import { KgApiError, KugouClient, buildSessionCookie, parseCookieString } from './client.js'

const STORAGE_SESSIONS_KEY = 'kg.sessions.v1'
/** Proactively renew/verify KuGou `token` every 6 hours well ahead of upstream TTL. */
const PROACTIVE_REFRESH_INTERVAL_SEC = 6 * 3600
const TRANSIENT_REFRESH_BACKOFF_MS = 3 * 60_000
const IRRECOVERABLE_AUTH_CODES = new Set([
  10011, 20014, 20015, 20018, 20019, 20020, 20021, 30001, 30002, 401,
])

export interface KgQrChallenge {
  channel: 'kg' | 'wx'
  key: string
  qrImage: string
  expiresAt: number
}

export type KgQrPollResult =
  | { status: 'waiting' }
  | { status: 'scanned' }
  | { status: 'expired' }
  | { status: 'done'; session: KgSessionRecord; rawCookie: string }

export class KgAuthManager {
  private loaded = false
  private readonly sessionsByConnection = new Map<string, KgSessionRecord>()
  private readonly sessionsByUserid = new Map<string, KgSessionRecord>()
  private readonly refreshingTasks = new Map<string, Promise<KgSessionRecord>>()
  private readonly lastTransientRefreshFailAt = new Map<string, number>()
  private onSessionRefreshedHandler?: (session: KgSessionRecord) => Promise<void> | void
  private onAuthExpiredHandler?: (notice: AuthExpiryNotice) => Promise<void> | void

  constructor(
    private readonly ctx: PluginContext,
    private readonly client: KugouClient,
  ) {}

  setAuthLifecycleHooks(hooks: {
    onSessionRefreshed?: (session: KgSessionRecord) => Promise<void> | void
    onAuthExpired?: (notice: AuthExpiryNotice) => Promise<void> | void
  }): void {
    this.onSessionRefreshedHandler = hooks.onSessionRefreshed
    this.onAuthExpiredHandler = hooks.onAuthExpired
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const saved = (await this.ctx.storage.get(STORAGE_SESSIONS_KEY)) as {
        list?: KgSessionRecord[]
      } | null
      const list = Array.isArray(saved?.list) ? saved.list : []
      for (const item of list) {
        if (!item?.userid || !item?.token) continue
        this.sessionsByUserid.set(String(item.userid), item)
        if (item.connectionId) {
          this.sessionsByConnection.set(item.connectionId, item)
        }
      }
    } catch {
      // Ignore storage read errors
    }
  }

  private async persistSessions(): Promise<void> {
    const map = new Map<string, KgSessionRecord>()
    for (const s of this.sessionsByUserid.values()) {
      map.set(`${s.connectionId || ''}:${s.userid}`, s)
    }
    for (const s of this.sessionsByConnection.values()) {
      map.set(`${s.connectionId || ''}:${s.userid}`, s)
    }
    await this.ctx.storage
      .set(STORAGE_SESSIONS_KEY, { list: [...map.values()] } as unknown as JsonValue)
      .catch(() => {})
  }

  getSessionCookieHeader(session: KgSessionRecord): string {
    return buildSessionCookie(session, this.client.getDevice())
  }

  async getActiveSession(): Promise<KgSessionRecord | null> {
    await this.ensureLoaded()
    const current = await this.ctx.accounts.current(ACCOUNT_ID)
    if (!current || current.expired) return null
    const session = this.sessionsByConnection.get(current.connectionId) || null
    if (!session || session.authExpired) return null
    return session
  }

  async getExpiredActiveSession(): Promise<KgSessionRecord | null> {
    await this.ensureLoaded()
    const current = await this.ctx.accounts.current(ACCOUNT_ID)
    if (!current) return null
    const session = this.sessionsByConnection.get(current.connectionId) || null
    if (session?.authExpired || current.expired) return session
    return null
  }

  /**
   * Creates a KuGou App QR login challenge (`/v2/qrcode` on `login-user.kugou.com`).
   */
  async createKgQrChallenge(operation: OperationContext): Promise<KgQrChallenge> {
    const resp = await this.client.request<any>({
      baseURL: KG_LOGIN_USER_BASE,
      path: '/v2/qrcode',
      method: 'GET',
      params: {
        appid: 1001,
        type: 1,
        plat: 4,
        qrcode_txt: `https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=${KG_APPID}&`,
        srcappid: KG_SRCAPPID,
      },
      encryptType: 'web',
      operation,
      preLoginVerify: true,
      permissionContext: '获取酷狗扫码登录二维码',
    })

    const key = String(resp?.data?.qrcode || '').trim()
    if (!key) {
      throw new KgApiError('NETWORK_ERROR', '获取酷狗登录二维码失败，请稍后重试')
    }
    const qrUrl = `https://h5.kugou.com/apps/loginQRCode/html/index.html?qrcode=${encodeURIComponent(key)}`
    const rawUpstreamPng = String(resp?.data?.qrcode_img || '').trim()
    let qrImage = ''
    if (rawUpstreamPng.startsWith('data:image/png;base64,iVBORw0KGgo')) {
      qrImage = rawUpstreamPng
    } else if (rawUpstreamPng.startsWith('iVBORw0KGgo')) {
      qrImage = `data:image/png;base64,${rawUpstreamPng}`
    } else {
      try {
        const parsed = QRCode.create(qrUrl, { errorCorrectionLevel: 'M' })
        qrImage = encodeQrPngFromModules(parsed.modules, 7, 2)
      } catch {
        qrImage = createFallbackPngDataUrl()
      }
    }

    this.client.log('info', '[auth] 已生成酷狗 App 登录二维码', { keyPrefix: key.slice(0, 8) })
    return {
      channel: 'kg',
      key,
      qrImage,
      expiresAt: Date.now() + 180_000,
    }
  }

  /**
   * Polls KuGou App QR login status (`/v2/get_userinfo_qrcode`).
   * Upstream status: 0 = expired, 1 = waiting, 2 = scanned, 4 = confirmed.
   */
  async pollKgQrChallenge(
    challenge: KgQrChallenge,
    operation: OperationContext,
  ): Promise<KgQrPollResult> {
    const resp = await this.client.request<any>({
      baseURL: KG_LOGIN_USER_BASE,
      path: '/v2/get_userinfo_qrcode',
      method: 'GET',
      params: {
        plat: 4,
        appid: KG_APPID,
        srcappid: KG_SRCAPPID,
        qrcode: challenge.key,
        dev: this.client.getDevice().dev,
      },
      encryptType: 'web',
      operation,
      preLoginVerify: true,
    })

    const status = Number(resp?.data?.status ?? -1)
    if (status === 0) return { status: 'expired' }
    if (status === 1) return { status: 'waiting' }
    if (status === 2) return { status: 'scanned' }
    if (status === 4) {
      const token = String(resp?.data?.token || '').trim()
      const userid = String(resp?.data?.userid || '').trim()
      if (!token || !userid || userid === '0') {
        throw new KgApiError('AUTH_REQUIRED', '扫码授权未返回有效酷狗账号令牌')
      }
      const nowSec = Math.floor(Date.now() / 1000)
      let session: KgSessionRecord = {
        userid,
        token,
        vipType: Number(resp?.data?.vip_type || 0),
        vipToken: String(resp?.data?.vip_token || ''),
        nickname: decodeHtmlEntities(resp?.data?.nickname || ''),
        avatarUrl: resolveKgCoverUrl(resp?.data?.pic, 240),
        loginType: 'qr',
        tokenCreatedAt: nowSec,
        lastVerifiedAt: Date.now(),
        authExpired: false,
        updatedAt: Date.now(),
      }
      // Best-effort token upgrade via login_by_token to obtain `t1` & `vip_token` for future renewals
      try {
        session = await this.refreshSession(session, operation, 'qr-initial-upgrade')
      } catch {
        // Keep direct QR token if upgrade is skipped
      }
      session = await this.enrichProfileAndVip(session, null, operation).catch(() => session)
      this.sessionsByUserid.set(session.userid, session)
      await this.persistSessions()
      this.client.log('info', '[auth] 酷狗 App 扫码登录成功', {
        userid: session.userid,
        vipLevel: session.vipLevel || 'FREE',
      })
      return {
        status: 'done',
        session,
        rawCookie: this.getSessionCookieHeader(session),
      }
    }
    return { status: 'waiting' }
  }

  /**
   * Creates a WeChat Open-Platform SDK QR login challenge for KuGou (`wx79f2c4418704b4f8`).
   */
  async createWxQrChallenge(operation: OperationContext): Promise<KgQrChallenge> {
    const tokenRes = await this.client.request<any>({
      baseURL: 'https://api.weixin.qq.com',
      path: '/cgi-bin/token',
      method: 'GET',
      params: {
        appid: KG_WX_APPID,
        secret: KG_WX_SECRET,
        grant_type: 'client_credential',
      },
      encryptType: 'none',
      clearDefaultParams: true,
      clearDefaultHeaders: true,
      operation,
      preLoginVerify: true,
      skipDfidBootstrap: true,
    })

    const accessToken = String(tokenRes?.access_token || '').trim()
    if (!accessToken) {
      throw new KgApiError('NETWORK_ERROR', '获取微信开放平台登录票据失败，请改用酷狗扫码或 Cookie 登录')
    }

    const ticketRes = await this.client.request<any>({
      baseURL: 'https://api.weixin.qq.com',
      path: '/cgi-bin/ticket/getticket',
      method: 'GET',
      params: { access_token: accessToken, type: 2 },
      encryptType: 'none',
      clearDefaultParams: true,
      clearDefaultHeaders: true,
      operation,
      preLoginVerify: true,
      skipDfidBootstrap: true,
    })

    const ticket = String(ticketRes?.ticket || '').trim()
    if (!ticket) {
      throw new KgApiError('NETWORK_ERROR', '获取微信扫码 SDK Ticket 失败')
    }

    const timestamp = String(Date.now())
    const noncestr = md5Hex(randomAlphaNum(16))
    const signature = sha1Hex(
      `appid=${KG_WX_APPID}&noncestr=${noncestr}&sdk_ticket=${ticket}&timestamp=${timestamp}`,
    )

    const qrRes = await this.client.request<any>({
      baseURL: 'https://open.weixin.qq.com',
      path: '/connect/sdk/qrconnect',
      method: 'GET',
      params: {
        appid: KG_WX_APPID,
        noncestr,
        timestamp,
        scope: 'snsapi_userinfo',
        signature,
      },
      encryptType: 'none',
      clearDefaultParams: true,
      clearDefaultHeaders: true,
      operation,
      preLoginVerify: true,
      skipDfidBootstrap: true,
    })

    const uuid = String(qrRes?.uuid || '').trim()
    const rawB64 = String(qrRes?.qrcode?.qrcodebase64 || '').trim()
    if (!uuid) {
      throw new KgApiError('NETWORK_ERROR', '生成微信登录二维码失败')
    }

    const confirmUrl = `https://open.weixin.qq.com/connect/confirm?uuid=${encodeURIComponent(uuid)}`
    let qrImage = ''
    if (rawB64.startsWith('data:image/png;base64,iVBORw0KGgo')) {
      qrImage = rawB64
    } else if (rawB64.startsWith('iVBORw0KGgo')) {
      qrImage = `data:image/png;base64,${rawB64}`
    } else {
      try {
        const parsed = QRCode.create(confirmUrl, { errorCorrectionLevel: 'M' })
        qrImage = encodeQrPngFromModules(parsed.modules, 7, 2)
      } catch {
        qrImage = createFallbackPngDataUrl()
      }
    }

    this.client.log('info', '[auth] 已生成酷狗微信登录二维码', { uuidPrefix: uuid.slice(0, 8) })
    return {
      channel: 'wx',
      key: uuid,
      qrImage,
      expiresAt: Date.now() + 180_000,
    }
  }

  async pollWxQrChallenge(
    challenge: KgQrChallenge,
    operation: OperationContext,
  ): Promise<KgQrPollResult> {
    const rawText = await this.client.request<string>({
      baseURL: 'https://long.open.weixin.qq.com',
      path: '/connect/l/qrconnect',
      method: 'GET',
      params: { f: 'json', uuid: challenge.key },
      encryptType: 'none',
      clearDefaultParams: true,
      clearDefaultHeaders: true,
      responseMode: 'text',
      timeoutMs: 8000,
      operation,
      preLoginVerify: true,
      skipDfidBootstrap: true,
    })

    let parsed: any = {}
    try {
      parsed = JSON.parse(rawText)
    } catch {
      const codeMatch = rawText.match(/wx_errcode\s*=\s*(\d+)/)
      const strMatch = rawText.match(/wx_code\s*=\s*['"]([^'"]*)['"]/)
      parsed = {
        wx_errcode: codeMatch ? Number(codeMatch[1]) : 408,
        wx_code: strMatch ? strMatch[1] : '',
      }
    }

    const wxErr = Number(parsed?.wx_errcode ?? 408)
    if (wxErr === 408) return { status: 'waiting' }
    if (wxErr === 404) return { status: 'scanned' }
    if (wxErr === 402 || wxErr === 403) return { status: 'expired' }
    if (wxErr === 405 && parsed?.wx_code) {
      const session = await this.exchangeWxCodeForSession(String(parsed.wx_code), operation)
      return {
        status: 'done',
        session,
        rawCookie: this.getSessionCookieHeader(session),
      }
    }
    return { status: 'waiting' }
  }

  private async exchangeWxCodeForSession(
    wxCode: string,
    operation: OperationContext,
  ): Promise<KgSessionRecord> {
    const oauthRes = await this.client.request<any>({
      baseURL: 'https://api.weixin.qq.com',
      path: '/sns/oauth2/access_token',
      method: 'POST',
      params: {
        appid: KG_WX_APPID,
        secret: KG_WX_SECRET,
        code: wxCode,
        grant_type: 'authorization_code',
      },
      encryptType: 'none',
      clearDefaultParams: true,
      clearDefaultHeaders: true,
      operation,
      preLoginVerify: true,
      skipDfidBootstrap: true,
    })

    const accessToken = String(oauthRes?.access_token || '').trim()
    const openid = String(oauthRes?.openid || '').trim()
    if (!accessToken || !openid) {
      throw new KgApiError('AUTH_REQUIRED', '微信授权换取酷狗登录凭证失败')
    }

    const dateNow = Date.now()
    const encrypt = kgAesEncrypt({ access_token: accessToken })
    const pk = rsaRawEncryptHex({ clienttime_ms: dateNow, key: encrypt.key }).toUpperCase()
    const dev = this.client.getDevice().dev

    const loginRes = await this.client.request<any>({
      path: '/v6/login_by_openplat',
      method: 'POST',
      router: 'login.user.kugou.com',
      params: { clienttime: Math.floor(dateNow / 1000) },
      data: {
        dev,
        force_login: 1,
        partnerid: 36,
        clienttime_ms: dateNow,
        t1: 0,
        t2: 0,
        t3: 'MCwwLDAsMCwwLDAsMCwwLDA=',
        openid,
        params: encrypt.str,
        pk,
      },
      encryptType: 'android',
      operation,
      preLoginVerify: true,
    })

    if (Number(loginRes?.status) !== 1 || !loginRes?.data) {
      throw new KgApiError('AUTH_REQUIRED', loginRes?.data?.msg || '酷狗微信开放平台登录失败')
    }

    let mergedData = { ...loginRes.data }
    if (loginRes.data.secu_params) {
      const dec = kgAesDecrypt(String(loginRes.data.secu_params), encrypt.key)
      if (dec && typeof dec === 'object') {
        mergedData = { ...mergedData, ...dec }
      } else if (typeof dec === 'string' && dec) {
        mergedData.token = dec
      }
    }

    const token = String(mergedData.token || '').trim()
    const userid = String(mergedData.userid || '').trim()
    if (!token || !userid || userid === '0') {
      throw new KgApiError('AUTH_REQUIRED', '微信登录未返回有效酷狗账号 token')
    }

    let session: KgSessionRecord = {
      userid,
      token,
      t1: mergedData.t1 ? String(mergedData.t1) : undefined,
      vipType: Number(mergedData.vip_type || 0),
      vipToken: mergedData.vip_token ? String(mergedData.vip_token) : undefined,
      nickname: decodeHtmlEntities(mergedData.nickname || ''),
      avatarUrl: resolveKgCoverUrl(mergedData.pic, 240),
      loginType: 'wx',
      tokenCreatedAt: Math.floor(Date.now() / 1000),
      lastVerifiedAt: Date.now(),
      authExpired: false,
      updatedAt: Date.now(),
    }
    session = await this.enrichProfileAndVip(session, null, operation).catch(() => session)
    this.sessionsByUserid.set(session.userid, session)
    await this.persistSessions()
    this.client.log('info', '[auth] 酷狗微信扫码登录成功', {
      userid: session.userid,
      vipLevel: session.vipLevel || 'FREE',
    })
    return session
  }

  /**
   * Parses a user-supplied KuGou Cookie string (`token=...; userid=...`) or JSON object.
   */
  sessionFromCookieString(rawInput: string): KgSessionRecord {
    const trimmed = rawInput.trim()
    if (!trimmed) {
      throw new KgApiError('INVALID_INPUT', '请输入包含 token 与 userid 的酷狗 Cookie')
    }

    let jar: Record<string, string> = {}
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed)
        for (const [k, v] of Object.entries(obj || {})) {
          if (v !== undefined && v !== null) jar[k] = String(v)
        }
      } catch {
        jar = parseCookieString(trimmed)
      }
    } else {
      jar = parseCookieString(trimmed)
    }

    const token = String(jar.token || jar.t || '').trim()
    const userid = String(jar.userid || jar.KugooID || jar.uid || '').trim()
    if (!token || !userid || !/^\d+$/.test(userid) || userid === '0') {
      throw new KgApiError(
        'INVALID_INPUT',
        'Cookie 中缺少有效的 token 或 userid（示例：token=xxx; userid=123456）',
      )
    }

    return {
      userid,
      token,
      ...(jar.t1 ? { t1: jar.t1 } : {}),
      vipType: Number(jar.vip_type || 0),
      ...(jar.vip_token ? { vipToken: jar.vip_token } : {}),
      ...(jar.nickname ? { nickname: decodeHtmlEntities(jar.nickname) } : {}),
      loginType: 'cookie',
      tokenCreatedAt: Math.floor(Date.now() / 1000),
      cookieOverridden: true,
      authExpired: false,
      updatedAt: Date.now(),
    }
  }

  /**
   * Fetches user profile (`/v3/get_my_info`) & VIP details (`kugouvip.kugou.com/v1/get_union_vip`).
   * When `opts.preLoginVerify` is true, strictly rejects expired/invalid tokens immediately!
   */
  async enrichProfileAndVip(
    session: KgSessionRecord,
    credential: CredentialRef | null | undefined,
    operation: OperationContext,
    opts?: { preLoginVerify?: boolean; silentPermission?: boolean },
  ): Promise<KgSessionRecord> {
    await this.ensureLoaded()
    const clienttime = Math.floor(Date.now() / 1000)
    const pk = rsaRawEncryptHex({ token: session.token, clienttime }).toUpperCase()

    const [infoRes, vipRes] = await Promise.all([
      this.client
        .request<any>({
          path: '/v3/get_my_info',
          method: 'POST',
          router: 'usercenter.kugou.com',
          params: { plat: 1, clienttime },
          data: {
            visit_time: clienttime,
            usertype: 1,
            p: pk,
            userid: Number(session.userid),
          },
          session,
          credential: credential ?? null,
          operation,
          preLoginVerify: opts?.preLoginVerify,
          silentPermission: opts?.silentPermission,
          permissionContext: '读取酷狗账号资料',
        })
        .catch((err) => {
          if (err instanceof KgApiError && (err.code === 'AUTH_EXPIRED' || err.code === 'PERMISSION_DENIED')) {
            throw err
          }
          if (opts?.preLoginVerify) throw err
          return null
        }),
      this.client
        .request<any>({
          baseURL: KG_VIP_BASE,
          path: '/v1/get_union_vip',
          method: 'GET',
          params: { busi_type: 'concept' },
          session,
          credential: null,
          operation,
          preLoginVerify: opts?.preLoginVerify,
          silentPermission: opts?.silentPermission,
          permissionContext: '读取酷狗会员状态',
        })
        .catch(() => null),
    ])

    if (opts?.preLoginVerify) {
      const ok = Number(infoRes?.status) === 1 && infoRes?.data
      if (!ok) {
        throw new KgApiError('AUTH_EXPIRED', '所提供的酷狗音乐 Cookie/Token 已失效或未登录，请重新获取')
      }
    }

    const userData = infoRes?.data || {}
    const vipData = vipRes?.data || {}
    const busiVip = Array.isArray(vipData?.busi_vip) ? vipData.busi_vip : []
    const activeConceptVip = busiVip.find((b: any) => Number(b?.is_vip) === 1)

    const userVipType = Number(userData?.user_type ?? userData?.vip_type ?? vipData?.vip_type ?? session.vipType ?? 0)
    const isSvip =
      userVipType >= 21 ||
      Number(userData?.su_vip_clearday ? 1 : 0) > 0 ||
      Number(vipData?.is_vip) === 1 && String(activeConceptVip?.product_type || '').toLowerCase() === 'svip'
    const isVip =
      isSvip ||
      userVipType > 0 ||
      Number(vipData?.is_vip) === 1 ||
      Boolean(activeConceptVip)

    const expireStr = String(
      activeConceptVip?.vip_end_time ||
        vipData?.vip_end_time ||
        userData?.vip_end_time ||
        userData?.m_end_time ||
        '',
    ).trim()
    const parsedExpire = expireStr ? Date.parse(expireStr.replace(' ', 'T')) : NaN
    const vipExpireAt = Number.isFinite(parsedExpire) && parsedExpire > 0 ? parsedExpire : session.vipExpireAt

    const nickname = decodeHtmlEntities(
      userData?.nickname || userData?.username || session.nickname || `酷狗用户 ${session.userid}`,
    ).trim()
    const avatarUrl = resolveKgCoverUrl(userData?.pic || userData?.imgurl || session.avatarUrl, 240)

    const next: KgSessionRecord = {
      ...session,
      vipType: userVipType || session.vipType,
      nickname,
      ...(avatarUrl ? { avatarUrl } : {}),
      vipLevel: isSvip ? 'SVIP' : isVip ? 'VIP' : 'FREE',
      ...(vipExpireAt ? { vipExpireAt } : {}),
      authExpired: false,
      lastVerifiedAt: Date.now(),
      updatedAt: Date.now(),
    }

    if (next.connectionId) this.sessionsByConnection.set(next.connectionId, next)
    this.sessionsByUserid.set(next.userid, next)
    await this.persistSessions()
    return next
  }

  /**
   * Binds a session to a Host `connectionId` and populates a collision-proof `AccountProfile.id`
   * (`<userid>#<connPrefix>`) so un-updated CeruMusic 2.8.0 hosts never fail on logout + re-login!
   */
  async bindSessionToConnection(
    connectionId: string,
    credential: CredentialRef,
    operation: OperationContext,
    preferredSession?: KgSessionRecord | null,
  ): Promise<{ session: KgSessionRecord; profile: PluginAccountProfile }> {
    await this.ensureLoaded()

    // Prune dead connection records whose Vault credential was deleted by Host on logout
    for (const [oldConnId, oldSess] of [...this.sessionsByConnection.entries()]) {
      if (oldConnId === connectionId) continue
      const vaultCred = await this.ctx.credentials.get(oldConnId).catch(() => null)
      if (!vaultCred) {
        this.sessionsByConnection.delete(oldConnId)
        if (this.sessionsByUserid.get(oldSess.userid)?.connectionId === oldConnId) {
          this.sessionsByUserid.delete(oldSess.userid)
        }
      }
    }

    const existingForConn = this.sessionsByConnection.get(connectionId)
    let baseSession =
      preferredSession ||
      existingForConn ||
      [...this.sessionsByUserid.values()].sort((a, b) => b.updatedAt - a.updatedAt)[0] ||
      null

    if (!baseSession) {
      throw new KgApiError('AUTH_REQUIRED', '未找到酷狗登录会话信息，请重新扫码或粘贴 Cookie 登录')
    }

    // Preserve `boundPlatformId` on `renew:<id>`, or scope as `<userid>#<connPrefix>` on fresh `add`
    const preservedBoundId =
      existingForConn && existingForConn.userid === baseSession.userid
        ? existingForConn.boundPlatformId
        : undefined
    const boundPlatformId = preservedBoundId || `${baseSession.userid}#${connectionId.slice(0, 8)}`

    let bound: KgSessionRecord = {
      ...baseSession,
      connectionId,
      boundPlatformId,
      authExpired: false,
      updatedAt: Date.now(),
    }

    bound = await this.enrichProfileAndVip(bound, credential, operation).catch(() => bound)
    bound.connectionId = connectionId
    bound.boundPlatformId = boundPlatformId

    this.sessionsByConnection.set(connectionId, bound)
    this.sessionsByUserid.set(bound.userid, bound)
    await this.persistSessions()

    const profile: PluginAccountProfile = {
      id: boundPlatformId,
      displayName: bound.nickname || `酷狗用户 ${bound.userid}`,
      ...(bound.avatarUrl ? { avatar: bound.avatarUrl } : {}),
      vip: bound.vipLevel === 'VIP' || bound.vipLevel === 'SVIP',
    }
    return { session: bound, profile }
  }

  /**
   * Adopts a fresh session obtained via the standalone auto-relogin modal into the active connection in-place.
   */
  async adoptStandaloneReloginSession(
    freshSession: KgSessionRecord,
    operation: OperationContext,
    targetConnectionId?: string,
  ): Promise<KgSessionRecord> {
    await this.ensureLoaded()
    const current = await this.ctx.accounts.current(ACCOUNT_ID)
    const connId = targetConnectionId || current?.connectionId
    const prev = connId ? this.sessionsByConnection.get(connId) : undefined

    let adopted: KgSessionRecord = {
      ...freshSession,
      ...(connId ? { connectionId: connId } : {}),
      ...(prev?.boundPlatformId ? { boundPlatformId: prev.boundPlatformId } : {}),
      cookieOverridden: true,
      authExpired: false,
      updatedAt: Date.now(),
    }
    adopted = await this.enrichProfileAndVip(adopted, null, operation).catch(() => adopted)
    if (connId) {
      adopted.connectionId = connId
      this.sessionsByConnection.set(connId, adopted)
      this.lastTransientRefreshFailAt.delete(connId)
    }
    this.sessionsByUserid.set(adopted.userid, adopted)
    await this.persistSessions()
    return adopted
  }

  private getTokenAgeSec(session: KgSessionRecord): number {
    const nowSec = Math.floor(Date.now() / 1000)
    const createdSec =
      session.tokenCreatedAt > 1e11
        ? Math.floor(session.tokenCreatedAt / 1000)
        : session.tokenCreatedAt > 0
          ? session.tokenCreatedAt
          : nowSec
    return Math.max(0, nowSec - createdSec)
  }

  private shouldProactivelyRefresh(session: KgSessionRecord): boolean {
    if (!session.token || !session.userid || session.authExpired) return false
    const key = session.connectionId || session.userid
    const lastFail = this.lastTransientRefreshFailAt.get(key) || 0
    if (Date.now() - lastFail < TRANSIENT_REFRESH_BACKOFF_MS) return false
    return this.getTokenAgeSec(session) >= PROACTIVE_REFRESH_INTERVAL_SEC
  }

  /**
   * Probes `/v3/get_my_info` without triggering recursive `AUTH_EXPIRED` handling to verify
   * whether `session.token` is still accepted by KuGou usercenter (e.g. 30-day Web QR / Cookie tokens).
   */
  private async probeSessionAliveStatus(
    session: KgSessionRecord,
    operation: OperationContext,
  ): Promise<{ state: 'alive' | 'expired' | 'transient'; data?: any; errCode?: number }> {
    try {
      const clienttime = Math.floor(Date.now() / 1000)
      const pk = rsaRawEncryptHex({ token: session.token, clienttime }).toUpperCase()
      const res = await this.client.request<any>({
        path: '/v3/get_my_info',
        method: 'POST',
        router: 'usercenter.kugou.com',
        params: { plat: 1, clienttime },
        data: {
          visit_time: clienttime,
          usertype: 1,
          p: pk,
          userid: Number(session.userid),
        },
        session: { ...session, cookieOverridden: true },
        credential: null,
        operation,
        silentPermission: true,
        ignoreAuthExpiry: true,
        timeoutMs: 5000,
        permissionContext: '校验酷狗音乐登录会话有效性',
      })
      if (Number(res?.status) === 1 && res?.data) {
        return { state: 'alive', data: res.data }
      }
      const errCode = Number(res?.error_code ?? res?.errcode ?? res?.err_code ?? 0)
      const errMsg = String(res?.error_msg || res?.errmsg || res?.error || res?.msg || '')
      if (
        IRRECOVERABLE_AUTH_CODES.has(errCode) ||
        /token.*(过期|失效|无效|expired|invalid)|登录(已)?(过期|失效)|重新登录/i.test(errMsg)
      ) {
        return { state: 'expired', errCode: errCode || undefined }
      }
      return { state: 'transient', errCode: errCode || undefined }
    } catch (err) {
      if (err instanceof KgApiError && err.code === 'AUTH_EXPIRED') {
        return { state: 'expired', errCode: err.upstreamCode }
      }
      return { state: 'transient' }
    }
  }

  /**
   * Renews KuGou `token` via `/v5/login_by_token` (`x-router: login.user.kugou.com`), with:
   * 1. Standard Android renewal (`appid=1005`),
   * 2. Concept Lite renewal (`appid=3116` + encrypted `t1`/`t2` sliding ticket) when `t1` or Cookie login is present,
   * 3. Authoritative `/v3/get_my_info` liveness fallback so valid 30-day Web QR / Cookie tokens and
   *    transient rate-limits (`20028`) or network hiccups NEVER drop the user's login!
   */
  async refreshSession(
    session: KgSessionRecord,
    operation: OperationContext,
    reason = 'reactive',
  ): Promise<KgSessionRecord> {
    if (!session.token || !session.userid) {
      throw new KgApiError('AUTH_EXPIRED', '当前酷狗音乐会话缺少有效 token，请重新登录')
    }

    const key = session.connectionId || session.userid
    const inflight = this.refreshingTasks.get(key)
    if (inflight) return inflight

    const task = (async () => {
      const startedAt = Date.now()
      const dateNow = Date.now()
      const refreshClienttime = Math.floor(dateNow / 1000)
      const dfid = await this.client.ensureDfid(operation)
      const device = this.client.getDevice()

      this.client.log('info', '[auth] 正在自动续期酷狗音乐登录令牌', {
        userid: session.userid,
        connectionId: session.connectionId || '',
        hasT1: Boolean(session.t1),
        loginType: session.loginType,
        reason,
      })

      const tryLoginByToken = async (
        liteMode: boolean,
      ): Promise<{ ok: true; merged: any } | { ok: false; status: number; errCode: number; networkErr?: unknown }> => {
        const p3 = kgAesEncrypt(
          { clienttime: refreshClienttime, token: session.token },
          liteMode
            ? { key: KG_LITE_TOKEN_REFRESH_KEY, iv: KG_LITE_TOKEN_REFRESH_IV }
            : { key: KG_TOKEN_REFRESH_KEY, iv: KG_TOKEN_REFRESH_IV },
        ).str
        const encryptParams = kgAesEncrypt({})
        const pk = rsaRawEncryptHex(
          { clienttime_ms: dateNow, key: encryptParams.key },
          liteMode,
        ).toUpperCase()

        const t1Payload = liteMode
          ? kgAesEncrypt(session.t1 ? `${session.t1}|${dateNow}` : `|${dateNow}`, {
              key: KG_LITE_T1_KEY,
              iv: KG_LITE_T1_IV,
            }).str
          : 0
        const t2Payload = liteMode
          ? kgAesEncrypt(
              `${device.guid}|0f607264fc6318a92b9e13c65db7cd3c|${device.mac}|${device.dev}|${dateNow}`,
              { key: KG_LITE_T2_KEY, iv: KG_LITE_T2_IV },
            ).str
          : 0

        try {
          const resp = await this.client.request<any>({
            path: '/v5/login_by_token',
            method: 'POST',
            router: 'login.user.kugou.com',
            params: { clienttime: refreshClienttime },
            data: {
              dfid,
              p3,
              plat: 1,
              t1: t1Payload,
              t2: t2Payload,
              t3: 'MCwwLDAsMCwwLDAsMCwwLDA=',
              pk,
              params: encryptParams.str,
              userid: session.userid,
              clienttime_ms: dateNow,
              ...(liteMode ? { dev: device.dev } : {}),
            },
            encryptType: liteMode ? 'concept' : 'android',
            ignoreAuthExpiry: true,
            session: { ...session, cookieOverridden: true },
            credential: null,
            operation,
            permissionContext: '自动续期酷狗音乐登录令牌',
          })

          const status = Number(resp?.status ?? 0)
          const errCode = Number(resp?.error_code ?? resp?.errcode ?? 0)
          if (status !== 1 || !resp?.data) {
            return { ok: false, status, errCode }
          }

          let merged = { ...resp.data }
          if (resp.data.secu_params) {
            const dec = kgAesDecrypt(String(resp.data.secu_params), encryptParams.key)
            if (dec && typeof dec === 'object') {
              merged = { ...merged, ...dec }
            } else if (typeof dec === 'string' && dec) {
              merged.token = dec
            }
          }
          const newToken = String(merged.token || '').trim()
          const returnedUid = String(merged.userid || session.userid).trim()
          if (!newToken || (returnedUid && returnedUid !== String(session.userid))) {
            return { ok: false, status, errCode }
          }
          return { ok: true, merged }
        } catch (err) {
          if (err instanceof KgApiError && (err.code === 'PERMISSION_DENIED' || err.code === 'CANCELLED')) {
            throw err
          }
          return {
            ok: false,
            status: 0,
            errCode: err instanceof KgApiError && err.upstreamCode ? err.upstreamCode : 0,
            networkErr: err,
          }
        }
      }

      let attempt = await tryLoginByToken(false)
      if (!attempt.ok && (session.t1 || session.loginType === 'cookie')) {
        const liteAttempt = await tryLoginByToken(true)
        if (liteAttempt.ok) {
          attempt = liteAttempt
        }
      }

      if (!attempt.ok) {
        // Before declaring the session dead, check whether `session.token` is still alive on usercenter!
        const probe = await this.probeSessionAliveStatus(session, operation)
        if (probe.state === 'alive') {
          const nowSec = Math.floor(Date.now() / 1000)
          const userData = probe.data || {}
          const kept: KgSessionRecord = {
            ...session,
            ...(userData.nickname ? { nickname: decodeHtmlEntities(userData.nickname) } : {}),
            ...(userData.pic ? { avatarUrl: resolveKgCoverUrl(userData.pic, 240) } : {}),
            tokenCreatedAt: nowSec,
            cookieOverridden: true,
            authExpired: false,
            lastRefreshAt: Date.now(),
            lastVerifiedAt: Date.now(),
            updatedAt: Date.now(),
          }
          if (kept.connectionId) {
            this.sessionsByConnection.set(kept.connectionId, kept)
            this.lastTransientRefreshFailAt.delete(kept.connectionId)
          }
          this.sessionsByUserid.set(kept.userid, kept)
          await this.persistSessions()
          this.client.log('info', '[auth] 酷狗当前令牌经用户中心校验仍有效，无需换票继续保持在线', {
            userid: kept.userid,
            reason,
            loginByTokenErrCode: attempt.errCode,
            elapsedMs: Date.now() - startedAt,
          })
          return kept
        }

        const confirmedIrrecoverable =
          probe.state === 'expired' &&
          (attempt.errCode === 0 || IRRECOVERABLE_AUTH_CODES.has(attempt.errCode) || Boolean(probe.errCode))

        if (!confirmedIrrecoverable) {
          this.lastTransientRefreshFailAt.set(key, Date.now())
          const netMsg =
            attempt.networkErr instanceof Error
              ? attempt.networkErr.message
              : `酷狗令牌续期暂未成功，保留当前会话稍后重试 (${attempt.errCode || attempt.status})`
          this.client.log('warn', '[auth] 酷狗令牌续期遇到临时网络或风控限制，保留现有登录态', {
            userid: session.userid,
            reason,
            status: attempt.status,
            errCode: attempt.errCode,
            probeState: probe.state,
            elapsedMs: Date.now() - startedAt,
          })
          throw new KgApiError('NETWORK_ERROR', netMsg, attempt.errCode || undefined)
        }

        const finalErrCode = attempt.errCode || probe.errCode || 0
        this.client.log('error', '[auth] 酷狗服务器确认令牌已失效且拒绝续期', {
          userid: session.userid,
          reason,
          status: attempt.status,
          errCode: finalErrCode,
          elapsedMs: Date.now() - startedAt,
        })
        throw new KgApiError(
          'AUTH_EXPIRED',
          `酷狗音乐登录令牌已失效且无法续期 (错误码 ${finalErrCode || attempt.status})`,
          finalErrCode || undefined,
        )
      }

      const merged = attempt.merged
      const newToken = String(merged.token || '').trim()
      const nowSec = Math.floor(Date.now() / 1000)
      const next: KgSessionRecord = {
        ...session,
        token: newToken,
        t1: merged.t1 ? String(merged.t1) : session.t1,
        vipType: Number(merged.vip_type ?? session.vipType ?? 0),
        vipToken: merged.vip_token ? String(merged.vip_token) : session.vipToken,
        ...(merged.nickname ? { nickname: decodeHtmlEntities(merged.nickname) } : {}),
        ...(merged.pic ? { avatarUrl: resolveKgCoverUrl(merged.pic, 240) } : {}),
        tokenCreatedAt: nowSec,
        cookieOverridden: true,
        authExpired: false,
        lastRefreshAt: Date.now(),
        lastVerifiedAt: Date.now(),
        updatedAt: Date.now(),
      }

      if (next.connectionId) {
        this.sessionsByConnection.set(next.connectionId, next)
        this.lastTransientRefreshFailAt.delete(next.connectionId)
      }
      this.sessionsByUserid.set(next.userid, next)
      await this.persistSessions()

      this.client.log('info', '[auth] 酷狗音乐令牌自动续期成功', {
        userid: next.userid,
        connectionId: next.connectionId || '',
        reason,
        elapsedMs: Date.now() - startedAt,
      })

      if (this.onSessionRefreshedHandler) {
        await this.onSessionRefreshedHandler(next)
      }
      return next
    })().finally(() => {
      this.refreshingTasks.delete(key)
    })

    this.refreshingTasks.set(key, task)
    return task
  }

  async handleIrrecoverableAuthExpiry(
    session: KgSessionRecord | null,
    credential: CredentialRef | null | undefined,
    details: { reason: string; upstreamCode?: number },
  ): Promise<void> {
    const alreadyExpired = Boolean(session?.authExpired)
    if (session) {
      const marked: KgSessionRecord = {
        ...session,
        authExpired: true,
        updatedAt: Date.now(),
      }
      if (marked.connectionId) this.sessionsByConnection.set(marked.connectionId, marked)
      this.sessionsByUserid.set(marked.userid, marked)
      await this.persistSessions().catch(() => {})
    }

    if (!alreadyExpired) {
      this.client.log('error', '[auth] 酷狗音乐登录凭据已失效且无法自动续期，切换为待重新登录状态', {
        connectionId: session?.connectionId || '',
        userid: session?.userid || '',
        nickname: session?.nickname || '',
        upstreamCode: details.upstreamCode ?? null,
        reason: details.reason,
      })
    }

    if (this.onAuthExpiredHandler) {
      await this.onAuthExpiredHandler({
        connectionId: session?.connectionId,
        credential: credential ?? null,
        userid: session?.userid,
        nickname: session?.nickname,
        reason: details.reason,
        upstreamCode: details.upstreamCode,
      })
    }
  }

  async getAuthContext(
    operation: OperationContext,
    options?: { required?: boolean; explicitConnectionId?: string },
  ): Promise<{ session: KgSessionRecord | null; credential: CredentialRef | null }> {
    await this.ensureLoaded()
    const current = await this.ctx.accounts.current(ACCOUNT_ID)
    if (!current || current.expired) {
      if (options?.required) {
        throw new KgApiError('AUTH_REQUIRED', '请先登录酷狗音乐账号')
      }
      return { session: null, credential: null }
    }

    const targetConnId = options?.explicitConnectionId || operation.connectionId || current.connectionId
    if (targetConnId !== current.connectionId) {
      throw new KgApiError('AUTH_REQUIRED', '账号已切换，请重试当前操作')
    }

    const credential = await this.ctx.credentials.get(targetConnId)
    let session = this.sessionsByConnection.get(targetConnId) || null

    if (session?.authExpired) {
      if (options?.required) {
        throw new KgApiError('AUTH_EXPIRED', '酷狗音乐登录状态已过期，请重新登录')
      }
      return { session: null, credential: null }
    }

    if (session && this.shouldProactivelyRefresh(session)) {
      const ageSec = this.getTokenAgeSec(session)
      try {
        session = await this.refreshSession(
          session,
          operation,
          `proactive(age=${ageSec}s>=${PROACTIVE_REFRESH_INTERVAL_SEC}s)`,
        )
      } catch (err) {
        if (err instanceof KgApiError && err.code === 'AUTH_EXPIRED') {
          await this.handleIrrecoverableAuthExpiry(session, credential, {
            reason: `主动续期失败: ${err.message}`,
            upstreamCode: err.upstreamCode,
          })
          if (options?.required) throw err
          return { session: null, credential: null }
        }
        this.lastTransientRefreshFailAt.set(targetConnId, Date.now())
      }
    }

    return { session, credential }
  }

  async withAuthRetry<T>(
    operation: OperationContext,
    fn: (auth: { session: KgSessionRecord | null; credential: CredentialRef | null }) => Promise<T>,
    options?: { required?: boolean },
  ): Promise<T> {
    const auth = await this.getAuthContext(operation, { required: options?.required })
    try {
      return await fn(auth)
    } catch (err) {
      if (!(err instanceof KgApiError) || err.code !== 'AUTH_EXPIRED' || !auth.session) {
        throw err
      }
      let refreshed: KgSessionRecord
      try {
        refreshed = await this.refreshSession(auth.session, operation, 'reactive-retry')
      } catch (refreshErr) {
        if (refreshErr instanceof KgApiError && refreshErr.code === 'AUTH_EXPIRED') {
          await this.handleIrrecoverableAuthExpiry(auth.session, auth.credential, {
            reason: `接口鉴权失效且自动续期被拒: ${refreshErr.message}`,
            upstreamCode: refreshErr.upstreamCode ?? err.upstreamCode,
          })
        }
        throw refreshErr
      }
      // Run retried downstream request OUTSIDE refreshSession's catch block so sub-service
      // rejections (e.g. Concept appid=3116 / Cloud Disk / Youth VIP) never destroy a live session!
      return await fn({ session: refreshed, credential: null })
    }
  }

  async verifySessionAlive(
    session: KgSessionRecord,
    credential: CredentialRef | null,
    operation: OperationContext,
    options?: { silentPermission?: boolean; timeoutMs?: number },
  ): Promise<void> {
    const clienttime = Math.floor(Date.now() / 1000)
    const pk = rsaRawEncryptHex({ token: session.token, clienttime }).toUpperCase()
    const res = await this.client.request<any>({
      path: '/v3/get_my_info',
      method: 'POST',
      router: 'usercenter.kugou.com',
      params: { plat: 1, clienttime },
      data: {
        visit_time: clienttime,
        usertype: 1,
        p: pk,
        userid: Number(session.userid),
      },
      session,
      credential,
      operation,
      silentPermission: options?.silentPermission,
      timeoutMs: options?.timeoutMs ?? 4500,
      permissionContext: '校验酷狗音乐登录会话有效性',
    })
    if (Number(res?.status) !== 1 || !res?.data) {
      const errCode = Number(res?.error_code ?? res?.errcode ?? 0)
      if (IRRECOVERABLE_AUTH_CODES.has(errCode)) {
        throw new KgApiError('AUTH_EXPIRED', '酷狗音乐登录令牌已失效', errCode)
      }
      throw new KgApiError('NETWORK_ERROR', '校验酷狗登录状态暂时失败，保留当前会话', errCode || undefined)
    }
  }

  async runBackgroundMaintenance(
    operation: OperationContext,
    trigger: 'timer' | 'focus' | 'poll' = 'timer',
  ): Promise<void> {
    await this.ensureLoaded()
    const current = await this.ctx.accounts.current(ACCOUNT_ID)
    if (!current || current.expired) return
    const session = this.sessionsByConnection.get(current.connectionId)
    if (!session || session.authExpired) return
    const credential = await this.ctx.credentials.get(current.connectionId)

    try {
      if (this.shouldProactivelyRefresh(session)) {
        await this.refreshSession(session, operation, `maintenance:${trigger}`)
        return
      }
      if (Date.now() - (session.lastVerifiedAt || 0) >= 20 * 60_000) {
        await this.verifySessionAlive(session, credential, operation, { silentPermission: true })
        session.lastVerifiedAt = Date.now()
        await this.persistSessions()
      }
    } catch (err) {
      if (err instanceof KgApiError && err.code === 'AUTH_EXPIRED') {
        try {
          await this.refreshSession(session, operation, `maintenance-recover:${trigger}`)
        } catch (refreshErr) {
          if (refreshErr instanceof KgApiError && refreshErr.code === 'AUTH_EXPIRED') {
            await this.handleIrrecoverableAuthExpiry(session, credential, {
              reason: `后台巡检发现登录已过期且无法续期: ${refreshErr.message}`,
              upstreamCode: refreshErr.upstreamCode,
            })
          }
        }
      }
    }
  }

  /**
   * Startup `accounts.validate` handler: uses `silentPermission: true` so cold startup never
   * pops unsolicited prompts or destroys a saved login on transient offline/timeout/rate-limit!
   */
  async validateConnection(
    connectionId: string,
    credential: CredentialRef,
    operation: OperationContext,
  ): Promise<{ valid: boolean }> {
    await this.ensureLoaded()
    const session = this.sessionsByConnection.get(connectionId)
    if (!session) return { valid: true }
    if (session.authExpired) return { valid: false }

    try {
      if (this.shouldProactivelyRefresh(session)) {
        await this.refreshSession(session, operation, 'startup-validate')
        return { valid: true }
      }
      await this.verifySessionAlive(session, credential, operation, {
        silentPermission: true,
        timeoutMs: 4000,
      })
      return { valid: true }
    } catch (err) {
      if (err instanceof KgApiError && err.code === 'AUTH_EXPIRED') {
        try {
          await this.refreshSession(session, operation, 'startup-recover')
          return { valid: true }
        } catch (refreshErr) {
          if (refreshErr instanceof KgApiError && refreshErr.code === 'AUTH_EXPIRED') {
            await this.handleIrrecoverableAuthExpiry(session, credential, {
              reason: `启动校验续期失败: ${refreshErr.message}`,
              upstreamCode: refreshErr.upstreamCode,
            })
            return { valid: true } // Keep host connection unlocked for public kg tracks while modal opens!
          }
        }
      }
      // Network timeout / ungranted permission / rate limit -> preserve saved session!
      return { valid: true }
    }
  }

  /**
   * Claims KuGou Concept Edition daily listening VIP (`/youth/v1/recharge/receive_vip_listen_song`
   * + `/youth/v1/listen_song/upgrade_vip_reward`) for the user's own signed-in account.
   */
  async claimYouthDayVip(operation: OperationContext): Promise<{ message: string; session: KgSessionRecord }> {
    return this.withAuthRetry(
      operation,
      async ({ session, credential }) => {
        if (!session) throw new KgApiError('AUTH_REQUIRED', '请先登录酷狗音乐账号')
        const today = new Date().toISOString().slice(0, 10)
        // Optional listening report ping before claiming
        await this.client
          .request<any>({
            path: '/youth/v2/report/listen_song',
            method: 'POST',
            params: { clientver: 10566 },
            data: { mixsongid: 666075191 },
            headers: {
              'User-Agent': 'Android13-1070-10566-201-0-ReportPlaySongToServerProtocol-wifi',
              'Content-Type': 'application/json; charset=utf-8',
            },
            session,
            credential,
            operation,
            ignoreAuthExpiry: true,
            allowErrorCodes: [131001, 20028],
            permissionContext: '上报概念版听歌签到任务',
          })
          .catch(() => null)

        const claimRes = await this.client.request<any>({
          path: '/youth/v1/recharge/receive_vip_listen_song',
          method: 'POST',
          params: { source_id: 90139, receive_day: today },
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          session,
          credential,
          operation,
          allowErrorCodes: [131001, 130012, 20028],
          permissionContext: '领取酷狗概念版每日畅听 VIP',
        })

        // Best-effort upgrade to Concept SVIP reward
        await this.client
          .request<any>({
            path: '/youth/v1/listen_song/upgrade_vip_reward',
            method: 'POST',
            params: { kugouid: Number(session.userid), ad_type: 1 },
            session,
            credential,
            operation,
            ignoreAuthExpiry: true,
            allowErrorCodes: [131001, 130012, 20028],
          })
          .catch(() => null)

        const updated = await this.enrichProfileAndVip(session, credential, operation).catch(() => session)
        const errCode = Number(claimRes?.error_code ?? claimRes?.errcode ?? 0)
        const already = errCode === 131001 || errCode === 130012 || /已领|重复/.test(String(claimRes?.error_msg || ''))
        const message = already
          ? '今日已领取过酷狗概念版畅听 VIP'
          : Number(claimRes?.status) === 1
            ? '已成功领取今日酷狗概念版畅听 VIP'
            : String(claimRes?.error_msg || '已提交概念版 VIP 签到请求')
        this.client.log('info', '[auth] 酷狗概念版每日 VIP 签到完成', {
          userid: session.userid,
          errCode,
          vipLevel: updated.vipLevel || 'FREE',
        })
        return { message, session: updated }
      },
      { required: true },
    )
  }

  async removeConnection(connectionId: string): Promise<void> {
    await this.ensureLoaded()
    const existing = this.sessionsByConnection.get(connectionId)
    this.sessionsByConnection.delete(connectionId)
    if (existing && this.sessionsByUserid.get(existing.userid)?.connectionId === connectionId) {
      this.sessionsByUserid.delete(existing.userid)
    }
    await this.persistSessions()
  }
}
