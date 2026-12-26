<script setup lang="ts">
import '../styles/apple-shadcn.css'
import { computed, markRaw, onMounted, ref } from 'vue'
import {
  ChevronDown,
  ChevronUp,
  Compass,
  Copy,
  Disc3,
  ExternalLink,
  Heart,
  ListPlus,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  Sparkles,
  UserRound,
} from 'lucide-vue-next'
import { useAction, useView, useViewState } from '@shiqianjiang/ceru-plugin-sdk/vue'
import type { JsonObject } from '@shiqianjiang/ceru-plugin-sdk'
import { NEW_SONG_AREAS } from '../constants.js'
import type {
  DiscoverSerializedPlaylist,
  DiscoverViewState,
  HubSerializedTrack,
} from '../types.js'
import UiTabs from '../components/ui/UiTabs.vue'
import UiButton from '../components/ui/UiButton.vue'
import UiContextMenu, {
  type UiContextMenuHeader,
  type UiContextMenuItem,
} from '../components/ui/UiContextMenu.vue'
import ArtworkCard from '../components/ui/ArtworkCard.vue'
import TrackRow from '../components/ui/TrackRow.vue'
import { toCompactTrackRef, toPlainJson } from '../utils/plain.js'

const theme = useView().theme
const isIsolatedFrame = typeof window !== 'undefined' && window.self !== window.top
const state = useViewState<DiscoverViewState & JsonObject>()

const loadRecommendState = useAction('recommend.state')
const refreshAllAction = useAction('recommend.refresh')
const refreshRadarAction = useAction('recommend.radarRefresh')
const setNewSongAreaAction = useAction<{ areaId: number }>('recommend.setNewSongArea')
const playAction = useAction<{ refs: any[]; ref?: any }>('play')
const openPlaylistAction = useAction<{
  ref: any
  title?: string
  cover?: string
  author?: string
  trackCount?: number
  description?: string
}>('playlist.open')
const prefetchPlaylistAction = useAction<{ ref?: any; id?: string }>('playlist.prefetch')
const playPlaylistAction = useAction<{ ref?: any; id?: string }>('playlist.play')
const importPlaylistCardAction = useAction<{ ref: any }>('playlist.import.card')
const likeKgTrackAction = useAction<
  { hash: string; liked?: boolean; title?: string; artist?: string },
  { ok: boolean; liked: boolean; message: string }
>('track.likeKg')
const startRadioAction = useAction<{
  mode: 'fm' | 'ai' | 'current'
  seedTrack?: any
}>('radio.start')
const stopRadioAction = useAction<{ restore: boolean }>('radio.stop')
const openHubAction = useAction<{
  tab?: string
  pendingExploreTarget?: {
    kind: 'artist' | 'album'
    mid: string
    name?: string
    title?: string
    artistName?: string
    artworkUrl?: string
  }
}>('hub.open')
const toastAction = useAction<{ level?: 'info' | 'success' | 'warning' | 'error'; message: string }>(
  'ui.toast',
)
const openReloginAction = useAction('auth.openRelogin')

const activeTrackShelf = ref<'daily' | 'radar' | 'new'>('daily')
const showAllTracks = ref(false)
const loadingInitial = ref(false)
const refreshingAll = ref(false)
const refreshingRadar = ref(false)
const radioBusy = ref(false)
const reloginBusy = ref(false)
const areaBusy = ref(false)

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

const trackShelfTabs = computed(() => {
  const tabs = []
  if ((state.value?.dailyTracks?.length || 0) > 0) {
    tabs.push({
      value: 'daily',
      label: state.value?.signedIn ? '每日推荐' : '热门精选',
      badge: state.value.dailyTracks.length,
    })
  }
  if ((state.value?.radarTracks?.length || 0) > 0) {
    tabs.push({
      value: 'radar',
      label: '风格雷达',
      badge: state.value.radarTracks.length,
    })
  }
  if ((state.value?.newSongs?.length || 0) > 0) {
    tabs.push({
      value: 'new',
      label: '新歌速递',
      badge: state.value.newSongs.length,
    })
  }
  return tabs.length
    ? tabs
    : [
        { value: 'daily', label: '每日推荐' },
        { value: 'radar', label: '风格雷达' },
        { value: 'new', label: '新歌速递' },
      ]
})

