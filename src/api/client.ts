import type {
  CredentialRef,
  JsonValue,
  OperationContext,
  PluginContext,
} from '@shiqianjiang/ceru-plugin-sdk'
import {
  KG_ANDROID_UA,
  KG_APPID,
  KG_CLIENTVER,
  KG_CONCEPT_APPID,
  KG_CONCEPT_CLIENTVER,
  KG_GATEWAY_BASE,
  KG_USERSERVICE_BASE,
  PERMISSION_KEYS,
  PERMISSION_LABELS,
} from '../constants.js'
import {
  calculateMid,
  decodeKgAesOrJsonBytes,
  generateGuid,
  generateMac,
  playlistAesEncrypt,
  randomAlphaNum,
  rsaPkcs1EncryptHex,
  signKey,
  signatureAndroidParams,
  signatureRegisterParams,
  signatureWebParams,
  toUint8Bytes,
} from '../crypto/kugouCrypto.js'
import type { KgDeviceIdentity, KgSessionRecord } from '../types.js'

export class KgApiError extends Error {
  readonly code:
    | 'AUTH_REQUIRED'
    | 'AUTH_EXPIRED'
    | 'PERMISSION_DENIED'
    | 'NOT_FOUND'
    | 'INVALID_INPUT'
    | 'UNSUPPORTED'
    | 'RATE_LIMITED'
    | 'CANCELLED'
    | 'NETWORK_ERROR'
  readonly upstreamCode?: number

  constructor(code: KgApiError['code'], message: string, upstreamCode?: number) {
    super(message)
    this.name = 'KgApiError'
    this.code = code
    this.upstreamCode = upstreamCode
  }
}

export interface EnsurePermissionOptions {
  required?: boolean
  notifyOnDenied?: boolean
  contextLabel?: string
  forceToast?: boolean
  silentToast?: boolean
  skipPrompt?: boolean
}

export interface KgRequestOptions {
  baseURL?: string
  path: string
  method?: 'GET' | 'POST'
  params?: Record<string, unknown>
  data?: Record<string, unknown> | string | Uint8Array
  headers?: Record<string, string>
  router?: string
  encryptType?: 'android' | 'concept' | 'web' | 'register' | 'none'
  clearDefaultParams?: boolean
  clearDefaultHeaders?: boolean
  encryptKey?: boolean
  liteSignKey?: boolean
  responseMode?: 'json' | 'text' | 'arraybuffer'
  session?: KgSessionRecord | null
  credential?: CredentialRef | null
  operation?: OperationContext
  preLoginVerify?: boolean
  silentPermission?: boolean
  permissionContext?: string
  timeoutMs?: number
  allowErrorCodes?: number[]
  skipDfidBootstrap?: boolean
  ignoreAuthExpiry?: boolean
}

const STORAGE_DEVICE_IDS_KEY = 'kg.deviceIds.v2'
const PERMISSION_TOAST_COOLDOWN_MS = 15_000
const CREDENTIAL_AUTH_ERROR_RE = /未授权此来源使用账号凭据|账号授权已撤销|此功能尚未获得授权/
const AUTH_EXPIRED_CODES = new Set([10011, 20014, 20015, 20018, 20019, 20020, 20021, 30001, 30002, 401])
const AUTH_EXPIRED_MSG_RE = /token.*(过期|失效|无效|expired|invalid)|登录(已)?(过期|失效)|重新登录/i
const SENSITIVE_META_KEY_RE = /^(?:token|vip_?token|t1|cookie|rawcookie|authorization|secret|password|p|qrcode)$/i

