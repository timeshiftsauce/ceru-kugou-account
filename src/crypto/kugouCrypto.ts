import {
  constants as cryptoConstants,
  createCipheriv,
  createDecipheriv,
  createHash,
  publicEncrypt,
  randomBytes,
} from '@shiqianjiang/ceru-plugin-sdk/compat/crypto'
import { zlibSync } from 'fflate'
import {
  KG_ANDROID_SALT,
  KG_APPID,
  KG_CLIENTVER,
  KG_CLOUD_SALT,
  KG_CONCEPT_SALT,
  KG_FM_UINFO_IV,
  KG_FM_UINFO_KEY,
  KG_LITE_SIGN_KEY_SALT,
  KG_SIGN_KEY_SALT,
  KG_WEB_SALT,
  PUBLIC_LITE_RSA_KEY,
  PUBLIC_RSA_KEY,
} from '../constants.js'

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8')

export function utf8ToBytes(str: string): Uint8Array {
  return textEncoder.encode(str)
}

export function bytesToUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes)
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim()
  const out = new Uint8Array(clean.length >>> 1)
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return globalThis.btoa(binary)
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '')
  const binary = globalThis.atob(clean)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i) & 0xff
  }
  return out
}

export function md5Hex(input: string | Uint8Array): string {
  return String(createHash('md5').update(input).digest('hex')).toLowerCase()
}

export function sha1Hex(input: string | Uint8Array): string {
  return String(createHash('sha1').update(input).digest('hex')).toLowerCase()
}

export function randomAlphaNum(len = 16): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const rnd = randomBytes(len)
  let out = ''
  for (let i = 0; i < len; i++) {
    out += alphabet[rnd[i] % alphabet.length]
  }
  return out
}

export function generateGuid(): string {
  const rnd = randomBytes(16)
  rnd[6] = (rnd[6] & 0x0f) | 0x40
  rnd[8] = (rnd[8] & 0x3f) | 0x80
  const hex = bytesToHex(rnd)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function generateMac(): string {
  const rnd = randomBytes(6)
  const parts: string[] = []
  for (let i = 0; i < 6; i++) {
    parts.push(rnd[i].toString(16).padStart(2, '0').toUpperCase())
  }
  return parts.join(':')
}

/**
 * Computes KuGou decimal `mid` from a device GUID: `BigInt('0x' + md5(guid)).toString(10)`.
 */
export function calculateMid(guid: string): string {
  return BigInt('0x' + md5Hex(guid)).toString(10)
}

export function signatureAndroidParams(
  params: Record<string, unknown>,
  bodyStr = '',
  concept = false,
): string {
  const salt = concept ? KG_CONCEPT_SALT : KG_ANDROID_SALT
  const sorted = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && k !== 'signature')
    .sort()
    .map((k) => {
      const v = params[k]
      return `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`
    })
    .join('')
  return md5Hex(`${salt}${sorted}${bodyStr}${salt}`)
}

export function signatureWebParams(params: Record<string, unknown>, bodyStr = ''): string {
  const sorted = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && k !== 'signature')
    .map((k) => `${k}=${String(params[k])}`)
    .sort()
    .join('')
  return md5Hex(`${KG_WEB_SALT}${sorted}${bodyStr}${KG_WEB_SALT}`)
}

export function signatureRegisterParams(params: Record<string, unknown>): string {
  const sorted = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && k !== 'signature')
    .map((k) => String(params[k]))
    .sort()
    .join('')
  return md5Hex(`1014${sorted}1014`)
}

export function signKey(
  hash: string,
  mid: string,
  userid: string | number = 0,
  appid: number | string = KG_APPID,
  lite = false,
): string {
  const salt = lite ? KG_LITE_SIGN_KEY_SALT : KG_SIGN_KEY_SALT
  return md5Hex(`${hash.toLowerCase()}${salt}${appid}${mid}${userid || 0}`)
}

