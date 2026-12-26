import type { ContentEntity, MusicTrack, ResourceRef } from '@shiqianjiang/ceru-plugin-sdk'
import { KG_TO_QUALITY, PLUGIN_ID, PROVIDER_ID, QUALITIES, type KgQuality } from '../constants.js'
import { decodeHtmlEntities, resolveKgCoverUrl } from '../crypto/kugouCrypto.js'
import type {
  HubSerializedTrack,
  KgAlbumSummary,
  KgArtistSummary,
  KgPlaylistSummary,
  NormalizedTrackInfo,
} from '../types.js'

const MAX_CACHE_ENTRIES = 3000
const trackMetaCache = new Map<string, NormalizedTrackInfo>()

export function rememberNormalizedTrack(track: NormalizedTrackInfo): NormalizedTrackInfo {
  if (!track.hash) return track
  const key = track.hash.toUpperCase()
  const prev = trackMetaCache.get(key)
  const merged: NormalizedTrackInfo = prev
    ? {
        ...prev,
        ...track,
        mixsongid: track.mixsongid || prev.mixsongid,
        audioId: track.audioId || prev.audioId,
        fileId: track.fileId ?? prev.fileId,
        albumId: track.albumId && track.albumId !== '0' ? track.albumId : prev.albumId,
        albumTitle: track.albumTitle || prev.albumTitle,
        artworkUrl: track.artworkUrl || prev.artworkUrl,
        hqHash: track.hqHash || prev.hqHash,
        sqHash: track.sqHash || prev.sqHash,
        resHash: track.resHash || prev.resHash,
        qualities: track.qualities.length >= prev.qualities.length ? track.qualities : prev.qualities,
        qualitySizes: { ...prev.qualitySizes, ...track.qualitySizes },
        qualityHashes: { ...prev.qualityHashes, ...track.qualityHashes },
      }
    : { ...track, hash: key }

  if (trackMetaCache.has(key)) trackMetaCache.delete(key)
  trackMetaCache.set(key, merged)
  if (trackMetaCache.size > MAX_CACHE_ENTRIES) {
    const oldest = trackMetaCache.keys().next().value
    if (oldest) trackMetaCache.delete(oldest)
  }
  return merged
}

export function getCachedTrackByHash(hashOrId: string): NormalizedTrackInfo | undefined {
  if (!hashOrId) return undefined
  const upper = hashOrId.trim().toUpperCase()
  const direct = trackMetaCache.get(upper)
  if (direct) return direct
  const numeric = Number(hashOrId)
  if (Number.isFinite(numeric) && numeric > 0) {
    for (const item of trackMetaCache.values()) {
      if (item.mixsongid === numeric || item.audioId === numeric) return item
    }
  }
  return undefined
}

function cleanHash(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim().toUpperCase()
  return /^[0-9A-F]{32}$/.test(trimmed) ? trimmed : ''
}

function splitFileNameTitle(rawName: string, fallbackArtist = ''): { title: string; artist: string } {
  const clean = decodeHtmlEntities(rawName).trim()
  if (!clean) return { title: '未知歌曲', artist: fallbackArtist || '未知歌手' }
  const idx = clean.indexOf(' - ')
  if (idx > 0) {
    const left = clean.slice(0, idx).trim()
    const right = clean.slice(idx + 3).trim()
    if (right) {
      return { title: right, artist: fallbackArtist || left }
    }
  }
  return { title: clean, artist: fallbackArtist || '未知歌手' }
}