const currentShelfTracks = computed<HubSerializedTrack[]>(() => {
  const s = state.value
  if (!s) return []
  if (activeTrackShelf.value === 'daily' && s.dailyTracks?.length) return s.dailyTracks
  if (activeTrackShelf.value === 'radar' && s.radarTracks?.length) return s.radarTracks
  if (activeTrackShelf.value === 'new' && s.newSongs?.length) return s.newSongs
  return s.dailyTracks?.length
    ? s.dailyTracks
    : s.radarTracks?.length
      ? s.radarTracks
      : s.newSongs || []
})

const visibleTracks = computed(() =>
  showAllTracks.value ? currentShelfTracks.value : currentShelfTracks.value.slice(0, 12),
)

const dailyCollageCovers = computed(() => {
  const pool = state.value?.dailyTracks?.length
    ? state.value.dailyTracks
    : state.value?.radarTracks?.length
      ? state.value.radarTracks
      : state.value?.newSongs || []
  const urls: string[] = []
  for (const t of pool) {
    if (t.artworkUrl && !urls.includes(t.artworkUrl)) {
      urls.push(t.artworkUrl)
      if (urls.length === 4) break
    }
  }
  return urls
})

async function handlePlayShelf(targetTrack?: HubSerializedTrack) {
  const list = currentShelfTracks.value
  if (!list.length) return
  try {
    const refs = list.map((t) => toCompactTrackRef(t.ref))
    await playAction({
      refs,
      ...(targetTrack ? { ref: toCompactTrackRef(targetTrack.ref) } : {}),
    })
  } catch (err) {
    notify('error', err)
  }
}

async function handlePlayDailyHero() {
  const pool = state.value?.dailyTracks?.length
    ? state.value.dailyTracks
    : currentShelfTracks.value
  if (!pool.length) return
  try {
    await playAction({ refs: pool.map((t) => toCompactTrackRef(t.ref)) })
  } catch (err) {
    notify('error', err)
  }
}

async function handleStartRadio(mode: 'fm' | 'ai' | 'current', seedTrack?: HubSerializedTrack) {
  if (radioBusy.value) return
  radioBusy.value = true
  try {
    await startRadioAction({
      mode,
      ...(seedTrack ? { seedTrack: toPlainJson(seedTrack) } : {}),
    })
    notify(
      'success',
      mode === 'current'
        ? `已开启「${seedTrack?.title || '当前歌曲'}」相似漫游电台`
        : mode === 'ai'
          ? '已开启酷狗 AI 探索电台'
          : '已开启酷狗私人 FM 电台',
    )
  } catch (err) {
    notify('error', err)
  } finally {
    radioBusy.value = false
  }
}

async function handleStopRadio(restore = true) {
  if (radioBusy.value) return
  radioBusy.value = true
  try {
    await stopRadioAction({ restore })
    notify('info', restore ? '已退出电台并恢复原播放队列' : '已停止私人电台')
  } catch (err) {
    notify('error', err)
  } finally {
    radioBusy.value = false
  }
}

async function handleRefreshAll() {
  if (refreshingAll.value) return
  refreshingAll.value = true
  try {
    await refreshAllAction()
    notify('success', '已刷新酷狗推荐内容')
  } catch (err) {
    notify('error', err)
  } finally {
    refreshingAll.value = false
  }
}

async function handleRefreshRadar() {
  if (refreshingRadar.value) return
  refreshingRadar.value = true
  activeTrackShelf.value = 'radar'
  try {
    await refreshRadarAction()
  } catch (err) {
    notify('error', err)
  } finally {
    refreshingRadar.value = false
  }
}

async function handleSelectNewSongArea(areaId: number) {
  if (areaBusy.value || state.value?.newSongsAreaId === areaId) return
  areaBusy.value = true
  try {
    await setNewSongAreaAction({ areaId })
  } catch (err) {
    notify('error', err)
  } finally {
    areaBusy.value = false
  }
}

function handlePrefetchPlaylist(pl: DiscoverSerializedPlaylist) {
  void prefetchPlaylistAction({ ref: toPlainJson(pl.ref), id: pl.id }).catch(() => {})
}

