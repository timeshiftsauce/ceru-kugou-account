import type { CrLyric, LyricLine, LyricWord, ResourceRef } from '@shiqianjiang/ceru-plugin-sdk'
import { unzlibSync } from 'fflate'
import { PROVIDER_ID } from '../constants.js'
import { base64ToBytes, bytesToUtf8, decodeHtmlEntities } from './kugouCrypto.js'

const KRC_XOR_KEY = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105] as const

const DEFAULT_LYRIC_TRACK_REF: ResourceRef = {
  scope: 'provider',
  providerId: PROVIDER_ID,
  kind: 'track',
  id: 'unknown',
}

export interface KrcParseOptions {
  enableWordTiming?: boolean
  enableTranslation?: boolean
  enableRomanization?: boolean
}

export function createEmptyCrLyric(track: ResourceRef = DEFAULT_LYRIC_TRACK_REF): CrLyric {
  return {
    format: 'crlyric',
    version: 1,
    track,
    offsetMs: 0,
    lines: [],
  }
}

/**
 * Decrypts raw KuGou `.krc` binary bytes (`krc1` 4-byte magic + 16-byte XOR + zlib stream)
 * or Base64-encoded KRC payload into UTF-8 KRC text.
 */
export function decryptKrcContent(input: string | Uint8Array): string {
  let bytes: Uint8Array
  if (input instanceof Uint8Array) {
    bytes = input
  } else {
    const trimmed = input.trim()
    if (!trimmed) return ''
    if (trimmed.startsWith('[') || trimmed.startsWith('\uFEFF[')) {
      return trimmed.replace(/^\uFEFF/, '')
    }
    try {
      bytes = base64ToBytes(trimmed)
    } catch {
      return trimmed
    }
  }

  if (bytes.length <= 4) return ''
  const hasKrcHeader =
    bytes[0] === 0x6b && bytes[1] === 0x72 && bytes[2] === 0x63 && (bytes[3] === 0x31 || bytes[3] === 0x30)

  if (!hasKrcHeader) {
    const plainCandidate = bytesToUtf8(bytes).replace(/^\uFEFF/, '')
    if (plainCandidate.includes('[')) return plainCandidate
  }

  const body = new Uint8Array(bytes.length - 4)
  for (let i = 0; i < body.length; i++) {
    body[i] = bytes[i + 4] ^ KRC_XOR_KEY[i % KRC_XOR_KEY.length]
  }
  const inflated = unzlibSync(body)
  return bytesToUtf8(inflated).replace(/^\uFEFF/, '')
}

interface KrcLanguageData {
  romaByLine: string[][]
  transByLine: string[]
}

function parseKrcLanguageTag(krcText: string): KrcLanguageData {
  const romaByLine: string[][] = []
  const transByLine: string[] = []
  const match = krcText.match(/\[language:([^\]]+)\]/)
  if (!match?.[1]) return { romaByLine, transByLine }

  try {
    const jsonStr = bytesToUtf8(base64ToBytes(match[1].trim()))
    const parsed = JSON.parse(jsonStr)
    const contentList = Array.isArray(parsed?.content) ? parsed.content : []
    for (const block of contentList) {
      const rows = Array.isArray(block?.lyricContent) ? block.lyricContent : []
      if (Number(block?.type) === 0) {
        for (let i = 0; i < rows.length; i++) {
          const row = Array.isArray(rows[i]) ? rows[i].map((w: unknown) => String(w ?? '')) : []
          romaByLine[i] = row
        }
      } else if (Number(block?.type) === 1) {
        for (let i = 0; i < rows.length; i++) {
          const row = Array.isArray(rows[i])
            ? rows[i].map((w: unknown) => String(w ?? '')).join('').trim()
            : String(rows[i] ?? '').trim()
          transByLine[i] = row
        }
      }
    }
  } catch {
    // Ignore malformed language payload
  }
  return { romaByLine, transByLine }
}

/**
 * Parses decrypted KRC text (`[startMs,durMs]<wordOffsetMs,wordDurMs,0>word...` + `[language:...]`)
 * or standard `[mm:ss.xx]` LRC text into a normalized CeruMusic `CrLyric` v1 document.
 */
