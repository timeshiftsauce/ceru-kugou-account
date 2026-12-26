import type { CredentialRef, ResourceRef } from '@shiqianjiang/ceru-plugin-sdk'
import type { KgQuality } from './constants.js'

export interface PluginRuntimeSettings {
  syncLikeOnHeart: boolean
  syncListeningHistory: boolean
  allowTrialFallback: boolean
  preferCloudDrive: boolean
  enableKrcWordTiming: boolean
  enableTranslation: boolean
  enableRomanization: boolean
}

export interface KgDeviceIdentity {
  guid: string
  mid: string
  dfid: string
  dev: string
  mac: string
  registeredAt: number
  dfidVerified?: boolean
}

export interface KgSessionRecord {
  connectionId?: string
  boundPlatformId?: string
  userid: string
  token: string
  t1?: string
  vipType: number
  vipToken?: string
  nickname?: string
  avatarUrl?: string
  vipLevel?: 'FREE' | 'VIP' | 'SVIP'
  vipLabel?: string
  vipExpireAt?: number
  loginType: 'qr' | 'wx' | 'cookie'
  tokenCreatedAt: number
  lastRefreshAt?: number
  lastVerifiedAt?: number
  cookieOverridden?: boolean
  authExpired?: boolean
  updatedAt: number
}

export interface AuthExpiryNotice {
  connectionId?: string
  credential?: CredentialRef | null
  userid?: string
  nickname?: string
  reason: string
  upstreamCode?: number
}

export interface KgScrobbleStatus {
  enabled: boolean
  sessionReportedCount: number
  sessionReportedSeconds: number
  serverBaseDurationSec?: number
  serverGradeLevel?: number
  lastTrackTitle?: string
  lastTrackSeconds?: number
  lastReportedAt?: number
  lastError?: string
}

export interface NormalizedTrackInfo {
  hash: string
  hqHash?: string
  sqHash?: string
  resHash?: string
  superHash?: string
  mixsongid: number
  audioId: number
  fileId?: number
  title: string
  subtitle?: string
  artists: { id: string; name: string }[]
  albumId: string
  albumTitle: string
  durationMs: number
  artworkUrl: string
  payType: number
  vip: boolean
  cloud?: boolean
  qualities: KgQuality[]
  qualitySizes: Partial<Record<KgQuality, number>>
  qualityHashes?: Partial<Record<KgQuality, string>>
  privilegeEnriched?: boolean
  playCount?: number
}

export interface KgPlaylistSummary {
  id: string
  globalCollectionId: string
  listid?: number
  specialid?: number
  name: string
  subtitle?: string
  author: string
  creatorId?: string
  artworkUrl: string
  description: string
  trackCount: number
  playCount?: number
  owned?: boolean
  isFavorite?: boolean
  tags?: string[]
}

export interface KgArtistSummary {
  id: string
  name: string
  alias?: string
  avatarUrl: string
  albumCount?: number
  songCount?: number
  mvCount?: number
  fansCount?: number
  description?: string
}

export interface KgAlbumSummary {
  id: string
  title: string
  artistName: string
  artistId?: string
  artworkUrl: string
  releaseDate?: string
  songCount?: number
  company?: string
  description?: string
}

export interface HostReplyItem {
  id: string
  userId: string
  userName: string
  avatar: string
  text: string
}

export interface HostCommentItem {
  id: string
  userId: string
  userName: string
  avatar: string
  timeStr: string
  text: string
  images: string[]
  likedCount: number
  reply: HostReplyItem[]
}

export interface HostCommentPage {
  source: string
  comments: HostCommentItem[]
  total: number
  page: number
  limit: number
  maxPage: number
}

export interface RadioSnapshot {
  active: boolean
  mode: 'fm' | 'ai' | 'current'
  batchCount: number
  totalAppended: number
  seedTitle?: string
  currentTrackId?: string
  canRestore: boolean
}

export interface LoginModalCustomState {
  channel: 'kg' | 'wx' | 'cookie'
  qrImage: string
  status: 'loading' | 'waiting' | 'scanned' | 'expired' | 'confirmed' | 'error'
  message: string
  expiresAt: number
  standaloneRelogin?: boolean
  reason?: string
}