export function normalizeKgSong(raw: any, opts?: { cloud?: boolean }): NormalizedTrackInfo | null {
  if (!raw || typeof raw !== 'object') return null

  const base = raw.base && typeof raw.base === 'object' ? raw.base : raw
  const audioInfo = raw.audio_info && typeof raw.audio_info === 'object' ? raw.audio_info : raw
  const albumInfo = raw.album_info && typeof raw.album_info === 'object' ? raw.album_info : raw
  const trans =
    raw.trans_param ||
    audioInfo.trans_param ||
    base.trans_param ||
    raw.extra_info?.trans_param ||
    {}

  const hash128 =
    cleanHash(raw.FileHash) ||
    cleanHash(raw.hash) ||
    cleanHash(audioInfo.hash) ||
    cleanHash(audioInfo.hash_128) ||
    cleanHash(raw.hash_128) ||
    cleanHash(trans.ogg_128_hash)

  const hqHash =
    cleanHash(raw.HQFileHash) ||
    cleanHash(audioInfo.hash_320) ||
    cleanHash(raw.hash_320) ||
    cleanHash(raw['320hash']) ||
    cleanHash(trans.ogg_320_hash)

  const sqHash =
    cleanHash(raw.SQFileHash) ||
    cleanHash(audioInfo.hash_flac) ||
    cleanHash(raw.hash_flac) ||
    cleanHash(raw.sqhash)

  const resHash =
    cleanHash(raw.ResFileHash) ||
    cleanHash(audioInfo.hash_high) ||
    cleanHash(raw.hash_high) ||
    cleanHash(audioInfo.hash_super)

  const primaryHash = hash128 || hqHash || sqHash || resHash
  if (!primaryHash) return null

  const qualityHashes: Partial<Record<KgQuality, string>> = {}
  const qualitySizes: Partial<Record<KgQuality, number>> = {}

  const addQ = (q: KgQuality, h: string, size: unknown) => {
    if (!h) return
    qualityHashes[q] = h
    const n = Number(size)
    if (Number.isSafeInteger(n) && n > 0) qualitySizes[q] = n
  }

  addQ(
    '128k',
    hash128 || primaryHash,
    raw.FileSize ?? audioInfo.filesize ?? audioInfo.filesize_128 ?? raw.size ?? trans.ogg_128_filesize,
  )
  if (hqHash) {
    addQ('320k', hqHash, raw.HQFileSize ?? audioInfo.filesize_320 ?? raw['320filesize'] ?? trans.ogg_320_filesize)
  }
  if (sqHash) {
    addQ('flac', sqHash, raw.SQFileSize ?? audioInfo.filesize_flac ?? raw.sqfilesize)
  }
  if (resHash) {
    addQ('hires', resHash, raw.ResFileSize ?? audioInfo.filesize_high ?? audioInfo.filesize_super)
  }

  const relateGoods = Array.isArray(raw.relate_goods) ? raw.relate_goods : []
  for (const g of relateGoods) {
    const gh = cleanHash(g?.hash)
    const gq = KG_TO_QUALITY[String(g?.quality || '').toLowerCase()]
    const levelMap: Record<number, KgQuality> = { 2: '128k', 4: '320k', 5: 'flac', 6: 'hires' }
    const mapped = gq || levelMap[Number(g?.level)]
    if (gh && mapped) {
      addQ(mapped, gh, g?.size ?? g?.info?.filesize)
    }
  }

  const qualities = QUALITIES.filter((q) => Boolean(qualityHashes[q]))
  if (qualities.length === 0) qualities.push('128k')

  const rawArtists: { id: string; name: string }[] = []
  const singerArr = Array.isArray(raw.Singers)
    ? raw.Singers
    : Array.isArray(raw.authors)
      ? raw.authors
      : Array.isArray(base.authors)
        ? base.authors
        : []
  for (const s of singerArr) {
    const name = decodeHtmlEntities(s?.name ?? s?.author_name ?? '').trim()
    const id = String(s?.id ?? s?.author_id ?? '').trim()
    if (name) rawArtists.push({ id: id && id !== '0' ? id : '', name })
  }

  const fallbackSingerStr = decodeHtmlEntities(
    raw.SingerName ?? raw.author_name ?? base.author_name ?? raw.singername ?? '',
  ).trim()

  const explicitSongName = decodeHtmlEntities(
    raw.SongName ?? base.songname ?? raw.songname ?? raw.ori_audio_name ?? '',
  ).trim()
  const rawCombinedName = decodeHtmlEntities(raw.FileName ?? raw.filename ?? raw.name ?? '').trim()

  let title = explicitSongName
  let parsedArtist = fallbackSingerStr
  if (!title && rawCombinedName) {
    const split = splitFileNameTitle(rawCombinedName, fallbackSingerStr)
    title = split.title
    parsedArtist = parsedArtist || split.artist
  }
  if (!title) title = '未知歌曲'

  if (rawArtists.length === 0 && parsedArtist) {
    for (const part of parsedArtist.split(/[、/&,]+/).map((x) => x.trim()).filter(Boolean)) {
      rawArtists.push({ id: '', name: part })
    }
  }
  if (rawArtists.length === 0) {
    rawArtists.push({ id: '', name: '未知歌手' })
  }

  const rawDur = Number(
    (audioInfo.timelength ??
      raw.timelength ??
      raw.timelen ??
      (raw.Duration ? Number(raw.Duration) * 1000 : 0)) ||
      (raw.duration ? (Number(raw.duration) > 10000 ? Number(raw.duration) : Number(raw.duration) * 1000) : 0),
  )
  const durationMs = Number.isFinite(rawDur) && rawDur > 0 ? Math.round(rawDur) : 0

  const artworkUrl =
    resolveKgCoverUrl(
      trans.union_cover ||
        raw.sizable_cover ||
        albumInfo.sizable_cover ||
        raw.Image ||
        raw.img ||
        raw.cover ||
        raw.album_img ||
        singerArr[0]?.sizable_avatar,
      480,
    ) || ''

  const mixsongid =
    Number(
      raw.MixSongID ??
        raw.mixsongid ??
        raw.add_mixsongid ??
        base.album_audio_id ??
        raw.album_audio_id ??
        raw.ID ??
        0,
    ) || 0

  const audioId = Number(raw.Audioid ?? raw.audio_id ?? base.audio_id ?? 0) || 0
  const fileId = Number(raw.fileid ?? 0) || undefined
  const albumIdRaw = String(raw.AlbumID ?? albumInfo.album_id ?? base.album_id ?? raw.album_id ?? '').trim()
  const albumId = albumIdRaw && albumIdRaw !== '0' ? albumIdRaw : ''
  const albumTitle = decodeHtmlEntities(
    raw.AlbumName ?? albumInfo.album_name ?? base.album_name ?? raw.album_name ?? raw.remark ?? '',
  ).trim()

  const payType = Number(raw.PayType ?? raw.pay_type ?? raw.privilege ?? 0) || 0
  const vip = Boolean(!opts?.cloud && (payType === 3 || Number(raw.privilege) >= 10 || Number(raw.fail_process) === 4))

  const subtitle = decodeHtmlEntities(raw.Auxiliary ?? raw.OriSongName ?? '').trim() || undefined

  const normalized: NormalizedTrackInfo = {
    hash: primaryHash,
    ...(hqHash ? { hqHash } : {}),
    ...(sqHash ? { sqHash } : {}),
    ...(resHash ? { resHash } : {}),
    mixsongid,
    audioId,
    ...(fileId ? { fileId } : {}),
    title,
    ...(subtitle ? { subtitle } : {}),
    artists: rawArtists,
    albumId,
    albumTitle,
    durationMs,
    artworkUrl,
    payType,
    vip,
    ...(opts?.cloud ? { cloud: true } : {}),
    qualities,
    qualitySizes,
    qualityHashes,
  }

  return rememberNormalizedTrack(normalized)
}

