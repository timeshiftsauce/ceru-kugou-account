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
  bytesToBase64,
  calculateMid,
  generateGuid,
  generateMac,
  playlistAesDecrypt,
  playlistAesEncrypt,
  randomAlphaNum,
  rsaPkcs1EncryptHex,
  signKey,
  signatureAndroidParams,
  signatureRegisterParams,
  signatureWebParams,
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
}

const STORAGE_DEVICE_IDS_KEY = 'kg.deviceIds.v1'
const PERMISSION_TOAST_COOLDOWN_MS = 15_000
const CREDENTIAL_AUTH_ERROR_RE = /未授权此来源使用账号凭据|账号授权已撤销|此功能尚未获得授权/
const AUTH_EXPIRED_CODES = new Set([10011, 20014, 20015, 20018, 20019, 20020, 30001, 30002, 401])
const AUTH_EXPIRED_MSG_RE = /token.*(过期|失效|无效|错误|expired|invalid)|登录(已)?(过期|失效)|重新登录/i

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
    }
  }

  log(level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: Record<string, JsonValue>): void {
    this.ctx.log?.[level]?.(message, meta)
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
   * Falls back to a deterministic 24-char alphanumeric `dfid` if offline or mocked in sandbox tests.
   */
  async ensureDfid(operation?: OperationContext): Promise<string> {
    await this.ensureLoaded()
    const ageMs = Date.now() - (this.device.registeredAt || 0)
    if (this.device.dfid && this.device.dfid !== '-' && ageMs < 7 * 24 * 3600_000) {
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
        const aes = playlistAesEncrypt(payload)
        const p = rsaPkcs1EncryptHex({ aes: aes.key, uid: 0, token: '' })
        const res = await this.request<ArrayBuffer>({
          baseURL: KG_USERSERVICE_BASE,
          path: '/risk/v3/r_register_dev',
          method: 'POST',
          params: { part: 1, platid: 1, p },
          data: aes.str,
          encryptType: 'android',
          responseMode: 'arraybuffer',
          operation,
          skipDfidBootstrap: true,
          silentPermission: true,
          timeoutMs: 4500,
        })
        const bytes = res instanceof ArrayBuffer ? new Uint8Array(res) : new Uint8Array(0)
        if (bytes.length > 0) {
          const decoded = playlistAesDecrypt(bytesToBase64(bytes), aes.key)
          const registeredDfid = String(decoded?.data?.dfid || '').trim()
          if (registeredDfid && registeredDfid !== '-') {
            this.device = {
              ...this.device,
              dfid: registeredDfid,
              registeredAt: Date.now(),
            }
            await this.ctx.storage
              .set(STORAGE_DEVICE_IDS_KEY, this.device as unknown as JsonValue)
              .catch(() => {})
            this.log('debug', '[client] 已完成酷狗设备 dfid 注册', { dfidLen: registeredDfid.length })
            return registeredDfid
          }
        }
      } catch {
        // Fallback below
      }
      if (!this.device.dfid || this.device.dfid === '-') {
        this.device = {
          ...this.device,
          dfid: randomAlphaNum(24),
          registeredAt: Date.now(),
        }
        await this.ctx.storage
          .set(STORAGE_DEVICE_IDS_KEY, this.device as unknown as JsonValue)
          .catch(() => {})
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
    if (options.data instanceof Uint8Array) {
      bodyPayload = options.data
    } else if (typeof options.data === 'string') {
      bodyPayload = options.data
      bodyForSign = options.data
    } else if (options.data !== undefined) {
      bodyPayload = JSON.stringify(options.data)
      bodyForSign = bodyPayload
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

    const headers: Record<string, string> = options.clearDefaultHeaders
      ? { ...(options.headers || {}) }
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
          ...(bodyPayload !== undefined && !(bodyPayload instanceof Uint8Array) && !options.headers?.['Content-Type'] && !options.headers?.['content-type']
            ? { 'Content-Type': 'application/json; charset=utf-8' }
            : {}),
          ...(options.headers || {}),
        }

    const canAttachVault =
      Boolean(options.credential) &&
      baseURL === KG_GATEWAY_BASE &&
      !options.session?.cookieOverridden
    if (options.session?.token && (!canAttachVault || options.session.cookieOverridden) && !headers.Cookie) {
      headers.Cookie = buildSessionCookie(options.session, this.device)
    }

    const op: OperationContext = options.operation ?? {
      id: `kg-http-${Date.now().toString(36)}`,
      deadlineAt: Date.now() + 30_000,
      signal: new AbortController().signal,
    }
    const startedAt = Date.now()
    const isBinaryResp = options.responseMode === 'arraybuffer'
    const stringBody =
      bodyPayload instanceof Uint8Array
        ? bytesToBase64(bodyPayload)
        : typeof bodyPayload === 'string'
          ? bodyPayload
          : undefined

    let resp: { status: number; headers: Record<string, string>; body: any }
    try {
      resp = await this.ctx.http.request({
        permissionKey: PERMISSION_KEYS.NETWORK,
        url: fullUrl,
        method,
        headers,
        ...(method !== 'GET' && stringBody !== undefined ? { body: stringBody } : {}),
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
      this.log('warn', '[http] 酷狗接口请求异常', {
        path: options.path,
        router: options.router || '',
        elapsedMs: Date.now() - startedAt,
        message: msg,
      })
      throw new KgApiError('NETWORK_ERROR', `网络请求失败: ${msg}`)
    }

    if (options.responseMode === 'arraybuffer') {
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
      throw new KgApiError('NETWORK_ERROR', `酷狗接口返回非 JSON 响应 (${resp.status})`)
    }

    const errCode = Number(parsed?.error_code ?? parsed?.errcode ?? parsed?.err_code ?? 0)
    const errMsg = String(parsed?.error_msg || parsed?.errmsg || parsed?.error || parsed?.msg || '')

    if (errCode !== 0 && !(options.allowErrorCodes || []).includes(errCode)) {
      if (AUTH_EXPIRED_CODES.has(errCode) || AUTH_EXPIRED_MSG_RE.test(errMsg)) {
        this.log('warn', '[http] 酷狗接口返回登录态失效错误码', {
          path: options.path,
          router: options.router || '',
          errCode,
          elapsedMs: Date.now() - startedAt,
        })
        throw new KgApiError('AUTH_EXPIRED', errMsg || `酷狗音乐登录状态已过期 (错误码 ${errCode})`, errCode)
      }
      if (errCode === 20028 || /频繁|验证|rate|limit/i.test(errMsg)) {
        this.log('warn', '[http] 酷狗接口触发频控或安全校验', {
          path: options.path,
          router: options.router || '',
          errCode,
          elapsedMs: Date.now() - startedAt,
        })
      }
    }

    return parsed as T
  }
}
