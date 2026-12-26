<script setup lang="ts">
import '../styles/apple-shadcn.css'
import { computed, markRaw, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useAction, useView, useViewState } from '@shiqianjiang/ceru-plugin-sdk/vue'
import type { JsonObject } from '@shiqianjiang/ceru-plugin-sdk'
import {
  ArrowLeft,
  CalendarCheck2,
  ChevronRight,
  Cloud,
  Copy,
  Disc3,
  Download,
  ExternalLink,
  Heart,
  Loader2,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  Upload,
  UserRound,
} from 'lucide-vue-next'
import type {
  HubSerializedTrack,
  HubViewState,
  KgAlbumSummary,
  KgArtistSummary,
  KgCloudDriveState,
  KgPlaylistSummary,
  PluginRuntimeSettings,
} from '../types.js'
import { toCompactTrackRef, toPlainJson } from '../utils/plain.js'
import UiTabs from '../components/ui/UiTabs.vue'
import UiButton from '../components/ui/UiButton.vue'
import UiSwitch from '../components/ui/UiSwitch.vue'
import UiModal from '../components/ui/UiModal.vue'
import UiContextMenu, {
  type UiContextMenuHeader,
  type UiContextMenuItem,
} from '../components/ui/UiContextMenu.vue'
import ArtworkCard from '../components/ui/ArtworkCard.vue'
import TrackRow from '../components/ui/TrackRow.vue'
import TrackListSkeleton from '../components/ui/TrackListSkeleton.vue'

interface LibraryPlaylistDetail {
  id: string
  listid?: number
  title: string
  cover: string
  author: string
  description: string
  trackCount: number
  owned?: boolean
  isFavorite?: boolean
  tracks: HubSerializedTrack[]
  page: number
  hasMore: boolean
  loading: boolean
  loadingMore: boolean
}

interface CloudDetailView {
  count: number
  sizeBytes: number
  maxSizeBytes: number
  tracks: HubSerializedTrack[]
  page: number
  hasMore: boolean
  loading: boolean
  loadingMore: boolean
}

interface ClientArtistView {
  artist: KgArtistSummary
  topTracks: HubSerializedTrack[]
  albums: KgAlbumSummary[]
  loading: boolean
}

interface ClientAlbumView {
  album: KgAlbumSummary
  tracks: HubSerializedTrack[]
  loading: boolean
}

const CURATED_ARTISTS: { name: string; id: string; tag: string }[] = [
  { name: '周杰伦', id: '3520', tag: '华语流行' },
  { name: '陈奕迅', id: '420', tag: '粤语经典' },
  { name: '林俊杰', id: '1574', tag: '唱作金曲' },
  { name: '邓紫棋', id: '3346', tag: '实力唱作' },
  { name: '周深', id: '169967', tag: '空灵天籁' },
  { name: '薛之谦', id: '3060', tag: '深情情歌' },
  { name: '王菲', id: '618', tag: '时代天后' },
  { name: '毛不易', id: '722869', tag: '叙事民谣' },
]

const theme = useView().theme
const isIsolatedFrame = typeof window !== 'undefined' && window.self !== window.top
const state = useViewState<HubViewState & JsonObject>()

const loadHubState = useAction<{ activeTab?: string; force?: boolean }>('hub.state')
const pollHubAction = useAction<{ activeTab?: string }>('hub.poll')
const refreshLibraryAction = useAction('library.refresh')
const syncFavoritesAction = useAction<{ removeStale?: boolean }, { added: number; removed: number; totalKgLikes: number }>(
  'library.syncFavorites',
)
const refreshReportAction = useAction('hub.refreshReport')
const claimYouthVipAction = useAction<JsonObject | null, { message: string }>('hub.claimYouthVip')
const fetchPlaylistTracksAction = useAction<
  { id: string; listid?: number; page: number; pagesize?: number },
  JsonObject
>('hub.fetchPlaylistTracks')
const fetchCloudTracksAction = useAction<{ page: number; pagesize?: number }, JsonObject>(
  'hub.fetchCloudTracks',
)
const prefetchPlaylistAction = useAction<{ id: string; listid?: number }>('playlist.prefetch')
const playPlaylistAction = useAction<{ id: string; listid?: number }>('playlist.play')
const playTracksAction = useAction<{ refs: any[]; ref?: any }>('hub.playTracks')
const likeKgTrackAction = useAction<
  { hash: string; liked?: boolean; title?: string; artist?: string },
  { ok: boolean; liked: boolean; message: string }
>('track.likeKg')
const startRadioAction = useAction<{ mode: 'fm' | 'ai' | 'current'; seedTrack?: any }>('radio.start')
const stopRadioAction = useAction<{ restore: boolean }>('radio.stop')
const fetchArtistDetailAction = useAction<{ idOrKeyword: string }, JsonObject>('hub.fetchArtistDetail')
const fetchAlbumDetailAction = useAction<{ albumId: string }, JsonObject>('hub.fetchAlbumDetail')
const searchArtistsAlbumsAction = useAction<{ keyword: string }>('hub.searchArtistsAlbums')
const pullPlaylistToLocalAction = useAction<
  { playlistId: string; name?: string },
  { name: string; importedCount: number }
>('hub.pullPlaylistToLocal')
const pushLocalToKgAction = useAction<
  { localPlaylistId: string; targetListId: number },
  { pushedCount: number; skippedCount: number }
>('hub.pushLocalToKg')
const createKgPlaylistAction = useAction<{ name: string }>('hub.createKgPlaylist')
const deleteKgPlaylistAction = useAction<{ listid: number }>('hub.deleteKgPlaylist')
const updateSettingsAction = useAction<Partial<PluginRuntimeSettings>>('hub.updateSettings')
const toastAction = useAction<{ level?: 'info' | 'success' | 'warning' | 'error'; message: string }>(
  'ui.toast',
)
const openReloginAction = useAction('auth.openRelogin')

const hubTabs = [
  { value: 'library', label: '我的曲库' },
  { value: 'report', label: '听歌报告' },
  { value: 'explore', label: '歌手与专辑' },
  { value: 'settings', label: '偏好设置' },
]

const currentTab = ref<'library' | 'report' | 'explore' | 'settings'>('library')
const reportListMode = ref<'recent' | 'rank'>('recent')
const searchKeyword = ref('')
const busyTask = ref(false)
const vipClaimBusy = ref(false)
const reloginBusy = ref(false)

// Sub-page stack & scroll memory
const viewportRef = ref<HTMLElement | null>(null)
const savedParentScrollTop = ref(0)
const pendingRestoreScrollTop = ref<number | null>(null)
const playlistDetail = ref<LibraryPlaylistDetail | null>(null)
const cloudDetail = ref<CloudDetailView | null>(null)
const artistDetail = ref<ClientArtistView | null>(null)
const albumDetail = ref<ClientAlbumView | null>(null)

// Infinite scroll sentinel
const infiniteSentinelRef = ref<HTMLElement | null>(null)
let infiniteObserver: IntersectionObserver | null = null
let foregroundPollTimer: ReturnType<typeof setInterval> | null = null

// Modals
const createModalOpen = ref(false)
const newPlaylistName = ref('')
const pushModalOpen = ref(false)
const selectedLocalPlaylistId = ref('')
const selectedTargetKgListId = ref(0)

// Context menu
const ctxMenuOpen = ref(false)
const ctxMenuX = ref(0)
const ctxMenuY = ref(0)
const ctxMenuHeader = ref<UiContextMenuHeader | undefined>(undefined)
const ctxMenuItems = ref<UiContextMenuItem[]>([])
let ctxMenuActions: Record<string, () => void> = {}

function handleCtxMenuSelect(id: string) {
  ctxMenuActions[id]?.()
}

