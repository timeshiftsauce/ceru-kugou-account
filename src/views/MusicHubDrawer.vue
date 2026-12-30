<script setup lang="ts">
import '../styles/apple-shadcn.css'
import { computed, markRaw, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useAction, useView, useViewState } from '@shiqianjiang/ceru-plugin-sdk/vue'
import type { JsonObject } from '@shiqianjiang/ceru-plugin-sdk'
import {
  ArrowLeft,
  ArrowRight,
  CalendarCheck2,
  Check,
  ChevronRight,
  Cloud,
  Copy,
  Disc3,
  Download,
  ExternalLink,
  Heart,
  Link2,
  Loader2,
  Mic2,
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
  X,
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

const CURATED_ARTISTS: { name: string; id: string; tag: string; avatarUrl: string }[] = [
  {
    name: '周杰伦',
    id: '3520',
    tag: '华语流行',
    avatarUrl: 'https://singerimg.kugou.com/uploadpic/softhead/240/20260324/20260324203006202058.jpg',
  },
  {
    name: '王菲',
    id: '6076',
    tag: '时代天后',
    avatarUrl: 'https://singerimg.kugou.com/uploadpic/softhead/240/20261215/20261215100011129151.jpg',
  },
  {
    name: '林俊杰',
    id: '1574',
    tag: '唱作金曲',
    avatarUrl: 'https://singerimg.kugou.com/uploadpic/softhead/240/20261010/20261010000022508371.jpg',
  },
  {
    name: 'G.E.M.邓紫棋',
    id: '4490',
    tag: '实力唱作',
    avatarUrl: 'https://singerimg.kugou.com/uploadpic/softhead/240/20261226/20261226114640609136.jpg',
  },
  {
    name: '陈奕迅',
    id: '420',
    tag: '粤语经典',
    avatarUrl: 'https://singerimg.kugou.com/uploadpic/softhead/240/20231028/20231028131805823273.jpg',
  },
  {
    name: '周深',
    id: '169967',
    tag: '空灵天籁',
    avatarUrl: 'https://singerimg.kugou.com/uploadpic/softhead/240/20230531/20230531155603291987.jpg',
  },
  {
    name: '陶喆',
    id: '2626',
    tag: 'R&B 教父',
    avatarUrl: 'https://singerimg.kugou.com/uploadpic/softhead/240/20250314/20250314100112543662.jpg',
  },
  {
    name: '薛之谦',
    id: '3060',
    tag: '深情情歌',
    avatarUrl: 'https://singerimg.kugou.com/uploadpic/softhead/240/20251211/20251211160051447265.jpg',
  },
  {
    name: '梁静茹',
    id: '5085',
    tag: '温暖治愈',
    avatarUrl: 'https://singerimg.kugou.com/uploadpic/softhead/240/20230525/20230525195310564.jpg',
  },
  {
    name: '李荣浩',
    id: '93475',
    tag: '都市唱作',
    avatarUrl: 'https://singerimg.kugou.com/uploadpic/softhead/240/20240410/20240410145303317821.jpg',
  },
  {
    name: '毛不易',
    id: '722869',
    tag: '叙事民谣',
    avatarUrl: 'https://singerimg.kugou.com/uploadpic/softhead/240/20240816/20240816100106282768.jpg',
  },
  {
    name: '孙燕姿',
    id: '5826',
    tag: '金曲女声',
    avatarUrl: 'https://singerimg.kugou.com/uploadpic/softhead/240/20241015/20241015154004457027.jpg',
  },
]

const theme = useView().theme
const state = useViewState<HubViewState & JsonObject>()

const loadHubState = useAction<{ activeTab?: string; force?: boolean }>('hub.state')
const pollHubAction = useAction<{ activeTab?: string }>('hub.poll')
const refreshLibraryAction = useAction('library.refresh')
const syncFavoritesAction = useAction<
  { removeStale?: boolean },
  { added: number; removed: number; totalKgLikes: number }
>('library.syncFavorites')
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
const openImportDialog = useAction('playlist.import.open')
const playTracksAction = useAction<{ refs: any[]; ref?: any }>('hub.playTracks')
const likeKgTrackAction = useAction<
  { hash: string; liked?: boolean; title?: string; artist?: string },
  { ok: boolean; liked: boolean; message: string }
>('track.likeKg')
const startRadioAction = useAction<{ mode: 'fm' | 'ai' | 'current'; seedTrack?: any }>('radio.start')
const stopRadioAction = useAction<{ restore: boolean }>('radio.stop')
const fetchArtistDetailAction = useAction<{ idOrKeyword: string }, JsonObject>('hub.fetchArtistDetail')
const fetchAlbumDetailAction = useAction<{ albumId: string; hash?: string }, JsonObject>(
  'hub.fetchAlbumDetail',
)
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

const navTabs = computed(() => [
  {
    value: 'library',
    label: '我的曲库',
    badge: state.value?.kgPlaylists?.length || undefined,
  },
  { value: 'report', label: '听歌报告' },
  { value: 'explore', label: '歌手与专辑' },
  { value: 'settings', label: '偏好设置' },
])

const currentTab = ref<'library' | 'report' | 'explore' | 'settings'>('library')
const stageTransitionName = ref<'am-fade-slide' | 'am-nav-push' | 'am-nav-pop'>('am-fade-slide')
const libraryFilter = ref<'all' | 'owned' | 'collected'>('all')
const reportListMode = ref<'recent' | 'rank'>('recent')
const searchKeyword = ref('')
const playlistTrackFilter = ref('')
const bioExpanded = ref(false)
const busyTask = ref(false)
const vipClaimBusy = ref(false)
const reloginBusy = ref(false)
const playingPlaylistId = ref<string | null>(null)

// Sub-page states & zero-jump stage scroll memory
const viewportRef = ref<HTMLElement | null>(null)
const containerWidth = ref(typeof window !== 'undefined' ? window.innerWidth : 1200)
const isMobileLayout = computed(() => containerWidth.value > 0 && containerWidth.value <= 680)
const isCompactMobile = computed(() => containerWidth.value > 0 && containerWidth.value <= 520)
const scrollPositions = new Map<string, number>()
const pendingScrollTop = ref(0)
let isProgrammaticScroll = false
let isTransitioningStage = false
let userScrolledDuringEnter = false
let isPageVisible = true
let viewportResizeObserver: ResizeObserver | null = null
let lastConsumedExploreKey = ''

const playlistDetail = ref<LibraryPlaylistDetail | null>(null)
const cloudDetail = ref<CloudDetailView | null>(null)
const artistDetail = ref<ClientArtistView | null>(null)
const albumDetail = ref<ClientAlbumView | null>(null)
const previousArtistBeforeAlbum = ref<{ id: string; name: string; avatarUrl?: string } | null>(null)
const crossTabOrigin = ref<{ tab: 'library' | 'report'; label: string } | null>(null)

const playlistClientCache = new Map<
  string,
  { tracks: HubSerializedTrack[]; total: number; hasMore: boolean; cachedAt: number }
>()

// Infinite scroll sentinel
const infiniteSentinelRef = ref<HTMLElement | null>(null)
let infiniteObserver: IntersectionObserver | null = null
let foregroundPollTimer: ReturnType<typeof setInterval> | null = null

// Modals
const syncLikesModalOpen = ref(false)
const syncRemoveStale = ref(false)
const createModalOpen = ref(false)
const newPlaylistName = ref('')
const pushModalOpen = ref(false)
const selectedLocalPlaylistId = ref('')
const selectedTargetKgListId = ref(0)
const pendingDeletePlaylist = ref<KgPlaylistSummary | null>(null)

// Context menu
const ctxMenu = ref<{
  open: boolean
  x: number
  y: number
  header?: UiContextMenuHeader
  items: UiContextMenuItem[]
  handlers: Record<string, () => void | Promise<void>>
}>({
  open: false,
  x: 0,
  y: 0,
  header: undefined,
  items: [],
  handlers: {},
})

function closeCtxMenu() {
  ctxMenu.value.open = false
}

function handleCtxMenuSelect(id: string) {
  const fn = ctxMenu.value.handlers[id]
  if (fn) void fn()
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

const activeStageKey = computed(() => {
  if (playlistDetail.value) return `pl:${playlistDetail.value.id}`
  if (cloudDetail.value) return 'cloud:root'
  if (albumDetail.value) return `album:${albumDetail.value.album.id}`
  if (artistDetail.value) return `artist:${artistDetail.value.artist.id}`
  if (currentTab.value === 'explore' && state.value?.searchResults?.keyword) {
    return `explore:search:${state.value.searchResults.keyword}`
  }
  return `tab:${currentTab.value}`
})

const isSubPageOpen = computed(() =>
  Boolean(playlistDetail.value || cloudDetail.value || artistDetail.value || albumDetail.value),
)

function saveCurrentStageScroll(key = activeStageKey.value) {
  const el = viewportRef.value
  if (!el || !isPageVisible || el.clientHeight <= 0) return
  scrollPositions.set(key, el.scrollTop)
}

function setViewportScrollInstant(top: number) {
  const el = viewportRef.value
  if (!el) return
  const target = Math.max(0, top)
  isProgrammaticScroll = true
  try {
    el.scrollTo({ top: target, behavior: 'instant' as ScrollBehavior })
  } catch {
    el.scrollTop = target
  }
  if (Math.abs(el.scrollTop - target) > 1) {
    el.scrollTop = target
  }
  queueMicrotask(() => {
    isProgrammaticScroll = false
  })
}

function checkAutoLoadMore() {
  const el = viewportRef.value
  if (!el || !isPageVisible || el.clientHeight <= 0) return
  const remaining = el.scrollHeight - el.scrollTop - el.clientHeight
  if (remaining > 360) return
  if (
    playlistDetail.value &&
    playlistDetail.value.hasMore &&
    !playlistDetail.value.loading &&
    !playlistDetail.value.loadingMore &&
    !playlistTrackFilter.value.trim()
  ) {
    void loadMorePlaylistTracks()
  } else if (
    cloudDetail.value &&
    cloudDetail.value.hasMore &&
    !cloudDetail.value.loading &&
    !cloudDetail.value.loadingMore
  ) {
    void loadMoreCloudTracks()
  }
}

function handleViewportScroll() {
  closeCtxMenu()
  if (isProgrammaticScroll) return
  if (isTransitioningStage) {
    userScrolledDuringEnter = true
    return
  }
  const el = viewportRef.value
  if (!el || !isPageVisible || el.clientHeight <= 0) return
  scrollPositions.set(activeStageKey.value, el.scrollTop)
  checkAutoLoadMore()
}

function onStageBeforeLeave() {
  isTransitioningStage = true
}

function onStageEnter() {
  userScrolledDuringEnter = false
  setViewportScrollInstant(pendingScrollTop.value)
}

function onStageAfterEnter() {
  isTransitioningStage = false
  if (
    !userScrolledDuringEnter &&
    viewportRef.value &&
    Math.abs(viewportRef.value.scrollTop - pendingScrollTop.value) > 2
  ) {
    setViewportScrollInstant(pendingScrollTop.value)
  }
  attachInfiniteObserver()
  checkAutoLoadMore()
}

function preparePushNavigation() {
  saveCurrentStageScroll()
  stageTransitionName.value = 'am-nav-push'
  pendingScrollTop.value = 0
}

function closeSubPagesToRoot(targetTab?: 'library' | 'report' | 'explore' | 'settings') {
  stageTransitionName.value = 'am-nav-pop'
  playlistDetail.value = null
  cloudDetail.value = null
  artistDetail.value = null
  albumDetail.value = null
  previousArtistBeforeAlbum.value = null
  playlistTrackFilter.value = ''
  bioExpanded.value = false
  if (targetTab) {
    currentTab.value = targetTab
  }
  crossTabOrigin.value = null
  pendingScrollTop.value = scrollPositions.get(`tab:${currentTab.value}`) ?? 0
}

function handleBackFromAlbum() {
  if (previousArtistBeforeAlbum.value) {
    const prev = previousArtistBeforeAlbum.value
    previousArtistBeforeAlbum.value = null
    stageTransitionName.value = 'am-nav-pop'
    albumDetail.value = null
    pendingScrollTop.value = scrollPositions.get(`artist:${prev.id}`) ?? 0
    void openArtistDetailView(prev, { direction: 'pop' })
    return
  }
  if (crossTabOrigin.value) {
    closeSubPagesToRoot(crossTabOrigin.value.tab)
    return
  }
  closeSubPagesToRoot('explore')
}

function handleBackFromArtist() {
  if (crossTabOrigin.value) {
    closeSubPagesToRoot(crossTabOrigin.value.tab)
    return
  }
  closeSubPagesToRoot('explore')
}

async function runTask(
  fn: () => Promise<any>,
  successToast?: string,
  opts?: { suppressResultToast?: boolean },
) {
  if (busyTask.value) return
  busyTask.value = true
  try {
    const res = await fn()
    if (successToast) {
      notify('success', successToast)
    } else if (!opts?.suppressResultToast && res?.message) {
      notify('success', String(res.message))
    }
  } catch (err) {
    notify('error', err)
  } finally {
    busyTask.value = false
  }
}

const reportLoading = ref(false)

function handleSelectTab(val: string) {
  const tab = (['library', 'report', 'explore', 'settings'].includes(val) ? val : 'library') as
    | 'library'
    | 'report'
    | 'explore'
    | 'settings'
  if (tab === currentTab.value && !isSubPageOpen.value) return
  saveCurrentStageScroll()
  stageTransitionName.value = isSubPageOpen.value ? 'am-nav-pop' : 'am-fade-slide'
  playlistDetail.value = null
  cloudDetail.value = null
  artistDetail.value = null
  albumDetail.value = null
  previousArtistBeforeAlbum.value = null
  crossTabOrigin.value = null
  playlistTrackFilter.value = ''
  currentTab.value = tab
  pendingScrollTop.value = scrollPositions.get(`tab:${tab}`) ?? 0
  if (tab === 'report' && !state.value?.listeningReport?.loaded) {
    reportLoading.value = true
  }
  void loadHubState({ activeTab: tab })
    .catch(() => {})
    .finally(() => {
      reportLoading.value = false
    })
}

async function forceRefreshCurrentView() {
  if (playlistDetail.value) {
    const cur = playlistDetail.value
    playlistClientCache.delete(cur.id)
    await openPlaylistDetailView(
      {
        id: cur.id,
        globalCollectionId: cur.id,
        listid: cur.listid,
        name: cur.title,
        subtitle: cur.author,
        author: cur.author,
        artworkUrl: cur.cover,
        description: cur.description,
        trackCount: cur.trackCount,
        owned: Boolean(cur.owned),
        isFavorite: Boolean(cur.isFavorite),
      },
      true,
    )
    return
  }
  if (cloudDetail.value) {
    await openCloudDriveView(true)
    return
  }
  if (currentTab.value === 'report') {
    await runTask(() => refreshReportAction(), '已刷新听歌报告')
    return
  }
  if (currentTab.value === 'library') {
    await runTask(() => refreshLibraryAction(), '已刷新个人曲库')
    return
  }
  await runTask(() => loadHubState({ activeTab: currentTab.value, force: true }))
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

const filteredKgPlaylists = computed(() => {
  const all = state.value?.kgPlaylists || []
  if (libraryFilter.value === 'owned') return all.filter((p) => p.owned)
  if (libraryFilter.value === 'collected') return all.filter((p) => !p.owned)
  return all
})

const filteredPlaylistTracks = computed(() => {
  const pl = playlistDetail.value
  if (!pl) return []
  const q = playlistTrackFilter.value.trim().toLowerCase()
  if (!q) return pl.tracks
  return pl.tracks.filter(
    (t) =>
      t.title.toLowerCase().includes(q) ||
      t.artist.toLowerCase().includes(q) ||
      (t.albumTitle || '').toLowerCase().includes(q),
  )
})

// 0ms Playlist Detail + Client SWR Cache + Infinite Scroll
async function openPlaylistDetailView(pl: KgPlaylistSummary, force = false) {
  if (!force) preparePushNavigation()
  playlistTrackFilter.value = ''
  const cached = !force ? playlistClientCache.get(pl.id) : undefined
  const freshCache = cached && Date.now() - cached.cachedAt < 90_000 ? cached : undefined

  playlistDetail.value = {
    id: pl.id,
    listid: pl.listid,
    title: pl.name,
    cover: pl.artworkUrl,
    author: pl.author,
    description: pl.description,
    trackCount: freshCache ? Math.max(pl.trackCount, freshCache.total) : pl.trackCount,
    owned: pl.owned,
    isFavorite: pl.isFavorite,
    tracks: freshCache ? [...freshCache.tracks] : [],
    page: 1,
    hasMore: freshCache ? freshCache.hasMore : false,
    loading: !freshCache,
    loadingMore: false,
  }

  if (freshCache) {
    void nextTick(() => {
      attachInfiniteObserver()
      checkAutoLoadMore()
    })
    return
  }

  try {
    const res = (await fetchPlaylistTracksAction({
      id: pl.id,
      listid: pl.listid,
      page: 1,
      pagesize: 60,
    })) as unknown as { tracks: HubSerializedTrack[]; total: number; hasMore: boolean }
    const tracks = Array.isArray(res.tracks) ? res.tracks : []
    playlistClientCache.set(pl.id, {
      tracks,
      total: res.total || pl.trackCount || tracks.length,
      hasMore: Boolean(res.hasMore),
      cachedAt: Date.now(),
    })
    if (playlistDetail.value?.id === pl.id) {
      playlistDetail.value.tracks = tracks
      playlistDetail.value.trackCount = res.total || pl.trackCount || tracks.length
      playlistDetail.value.hasMore = Boolean(res.hasMore)
      playlistDetail.value.loading = false
      void nextTick(() => {
        attachInfiniteObserver()
        checkAutoLoadMore()
      })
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
      void nextTick(() => checkAutoLoadMore())
    }
  }
}

async function handleDirectPlayPlaylist(pl: KgPlaylistSummary) {
  if (playingPlaylistId.value) return
  playingPlaylistId.value = pl.id
  try {
    await playPlaylistAction({ id: pl.id, listid: pl.listid })
    notify('success', `已开始播放「${pl.name}」`)
  } catch (err) {
    notify('error', err)
  } finally {
    if (playingPlaylistId.value === pl.id) {
      playingPlaylistId.value = null
    }
  }
}

// 0ms Cloud Disk Detail + Infinite Scroll
async function openCloudDriveView(inPlace = false) {
  if (!inPlace) preparePushNavigation()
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
    const res = (await fetchCloudTracksAction({ page: 1, pagesize: 30 })) as unknown as KgCloudDriveState
    if (cloudDetail.value) {
      cloudDetail.value.count = res.count
      cloudDetail.value.sizeBytes = res.sizeBytes
      cloudDetail.value.maxSizeBytes = res.maxSizeBytes
      cloudDetail.value.tracks = res.tracks || []
      cloudDetail.value.hasMore = Boolean(res.hasMore)
      cloudDetail.value.loading = false
      void nextTick(() => {
        attachInfiniteObserver()
        checkAutoLoadMore()
      })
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
      pagesize: 30,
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
    if (cloudDetail.value) {
      cloudDetail.value.loadingMore = false
      void nextTick(() => checkAutoLoadMore())
    }
  }
}

// 0ms Artist & Album Detail (Supports Cross-Tab Origin & Artist -> Album -> Artist Back Stack)
async function openArtistDetailView(
  seed: { id: string; name: string; avatarUrl?: string },
  opts?: { direction?: 'push' | 'pop'; fromTab?: 'library' | 'report' },
) {
  if (opts?.fromTab) {
    saveCurrentStageScroll()
    crossTabOrigin.value = {
      tab: opts.fromTab,
      label: opts.fromTab === 'library' ? '我的曲库' : '听歌报告',
    }
    playlistDetail.value = null
    cloudDetail.value = null
    currentTab.value = 'explore'
  }
  if (opts?.direction === 'pop') {
    stageTransitionName.value = 'am-nav-pop'
  } else {
    if (!opts?.fromTab) saveCurrentStageScroll()
    stageTransitionName.value = 'am-nav-push'
    pendingScrollTop.value = 0
  }
  bioExpanded.value = false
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

async function openAlbumDetailView(
  seed: {
    id: string
    hash?: string
    title: string
    artistName?: string
    artistId?: string
    artworkUrl?: string
  },
  opts?: { fromArtist?: boolean; fromTab?: 'library' | 'report' },
) {
  const viewKeyId = String(seed.id || seed.hash || '').trim()
  if (!viewKeyId) return
  if (opts?.fromTab) {
    saveCurrentStageScroll()
    crossTabOrigin.value = {
      tab: opts.fromTab,
      label: opts.fromTab === 'library' ? '我的曲库' : '听歌报告',
    }
    playlistDetail.value = null
    cloudDetail.value = null
    currentTab.value = 'explore'
  } else {
    saveCurrentStageScroll()
  }
  if (opts?.fromArtist && artistDetail.value) {
    previousArtistBeforeAlbum.value = {
      id: artistDetail.value.artist.id,
      name: artistDetail.value.artist.name,
      avatarUrl: artistDetail.value.artist.avatarUrl,
    }
  } else if (!opts?.fromArtist) {
    previousArtistBeforeAlbum.value = null
  }
  stageTransitionName.value = 'am-nav-push'
  pendingScrollTop.value = 0
  bioExpanded.value = false
  artistDetail.value = null
  albumDetail.value = {
    album: {
      id: viewKeyId,
      title: seed.title,
      artistName: seed.artistName || '',
      artistId: seed.artistId,
      artworkUrl: seed.artworkUrl || '',
    },
    tracks: [],
    loading: true,
  }
  try {
    const res = (await fetchAlbumDetailAction({
      albumId: seed.id || '',
      ...(seed.hash ? { hash: seed.hash } : {}),
    })) as unknown as {
      album: KgAlbumSummary
      tracks: HubSerializedTrack[]
    }
    if (albumDetail.value?.album.id === viewKeyId) {
      albumDetail.value.album = {
        ...res.album,
        id: res.album.id || viewKeyId,
        artworkUrl: res.album.artworkUrl || seed.artworkUrl || '',
      }
      albumDetail.value.tracks = res.tracks || []
      albumDetail.value.loading = false
    }
  } catch (err) {
    if (albumDetail.value?.album.id === viewKeyId) albumDetail.value.loading = false
    notify('error', err)
  }
}

async function handlePlayTrackList(list: HubSerializedTrack[], target?: HubSerializedTrack) {
  if (!list.length) return
  try {
    await playTracksAction({
      refs: list.map((t) => toCompactTrackRef(t.ref, t.title, t.artist)),
      ...(target ? { ref: toCompactTrackRef(target.ref, target.title, target.artist) } : {}),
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

async function clearExploreSearch() {
  searchKeyword.value = ''
  await loadHubState({ activeTab: 'explore' }).catch(() => {})
}

async function handleConfirmSyncLikes() {
  await runTask(async () => {
    const r = await syncFavoritesAction({ removeStale: syncRemoveStale.value })
    syncLikesModalOpen.value = false
    notify(
      'success',
      `已同步酷狗「我喜欢」（共 ${r.totalKgLikes} 首，新增 ${r.added} 首${r.removed ? `，移除 ${r.removed} 首` : ''}）`,
    )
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

async function handleConfirmDeletePlaylist() {
  const target = pendingDeletePlaylist.value
  if (!target?.listid) return
  await runTask(async () => {
    await deleteKgPlaylistAction({ listid: target.listid! })
    pendingDeletePlaylist.value = null
  }, `已删除自建歌单「${target.name}」`)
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

async function copyTextSafe(text: string, label: string) {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      notify('success', `已复制${label}`)
      return
    }
  } catch {
    // Fallback below
  }
  notify('info', `${label}：${text}`)
}

function openTrackContextMenu(
  ev: MouseEvent,
  list: HubSerializedTrack[],
  track: HubSerializedTrack,
  originTab?: 'library' | 'report',
) {
  const primaryArtist = track.artists?.[0]
  ctxMenu.value = {
    open: true,
    x: ev.clientX,
    y: ev.clientY,
    header: {
      title: track.title,
      subtitle: track.artist || track.albumTitle,
      coverUrl: track.artworkUrl || undefined,
    },
    items: [
      { id: 'play', label: '立即播放', icon: markRaw(Play) },
      { id: 'roam', label: '以此曲开启相似漫游', icon: markRaw(Radio) },
      {
        id: 'like',
        label: '收藏到酷狗音乐「我喜欢」',
        icon: markRaw(Heart),
        disabled: !state.value?.signedIn,
        dividerBefore: true,
      },
      {
        id: 'artist',
        label: primaryArtist?.name ? `查看歌手 · ${primaryArtist.name}` : '查看歌手',
        icon: markRaw(UserRound),
        disabled: !primaryArtist?.mid && !primaryArtist?.name,
        dividerBefore: true,
      },
      {
        id: 'album',
        label: track.albumTitle ? `查看专辑 · ${track.albumTitle}` : '查看专辑',
        icon: markRaw(Disc3),
        disabled: !track.albumMid && !track.hash,
      },
      { id: 'copy', label: '复制歌曲信息', icon: markRaw(Copy), dividerBefore: true },
    ],
    handlers: {
      play: () => handlePlayTrackList(list, track),
      roam: () =>
        runTask(
          async () => {
            await startRadioAction({ mode: 'current', seedTrack: toPlainJson(track) })
          },
          `已围绕「${track.title}」开启相似漫游`,
        ),
      like: () =>
        runTask(async () => {
          const res = await likeKgTrackAction({
            hash: track.hash,
            liked: true,
            title: track.title,
            artist: track.artist,
          })
          if (res?.message) notify('success', res.message)
        }),
      artist: () => {
        if (!primaryArtist) return
        void openArtistDetailView(
          {
            id: primaryArtist.mid || primaryArtist.name,
            name: primaryArtist.name,
            avatarUrl: track.artworkUrl,
          },
          originTab ? { fromTab: originTab } : undefined,
        )
      },
      album: () => {
        if (!track.albumMid && !track.hash) return
        void openAlbumDetailView(
          {
            id: track.albumMid || '',
            hash: track.hash,
            title: track.albumTitle || track.title,
            artistName: track.artist,
            artworkUrl: track.artworkUrl,
          },
          originTab ? { fromTab: originTab } : undefined,
        )
      },
      copy: () => copyTextSafe(`${track.title} - ${track.artist}`, '歌曲信息'),
    },
  }
}

function openPlaylistContextMenu(ev: MouseEvent, pl: KgPlaylistSummary) {
  const canDelete = Boolean(pl.owned && !pl.isFavorite && pl.listid)
  const items: UiContextMenuItem[] = [
    { id: 'play', label: '立即播放歌单', icon: markRaw(Play) },
    { id: 'open', label: '查看歌单详情', icon: markRaw(ExternalLink) },
    { id: 'pull', label: '导入到澜音本地歌单', icon: markRaw(Download), dividerBefore: true },
  ]
  if (canDelete) {
    items.push({
      id: 'delete',
      label: '删除此自建歌单',
      icon: markRaw(Trash2),
      danger: true,
      dividerBefore: true,
    })
  }
  ctxMenu.value = {
    open: true,
    x: ev.clientX,
    y: ev.clientY,
    header: {
      title: pl.name,
      subtitle: `${pl.trackCount} 首 · ${pl.owned ? '自建歌单' : pl.author}`,
      coverUrl: pl.artworkUrl || undefined,
      favorite: Boolean(pl.isFavorite),
    },
    items,
    handlers: {
      play: () => handleDirectPlayPlaylist(pl),
      open: () => openPlaylistDetailView(pl),
      pull: () =>
        runTask(async () => {
          const res = await pullPlaylistToLocalAction({ playlistId: pl.id, name: pl.name })
          notify('success', `已将「${res.name}」（${res.importedCount} 首）导入到本地歌单`)
        }),
      delete: () => {
        pendingDeletePlaylist.value = pl
      },
    },
  }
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
    {
      root: viewportRef.value ?? null,
      rootMargin: '280px 0px',
    },
  )
  infiniteObserver.observe(infiniteSentinelRef.value)
}

watch(infiniteSentinelRef, (el) => {
  if (el) attachInfiniteObserver()
})

function consumePendingExploreTarget(target = state.value?.pendingExploreTarget) {
  if (!target?.mid) return
  const key = `${state.value?.openSeq || 0}:${target.kind}:${target.mid}`
  if (key === lastConsumedExploreKey) return
  lastConsumedExploreKey = key
  currentTab.value = 'explore'
  if (target.kind === 'artist') {
    void openArtistDetailView({
      id: target.mid,
      name: target.name || target.mid,
      avatarUrl: target.avatarUrl || (target as any).artworkUrl,
    })
  } else if (target.kind === 'album') {
    void openAlbumDetailView({
      id: target.mid,
      title: target.title || target.mid,
      artistName: target.artistName,
      artworkUrl: target.artworkUrl,
    })
  }
}

watch(
  () => state.value?.openSeq,
  () => {
    if (state.value?.activeTab && !state.value?.pendingExploreTarget) {
      currentTab.value = state.value.activeTab
    }
    consumePendingExploreTarget(state.value?.pendingExploreTarget)
  },
)

onMounted(async () => {
  if (viewportRef.value && viewportRef.value.clientWidth > 0) {
    containerWidth.value = Math.round(viewportRef.value.clientWidth)
  }
  if (typeof ResizeObserver !== 'undefined' && viewportRef.value) {
    viewportResizeObserver = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (rect && rect.width > 0) {
        containerWidth.value = Math.round(rect.width)
      }
      const nowVisible = Boolean(rect && rect.width > 0 && rect.height > 0)
      const wasVisible = isPageVisible
      isPageVisible = nowVisible
      if (!wasVisible && nowVisible) {
        const saved = scrollPositions.get(activeStageKey.value)
        if (saved && saved > 0) {
          setViewportScrollInstant(saved)
        }
      }
    })
    viewportResizeObserver.observe(viewportRef.value)
  }

  if (state.value?.activeTab) {
    currentTab.value = state.value.activeTab
  }
  consumePendingExploreTarget(state.value?.pendingExploreTarget)
  await loadHubState({ activeTab: currentTab.value }).catch(() => {})
  consumePendingExploreTarget(state.value?.pendingExploreTarget)

  foregroundPollTimer = setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    if (!isPageVisible || busyTask.value || isSubPageOpen.value) return
    if (
      syncLikesModalOpen.value ||
      createModalOpen.value ||
      pushModalOpen.value ||
      pendingDeletePlaylist.value ||
      ctxMenu.value.open
    ) {
      return
    }
    void pollHubAction({ activeTab: currentTab.value }).catch(() => {})
  }, 25_000)
})

onBeforeUnmount(() => {
  infiniteObserver?.disconnect()
  viewportResizeObserver?.disconnect()
  if (foregroundPollTimer) clearInterval(foregroundPollTimer)
})
</script>

<template>
  <div
    ref="viewportRef"
    class="am-viewport"
    :class="{ 'is-mobile': isMobileLayout, 'is-xs': isCompactMobile }"
    :data-theme="theme"
    @scroll="handleViewportScroll"
  >
    <!-- Frosted Glass Sticky Header (Desktop 1-Row / Mobile Compact 2-Row Segmented Bar) -->
    <header class="am-hub-sticky">
      <div class="am-hub-sticky-inner">
        <div class="am-hub-top-row">
          <div class="am-profile-chip">
            <img
              v-if="state?.account?.avatarUrl"
              :src="state.account.avatarUrl"
              class="am-profile-avatar"
              alt=""
            />
            <div v-else class="am-profile-avatar fallback">
              <UserRound :size="18" />
            </div>
            <div class="am-profile-meta">
              <div class="am-profile-name-row">
                <span class="am-profile-name">
                  {{
                    state?.signedIn
                      ? state.account?.nickname
                      : state?.authExpired && state.authExpiredAccountName
                        ? state.authExpiredAccountName
                        : '酷狗音乐'
                  }}
                </span>
                <span
                  v-if="state?.signedIn && state.account?.vipLevel === 'SVIP'"
                  class="am-badge gold"
                >
                  {{ state.account?.vipLabel || '超级 VIP' }}
                </span>
                <span
                  v-else-if="state?.signedIn && state.account?.vipLevel && state.account.vipLevel !== 'FREE'"
                  class="am-badge accent"
                >
                  {{ state.account?.vipLabel || '豪华 VIP' }}
                </span>
                <span v-else-if="state?.authExpired && !state?.signedIn" class="am-badge gold">
                  登录已过期
                </span>
              </div>
              <span class="am-profile-sub">
                {{
                  state?.signedIn
                    ? `酷狗 ID ${state.account?.userid} · 自动无感续期守护中`
                    : state?.authExpired
                      ? '登录凭据已失效，请点击右侧按钮重新扫码或输入 Cookie 登录'
                      : '右上角账号菜单登录可同步歌单、个人云盘与蝰蛇高音质曲库'
                }}
              </span>
            </div>
          </div>

          <div class="am-hub-mobile-actions">
            <UiButton
              v-if="state?.signedIn"
              variant="secondary"
              size="sm"
              pill
              :loading="vipClaimBusy"
              title="每日签到领取酷狗概念版畅听 VIP"
              @click="handleClaimYouthVip"
            >
              <CalendarCheck2 v-if="!vipClaimBusy" :size="13" />
              <span>签到</span>
            </UiButton>

            <UiButton
              v-if="!state?.signedIn"
              variant="primary"
              size="sm"
              pill
              :loading="reloginBusy"
              @click="handleOpenRelogin"
            >
              <span>{{ state?.authExpired ? '重新登录' : '登录' }}</span>
            </UiButton>

            <button
              v-if="state?.radio?.active"
              type="button"
              class="am-live-radio-pill compact"
              title="点击退出漫游并还原原队列"
              @click="runTask(() => stopRadioAction({ restore: true }), '已退出漫游并恢复原播放队列')"
            >
              <span class="am-eq"><span /><span /><span /><span /></span>
              <span>漫游</span>
              <RotateCcw :size="11.5" />
            </button>

            <UiButton
              variant="ghost"
              size="icon"
              :loading="busyTask"
              title="刷新当前视图"
              @click="forceRefreshCurrentView()"
            >
              <RefreshCw v-if="!busyTask" :size="14.5" />
            </UiButton>
          </div>
        </div>

        <div class="am-hub-nav-right">
          <UiButton
            v-if="state?.signedIn"
            class="am-desktop-only-action"
            variant="secondary"
            size="sm"
            pill
            :loading="vipClaimBusy"
            title="每日签到领取酷狗概念版畅听 VIP"
            @click="handleClaimYouthVip"
          >
            <CalendarCheck2 v-if="!vipClaimBusy" :size="13" />
            <span>概念版 VIP 签到</span>
          </UiButton>

          <UiButton
            v-if="!state?.signedIn"
            class="am-desktop-only-action"
            variant="primary"
            size="sm"
            pill
            :loading="reloginBusy"
            @click="handleOpenRelogin"
          >
            <span>{{ state?.authExpired ? '重新登录' : '立即登录' }}</span>
          </UiButton>

          <button
            v-if="state?.radio?.active"
            type="button"
            class="am-live-radio-pill am-desktop-only-action"
            title="点击退出漫游并还原原队列"
            @click="runTask(() => stopRadioAction({ restore: true }), '已退出漫游并恢复原播放队列')"
          >
            <span class="am-eq"><span /><span /><span /><span /></span>
            <span>漫游中 · 退出还原</span>
            <RotateCcw :size="12" />
          </button>

          <UiTabs
            class="am-hub-main-tabs"
            :model-value="currentTab"
            :options="navTabs"
            :block="isMobileLayout"
            @update:model-value="handleSelectTab"
          />

          <UiButton
            class="am-desktop-only-action"
            variant="ghost"
            size="icon"
            :loading="busyTask"
            title="刷新当前视图"
            @click="forceRefreshCurrentView()"
          >
            <RefreshCw v-if="!busyTask" :size="14.5" />
          </UiButton>
        </div>
      </div>
    </header>

    <div class="am-page-inner">
      <Transition
        :name="stageTransitionName"
        mode="out-in"
        @before-leave="onStageBeforeLeave"
        @enter="onStageEnter"
        @after-enter="onStageAfterEnter"
        @enter-cancelled="onStageAfterEnter"
      >
        <!-- ================================================================
             SUB-PAGE 1: Editorial Playlist Detail (0ms Prefilled Hero + Skeleton)
             ================================================================ -->
        <div
          v-if="playlistDetail"
          :key="`pl:${playlistDetail.id}`"
          class="am-tab-body am-detail-page"
        >
          <nav class="am-breadcrumb-bar">
            <button type="button" class="am-back-pill" @click="closeSubPagesToRoot('library')">
              <ArrowLeft :size="14.5" />
              <span>我的曲库</span>
            </button>
          </nav>

          <div class="am-editorial-hero">
            <div
              v-if="playlistDetail.cover"
              class="am-editorial-glow"
              :style="{ backgroundImage: `url(${playlistDetail.cover})` }"
            />
            <img
              v-if="playlistDetail.cover"
              :src="playlistDetail.cover"
              alt=""
              class="am-editorial-art album"
            />
            <div v-else class="am-editorial-art album am-editorial-art-fallback">
              <Heart v-if="playlistDetail.isFavorite" :size="44" />
              <Disc3 v-else :size="44" />
            </div>

            <div class="am-editorial-copy">
              <div class="am-editorial-eyebrow">
                {{
                  playlistDetail.isFavorite
                    ? 'FAVORITES · 我喜欢'
                    : playlistDetail.owned
                      ? 'PLAYLIST · 自建歌单'
                      : 'COLLECTION · 收藏歌单'
                }}
              </div>
              <h2 class="am-editorial-title">{{ playlistDetail.title }}</h2>
              <div class="am-editorial-meta">
                <span>{{ playlistDetail.author }}</span>
                <span>·</span>
                <span>共 {{ playlistDetail.trackCount }} 首曲目</span>
              </div>
              <p
                v-if="playlistDetail.description"
                class="am-editorial-bio"
                :class="{ expanded: bioExpanded }"
                @click="bioExpanded = !bioExpanded"
              >
                {{ playlistDetail.description }}
              </p>
              <div class="am-editorial-actions">
                <UiButton
                  variant="primary"
                  size="md"
                  pill
                  :disabled="!playlistDetail.tracks.length"
                  @click="handlePlayTrackList(playlistDetail.tracks)"
                >
                  <Play :size="14" fill="currentColor" />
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

          <div v-if="playlistDetail.tracks.length > 8" class="am-detail-filter-row">
            <div class="am-spotlight-capsule compact">
              <Search :size="14" class="am-spotlight-icon" />
              <input
                v-model="playlistTrackFilter"
                type="text"
                class="am-spotlight-input"
                placeholder="在当前歌单中筛选歌名、歌手或专辑…"
              />
              <button
                v-if="playlistTrackFilter"
                type="button"
                class="am-spotlight-clear"
                @click="playlistTrackFilter = ''"
              >
                <X :size="13" />
              </button>
            </div>
          </div>

          <TrackListSkeleton v-if="playlistDetail.loading" :rows="8" />
          <div v-else-if="filteredPlaylistTracks.length" class="am-album-tracklist">
            <TrackRow
              v-for="(track, idx) in filteredPlaylistTracks"
              :key="track.id"
              :track="track"
              :index="idx"
              @play="handlePlayTrackList(filteredPlaylistTracks, track)"
              @open-artist="
                (id, name) =>
                  openArtistDetailView(
                    { id: id || name || track.artist, name: name || track.artist, avatarUrl: track.artworkUrl },
                    { fromTab: 'library' },
                  )
              "
              @open-album="
                (id, title, cover, artist) =>
                  openAlbumDetailView(
                    {
                      id,
                      hash: track.hash,
                      title: title || track.albumTitle,
                      artistName: artist || track.artist,
                      artworkUrl: cover || track.artworkUrl,
                    },
                    { fromTab: 'library' },
                  )
              "
              @contextmenu="(ev) => openTrackContextMenu(ev, filteredPlaylistTracks, track, 'library')"
            />
            <div v-if="!playlistTrackFilter" ref="infiniteSentinelRef" class="am-infinite-sentinel">
              <template v-if="playlistDetail.loadingMore">
                <Loader2 :size="14" class="am-spin" />
                <span>正在加载更多曲目…</span>
              </template>
              <span v-else-if="!playlistDetail.hasMore && playlistDetail.tracks.length > 20">
                已加载全部 {{ playlistDetail.tracks.length }} 首曲目
              </span>
            </div>
          </div>
          <div v-else class="am-empty-inline">
            {{ playlistTrackFilter ? '没有匹配筛选条件的曲目' : '该歌单暂无曲目' }}
          </div>
        </div>

        <!-- ================================================================
             SUB-PAGE 2: Personal Cloud Disk Detail
             ================================================================ -->
        <div v-else-if="cloudDetail" key="cloud:root" class="am-tab-body am-detail-page">
          <nav class="am-breadcrumb-bar">
            <button type="button" class="am-back-pill" @click="closeSubPagesToRoot('library')">
              <ArrowLeft :size="14.5" />
              <span>我的曲库</span>
            </button>
          </nav>

          <div class="am-editorial-hero">
            <div class="am-editorial-art album am-editorial-art-fallback">
              <Cloud :size="46" />
            </div>
            <div class="am-editorial-copy">
              <div class="am-editorial-eyebrow">PERSONAL CLOUD · 个人音乐云盘</div>
              <h2 class="am-editorial-title">我的酷狗音乐云盘</h2>
              <div class="am-editorial-meta">
                <span>共 {{ cloudDetail.count }} 首云盘曲目</span>
                <template v-if="cloudDetail.maxSizeBytes > 0">
                  <span>·</span>
                  <span>
                    已用 {{ formatBytes(cloudDetail.sizeBytes) }} /
                    {{ formatBytes(cloudDetail.maxSizeBytes) }}
                  </span>
                </template>
              </div>
              <div class="am-editorial-actions">
                <UiButton
                  variant="primary"
                  size="md"
                  pill
                  :disabled="!cloudDetail.tracks.length"
                  @click="handlePlayTrackList(cloudDetail.tracks)"
                >
                  <Play :size="14" fill="currentColor" />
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
              @open-artist="
                (id, name) =>
                  openArtistDetailView(
                    { id: id || name || track.artist, name: name || track.artist, avatarUrl: track.artworkUrl },
                    { fromTab: 'library' },
                  )
              "
              @open-album="
                (id, title, cover, artist) =>
                  openAlbumDetailView(
                    {
                      id,
                      hash: track.hash,
                      title: title || track.albumTitle,
                      artistName: artist || track.artist,
                      artworkUrl: cover || track.artworkUrl,
                    },
                    { fromTab: 'library' },
                  )
              "
              @contextmenu="(ev) => openTrackContextMenu(ev, cloudDetail!.tracks, track, 'library')"
            />
            <div ref="infiniteSentinelRef" class="am-infinite-sentinel">
              <template v-if="cloudDetail.loadingMore">
                <Loader2 :size="14" class="am-spin" />
                <span>正在加载更多云盘曲目…</span>
              </template>
              <span v-else-if="!cloudDetail.hasMore && cloudDetail.tracks.length > 20">
                已加载全部 {{ cloudDetail.tracks.length }} 首云盘曲目
              </span>
            </div>
          </div>
          <div v-else class="am-empty-inline">你的酷狗音乐云盘暂无上传歌曲</div>
        </div>

        <!-- ================================================================
             SUB-PAGE 3: Editorial Artist Detail
             ================================================================ -->
        <div
          v-else-if="artistDetail"
          :key="`artist:${artistDetail.artist.id}`"
          class="am-tab-body am-detail-page"
        >
          <nav class="am-breadcrumb-bar">
            <button type="button" class="am-back-pill" @click="handleBackFromArtist">
              <ArrowLeft :size="14.5" />
              <span>{{ crossTabOrigin ? crossTabOrigin.label : '歌手与专辑' }}</span>
            </button>
          </nav>

          <div class="am-editorial-hero">
            <div
              v-if="artistDetail.artist.avatarUrl"
              class="am-editorial-glow"
              :style="{ backgroundImage: `url(${artistDetail.artist.avatarUrl})` }"
            />
            <img
              v-if="artistDetail.artist.avatarUrl"
              :src="artistDetail.artist.avatarUrl"
              alt=""
              class="am-editorial-art artist"
            />
            <div v-else class="am-editorial-art artist am-editorial-art-fallback">
              <UserRound :size="46" />
            </div>

            <div class="am-editorial-copy">
              <div class="am-editorial-eyebrow">ARTIST · 歌手主页</div>
              <h2 class="am-editorial-title">{{ artistDetail.artist.name }}</h2>
              <div class="am-editorial-meta">
                <span v-if="artistDetail.artist.songCount">{{ artistDetail.artist.songCount }} 首单曲</span>
                <template v-if="artistDetail.artist.songCount && artistDetail.artist.albumCount">
                  <span>·</span>
                </template>
                <span v-if="artistDetail.artist.albumCount">{{ artistDetail.artist.albumCount }} 张专辑</span>
              </div>
              <p
                v-if="artistDetail.artist.description"
                class="am-editorial-bio"
                :class="{ expanded: bioExpanded }"
                @click="bioExpanded = !bioExpanded"
              >
                {{ artistDetail.artist.description }}
              </p>
              <div class="am-editorial-actions">
                <UiButton
                  variant="primary"
                  size="md"
                  pill
                  :disabled="!artistDetail.topTracks.length"
                  @click="handlePlayTrackList(artistDetail.topTracks)"
                >
                  <Play :size="14" fill="currentColor" />
                  <span>播放热门代表作</span>
                </UiButton>
              </div>
            </div>
          </div>

          <TrackListSkeleton v-if="artistDetail.loading" :rows="6" />
          <template v-else>
            <div v-if="artistDetail.topTracks.length" class="am-section">
              <div class="am-section-head">
                <h3 class="am-section-title">热门单曲</h3>
              </div>
              <div class="am-tracks-two-col">
                <TrackRow
                  v-for="(track, idx) in artistDetail.topTracks"
                  :key="track.id"
                  :track="track"
                  :index="idx"
                  @play="handlePlayTrackList(artistDetail.topTracks, track)"
                  @open-album="
                    (id, title, cover, artist) =>
                      openAlbumDetailView(
                        {
                          id,
                          hash: track.hash,
                          title: title || track.albumTitle,
                          artistName: artist || track.artist,
                          artistId: artistDetail!.artist.id,
                          artworkUrl: cover || track.artworkUrl,
                        },
                        { fromArtist: true },
                      )
                  "
                  @contextmenu="(ev) => openTrackContextMenu(ev, artistDetail!.topTracks, track)"
                />
              </div>
            </div>

            <div v-if="artistDetail.albums.length" class="am-section">
              <div class="am-section-head">
                <h3 class="am-section-title">代表专辑</h3>
              </div>
              <div class="am-cover-grid">
                <ArtworkCard
                  v-for="alb in artistDetail.albums"
                  :key="alb.id"
                  :title="alb.title"
                  :subtitle="alb.releaseDate || alb.artistName"
                  :artwork-url="alb.artworkUrl"
                  @open="
                    openAlbumDetailView(
                      {
                        id: alb.id,
                        title: alb.title,
                        artistName: alb.artistName,
                        artistId: artistDetail!.artist.id,
                        artworkUrl: alb.artworkUrl,
                      },
                      { fromArtist: true },
                    )
                  "
                />
              </div>
            </div>
          </template>
        </div>

        <!-- ================================================================
             SUB-PAGE 4: Editorial Album Detail
             ================================================================ -->
        <div
          v-else-if="albumDetail"
          :key="`album:${albumDetail.album.id}`"
          class="am-tab-body am-detail-page"
        >
          <nav class="am-breadcrumb-bar">
            <button type="button" class="am-back-pill" @click="handleBackFromAlbum">
              <ArrowLeft :size="14.5" />
              <span>
                {{
                  previousArtistBeforeAlbum
                    ? previousArtistBeforeAlbum.name
                    : crossTabOrigin
                      ? crossTabOrigin.label
                      : '歌手与专辑'
                }}
              </span>
            </button>
            <button
              v-if="previousArtistBeforeAlbum"
              type="button"
              class="am-crumb-root"
              @click="closeSubPagesToRoot('explore')"
            >
              返回探索首页
            </button>
          </nav>

          <div class="am-editorial-hero">
            <div
              v-if="albumDetail.album.artworkUrl"
              class="am-editorial-glow"
              :style="{ backgroundImage: `url(${albumDetail.album.artworkUrl})` }"
            />
            <img
              v-if="albumDetail.album.artworkUrl"
              :src="albumDetail.album.artworkUrl"
              alt=""
              class="am-editorial-art album"
            />
            <div v-else class="am-editorial-art album am-editorial-art-fallback">
              <Disc3 :size="46" />
            </div>

            <div class="am-editorial-copy">
              <div class="am-editorial-eyebrow">ALBUM · 专辑详情</div>
              <h2 class="am-editorial-title">{{ albumDetail.album.title }}</h2>
              <div class="am-editorial-meta">
                <button
                  v-if="albumDetail.album.artistName"
                  type="button"
                  class="am-author-link"
                  @click="
                    openArtistDetailView({
                      id: albumDetail.album.artistId || albumDetail.album.artistName,
                      name: albumDetail.album.artistName,
                    })
                  "
                >
                  {{ albumDetail.album.artistName }}
                </button>
                <template v-if="albumDetail.album.releaseDate">
                  <span>·</span>
                  <span>{{ albumDetail.album.releaseDate }}</span>
                </template>
                <template v-if="albumDetail.tracks.length">
                  <span>·</span>
                  <span>{{ albumDetail.tracks.length }} 首曲目</span>
                </template>
              </div>
              <p
                v-if="albumDetail.album.description"
                class="am-editorial-bio"
                :class="{ expanded: bioExpanded }"
                @click="bioExpanded = !bioExpanded"
              >
                {{ albumDetail.album.description }}
              </p>
              <div class="am-editorial-actions">
                <UiButton
                  variant="primary"
                  size="md"
                  pill
                  :disabled="!albumDetail.tracks.length"
                  @click="handlePlayTrackList(albumDetail.tracks)"
                >
                  <Play :size="14" fill="currentColor" />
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
              @open-artist="
                (id, name) =>
                  openArtistDetailView({
                    id: id || name || track.artist,
                    name: name || track.artist,
                    avatarUrl: track.artworkUrl,
                  })
              "
              @contextmenu="(ev) => openTrackContextMenu(ev, albumDetail!.tracks, track)"
            />
          </div>
          <div v-else class="am-empty-inline">该专辑暂无曲目</div>
        </div>

        <!-- ================================================================
             TAB 1: 我的曲库 (Visual Apple Music Playlist Library + Cloud Disk)
             ================================================================ -->
        <section v-else-if="currentTab === 'library'" key="tab:library" class="am-tab-body">
          <template v-if="state?.signedIn">
            <div class="am-library-toolbar">
              <div class="am-filter-pills">
                <button
                  type="button"
                  class="am-pill"
                  :class="{ active: libraryFilter === 'all' }"
                  @click="libraryFilter = 'all'"
                >
                  全部 ({{ state.kgPlaylists?.length || 0 }})
                </button>
                <button
                  type="button"
                  class="am-pill"
                  :class="{ active: libraryFilter === 'owned' }"
                  @click="libraryFilter = 'owned'"
                >
                  自建
                </button>
                <button
                  type="button"
                  class="am-pill"
                  :class="{ active: libraryFilter === 'collected' }"
                  @click="libraryFilter = 'collected'"
                >
                  收藏
                </button>
              </div>

              <div class="am-library-actions">
                <UiButton variant="primary" size="sm" pill @click="syncLikesModalOpen = true">
                  <Heart :size="13" />
                  <span>同步我喜欢</span>
                </UiButton>
                <UiButton variant="secondary" size="sm" pill @click="openPushModal">
                  <Upload :size="13" />
                  <span>推送本地歌单</span>
                </UiButton>
                <UiButton variant="secondary" size="sm" pill @click="createModalOpen = true">
                  <Plus :size="13" />
                  <span>新建歌单</span>
                </UiButton>
                <UiButton variant="ghost" size="sm" pill @click="openImportDialog()">
                  <Link2 :size="13" />
                  <span>链接导入</span>
                </UiButton>
              </div>
            </div>

            <!-- Personal Cloud Disk Entry Card -->
            <div class="am-cloud-entry" @click="openCloudDriveView(false)">
              <div class="am-cloud-left">
                <div class="am-cloud-icon">
                  <Cloud :size="20" />
                </div>
                <div class="am-cloud-info">
                  <strong>个人音乐云盘</strong>
                  <span>
                    <template v-if="state.cloudSummary">
                      共 {{ state.cloudSummary.count }} 首私藏云盘曲目
                      <template v-if="state.cloudSummary.maxSizeBytes > 0">
                        · 已用 {{ formatBytes(state.cloudSummary.sizeBytes) }} /
                        {{ formatBytes(state.cloudSummary.maxSizeBytes) }}
                      </template>
                    </template>
                    <template v-else>点击浏览并直连播放你的酷狗音乐云盘私藏曲目</template>
                  </span>
                </div>
              </div>
              <ChevronRight :size="16" class="am-fg-muted" />
            </div>

            <div v-if="filteredKgPlaylists.length" class="am-cover-grid">
              <ArtworkCard
                v-for="pl in filteredKgPlaylists"
                :key="pl.id"
                :title="pl.name"
                :subtitle="`${pl.trackCount} 首 · ${pl.owned ? '自建' : pl.author}`"
                :artwork-url="pl.artworkUrl"
                :favorite-card="Boolean(pl.isFavorite)"
                :badge="pl.isFavorite ? '我喜欢' : undefined"
                separate-play-action
                :play-loading="playingPlaylistId === pl.id"
                show-menu-button
                @prefetch="prefetchPlaylistAction({ id: pl.id, listid: pl.listid }).catch(() => {})"
                @open="openPlaylistDetailView(pl)"
                @play="handleDirectPlayPlaylist(pl)"
                @contextmenu="(ev) => openPlaylistContextMenu(ev, pl)"
              />
            </div>
            <div v-else class="am-empty-box">
              <Disc3 :size="28" />
              <h3>当前筛选下暂无歌单</h3>
              <p>你可以切换筛选标签，或点击上方「新建歌单」创建酷狗自建歌单</p>
            </div>
          </template>

          <div v-else class="am-empty-box">
            <Sparkles :size="28" />
            <h3>
              {{
                state?.authExpired
                  ? '酷狗账号登录凭据已过期'
                  : '登录酷狗音乐，连接你的个人曲库与音乐云盘'
              }}
            </h3>
            <p>
              支持酷狗 App 扫码、微信扫码与 Cookie 凭据登录，解锁「我喜欢」双向同步、自建歌单管理、个人音乐云盘与每日概念版 VIP 签到。
            </p>
            <div class="am-empty-actions">
              <UiButton variant="primary" size="md" pill :loading="reloginBusy" @click="handleOpenRelogin">
                <span>{{ state?.authExpired ? '重新登录酷狗账号' : '立即登录酷狗账号' }}</span>
              </UiButton>
              <UiButton variant="secondary" size="md" pill @click="openImportDialog()">
                <Link2 :size="14" />
                <span>免登录导入公开歌单链接</span>
              </UiButton>
              <UiButton variant="secondary" size="md" pill @click="handleSelectTab('explore')">
                <Mic2 :size="14" />
                <span>浏览热门歌手与专辑</span>
              </UiButton>
            </div>
          </div>
        </section>

        <!-- ================================================================
             TAB 2: 听歌报告 (Apple Music Replay × Shadcn Footprint)
             ================================================================ -->
        <section v-else-if="currentTab === 'report'" key="tab:report" class="am-tab-body">
          <template v-if="state?.signedIn">
            <div class="am-scrobble-strip">
              <div class="am-scrobble-left">
                <span
                  class="am-scrobble-dot"
                  :class="{ active: state.scrobbleStatus?.enabled }"
                />
                <div class="am-scrobble-copy">
                  <div class="am-scrobble-title">
                    听歌历史与等级时长实时回传：{{
                      state.scrobbleStatus?.enabled ? '已开启' : '已关闭'
                    }}
                  </div>
                  <div class="am-scrobble-sub">
                    本次会话已回传 {{ state.scrobbleStatus?.sessionReportedCount || 0 }} 首（{{
                      Math.round((state.scrobbleStatus?.sessionReportedSeconds || 0) / 60)
                    }}
                    分钟）
                    <template v-if="state.scrobbleStatus?.lastTrackTitle">
                      · 最近回传：《{{ state.scrobbleStatus.lastTrackTitle }}》
                    </template>
                  </div>
                </div>
              </div>
              <UiButton
                variant="secondary"
                size="sm"
                pill
                :loading="busyTask"
                @click="runTask(() => refreshReportAction(), '已刷新听歌报告')"
              >
                <RefreshCw v-if="!busyTask" :size="13" />
                <span>刷新报告</span>
              </UiButton>
            </div>

            <TrackListSkeleton
              v-if="(reportLoading || busyTask) && !state.listeningReport?.loaded"
              :rows="6"
            />
            <template v-else>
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
                  <span class="am-stat-foot">
                    距离下一等级进度 {{ state.listeningReport?.progress ?? 0 }}%
                  </span>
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
                        :style="{
                          height: `${Math.max(12, Math.round((bar.value / maxBarValue) * 100))}%`,
                        }"
                      />
                    </div>
                    <span class="am-replay-bar-val">{{ bar.value }}</span>
                    <span class="am-replay-bar-lbl">{{ bar.label }}</span>
                  </div>
                </div>
              </div>

              <!-- Recent vs Rank Tracks -->
              <div class="am-section">
                <div class="am-section-head">
                  <UiTabs
                    :model-value="reportListMode"
                    :options="[
                      {
                        value: 'recent',
                        label: '最近播放',
                        badge: state.listeningReport?.recentTracks?.length || undefined,
                      },
                      {
                        value: 'rank',
                        label: '常听排行',
                        badge: state.listeningReport?.rankTracks?.length || undefined,
                      },
                    ]"
                    size="sm"
                    @update:model-value="(v) => (reportListMode = v as any)"
                  />
                  <UiButton
                    v-if="activeReportTracks.length"
                    variant="secondary"
                    size="sm"
                    pill
                    @click="handlePlayTrackList(activeReportTracks)"
                  >
                    <Play :size="12.5" fill="currentColor" />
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
                    @open-artist="
                      (id, name) =>
                        openArtistDetailView(
                          {
                            id: id || name || track.artist,
                            name: name || track.artist,
                            avatarUrl: track.artworkUrl,
                          },
                          { fromTab: 'report' },
                        )
                    "
                    @open-album="
                      (id, title, cover, artist) =>
                        openAlbumDetailView(
                          {
                            id,
                            hash: track.hash,
                            title: title || track.albumTitle,
                            artistName: artist || track.artist,
                            artworkUrl: cover || track.artworkUrl,
                          },
                          { fromTab: 'report' },
                        )
                    "
                    @contextmenu="(ev) => openTrackContextMenu(ev, activeReportTracks, track, 'report')"
                  />
                </div>
                <div v-else class="am-empty-inline">
                  {{
                    reportLoading
                      ? '正在从酷狗音乐同步听歌等级与云端播放足迹…'
                      : '暂无云端听歌记录，播放任意酷狗曲目后将自动同步并在此展示'
                  }}
                </div>
              </div>
            </template>
          </template>

          <div v-else class="am-empty-box">
            <Sparkles :size="28" />
            <h3>登录查看你的酷狗听歌等级与时长报告</h3>
            <p>播放酷狗歌曲自动同步云端播放足迹并实时累积官方听歌等级时长</p>
            <UiButton variant="primary" size="md" pill :loading="reloginBusy" @click="handleOpenRelogin">
              <span>{{ state?.authExpired ? '重新登录酷狗账号' : '立即登录酷狗账号' }}</span>
            </UiButton>
          </div>
        </section>

        <!-- ================================================================
             TAB 3: 歌手与专辑 (Spotlight Capsule + Circular Artist Gallery)
             ================================================================ -->
        <section v-else-if="currentTab === 'explore'" key="tab:explore" class="am-tab-body">
          <div class="am-spotlight-header">
            <form class="am-spotlight-capsule" @submit.prevent="handleSearchExplore">
              <Search :size="15" class="am-spotlight-icon" />
              <input
                v-model="searchKeyword"
                type="text"
                class="am-spotlight-input"
                placeholder="搜索酷狗歌手或专辑名称…"
              />
              <button
                v-if="searchKeyword"
                type="button"
                class="am-spotlight-clear"
                aria-label="清空搜索"
                @click="clearExploreSearch"
              >
                <X :size="13" />
              </button>
              <button
                type="submit"
                class="am-spotlight-submit"
                :disabled="busyTask || !searchKeyword.trim()"
              >
                搜索
              </button>
            </form>
          </div>

          <!-- Current Playing Context Card -->
          <div v-if="state?.currentPlaying" class="am-nowplaying-card">
            <div class="am-nowplaying-left">
              <img
                v-if="state.currentPlaying.artworkUrl"
                :src="state.currentPlaying.artworkUrl"
                alt=""
                class="am-nowplaying-art"
              />
              <div v-else class="am-nowplaying-art fallback">
                <Disc3 :size="22" />
              </div>
              <div class="am-nowplaying-meta">
                <div class="am-nowplaying-eyebrow">
                  <span class="am-eq"><span /><span /><span /><span /></span>
                  <span>正在播放</span>
                </div>
                <div class="am-nowplaying-title">{{ state.currentPlaying.title }}</div>
                <div class="am-nowplaying-sub">{{ state.currentPlaying.artistName }}</div>
              </div>
            </div>
            <div class="am-nowplaying-actions">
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
                <span>歌手主页</span>
                <ChevronRight :size="13.5" />
              </UiButton>
              <UiButton
                v-if="state.currentPlaying.albumId || state.currentPlaying.trackId"
                variant="outline"
                size="sm"
                pill
                @click="
                  openAlbumDetailView({
                    id: state.currentPlaying!.albumId || '',
                    hash: state.currentPlaying!.trackId,
                    title: state.currentPlaying!.albumTitle || '所属专辑',
                    artistName: state.currentPlaying!.artistName,
                    artworkUrl: state.currentPlaying!.artworkUrl,
                  })
                "
              >
                <span>所属专辑</span>
                <ChevronRight :size="13.5" />
              </UiButton>
            </div>
          </div>

          <!-- Search Results -->
          <template v-if="state?.searchResults?.keyword">
            <div v-if="state.searchResults.artists.length" class="am-section">
              <div class="am-section-head">
                <h3 class="am-section-title">歌手结果 · “{{ state.searchResults.keyword }}”</h3>
              </div>
              <div class="am-artist-grid">
                <button
                  v-for="ar in state.searchResults.artists"
                  :key="ar.id"
                  type="button"
                  class="am-artist-circle-card"
                  @click="
                    openArtistDetailView({ id: ar.id, name: ar.name, avatarUrl: ar.avatarUrl })
                  "
                >
                  <img v-if="ar.avatarUrl" :src="ar.avatarUrl" :alt="ar.name" loading="lazy" />
                  <div v-else class="am-artist-circle-fallback">
                    <UserRound :size="30" />
                  </div>
                  <span class="am-artist-cname">{{ ar.name }}</span>
                  <span class="am-artist-csub">
                    {{ ar.albumCount ? `${ar.albumCount} 张专辑` : '酷狗歌手' }}
                  </span>
                </button>
              </div>
            </div>

            <div v-if="state.searchResults.albums.length" class="am-section">
              <div class="am-section-head">
                <h3 class="am-section-title">专辑结果</h3>
              </div>
              <div class="am-cover-grid">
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
            </div>
          </template>

          <!-- Curated Popular Artists Circular Portrait Gallery -->
          <div class="am-section" :style="{ marginTop: state?.currentPlaying ? '26px' : '18px' }">
            <div class="am-section-head">
              <h3 class="am-section-title">热门歌手</h3>
              <span class="am-section-sub">点击任一歌手浏览热门代表单曲与完整专辑</span>
            </div>
            <div class="am-artist-grid">
              <button
                v-for="ar in CURATED_ARTISTS"
                :key="ar.id"
                type="button"
                class="am-artist-circle-card"
                @click="
                  openArtistDetailView({
                    id: ar.id,
                    name: ar.name,
                    avatarUrl: ar.avatarUrl,
                  })
                "
              >
                <img :src="ar.avatarUrl" :alt="ar.name" loading="lazy" />
                <span class="am-artist-cname">{{ ar.name }}</span>
                <span class="am-artist-csub">{{ ar.tag }}</span>
              </button>
            </div>
          </div>
        </section>

        <!-- ================================================================
             TAB 4: 偏好设置 (Clean macOS / Shadcn Grouped Card + Disclaimer)
             ================================================================ -->
        <section v-else key="tab:settings" class="am-tab-body">
          <div class="am-settings-panel">
            <div class="am-setting-row">
              <div>
                <div class="am-setting-title">红心实时同步</div>
                <div class="am-setting-desc">
                  在播放器或列表中点亮红心时，自动同步到已登录的酷狗音乐「我喜欢」
                </div>
              </div>
              <UiSwitch
                :model-value="state?.settings?.syncLikeOnHeart ?? true"
                @change="(v) => updateSettingsAction({ syncLikeOnHeart: v })"
              />
            </div>

            <div class="am-setting-row">
              <div>
                <div class="am-setting-title">听歌记录与等级时长实时回传</div>
                <div class="am-setting-desc">
                  播放酷狗歌曲自动上报云端播放历史并累积官方听歌等级时长
                </div>
              </div>
              <UiSwitch
                :model-value="state?.settings?.syncListeningHistory ?? true"
                @change="(v) => updateSettingsAction({ syncListeningHistory: v })"
              />
            </div>

            <div class="am-setting-row">
              <div>
                <div class="am-setting-title">个人音乐云盘优先播放</div>
                <div class="am-setting-desc">
                  已上传至个人云盘的曲目或标准版权受限时，自动尝试个人音乐云盘直链播放
                </div>
              </div>
              <UiSwitch
                :model-value="state?.settings?.preferCloudDrive ?? true"
                @change="(v) => updateSettingsAction({ preferCloudDrive: v })"
              />
            </div>

            <div class="am-setting-row">
              <div>
                <div class="am-setting-title">KRC 逐字卡拉 OK 歌词</div>
                <div class="am-setting-desc">启用 KRC 逐字时间轴解码，驱动全屏歌词逐字高亮跳动</div>
              </div>
              <UiSwitch
                :model-value="state?.settings?.enableKrcWordTiming ?? true"
                @change="(v) => updateSettingsAction({ enableKrcWordTiming: v })"
              />
            </div>

            <div class="am-setting-row">
              <div>
                <div class="am-setting-title">外语译文与逐字罗马音</div>
                <div class="am-setting-desc">自动解析 KRC 内嵌多语言译文及逐字罗马音注音</div>
              </div>
              <UiSwitch
                :model-value="state?.settings?.enableTranslation ?? true"
                @change="(v) => updateSettingsAction({ enableTranslation: v, enableRomanization: v })"
              />
            </div>

            <div class="am-setting-row last">
              <div>
                <div class="am-setting-title">无会员权限时允许播放试听片段</div>
                <div class="am-setting-desc">
                  默认关闭以便自动触发宿主跨源换源；开启后在无权限时回退播放官方试听片段
                </div>
              </div>
              <UiSwitch
                :model-value="state?.settings?.allowTrialFallback ?? false"
                @change="(v) => updateSettingsAction({ allowTrialFallback: v })"
              />
            </div>
          </div>

          <div class="am-hub-disclaimer">
            <div class="am-hub-disclaimer-title">免责声明</div>
            <p class="am-hub-disclaimer-intro">
              本插件仅用于访问、处理与播放你本人合法获取或拥有合法授权的音频与个人曲库（如本人账号购买、订阅或合法上传至个人云盘的音乐），目的是让这些内容能在你自己的设备上正常聆听与管理。
            </p>
            <ul class="am-hub-disclaimer-list">
              <li>请勿用于绕过付费、批量抓取、传播他人作品或任何侵犯版权的用途。</li>
              <li>实时解码或处理的音频与歌词内容仍受原始版权及平台协议约束，不因传输或格式处理而改变。</li>
              <li>使用者需自行承担合规使用责任；项目作者不对任何违规或滥用行为负责。</li>
            </ul>
          </div>
        </section>
      </Transition>
    </div>

    <!-- Modal 1: Sync KuGou Favorites -> Local "我的喜欢" -->
    <UiModal
      :open="syncLikesModalOpen"
      title="同步酷狗音乐「我喜欢」"
      description="将你酷狗音乐账号中的红心收藏曲目同步至澜音本地「我的喜欢」歌单。"
      max-width="430px"
      @close="syncLikesModalOpen = false"
    >
      <label class="am-modal-option-row">
        <div>
          <div class="am-setting-title">清理本地已取消收藏的酷狗曲目</div>
          <div class="am-setting-desc">仅影响酷狗音源曲目，不会删除其他音源的本地喜欢歌曲</div>
        </div>
        <UiSwitch :model-value="syncRemoveStale" @change="(v) => (syncRemoveStale = v)" />
      </label>
      <template #footer>
        <UiButton variant="ghost" size="md" @click="syncLikesModalOpen = false">取消</UiButton>
        <UiButton variant="primary" size="md" :loading="busyTask" @click="handleConfirmSyncLikes">
          开始同步
        </UiButton>
      </template>
    </UiModal>

    <!-- Modal 2: Two-Column Push Studio (Local Playlist -> KuGou Playlist) -->
    <UiModal
      :open="pushModalOpen"
      title="推送本地歌单到酷狗音乐"
      description="自动匹配酷狗曲库并将澜音本地歌单同步写入所选酷狗自建歌单。"
      max-width="560px"
      @close="pushModalOpen = false"
    >
      <div class="am-push-studio">
        <div class="am-push-col">
          <div class="am-push-col-title">1. 选择澜音本地歌单</div>
          <div class="am-pick-list">
            <button
              v-for="lp in state?.localPlaylists || []"
              :key="lp.id"
              type="button"
              class="am-pick-item"
              :class="{ selected: selectedLocalPlaylistId === lp.id }"
              @click="selectedLocalPlaylistId = lp.id"
            >
              <div class="am-pick-main">
                <span class="am-pick-name">{{ lp.name }}</span>
                <span class="am-pick-sub">{{ lp.trackCount }} 首曲目</span>
              </div>
              <Check v-if="selectedLocalPlaylistId === lp.id" :size="15" class="am-pick-check" />
            </button>
            <div v-if="!(state?.localPlaylists || []).length" class="am-pick-empty">
              未读取到本地歌单
            </div>
          </div>
        </div>

        <div class="am-push-arrow">
          <ArrowRight :size="18" />
        </div>

        <div class="am-push-col">
          <div class="am-push-col-title">2. 选择目标酷狗歌单</div>
          <div class="am-pick-list">
            <button
              v-for="kp in ownedKgPlaylists"
              :key="kp.id"
              type="button"
              class="am-pick-item"
              :class="{ selected: selectedTargetKgListId === kp.listid }"
              @click="selectedTargetKgListId = kp.listid || 0"
            >
              <div class="am-pick-main">
                <span class="am-pick-name">{{ kp.name }}</span>
                <span class="am-pick-sub">{{ kp.trackCount }} 首曲目</span>
              </div>
              <Check
                v-if="selectedTargetKgListId === kp.listid"
                :size="15"
                class="am-pick-check"
              />
            </button>
            <div v-if="!ownedKgPlaylists.length" class="am-pick-empty">暂无酷狗自建歌单</div>
          </div>
        </div>
      </div>
      <template #footer>
        <UiButton variant="ghost" size="md" @click="pushModalOpen = false">取消</UiButton>
        <UiButton
          variant="primary"
          size="md"
          :loading="busyTask"
          :disabled="!selectedLocalPlaylistId || !selectedTargetKgListId"
          @click="handlePushLocalSubmit"
        >
          开始推送
        </UiButton>
      </template>
    </UiModal>

    <!-- Modal 3: Create New KuGou Playlist -->
    <UiModal
      :open="createModalOpen"
      title="新建酷狗音乐歌单"
      description="在当前登录的酷狗音乐账号下创建一个新的自建歌单。"
      max-width="400px"
      @close="createModalOpen = false"
    >
      <form @submit.prevent="handleCreatePlaylistSubmit">
        <input
          v-model="newPlaylistName"
          type="text"
          class="am-input"
          placeholder="输入新歌单名称…"
          autofocus
        />
      </form>
      <template #footer>
        <UiButton variant="ghost" size="md" @click="createModalOpen = false">取消</UiButton>
        <UiButton
          variant="primary"
          size="md"
          :loading="busyTask"
          :disabled="!newPlaylistName.trim()"
          @click="handleCreatePlaylistSubmit"
        >
          创建
        </UiButton>
      </template>
    </UiModal>

    <!-- Modal 4: Confirm Delete Owned KuGou Playlist -->
    <UiModal
      :open="!!pendingDeletePlaylist"
      title="删除自建歌单"
      :description="`确定要在酷狗音乐中永久删除自建歌单「${pendingDeletePlaylist?.name || ''}」吗？此操作不可撤销。`"
      max-width="400px"
      @close="pendingDeletePlaylist = null"
    >
      <template #footer>
        <UiButton variant="ghost" size="md" @click="pendingDeletePlaylist = null">取消</UiButton>
        <UiButton
          variant="destructive"
          size="md"
          :loading="busyTask"
          @click="handleConfirmDeletePlaylist"
        >
          确认删除
        </UiButton>
      </template>
    </UiModal>

    <UiContextMenu
      :open="ctxMenu.open"
      :x="ctxMenu.x"
      :y="ctxMenu.y"
      :header="ctxMenu.header"
      :items="ctxMenu.items"
      @close="closeCtxMenu"
      @select="handleCtxMenuSelect"
    />
  </div>
</template>

<style scoped>
/* Sticky Frosted Top Bar */
.am-hub-sticky {
  position: sticky;
  top: 0;
  z-index: 20;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  overflow-x: clip;
  background: var(--am-header-glass);
  backdrop-filter: blur(22px) saturate(180%);
  -webkit-backdrop-filter: blur(22px) saturate(180%);
  border-bottom: 1px solid var(--am-hairline);
}

.am-hub-sticky-inner {
  width: 100%;
  min-width: 0;
  padding: 13px 2rem;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.am-hub-top-row {
  display: contents;
}

.am-hub-mobile-actions {
  display: none;
}

@media (max-width: 780px) {
  .am-hub-sticky-inner {
    padding: 11px 16px;
  }
}

.am-profile-chip {
  display: flex;
  align-items: center;
  gap: 11px;
  min-width: 0;
}

.am-profile-avatar {
  width: 40px;
  height: 40px;
  border-radius: 50%;
  object-fit: cover;
  flex-shrink: 0;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.16);
}

.am-profile-avatar.fallback {
  background: var(--am-accent-soft);
  color: var(--am-accent);
  display: flex;
  align-items: center;
  justify-content: center;
}

.am-profile-meta {
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.am-profile-name-row {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex-wrap: wrap;
}

.am-profile-name {
  font-size: 14.5px;
  font-weight: 670;
  letter-spacing: -0.01em;
  color: var(--am-fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.am-profile-sub {
  font-size: 11.5px;
  color: var(--am-fg-secondary);
  margin-top: 1px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.am-hub-nav-right {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  max-width: 100%;
  flex-wrap: wrap;
}

.am-live-radio-pill {
  height: 30px;
  padding: 0 11px;
  border-radius: 999px;
  border: 1px solid var(--am-danger-soft);
  background: var(--am-danger-soft);
  color: var(--am-danger);
  font: inherit;
  font-size: 11.5px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  cursor: pointer;
  transition: transform 140ms var(--am-spring);
}

.am-live-radio-pill.compact {
  height: 28px;
  padding: 0 9px;
  gap: 4px;
}

.am-live-radio-pill:hover {
  transform: scale(1.02);
}

/* Mobile & Narrow Container Compact 2-Row Sticky Header */
@media (max-width: 680px) {
  .am-hub-sticky-inner {
    padding: 8px 12px 8px;
    flex-direction: column;
    align-items: stretch;
    gap: 7px;
  }
  .am-hub-top-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
    width: 100%;
  }
  .am-profile-chip {
    flex: 1 1 0%;
    gap: 9px;
  }
  .am-profile-avatar {
    width: 32px;
    height: 32px;
  }
  .am-profile-name-row {
    flex-wrap: nowrap;
    gap: 6px;
  }
  .am-profile-name {
    font-size: 13.5px;
  }
  .am-profile-sub {
    display: none;
  }
  .am-hub-mobile-actions {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex-shrink: 0;
  }
  .am-desktop-only-action {
    display: none !important;
  }
  .am-hub-nav-right {
    width: 100%;
  }
  .am-hub-main-tabs {
    display: flex !important;
    width: 100%;
  }
}

.am-viewport.is-mobile .am-hub-sticky-inner {
  padding: 8px 12px 8px;
  flex-direction: column;
  align-items: stretch;
  gap: 7px;
}
.am-viewport.is-mobile .am-hub-top-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  width: 100%;
}
.am-viewport.is-mobile .am-profile-chip {
  flex: 1 1 0%;
  gap: 9px;
}
.am-viewport.is-mobile .am-profile-avatar {
  width: 32px;
  height: 32px;
}
.am-viewport.is-mobile .am-profile-name-row {
  flex-wrap: nowrap;
  gap: 6px;
}
.am-viewport.is-mobile .am-profile-name {
  font-size: 13.5px;
}
.am-viewport.is-mobile .am-profile-sub {
  display: none;
}
.am-viewport.is-mobile .am-hub-mobile-actions {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}
.am-viewport.is-mobile .am-desktop-only-action {
  display: none !important;
}
.am-viewport.is-mobile .am-hub-nav-right {
  width: 100%;
}
.am-viewport.is-mobile .am-hub-main-tabs {
  display: flex !important;
  width: 100%;
}

.am-tab-body {
  padding-top: 18px;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  overflow-x: clip;
}

@media (max-width: 680px) {
  .am-tab-body {
    padding-top: 12px;
  }
}

.am-viewport.is-mobile .am-tab-body {
  padding-top: 12px;
}

/* Tab 1: My Library Toolbar & Cloud Entry */
.am-library-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  margin-bottom: 16px;
  min-width: 0;
  flex-wrap: wrap;
}

.am-filter-pills {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  overflow-x: auto;
  scrollbar-width: none;
}

.am-filter-pills::-webkit-scrollbar {
  display: none;
}

.am-pill {
  height: 30px;
  padding: 0 13px;
  border-radius: 999px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--am-fg-secondary);
  font: inherit;
  font-size: 12.5px;
  font-weight: 560;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  transition:
    background-color 160ms var(--am-spring),
    color 160ms ease;
}

.am-pill:hover {
  background: var(--am-surface-hover);
  color: var(--am-fg);
}

.am-pill.active {
  background: var(--am-muted-surface);
  color: var(--am-fg);
  font-weight: 630;
}

.am-library-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}

@media (max-width: 680px) {
  .am-library-toolbar {
    flex-direction: column;
    align-items: stretch;
    gap: 10px;
    margin-bottom: 12px;
  }
  .am-library-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 7px;
    width: 100%;
  }
  .am-library-actions > * {
    width: 100%;
    min-width: 0;
  }
}

.am-viewport.is-mobile .am-library-toolbar {
  flex-direction: column;
  align-items: stretch;
  gap: 10px;
  margin-bottom: 12px;
}
.am-viewport.is-mobile .am-library-actions {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 7px;
  width: 100%;
}
.am-viewport.is-mobile .am-library-actions > * {
  width: 100%;
  min-width: 0;
}

.am-cloud-entry {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 13px 16px;
  margin-bottom: 20px;
  border-radius: 14px;
  border: 1px solid var(--am-border);
  background: var(--am-surface-solid);
  cursor: pointer;
  min-width: 0;
  max-width: 100%;
  transition:
    border-color 180ms var(--am-spring),
    transform 180ms var(--am-spring);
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
  flex: 1 1 0%;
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
  overflow-wrap: anywhere;
}

.am-fg-muted {
  color: var(--am-fg-muted);
  flex-shrink: 0;
}

@media (max-width: 680px) {
  .am-cloud-entry {
    padding: 11px 13px;
    margin-bottom: 14px;
  }
}

/* Empty States */
.am-empty-box {
  margin-top: 24px;
  padding: 48px 24px;
  border-radius: 18px;
  border: 1px dashed var(--am-border-strong);
  background: var(--am-surface);
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 10px;
  color: var(--am-fg-secondary);
}

@media (max-width: 640px) {
  .am-empty-box {
    margin-top: 14px;
    padding: 32px 16px;
  }
}

.am-empty-box h3 {
  margin: 4px 0 0;
  font-size: 16.5px;
  font-weight: 670;
  color: var(--am-fg);
}

.am-empty-box p {
  margin: 0;
  max-width: 460px;
  font-size: 13px;
  line-height: 1.55;
}

.am-empty-actions {
  margin-top: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  flex-wrap: wrap;
}

.am-empty-inline {
  margin-top: 18px;
  padding: 28px 16px;
  border-radius: 14px;
  background: var(--am-muted-surface);
  text-align: center;
  font-size: 13px;
  color: var(--am-fg-muted);
}

/* Spotlight Search Capsule & Now Playing Card */
.am-spotlight-header {
  display: flex;
  align-items: center;
  margin-bottom: 18px;
  min-width: 0;
}

.am-spotlight-capsule {
  position: relative;
  display: flex;
  align-items: center;
  width: 100%;
  max-width: 520px;
  min-width: 0;
  height: 40px;
  padding: 0 6px 0 13px;
  border-radius: 12px;
  border: 1px solid var(--am-border);
  background: var(--am-input-bg);
  transition:
    background-color 180ms var(--am-spring),
    border-color 180ms var(--am-spring),
    box-shadow 180ms var(--am-spring);
}

.am-spotlight-capsule.compact {
  max-width: 380px;
  height: 36px;
}

@media (max-width: 680px) {
  .am-spotlight-capsule,
  .am-spotlight-capsule.compact {
    max-width: 100%;
  }
}

.am-spotlight-capsule:focus-within {
  background: var(--am-input-focus-bg);
  border-color: var(--am-accent);
  box-shadow: 0 0 0 3px var(--am-accent-soft);
}

.am-spotlight-icon {
  color: var(--am-fg-muted);
  flex-shrink: 0;
}

.am-spotlight-input {
  flex: 1;
  min-width: 0;
  height: 100%;
  border: 0;
  background: transparent;
  color: var(--am-fg);
  font: inherit;
  font-size: 13.2px;
  padding: 0 10px;
  outline: none;
}

.am-spotlight-input::placeholder {
  color: var(--am-fg-muted);
}

.am-spotlight-clear {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 0;
  background: transparent;
  color: var(--am-fg-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  cursor: pointer;
  margin-right: 4px;
}

.am-spotlight-clear:hover {
  background: var(--am-surface-hover);
  color: var(--am-fg);
}

.am-spotlight-submit {
  height: 28px;
  padding: 0 12px;
  border-radius: 8px;
  border: 0;
  background: var(--am-accent);
  color: var(--am-accent-fg);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
  transition:
    opacity 150ms ease,
    transform 130ms var(--am-spring);
}

.am-spotlight-submit:disabled {
  opacity: 0.35;
  cursor: default;
}

.am-nowplaying-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 14px 18px;
  border-radius: 16px;
  border: 1px solid var(--am-border);
  background: var(--am-surface);
  min-width: 0;
  max-width: 100%;
  flex-wrap: wrap;
}

.am-nowplaying-left {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
  flex: 1 1 200px;
}

.am-nowplaying-art {
  width: 54px;
  height: 54px;
  border-radius: 11px;
  object-fit: cover;
  flex-shrink: 0;
  box-shadow: var(--am-cover-shadow);
}

.am-nowplaying-art.fallback {
  background: var(--am-accent-soft);
  color: var(--am-accent);
  display: flex;
  align-items: center;
  justify-content: center;
}

.am-nowplaying-meta {
  min-width: 0;
  flex: 1 1 0%;
}

.am-nowplaying-eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  font-weight: 650;
  color: var(--am-accent);
}