export function buildProviderTrackRef(
  hash: string,
  options?: { pluginId?: string; accountScoped?: boolean; connectionId?: string },
): ResourceRef & { kind: 'track' } {
  if (options?.accountScoped && options.pluginId) {
    return {
      pluginId: options.pluginId,
      providerId: PROVIDER_ID,
      kind: 'track',
      id: hash.toUpperCase(),
      ...(options.connectionId ? { connectionId: options.connectionId } : {}),
    }
  }
  return {
    scope: 'provider',
    providerId: PROVIDER_ID,
    kind: 'track',
    id: hash.toUpperCase(),
  }
}

export function toSdkTrackItem(
  track: NormalizedTrackInfo,
  options?: { pluginId?: string; accountScoped?: boolean; connectionId?: string },
): MusicTrack {
  const artistNames = track.artists.map((a) => a.name).filter(Boolean)
  const qualities = track.qualities.length > 0 ? [...track.qualities] : ['128k']
  const qualitySizes: Record<string, number> = {}
  for (const q of qualities) {
    const sz = track.qualitySizes[q as KgQuality]
    if (typeof sz === 'number' && Number.isSafeInteger(sz) && sz > 0) {
      qualitySizes[q] = sz
    }
  }

  return {
    ref: buildProviderTrackRef(track.hash, options),
    title: track.title,
    subtitle: artistNames.join('、') || '未知歌手',
    ...(track.durationMs > 0 ? { durationMs: track.durationMs } : {}),
    playable: true,
    capabilities: ['music.resolve@1', 'music.lyrics@1'],
    metadata: {
      hash: track.hash,
      ...(track.durationMs > 0 ? { durationMs: track.durationMs } : {}),
      artists: artistNames,
      ...(track.albumTitle || track.albumId
        ? {
            album: {
              ...(track.albumId ? { id: track.albumId } : {}),
              title: track.albumTitle || track.title,
            },
          }
        : {}),
      ...(track.artworkUrl ? { artworkUrl: track.artworkUrl } : {}),
      qualities,
      ...(Object.keys(qualitySizes).length > 0 ? { qualitySizes } : {}),
    },
  }
}