async function handleOpenPlaylist(pl: DiscoverSerializedPlaylist) {
  try {
    await openPlaylistAction({
      ref: toPlainJson(pl.ref),
      title: pl.title,
      cover: pl.artworkUrl,
      author: pl.author || pl.subtitle,
      trackCount: pl.trackCount,
      description: pl.description,
    })
  } catch (err) {
    notify('error', err)
  }
}

async function handlePlayPlaylist(pl: DiscoverSerializedPlaylist) {
  try {
    await playPlaylistAction({ ref: toPlainJson(pl.ref), id: pl.id })
  } catch (err) {
    notify('error', err)
  }
}

async function handleExploreArtist(track: HubSerializedTrack) {
  const first = track.artists?.[0]
  if (!first) return
  try {
    await openHubAction({
      tab: 'explore',
      pendingExploreTarget: {
        kind: 'artist',
        mid: first.mid || first.name,
        name: first.name,
        artworkUrl: track.artworkUrl,
      },
    })
  } catch (err) {
    notify('error', err)
  }
}

async function handleExploreAlbum(track: HubSerializedTrack) {
  if (!track.albumMid) return
  try {
    await openHubAction({
      tab: 'explore',
      pendingExploreTarget: {
        kind: 'album',
        mid: track.albumMid,
        title: track.albumTitle,
        artistName: track.artist,
        artworkUrl: track.artworkUrl,
      },
    })
  } catch (err) {
    notify('error', err)
  }
}

function openTrackContextMenu(ev: MouseEvent, track: HubSerializedTrack) {
  ctxMenuX.value = ev.clientX
  ctxMenuY.value = ev.clientY
  ctxMenuHeader.value = {
    title: track.title,
    subtitle: track.artist,
    coverUrl: track.artworkUrl || undefined,
  }
  ctxMenuActions = {
    play: () => void handlePlayShelf(track),
    roam: () => void handleStartRadio('current', track),
    like: () => {
      void (async () => {
        try {
          const res = await likeKgTrackAction({
            hash: track.hash,
            liked: true,
            title: track.title,
            artist: track.artist,
          })
          if (res?.message) notify('success', res.message)
        } catch (err) {
          notify('error', err)
        }
      })()
    },
    artist: () => void handleExploreArtist(track),
    album: () => void handleExploreAlbum(track),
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
    label: '复制歌名与歌手',
    icon: markRaw(Copy),
    dividerBefore: true,
  })
  ctxMenuItems.value = items
  ctxMenuOpen.value = true
}

function openPlaylistContextMenu(ev: MouseEvent, pl: DiscoverSerializedPlaylist) {
  ctxMenuX.value = ev.clientX
  ctxMenuY.value = ev.clientY
  ctxMenuHeader.value = {
    title: pl.title,
    subtitle: pl.author || pl.subtitle,
    coverUrl: pl.artworkUrl || undefined,
  }
  ctxMenuActions = {
    play: () => void handlePlayPlaylist(pl),
    open: () => void handleOpenPlaylist(pl),
    import: () => {
      void (async () => {
        try {
          await importPlaylistCardAction({ ref: toPlainJson(pl.ref) })
          notify('success', `已导入歌单「${pl.title}」`)
        } catch (err) {
          notify('error', err)
        }
      })()
    },
  }
  ctxMenuItems.value = [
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
      id: 'import',
      label: '导入到澜音本地歌单',
      icon: markRaw(ListPlus),
      dividerBefore: true,
    },
  ]
  ctxMenuOpen.value = true
}

onMounted(async () => {
  if (!state.value?.loaded) {
    loadingInitial.value = true
    try {
      await loadRecommendState()
    } finally {
      loadingInitial.value = false
    }
  } else {
    void loadRecommendState().catch(() => {})
  }
})
</script>