export function parseKrcToDocument(
  rawText: string,
  options: KrcParseOptions = {},
  track: ResourceRef = DEFAULT_LYRIC_TRACK_REF,
): CrLyric {
  const enableWordTiming = options.enableWordTiming !== false
  const enableTranslation = options.enableTranslation !== false
  const enableRomanization = options.enableRomanization !== false

  const cleaned = rawText.replace(/^\uFEFF/, '').trim()
  if (!cleaned) {
    return createEmptyCrLyric(track)
  }

  const { romaByLine, transByLine } = parseKrcLanguageTag(cleaned)
  const rawLines = cleaned.split(/\r?\n/)

  let offsetMs = 0
  const krcLines: LyricLine[] = []
  let timedLineIndex = 0

  const krcLineRe = /^\[(\d+),(\d+)\](.*)$/
  const wordTokenRe = /<(\d+),(\d+),\d+>([^<]*)/g

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue

    const offsetMatch = trimmed.match(/^\[offset:([+-]?\d+)\]$/i)
    if (offsetMatch) {
      offsetMs = Number.parseInt(offsetMatch[1], 10) || 0
      continue
    }

    const m = trimmed.match(krcLineRe)
    if (!m) continue

    const lineIndex = timedLineIndex++
    const lineStartMs = Math.max(0, Number.parseInt(m[1], 10) - offsetMs)
    const lineDurMs = Math.max(0, Number.parseInt(m[2], 10))
    const lineEndMs = lineStartMs + lineDurMs
    const rest = m[3] || ''

    const romaTokens = enableRomanization ? romaByLine[lineIndex] || [] : []
    const rawTranslation = enableTranslation ? decodeHtmlEntities(transByLine[lineIndex] || '').trim() : ''
    const translation = rawTranslation && rawTranslation !== '//' ? rawTranslation : undefined

    const words: LyricWord[] = []
    let plainBuilder = ''
    let wordIdx = 0
    wordTokenRe.lastIndex = 0
    let wm: RegExpExecArray | null
    while ((wm = wordTokenRe.exec(rest)) !== null) {
      const wOffset = Number.parseInt(wm[1], 10) || 0
      const wDur = Number.parseInt(wm[2], 10) || 0
      const wText = decodeHtmlEntities(wm[3] || '')
      const wRomaRaw = romaTokens[wordIdx] ? String(romaTokens[wordIdx]) : ''
      wordIdx++
      plainBuilder += wText
      if (enableWordTiming && wText.length > 0) {
        const wStart = lineStartMs + wOffset
        const wEnd = Math.max(wStart, wStart + wDur)
        words.push({
          startTimeMs: wStart,
          endTimeMs: wEnd,
          text: wText,
          ...(wRomaRaw.trim() ? { romanization: wRomaRaw } : {}),
        })
      }
    }

    const lineText = (plainBuilder || decodeHtmlEntities(rest.replace(/<\d+,\d+,\d+>/g, ''))).trim()
    if (!lineText) continue

    const lineRoma =
      enableRomanization && romaTokens.length > 0
        ? romaTokens.join('').replace(/\s+/g, ' ').trim()
        : undefined

    krcLines.push({
      startTimeMs: lineStartMs,
      ...(lineEndMs > lineStartMs ? { endTimeMs: lineEndMs } : {}),
      text: lineText,
      ...(translation ? { translation } : {}),
      ...(lineRoma ? { romanization: lineRoma } : {}),
      ...(enableWordTiming && words.length > 0 ? { words } : {}),
    })
  }

  if (krcLines.length > 0) {
    krcLines.sort((a, b) => a.startTimeMs - b.startTimeMs)
    return {
      format: 'crlyric',
      version: 1,
      track,
      offsetMs: 0,
      lines: krcLines,
    }
  }

  return parsePlainLrcToDocument(cleaned, track)
}

export function parsePlainLrcToDocument(
  lrcText: string,
  track: ResourceRef = DEFAULT_LYRIC_TRACK_REF,
): CrLyric {
  const lines: LyricLine[] = []
  let offsetMs = 0
  const rawLines = lrcText.replace(/^\uFEFF/, '').split(/\r?\n/)
  const timeTagRe = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const offsetMatch = trimmed.match(/^\[offset:([+-]?\d+)\]$/i)
    if (offsetMatch) {
      offsetMs = Number.parseInt(offsetMatch[1], 10) || 0
      continue
    }

    timeTagRe.lastIndex = 0
    const timestamps: number[] = []
    let m: RegExpExecArray | null
    let lastIdx = 0
    while ((m = timeTagRe.exec(trimmed)) !== null) {
      const min = Number.parseInt(m[1], 10) || 0
      const sec = Number.parseInt(m[2], 10) || 0
      const fracStr = m[3] || '0'
      const fracMs =
        fracStr.length === 1
          ? Number.parseInt(fracStr, 10) * 100
          : fracStr.length === 2
            ? Number.parseInt(fracStr, 10) * 10
            : Number.parseInt(fracStr.slice(0, 3), 10)
      timestamps.push(Math.max(0, min * 60_000 + sec * 1000 + fracMs - offsetMs))
      lastIdx = timeTagRe.lastIndex
    }
    if (timestamps.length === 0) continue
    const text = decodeHtmlEntities(trimmed.slice(lastIdx)).trim()
    if (!text) continue
    for (const startTimeMs of timestamps) {
      lines.push({ startTimeMs, text })
    }
  }

  lines.sort((a, b) => a.startTimeMs - b.startTimeMs)
  for (let i = 0; i < lines.length - 1; i++) {
    if (lines[i + 1].startTimeMs > lines[i].startTimeMs) {
      lines[i].endTimeMs = lines[i + 1].startTimeMs
    }
  }

  return {
    format: 'crlyric',
    version: 1,
    track,
    offsetMs: 0,
    lines,
  }
}

export function exportDocumentToLrc(doc: CrLyric): string {
  const out: string[] = []
  for (const line of doc.lines || []) {
    const totalCs = Math.max(0, Math.round((line.startTimeMs || 0) / 10))
    const mm = String(Math.floor(totalCs / 6000)).padStart(2, '0')
    const ss = String(Math.floor((totalCs % 6000) / 100)).padStart(2, '0')
    const cs = String(totalCs % 100).padStart(2, '0')
    out.push(`[${mm}:${ss}.${cs}]${line.text}`)
    if (line.translation) {
      out.push(`[${mm}:${ss}.${cs}]${line.translation}`)
    }
  }
  return out.join('\n')
}