export function signParamsKey(
  data: string | number,
  appid: number | string = KG_APPID,
  clientver: number | string = KG_CLIENTVER,
  concept = false,
): string {
  const salt = concept ? KG_CONCEPT_SALT : KG_ANDROID_SALT
  return md5Hex(`${appid}${salt}${clientver}${data}`)
}

export function signCloudKey(hash: string, pid: string | number = 20026): string {
  return md5Hex(`musicclound${hash.toLowerCase()}${pid}${KG_CLOUD_SALT}`)
}

/**
 * KuGou general AES-CBC PKCS#7 encryption (hex output).
 * - 32-byte UTF-8 key -> AES-256-CBC; 16-byte UTF-8 key -> AES-128-CBC.
 * - When `opt` is omitted, generates a 16-char lowercase random `tempKey`,
 *   derives `key = md5(tempKey)` (32 chars) and `iv = key.slice(16, 32)` (16 chars),
 *   and returns `{ str: hex, key: tempKey }`.
 */
export function kgAesEncrypt(
  payload: string | Record<string, unknown>,
  opt?: { key: string; iv: string },
): { str: string; key: string } {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const tempKey = opt?.key ? opt.key : randomAlphaNum(16)
  const fullKeyStr = opt?.key && opt?.iv ? opt.key : md5Hex(tempKey)
  const ivStr = opt?.key && opt?.iv ? opt.iv : fullKeyStr.slice(fullKeyStr.length - 16)
  const keyBytes = utf8ToBytes(fullKeyStr)
  const ivBytes = utf8ToBytes(ivStr)
  const algo = keyBytes.length === 16 ? 'aes-128-cbc' : 'aes-256-cbc'
  const cipher = createCipheriv(algo, keyBytes, ivBytes)
  const part1 = new Uint8Array(cipher.update(utf8ToBytes(text)))
  const part2 = new Uint8Array(cipher.final())
  const combined = new Uint8Array(part1.length + part2.length)
  combined.set(part1, 0)
  combined.set(part2, part1.length)
  return { str: bytesToHex(combined), key: tempKey }
}