<template>
  <div
    class="am-viewport"
    :class="{ 'is-isolated-frame': isIsolatedFrame }"
    :data-theme="theme"
  >
    <div class="am-page-inner">
      <!-- Expired Login Warning Banner -->
      <div v-if="state?.authExpired" class="am-expired-strip">
        <div class="am-expired-copy">
          <strong>酷狗账号{{ state.authExpiredAccountName ? `「${state.authExpiredAccountName}」` : '' }}登录已过期</strong>
          <span>自动续期未通过，重新登录后即可恢复每日推荐、会员无损音质与红心同步</span>
        </div>
        <UiButton variant="primary" size="sm" pill :loading="reloginBusy" @click="handleOpenRelogin">
          重新登录
        </UiButton>
      </div>

      <!-- Header -->
      <div class="am-discover-header">
        <div>
          <h1 class="am-hero-title">现在就听</h1>
          <p class="am-hero-sub">
            <template v-if="state?.signedIn">
              {{ state.nickname }} · 专属每日推荐、私人 FM 与高解析歌单精选
            </template>
            <template v-else>
              酷狗音乐精选推荐 · 登录右上角酷狗账号解锁专属日推、私人 FM 与蝰蛇无损音质
            </template>
          </p>
        </div>
        <div class="am-header-actions">
          <UiButton variant="secondary" size="sm" pill @click="openHubAction({ tab: 'library' })">
            <Compass :size="14" />
            <span>我的酷狗音乐</span>
          </UiButton>
          <UiButton
            variant="ghost"
            size="sm"
            pill
            :loading="refreshingAll"
            @click="handleRefreshAll"
          >
            <RefreshCw v-if="!refreshingAll" :size="14" />
            <span>刷新</span>
          </UiButton>
        </div>
      </div>

      <!-- Active Radio Bar -->
      <Transition name="am-fade-slide">
        <div v-if="state?.radio?.active" class="am-radio-banner">
          <div class="am-radio-banner-left">
            <span class="am-radio-pulse" />
            <div>
              <strong>
                {{
                  state.radio.mode === 'current'
                    ? `相似漫游 · ${state.radio.seedTitle || '当前种子'}`
                    : state.radio.mode === 'ai'
                      ? '酷狗 AI 探索电台播放中'
                      : '酷狗私人 FM 随心听播放中'
                }}
              </strong>
              <span>已装载 {{ state.radio.totalAppended }} 首 · 播至队尾自动无感续歌</span>
            </div>
          </div>
          <div class="am-radio-banner-actions">
            <UiButton
              v-if="state.radio.canRestore"
              variant="secondary"
              size="sm"
              pill
              :loading="radioBusy"
              @click="handleStopRadio(true)"
            >
              <RotateCcw :size="13" />
              <span>退出并还原队列</span>
            </UiButton>
            <UiButton
              v-else
              variant="ghost"
              size="sm"
              pill
              :loading="radioBusy"
              @click="handleStopRadio(false)"
            >
              停止电台
            </UiButton>
          </div>
        </div>
      </Transition>

      <!-- Hero Bento Cards: Daily Recommend + Personal FM -->
      <div class="am-hero-bento">
        <div class="am-bento-card am-bento-daily" @click="handlePlayDailyHero">
          <div class="am-bento-copy">
            <span class="am-bento-eyebrow">
              <Sparkles :size="12" />
              {{ state?.signedIn ? 'FOR YOU · 每日 30+ 首' : 'FEATURED · 热门精选' }}
            </span>
            <h2 class="am-bento-heading">{{ state?.signedIn ? '今日专属推荐' : '酷狗热歌精选' }}</h2>
            <p class="am-bento-desc">
              {{
                state?.signedIn
                  ? '结合你的常听口味与收藏偏好每日更新，点击立即畅听全部'
                  : '实时聚合全网高口碑热播单曲，点击一键开启播放'
              }}
            </p>
            <div class="am-bento-btns" @click.stop>
              <UiButton variant="primary" size="md" pill @click="handlePlayDailyHero">
                <Play :size="14" />
                <span>立即播放</span>
              </UiButton>
            </div>
          </div>
          <div v-if="dailyCollageCovers.length" class="am-collage-grid">
            <img
              v-for="(url, idx) in dailyCollageCovers"
              :key="idx"
              :src="url"
              alt=""
              loading="lazy"
              class="am-collage-img"
            />
          </div>
        </div>

        <div class="am-bento-card am-bento-fm">
          <div class="am-bento-copy">
            <span class="am-bento-eyebrow">
              <Radio :size="12" />
              PERSONAL RADIO · 无限续歌
            </span>
            <h2 class="am-bento-heading">私人 FM 与相似漫游</h2>
            <p class="am-bento-desc">自动备份当前播放列表，播至末尾自动续播不重样，随时一键还原原队列</p>
            <div class="am-bento-btns">
              <UiButton
                variant="primary"
                size="md"
                pill
                :loading="radioBusy"
                @click="handleStartRadio('fm')"
              >
                <Radio :size="14" />
                <span>私人 FM</span>
              </UiButton>
              <UiButton
                variant="secondary"
                size="md"
                pill
                :loading="radioBusy"
                @click="handleStartRadio('ai')"
              >
                <span>AI 探索</span>
              </UiButton>
              <UiButton
                variant="ghost"
                size="md"
                pill
                :loading="radioBusy"
                @click="handleStartRadio('current')"
              >
                <span>当前歌漫游</span>
              </UiButton>
            </div>
          </div>
        </div>
      </div>

      <!-- Track Shelf Section -->
      <section class="am-section">
        <div class="am-section-head">
          <div class="am-shelf-head-left">
            <UiTabs
              :model-value="activeTrackShelf"
              :options="trackShelfTabs"
              @update:model-value="(v) => (activeTrackShelf = v as any)"
            />
            <div v-if="activeTrackShelf === 'new'" class="am-area-pills">
              <button
                v-for="area in NEW_SONG_AREAS"
                :key="area.id"
                type="button"
                class="am-area-pill"
                :class="{ active: (state?.newSongsAreaId ?? 0) === area.id }"
                :disabled="areaBusy"
                @click="handleSelectNewSongArea(area.id)"
              >
                {{ area.label }}
              </button>
            </div>
          </div>

          <div class="am-shelf-head-right">
            <UiButton
              v-if="activeTrackShelf === 'radar'"
              variant="ghost"
              size="sm"
              pill
              :loading="refreshingRadar"
              @click="handleRefreshRadar"
            >
              <RefreshCw v-if="!refreshingRadar" :size="13" />
              <span>换一批</span>
            </UiButton>
            <UiButton
              v-if="currentShelfTracks.length"
              variant="secondary"
              size="sm"
              pill
              @click="handlePlayShelf()"
            >
              <Play :size="13" />
              <span>播放全部</span>
            </UiButton>
          </div>
        </div>

        <div v-if="visibleTracks.length" class="am-album-tracklist">
          <TrackRow
            v-for="(track, idx) in visibleTracks"
            :key="track.id"
            :track="track"
            :index="idx"
            @play="handlePlayShelf(track)"
            @open-artist="() => handleExploreArtist(track)"
            @open-album="() => handleExploreAlbum(track)"
            @contextmenu="(ev) => openTrackContextMenu(ev, track)"
          />
        </div>

        <div v-if="currentShelfTracks.length > 12" class="am-show-more-row">
          <UiButton variant="ghost" size="sm" pill @click="showAllTracks = !showAllTracks">
            <component :is="showAllTracks ? ChevronUp : ChevronDown" :size="14" />
            <span>{{ showAllTracks ? '收起曲目' : `展开全部 ${currentShelfTracks.length} 首` }}</span>
          </UiButton>
        </div>
      </section>

      <!-- Recommended Playlists Grid -->
      <section v-if="state?.playlists?.length" class="am-section">
        <div class="am-section-head">
          <h2 class="am-section-title">为你精选歌单</h2>
        </div>
        <div class="am-card-grid">
          <ArtworkCard
            v-for="pl in state.playlists"
            :key="pl.id"
            :title="pl.title"
            :subtitle="pl.subtitle"
            :artwork-url="pl.artworkUrl"
            :badge="pl.trackCount ? `${pl.trackCount} 首` : undefined"
            :separate-play-action="true"
            :show-menu-button="true"
            @prefetch="handlePrefetchPlaylist(pl)"
            @open="handleOpenPlaylist(pl)"
            @play="handlePlayPlaylist(pl)"
            @contextmenu="(ev) => openPlaylistContextMenu(ev, pl)"
          />
        </div>
      </section>

      <!-- Hot Search Keywords -->
      <section v-if="state?.hotKeywords?.length" class="am-section">
        <div class="am-section-head">
          <h2 class="am-section-title">酷狗热搜风向</h2>
        </div>
        <div class="am-hot-pills">
          <span
            v-for="(item, idx) in state.hotKeywords.slice(0, 16)"
            :key="item.keyword"
            class="am-hot-chip"
          >
            <em class="am-hot-rank" :class="{ top: idx < 3 }">{{ idx + 1 }}</em>
            <span>{{ item.keyword }}</span>
          </span>
        </div>
      </section>
    </div>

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
.am-discover-header {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 18px;
}