.am-nowplaying-title {
  margin-top: 2px;
  font-size: 15px;
  font-weight: 680;
  color: var(--am-fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.am-nowplaying-sub {
  margin-top: 1px;
  font-size: 12.2px;
  color: var(--am-fg-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.am-nowplaying-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

@media (max-width: 640px) {
  .am-nowplaying-card {
    padding: 12px 13px;
    gap: 10px;
  }
  .am-nowplaying-art {
    width: 46px;
    height: 46px;
  }
  .am-nowplaying-actions {
    width: 100%;
  }
  .am-nowplaying-actions > * {
    flex: 1 1 0%;
    min-width: 0;
  }
}

/* Sub-Pages: Editorial Hero & Breadcrumb */
.am-detail-page {
  display: flex;
  flex-direction: column;
  min-width: 0;
  max-width: 100%;
}

.am-breadcrumb-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
  min-width: 0;
  max-width: 100%;
}

.am-back-pill {
  height: 32px;
  padding: 0 12px 0 9px;
  border-radius: 999px;
  border: 1px solid var(--am-border);
  background: var(--am-surface);
  color: var(--am-fg);
  font: inherit;
  font-size: 12.5px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
  cursor: pointer;
  transition:
    background-color 160ms ease,
    border-color 160ms ease,
    transform 130ms var(--am-spring);
}

.am-back-pill svg {
  flex-shrink: 0;
}

.am-back-pill span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.am-back-pill:hover {
  background: var(--am-surface-hover);
  border-color: var(--am-border-strong);
}

.am-back-pill:active {
  transform: scale(0.97);
}

.am-crumb-root {
  height: 32px;
  padding: 0 10px;
  border-radius: 999px;
  border: 0;
  background: transparent;
  color: var(--am-fg-secondary);
  font: inherit;
  font-size: 12.2px;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
}

.am-crumb-root:hover {
  color: var(--am-fg);
  background: var(--am-surface-hover);
}

.am-editorial-hero {
  position: relative;
  display: flex;
  align-items: center;
  gap: 26px;
  padding: 22px 24px;
  border-radius: 20px;
  overflow: hidden;
  background: var(--am-surface);
  border: 1px solid var(--am-hairline);
  min-width: 0;
  max-width: 100%;
}

.am-editorial-glow {
  position: absolute;
  inset: -30%;
  background-size: cover;
  background-position: center;
  filter: blur(56px) saturate(170%);
  opacity: 0.18;
  pointer-events: none;
  z-index: 0;
}

.am-editorial-art {
  position: relative;
  z-index: 1;
  width: 146px;
  height: 146px;
  object-fit: cover;
  flex-shrink: 0;
  box-shadow: var(--am-cover-shadow-hover);
}

.am-editorial-art.artist {
  border-radius: 50%;
}

.am-editorial-art.album {
  border-radius: 16px;
}

.am-editorial-art-fallback {
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--am-accent-soft);
  color: var(--am-accent);
}

.am-editorial-copy {
  position: relative;
  z-index: 1;
  flex: 1;
  min-width: 0;
  max-width: 100%;
}

.am-editorial-eyebrow {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--am-accent);
}

.am-editorial-title {
  margin: 5px 0 7px;
  font-size: 28px;
  font-weight: 780;
  letter-spacing: -0.028em;
  color: var(--am-fg);
  line-height: 1.18;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.am-editorial-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  font-size: 13px;
  font-weight: 520;
  color: var(--am-fg-secondary);
}

.am-author-link {
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--am-accent);
  font: inherit;
  font-weight: 620;
  cursor: pointer;
}