export function sanitizeLogMeta(meta?: Record<string, unknown>): Record<string, JsonValue> | undefined {
  if (!meta || typeof meta !== 'object') return undefined
  const out: Record<string, JsonValue> = {}
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined) continue
    if (SENSITIVE_META_KEY_RE.test(k)) {
      out[k] = '[redacted]'
      continue
    }
    if (typeof v === 'string') {
      out[k] = v
        .replace(/(token|vip_token|t1)=([^;&\s]{4})[^;&\s]*/gi, '$1=$2***')
        .slice(0, 500)
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      out[k] = v
    } else {
      try {
        out[k] = JSON.stringify(v).slice(0, 500)
      } catch {
        out[k] = String(v).slice(0, 300)
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function parseCookieString(cookieHeader: string): Record<string, string> {
  const jar: Record<string, string> = {}
  if (!cookieHeader) return jar
  for (const seg of cookieHeader.split(/[;\r\n]+/)) {
    const trimmed = seg.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const k = trimmed.slice(0, eq).trim()
    const v = trimmed.slice(eq + 1).trim()
    if (!k || /^(path|domain|expires|max-age|samesite|secure|httponly)$/i.test(k)) continue
    jar[k] = v
  }
  return jar
}

export function buildSessionCookie(
  session: Pick<KgSessionRecord, 'userid' | 'token' | 't1' | 'vipType' | 'vipToken'>,
  device?: KgDeviceIdentity,
): string {
  const clean = (val: unknown) => String(val ?? '').replace(/[^\x21-\x7e]/g, '').replace(/[;,\s]/g, '')
  const pairs: [string, string][] = [
    ['token', clean(session.token)],
    ['userid', clean(session.userid)],
    ['KugooID', clean(session.userid)],
    ['t', clean(session.token)],
  ]
  if (session.t1) pairs.push(['t1', clean(session.t1)])
  if (session.vipType) pairs.push(['vip_type', clean(session.vipType)])
  if (session.vipToken) pairs.push(['vip_token', clean(session.vipToken)])
  if (device?.dfid && device.dfid !== '-') pairs.push(['dfid', clean(device.dfid)])
  if (device?.mid) pairs.push(['mid', clean(device.mid)])
  return pairs
    .filter(([, v]) => Boolean(v))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
}

export class KugouClient {
  private device: KgDeviceIdentity
  private loaded = false
  private dfidTask: Promise<string> | null = null
  private readonly lastPermissionToastAt = new Map<string, number>()

  constructor(private readonly ctx: PluginContext) {
    const guid = generateGuid()
    this.device = {
      guid,
      mid: calculateMid(guid),
      dfid: '-',
      dev: randomAlphaNum(10).toUpperCase(),
      mac: generateMac(),
      registeredAt: 0,
      dfidVerified: false,
    }
  }

  log(level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>): void {
    const safeMeta = sanitizeLogMeta(meta)
    if (safeMeta) {
      this.ctx.log?.[level]?.(message, safeMeta)
    } else {
      this.ctx.log?.[level]?.(message)
    }
  }

  async ensureLoaded(): Promise<KgDeviceIdentity> {
    if (this.loaded) return this.device
    this.loaded = true
    try {
      const saved = (await this.ctx.storage.get(STORAGE_DEVICE_IDS_KEY)) as Partial<KgDeviceIdentity> | null
      if (saved && typeof saved === 'object' && typeof saved.guid === 'string' && typeof saved.mid === 'string') {
        this.device = {
          guid: saved.guid,
          mid: saved.mid,
          dfid: typeof saved.dfid === 'string' && saved.dfid ? saved.dfid : '-',
          dev: typeof saved.dev === 'string' && saved.dev ? saved.dev : randomAlphaNum(10).toUpperCase(),
          mac: typeof saved.mac === 'string' && saved.mac ? saved.mac : generateMac(),
          registeredAt: Number(saved.registeredAt) || 0,
          dfidVerified: Boolean(saved.dfidVerified),
        }
        return this.device
      }
      await this.ctx.storage.set(STORAGE_DEVICE_IDS_KEY, this.device as unknown as JsonValue)
    } catch {
      // Keep ephemeral identity if storage is unavailable
    }
    return this.device
  }

  getDevice(): KgDeviceIdentity {
    return this.device
  }

  formatPermissionMessage(key: string, contextLabel?: string): string {
    const label = PERMISSION_LABELS[key] || key
    const actionHint = contextLabel ? `，无法${contextLabel}` : ''
    return `未开启「${label}」权限${actionHint}。请前往「设置 → 插件管理 → 酷狗音乐 → 权限管理」手动开启后重试`
  }

  notifyPermissionMissing(key: string, contextLabel?: string, options?: { force?: boolean }): string {
    const message = this.formatPermissionMessage(key, contextLabel)
    const now = Date.now()
    const lastAt = this.lastPermissionToastAt.get(key) || 0
    if (options?.force || now - lastAt >= PERMISSION_TOAST_COOLDOWN_MS) {
      this.lastPermissionToastAt.set(key, now)
      this.log('warn', '[perm] 酷狗音乐插件权限未授予', {
        key,
        label: PERMISSION_LABELS[key] || key,
        context: contextLabel || '',
      })
      if (this.ctx.ui && typeof this.ctx.ui.toast === 'function') {
        void this.ctx.ui.toast({ level: 'warning', message }).catch(() => {})
      }
    }
    return message
  }

  async ensurePermission(
    key: string,
    operation?: OperationContext,
    requiredOrOptions: boolean | EnsurePermissionOptions = true,
  ): Promise<boolean> {
    const opts: EnsurePermissionOptions =
      typeof requiredOrOptions === 'boolean'
        ? { required: requiredOrOptions }
        : { required: true, ...requiredOrOptions }
    const required = opts.required !== false

    let grant = await this.ctx.permissions.query({ key })
    if (grant.status === 'prompt' && !opts.skipPrompt) {
      grant = await this.ctx.permissions.request({
        key,
        intent: operation?.userIntent,
      })
    }
    if (grant.status !== 'granted') {
      const message =
        (required || opts.notifyOnDenied) && !opts.silentToast
          ? this.notifyPermissionMissing(key, opts.contextLabel, { force: opts.forceToast })
          : this.formatPermissionMessage(key, opts.contextLabel)
      if (required) {
        throw new KgApiError('PERMISSION_DENIED', message)
      }
      return false
    }
    return true
  }

  /**
   * Registers a real KuGou `dfid` via `https://userservice.kugou.com/risk/v3/r_register_dev`.
   * Automatically retries registration if an unverified fallback `dfid` was temporarily used offline.
   */
  async ensureDfid(operation?: OperationContext): Promise<string> {
    await this.ensureLoaded()
    const ageMs = Date.now() - (this.device.registeredAt || 0)
    if (
      this.device.dfid &&
      this.device.dfid !== '-' &&
      this.device.dfidVerified &&
      ageMs < 7 * 24 * 3600_000
    ) {
      return this.device.dfid
    }
    // Back off unverified fallback retries for 60s so offline sandboxes don't loop
    if (this.device.dfid && this.device.dfid !== '-' && !this.device.dfidVerified && ageMs < 60_000) {
      return this.device.dfid
    }
    if (this.dfidTask) return this.dfidTask

    this.dfidTask = (async () => {
      try {
        const payload = {
          availableRamSize: 4983533568,
          availableRomSize: 48114719,
          availableSDSize: 48114717,
          basebandVer: '',
          batteryLevel: 100,
          batteryStatus: 3,
          brand: 'Redmi',
          buildSerial: 'unknown',
          device: 'marble',
          imei: this.device.guid,
          imsi: '',
          manufacturer: 'Xiaomi',
          uuid: this.device.guid,
          accelerometer: false,
          accelerometerValue: '',
          gravity: false,
          gravityValue: '',
          gyroscope: false,
          gyroscopeValue: '',
          light: false,
          lightValue: '',
          magnetic: false,
          magneticValue: '',
          orientation: false,
          orientationValue: '',
          pressure: false,
          pressureValue: '',
          step_counter: false,
          step_counterValue: '',
          temperature: false,
          temperatureValue: '',
        }
        for (let attempt = 0; attempt < 2; attempt++) {
          if (attempt > 0) {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 1050)
              ;(t as any).unref?.()
            })
            if (operation?.signal?.aborted) break
          }
          const aes = playlistAesEncrypt(payload)
          const p = rsaPkcs1EncryptHex({ aes: aes.key, uid: 0, token: '' })
          const res = await this.request<ArrayBuffer>({
            baseURL: KG_USERSERVICE_BASE,
            path: '/risk/v3/r_register_dev',
            method: 'POST',
            params: { part: 1, platid: 1, p },
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            data: aes.str,
            encryptType: 'android',
            responseMode: 'arraybuffer',
            operation,
            skipDfidBootstrap: true,
            silentPermission: true,
            timeoutMs: 5000,
          })
          const bytes = toUint8Bytes(res)
          if (bytes.length === 0) break
          const decoded = decodeKgAesOrJsonBytes(bytes, aes.key)
          const registeredDfid = String(decoded?.data?.dfid || '').trim()
          if (registeredDfid && registeredDfid !== '-') {
            this.device = {
              ...this.device,
              dfid: registeredDfid,
              registeredAt: Date.now(),
              dfidVerified: true,
            }
            await this.ctx.storage
              .set(STORAGE_DEVICE_IDS_KEY, this.device as unknown as JsonValue)
              .catch(() => {})
            this.log('info', '[device] 已向酷狗网关完成真实设备指纹 dfid 注册', {
              dfidPrefix: registeredDfid.slice(0, 6),
              midPrefix: this.device.mid.slice(0, 6),
              attempt: attempt + 1,
            })
            return registeredDfid
          }
          if (!Array.isArray(decoded?.data)) break
        }
      } catch (err) {
        this.log('warn', '[device] 酷狗设备 dfid 在线注册未成功，暂时使用本地临时标识', {
          message: err instanceof Error ? err.message : String(err),
        })
      }
      if (!this.device.dfid || this.device.dfid === '-') {
        this.device = {
          ...this.device,
          dfid: randomAlphaNum(24),
          registeredAt: Date.now(),
          dfidVerified: false,
        }
        await this.ctx.storage
          .set(STORAGE_DEVICE_IDS_KEY, this.device as unknown as JsonValue)
          .catch(() => {})
      } else {
        this.device.registeredAt = Date.now()
      }
      return this.device.dfid
    })().finally(() => {
      this.dfidTask = null
    })

    return this.dfidTask
  }

  async request<T = any>(options: KgRequestOptions): Promise<T> {
    if (options.operation?.signal?.aborted) {
      throw new KgApiError('CANCELLED', '请求已取消')
    }

    await this.ensureLoaded()
    await this.ensurePermission(PERMISSION_KEYS.NETWORK, options.operation, {
      required: true,
      contextLabel: options.permissionContext || '访问酷狗音乐网络接口',
      silentToast: options.silentPermission,
      skipPrompt: options.silentPermission,
    })

    const hasAuthContext = Boolean(options.session?.token || options.credential)
    if (hasAuthContext && !options.preLoginVerify) {
      await this.ensurePermission(PERMISSION_KEYS.CREDENTIAL, options.operation, {
        required: true,
        contextLabel: options.permissionContext || '使用酷狗音乐账号凭据',
        silentToast: options.silentPermission,
        skipPrompt: options.silentPermission,
      })
    }

    const dfid = options.skipDfidBootstrap
      ? this.device.dfid || '-'
      : await this.ensureDfid(options.operation)

    const baseURL = (options.baseURL || KG_GATEWAY_BASE).replace(/\/+$/, '')
    const method = options.method || 'GET'
    const encryptType = options.encryptType || 'android'
    const isConcept = encryptType === 'concept'
    const clienttime = Math.floor(Date.now() / 1000)

    const defaultParams: Record<string, unknown> = {
      dfid,
      mid: this.device.mid,
      uuid: '-',
      appid: isConcept ? KG_CONCEPT_APPID : KG_APPID,
      clientver: isConcept ? KG_CONCEPT_CLIENTVER : KG_CLIENTVER,
      clienttime,
    }
    if (options.session?.token && options.session?.userid) {
      defaultParams.token = options.session.token
      defaultParams.userid = Number(options.session.userid) || options.session.userid
    }

    const rawParams = options.clearDefaultParams
      ? { ...(options.params || {}) }
      : { ...defaultParams, ...(options.params || {}) }

    const params: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(rawParams)) {
      if (v !== undefined && v !== null) params[k] = v
    }

    if (options.encryptKey && params.hash) {
      params.key = signKey(
        String(params.hash),
        String(params.mid || this.device.mid),
        (params.userid as string | number) || 0,
        (params.appid as number | string) || KG_APPID,
        Boolean(options.liteSignKey),
      )
    }

    let bodyPayload: string | Uint8Array | undefined
    let bodyForSign = ''
    let isJsonBody = false
    if (options.data instanceof Uint8Array) {
      bodyPayload = options.data
    } else if (typeof options.data === 'string') {
      bodyPayload = options.data
      bodyForSign = options.data
      const trimmedBody = options.data.trim()
      isJsonBody = trimmedBody.startsWith('{') || trimmedBody.startsWith('[')
    } else if (options.data !== undefined) {
      bodyPayload = JSON.stringify(options.data)
      bodyForSign = bodyPayload
      isJsonBody = true
    }

    if (encryptType !== 'none' && !params.signature) {
      if (encryptType === 'web') {
        params.signature = signatureWebParams(params, bodyForSign)
      } else if (encryptType === 'register') {
        params.signature = signatureRegisterParams(params)
      } else if (encryptType === 'concept') {
        params.signature = signatureAndroidParams(params, bodyForSign, true)
      } else {
        params.signature = signatureAndroidParams(params, bodyForSign, false)
      }
    }

    const queryPairs = Object.entries(params).map(([k, v]) => {
      const serialized = typeof v === 'object' ? JSON.stringify(v) : String(v)
      return `${encodeURIComponent(k)}=${encodeURIComponent(serialized)}`
    })
    const sep = options.path.includes('?') ? '&' : '?'
    const fullUrl = queryPairs.length > 0 ? `${baseURL}${options.path}${sep}${queryPairs.join('&')}` : `${baseURL}${options.path}`
    const displayPath = options.path.split('?')[0]

    const hasExplicitContentType = Boolean(
      options.headers?.['Content-Type'] || options.headers?.['content-type'],
    )
    const baseHeaders: Record<string, string> = options.clearDefaultHeaders
      ? {}
      : {
          'User-Agent': KG_ANDROID_UA,
          dfid,
          clienttime: String(params.clienttime ?? clienttime),
          mid: this.device.mid,
          'kg-rc': '1',
          'kg-thash': '5d816a0',
          'kg-rec': '1',
          'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
          ...(options.router ? { 'x-router': options.router } : {}),
          ...(bodyPayload instanceof Uint8Array && !hasExplicitContentType
            ? { 'Content-Type': 'application/octet-stream' }
            : bodyPayload !== undefined && !hasExplicitContentType
              ? {
                  'Content-Type': isJsonBody
                    ? 'application/json; charset=utf-8'
                    : 'text/plain; charset=utf-8',
                }
              : {}),
        }
    const headers: Record<string, string> = { ...baseHeaders }
    if (options.headers) {
      for (const [hk, hv] of Object.entries(options.headers)) {
        const lower = hk.toLowerCase()
        for (const existingKey of Object.keys(headers)) {
          if (existingKey.toLowerCase() === lower && existingKey !== hk) {
            delete headers[existingKey]
          }
        }
        headers[hk] = hv
      }
    }

    // Always prefer the live `session.token` Cookie when a session is provided so frozen initial
    // Host Vault cookies never shadow rotated/refreshed tokens (`kg.credential` permission is
    // already enforced above at `ensurePermission(PERMISSION_KEYS.CREDENTIAL)`).
    const canAttachVault =
      Boolean(options.credential) &&
      !options.session?.token &&
      baseURL === KG_GATEWAY_BASE &&
      !options.session?.cookieOverridden
    if (options.session?.token && !headers.Cookie) {
      headers.Cookie = buildSessionCookie(options.session, this.device)
    }

    const op: OperationContext = options.operation ?? {
      id: `kg-http-${Date.now().toString(36)}`,
      deadlineAt: Date.now() + 30_000,
      signal: new AbortController().signal,
    }
    const startedAt = Date.now()
    const isBinaryResp = options.responseMode === 'arraybuffer'

    let resp: { status: number; headers: Record<string, string>; body: any }
    try {
      resp = await this.ctx.http.request({
        permissionKey: PERMISSION_KEYS.NETWORK,
        url: fullUrl,
        method,
        headers,
        // Preserve raw `Uint8Array` binary bodies (e.g. `mcloudservice.kugou.com/v1/get_list`) across worker IPC!
        ...(method !== 'GET' && bodyPayload !== undefined
          ? { body: bodyPayload as unknown as string }
          : {}),
        ...(canAttachVault && options.credential ? { credential: options.credential } : {}),
        ...(isBinaryResp ? { responseType: 'arraybuffer' as const } : {}),
        timeoutMs: options.timeoutMs ?? 12_000,
        operation: op,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (op.signal?.aborted || /abort|cancel/i.test(msg)) {
        throw new KgApiError('CANCELLED', '请求已取消')
      }
      if (CREDENTIAL_AUTH_ERROR_RE.test(msg)) {
        const permMsg = options.silentPermission
          ? this.formatPermissionMessage(PERMISSION_KEYS.CREDENTIAL, options.permissionContext)
          : this.notifyPermissionMissing(PERMISSION_KEYS.CREDENTIAL, options.permissionContext)
        throw new KgApiError('PERMISSION_DENIED', permMsg)
      }
      this.log('error', `[http] ${method} ${displayPath} 请求失败`, {
        baseURL,
        router: options.router || '',
        elapsedMs: Date.now() - startedAt,
        message: msg,
      })
      throw new KgApiError('NETWORK_ERROR', `网络请求失败: ${msg}`)
    }

    const elapsedMs = Date.now() - startedAt
    if (resp.status >= 400) {
      this.log('warn', `[http] ${method} ${displayPath} 返回非 2xx 状态 (${resp.status})`, {
        baseURL,
        router: options.router || '',
        httpStatus: resp.status,
        elapsedMs,
      })
    }

    if (options.responseMode === 'arraybuffer') {
      const byteLen = toUint8Bytes(resp.body).byteLength
      this.log('debug', `[http] ${method} ${displayPath} -> ${resp.status} (${byteLen}B, ${elapsedMs}ms)`, {
        baseURL,
        router: options.router || '',
      })
      return resp.body as T
    }

    const rawText = typeof resp.body === 'string' ? resp.body : JSON.stringify(resp.body ?? {})
    if (options.responseMode === 'text') {
      return rawText as unknown as T
    }

    let parsed: any
    try {
      parsed = typeof resp.body === 'object' && resp.body !== null ? resp.body : JSON.parse(rawText)
    } catch {
      this.log('error', `[http] ${method} ${displayPath} 返回非 JSON 响应`, {
        baseURL,
        router: options.router || '',
        httpStatus: resp.status,
        preview: rawText.slice(0, 160),
        elapsedMs,
      })
      throw new KgApiError('NETWORK_ERROR', `酷狗接口返回非 JSON 响应 (${resp.status})`)
    }

    const errCode = Number(parsed?.error_code ?? parsed?.errcode ?? parsed?.err_code ?? 0)
    const errMsg = String(parsed?.error_msg || parsed?.errmsg || parsed?.error || parsed?.msg || '')
    const isHttpStyleOk =
      errCode === 200 && (Number(parsed?.status) === 200 || /^ok$/i.test(errMsg.trim()))

    if (errCode !== 0 && !isHttpStyleOk && !(options.allowErrorCodes || []).includes(errCode)) {
      const suppressAuthExpiry = Boolean(options.ignoreAuthExpiry || isConcept)
      if (!suppressAuthExpiry && (AUTH_EXPIRED_CODES.has(errCode) || AUTH_EXPIRED_MSG_RE.test(errMsg))) {
        this.log('warn', `[http] ${method} ${displayPath} 登录态失效 (errCode=${errCode})`, {
          router: options.router || '',
          errCode,
          errMsg,
          elapsedMs,
        })
        throw new KgApiError('AUTH_EXPIRED', errMsg || `酷狗音乐登录状态已过期 (错误码 ${errCode})`, errCode)
      }
      this.log('warn', `[http] ${method} ${displayPath} 返回业务错误码 (errCode=${errCode})`, {
        baseURL,
        router: options.router || '',
        errCode,
        errMsg,
        elapsedMs,
      })
    } else {
      this.log('debug', `[http] ${method} ${displayPath} -> ${resp.status} (${elapsedMs}ms)`, {
        router: options.router || '',
      })
    }

    return parsed as T
  }
}
