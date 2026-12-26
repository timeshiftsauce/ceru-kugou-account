import {
  createCipheriv,
  createDecipheriv,
  createHash,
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

export function toUint8Bytes(raw: unknown): Uint8Array {
  if (!raw) return new Uint8Array(0)
  if (raw instanceof Uint8Array) return raw
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  }
  if (
    raw instanceof ArrayBuffer ||
    Object.prototype.toString.call(raw) === '[object ArrayBuffer]'
  ) {
    return new Uint8Array(raw as ArrayBuffer)
  }
  return new Uint8Array(0)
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
 * Decodes a binary response from KuGou AES-128-CBC endpoints (`r_register_dev`, `/v2/delete_list`, `/v1/get_list`),
 * safely handling both AES-128-CBC encrypted JSON and unencrypted plain-JSON responses (since `CryptoJS.AES.decrypt`
 * returns non-object text rather than throwing on non-AES payloads).
 */
export function decodeKgAesOrJsonBytes(bytes: Uint8Array, aesKey: string): any {
  if (!bytes || bytes.length === 0) return null
  if (bytes[0] === 0x7b || bytes[0] === 0x5b) {
    try {
      const plain = JSON.parse(bytesToUtf8(bytes))
      if (plain && typeof plain === 'object') return plain
    } catch {
      // Fall through to AES decryption
    }
  }
  if (bytes.length % 16 === 0) {
    try {
      const decrypted = playlistAesDecrypt(bytesToBase64(bytes), aesKey)
      if (decrypted && typeof decrypted === 'object') return decrypted
    } catch {
      // Fall through to plain UTF-8 fallback
    }
  }
  const fallbackTxt = bytesToUtf8(bytes).trim()
  if (fallbackTxt.startsWith('{') || fallbackTxt.startsWith('[')) {
    return JSON.parse(fallbackTxt)
  }
  throw new Error('Unable to decode KuGou binary payload')
}

const CLOUD_PAGE_UTF8_WIRE_KEYS: Record<number, string> = {
  1: 'kfgcaa',
  2: 'thzeaa',
  3: '64bhaa',
  4: 'yoijaa',
  5: 'ah0kaa',
  6: 'tl7maa',
  7: 'prqpaa',
  8: '0goraa',
  9: '6wltaa',
  10: 'z7dwaa',
  11: '5d8xaa',
  12: 'hrp0aa',
  13: '0q71aa',
  14: 'tza4aa',
  15: 'xf16aa',
  16: 'pz69aa',
  17: 'wr6aba',
  18: 'wd2cba',
  19: 'uoffba',
  20: 's2tiba',
  21: 'gdhjba',
  22: 'qehmba',
  23: '4rtnba',
  24: '6f1pba',
  25: '1tntba',
  26: '863tba',
  27: 'gzewba',
  28: 'habyba',
  29: 'aug0ba',
  30: '90p2ba',
}

const cloudPageWireCache = new Map<number, { key: string; utf8Body: string }>()

function isStrictWireSafeUtf8(b: Uint8Array): boolean {
  const n = b.length
  if (n === 0) return false
  if (b[0] <= 0x20 || b[0] === 0x7b || b[0] === 0x5b || b[n - 1] <= 0x20) return false
  let i = 0
  while (i < n) {
    const c = b[i]
    if (c === 0x00) return false
    if (c <= 0x7f) {
      i++
      continue
    }
    if (c >= 0xc2 && c <= 0xdf) {
      if (i + 1 >= n || (b[i + 1] & 0xc0) !== 0x80) return false
      i += 2
      continue
    }
    if (c === 0xe0) {
      if (i + 2 >= n || b[i + 1] < 0xa0 || b[i + 1] > 0xbf || (b[i + 2] & 0xc0) !== 0x80) return false
      i += 3
      continue
    }
    if ((c >= 0xe1 && c <= 0xec) || (c >= 0xee && c <= 0xef)) {
      if (i + 2 >= n || (b[i + 1] & 0xc0) !== 0x80 || (b[i + 2] & 0xc0) !== 0x80) return false
      if (c === 0xef && b[i + 1] === 0xbb && b[i + 2] === 0xbf) return false
      i += 3
      continue
    }
    if (c === 0xed) {
      if (i + 2 >= n || b[i + 1] < 0x80 || b[i + 1] > 0x9f || (b[i + 2] & 0xc0) !== 0x80) return false
      i += 3
      continue
    }
    if (c === 0xf0) {
      if (
        i + 3 >= n ||
        b[i + 1] < 0x90 ||
        b[i + 1] > 0xbf ||
        (b[i + 2] & 0xc0) !== 0x80 ||
        (b[i + 3] & 0xc0) !== 0x80
      ) {
        return false
      }
      i += 4
      continue
    }
    if (c >= 0xf1 && c <= 0xf3) {
      if (
        i + 3 >= n ||
        (b[i + 1] & 0xc0) !== 0x80 ||
        (b[i + 2] & 0xc0) !== 0x80 ||
        (b[i + 3] & 0xc0) !== 0x80
      ) {
        return false
      }
      i += 4
      continue
    }
    if (c === 0xf4) {
      if (
        i + 3 >= n ||
        b[i + 1] < 0x80 ||
        b[i + 1] > 0x8f ||
        (b[i + 2] & 0xc0) !== 0x80 ||
        (b[i + 3] & 0xc0) !== 0x80
      ) {
        return false
      }
      i += 4
      continue
    }
    return false
  }
  return true
}

function encryptWith6CharKey(plainBytes: Uint8Array, key: string): Uint8Array {
  const digest = md5Hex(key)
  const encKey = utf8ToBytes(digest.slice(0, 16))
  const iv = utf8ToBytes(digest.slice(16, 32))
  const cipher = createCipheriv('aes-128-cbc', encKey, iv)
  const part1 = new Uint8Array(cipher.update(plainBytes))
  const part2 = new Uint8Array(cipher.final())
  const combined = new Uint8Array(part1.length + part2.length)
  combined.set(part1, 0)
  combined.set(part2, part1.length)
  return combined
}

/**
 * Produces a 100% UTF-8-bijective 16-byte AES-128-CBC ciphertext for `{"page":N}` so that
 * `ctx.http.request` (which crosses the v3 `ceru-js@1` JSON bridge as a JS string) delivers
 * the exact raw 16-byte binary AES ciphertext to `https://mcloudservice.kugou.com/v1/get_list`
 * when Axios writes `Buffer.from(body, 'utf8')` on the Host!
 */
export function playlistAesEncryptCloudPage(page: number): { key: string; utf8Body: string } {
  const safePage = Math.max(1, Math.trunc(page) || 1)
  const hit = cloudPageWireCache.get(safePage)
  if (hit) return hit

  const plainBytes = utf8ToBytes(`{"page":${safePage}}`)
  const presetKey = CLOUD_PAGE_UTF8_WIRE_KEYS[safePage]
  if (presetKey) {
    const out = encryptWith6CharKey(plainBytes, presetKey)
    if (isStrictWireSafeUtf8(out)) {
      const utf8Body = bytesToUtf8(out)
      const entry = { key: presetKey, utf8Body }
      cloudPageWireCache.set(safePage, entry)
      return entry
    }
  }

  const alpha = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let n = safePage * 100003
  for (let attempt = 0; attempt < 150_000; attempt++) {
    n++
    let x = n
    let k = ''
    for (let i = 0; i < 6; i++) {
      k += alpha[x % 36]
      x = Math.floor(x / 36)
    }
    const out = encryptWith6CharKey(plainBytes, k)
    if (isStrictWireSafeUtf8(out)) {
      const utf8Body = bytesToUtf8(out)
      const rt = utf8ToBytes(utf8Body)
      if (rt.length === out.length) {
        const entry = { key: k, utf8Body }
        cloudPageWireCache.set(safePage, entry)
        return entry
      }
    }
  }
  throw new Error('Failed to derive wire-safe UTF-8 AES block for cloud page')
}

const RSA_MAIN_MODULUS = BigInt(
  '0xc8006ed03842d2628209bd314984ca5ed6cfe06e30c95f9d4704d9c49791d7a935ba950ecb0bc8ebf5f5994f0bac927a7eb151b3c1de343303fa539c83136eccfd7d7e511e2dbce18eaa9f784c9b50d443e75865979e0a5e216e46c684066a8d6b998580bbaa22d73f5790286bb14742e83244e44db6d707ffe162c5c7002d45',
)
const RSA_LITE_MODULUS = BigInt(
  '0xc40a2d0da76511f3bb1cc2bbd3afbd8bea83b4d6b05b6c13eb8920c53f1af7679b32ba0d0edb843240ef1b836efed3ee240734c14c1399fd6594d16af22f52525d14d72e0155c6dcc8638d4f7bb94f3a0b1f4c29f991972f2a160a25eb0a9e724336be7f69bbd319ffab1c6dd8470b021dc434f3faba89f4a2a01b33bdbdd08b',
)
const RSA_PUBLIC_EXPONENT = 0x10001n

function rsaModPow1024Hex(block128: Uint8Array, useLiteKey: boolean): string {
  const n = useLiteKey ? RSA_LITE_MODULUS : RSA_MAIN_MODULUS
  let base = BigInt('0x' + bytesToHex(block128))
  if (base >= n) {
    throw new Error('RSA input block exceeds 1024-bit modulus')
  }
  let exp = RSA_PUBLIC_EXPONENT
  let result = 1n
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % n
    exp >>= 1n
    base = (base * base) % n
  }
  return result.toString(16).padStart(256, '0')
}