.am-author-link:hover {
  text-decoration: underline;
}

.am-editorial-bio {
  margin: 10px 0 0;
  max-width: 780px;
  font-size: 12.6px;
  line-height: 1.58;
  color: var(--am-fg-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
  cursor: pointer;
}

.am-editorial-bio.expanded {
  display: block;
  -webkit-line-clamp: unset;
}

.am-editorial-actions {
  margin-top: 16px;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}

@media (max-width: 640px) {
  .am-editorial-hero {
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 12px;
    padding: 16px 14px;
    border-radius: 16px;
  }
  .am-editorial-art {
    width: 108px;
    height: 108px;
  }
  .am-editorial-copy {
    width: 100%;
  }
  .am-editorial-title {
    font-size: 20px;
    margin: 4px 0 5px;
  }
  .am-editorial-meta {
    justify-content: center;
    font-size: 12px;
  }
  .am-editorial-actions {
    margin-top: 12px;
    justify-content: center;
    width: 100%;
  }
  .am-editorial-actions > * {
    flex: 1 1 auto;
    min-width: 0;
  }
}

.am-viewport.is-mobile .am-editorial-hero {
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 12px;
  padding: 16px 14px;
  border-radius: 16px;
}
.am-viewport.is-mobile .am-editorial-art {
  width: 108px;
  height: 108px;
}
.am-viewport.is-mobile .am-editorial-copy {
  width: 100%;
}
.am-viewport.is-mobile .am-editorial-title {
  font-size: 20px;
  margin: 4px 0 5px;
}
.am-viewport.is-mobile .am-editorial-meta {
  justify-content: center;
  font-size: 12px;
}
.am-viewport.is-mobile .am-editorial-actions {
  margin-top: 12px;
  justify-content: center;
  width: 100%;
}

.am-detail-filter-row {
  margin-top: 14px;
}

.am-album-tracklist {
  margin-top: 16px;
  display: flex;
  flex-direction: column;
  min-width: 0;
  max-width: 100%;
}

.am-infinite-sentinel {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 16px 0 6px;
  font-size: 12px;
  color: var(--am-fg-muted);
}

/* Circular Artist Portrait Shelf */
.am-artist-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(132px, 1fr));
  gap: 20px 16px;
}