.am-hero-title {
  margin: 0;
  font-size: 26px;
  font-weight: 720;
  letter-spacing: -0.02em;
  color: var(--am-fg);
}

.am-hero-sub {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--am-fg-secondary);
}

.am-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.am-expired-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 12px 16px;
  margin-bottom: 16px;
  border-radius: 14px;
  border: 1px solid color-mix(in srgb, var(--am-gold) 35%, transparent);
  background: var(--am-gold-soft);
}

.am-expired-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.am-expired-copy strong {
  font-size: 13px;
  color: var(--am-fg);
}

.am-expired-copy span {
  font-size: 12px;
  color: var(--am-fg-secondary);
}

.am-radio-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 11px 16px;
  margin-bottom: 16px;
  border-radius: 14px;
  border: 1px solid color-mix(in srgb, var(--am-accent) 30%, transparent);
  background: var(--am-accent-soft);
}

.am-radio-banner-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.am-radio-banner-left strong {
  display: block;
  font-size: 13px;
  color: var(--am-fg);
}

.am-radio-banner-left span {
  font-size: 12px;
  color: var(--am-fg-secondary);
}

.am-radio-pulse {
  width: 9px;
  height: 9px;
  border-radius: 999px;
  background: var(--am-accent);
  box-shadow: 0 0 0 4px color-mix(in srgb, var(--am-accent) 24%, transparent);
  flex-shrink: 0;
}