export function toCategoryEntity(
  categoryId: string,
  title: string,
  group: string,
  hot = false,
): ContentEntity {
  return {
    ref: {
      pluginId: PLUGIN_ID,
      providerId: PROVIDER_ID,
      kind: 'playlist-category',
      id: categoryId,
    },
    title,
    subtitle: group,
    capabilities: [],
    extensions: {
      group,
      hot,
    },
  }
}

export function toHubTrack(track: NormalizedTrackInfo): HubSerializedTrack {
  const artistNames = track.artists.map((a) => a.name).filter(Boolean)
  return {
    id: track.hash,
    hash: track.hash,
    mixsongid: track.mixsongid,
    ...(track.fileId ? { fileId: track.fileId } : {}),
    title: track.title,
    artist: artistNames.join('、') || '未知歌手',
    artists: track.artists.map((a) => ({ mid: a.id || a.name, name: a.name })),
    albumTitle: track.albumTitle || '',
    albumMid: track.albumId || '',
    durationMs: track.durationMs,
    artworkUrl: track.artworkUrl || '',
    vip: track.vip,
    ...(track.cloud ? { cloud: true } : {}),
    qualities: [...track.qualities],
    ...(track.playCount ? { playCount: track.playCount } : {}),
    ref: buildProviderTrackRef(track.hash),
  }
}