.am-artist-circle-card {
  border: 0;
  background: transparent;
  padding: 10px 8px;
  border-radius: 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  cursor: pointer;
  color: var(--am-fg);
  font: inherit;
  min-width: 0;
  transition:
    background-color 180ms var(--am-spring),
    transform 200ms var(--am-spring);
}

.am-artist-circle-card:hover {
  background: var(--am-surface-hover);
  transform: translateY(-2px);
}

.am-artist-circle-card img,
.am-artist-circle-fallback {
  width: 102px;
  height: 102px;
  border-radius: 50%;
  object-fit: cover;
  box-shadow: var(--am-cover-shadow);
  margin-bottom: 10px;
  transition: transform 240ms var(--am-spring);
}

.am-artist-circle-fallback {
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--am-accent-soft);
  color: var(--am-accent);
}

.am-artist-circle-card:hover img {
  transform: scale(1.045);
}

.am-artist-cname {
  width: 100%;
  font-size: 13.5px;
  font-weight: 620;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.am-artist-csub {
  width: 100%;
  margin-top: 2px;
  font-size: 11.5px;
  color: var(--am-fg-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 520px) {
  .am-artist-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px 8px;
  }
  .am-artist-circle-card {
    padding: 8px 4px;
  }
  .am-artist-circle-card img,
  .am-artist-circle-fallback {
    width: 76px;
    height: 76px;
    margin-bottom: 7px;
  }
  .am-artist-cname {
    font-size: 12.5px;
  }
  .am-artist-csub {
    font-size: 11px;
  }
}

.am-viewport.is-xs .am-artist-grid {
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px 8px;
}
.am-viewport.is-xs .am-artist-circle-card img,
.am-viewport.is-xs .am-artist-circle-fallback {
  width: 76px;
  height: 76px;
  margin-bottom: 7px;
}

/* Listening Report & Scrobble Strip (Zero Horizontal Overflow!) */
.am-scrobble-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  min-width: 0;
  max-width: 100%;
  margin-bottom: 14px;
  padding: 13px 16px;
  border-radius: 14px;
  border: 1px solid var(--am-border);
  background: var(--am-surface-solid);
}