.am-hero-bento {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
  margin-bottom: 24px;
}

@media (max-width: 820px) {
  .am-hero-bento {
    grid-template-columns: minmax(0, 1fr);
  }
}

.am-bento-card {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 20px 22px;
  border-radius: 18px;
  border: 1px solid var(--am-border);
  background: var(--am-surface-solid);
  overflow: hidden;
  min-width: 0;
}

.am-bento-daily {
  cursor: pointer;
  transition: transform 0.2s ease, border-color 0.2s ease;
}

.am-bento-daily:hover {
  transform: translateY(-2px);
  border-color: color-mix(in srgb, var(--am-accent) 36%, var(--am-border));
}

.am-bento-copy {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.am-bento-eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 650;
  letter-spacing: 0.05em;
  color: var(--am-accent);
}

.am-bento-heading {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  color: var(--am-fg);
}

.am-bento-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--am-fg-secondary);
}

.am-bento-btns {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
}

.am-collage-grid {
  display: grid;
  grid-template-columns: repeat(2, 56px);
  grid-template-rows: repeat(2, 56px);
  gap: 6px;
  flex-shrink: 0;
}

.am-collage-img {
  width: 56px;
  height: 56px;
  border-radius: 10px;
  object-fit: cover;
  box-shadow: var(--am-cover-shadow);
}

.am-section {
  margin-bottom: 26px;
  min-width: 0;
}

.am-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.am-section-title {
  margin: 0;
  font-size: 18px;
  font-weight: 680;
  color: var(--am-fg);
}

.am-shelf-head-left {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.am-shelf-head-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.am-area-pills {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.am-area-pill {
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--am-border);
  background: transparent;
  color: var(--am-fg-secondary);
  font-size: 12px;
  cursor: pointer;
  transition: all 0.16s ease;
}

.am-area-pill.active {
  background: var(--am-accent);
  border-color: var(--am-accent);
  color: #ffffff;
}

.am-show-more-row {
  display: flex;
  justify-content: center;
  margin-top: 10px;
}

.am-card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(152px, 1fr));
  gap: 16px;
}

.am-hot-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.am-hot-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 999px;
  border: 1px solid var(--am-border);
  background: var(--am-surface-solid);
  font-size: 12.5px;
  color: var(--am-fg);
}

.am-hot-rank {
  font-style: normal;
  font-weight: 700;
  font-size: 11.5px;
  color: var(--am-fg-muted);
}

.am-hot-rank.top {
  color: var(--am-accent);
}
</style>