export interface HubSerializedTrack {
  id: string
  hash: string
  mixsongid: number
  fileId?: number
  title: string
  artist: string
  artists: { mid: string; name: string }[]
  albumTitle: string
  albumMid: string
  durationMs: number
  artworkUrl: string
  vip: boolean
  cloud?: boolean
  qualities: string[]
  playCount?: number
  ref: ResourceRef
}

export interface KgCloudDriveState {
  count: number
  sizeBytes: number
  maxSizeBytes: number
  hasMore: boolean
  tracks: HubSerializedTrack[]
}

export interface KgListeningChartBar {
  label: string
  value: number
}

export interface KgListeningReportState {
  loaded: boolean
  loading?: boolean
  updatedAt: number
  level: number
  totalMinutes: number
  nextLevelMinutes: number
  progress: number
  todayMinutes: number
  listenSongs: number
  playlistCount: number
  topArtistName?: string
  topArtistCover?: string
  bars: KgListeningChartBar[]
  recentTracks: HubSerializedTrack[]
  rankTracks: HubSerializedTrack[]
}

export interface HubViewState {
  signedIn: boolean
  authExpired?: boolean
  authExpiredAccountName?: string
  account?: {
    userid: string
    nickname: string
    avatarUrl: string
    vipLevel: 'FREE' | 'VIP' | 'SVIP'
    vipLabel: string
    vipExpireAt?: number
    loginType: 'qr' | 'wx' | 'cookie'
  }
  radio: RadioSnapshot
  settings: PluginRuntimeSettings
  scrobbleStatus: KgScrobbleStatus
  listeningReport?: KgListeningReportState
  cloudSummary?: {
    count: number
    sizeBytes: number
    maxSizeBytes: number
  }
  currentPlaying?: {
    trackId: string
    title: string
    artistName: string
    artistId?: string
    albumTitle?: string
    albumId?: string
    artworkUrl?: string
  }
  activeTab: 'library' | 'report' | 'explore' | 'settings'
  openSeq?: number
  artistDetail?: {
    artist: KgArtistSummary
    topTracks: HubSerializedTrack[]
    albums: KgAlbumSummary[]
  }
  albumDetail?: {
    album: KgAlbumSummary
    tracks: HubSerializedTrack[]
  }
  searchResults?: {
    keyword: string
    artists: KgArtistSummary[]
    albums: KgAlbumSummary[]
  }
  kgPlaylists: KgPlaylistSummary[]
  localPlaylists: { id: string; name: string; trackCount: number; location: 'local' | 'cloud' }[]
  pendingExploreTarget?:
    | {
        kind: 'artist'
        mid: string
        name?: string
        avatarUrl?: string
        seq?: number
      }
    | {
        kind: 'album'
        mid: string
        title?: string
        artistName?: string
        artistMid?: string
        artworkUrl?: string
        releaseDate?: string
        seq?: number
      }
  busyMessage?: string
  lastSyncSummary?: string
}

export interface DiscoverSerializedPlaylist {
  id: string
  title: string
  subtitle: string
  author?: string
  description?: string
  artworkUrl: string
  trackCount?: number
  playCount?: number
  ref: ResourceRef
}

export interface DiscoverViewState {
  loaded: boolean
  signedIn: boolean
  authExpired?: boolean
  authExpiredAccountName?: string
  nickname?: string
  vipLevel?: 'FREE' | 'VIP' | 'SVIP'
  radio: RadioSnapshot
  dailyTracks: HubSerializedTrack[]
  radarTracks: HubSerializedTrack[]
  newSongsAreaId: number
  newSongs: HubSerializedTrack[]
  playlists: DiscoverSerializedPlaylist[]
  hotKeywords: { keyword: string; reason?: string }[]
  updatedAt: number
}

export interface SettingsViewState {
  signedIn: boolean
  authExpired?: boolean
  accountName?: string
  settings: PluginRuntimeSettings
  scrobbleStatus: KgScrobbleStatus
}