.am-scrobble-left {
  display: flex;
  align-items: flex-start;
  gap: 11px;
  min-width: 0;
  flex: 1 1 210px;
}

.am-scrobble-dot {
  width: 9px;
  height: 9px;
  border-radius: 999px;
  margin-top: 5px;
  flex-shrink: 0;
  background: var(--am-fg-muted);
  opacity: 0.45;
}

.am-scrobble-dot.active {
  background: var(--am-accent);
  opacity: 1;
  box-shadow: 0 0 0 4px var(--am-accent-soft);
}

.am-scrobble-copy {
  min-width: 0;
}

.am-scrobble-title {
  font-size: 13px;
  font-weight: 610;
  color: var(--am-fg);
}

.am-scrobble-sub {
  margin-top: 2px;
  font-size: 11.8px;
  color: var(--am-fg-secondary);
  overflow-wrap: anywhere;
}

.am-replay-hero-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 14px;
  min-width: 0;
  max-width: 100%;
}

@media (max-width: 720px) {
  .am-replay-hero-grid {
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
  }
}

.am-viewport.is-mobile .am-replay-hero-grid {
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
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
  max-width: 100%;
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
  max-width: 100%;
}

@media (max-width: 560px) {
  .am-replay-chart-card {
    padding: 12px;
  }
  .am-replay-bars {
    gap: 5px;
  }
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

/* Settings Grouped Card + Disclaimer */
.am-settings-panel {
  max-width: 780px;
  min-width: 0;
  border-radius: 16px;
  border: 1px solid var(--am-border);
  background: var(--am-surface);
  padding: 4px 20px;
}

.am-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  min-width: 0;
  padding: 16px 2px;
  border-bottom: 1px solid var(--am-hairline);
}