/**
 * Zero-padded raw RSA-1024 encryption (`cryptoRSAEncrypt`), returning 256-char hex.
 * Implemented with pure-JS `BigInt` modular exponentiation so it never triggers
 * `Unsupported RSA padding` inside Electron BoringSSL or `ceru-js@1` compat/crypto.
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
  return rsaModPow1024Hex(padded, useLiteKey)
}

/**
 * Standard RFC 8017 PKCS#1 v1.5 (`EME-PKCS1-v1_5`) RSA-1024 encryption (`rsaEncrypt2`), returning 256-char hex.
 * Used by `r_register_dev`, `user_cloud` (`mcloudservice.kugou.com/v1/get_list`), and `/v2/delete_list`.
 * Implemented with pure-JS `BigInt` modular exponentiation to work reliably across Electron BoringSSL & QuickJS.
 */
export function rsaPkcs1EncryptHex(
  payload: string | Record<string, unknown>,
  useLiteKey = false,
): string {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const raw = utf8ToBytes(text)
  const keyLen = 128
  if (raw.length > keyLen - 11) {
    throw new Error(`PKCS#1 v1.5 RSA payload exceeds ${keyLen - 11}-byte limit (got ${raw.length})`)
  }
  const block = new Uint8Array(keyLen)
  block[0] = 0x00
  block[1] = 0x02
  const psLen = keyLen - 3 - raw.length
  let filled = 0
  while (filled < psLen) {
    const rnd = new Uint8Array(randomBytes(Math.max(16, psLen - filled + 8)))
    for (let i = 0; i < rnd.length && filled < psLen; i++) {
      if (rnd[i] !== 0) {
        block[2 + filled] = rnd[i]
        filled++
      }
    }
  }
  block[2 + psLen] = 0x00
  block.set(raw, 3 + psLen)
  return rsaModPow1024Hex(block, useLiteKey)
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