function notify(level: 'info' | 'success' | 'warning' | 'error', rawMsg: unknown) {
  const message = (rawMsg instanceof Error ? rawMsg.message : String(rawMsg || '')).trim()
  if (!message) return
  if (/^未开启「.+?」权限/.test(message) || /登录已过期且自动续期失败/.test(message)) return
  void toastAction({ level, message }).catch(() => {})
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 MB'
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`
}

function getScrollHost(): HTMLElement | Window {
  const el = viewportRef.value
  if (el) {
    let cur: HTMLElement | null = el
    while (cur) {
      const style = window.getComputedStyle(cur)
      if (/(auto|scroll)/.test(style.overflowY) && cur.scrollHeight > cur.clientHeight + 4) {
        return cur
      }
      cur = cur.parentElement
    }
  }
  return window
}

function readScrollTop(): number {
  const host = getScrollHost()
  return host === window ? window.scrollY || document.documentElement.scrollTop || 0 : (host as HTMLElement).scrollTop
}

function writeScrollTop(top: number) {
  const host = getScrollHost()
  if (host === window) {
    window.scrollTo({ top, behavior: 'instant' as ScrollBehavior })
  } else {
    ;(host as HTMLElement).scrollTop = top
  }
}

const isSubPageOpen = computed(() =>
  Boolean(playlistDetail.value || cloudDetail.value || artistDetail.value || albumDetail.value),
)

function pushSubPageSetup() {
  if (!isSubPageOpen.value) {
    savedParentScrollTop.value = readScrollTop()
  }
  pendingRestoreScrollTop.value = null
  void nextTick(() => writeScrollTop(0))
}

function closeAllSubPages() {
  playlistDetail.value = null
  cloudDetail.value = null
  artistDetail.value = null
  albumDetail.value = null
  pendingRestoreScrollTop.value = savedParentScrollTop.value
}

function onViewTransitionBeforeEnter() {
  if (pendingRestoreScrollTop.value !== null) {
    const target = pendingRestoreScrollTop.value
    pendingRestoreScrollTop.value = null
    void nextTick(() => writeScrollTop(target))
  }
}

async function runTask(fn: () => Promise<void>, successToast?: string) {
  if (busyTask.value) return
  busyTask.value = true
  try {
    await fn()
    if (successToast) notify('success', successToast)
  } catch (err) {
    notify('error', err)
  } finally {
    busyTask.value = false
  }
}

async function handleSelectTab(val: string) {
  const tab = (['library', 'report', 'explore', 'settings'].includes(val) ? val : 'library') as
    | 'library'
    | 'report'
    | 'explore'
    | 'settings'
  closeAllSubPages()
  currentTab.value = tab
  void loadHubState({ activeTab: tab }).catch(() => {})
}

async function handleOpenRelogin() {
  if (reloginBusy.value) return
  reloginBusy.value = true
  try {
    await openReloginAction()
  } catch (err) {
    notify('error', err)
  } finally {
    reloginBusy.value = false
  }
}

async function handleClaimYouthVip() {
  if (vipClaimBusy.value) return
  vipClaimBusy.value = true
  try {
    const res = await claimYouthVipAction(null)
    notify('success', res?.message || '已提交酷狗概念版畅听 VIP 签到')
  } catch (err) {
    notify('error', err)
  } finally {
    vipClaimBusy.value = false
  }
}

// 0ms Playlist Detail + Infinite Scroll
async function openPlaylistDetailView(pl: KgPlaylistSummary) {
  pushSubPageSetup()
  playlistDetail.value = {
    id: pl.id,
    listid: pl.listid,
    title: pl.name,
    cover: pl.artworkUrl,
    author: pl.author,
    description: pl.description,
    trackCount: pl.trackCount,
    owned: pl.owned,
    isFavorite: pl.isFavorite,
    tracks: [],
    page: 1,
    hasMore: false,
    loading: true,
    loadingMore: false,
  }

  try {
    const res = (await fetchPlaylistTracksAction({
      id: pl.id,
      listid: pl.listid,
      page: 1,
      pagesize: 60,
    })) as unknown as { tracks: HubSerializedTrack[]; total: number; hasMore: boolean }
    if (playlistDetail.value?.id === pl.id) {
      playlistDetail.value.tracks = res.tracks || []
      playlistDetail.value.trackCount = res.total || pl.trackCount || res.tracks.length
      playlistDetail.value.hasMore = Boolean(res.hasMore)
      playlistDetail.value.loading = false
      void nextTick(() => attachInfiniteObserver())
    }
  } catch (err) {
    if (playlistDetail.value?.id === pl.id) {
      playlistDetail.value.loading = false
    }
    notify('error', err)
  }
}

async function loadMorePlaylistTracks() {
  const cur = playlistDetail.value
  if (!cur || cur.loading || cur.loadingMore || !cur.hasMore) return
  cur.loadingMore = true
  const nextPage = cur.page + 1
  try {
    const res = (await fetchPlaylistTracksAction({
      id: cur.id,
      listid: cur.listid,
      page: nextPage,
      pagesize: 60,
    })) as unknown as { tracks: HubSerializedTrack[]; total: number; hasMore: boolean }
    if (playlistDetail.value?.id === cur.id) {
      const seen = new Set(cur.tracks.map((t) => t.id))
      for (const t of res.tracks || []) {
        if (!seen.has(t.id)) {
          seen.add(t.id)
          cur.tracks.push(t)
        }
      }
      cur.page = nextPage
      cur.hasMore = Boolean(res.hasMore)
    }
  } catch (err) {
    notify('error', err)
  } finally {
    if (playlistDetail.value?.id === cur.id) {
      cur.loadingMore = false
    }
  }
}

// 0ms Cloud Disk Detail + Infinite Scroll
async function openCloudDriveView() {
  pushSubPageSetup()
  cloudDetail.value = {
    count: state.value?.cloudSummary?.count || 0,
    sizeBytes: state.value?.cloudSummary?.sizeBytes || 0,
    maxSizeBytes: state.value?.cloudSummary?.maxSizeBytes || 0,
    tracks: [],
    page: 1,
    hasMore: false,
    loading: true,
    loadingMore: false,
  }
  try {
    const res = (await fetchCloudTracksAction({ page: 1, pagesize: 50 })) as unknown as KgCloudDriveState
    if (cloudDetail.value) {
      cloudDetail.value.count = res.count
      cloudDetail.value.sizeBytes = res.sizeBytes
      cloudDetail.value.maxSizeBytes = res.maxSizeBytes
      cloudDetail.value.tracks = res.tracks || []
      cloudDetail.value.hasMore = Boolean(res.hasMore)
      cloudDetail.value.loading = false
      void nextTick(() => attachInfiniteObserver())
    }
  } catch (err) {
    if (cloudDetail.value) cloudDetail.value.loading = false
    notify('error', err)
  }
}

async function loadMoreCloudTracks() {
  const cur = cloudDetail.value
  if (!cur || cur.loading || cur.loadingMore || !cur.hasMore) return
  cur.loadingMore = true
  const nextPage = cur.page + 1
  try {
    const res = (await fetchCloudTracksAction({
      page: nextPage,
      pagesize: 50,
    })) as unknown as KgCloudDriveState
    if (cloudDetail.value) {
      const seen = new Set(cur.tracks.map((t) => t.id))
      for (const t of res.tracks || []) {
        if (!seen.has(t.id)) {
          seen.add(t.id)
          cur.tracks.push(t)
        }
      }
      cur.page = nextPage
      cur.hasMore = Boolean(res.hasMore)
    }
  } catch (err) {
    notify('error', err)
  } finally {
    if (cloudDetail.value) cloudDetail.value.loadingMore = false
  }
}

// 0ms Artist & Album Detail
async function openArtistDetailView(seed: { id: string; name: string; avatarUrl?: string }) {
  pushSubPageSetup()
  albumDetail.value = null
  artistDetail.value = {
    artist: {
      id: seed.id,
      name: seed.name,
      avatarUrl: seed.avatarUrl || '',
    },
    topTracks: [],
    albums: [],
    loading: true,
  }
  try {
    const res = (await fetchArtistDetailAction({
      idOrKeyword: seed.id || seed.name,
    })) as unknown as {
      artist: KgArtistSummary
      topTracks: HubSerializedTrack[]
      albums: KgAlbumSummary[]
    }
    if (artistDetail.value) {
      artistDetail.value.artist = {
        ...res.artist,
        avatarUrl: res.artist.avatarUrl || seed.avatarUrl || '',
      }
      artistDetail.value.topTracks = res.topTracks || []
      artistDetail.value.albums = res.albums || []
      artistDetail.value.loading = false
    }
  } catch (err) {
    if (artistDetail.value) artistDetail.value.loading = false
    notify('error', err)
  }
}

async function openAlbumDetailView(seed: {
  id: string
  title: string
  artistName?: string
  artworkUrl?: string
}) {
  pushSubPageSetup()
  artistDetail.value = null
  albumDetail.value = {
    album: {
      id: seed.id,
      title: seed.title,
      artistName: seed.artistName || '',
      artworkUrl: seed.artworkUrl || '',
    },
    tracks: [],
    loading: true,
  }
  try {
    const res = (await fetchAlbumDetailAction({ albumId: seed.id })) as unknown as {
      album: KgAlbumSummary
      tracks: HubSerializedTrack[]
    }
    if (albumDetail.value?.album.id === seed.id) {
      albumDetail.value.album = {
        ...res.album,
        artworkUrl: res.album.artworkUrl || seed.artworkUrl || '',
      }
      albumDetail.value.tracks = res.tracks || []
      albumDetail.value.loading = false
    }
  } catch (err) {
    if (albumDetail.value?.album.id === seed.id) albumDetail.value.loading = false
    notify('error', err)
  }
}

async function handlePlayTrackList(list: HubSerializedTrack[], target?: HubSerializedTrack) {
  if (!list.length) return
  try {
    await playTracksAction({
      refs: list.map((t) => toCompactTrackRef(t.ref)),
      ...(target ? { ref: toCompactTrackRef(target.ref) } : {}),
    })
  } catch (err) {
    notify('error', err)
  }
}

async function handleSearchExplore() {
  const kw = searchKeyword.value.trim()
  if (!kw) return
  await runTask(async () => {
    await searchArtistsAlbumsAction({ keyword: kw })
  })
}

async function handleCreatePlaylistSubmit() {
  const name = newPlaylistName.value.trim()
  if (!name) {
    notify('warning', '请输入新歌单名称')
    return
  }
  await runTask(async () => {
    await createKgPlaylistAction({ name })
    createModalOpen.value = false
    newPlaylistName.value = ''
  }, `已创建酷狗歌单「${name}」`)
}

const ownedKgPlaylists = computed(() =>
  (state.value?.kgPlaylists || []).filter((p) => p.owned && p.listid),
)

function openPushModal() {
  const locals = state.value?.localPlaylists || []
  const owned = ownedKgPlaylists.value
  selectedLocalPlaylistId.value = locals[0]?.id || ''
  selectedTargetKgListId.value = owned[0]?.listid || 2
  pushModalOpen.value = true
}

async function handlePushLocalSubmit() {
  if (!selectedLocalPlaylistId.value || !selectedTargetKgListId.value) {
    notify('warning', '请选择要推送的本地歌单与目标酷狗歌单')
    return
  }
  await runTask(async () => {
    const res = await pushLocalToKgAction({
      localPlaylistId: selectedLocalPlaylistId.value,
      targetListId: selectedTargetKgListId.value,
    })
    pushModalOpen.value = false
    notify(
      'success',
      `已成功推送 ${res.pushedCount} 首歌曲至酷狗歌单${res.skippedCount ? `（跳过 ${res.skippedCount} 首未匹配曲目）` : ''}`,
    )
  })
}

const maxBarValue = computed(() => {
  const bars = state.value?.listeningReport?.bars || []
  return Math.max(1, ...bars.map((b) => b.value || 0))
})

const activeReportTracks = computed(() => {
  const rep = state.value?.listeningReport
  if (!rep) return []
  if (reportListMode.value === 'rank' && rep.rankTracks?.length) return rep.rankTracks
  return rep.recentTracks?.length ? rep.recentTracks : rep.rankTracks || []
})

function openTrackContextMenu(ev: MouseEvent, list: HubSerializedTrack[], track: HubSerializedTrack) {
  ctxMenuX.value = ev.clientX
  ctxMenuY.value = ev.clientY
  ctxMenuHeader.value = {
    title: track.title,
    subtitle: track.artist,
    coverUrl: track.artworkUrl || undefined,
  }
  ctxMenuActions = {
    play: () => void handlePlayTrackList(list, track),
    roam: () =>
      void runTask(
        async () => {
          await startRadioAction({ mode: 'current', seedTrack: toPlainJson(track) })
        },
        `已开启「${track.title}」相似漫游电台`,
      ),
    like: () =>
      void runTask(async () => {
        const res = await likeKgTrackAction({
          hash: track.hash,
          liked: true,
          title: track.title,
          artist: track.artist,
        })
        if (res?.message) notify('success', res.message)
      }),
    artist: () => {
      if (!track.artists?.[0]) return
      currentTab.value = 'explore'
      void openArtistDetailView({
        id: track.artists[0].mid || track.artists[0].name,
        name: track.artists[0].name,
        avatarUrl: track.artworkUrl,
      })
    },
    album: () => {
      if (!track.albumMid) return
      currentTab.value = 'explore'
      void openAlbumDetailView({
        id: track.albumMid,
        title: track.albumTitle || track.title,
        artistName: track.artist,
        artworkUrl: track.artworkUrl,
      })
    },
    copy: () => {
      void navigator.clipboard?.writeText(`${track.title} - ${track.artist}`)
      notify('success', '已复制歌曲信息')
    },
  }
  const items: UiContextMenuItem[] = [
    {
      id: 'play',
      label: '立即播放',
      icon: markRaw(Play),
    },
    {
      id: 'roam',
      label: '以这首歌开始相似漫游',
      icon: markRaw(Radio),
    },
    {
      id: 'like',
      label: '收藏到酷狗「我喜欢」',
      icon: markRaw(Heart),
    },
  ]
  if (track.artists?.[0]) {
    items.push({
      id: 'artist',
      label: `查看歌手：${track.artists[0].name}`,
      icon: markRaw(UserRound),
      dividerBefore: true,
    })
  }
  if (track.albumMid) {
    items.push({
      id: 'album',
      label: `查看专辑：${track.albumTitle || '所属专辑'}`,
      icon: markRaw(Disc3),
    })
  }
  items.push({
    id: 'copy',
    label: '复制歌曲信息',
    icon: markRaw(Copy),
    dividerBefore: true,
  })
  ctxMenuItems.value = items
  ctxMenuOpen.value = true
}

function openPlaylistContextMenu(ev: MouseEvent, pl: KgPlaylistSummary) {
  ctxMenuX.value = ev.clientX
  ctxMenuY.value = ev.clientY
  ctxMenuHeader.value = {
    title: pl.name,
    subtitle: `${pl.trackCount} 首`,
    coverUrl: pl.artworkUrl || undefined,
    favorite: Boolean(pl.isFavorite),
  }
  ctxMenuActions = {
    play: () =>
      void runTask(async () => {
        await playPlaylistAction({ id: pl.id, listid: pl.listid })
      }),
    open: () => void openPlaylistDetailView(pl),
    pull: () =>
      void runTask(async () => {
        const res = await pullPlaylistToLocalAction({ playlistId: pl.id, name: pl.name })
        notify('success', `已将「${res.name}」（${res.importedCount} 首）导入到本地歌单`)
      }),
    delete: () =>
      void runTask(async () => {
        if (pl.listid) await deleteKgPlaylistAction({ listid: pl.listid })
      }, `已删除歌单「${pl.name}」`),
  }
  const items: UiContextMenuItem[] = [
    {
      id: 'play',
      label: '直接播放整张歌单',
      icon: markRaw(Play),
    },
    {
      id: 'open',
      label: '查看歌单曲目',
      icon: markRaw(ExternalLink),
    },
    {
      id: 'pull',
      label: '同步导入到本地歌单',
      icon: markRaw(Download),
      dividerBefore: true,
    },
  ]
  if (pl.owned && !pl.isFavorite && pl.listid) {
    items.push({
      id: 'delete',
      label: '删除此自建歌单',
      icon: markRaw(Trash2),
      danger: true,
      dividerBefore: true,
    })
  }
  ctxMenuItems.value = items
  ctxMenuOpen.value = true
}

function attachInfiniteObserver() {
  infiniteObserver?.disconnect()
  if (typeof IntersectionObserver === 'undefined' || !infiniteSentinelRef.value) return
  infiniteObserver = new IntersectionObserver(
    (entries) => {
      if (!entries.some((e) => e.isIntersecting)) return
      if (playlistDetail.value?.hasMore) {
        void loadMorePlaylistTracks()
      } else if (cloudDetail.value?.hasMore) {
        void loadMoreCloudTracks()
      }
    },
    { rootMargin: '260px 0px' },
  )
  infiniteObserver.observe(infiniteSentinelRef.value)
}

watch(infiniteSentinelRef, (el) => {
  if (el) attachInfiniteObserver()
})

watch(
  () => state.value?.openSeq,
  () => {
    if (state.value?.activeTab) {
      currentTab.value = state.value.activeTab
    }
    const target = state.value?.pendingExploreTarget
    if (target?.kind === 'artist') {
      currentTab.value = 'explore'
      void openArtistDetailView({
        id: target.mid,
        name: target.name || target.mid,
        avatarUrl: target.avatarUrl,
      })
    } else if (target?.kind === 'album') {
      currentTab.value = 'explore'
      void openAlbumDetailView({
        id: target.mid,
        title: target.title || target.mid,
        artistName: target.artistName,
        artworkUrl: target.artworkUrl,
      })
    }
  },
)

onMounted(() => {
  if (state.value?.activeTab) {
    currentTab.value = state.value.activeTab
  }
  void loadHubState({ activeTab: currentTab.value }).catch(() => {})

  foregroundPollTimer = setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    if (busyTask.value || isSubPageOpen.value) return
    void pollHubAction({ activeTab: currentTab.value }).catch(() => {})
  }, 25_000)
})

onBeforeUnmount(() => {
  infiniteObserver?.disconnect()
  if (foregroundPollTimer) clearInterval(foregroundPollTimer)
})
</script>

<template>
  <div
    ref="viewportRef"
    class="am-viewport"
    :class="{ 'is-isolated-frame': isIsolatedFrame }"
    :data-theme="theme"
  >
    <div class="am-page-inner">
      <!-- Top Sticky Header -->
      <div class="am-hub-sticky">
        <div class="am-account-bar">
          <div class="am-account-left">
            <img
              v-if="state?.account?.avatarUrl"
              :src="state.account.avatarUrl"
              alt=""
              class="am-avatar"
            />
            <div v-else class="am-avatar am-avatar-fallback">KG</div>
            <div class="am-account-meta">
              <div class="am-account-name-row">
                <strong>{{ state?.signedIn ? state.account?.nickname : '未登录酷狗音乐' }}</strong>
                <span
                  v-if="state?.signedIn"
                  class="am-badge"
                  :class="state.account?.vipLevel !== 'FREE' ? 'am-badge-gold' : ''"
                >
                  {{ state.account?.vipLabel || '酷狗听友' }}
                </span>
              </div>
              <span class="am-account-sub">
                <template v-if="state?.signedIn">
                  UID {{ state.account?.userid }} · 自动无感续期已守护
                </template>
                <template v-else-if="state?.authExpired">
                  账号「{{ state.authExpiredAccountName || '当前账号' }}」登录已过期，请点击右侧重新登录
                </template>
                <template v-else>
                  点击右上角账号胶囊扫码登录，解锁个人歌单、云盘、听歌等级报告与 VIP 音质
                </template>
              </span>
            </div>
          </div>

          <div class="am-account-actions">
            <UiButton
              v-if="state?.signedIn"
              variant="secondary"
              size="sm"
              pill
              :loading="vipClaimBusy"
              @click="handleClaimYouthVip"
            >
              <CalendarCheck2 v-if="!vipClaimBusy" :size="13" />
              <span>概念版 VIP 签到</span>
            </UiButton>
            <UiButton
              v-if="!state?.signedIn"
              variant="primary"
              size="sm"
              pill
              :loading="reloginBusy"
              @click="handleOpenRelogin"
            >
              <span>{{ state?.authExpired ? '重新登录' : '立即登录' }}</span>
            </UiButton>
            <UiButton
              v-if="state?.radio?.active"
              variant="ghost"
              size="sm"
              pill
              @click="runTask(() => stopRadioAction({ restore: true }).then(() => {}), '已退出电台并恢复原队列')"
            >
              <RotateCcw :size="13" />
              <span>还原队列</span>
            </UiButton>
          </div>
        </div>

        <div class="am-hub-nav-row">
          <UiTabs
            :model-value="currentTab"
            :options="hubTabs"
            @update:model-value="handleSelectTab"
          />
        </div>
      </div>

      <!-- Sub-page vs Main Tab Content Transition -->
      <Transition
        name="am-fade-slide"
        mode="out-in"
        @before-enter="onViewTransitionBeforeEnter"
      >
        <!-- SUB-PAGE 1: Playlist Detail -->
        <div v-if="playlistDetail" :key="`pl-${playlistDetail.id}`" class="am-tab-body">
          <div class="am-subpage-bar">
            <UiButton variant="ghost" size="sm" pill @click="closeAllSubPages">
              <ArrowLeft :size="14" />
              <span>返回我的曲库</span>
            </UiButton>
          </div>

          <div class="am-detail-hero">
            <img
              v-if="playlistDetail.cover"
              :src="playlistDetail.cover"
              alt=""
              class="am-detail-cover"
            />
            <div v-else class="am-detail-cover am-detail-cover-placeholder">
              <Heart v-if="playlistDetail.isFavorite" :size="36" />
              <Disc3 v-else :size="36" />
            </div>
            <div class="am-detail-copy">
              <span class="am-detail-kicker">{{ playlistDetail.owned ? '个人酷狗歌单' : '收藏歌单' }}</span>
              <h2 class="am-detail-title">{{ playlistDetail.title }}</h2>
              <p class="am-detail-sub">{{ playlistDetail.author }} · 共 {{ playlistDetail.trackCount }} 首</p>
              <p v-if="playlistDetail.description" class="am-detail-desc">{{ playlistDetail.description }}</p>
              <div class="am-detail-actions">
                <UiButton
                  variant="primary"
                  size="md"
                  pill
                  :disabled="!playlistDetail.tracks.length"
                  @click="handlePlayTrackList(playlistDetail.tracks)"
                >
                  <Play :size="14" />
                  <span>播放全部</span>
                </UiButton>
                <UiButton
                  variant="secondary"
                  size="md"
                  pill
                  :loading="busyTask"
                  @click="
                    runTask(async () => {
                      const res = await pullPlaylistToLocalAction({
                        playlistId: playlistDetail!.id,
                        name: playlistDetail!.title,
                      })
                      notify('success', `已导入「${res.name}」（${res.importedCount} 首）到本地歌单`)
                    })
                  "
                >
                  <Download :size="14" />
                  <span>导入到本地歌单</span>
                </UiButton>
              </div>
            </div>
          </div>

          <TrackListSkeleton v-if="playlistDetail.loading" :rows="8" />
          <div v-else-if="playlistDetail.tracks.length" class="am-album-tracklist">
            <TrackRow
              v-for="(track, idx) in playlistDetail.tracks"
              :key="track.id"
              :track="track"
              :index="idx"
              @play="handlePlayTrackList(playlistDetail.tracks, track)"
              @open-artist="(id, name) => openArtistDetailView({ id, name: name || track.artist, avatarUrl: track.artworkUrl })"
              @open-album="(id, title, cover, artist) => openAlbumDetailView({ id, title: title || track.albumTitle, artistName: artist || track.artist, artworkUrl: cover || track.artworkUrl })"
              @contextmenu="(ev) => openTrackContextMenu(ev, playlistDetail!.tracks, track)"
            />
            <div ref="infiniteSentinelRef" class="am-infinite-sentinel">
              <template v-if="playlistDetail.loadingMore">
                <Loader2 :size="14" class="am-spin" />
                <span>正在加载更多曲目…</span>
              </template>
              <span v-else-if="!playlistDetail.hasMore && playlistDetail.tracks.length > 20">
                已加载全部 {{ playlistDetail.tracks.length }} 首曲目
              </span>
            </div>
          </div>
          <div v-else class="am-empty-box">该歌单暂无曲目</div>
        </div>

        <!-- SUB-PAGE 2: Personal Cloud Disk -->
        <div v-else-if="cloudDetail" key="cloud-detail" class="am-tab-body">
          <div class="am-subpage-bar">
            <UiButton variant="ghost" size="sm" pill @click="closeAllSubPages">
              <ArrowLeft :size="14" />
              <span>返回我的曲库</span>
            </UiButton>
          </div>

          <div class="am-detail-hero">
            <div class="am-detail-cover am-detail-cover-placeholder">
              <Cloud :size="38" />
            </div>
            <div class="am-detail-copy">
              <span class="am-detail-kicker">PERSONAL CLOUD · 个人音乐云盘</span>
              <h2 class="am-detail-title">我的酷狗音乐云盘</h2>
              <p class="am-detail-sub">
                共 {{ cloudDetail.count }} 首云盘曲目
                <template v-if="cloudDetail.maxSizeBytes > 0">
                  · 已用 {{ formatBytes(cloudDetail.sizeBytes) }} / {{ formatBytes(cloudDetail.maxSizeBytes) }}
                </template>
              </p>
              <div class="am-detail-actions">
                <UiButton
                  variant="primary"
                  size="md"
                  pill
                  :disabled="!cloudDetail.tracks.length"
                  @click="handlePlayTrackList(cloudDetail.tracks)"
                >
                  <Play :size="14" />
                  <span>播放全部云盘歌曲</span>
                </UiButton>
              </div>
            </div>
          </div>

          <TrackListSkeleton v-if="cloudDetail.loading" :rows="8" />
          <div v-else-if="cloudDetail.tracks.length" class="am-album-tracklist">
            <TrackRow
              v-for="(track, idx) in cloudDetail.tracks"
              :key="track.id"
              :track="track"
              :index="idx"
              @play="handlePlayTrackList(cloudDetail.tracks, track)"
              @open-artist="(id, name) => openArtistDetailView({ id, name: name || track.artist, avatarUrl: track.artworkUrl })"
              @open-album="(id, title, cover, artist) => openAlbumDetailView({ id, title: title || track.albumTitle, artistName: artist || track.artist, artworkUrl: cover || track.artworkUrl })"
              @contextmenu="(ev) => openTrackContextMenu(ev, cloudDetail!.tracks, track)"
            />
            <div ref="infiniteSentinelRef" class="am-infinite-sentinel">
              <template v-if="cloudDetail.loadingMore">
                <Loader2 :size="14" class="am-spin" />
                <span>正在加载更多云盘曲目…</span>
              </template>
            </div>
          </div>
          <div v-else class="am-empty-box">你的酷狗音乐云盘暂无上传歌曲</div>
        </div>

        <!-- SUB-PAGE 3: Artist Detail -->
        <div v-else-if="artistDetail" :key="`ar-${artistDetail.artist.id}`" class="am-tab-body">
          <div class="am-subpage-bar">
            <UiButton variant="ghost" size="sm" pill @click="closeAllSubPages">
              <ArrowLeft :size="14" />
              <span>返回歌手与专辑</span>
            </UiButton>
          </div>

          <div class="am-detail-hero">
            <img
              v-if="artistDetail.artist.avatarUrl"
              :src="artistDetail.artist.avatarUrl"
              alt=""
              class="am-detail-cover round"
            />
            <div v-else class="am-detail-cover round am-detail-cover-placeholder">
              <UserRound :size="36" />
            </div>
            <div class="am-detail-copy">
              <span class="am-detail-kicker">ARTIST · 歌手主页</span>
              <h2 class="am-detail-title">{{ artistDetail.artist.name }}</h2>
              <p v-if="artistDetail.artist.description" class="am-detail-desc clamp-3">
                {{ artistDetail.artist.description }}
              </p>
              <div class="am-detail-actions">
                <UiButton
                  variant="primary"
                  size="md"
                  pill
                  :disabled="!artistDetail.topTracks.length"
                  @click="handlePlayTrackList(artistDetail.topTracks)"
                >
                  <Play :size="14" />
                  <span>播放热门代表作</span>
                </UiButton>
              </div>
            </div>
          </div>

          <TrackListSkeleton v-if="artistDetail.loading" :rows="6" />
          <template v-else>
            <section v-if="artistDetail.topTracks.length" class="am-hub-sec">
              <h3 class="am-sec-h3">热门单曲</h3>
              <div class="am-album-tracklist">
                <TrackRow
                  v-for="(track, idx) in artistDetail.topTracks"
                  :key="track.id"
                  :track="track"
                  :index="idx"
                  @play="handlePlayTrackList(artistDetail.topTracks, track)"
                  @open-album="(id, title, cover, artist) => openAlbumDetailView({ id, title: title || track.albumTitle, artistName: artist || track.artist, artworkUrl: cover || track.artworkUrl })"
                  @contextmenu="(ev) => openTrackContextMenu(ev, artistDetail!.topTracks, track)"
                />
              </div>
            </section>

            <section v-if="artistDetail.albums.length" class="am-hub-sec">
              <h3 class="am-sec-h3">代表专辑</h3>
              <div class="am-hub-grid">
                <ArtworkCard
                  v-for="alb in artistDetail.albums"
                  :key="alb.id"
                  :title="alb.title"
                  :subtitle="alb.releaseDate || alb.artistName"
                  :artwork-url="alb.artworkUrl"
                  @open="
                    openAlbumDetailView({
                      id: alb.id,
                      title: alb.title,
                      artistName: alb.artistName,
                      artworkUrl: alb.artworkUrl,
                    })
                  "
                />
              </div>
            </section>
          </template>
        </div>

        <!-- SUB-PAGE 4: Album Detail -->
        <div v-else-if="albumDetail" :key="`al-${albumDetail.album.id}`" class="am-tab-body">
          <div class="am-subpage-bar">
            <UiButton variant="ghost" size="sm" pill @click="closeAllSubPages">
              <ArrowLeft :size="14" />
              <span>返回歌手与专辑</span>
            </UiButton>
          </div>

          <div class="am-detail-hero">
            <img
              v-if="albumDetail.album.artworkUrl"
              :src="albumDetail.album.artworkUrl"
              alt=""
              class="am-detail-cover"
            />
            <div v-else class="am-detail-cover am-detail-cover-placeholder">
              <Disc3 :size="36" />
            </div>
            <div class="am-detail-copy">
              <span class="am-detail-kicker">ALBUM · 专辑详情</span>
              <h2 class="am-detail-title">{{ albumDetail.album.title }}</h2>
              <p class="am-detail-sub">
                {{ albumDetail.album.artistName }}
                <template v-if="albumDetail.album.releaseDate"> · {{ albumDetail.album.releaseDate }}</template>
              </p>
              <p v-if="albumDetail.album.description" class="am-detail-desc clamp-3">
                {{ albumDetail.album.description }}
              </p>
              <div class="am-detail-actions">
                <UiButton
                  variant="primary"
                  size="md"
                  pill
                  :disabled="!albumDetail.tracks.length"
                  @click="handlePlayTrackList(albumDetail.tracks)"
                >
                  <Play :size="14" />
                  <span>播放整张专辑</span>
                </UiButton>
              </div>
            </div>
          </div>

          <TrackListSkeleton v-if="albumDetail.loading" :rows="8" />
          <div v-else-if="albumDetail.tracks.length" class="am-album-tracklist">
            <TrackRow
              v-for="(track, idx) in albumDetail.tracks"
              :key="track.id"
              :track="track"
              :index="idx"
              :show-cover="false"
              @play="handlePlayTrackList(albumDetail.tracks, track)"
              @open-artist="(id, name) => openArtistDetailView({ id, name: name || track.artist, avatarUrl: track.artworkUrl })"
              @contextmenu="(ev) => openTrackContextMenu(ev, albumDetail!.tracks, track)"
            />
          </div>
          <div v-else class="am-empty-box">该专辑暂无曲目</div>
        </div>

        <!-- TAB 1: My Library (Playlists + Cloud Disk + Bidirectional Sync) -->
        <div v-else-if="currentTab === 'library'" key="tab-library" class="am-tab-body">
          <template v-if="state?.signedIn">
            <!-- Quick Action Strip -->
            <div class="am-sync-strip">
              <div class="am-sync-btns">
                <UiButton
                  variant="primary"
                  size="sm"
                  pill
                  :loading="busyTask"
                  @click="
                    runTask(async () => {
                      const r = await syncFavoritesAction({ removeStale: false })
                      notify('success', `已同步酷狗「我喜欢」（共 ${r.totalKgLikes} 首，新增 ${r.added} 首到本地）`)
                    })
                  "
                >
                  <Heart :size="13" />
                  <span>同步我喜欢到本地</span>
                </UiButton>
                <UiButton variant="secondary" size="sm" pill @click="openPushModal">
                  <Upload :size="13" />
                  <span>推送本地歌单到酷狗</span>
                </UiButton>
                <UiButton variant="secondary" size="sm" pill @click="createModalOpen = true">
                  <Plus :size="13" />
                  <span>新建歌单</span>
                </UiButton>
              </div>
              <UiButton
                variant="ghost"
                size="sm"
                pill
                :loading="busyTask"
                @click="runTask(() => refreshLibraryAction().then(() => {}), '已刷新个人歌单')"
              >
                <RefreshCw v-if="!busyTask" :size="13" />
                <span>刷新</span>
              </UiButton>
            </div>

            <!-- Cloud Disk Entry Card -->
            <div class="am-cloud-entry" @click="openCloudDriveView">
              <div class="am-cloud-left">
                <div class="am-cloud-icon">
                  <Cloud :size="20" />
                </div>
                <div class="am-cloud-info">
                  <strong>个人音乐云盘</strong>
                  <span>
                    <template v-if="state.cloudSummary">
                      共 {{ state.cloudSummary.count }} 首云盘曲目
                      <template v-if="state.cloudSummary.maxSizeBytes > 0">
                        · {{ formatBytes(state.cloudSummary.sizeBytes) }} / {{ formatBytes(state.cloudSummary.maxSizeBytes) }}
                      </template>
                    </template>
                    <template v-else>点击浏览并直连播放你的酷狗音乐云盘私藏曲目</template>
                  </span>
                </div>
              </div>
              <ChevronRight :size="16" class="am-fg-muted" />
            </div>

            <!-- User Playlists Grid -->
            <section class="am-hub-sec">
              <div class="am-sec-head-inline">
                <h3 class="am-sec-h3">我的歌单 ({{ state.kgPlaylists?.length || 0 }})</h3>
                <span class="am-sec-tip">悬停秒开预取 · 右键支持导入与管理</span>
              </div>
              <div v-if="state.kgPlaylists?.length" class="am-hub-grid">
                <ArtworkCard
                  v-for="pl in state.kgPlaylists"
                  :key="pl.id"
                  :title="pl.name"
                  :subtitle="`${pl.trackCount} 首 · ${pl.owned ? '自建' : pl.author}`"
                  :artwork-url="pl.artworkUrl"
                  :favorite-card="Boolean(pl.isFavorite)"
                  :badge="pl.isFavorite ? '我喜欢' : undefined"
                  :separate-play-action="true"
                  :show-menu-button="true"
                  @prefetch="prefetchPlaylistAction({ id: pl.id, listid: pl.listid }).catch(() => {})"
                  @open="openPlaylistDetailView(pl)"
                  @play="runTask(() => playPlaylistAction({ id: pl.id, listid: pl.listid }).then(() => {}))"
                  @contextmenu="(ev) => openPlaylistContextMenu(ev, pl)"
                />
              </div>
              <div v-else class="am-empty-box">暂未读取到酷狗个人歌单，点击右上角刷新重试</div>
            </section>
          </template>

          <div v-else class="am-empty-signin">
            <Sparkles :size="28" />
            <h3>登录酷狗音乐以同步你的个人曲库</h3>
            <p>支持酷狗扫码、微信扫码与 Cookie 登录，解锁「我喜欢」双向同步、自建歌单与个人音乐云盘</p>
            <UiButton variant="primary" size="md" pill :loading="reloginBusy" @click="handleOpenRelogin">
              <span>{{ state?.authExpired ? '重新登录酷狗账号' : '立即登录酷狗账号' }}</span>
            </UiButton>
          </div>
        </div>

        <!-- TAB 2: Listening Report -->
        <div v-else-if="currentTab === 'report'" key="tab-report" class="am-tab-body">
          <template v-if="state?.signedIn">
            <div class="am-scrobble-strip">
              <div>
                <strong>
                  听歌历史与等级时长实时回传：{{ state.scrobbleStatus?.enabled ? '已开启' : '已关闭' }}
                </strong>
                <span>
                  本次会话已回传 {{ state.scrobbleStatus?.sessionReportedCount || 0 }} 首（{{
                    Math.round((state.scrobbleStatus?.sessionReportedSeconds || 0) / 60)
                  }}
                  分钟）
                  <template v-if="state.scrobbleStatus?.lastTrackTitle">
                    · 最近：{{ state.scrobbleStatus.lastTrackTitle }}
                  </template>
                </span>
              </div>
              <UiButton
                variant="ghost"
                size="sm"
                pill
                :loading="busyTask"
                @click="runTask(() => refreshReportAction().then(() => {}), '已刷新听歌报告')"
              >
                <RefreshCw v-if="!busyTask" :size="13" />
                <span>刷新报告</span>
              </UiButton>
            </div>

            <!-- Responsive 3-Column Bento Stats (Zero Horizontal Overflow!) -->
            <div class="am-replay-hero-grid">
              <div class="am-replay-stat-card">
                <span class="am-stat-label">酷狗听歌等级</span>
                <strong class="am-stat-value">Lv.{{ state.listeningReport?.level ?? 1 }}</strong>
                <div class="am-stat-progress">
                  <div
                    class="am-stat-progress-bar"
                    :style="{ width: `${state.listeningReport?.progress ?? 20}%` }"
                  />
                </div>
                <span class="am-stat-foot">距离下一等级进度 {{ state.listeningReport?.progress ?? 0 }}%</span>
              </div>

              <div class="am-replay-stat-card">
                <span class="am-stat-label">云端累计听歌时长</span>
                <strong class="am-stat-value">
                  {{
                    (state.listeningReport?.totalMinutes || 0) >= 60
                      ? `${((state.listeningReport?.totalMinutes || 0) / 60).toFixed(1)} 小时`
                      : `${state.listeningReport?.totalMinutes || 0} 分钟`
                  }}
                </strong>
                <span class="am-stat-foot">
                  今日在本机已聆听 {{ state.listeningReport?.todayMinutes || 0 }} 分钟
                </span>
              </div>

              <div class="am-replay-stat-card">
                <span class="am-stat-label">偏爱歌手画像</span>
                <strong class="am-stat-value truncate">
                  {{ state.listeningReport?.topArtistName || '探索中' }}
                </strong>
                <span class="am-stat-foot">
                  累计收录常听曲目 {{ state.listeningReport?.listenSongs || 0 }} 首
                </span>
              </div>
            </div>

            <!-- Adaptive Grid Bar Chart -->
            <div v-if="state.listeningReport?.bars?.length" class="am-replay-chart-card">
              <div class="am-chart-title">常听歌手与活跃分布</div>
              <div class="am-replay-bars">
                <div
                  v-for="bar in state.listeningReport.bars"
                  :key="bar.label"
                  class="am-replay-bar-col"
                >
                  <div class="am-replay-bar-track">
                    <div
                      class="am-replay-bar-fill"
                      :style="{ height: `${Math.max(12, Math.round((bar.value / maxBarValue) * 100))}%` }"
                    />
                  </div>
                  <span class="am-replay-bar-val">{{ bar.value }}</span>
                  <span class="am-replay-bar-lbl">{{ bar.label }}</span>
                </div>
              </div>
            </div>

            <!-- Recent vs Rank Tracks -->
            <section class="am-hub-sec">
              <div class="am-sec-head-inline">
                <UiTabs
                  :model-value="reportListMode"
                  :options="[
                    { value: 'recent', label: '最近播放', badge: state.listeningReport?.recentTracks?.length },
                    { value: 'rank', label: '常听排行', badge: state.listeningReport?.rankTracks?.length },
                  ]"
                  @update:model-value="(v) => (reportListMode = v as any)"
                />
                <UiButton
                  v-if="activeReportTracks.length"
                  variant="secondary"
                  size="sm"
                  pill
                  @click="handlePlayTrackList(activeReportTracks)"
                >
                  <Play :size="13" />
                  <span>播放全部</span>
                </UiButton>
              </div>

              <div v-if="activeReportTracks.length" class="am-album-tracklist">
                <TrackRow
                  v-for="(track, idx) in activeReportTracks"
                  :key="`${reportListMode}-${track.id}`"
                  :track="track"
                  :index="idx"
                  @play="handlePlayTrackList(activeReportTracks, track)"
                  @open-artist="(id, name) => { currentTab = 'explore'; openArtistDetailView({ id, name: name || track.artist, avatarUrl: track.artworkUrl }) }"
                  @open-album="(id, title, cover, artist) => { currentTab = 'explore'; openAlbumDetailView({ id, title: title || track.albumTitle, artistName: artist || track.artist, artworkUrl: cover || track.artworkUrl }) }"
                  @contextmenu="(ev) => openTrackContextMenu(ev, activeReportTracks, track)"
                />
              </div>
              <div v-else class="am-empty-box">暂无听歌记录，去播放几首喜欢的酷狗音乐吧</div>
            </section>
          </template>

          <div v-else class="am-empty-signin">
            <Sparkles :size="28" />
            <h3>登录查看你的酷狗听歌等级与时长报告</h3>
            <p>自动同步播放记录至酷狗云端并实时累计听歌等级时长</p>
            <UiButton variant="primary" size="md" pill :loading="reloginBusy" @click="handleOpenRelogin">
              <span>{{ state?.authExpired ? '重新登录' : '立即登录' }}</span>
            </UiButton>
          </div>
        </div>

        <!-- TAB 3: Explore Artists & Albums -->
        <div v-else-if="currentTab === 'explore'" key="tab-explore" class="am-tab-body">
          <!-- Current Playing Quick Jump -->
          <div v-if="state?.currentPlaying" class="am-now-strip">
            <div class="am-now-left">
              <img
                v-if="state.currentPlaying.artworkUrl"
                :src="state.currentPlaying.artworkUrl"
                alt=""
                class="am-now-cover"
              />
              <div class="am-now-copy">
                <span class="am-detail-kicker">正在播放</span>
                <strong>{{ state.currentPlaying.title }}</strong>
                <span>{{ state.currentPlaying.artistName }}</span>
              </div>
            </div>
            <div class="am-now-btns">
              <UiButton
                variant="secondary"
                size="sm"
                pill
                @click="
                  openArtistDetailView({
                    id: state.currentPlaying!.artistId || state.currentPlaying!.artistName,
                    name: state.currentPlaying!.artistName,
                    avatarUrl: state.currentPlaying!.artworkUrl,
                  })
                "
              >
                <UserRound :size="13" />
                <span>歌手主页</span>
              </UiButton>
              <UiButton
                v-if="state.currentPlaying.albumId"
                variant="ghost"
                size="sm"
                pill
                @click="
                  openAlbumDetailView({
                    id: state.currentPlaying!.albumId!,
                    title: state.currentPlaying!.albumTitle || '所属专辑',
                    artistName: state.currentPlaying!.artistName,
                    artworkUrl: state.currentPlaying!.artworkUrl,
                  })
                "
              >
                <Disc3 :size="13" />
                <span>所属专辑</span>
              </UiButton>
            </div>
          </div>

          <!-- Search Box -->
          <form class="am-search-bar" @submit.prevent="handleSearchExplore">
            <Search :size="15" class="am-fg-muted" />
            <input
              v-model="searchKeyword"
              type="text"
              class="am-search-input"
              placeholder="搜索酷狗歌手或专辑名称…"
            />
            <UiButton type="submit" variant="primary" size="sm" pill :loading="busyTask">
              搜索
            </UiButton>
          </form>

          <!-- Search Results -->
          <template v-if="state?.searchResults">
            <section v-if="state.searchResults.artists.length" class="am-hub-sec">
              <h3 class="am-sec-h3">歌手结果</h3>
              <div class="am-hub-grid">
                <ArtworkCard
                  v-for="ar in state.searchResults.artists"
                  :key="ar.id"
                  :title="ar.name"
                  :subtitle="ar.albumCount ? `${ar.albumCount} 张专辑` : '酷狗歌手'"
                  :artwork-url="ar.avatarUrl"
                  @open="openArtistDetailView({ id: ar.id, name: ar.name, avatarUrl: ar.avatarUrl })"
                />
              </div>
            </section>

            <section v-if="state.searchResults.albums.length" class="am-hub-sec">
              <h3 class="am-sec-h3">专辑结果</h3>
              <div class="am-hub-grid">
                <ArtworkCard
                  v-for="al in state.searchResults.albums"
                  :key="al.id"
                  :title="al.title"
                  :subtitle="al.artistName"
                  :artwork-url="al.artworkUrl"
                  @open="
                    openAlbumDetailView({
                      id: al.id,
                      title: al.title,
                      artistName: al.artistName,
                      artworkUrl: al.artworkUrl,
                    })
                  "
                />
              </div>
            </section>
          </template>

          <!-- Curated Popular Artists -->
          <section class="am-hub-sec">
            <h3 class="am-sec-h3">华语热门歌手直达</h3>
            <div class="am-curated-chips">
              <button
                v-for="ar in CURATED_ARTISTS"
                :key="ar.id"
                type="button"
                class="am-artist-pill"
                @click="openArtistDetailView({ id: ar.id, name: ar.name })"
              >
                <strong>{{ ar.name }}</strong>
                <span>{{ ar.tag }}</span>
              </button>
            </div>
          </section>
        </div>

        <!-- TAB 4: Settings -->
        <div v-else key="tab-settings" class="am-tab-body">
          <div class="am-settings-card-inline">
            <div class="am-set-row">
              <div>
                <strong>红心实时同步</strong>
                <p>点亮或取消红心时自动同步到酷狗音乐「我喜欢」</p>
              </div>
              <UiSwitch
                :model-value="state?.settings?.syncLikeOnHeart ?? true"
                @change="(v) => updateSettingsAction({ syncLikeOnHeart: v })"
              />
            </div>

            <div class="am-set-row">
              <div>
                <strong>听歌记录与等级时长实时回传</strong>
                <p>播放酷狗歌曲自动回传云端播放历史并累积官方听歌等级时长</p>
              </div>
              <UiSwitch
                :model-value="state?.settings?.syncListeningHistory ?? true"
                @change="(v) => updateSettingsAction({ syncListeningHistory: v })"
              />
            </div>

            <div class="am-set-row">
              <div>
                <strong>个人音乐云盘优先播放</strong>
                <p>云盘曲目或标准音源受限时自动尝试个人云盘直链播放</p>
              </div>
              <UiSwitch
                :model-value="state?.settings?.preferCloudDrive ?? true"
                @change="(v) => updateSettingsAction({ preferCloudDrive: v })"
              />
            </div>

            <div class="am-set-row">
              <div>
                <strong>KRC 逐字歌词时间轴</strong>
                <p>启用 KRC 逐字高亮与卡拉 OK 进度同步</p>
              </div>
              <UiSwitch
                :model-value="state?.settings?.enableKrcWordTiming ?? true"
                @change="(v) => updateSettingsAction({ enableKrcWordTiming: v })"
              />
            </div>

            <div class="am-set-row">
              <div>
                <strong>外语译文与罗马音</strong>
                <p>自动解析 KRC 内嵌翻译与逐字罗马音注音</p>
              </div>
              <UiSwitch
                :model-value="state?.settings?.enableTranslation ?? true"
                @change="(v) => updateSettingsAction({ enableTranslation: v, enableRomanization: v })"
              />
            </div>

            <div class="am-set-row last">
              <div>
                <strong>无权限时允许播放试听片段</strong>
                <p>默认关闭以便触发宿主自动换源</p>
              </div>
              <UiSwitch
                :model-value="state?.settings?.allowTrialFallback ?? false"
                @change="(v) => updateSettingsAction({ allowTrialFallback: v })"
              />
            </div>
          </div>
        </div>
      </Transition>
    </div>

    <!-- Create Playlist Modal -->
    <UiModal :open="createModalOpen" title="新建酷狗自建歌单" @close="createModalOpen = false">
      <div class="am-modal-form">
        <input
          v-model="newPlaylistName"
          type="text"
          class="am-input"
          placeholder="输入新歌单名称…"
          @keyup.enter="handleCreatePlaylistSubmit"
        />
        <div class="am-modal-foot">
          <UiButton variant="ghost" size="sm" @click="createModalOpen = false">取消</UiButton>
          <UiButton
            variant="primary"
            size="sm"
            :loading="busyTask"
            @click="handleCreatePlaylistSubmit"
          >
            立即创建
          </UiButton>
        </div>
      </div>
    </UiModal>

    <!-- Push Local Playlist Modal -->
    <UiModal :open="pushModalOpen" title="推送本地歌单到酷狗" @close="pushModalOpen = false">
      <div class="am-modal-form">
        <label class="am-field-label">选择澜音本地歌单</label>
        <select v-model="selectedLocalPlaylistId" class="am-select">
          <option v-for="lp in state?.localPlaylists || []" :key="lp.id" :value="lp.id">
            {{ lp.name }}（{{ lp.trackCount }} 首）
          </option>
        </select>

        <label class="am-field-label">选择目标酷狗自建歌单</label>
        <select v-model.number="selectedTargetKgListId" class="am-select">
          <option v-for="kp in ownedKgPlaylists" :key="kp.id" :value="kp.listid">
            {{ kp.name }}（{{ kp.trackCount }} 首）
          </option>
        </select>

        <div class="am-modal-foot">
          <UiButton variant="ghost" size="sm" @click="pushModalOpen = false">取消</UiButton>
          <UiButton variant="primary" size="sm" :loading="busyTask" @click="handlePushLocalSubmit">
            开始同步推送
          </UiButton>
        </div>
      </div>
    </UiModal>

    <UiContextMenu
      :open="ctxMenuOpen"
      :x="ctxMenuX"
      :y="ctxMenuY"
      :header="ctxMenuHeader"
      :items="ctxMenuItems"
      @close="ctxMenuOpen = false"
      @select="handleCtxMenuSelect"
    />
  </div>
</template>

<style scoped>
.am-hub-sticky {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-bottom: 16px;
  min-width: 0;
}

.am-account-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  padding: 14px 16px;
  border-radius: 16px;
  border: 1px solid var(--am-border);
  background: var(--am-surface-solid);
  min-width: 0;
}

.am-account-left {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  flex: 1;
}

.am-avatar {
  width: 46px;
  height: 46px;
  border-radius: 999px;
  object-fit: cover;
  flex-shrink: 0;
}

.am-avatar-fallback {
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 700;
  font-size: 14px;
  background: var(--am-accent-soft);
  color: var(--am-accent);
}

.am-account-meta {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.am-account-name-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.am-account-name-row strong {
  font-size: 15px;
  color: var(--am-fg);
}

.am-account-sub {
  font-size: 12px;
  color: var(--am-fg-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
}

.am-account-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.am-hub-nav-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.am-tab-body {
  min-width: 0;
  max-width: 100%;
}

.am-sync-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}

.am-sync-btns {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.am-cloud-entry {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 13px 16px;
  margin-bottom: 18px;
  border-radius: 14px;
  border: 1px solid var(--am-border);
  background: var(--am-surface-solid);
  cursor: pointer;
  transition: border-color 0.18s ease, transform 0.18s ease;
}

.am-cloud-entry:hover {
  border-color: color-mix(in srgb, var(--am-accent) 40%, var(--am-border));
  transform: translateY(-1px);
}

.am-cloud-left {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.am-cloud-icon {
  width: 38px;
  height: 38px;
  border-radius: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--am-accent-soft);
  color: var(--am-accent);
  flex-shrink: 0;
}

.am-cloud-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.am-cloud-info strong {
  font-size: 13.5px;
  color: var(--am-fg);
}

.am-cloud-info span {
  font-size: 12px;
  color: var(--am-fg-secondary);
}

.am-hub-sec {
  margin-bottom: 22px;
  min-width: 0;
}

.am-sec-head-inline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.am-sec-h3 {
  margin: 0 0 10px;
  font-size: 15.5px;
  font-weight: 660;
  color: var(--am-fg);
}

.am-sec-head-inline .am-sec-h3 {
  margin-bottom: 0;
}

.am-sec-tip {
  font-size: 11.5px;
  color: var(--am-fg-muted);
}

.am-hub-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
  gap: 14px;
}

.am-subpage-bar {
  margin-bottom: 12px;
}

.am-detail-hero {
  display: flex;
  align-items: flex-start;
  gap: 18px;
  margin-bottom: 18px;
  min-width: 0;
}

.am-detail-cover {
  width: 118px;
  height: 118px;
  border-radius: 16px;
  object-fit: cover;
  box-shadow: var(--am-cover-shadow);
  flex-shrink: 0;
}

.am-detail-cover.round {
  border-radius: 999px;
}

.am-detail-cover-placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--am-muted-surface);
  color: var(--am-accent);
}

.am-detail-copy {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
  flex: 1;
}

.am-detail-kicker {
  font-size: 11px;
  font-weight: 650;
  letter-spacing: 0.05em;
  color: var(--am-accent);
}

.am-detail-title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  color: var(--am-fg);
}

.am-detail-sub {
  margin: 0;
  font-size: 12.5px;
  color: var(--am-fg-secondary);
}

.am-detail-desc {
  margin: 2px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--am-fg-muted);
}

.clamp-3 {
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.am-detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 6px;
}

.am-infinite-sentinel {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 14px 0 6px;
  font-size: 12px;
  color: var(--am-fg-muted);
}

.am-spin {
  animation: am-rot 0.9s linear infinite;
}

@keyframes am-rot {
  to {
    transform: rotate(360deg);
  }
}

.am-scrobble-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 15px;
  margin-bottom: 14px;
  border-radius: 13px;
  border: 1px solid var(--am-border);
  background: var(--am-surface-solid);
  min-width: 0;
}

.am-scrobble-strip strong {
  display: block;
  font-size: 13px;
  color: var(--am-fg);
}

.am-scrobble-strip span {
  font-size: 11.8px;
  color: var(--am-fg-secondary);
}

.am-replay-hero-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 14px;
  min-width: 0;
}

@media (max-width: 720px) {
  .am-replay-hero-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

.am-replay-stat-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 15px 16px;
  border-radius: 14px;
  border: 1px solid var(--am-border);
  background: var(--am-surface-solid);
  min-width: 0;
}

.am-stat-label {
  font-size: 11.5px;
  color: var(--am-fg-secondary);
}

.am-stat-value {
  font-size: 22px;
  font-weight: 720;
  color: var(--am-fg);
}

.am-stat-value.truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.am-stat-progress {
  height: 5px;
  border-radius: 999px;
  background: var(--am-muted-surface);
  overflow: hidden;
}

.am-stat-progress-bar {
  height: 100%;
  border-radius: 999px;
  background: var(--am-accent);
}

.am-stat-foot {
  font-size: 11.5px;
  color: var(--am-fg-muted);
}

.am-replay-chart-card {
  padding: 14px 16px;
  margin-bottom: 18px;
  border-radius: 14px;
  border: 1px solid var(--am-border);
  background: var(--am-surface-solid);
  min-width: 0;
  overflow-x: clip;
}

.am-chart-title {
  font-size: 13px;
  font-weight: 620;
  color: var(--am-fg);
  margin-bottom: 12px;
}

.am-replay-bars {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 10px;
  align-items: end;
  min-width: 0;
}

.am-replay-bar-col {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.am-replay-bar-track {
  width: 100%;
  max-width: 34px;
  height: 76px;
  border-radius: 8px;
  background: var(--am-muted-surface);
  display: flex;
  align-items: flex-end;
  overflow: hidden;
}

.am-replay-bar-fill {
  width: 100%;
  border-radius: 8px;
  background: var(--am-accent);
  transition: height 0.25s ease;
}

.am-replay-bar-val {
  font-size: 11px;
  font-weight: 620;
  color: var(--am-fg-secondary);
}

.am-replay-bar-lbl {
  width: 100%;
  font-size: 11px;
  color: var(--am-fg-muted);
  text-align: center;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.am-now-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 15px;
  margin-bottom: 14px;
  border-radius: 14px;
  border: 1px solid var(--am-border);
  background: var(--am-surface-solid);
}

.am-now-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.am-now-cover {
  width: 42px;
  height: 42px;
  border-radius: 8px;
  object-fit: cover;
}

.am-now-copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.am-now-copy strong {
  font-size: 13.5px;
  color: var(--am-fg);
}

.am-now-copy span {
  font-size: 12px;
  color: var(--am-fg-secondary);
}

.am-now-btns {
  display: flex;
  gap: 6px;
}

.am-search-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  margin-bottom: 18px;
  border-radius: 12px;
  border: 1px solid var(--am-border);
  background: var(--am-surface-solid);
}

.am-search-input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--am-fg);
  font-size: 13px;
}

.am-curated-chips {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
  gap: 10px;
}

.am-artist-pill {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 11px 14px;
  border-radius: 12px;
  border: 1px solid var(--am-border);
  background: var(--am-surface-solid);
  cursor: pointer;
  text-align: left;
  transition: border-color 0.16s ease;
}

.am-artist-pill:hover {
  border-color: var(--am-accent);
}

.am-artist-pill strong {
  font-size: 13.5px;
  color: var(--am-fg);
}

.am-artist-pill span {
  font-size: 11.5px;
  color: var(--am-fg-muted);
}

.am-settings-card-inline {
  border-radius: 14px;
  border: 1px solid var(--am-border);
  background: var(--am-surface-solid);
  padding: 4px 16px;
}

.am-set-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 0;
  border-bottom: 1px solid var(--am-hairline);
}

.am-set-row.last {
  border-bottom: 0;
}

.am-set-row strong {
  font-size: 13.5px;
  color: var(--am-fg);
}

.am-set-row p {
  margin: 3px 0 0;
  font-size: 12px;
  color: var(--am-fg-secondary);
}

.am-empty-signin {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 10px;
  padding: 42px 20px;
  border-radius: 16px;
  border: 1px dashed var(--am-border);
  color: var(--am-fg-secondary);
}

.am-empty-signin h3 {
  margin: 0;
  font-size: 16px;
  color: var(--am-fg);
}

.am-empty-signin p {
  margin: 0;
  max-width: 420px;
  font-size: 12.5px;
  line-height: 1.5;
}

.am-empty-box {
  padding: 28px 16px;
  text-align: center;
  font-size: 13px;
  color: var(--am-fg-muted);
}

.am-modal-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.am-field-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--am-fg-secondary);
}

.am-input,
.am-select {
  width: 100%;
  padding: 9px 12px;
  border-radius: 10px;
  border: 1px solid var(--am-border);
  background: var(--am-surface-solid);
  color: var(--am-fg);
  font-size: 13px;
  outline: none;
}

.am-modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 6px;
}
</style>