.am-setting-row > div:first-child {
  flex: 1 1 0%;
  min-width: 0;
}

.am-setting-row.last {
  border-bottom: 0;
}

.am-setting-title {
  font-size: 13.5px;
  font-weight: 590;
  color: var(--am-fg);
}

.am-setting-desc {
  margin-top: 3px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--am-fg-secondary);
  overflow-wrap: anywhere;
}

.am-hub-disclaimer {
  max-width: 780px;
  min-width: 0;
  margin-top: 14px;
  padding: 14px 18px;
  border-radius: 14px;
  border: 1px solid var(--am-border);
  background: var(--am-muted-surface);
}

@media (max-width: 640px) {
  .am-settings-panel {
    padding: 2px 14px;
  }
  .am-setting-row {
    padding: 13px 0;
    gap: 12px;
  }
  .am-hub-disclaimer {
    padding: 12px 14px;
  }
}

.am-hub-disclaimer-title {
  font-size: 12.5px;
  font-weight: 620;
  color: var(--am-fg-secondary);
  margin-bottom: 5px;
}

.am-hub-disclaimer-intro {
  margin: 0;
  font-size: 11.8px;
  line-height: 1.55;
  color: var(--am-fg-muted);
}

.am-hub-disclaimer-list {
  margin: 6px 0 0;
  padding-left: 16px;
  font-size: 11.8px;
  line-height: 1.55;
  color: var(--am-fg-muted);
}