export function kgAesDecrypt(hexCipher: string, keyOrTempKey: string, iv?: string): any {
  const fullKeyStr = iv ? keyOrTempKey : md5Hex(keyOrTempKey)
  const ivStr = iv || fullKeyStr.slice(fullKeyStr.length - 16)
  const keyBytes = utf8ToBytes(fullKeyStr)
  const ivBytes = utf8ToBytes(ivStr)
  const algo = keyBytes.length === 16 ? 'aes-128-cbc' : 'aes-256-cbc'
  const decipher = createDecipheriv(algo, keyBytes, ivBytes)
  const part1 = new Uint8Array(decipher.update(hexToBytes(hexCipher)))
  const part2 = new Uint8Array(decipher.final())
  const combined = new Uint8Array(part1.length + part2.length)
  combined.set(part1, 0)
  combined.set(part2, part1.length)
  const text = bytesToUtf8(combined)
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/**
 * KuGou `playlistAesEncrypt` / `register_dev` / `user_cloud` AES-128-CBC envelope (Base64 output).
 */
export function playlistAesEncrypt(payload: string | Record<string, unknown>): {
  key: string
  str: string
} {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const key = randomAlphaNum(6)
  const digest = md5Hex(key)
  const encKey = utf8ToBytes(digest.slice(0, 16))
  const iv = utf8ToBytes(digest.slice(16, 32))
  const cipher = createCipheriv('aes-128-cbc', encKey, iv)
  const part1 = new Uint8Array(cipher.update(utf8ToBytes(text)))
  const part2 = new Uint8Array(cipher.final())
  const combined = new Uint8Array(part1.length + part2.length)
  combined.set(part1, 0)
  combined.set(part2, part1.length)
  return { key, str: bytesToBase64(combined) }
}

export function playlistAesDecrypt(b64Cipher: string, key: string): any {
  const digest = md5Hex(key)
  const encKey = utf8ToBytes(digest.slice(0, 16))
  const iv = utf8ToBytes(digest.slice(16, 32))
  const decipher = createDecipheriv('aes-128-cbc', encKey, iv)
  const part1 = new Uint8Array(decipher.update(base64ToBytes(b64Cipher)))
  const part2 = new Uint8Array(decipher.final())
  const combined = new Uint8Array(part1.length + part2.length)
  combined.set(part1, 0)
  combined.set(part2, part1.length)
  const text = bytesToUtf8(combined)
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/**
 * Zero-padded raw RSA-1024 encryption (`cryptoRSAEncrypt`), returning 256-char hex.
 * Used by `login_by_token`, `login_by_openplat`, `v3/get_my_info`, `user_listen`, and `v2/get_grade_info`.
 */
export function rsaRawEncryptHex(
  payload: string | Record<string, unknown>,
  useLiteKey = false,
): string {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const raw = utf8ToBytes(text)
  const keyLen = 128 // 1024-bit RSA modulus
  if (raw.length > keyLen) {
    throw new Error('RSA payload exceeds 128-byte block size')
  }
  const padded = new Uint8Array(keyLen)
  padded.set(raw, 0)
  const encrypted = publicEncrypt(
    {
      key: useLiteKey ? PUBLIC_LITE_RSA_KEY : PUBLIC_RSA_KEY,
      padding: cryptoConstants.RSA_NO_PADDING,
    },
    padded,
  )
  return bytesToHex(new Uint8Array(encrypted))
}

/**
 * Standard PKCS#1 v1.5 RSA-1024 encryption (`rsaEncrypt2`), returning 256-char hex.
 * Used by `register_dev`, `user_cloud`, and `delete_list`.
 */
export function rsaPkcs1EncryptHex(
  payload: string | Record<string, unknown>,
  useLiteKey = false,
): string {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const encrypted = publicEncrypt(
    useLiteKey ? PUBLIC_LITE_RSA_KEY : PUBLIC_RSA_KEY,
    utf8ToBytes(text),
  )
  return bytesToHex(new Uint8Array(encrypted))
}

export function buildFmUInfo(token: string): string {
  if (!token) return ''
  return kgAesEncrypt({ token }, { key: KG_FM_UINFO_KEY, iv: KG_FM_UINFO_IV }).str
}

export function ensureHttpsUrl(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('//')) return 'https:' + trimmed
  if (trimmed.startsWith('http://')) return 'https://' + trimmed.slice(7)
  return trimmed
}

/**
 * Resolves KuGou `{size}` cover templates and upgrades thumbnail dimensions.
 * - Default UI cover tier (`targetSize = 480`) keeps list rendering snappy.
 * - Hi-Res SMTC / `tracks.artworkHires` tier (`targetSize = 1080` or `1024`) rewrites `{size}`,
 *   `/(100|120|150|165|200|240|300|400|480|500)/` or `_(150|240|...)\.jpg` cleanly without extra HTTP calls.
 */
export function resolveKgCoverUrl(raw: unknown, targetSize = 480): string {
  const https = ensureHttpsUrl(raw)
  if (!https) return ''
  if (/\{size\}/i.test(https)) {
    return https.replace(/\{size\}/gi, String(targetSize))
  }
  return https
}

export function upgradeKgArtworkUrl(raw: string | undefined | null, targetSize = 1080): string | undefined {
  if (typeof raw !== 'string') return undefined
  const url = ensureHttpsUrl(raw)
  if (!/^https?:\/\//i.test(url)) return undefined
  if (!/(kugou\.com|kgimg\.com)/i.test(url)) return undefined
  if (/\{size\}/i.test(url)) {
    return url.replace(/\{size\}/gi, String(targetSize))
  }
  const next = url
    .replace(/_(100|120|150|165|200|240|300|400|480|500)(?=[./])/g, `_${targetSize}`)
    .replace(/\/(100|120|150|165|200|240|300|400|480|500)\//g, `/${targetSize}/`)
  return next !== url ? next : undefined
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

export function decodeHtmlEntities(input: unknown): string {
  if (typeof input !== 'string' || !input) return ''
  const noEm = input.replace(/<\/?em>/gi, '')
  if (!noEm.includes('&')) return noEm
  return noEm.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g, (full, dec, hex, named) => {
    if (dec) {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full
    }
    if (hex) {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full
    }
    if (named && Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, named)) {
      return NAMED_HTML_ENTITIES[named]
    }
    return full
  })
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.length, false)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false)
  return out
}