export function normalizeKgPlaylist(raw: any, currentUserId?: string): KgPlaylistSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const gid = String(
    raw.global_collection_id ||
      raw.gid ||
      raw.list_create_gid ||
      (raw.specialid ? `special_${raw.specialid}` : raw.listid ? `list_${raw.listid}` : ''),
  ).trim()
  if (!gid) return null

  const name = decodeHtmlEntities(
    raw.specialname || raw.name || raw.listname || raw.title || '未命名歌单',
  ).trim()
  const author = decodeHtmlEntities(
    raw.nickname || raw.create_username || raw.list_create_username || raw.username || '酷狗用户',
  ).trim()
  const creatorId = String(raw.list_create_userid ?? raw.suid ?? raw.userid ?? '').trim()
  const artworkUrl = resolveKgCoverUrl(
    raw.flexible_cover || raw.pic || raw.img || raw.imgurl || raw.cover || raw.union_cover,
    480,
  )
  const description = decodeHtmlEntities(raw.intro || raw.description || '').trim()
  const trackCount = Math.max(0, Number(raw.count ?? raw.song_count ?? raw.songcount ?? 0) || 0)
  const playCount = Number(raw.play_count ?? raw.total_play_count ?? raw.playcount ?? 0) || undefined
  const listid = Number(raw.listid ?? 0) || undefined
  const specialid = Number(raw.specialid ?? 0) || undefined
  const isFavorite = name === '我喜欢' || listid === 2 || Number(raw.sort) === -1
  const owned = Boolean(
    isFavorite ||
      (currentUserId && creatorId && creatorId === String(currentUserId)) ||
      (listid && (!raw.list_create_userid || String(raw.list_create_userid) === String(currentUserId || raw.userid))),
  )
  const tags: string[] = Array.isArray(raw.tags)
    ? raw.tags.map((t: any) => decodeHtmlEntities(t?.tag_name ?? t ?? '')).filter(Boolean)
    : typeof raw.tags === 'string' && raw.tags
      ? raw.tags.split(',').map((t: string) => decodeHtmlEntities(t).trim()).filter(Boolean)
      : []

  return {
    id: gid,
    globalCollectionId: gid,
    ...(listid ? { listid } : {}),
    ...(specialid ? { specialid } : {}),
    name,
    subtitle: author,
    author,
    ...(creatorId ? { creatorId } : {}),
    artworkUrl,
    description,
    trackCount,
    ...(playCount ? { playCount } : {}),
    owned,
    isFavorite,
    ...(tags.length > 0 ? { tags } : {}),
  }
}

export function normalizeKgArtist(raw: any): KgArtistSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.author_id ?? raw.AuthorId ?? raw.singerid ?? raw.id ?? '').trim()
  const name = decodeHtmlEntities(raw.author_name ?? raw.AuthorName ?? raw.singername ?? raw.name ?? '').trim()
  if (!id || !name) return null
  const longIntro = Array.isArray(raw.long_intro)
    ? raw.long_intro.map((s: any) => decodeHtmlEntities(s?.content ?? '')).filter(Boolean).join('\n\n')
    : decodeHtmlEntities(raw.intro ?? '')
  return {
    id,
    name,
    avatarUrl: resolveKgCoverUrl(raw.sizable_avatar || raw.Avatar || raw.imgurl || raw.avatar, 480),
    albumCount: Number(raw.album_count ?? raw.AlbumCount ?? 0) || undefined,
    songCount: Number(raw.song_count ?? raw.AudioCount ?? 0) || undefined,
    mvCount: Number(raw.mv_count ?? raw.VideoCount ?? 0) || undefined,
    fansCount: Number(raw.fansnums ?? 0) || undefined,
    description: longIntro || undefined,
  }
}

export function normalizeKgAlbum(raw: any): KgAlbumSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.album_id ?? raw.albumid ?? raw.id ?? '').trim()
  const title = decodeHtmlEntities(raw.album_name ?? raw.albumname ?? raw.title ?? '').trim()
  if (!id || !title) return null
  return {
    id,
    title,
    artistName: decodeHtmlEntities(raw.author_name ?? raw.singername ?? raw.authors?.[0]?.author_name ?? '未知歌手').trim(),
    artistId: String(raw.author_id ?? raw.authors?.[0]?.author_id ?? '').trim() || undefined,
    artworkUrl: resolveKgCoverUrl(raw.sizable_cover || raw.img || raw.imgurl || raw.union_cover, 480),
    releaseDate: String(raw.publish_date ?? raw.publishtime ?? '').slice(0, 10) || undefined,
    songCount: Number(raw.songcount ?? raw.audio_count ?? 0) || undefined,
    company: decodeHtmlEntities(raw.company ?? '').trim() || undefined,
    description: decodeHtmlEntities(raw.intro ?? '').trim() || undefined,
  }
}