.am-hub-disclaimer-list li + li {
  margin-top: 2px;
}

/* Push Studio Modal Styles */
.am-modal-option-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  min-width: 0;
  padding: 12px 14px;
  border-radius: 12px;
  background: var(--am-muted-surface);
  cursor: pointer;
}

.am-modal-option-row > div:first-child {
  flex: 1 1 0%;
  min-width: 0;
}

.am-push-studio {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  gap: 12px;
  align-items: stretch;
  min-width: 0;
}

.am-push-col {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.am-push-col-title {
  font-size: 12px;
  font-weight: 620;
  color: var(--am-fg-secondary);
  margin-bottom: 8px;
}

.am-push-arrow {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--am-fg-muted);
  padding-top: 24px;
}

.am-pick-list {
  height: 220px;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  border-radius: 11px;
  border: 1px solid var(--am-border);
  background: var(--am-input-bg);
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

@media (max-width: 580px) {
  .am-push-studio {
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
  }
  .am-push-arrow {
    display: none;
  }
  .am-pick-list {
    height: 148px;
  }
}

.am-pick-item {
  border: 0;
  background: transparent;
  color: var(--am-fg);
  font: inherit;
  text-align: left;
  padding: 8px 10px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  cursor: pointer;
  transition: background-color 140ms ease;
}

.am-pick-item:hover {
  background: var(--am-surface-hover);
}

.am-pick-item.selected {
  background: var(--am-accent-soft);
  color: var(--am-accent);
}

.am-pick-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.am-pick-name {
  font-size: 12.5px;
  font-weight: 580;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.am-pick-sub {
  font-size: 11px;
  opacity: 0.75;
  margin-top: 1px;
}

.am-pick-check {
  flex-shrink: 0;
}

.am-pick-empty {
  padding: 32px 12px;
  text-align: center;
  font-size: 12px;
  color: var(--am-fg-muted);
}
</style>