let cachedFallbackPng: string | undefined

export function createFallbackPngDataUrl(): string {
  if (cachedFallbackPng) return cachedFallbackPng
  const width = 64
  const height = 64
  const ihdr = new Uint8Array(13)
  const ihdrView = new DataView(ihdr.buffer)
  ihdrView.setUint32(0, width, false)
  ihdrView.setUint32(4, height, false)
  ihdr[8] = 8
  ihdr[9] = 0
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const rawScanlines = new Uint8Array(height * (1 + width))
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width)
    rawScanlines[rowStart] = 0
    rawScanlines.fill(0xf7, rowStart + 1, rowStart + 1 + width)
  }
  const idatData = zlibSync(rawScanlines, { level: 6 })
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const cIhdr = pngChunk('IHDR', ihdr)
  const cIdat = pngChunk('IDAT', idatData)
  const cIend = pngChunk('IEND', new Uint8Array(0))
  const total = new Uint8Array(signature.length + cIhdr.length + cIdat.length + cIend.length)
  let offset = 0
  for (const part of [signature, cIhdr, cIdat, cIend]) {
    total.set(part, offset)
    offset += part.length
  }
  cachedFallbackPng = 'data:image/png;base64,' + bytesToBase64(total)
  return cachedFallbackPng
}

/**
 * Pure-JS DOM-free 8-bit grayscale PNG encoder for `QRCode.create(text).modules`.
 * Works inside `ceru-js@1` worker sandboxes where `HTMLCanvasElement` / `document` do not exist.
 */
export function encodeQrPngFromModules(
  modules: { size: number; data: ArrayLike<number> },
  scale = 7,
  margin = 2,
): string {
  const modSize = Math.max(1, Number(modules?.size || 0))
  if (!modSize || !modules?.data) return createFallbackPngDataUrl()
  const totalMods = modSize + margin * 2
  const width = totalMods * scale
  const height = width

  const ihdr = new Uint8Array(13)
  const ihdrView = new DataView(ihdr.buffer)
  ihdrView.setUint32(0, width, false)
  ihdrView.setUint32(4, height, false)
  ihdr[8] = 8 // 8-bit grayscale
  ihdr[9] = 0
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const rowLen = 1 + width
  const rawScanlines = new Uint8Array(height * rowLen)
  rawScanlines.fill(0xff)

  for (let y = 0; y < height; y++) {
    const rowStart = y * rowLen
    rawScanlines[rowStart] = 0 // PNG filter type 0 (None)
    const modR = Math.floor(y / scale) - margin
    if (modR < 0 || modR >= modSize) continue
    for (let modC = 0; modC < modSize; modC++) {
      if (modules.data[modR * modSize + modC]) {
        const pxStart = rowStart + 1 + (modC + margin) * scale
        rawScanlines.fill(0x11, pxStart, pxStart + scale)
      }
    }
  }

  const idatData = zlibSync(rawScanlines, { level: 6 })
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const cIhdr = pngChunk('IHDR', ihdr)
  const cIdat = pngChunk('IDAT', idatData)
  const cIend = pngChunk('IEND', new Uint8Array(0))
  const total = new Uint8Array(signature.length + cIhdr.length + cIdat.length + cIend.length)
  let offset = 0
  for (const part of [signature, cIhdr, cIdat, cIend]) {
    total.set(part, offset)
    offset += part.length
  }
  return 'data:image/png;base64,' + bytesToBase64(total)
}

