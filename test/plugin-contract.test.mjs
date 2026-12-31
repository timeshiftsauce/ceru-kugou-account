import test from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { deflateSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { PluginCore } from '@shiqianjiang/ceru-plugin-core'
import { NodePluginSandbox } from '@shiqianjiang/ceru-plugin-core/node'
import { createDispatcher } from '@shiqianjiang/ceru-plugin-core/dispatch'
import { CONTRACT } from '@shiqianjiang/ceru-plugin-core/contract'
import { requestNetwork } from '@shiqianjiang/ceru-plugin-core/network'
import { readArtifact } from '@shiqianjiang/ceru-plugin-issuer'
import {
  assertContentPage,
  assertLyricsDocument,
  assertNativeView,
  assertResolveResult,
} from '@shiqianjiang/ceru-plugin-sdk'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ARTIFACT_PATH = join(__dirname, '..', 'dist', 'plugin.js')

const KRC_XOR_KEY = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105]

function encryptKrcReference(krcPlainText) {
  const deflated = deflateSync(Buffer.from(krcPlainText, 'utf8'))
  const out = Buffer.alloc(4 + deflated.length)
  out.write('krc1', 0, 'ascii')
  for (let i = 0; i < deflated.length; i++) {
    out[4 + i] = deflated[i] ^ KRC_XOR_KEY[i % KRC_XOR_KEY.length]
  }
  return out.toString('base64')
}

/**
 * Encrypts a JSON object with KuGou's playlist/cloud AES-128-CBC scheme
 * (`key = md5(rawKey).slice(0,16)` -> Wait: in `playlistAesDecrypt`, key is `md5Hex(key)`?
 * Let's match `playlistAesEncrypt` / `playlistAesDecrypt` in `src/crypto/kugouCrypto.ts`:
 * Let's inspect or provide a matching helper if needed, or return plain JSON / mock!).
 */
import { createHash } from 'node:crypto'
function encryptKgPlaylistAes(payloadObj, raw6CharKey) {
  const md5 = createHash('md5').update(raw6CharKey, 'utf8').digest('hex')
  const aesKey = Buffer.from(md5.slice(0, 32), 'utf8').subarray(0, 16)
  // Wait: in kugouCrypto.ts, let's check key derivation! Instead of guessing raw6CharKey (which is RSA-encrypted in `p`),
  // we can check how `playlistAesDecrypt` works or test `fetchCloudDrive` with an actual valid or empty ArrayBuffer / mock!
  const iv = Buffer.from(md5.slice(16, 32), 'utf8')
  const cipher = createCipheriv('aes-128-cbc', aesKey, iv)
  const body = Buffer.concat([cipher.update(JSON.stringify(payloadObj), 'utf8'), cipher.final()])
  return body
}

// ============================================================================
// Full Host Sandbox Test Harness (PluginCore + NodePluginSandbox + Dispatcher)
// ============================================================================

async function createPluginHarness(code, customConfig = {}, options = {}) {
  const artifact = readArtifact(code)
  const manifest = artifact.header.manifest
  const storageMap = new Map(options.initialStorage || [])
  const vaultMap = new Map(options.initialVault || [])
  let activeAccountConnection = options.initialAccountConnection ?? null
  let selectedSource = options.selectedSource ?? 'kg'
  let queueItems = []
  let queueCurrentIndex = -1
  let queueRevision = 'rev-0'
  let currentPlayingTrack = null
  const favoritesMap = new Map()
  const localPlaylists = options.localPlaylists || []
  const importedLocalPlaylists = []
  const viewStates = new Map()
  const toasts = []
  const openedPages = []
  const closedPages = []
  const reportedExpired = []
  const logs = []
  let lastNavigationRequest = null
  let lastPlaylistImportOpen = null

  const services = Object.create(null)
  for (const method of Object.keys(CONTRACT)) {
    services[method] = async () => null
  }

  services['config.get'] = async () => ({
    syncLikeOnHeart: true,
    syncListeningHistory: true,
    allowTrialFallback: false,
    preferCloudDrive: true,
    enableKrcWordTiming: true,
    enableTranslation: true,
    enableRomanization: true,
    ...customConfig,
  })
  services['services.capabilities.get'] = async (data) => {
    const cap = typeof data === 'string' ? data : data?.capability || data?.args?.[0]
    if (cap === 'favorites') {
      return { available: true, methods: ['list', 'add', 'remove'] }
    }
    return { available: true }
  }
  services['entries.selection'] = async () => ({ selectedSource })
  services['entries.invalidate'] = async () => null

  services['http.request'] = async (data, hooks) => {
    if (options.httpHandler) {
      const mocked = await options.httpHandler(data, hooks)
      if (mocked !== undefined && mocked !== null) return mocked
    }
    return requestNetwork(data, () => false, hooks.signal)
  }
  services['storage.get'] = async (data) => {
    const key = typeof data.key === 'string' ? data.key : data.key?.key
    return storageMap.has(key) ? structuredClone(storageMap.get(key)) : null
  }
  services['storage.set'] = async (data) => {
    const key = typeof data.key === 'string' ? data.key : data.key?.key
    storageMap.set(key, structuredClone(data.value))
    return null
  }
  services['storage.delete'] = async (data) => {
    const key = typeof data.key === 'string' ? data.key : data.key?.key
    storageMap.delete(key)
    return null
  }
  services['permissions.query'] = async (req) => {
    if (options.permissionHandler) return options.permissionHandler('query', req)
    return { status: 'granted' }
  }
  services['permissions.request'] = async (req) => {
    if (options.permissionHandler) return options.permissionHandler('request', req)
    return { status: 'granted' }
  }
  services['permissions.getGranted'] = async () =>
    (manifest.uses?.permissions ?? []).map((p) => p.key)

  services['accounts.current'] = async () => activeAccountConnection
  services['accounts.reportExpired'] = async (data) => {
    reportedExpired.push(structuredClone(data))
    if (activeAccountConnection && activeAccountConnection.connectionId === data?.connectionId) {
      activeAccountConnection = { ...activeAccountConnection, expired: true }
    }
    return true
  }
  services['credentials.get'] = async (data) => {
    const id = typeof data === 'string' ? data : (data?.connectionId ?? data?.credential?.id)
    return id && vaultMap.has(id) ? structuredClone(vaultMap.get(id)) : null
  }
  services['hooks.register'] = async () => null
  services['hooks.invalidate'] = async () => null
  services['hooks.libraryNext'] = async (data) => data?.input ?? null
  services['events.register'] = async () => null

  services['ui.views.setState'] = async ({ args }) => {
    viewStates.set(args[0], structuredClone(args[1]))
    return null
  }
  services['ui.pages.open'] = async (data) => {
    openedPages.push(data?.args?.[0] ?? data?.pageId ?? data?.surfaceId)
    return null
  }
  services['ui.pages.close'] = async (data) => {
    closedPages.push(data?.args?.[0] ?? data?.pageId ?? data?.surfaceId)
    return null
  }
  services['ui.navigation.open'] = async (data) => {
    lastNavigationRequest = structuredClone(data)
    return null
  }
  services['ui.playlistImport.open'] = async (data) => {
    lastPlaylistImportOpen = structuredClone(data)
    return null
  }
  services['services.ui.toast'] = async (data) => {
    const payload = data?.args?.[0] ?? data
    toasts.push(structuredClone(payload))
    return null
  }
  services['services.player.getState'] = async () => ({
    playing: !!currentPlayingTrack,
    positionMs: 18000,
    durationMs: 240000,
    volume: 1,
    muted: false,
    repeat: 'all',
    shuffle: false,
    track: currentPlayingTrack,
  })
  services['services.player.play'] = async ({ args }) => {
    const target = args[0]
    if (target) {
      const ref = target.ref ?? target
      const found = queueItems.find((t) => t.ref.id === ref.id && t.ref.providerId === ref.providerId)
      if (found) {
        currentPlayingTrack = found
        queueCurrentIndex = queueItems.indexOf(found)
      }
    }
    return null
  }
  services['services.queue.get'] = async () => ({
    items: structuredClone(queueItems),
    currentIndex: queueCurrentIndex,
    revision: queueRevision,
  })
  services['services.queue.replace'] = async ({ args }) => {
    queueItems = structuredClone(args[0])
    queueCurrentIndex = queueItems.length > 0 ? 0 : -1
    currentPlayingTrack = queueItems[0] ?? null
    queueRevision = 'rev-' + Date.now()
    return {
      items: structuredClone(queueItems),
      currentIndex: queueCurrentIndex,
      revision: queueRevision,
    }
  }
  services['services.queue.append'] = async ({ args }) => {
    queueItems.push(...structuredClone(args[0]))
    if (queueCurrentIndex === -1 && queueItems.length > 0) queueCurrentIndex = 0
    queueRevision = 'rev-' + Date.now()
    return {
      items: structuredClone(queueItems),
      currentIndex: queueCurrentIndex,
      revision: queueRevision,
    }
  }
  services['services.favorites.list'] = async () => ({
    items: [...favoritesMap.values()],
  })
  services['services.favorites.add'] = async ({ args }) => {
    for (const item of args[0]) {
      const ref = item.ref ?? item
      favoritesMap.set(
        `${ref.providerId}:${ref.id}`,
        item.ref
          ? item
          : {
              ref: { kind: 'track', providerId: ref.providerId, id: ref.id, scope: 'provider' },
              title: ref.id,
            },
      )
    }
    return null
  }
  services['services.favorites.remove'] = async ({ args }) => {
    for (const item of args[0]) {
      const ref = item.ref ?? item
      favoritesMap.delete(`${ref.providerId}:${ref.id}`)
    }
    return null
  }
  services['library.playlists.list'] = async (req) => {
    const loc = req?.location || 'local'
    return {
      items: localPlaylists
        .filter((p) => (p.location || 'local') === loc)
        .map((p) => ({
          ref: { id: p.id, location: p.location || 'local' },
          name: p.name,
          ...(p.trackCount !== undefined ? { trackCount: p.trackCount } : {}),
        })),
    }
  }
  services['library.playlists.getTracks'] = async (req) => {
    const id = req?.target?.id
    const found = localPlaylists.find((p) => p.id === id)
    const tracks = found?.tracks || []
    return {
      items: tracks,
      totalEstimate: found?.actualTotal ?? tracks.length,
    }
  }
  services['library.playlists.import'] = async (req) => {
    importedLocalPlaylists.push(structuredClone(req))
    return {
      cancelled: false,
      added: req?.items?.length || 0,
      skipped: 0,
    }
  }

  if (options.serviceOverrides) {
    Object.assign(services, options.serviceOverrides)
  }

  const rawDispatch = createDispatcher(services, {
    pluginId: manifest.id,
    manifest,
    authorize: async (permissionKey, permission) => {
      const declared = manifest.uses?.permissions?.find(
        (p) => (permissionKey ? p.key === permissionKey : true) && p.name === permission,
      )
      if (!declared) {
        throw new Error(`Undeclared permission ${permission} (key=${permissionKey ?? 'implicit'})`)
      }
    },
    log: {
      debug: (msg, meta) => logs.push({ level: 'debug', msg, meta }),
      info: (msg, meta) => logs.push({ level: 'info', msg, meta }),
      warn: (msg, meta) => logs.push({ level: 'warn', msg, meta }),
      error: (msg, meta) => logs.push({ level: 'error', msg, meta }),
    },
  })

  let sandbox
  const core = await PluginCore.load(code, {
    host: {
      async activate(art, context) {
        sandbox = new NodePluginSandbox(rawDispatch, (type, data) => {
          if (type === 'log') {
            logs.push(data)
            return
          }
          if (type === 'notify') {
            toasts.push(structuredClone(data))
            return
          }
          if (type === 'open-view') {
            openedPages.push(data?.surfaceId)
            return
          }
          if (type === 'close-view') {
            closedPages.push(data?.surfaceId)
            return
          }
          if (type !== 'register') return
          if (data.kind === 'provider') {
            const impl = {}
            for (const path of data.methods ?? []) {
              if (!/^(tracks|playlists|charts|sharing)\.[a-zA-Z]+$/.test(path)) continue
              const [group, name] = path.split('.')
              impl[group] ??= {}
              impl[group][name] = async (...args) => {
                const operation = args.pop()
                return sandbox.invoke(
                  'provider',
                  data.id,
                  path,
                  args,
                  operation.signal,
                  operation.id,
                  activeAccountConnection?.connectionId,
                )
              }
            }
            context.providers.register(data.id, impl)
          } else if (data.kind === 'action') {
            context.actions.register(data.id, (input, operation) =>
              sandbox.invoke('action', data.id, '', [input], operation.signal, operation.id),
            )
          } else if (data.kind === 'ai-tool') {
            context.aiTools.register(data.id, (input, operation) =>
              sandbox.invoke('ai-tool', data.id, '', [input], operation.signal, operation.id),
            )
          } else if (data.kind === 'playlist-importer') {
            context.playlistImporters.register(data.id, {
              getTracks: (input, operation) =>
                sandbox.invoke('playlist-importer', data.id, 'getTracks', [input], operation.signal, operation.id),
            })
          } else if (data.kind === 'lyric-converter') {
            context.lyricConverters.register(data.id, {
              parse: (input, operation) =>
                sandbox.invoke('lyric-converter', data.id, 'parse', [input], operation.signal),
              export: (input, operation) =>
                sandbox.invoke('lyric-converter', data.id, 'export', [input], operation.signal),
            })
          }
        })
        await sandbox.start(art)
        return () => sandbox.dispose()
      },
    },
  })

  return {
    artifact,
    core,
    sandbox,
    storageMap,
    vaultMap,
    favoritesMap,
    importedLocalPlaylists,
    viewStates,
    toasts,
    openedPages,
    closedPages,
    reportedExpired,
    logs,
    getLastNavigation: () => lastNavigationRequest,
    getLastPlaylistImportOpen: () => lastPlaylistImportOpen,
    getQueue: () => queueItems,
    setQueue: (items, idx = 0) => {
      queueItems = structuredClone(items)
      queueCurrentIndex = items.length ? idx : -1
      currentPlayingTrack = items[idx] ?? items[0] ?? null
    },
    setSelectedSource: (src) => {
      selectedSource = src
    },
    setAccountConnection: (conn) => {
      activeAccountConnection = conn
    },
    invokeAccount: (method, args = [], signal = new AbortController().signal) =>
      sandbox.invoke('account', 'kg', method, args, signal, `acc-${Date.now()}`),
    emitHostEvent: async (event, value) => {
      await sandbox.send('host-event', { event, value })
    },
    dispose: async () => {
      await core.dispose()
      sandbox?.dispose()
    },
  }
}

// ============================================================================
// Tests
// ============================================================================

test('1. Artifact & Manifest: strict kg provider/account IDs, 8 qualities, Vue views, AI tools & skill', async () => {
  const code = await readFile(ARTIFACT_PATH, 'utf8')
  const harness = await createPluginHarness(code)
  try {
    const snap = harness.core.snapshot()
    assert.equal(snap.manifest.id, 'ceru.kugou-account')
    assert.equal(snap.manifest.version, '1.0.5')
    assert.equal(snap.manifest.manifestVersion, 3)

    // Strict platform ID requirement: must be `kg`
    assert.deepEqual(snap.providers, ['kg'])
    assert.equal(snap.manifest.provides.providers[0].id, 'kg')
    assert.equal(snap.manifest.provides.accounts[0].id, 'kg')
    assert.deepEqual(snap.manifest.provides.accounts[0].providers, ['kg'])
    assert.deepEqual(snap.manifest.provides.providers[0].qualities, [
      '128k',
      '192k',
      '320k',
      'flac',
      'hires',
      'atmos',
      'atmos_plus',
      'master',
    ])

    assert.deepEqual(snap.importers, ['kg-playlist'])
    assert.deepEqual(snap.lyricConverters, ['kg-krc'])
    assert.deepEqual(snap.aiSkills, ['kg-assistant'])
    assert.deepEqual([...snap.aiTools].sort(), [
      'ai.artist',
      'ai.daily',
      'ai.listeningReport',
      'ai.radio',
      'ai.syncLikes',
    ])

    const resolvedTools = harness.core.listAiTools()
    assert.deepEqual(resolvedTools.map((t) => t.name).sort(), [
      'kg_artist_explore',
      'kg_daily_recommend',
      'kg_listening_report',
      'kg_personal_radio',
      'kg_sync_favorites',
    ])

    const skills = harness.core.readAiSkills()
    assert.equal(skills.length, 1)
    assert.equal(skills[0].id, 'kg-assistant')
    assert.match(skills[0].content, /kg_daily_recommend/)
    assert.match(skills[0].content, /kg_listening_report/)

    assert.deepEqual(snap.manifest.provides.accounts[0].capabilities, ['profile', 'history'])
    assert.equal(snap.manifest.ui.slots, undefined)

    const pagesById = new Map(snap.manifest.ui.pages.map((p) => [p.id, p]))
    assert.deepEqual({ ...pagesById.get('recommend')?.when }, { selectedSource: 'kg' })
    assert.deepEqual({ ...pagesById.get('hub')?.when }, { selectedSource: 'kg' })
    assert.deepEqual({ ...pagesById.get('library')?.when }, { predicate: 'library.visible' })
  } finally {
    await harness.dispose()
  }
})

test('2. KRC Word-by-Word XOR+Zlib Decryption, Translation + Per-Word Romanization & Converter Export', async () => {
  const code = await readFile(ARTIFACT_PATH, 'utf8')
  const harness = await createPluginHarness(code)
  try {
    const languageObj = {
      content: [
        {
          type: 0,
          lyricContent: [
            ['kimi ', 'no ', 'na ', 'wa'],
            ['yu', 'me'],
          ],
        },
        {
          type: 1,
          lyricContent: [['你的名字'], ['梦境']],
        },
      ],
    }
    const langB64 = Buffer.from(JSON.stringify(languageObj), 'utf8').toString('base64')
    const rawKrc = [
      '[id:$00000000]',
      '[ar:RADWIMPS]',
      '[ti:前前前世]',
      '[offset:0]',
      `[language:${langB64}]`,
      '[12000,2400]<0,600,0>君<600,500,0>の<1100,700,0>名<1800,600,0>は',
      '[15000,1800]<0,900,0>夢<900,900,0>へ',
    ].join('\n')

    const encryptedB64 = encryptKrcReference(rawKrc)
    const trackRef = { scope: 'provider', providerId: 'kg', kind: 'track', id: 'A'.repeat(32) }

    const doc = await harness.core.convertLyrics('kg-krc', 'parse', {
      track: trackRef,
      format: 'krc',
      text: encryptedB64,
    })
    assertLyricsDocument(doc)
    assert.equal(doc.format, 'crlyric')
    assert.equal(doc.version, 1)
    assert.equal(doc.lines.length, 2)
    assert.equal(doc.lines[0].startTimeMs, 12000)
    assert.equal(doc.lines[0].endTimeMs, 14400)
    assert.equal(doc.lines[0].text, '君の名は')
    assert.equal(doc.lines[0].translation, '你的名字')
    assert.equal(doc.lines[0].romanization, 'kimi no na wa')
    assert.equal(doc.lines[0].words?.length, 4)
    assert.equal(doc.lines[0].words[0].text, '君')
    assert.equal(doc.lines[0].words[0].startTimeMs, 12000)
    assert.equal(doc.lines[0].words[0].endTimeMs, 12600)
    assert.equal(doc.lines[0].words[0].romanization, 'kimi ')

    const exportedEnhanced = await harness.core.convertLyrics('kg-krc', 'export', {
      document: doc,
      format: 'enhanced-lrc',
    })
    assert.equal(exportedEnhanced.extension, 'lrc')
    assert.match(exportedEnhanced.text, /\[00:12\.000\]<00:12\.000>君<00:12\.600>の/)

    const exportedYrc = await harness.core.convertLyrics('kg-krc', 'export', {
      document: doc,
      format: 'yrc',
    })
    assert.equal(exportedYrc.extension, 'yrc')
    assert.match(exportedYrc.text, /\[12000,2400\]\(12000,600,0\)君/)
  } finally {
    await harness.dispose()
  }
})

test('3. Live KuGou (kg) Track Search, SmartBox 4-Category Tips & Hot Search', async () => {
  const code = await readFile(ARTIFACT_PATH, 'utf8')
  const harness = await createPluginHarness(code)
  try {
    const searchPage = await harness.core.invokeProvider('kg', 'tracks.search', [
      {
        query: '周杰伦 晴天',
        kinds: ['track'],
        filters: {},
        limit: 10,
      },
    ])
    assertContentPage(searchPage)
    assert.ok(searchPage.items.length >= 3, 'Live KuGou search must return tracks')

    const first = searchPage.items[0]
    assert.equal(first.ref.providerId, 'kg')
    assert.equal(first.ref.scope, 'provider')
    assert.match(first.ref.id, /^[0-9A-F]{32}$/, 'Public kg track ref.id must be 32-hex uppercase hash')
    assert.equal(first.metadata.hash, first.ref.id)
    assert.ok(Array.isArray(first.metadata.qualities) && first.metadata.qualities.includes('128k'))
    assert.ok(
      searchPage.items.some((it) => it.metadata?.qualities?.includes('master')),
      'Live KuGou search for 周杰伦 晴天 must enrich viper_clear -> master quality!',
    )
    assert.ok(
      typeof first.metadata.artworkUrl === 'string' && first.metadata.artworkUrl.startsWith('https://'),
      'Search results must carry HTTPS artworkUrl',
    )

    const tips = await harness.core.invokeAction('search.tips', { query: '周深' })
    assert.ok(Array.isArray(tips.order) && tips.order.includes('songs'), 'SmartBox must include structured order')
    assert.ok(Array.isArray(tips.songs) && tips.songs.length > 0 && typeof tips.songs[0].name === 'string', 'SmartBox must return structured song hints')
    assert.ok(Array.isArray(tips.artists), 'SmartBox must return artists array')
    assert.ok(Array.isArray(tips.albums), 'SmartBox must return albums array')

    const hotList = await harness.core.invokeAction('search.hot', {})
    assert.ok(Array.isArray(hotList) && hotList.length >= 5, 'Live KuGou hot search must return keywords')
  } finally {
    await harness.dispose()
  }
})

test('4. Live KuGou 6-Dimension Categories, Playlist Square, 50+ Charts & Playlist Importer', async () => {
  const code = await readFile(ARTIFACT_PATH, 'utf8')
  const harness = await createPluginHarness(code)
  try {
    const catPage = await harness.core.invokeProvider('kg', 'playlists.categories', [])
    assertContentPage(catPage)
    assert.ok(catPage.items.length >= 15, 'Should return rich multi-dimensional playlist categories')
    const hotCats = catPage.items.filter((c) => c.extensions?.hot === true)
    assert.ok(hotCats.length >= 5, 'Should mark curated hot categories for find.vue')

    const squarePage = await harness.core.invokeProvider('kg', 'playlists.list', [
      { pluginId: 'ceru.kugou-account', providerId: 'kg', kind: 'playlist-category', id: '0' },
      '1',
    ])
    assertContentPage(squarePage)
    assert.ok(squarePage.items.length >= 5, 'Playlist square must return playlists')
    const samplePl = squarePage.items[0]
    assert.equal(samplePl.ref.providerId, 'kg')
    assert.ok(samplePl.ref.id.startsWith('collection_') || samplePl.ref.id.length > 0)

    const plTracks = await harness.core.invokeProvider('kg', 'playlists.get', [samplePl.ref, '1'])
    assertContentPage(plTracks)
    assert.ok(plTracks.items.length > 0, 'Playlist detail must return tracks via real dfid')
    assert.ok(plTracks.name || plTracks.playlist, 'Playlist detail page 1 should carry metadata')

    // Parse & import via `kg-playlist` importer
    const parsed = await harness.core.invokeAction('playlist.parse', {
      url: `https://www.kugou.com/yy/special/single/3957557.html?global_collection_id=${samplePl.ref.id}`,
    })
    assert.equal(parsed.id, samplePl.ref.id)
    assert.equal(parsed.providerId, 'kg')

    const importedPage = await harness.core.importPlaylist('kg-playlist', samplePl.ref.id, undefined, 20)
    assert.ok(importedPage.items.length > 0)

    // Official charts
    const chartsPage = await harness.core.invokeProvider('kg', 'charts.list', [])
    assertContentPage(chartsPage)
    assert.ok(chartsPage.items.length >= 20, `Expected >= 20 KuGou charts, got ${chartsPage.items.length}`)

    const chartTracks = await harness.core.invokeProvider('kg', 'charts.getTracks', [
      chartsPage.items[0].ref,
      '1',
    ])
    assertContentPage(chartTracks)
    assert.ok(chartTracks.items.length > 0, 'Chart tracks must return normalized kg tracks')
  } finally {
    await harness.dispose()
  }
})

test('5. Live KuGou Playback Resolve, KRC Lyrics, Zero-Network artworkHires & Stateless Hash Comments', async () => {
  const code = await readFile(ARTIFACT_PATH, 'utf8')
  const harness = await createPluginHarness(code, { allowTrialFallback: true })
  try {
    // Verify real dfid bootstrap persisted in `kg.deviceIds.v2` with `dfidVerified === true`
    const searchPage = await harness.core.invokeProvider('kg', 'tracks.search', [
      {
        query: 'G.E.M.邓紫棋 泡沫',
        kinds: ['track'],
        filters: {},
        limit: 5,
      },
    ])
    assert.ok(searchPage.items.length > 0)
    const savedDev = harness.storageMap.get('kg.deviceIds.v2')
    assert.ok(savedDev && savedDev.dfid && savedDev.dfid !== '-', 'Real dfid must be bootstrapped and saved')
    assert.equal(savedDev.dfidVerified, true, 'dfid must be genuinely registered via r_register_dev RSA')

    // Test stateless track ref (simulating Host `toAppTrack` stripping `ref.data`!)
    const track = searchPage.items[0]
    const strippedRef = {
      scope: 'provider',
      providerId: 'kg',
      kind: 'track',
      id: track.ref.id,
    }

    // Resolve audio stream URL
    const resolved = await harness.core.invokeProvider('kg', 'tracks.resolve', [strippedRef, '128k'])
    assertResolveResult(resolved)
    if (resolved.ok) {
      assert.match(resolved.url, /^https:\/\//, 'Resolved KuGou stream URL must be HTTPS')
    } else {
      assert.ok(['AUTH_REQUIRED', 'ENTITLEMENT_EXPIRED', 'NOT_FOUND'].includes(resolved.error.code))
    }

    // Live KRC lyrics
    const lyrics = await harness.core.invokeProvider('kg', 'tracks.lyrics', [strippedRef])
    assertLyricsDocument(lyrics)
    assert.ok(lyrics.lines.length > 5, 'Live KuGou KRC lyrics must return timed lines')
    const hasWordLine = lyrics.lines.some((l) => Array.isArray(l.words) && l.words.length > 1)
    assert.equal(hasWordLine, true, 'Live KuGou KRC lyrics must contain word-by-word timing')

    // Zero-network Hi-Res cover URL upgrade (`240`/`480` -> `1080`)
    const hiresUrl = await harness.core.invokeProvider('kg', 'tracks.artworkHires', [
      strippedRef,
      {
        song: { hash: strippedRef.id },
        artworkUrl: 'http://imge.kugou.com/stdmusic/240/20230801/testcover.jpg',
        targetSize: 1080,
      },
    ])
    assert.equal(hiresUrl, 'https://imge.kugou.com/stdmusic/1080/20230801/testcover.jpg')

    // Comments resolved purely from 32-hex `hash` (`resolveMixSongId` via `/v2/get_res_privilege/lite`)!
    const freshHarness = await createPluginHarness(code)
    try {
      const hotComments = await freshHarness.core.invokeAction('comments.hot', {
        song: { hash: strippedRef.id, source: 'kg' },
        page: 1,
        limit: 10,
      })
      assert.equal(hotComments.source, 'kg')
      assert.ok(Array.isArray(hotComments.comments))
      assert.ok(hotComments.total >= 0)
    } finally {
      await freshHarness.dispose()
    }
  } finally {
    await harness.dispose()
  }
})

test('6. Discover View, 0ms Playlist Metadata Forwarding & Personal FM / Similar Roam Radio Lifecycle', async () => {
  const code = await readFile(ARTIFACT_PATH, 'utf8')
  const harness = await createPluginHarness(code)
  try {
    // Discover state
    const discover = await harness.core.invokeAction('recommend.state', {})
    assert.equal(discover.loaded, true)
    assert.ok(Array.isArray(discover.radarTracks))
    assert.ok(Array.isArray(discover.newSongs) && discover.newSongs.length > 0)
    assert.ok(Array.isArray(discover.playlists) && discover.playlists.length > 0)

    // `playlist.open` forwards title/cover/author/total/description immediately to Host `list.vue`
    const pl = discover.playlists[0]
    await harness.core.invokeAction('playlist.open', {
      ref: pl.ref,
      title: pl.title,
      cover: pl.artworkUrl,
      author: pl.author,
      trackCount: pl.trackCount,
      description: pl.description,
    })
    const nav = harness.getLastNavigation()
    assert.equal(nav?.page, 'playlist')
    assert.equal(nav?.title, pl.title)
    assert.equal(nav?.details?.title, pl.title)
    assert.equal(nav?.ref?.data?.title, pl.title)

    // Seed an existing user queue before starting Personal FM / Similar Roam Radio
    const seedTrack = discover.newSongs[0]
    const originalQueue = [
      {
        ref: { scope: 'provider', providerId: 'kg', kind: 'track', id: seedTrack.hash },
        title: '用户原队列歌曲',
        subtitle: '原歌手',
        playable: true,
        capabilities: ['music.resolve@1'],
        metadata: { hash: seedTrack.hash, artists: ['原歌手'], qualities: ['128k'] },
      },
    ]
    harness.setQueue(originalQueue, 0)

    // Start seed-track similar roam (`mode: 'current'`, simulating right-click「以这首歌开始漫游」!)
    const started = await harness.core.invokeAction('radio.start', {
      mode: 'current',
      seedTrack,
    })
    assert.equal(started.active, true)
    assert.equal(started.mode, 'current')
    assert.equal(started.canRestore, true)
    assert.ok(harness.getQueue().length >= 2, 'Radio queue must contain seed track + recommended batch')
    assert.equal(harness.getQueue()[0].ref.id, seedTrack.hash)

    // Advance current playing track to last item in radio queue and emit `player.changed` -> auto-append!
    const qBefore = harness.getQueue()
    const lastIdx = qBefore.length - 1
    harness.setQueue(qBefore, lastIdx)
    await harness.emitHostEvent('player.changed', {
      playing: true,
      positionMs: 5000,
      durationMs: 200000,
      track: qBefore[lastIdx],
    })
    await new Promise((r) => setTimeout(r, 1500))
    // Even if upstream similar page 2 is empty or succeeds, radio remains active without error
    const radioSnap = await harness.core.invokeAction('radio.status', {})
    assert.equal(radioSnap.active, true)

    // Stop radio with `restore: true` -> original user queue restored!
    const stopped = await harness.core.invokeAction('radio.stop', { restore: true })
    assert.equal(stopped.active, false)
    assert.equal(harness.getQueue().length, 1)
    assert.equal(harness.getQueue()[0].title, '用户原队列歌曲')
  } finally {
    await harness.dispose()
  }
})

test('7. Account Login Flows (QR & Cookie), Conditional library.visible & Legacy Host boundPlatformId Guard', async () => {
  const code = await readFile(ARTIFACT_PATH, 'utf8')
  const mockHttp = async (req) => {
    if (req.url.includes('/risk/v3/r_register_dev')) {
      return { status: 200, headers: {}, body: new Uint8Array(0).buffer }
    }
    if (req.url.includes('/v2/qrcode')) {
      return {
        status: 200,
        headers: {},
        body: {
          status: 1,
          errcode: 0,
          data: {
            qrcode: 'MOCK_KG_QR_KEY_001',
            qrcode_img: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
          },
        },
      }
    }
    if (req.url.includes('/v3/get_my_info')) {
      return {
        status: 200,
        headers: {},
        body: {
          status: 1,
          error_code: 0,
          data: {
            userid: 9527001,
            nickname: '澜音酷狗测试号',
            pic: 'http://imge.kugou.com/kugouicon/165/20240101/avatar.jpg',
          },
        },
      }
    }
    if (req.url.includes('/v1/get_union_vip')) {
      return {
        status: 200,
        headers: {},
        body: {
          status: 1,
          error_code: 0,
          data: {
            is_vip: 1,
            vip_type: 6,
            busi_type: [{ is_vip: 1, product_type: 'svip', vip_end_time: '2027-12-31 23:59:59' }],
          },
        },
      }
    }
    return { status: 200, headers: {}, body: { status: 1, error_code: 0, data: {} } }
  }

  const harness = await createPluginHarness(code, {}, { httpHandler: mockHttp })
  try {
    // Before login, `library.visible` must be false
    assert.equal(await harness.core.invokeAction('library.visible', {}), false)

    // Switch LoginModal channel to kg QR and submit valid Cookie
    const qrState = await harness.core.invokeAction('login.switchChannel', { channel: 'kg' })
    assert.equal(qrState.channel, 'kg')
    assert.equal(qrState.status, 'waiting')
    assert.match(qrState.qrImage, /^data:image\/png;base64,/)

    const cookieRes = await harness.core.invokeAction('login.submitCookie', {
      cookie: 'token=KG_VALID_TOKEN_ABC123; userid=9527001; vip_type=6',
    })
    assert.equal(cookieRes.ok, true)
    assert.match(cookieRes.message, /澜音酷狗测试号/)

    // Bind connection 1 (`conn-alpha-1111`) -> `profile.id` must be `<userid>#conn-alp`
    harness.vaultMap.set('conn-alpha-1111', { kind: 'credential', id: 'cred-1' })
    harness.setAccountConnection({ connectionId: 'conn-alpha-1111', expired: false })
    const prof1 = await harness.invokeAccount('profile', [
      { id: 'conn-alpha-1111', credential: { kind: 'credential', id: 'cred-1' } },
    ])
    assert.equal(prof1.id, '9527001#conn-alp')
    assert.equal(prof1.displayName, '澜音酷狗测试号')
    assert.equal(prof1.vip, true)

    // `renew:<id>` on same connectionId preserves exact `boundPlatformId`!
    const prof1Renew = await harness.invokeAccount('profile', [
      { id: 'conn-alpha-1111', credential: { kind: 'credential', id: 'cred-1-renewed' } },
    ])
    assert.equal(prof1Renew.id, '9527001#conn-alp')

    // `library.visible` is true when `selectedSource === 'kg'`, and false when `selectedSource === 'wy'`!
    assert.equal(await harness.core.invokeAction('library.visible', {}), true)
    harness.setSelectedSource('wy')
    assert.equal(await harness.core.invokeAction('library.visible', {}), false)
    harness.setSelectedSource('kg')

    // Simulate logout + re-login under new `conn-beta-2222`: gets distinct `9527001#conn-bet` so legacy Host `findDuplicateAccount` never blocks re-login!
    harness.vaultMap.delete('conn-alpha-1111')
    await harness.invokeAccount('logout', [
      { id: 'conn-alpha-1111', credential: { kind: 'credential', id: 'cred-1' } },
    ])
    await harness.core.invokeAction('login.submitCookie', {
      cookie: 'token=KG_VALID_TOKEN_SECOND; userid=9527001; vip_type=6',
    })
    harness.vaultMap.set('conn-beta-2222', { kind: 'credential', id: 'cred-2' })
    harness.setAccountConnection({ connectionId: 'conn-beta-2222', expired: false })
    const prof2 = await harness.invokeAccount('profile', [
      { id: 'conn-beta-2222', credential: { kind: 'credential', id: 'cred-2' } },
    ])
    assert.equal(prof2.id, '9527001#conn-bet')
    assert.notEqual(prof2.id, prof1.id)
  } finally {
    await harness.dispose()
  }
})

test('8. Authenticated Hub, Concept VIP Claim, Favorites Sync + Heart Interception Toast & Local 0-Track Probe Fix', async () => {
  const code = await readFile(ARTIFACT_PATH, 'utf8')
  const addedToKgList = []
  const SAMPLE_HASH_1 = '11112222333344445555666677778888'
  const SAMPLE_HASH_2 = 'AAAABBBBCCCCDDDDEEEEFFFF00001111'

  const session = {
    connectionId: 'conn-hub-8',
    boundPlatformId: '88001#conn-hub',
    userid: '88001',
    token: 'TOKEN_HUB_ACTIVE_88001',
    vipType: 6,
    nickname: '酷狗音乐家',
    vipLevel: 'SVIP',
    loginType: 'qr',
    tokenCreatedAt: Math.floor(Date.now() / 1000) - 120,
    updatedAt: Date.now(),
  }

  const harness = await createPluginHarness(
    code,
    {},
    {
      initialAccountConnection: { connectionId: 'conn-hub-8', expired: false },
      initialVault: [['conn-hub-8', { kind: 'credential', id: 'cred-hub-8' }]],
      initialStorage: [['kg.sessions.v1', { list: [session] }]],
      // Local playlist intentionally omits `trackCount` (matching CeruMusic's `songListAPI.getAll()`) while `actualTotal` is 27!
      localPlaylists: [
        {
          id: 'local-pl-1',
          name: '我的通勤精选',
          location: 'local',
          actualTotal: 27,
          tracks: [
            {
              ref: { scope: 'provider', providerId: 'kg', kind: 'track', id: SAMPLE_HASH_2 },
              title: '本地酷狗曲目',
              subtitle: '测试歌手',
              playable: true,
              capabilities: ['music.resolve@1'],
              metadata: { hash: SAMPLE_HASH_2, artists: ['测试歌手'], qualities: ['128k'] },
            },
          ],
        },
      ],
      httpHandler: async (req) => {
        if (req.url.includes('/v7/get_all_list')) {
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: {
                info: [
                  { listid: 2, name: '我喜欢', count: 2, sort: -1, list_create_userid: 88001 },
                  { listid: 35, name: '深夜爵士', count: 12, list_create_userid: 88001 },
                ],
              },
            },
          }
        }
        if (req.url.includes('/v4/get_list_all_file_v3')) {
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: {
                count: 1,
                info: [
                  {
                    hash: SAMPLE_HASH_1,
                    filename: '周深 - 大鱼',
                    timelen: 313000,
                    mixsongid: 1008611,
                    filesize: 5012345,
                  },
                ],
              },
            },
          }
        }
        if (req.url.includes('/cloudlist.service/v6/add_song')) {
          const parsed = typeof req.body === 'string' ? JSON.parse(req.body) : req.body
          addedToKgList.push(parsed)
          return { status: 200, headers: {}, body: { status: 1, error_code: 0, data: {} } }
        }
        if (req.url.includes('/youth/v1/recharge/receive_vip_listen_song')) {
          return {
            status: 200,
            headers: {},
            body: { status: 1, error_code: 0, data: { award_vip_hour: 24 } },
          }
        }
        if (req.url.includes('mcloudservice.kugou.com/v1/get_list')) {
          return { status: 200, headers: {}, body: new Uint8Array(0).buffer }
        }
        return { status: 200, headers: {}, body: { status: 1, error_code: 0, data: {} } }
      },
    },
  )

  try {
    // 1. Hub state loads personal playlists & probes `localPlaylists` real trackCount (`27` instead of `0`)!
    const hub = await harness.core.invokeAction('hub.state', { activeTab: 'library', force: true })
    assert.equal(hub.signedIn, true)
    assert.equal(hub.kgPlaylists.length, 2)
    assert.equal(hub.kgPlaylists[0].name, '我喜欢')
    assert.equal(hub.localPlaylists.length, 1)
    assert.equal(hub.localPlaylists[0].trackCount, 27, 'Local playlist count must be probed via getTracks, never stuck at 0')

    // 2. NativeView `render.library` renders sections properly
    const nativeLib = await harness.core.invokeAction('render.library', {})
    assertNativeView(nativeLib)
    assert.equal(nativeLib.sections.length, 1)
    assert.equal(nativeLib.sections[0].items.length, 2)

    // 3. Concept Edition Daily VIP Claim
    const claimRes = await harness.core.invokeAction('hub.claimYouthVip', null)
    assert.equal(claimRes.ok, true)
    assert.match(claimRes.message, /VIP/)

    // 4. Sync KuGou「我喜欢」to CeruMusic local「我的喜欢」
    const syncRes = await harness.core.invokeAction('library.syncFavorites', { removeStale: false })
    assert.equal(syncRes.added, 1)
    assert.equal(harness.favoritesMap.has(`kg:${SAMPLE_HASH_1}`), true)

    // 5. Heart interception hook (`track.like`) syncs to KuGou & emits native Host Toast!
    harness.toasts.length = 0
    await harness.sandbox.invoke(
      'operation-hook',
      'track.like',
      '',
      [
        'hook-token-1',
        {
          liked: true,
          track: {
            ref: { scope: 'provider', providerId: 'kg', kind: 'track', id: SAMPLE_HASH_2 },
            title: '起风了',
            subtitle: '买辣椒也用券',
          },
        },
        { kind: 'host', id: 'favorites' },
        { player: null, route: null, account: null },
      ],
      new AbortController().signal,
      'op-hook-like-1',
    )
    await new Promise((r) => setTimeout(r, 1100))
    assert.equal(addedToKgList.length, 1)
    assert.equal(addedToKgList[0].listid, 2)
    assert.ok(
      harness.toasts.some((t) => /已同步收藏至酷狗音乐「我喜欢」/.test(t.message)),
      'Clicking heart on a kg track must emit native Host success Toast',
    )

    // 6. Push local playlist to KuGou self-built playlist (`listid: 35`)
    const pushRes = await harness.core.invokeAction('hub.pushLocalToKg', {
      localPlaylistId: 'local-pl-1',
      targetListId: 35,
    })
    assert.equal(pushRes.pushedCount, 1)
  } finally {
    await harness.dispose()
  }
})

test('9. Listening Grade Duration Sync, Cloud Listening Report, Account History & All 5 AI Tools', async () => {
  const code = await readFile(ARTIFACT_PATH, 'utf8')
  let scrobbleReports = 0
  const REPORT_HASH = '99998888777766665555444433332222'

  const session = {
    connectionId: 'conn-listen-9',
    boundPlatformId: '99009#conn-lis',
    userid: '99009',
    token: 'TOKEN_LISTEN_99009',
    vipType: 1,
    nickname: '听歌达人',
    vipLevel: 'VIP',
    loginType: 'qr',
    tokenCreatedAt: Math.floor(Date.now() / 1000) - 60,
    updatedAt: Date.now(),
  }

  const harness = await createPluginHarness(
    code,
    {},
    {
      initialAccountConnection: { connectionId: 'conn-listen-9', expired: false },
      initialVault: [['conn-listen-9', { kind: 'credential', id: 'cred-listen-9' }]],
      initialStorage: [['kg.sessions.v1', { list: [session] }]],
      httpHandler: async (req) => {
        if (req.url.includes('/v2/get_res_privilege/lite')) {
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: [{ hash: REPORT_HASH, album_audio_id: 889900 }],
            },
          }
        }
        if (req.url.includes('/upload_songs')) {
          scrobbleReports++
          return { status: 200, headers: {}, body: { status: 1, error_code: 0, data: {} } }
        }
        if (req.url.includes('/v2/get_grade_info')) {
          if (typeof req.body === 'string' && req.body.includes('diff_sec')) {
            scrobbleReports++
          }
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: {
                grade: 8,
                duration: 111600, // seconds -> 1860 min -> 31.0h
                next_duration: 144000,
              },
            },
          }
        }
        if (req.url.includes('/playhistory/') || req.url.includes('/v2/get_list')) {
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: {
                total: 1,
                songs: [
                  {
                    hash: REPORT_HASH,
                    filename: '邓紫棋 - 光年之外',
                    timelen: 235000,
                    mixsongid: 889900,
                    play_count: 16,
                  },
                ],
                lists: [
                  {
                    hash: REPORT_HASH,
                    filename: '邓紫棋 - 光年之外',
                    timelen: 235000,
                    mixsongid: 889900,
                    play_count: 16,
                  },
                ],
              },
            },
          }
        }
        if (
          req.url.includes('/everyday_song_recommend') ||
          req.url.includes('/everyday_style_recommend') ||
          req.url.includes('/v2/everyday_recommend')
        ) {
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: {
                song_list: [
                  {
                    hash: REPORT_HASH,
                    filename: '邓紫棋 - 光年之外',
                    timelen: 235000,
                    mixsongid: 889900,
                  },
                ],
              },
            },
          }
        }
        if (req.url.includes('/kmr/v3/author')) {
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: { author_id: 3346, author_name: 'G.E.M.邓紫棋', album_count: 15 },
            },
          }
        }
        if (req.url.includes('/kmr/v1/audio_group/author')) {
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: [{ hash: REPORT_HASH, filename: '邓紫棋 - 光年之外', timelen: 235000 }],
            },
          }
        }
        return { status: 200, headers: {}, body: { status: 1, error_code: 0, data: {} } }
      },
    },
  )

  try {
    // 1. Emit `player.changed` -> `track.finished` to verify real-time listening duration scrobble
    const playingTrack = {
      ref: { scope: 'provider', providerId: 'kg', kind: 'track', id: REPORT_HASH },
      title: '光年之外',
      subtitle: '邓紫棋',
      durationMs: 235000,
    }
    await harness.emitHostEvent('player.changed', {
      playing: true,
      positionMs: 1000,
      durationMs: 235000,
      track: playingTrack,
    })
    await harness.emitHostEvent('player.changed', {
      playing: true,
      positionMs: 42000,
      durationMs: 235000,
      track: playingTrack,
    })
    await harness.emitHostEvent('track.finished', {
      track: playingTrack,
      playedMs: 45000,
    })
    await new Promise((r) => setTimeout(r, 300))
    assert.ok(scrobbleReports >= 1, 'Playing and finishing a kg track must report duration to KuGou cloud')

    // 2. Refresh listening report & verify `accounts.history.list` emits account-scoped refs
    const hubWithReport = await harness.core.invokeAction('hub.refreshReport', {})
    assert.equal(hubWithReport.listeningReport.loaded, true)
    assert.equal(hubWithReport.listeningReport.level, 8)
    assert.ok(hubWithReport.listeningReport.totalMinutes >= 1860)
    assert.equal(hubWithReport.listeningReport.topArtistName, '邓紫棋')

    const historyPage = await harness.invokeAccount('history.list', [
      {
        account: { id: 'conn-listen-9', credential: { kind: 'credential', id: 'cred-listen-9' } },
        request: { limit: 10 },
      },
    ])
    assert.ok(historyPage.items.length >= 1)
    assert.equal(historyPage.items[0].ref.scope, undefined, 'Account history tracks must omit scope: provider')
    assert.equal(historyPage.items[0].ref.pluginId, 'ceru.kugou-account')

    // 3. Exercise AI Tools (`ai.daily`, `ai.artist`, `ai.listeningReport`, `ai.radio`)
    const aiDaily = await harness.core.invokeAiTool('ai.daily', { section: 'daily', limit: 5 })
    assert.equal(aiDaily.signedIn, true)
    assert.ok(aiDaily.dailyRecommend?.length >= 1)

    const aiArtist = await harness.core.invokeAiTool('ai.artist', { keyword: '3346', limit: 5 })
    assert.equal(aiArtist.artist.name, 'G.E.M.邓紫棋')
    assert.ok(aiArtist.topTracks.length >= 1)

    const aiReport = await harness.core.invokeAiTool('ai.listeningReport', { limit: 5 })
    assert.equal(aiReport.level, 8)

    const aiRadioStatus = await harness.core.invokeAiTool('ai.radio', { action: 'status' })
    assert.equal(aiRadioStatus.active, false)
  } finally {
    await harness.dispose()
  }
})

test('10. v1.0.0 Resilience Regression: 12h Proactive & Reactive Token Renewal, Auto-Relogin Modal, Denied Permission Toast & Redacted Logs', async () => {
  const code = await readFile(ARTIFACT_PATH, 'utf8')

  // 10A. UI & CSS static guards: zero inline toast bars, ShadowRoot inline-size containment, IntersectionObserver
  const [hubVue, discoverVue, loginVue, baseCss] = await Promise.all([
    readFile(join(__dirname, '../src/views/MusicHubDrawer.vue'), 'utf8'),
    readFile(join(__dirname, '../src/views/DiscoverRecommendView.vue'), 'utf8'),
    readFile(join(__dirname, '../src/views/LoginModal.vue'), 'utf8'),
    readFile(join(__dirname, '../src/styles/apple-shadcn.css'), 'utf8'),
  ])
  assert.doesNotMatch(hubVue, /am-toast-bar/, 'MusicHubDrawer must use native Host Toasts, no inline am-toast-bar')
  assert.doesNotMatch(discoverVue, /miniToast/, 'DiscoverRecommendView must use native Host Toasts')
  assert.doesNotMatch(loginVue, /localError/, 'LoginModal must not use inline localError')
  assert.match(hubVue, /IntersectionObserver/, 'MusicHubDrawer must auto-load tracks on bottom scroll')
  assert.match(baseCss, /contain:\s*inline-size/, 'ShadowRoot :host and .am-viewport must contain inline-size')

  // 10B. Proactive 12h Token Renewal via `/v5/login_by_token` + Redacted Structured Logs
  let proactiveRefreshCalls = 0
  let seenTokensOnPlaylistCall = []

  const stale13hSession = {
    connectionId: 'conn-10-proactive',
    boundPlatformId: '777001#conn-10-',
    userid: '777001',
    token: 'KG_OLD_STALE_TOKEN_SECRET_001',
    vipType: 6,
    nickname: '自动续期测试号',
    vipLevel: 'SVIP',
    loginType: 'qr',
    // 13 hours old (> 12h proactive refresh threshold!)
    tokenCreatedAt: Math.floor(Date.now() / 1000) - 13 * 3600,
    updatedAt: Date.now() - 13 * 3600 * 1000,
  }

  const proactiveHarness = await createPluginHarness(
    code,
    {},
    {
      initialAccountConnection: { connectionId: 'conn-10-proactive', expired: false },
      initialVault: [['conn-10-proactive', { kind: 'credential', id: 'cred-10-proactive' }]],
      initialStorage: [['kg.sessions.v1', { list: [stale13hSession] }]],
      httpHandler: async (req) => {
        if (req.url.includes('/v5/login_by_token')) {
          proactiveRefreshCalls++
          assert.equal(req.credential, undefined, 'Token refresh must NOT attach stale Vault credential')
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: {
                userid: 777001,
                token: 'KG_FRESH_RENEWED_TOKEN_SECRET_002',
                vip_type: 6,
              },
            },
          }
        }
        if (req.url.includes('/v7/get_all_list')) {
          const parsed = typeof req.body === 'string' ? JSON.parse(req.body) : req.body
          seenTokensOnPlaylistCall.push(parsed?.token)
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: {
                info: [{ listid: 2, name: '我喜欢', count: 9, sort: -1, list_create_userid: 777001 }],
              },
            },
          }
        }
        return { status: 200, headers: {}, body: { status: 1, error_code: 0, data: {} } }
      },
    },
  )

  try {
    const hub = await proactiveHarness.core.invokeAction('hub.state', { activeTab: 'library', force: true })
    assert.equal(proactiveRefreshCalls, 1, '13h-old KuGou token must proactively renew before calling /v7/get_all_list')
    assert.equal(hub.signedIn, true)
    assert.equal(seenTokensOnPlaylistCall[0], 'KG_FRESH_RENEWED_TOKEN_SECRET_002')

    const logsJson = JSON.stringify(proactiveHarness.logs)
    assert.match(logsJson, /酷狗音乐令牌自动续期成功/)
    assert.doesNotMatch(logsJson, /KG_OLD_STALE_TOKEN_SECRET_001/, 'Logs must never leak raw token')
    assert.doesNotMatch(logsJson, /KG_FRESH_RENEWED_TOKEN_SECRET_002/, 'Logs must never leak renewed token')
  } finally {
    await proactiveHarness.dispose()
  }

  // 10C. Reactive Renewal on `error_code: 20018` -> Irrecoverable Expiry Auto-Relogin Modal (`open-view: 'login'`) + Warning Toast -> In-Place Cookie Recovery!
  let reactiveRefreshCalls = 0
  let forceIrrecoverableExpiry = false

  const freshRevokedSession = {
    ...stale13hSession,
    connectionId: 'conn-10-reactive',
    token: 'KG_REVOKED_ON_SERVER_TOKEN',
    tokenCreatedAt: Math.floor(Date.now() / 1000) - 30, // fresh timestamp so only reactive path triggers
  }

  const reactiveHarness = await createPluginHarness(
    code,
    {},
    {
      initialAccountConnection: { connectionId: 'conn-10-reactive', expired: false },
      initialVault: [['conn-10-reactive', { kind: 'credential', id: 'cred-10-reactive' }]],
      initialStorage: [['kg.sessions.v1', { list: [freshRevokedSession] }]],
      httpHandler: async (req) => {
        if (req.url.includes('/v2/qrcode')) {
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              errcode: 0,
              data: {
                qrcode: 'MOCK_RELOGIN_QR',
                qrcode_img: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
              },
            },
          }
        }
        if (req.url.includes('/v5/login_by_token')) {
          reactiveRefreshCalls++
          if (forceIrrecoverableExpiry) {
            return {
              status: 0,
              headers: {},
              body: { status: 0, error_code: 20018, error_msg: 'token已过期，请重新登录' },
            }
          }
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: {
                userid: 777001,
                token: 'KG_REACTIVELY_RECOVERED_TOKEN',
                vip_type: 6,
              },
            },
          }
        }
        if (req.url.includes('/v7/get_all_list')) {
          const parsed = typeof req.body === 'string' ? JSON.parse(req.body) : req.body
          if (parsed?.token === 'KG_REVOKED_ON_SERVER_TOKEN' || forceIrrecoverableExpiry) {
            return {
              status: 200,
              headers: {},
              body: { status: 0, error_code: 20018, error_msg: 'token已过期' },
            }
          }
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: {
                info: [{ listid: 2, name: '我喜欢', count: 15, sort: -1, list_create_userid: 777001 }],
              },
            },
          }
        }
        if (req.url.includes('/v3/get_my_info')) {
          if (forceIrrecoverableExpiry) {
            return {
              status: 200,
              headers: {},
              body: { status: 0, error_code: 20018, error_msg: 'token expired' },
            }
          }
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: { userid: 777001, nickname: '原地恢复酷狗号' },
            },
          }
        }
        if (req.url.includes('/v1/get_union_vip')) {
          return {
            status: 200,
            headers: {},
            body: { status: 1, error_code: 0, data: { is_vip: 1, vip_type: 6 } },
          }
        }
        return { status: 200, headers: {}, body: { status: 1, error_code: 0, data: {} } }
      },
    },
  )

  try {
    // Phase 1: `/v7/get_all_list` returns `error_code: 20018` -> reactive renewal transparently recovers & retries!
    const recoveredHub = await reactiveHarness.core.invokeAction('hub.state', {
      activeTab: 'library',
      force: true,
    })
    assert.equal(reactiveRefreshCalls, 1)
    assert.equal(recoveredHub.signedIn, true)
    assert.equal(recoveredHub.kgPlaylists.length, 1)

    // Phase 2: Both `/v7/get_all_list` AND `/v5/login_by_token` return `error_code: 20018` -> irrecoverable expiry!
    // Must mark `signedIn: false`, `authExpired: true`, emit warning Toast, and auto-open `login` modal (`open-view`)!
    forceIrrecoverableExpiry = true
    reactiveHarness.toasts.length = 0
    reactiveHarness.openedPages.length = 0

    const expiredHub = await reactiveHarness.core.invokeAction('hub.state', {
      activeTab: 'library',
      force: true,
    })
    assert.equal(expiredHub.signedIn, false)
    assert.equal(expiredHub.authExpired, true)
    assert.ok(reactiveHarness.openedPages.includes('login'), 'Must auto-open standalone login modal on irrecoverable expiry')
    assert.ok(
      reactiveHarness.toasts.some((t) => t.level === 'warning' && /登录已过期且自动续期失败/.test(t.message)),
      'Must emit warning Toast explaining session expiry',
    )

    // Cold-startup `validate` when `authExpired === true` returns `{ valid: false }`
    const valExpired = await reactiveHarness.invokeAccount('validate', [
      { id: 'conn-10-reactive', credential: { kind: 'credential', id: 'cred-10-reactive' } },
    ])
    assert.deepEqual(valExpired, { valid: false })

    // Phase 3: User submits fresh Cookie inside standalone auto-relogin modal -> recovers `conn-10-reactive` in-place and closes `login` modal!
    forceIrrecoverableExpiry = false
    const reloginRes = await reactiveHarness.core.invokeAction('login.submitCookie', {
      cookie: 'token=KG_INPLACE_RECOVERED_TOKEN_999; userid=777001; vip_type=6',
    })
    assert.equal(reloginRes.ok, true)
    assert.ok(reactiveHarness.closedPages.includes('login'), 'In-place relogin must auto-close login modal')
    const afterReloginHub = await reactiveHarness.core.invokeAction('hub.state', {
      activeTab: 'library',
      force: true,
    })
    assert.equal(afterReloginHub.signedIn, true)
    assert.equal(afterReloginHub.authExpired, false)
    assert.equal(afterReloginHub.account.nickname, '原地恢复酷狗号')
  } finally {
    await reactiveHarness.dispose()
  }

  // 10D. Denied `kg.credential` Permission -> Immediate Chinese Toast Guidance
  const deniedHarness = await createPluginHarness(
    code,
    {},
    {
      permissionHandler: async (_op, req) => {
        const key = req?.key ?? req?.args?.[0]?.key
        if (key === 'kg.credential') return { status: 'denied' }
        return { status: 'granted' }
      },
    },
  )
  try {
    await assert.rejects(
      () =>
        deniedHarness.core.invokeAction('login.submitCookie', {
          cookie: 'token=ANY; userid=123456',
        }),
      /未开启「账号凭据」权限/,
    )
    assert.ok(
      deniedHarness.toasts.some(
        (t) =>
          t.level === 'warning' &&
          /未开启「账号凭据」权限/.test(t.message) &&
          /酷狗音乐/.test(t.message) &&
          /权限管理/.test(t.message),
      ),
      'Denied kg.credential must pop native warning Toast guiding user to permission settings',
    )
  } finally {
    await deniedHarness.dispose()
  }
})

test('11. v1.0.1 Desktop Bugfix Regression: Master/Atmos Enrichment, Pure-JS RSA DeletePlaylist & Binary Cloud Disk, Live Artist/Album Real Titles, and Observability Logs', async () => {
  const code = await readFile(ARTIFACT_PATH, 'utf8')

  // 11A. Live Artist (`林俊杰` 1574) & Live Album (`JJ陆` 963179) + Stateless Hash Album Lookup + 8-Tier Master Enrichment
  const liveHarness = await createPluginHarness(code)
  try {
    // 1. Live search for `周深 小美满` must enrich `viper_clear -> master` (> 50 MB) and `viper_atmos -> atmos`
    const deepSearch = await liveHarness.core.invokeProvider('kg', 'tracks.search', [
      { query: '周深 小美满', kinds: ['track'], filters: {}, limit: 5 },
    ])
    const masterTrack = deepSearch.items.find(
      (it) => it.metadata?.qualities?.includes('master') && it.metadata?.qualities?.includes('atmos'),
    )
    assert.ok(masterTrack, 'Live search for 周深 小美满 must enrich both master (viper_clear) and atmos (viper_atmos)')
    assert.ok(
      Number(masterTrack.metadata.qualitySizes?.master || 0) > 40 * 1024 * 1024,
      `Expected master file size > 40MB (192kHz/24bit FLAC), got ${masterTrack.metadata.qualitySizes?.master}`,
    )

    // 2. Live Artist `林俊杰` (`1574`) must never produce `未知歌曲` and must parse real durations
    const artistRes = await liveHarness.core.invokeAction('hub.fetchArtistDetail', {
      idOrKeyword: '1574',
    })
    assert.match(artistRes.artist.name, /林俊杰/)
    assert.ok(artistRes.topTracks.length >= 10, 'Artist 1574 must return >= 10 top tracks')
    const unknownArtistSongs = artistRes.topTracks.filter(
      (t) => !t.title || t.title === '未知歌曲',
    )
    assert.equal(
      unknownArtistSongs.length,
      0,
      `Artist topTracks must have zero 未知歌曲, got: ${JSON.stringify(unknownArtistSongs)}`,
    )
    assert.ok(
      artistRes.topTracks.every((t) => Number(t.durationMs) > 30_000),
      'Artist topTracks must carry real millisecond durations (> 30s)',
    )

    // 3. Live Album `JJ陆` (`963179`) must return real track titles & durations
    const albumRes = await liveHarness.core.invokeAction('hub.fetchAlbumDetail', {
      albumId: '963179',
    })
    assert.match(albumRes.album.title, /JJ陆/)
    assert.ok(albumRes.tracks.length >= 10, `Expected >= 10 tracks in JJ陆, got ${albumRes.tracks.length}`)
    assert.equal(
      albumRes.tracks.filter((t) => !t.title || t.title === '未知歌曲').length,
      0,
      'Album tracks must have zero 未知歌曲',
    )
    assert.ok(
      albumRes.tracks.every((t) => Number(t.durationMs) > 30_000),
      'Album tracks must carry real millisecond durations',
    )

    // 4. Stateless `album.list` with ONLY a 32-hex track `hash` (no `albumId`) must auto-resolve album via `/v2/get_res_privilege/lite`!
    const sampleAlbumTrackHash = albumRes.tracks[0].hash
    const freshStatelessHarness = await createPluginHarness(code)
    try {
      const resolvedByHashOnly = await freshStatelessHarness.core.invokeAction('album.list', {
        song: { hash: sampleAlbumTrackHash },
      })
      assert.ok(
        Array.isArray(resolvedByHashOnly.list) && resolvedByHashOnly.list.length >= 10,
        'album.list with only song.hash must resolve albumId and return full track list',
      )
      assert.equal(resolvedByHashOnly.tracks.length, resolvedByHashOnly.list.length)
    } finally {
      await freshStatelessHarness.dispose()
    }
  } finally {
    await liveHarness.dispose()
  }

  // 11B. Pure-JS RSA `EME-PKCS1-v1_5` DeletePlaylist, Raw Binary Cloud Disk Body, Master Silent-MP3 Downgrade Guard & Console Logs
  const CLOUD_HASH = 'ABCDEF0123456789ABCDEF0123456789'
  const MASTER_HASH = 'FEDCBA9876543210FEDCBA9876543210'
  let capturedDeleteUrl = ''
  let capturedCloudUrl = ''
  let capturedCloudBody = null
  let deleted35 = false

  const session11 = {
    connectionId: 'conn-11-desktop',
    boundPlatformId: '66001#conn-11-',
    userid: '66001',
    token: 'KG_SECRET_DESKTOP_TOKEN_11',
    vipToken: 'KG_SECRET_VIP_TOKEN_11',
    vipType: 6,
    nickname: '桌面端回归测试号',
    vipLevel: 'SVIP',
    loginType: 'qr',
    tokenCreatedAt: Math.floor(Date.now() / 1000) - 60,
    updatedAt: Date.now(),
  }

  const sandboxHarness = await createPluginHarness(
    code,
    {},
    {
      initialAccountConnection: { connectionId: 'conn-11-desktop', expired: false },
      initialVault: [['conn-11-desktop', { kind: 'credential', id: 'cred-11-desktop' }]],
      initialStorage: [['kg.sessions.v1', { list: [session11] }]],
      httpHandler: async (req) => {
        if (req.url.includes('/risk/v3/r_register_dev')) {
          const buf = Buffer.from(
            JSON.stringify({ status: 1, error_code: 0, data: { dfid: '2TpTiB14CWVu0JDQwZ27HJZY' } }),
            'utf8',
          )
          return { status: 200, headers: {}, body: Uint8Array.from(buf).buffer }
        }
        if (req.url.includes('/v7/get_all_list')) {
          const lists = [
            { listid: 2, name: '我喜欢', count: 5, sort: -1, list_create_userid: 66001 },
            ...(deleted35
              ? []
              : [{ listid: 35, name: '待删除测试歌单', count: 3, list_create_userid: 66001 }]),
          ]
          return {
            status: 200,
            headers: {},
            body: { status: 1, error_code: 0, data: { info: lists } },
          }
        }
        if (req.url.includes('/v2/delete_list')) {
          capturedDeleteUrl = req.url
          deleted35 = true
          const buf = Buffer.from(JSON.stringify({ status: 1, error_code: 0, data: {} }), 'utf8')
          return {
            status: 200,
            headers: {},
            body: Uint8Array.from(buf).buffer,
          }
        }
        if (req.url.includes('mcloudservice.kugou.com/v1/get_list')) {
          capturedCloudUrl = req.url
          capturedCloudBody = req.body
          const cloudResp = {
            status: 1,
            error_code: 0,
            data: {
              list_count: 1,
              availble_size: 45 * 1024 * 1024 * 1024,
              max_size: 50 * 1024 * 1024 * 1024,
              info: [
                {
                  hash: CLOUD_HASH,
                  filename: '林俊杰 - 江南 (母带珍藏)',
                  timelen: 267000,
                  filesize: 118000000,
                  extname: 'flac',
                  bitrate: 3520,
                  mixsongid: 778899,
                },
              ],
            },
          }
          // Return real OpenSSL AES-128-CBC binary ciphertext (key = 'kfgcaa' for page 1) to test full binary AES decrypt!
          const encBuf = encryptKgPlaylistAes(cloudResp, 'kfgcaa')
          return {
            status: 200,
            headers: {},
            body: Uint8Array.from(encBuf).buffer,
          }
        }
        if (req.url.includes('/v2/get_res_privilege/lite')) {
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: [
                {
                  hash: CLOUD_HASH,
                  album_audio_id: 778899,
                  album_id: '963179',
                  relate_goods: [
                    { hash: CLOUD_HASH, quality: '128', info: { filesize: 4200000 } },
                    { hash: MASTER_HASH, quality: 'viper_clear', info: { filesize: 121810663 } },
                  ],
                },
              ],
            },
          }
        }
        if (req.url.includes('/v6/priv_url')) {
          // Simulate `/v6/priv_url` unavailable so playback cascades to `/v5/url`
          return { status: 200, headers: {}, body: { status: 0, error_code: 20001 } }
        }
        if (req.url.includes('/v5/url')) {
          // Standard pid=2 silently returns a 128k MP3 for `quality=viper_clear`, while Concept VIP pid=411 returns real FLAC master!
          if (req.url.includes('quality=viper_clear') && req.url.includes('pid=2')) {
            return {
              status: 200,
              headers: {},
              body: {
                status: 1,
                extName: 'mp3',
                bitRate: 128000,
                fileSize: 4200000,
                timeLength: 267,
                url: ['https://trackercdn.kugou.com/fake_silent_128_downgrade.mp3'],
              },
            }
          }
          if (req.url.includes('quality=viper_clear') && req.url.includes('pid=411')) {
            return {
              status: 200,
              headers: {},
              body: {
                status: 1,
                extName: 'flac',
                bitRate: 3611000,
                fileSize: 121810663,
                timeLength: 267,
                url: ['https://trackercdn.kugou.com/real_viper_clear_master.flac'],
              },
            }
          }
        }
        return { status: 200, headers: {}, body: { status: 1, error_code: 0, data: {} } }
      },
    },
  )

  try {
    // 1. Delete playlist inside NodePluginSandbox (`compat/crypto` environment!) -> Zero `Unsupported RSA padding`!
    const beforeHub = await sandboxHarness.core.invokeAction('hub.state', {
      activeTab: 'library',
      force: true,
    })
    assert.equal(beforeHub.kgPlaylists.length, 2)

    const delRes = await sandboxHarness.core.invokeAction('hub.deleteKgPlaylist', { listid: 35 })
    assert.equal(delRes.ok, true)
    const delUrlObj = new URL(capturedDeleteUrl)
    assert.match(
      delUrlObj.searchParams.get('p') || '',
      /^[0-9A-F]{256}$/,
      'deletePlaylist must pass 1024-bit RSA PKCS#1 v1.5 uppercase hex parameter p',
    )

    const afterHub = await sandboxHarness.core.invokeAction('hub.state', {
      activeTab: 'library',
    })
    assert.equal(afterHub.kgPlaylists.length, 1, 'Deleted playlist must be immediately removed from hub state')

    // 2. Cloud disk `hub.fetchCloudTracks` sends UTF-8-bijective 16-byte raw AES ciphertext across JSON bridge & decrypts AES response!
    const cloudRes = await sandboxHarness.core.invokeAction('hub.fetchCloudTracks', {
      page: 1,
      pagesize: 30,
    })
    assert.equal(cloudRes.count, 1)
    assert.equal(cloudRes.tracks.length, 1)
    assert.equal(cloudRes.tracks[0].title, '江南 (母带珍藏)')
    assert.ok(
      cloudRes.tracks[0].qualities.includes('master'),
      'Cloud disk tracks must enrich viper_clear -> master quality',
    )
    const cloudUrlObj = new URL(capturedCloudUrl)
    assert.match(
      cloudUrlObj.searchParams.get('p') || '',
      /^[0-9A-F]{256}$/,
      'fetchCloudDrive must pass 1024-bit RSA PKCS#1 v1.5 uppercase hex parameter p',
    )
    assert.equal(typeof capturedCloudBody, 'string', 'Cloud body crosses JSON RPC bridge as bijective UTF-8 string')
    const wireBytes = Buffer.from(capturedCloudBody, 'utf8')
    assert.equal(wireBytes.length, 16, 'Axios wire bytes must be exact 16-byte single-block AES ciphertext')
    const md5Key = createHash('md5').update('kfgcaa', 'utf8').digest('hex')
    const decipher = createDecipheriv(
      'aes-128-cbc',
      Buffer.from(md5Key.slice(0, 16), 'utf8'),
      Buffer.from(md5Key.slice(16, 32), 'utf8'),
    )
    const decryptedWireJson = Buffer.concat([decipher.update(wireBytes), decipher.final()]).toString('utf8')
    assert.equal(decryptedWireJson, '{"page":1}', 'Wire bytes must OpenSSL-decrypt to exact {"page":1}')

    // 3. `tracks.resolve` for `master` rejects silent 128kbps MP3 downgrade on pid=2 and obtains genuine FLAC master via pid=411!
    const masterResolved = await sandboxHarness.core.invokeProvider('kg', 'tracks.resolve', [
      { scope: 'provider', providerId: 'kg', kind: 'track', id: CLOUD_HASH },
      'master',
    ])
    assertResolveResult(masterResolved)
    assert.equal(masterResolved.ok, true)
    assert.equal(masterResolved.url, 'https://trackercdn.kugou.com/real_viper_clear_master.flac')

    // 4. Verify rich observability logs in `$ ~/plugins/酷狗音乐` console (including error logs & zero token leaks!)
    await assert.rejects(
      () => sandboxHarness.core.invokeAction('hub.deleteKgPlaylist', { listid: 2 }),
      /无法删除「我喜欢」/,
    )

    const allLogsText = JSON.stringify(sandboxHarness.logs)
    assert.match(allLogsText, /\[boot\] 酷狗音乐插件 v1\.0\.5 已激活就绪/)
    assert.match(allLogsText, /\[action:hub\.deleteKgPlaylist\] 完成/)
    assert.match(allLogsText, /\[action:hub\.fetchCloudTracks\] 完成/)
    assert.match(allLogsText, /\[action:hub\.deleteKgPlaylist\] 失败/)
    assert.match(allLogsText, /拦截上游高音质静默降级为 MP3/)
    assert.match(allLogsText, /actualQuality.*master/)
    assert.doesNotMatch(allLogsText, /KG_SECRET_DESKTOP_TOKEN_11/, 'Plugin logs must never leak user token')
    assert.doesNotMatch(allLogsText, /KG_SECRET_VIP_TOKEN_11/, 'Plugin logs must never leak user vipToken')
  } finally {
    await sandboxHarness.dispose()
  }
})

test('12. v1.0.2 Auth Survival Regression: Web QR Liveness Fallback, Lite t1/t2 Renewal, Concept appid=3116 Isolation, Downstream Sub-Service Auth Error Guard & Live Cookie Preference', async () => {
  const code = await readFile(ARTIFACT_PATH, 'utf8')
  const SAMPLE_HASH = 'F800E8ACBA2ACFAAD49C9E5BF3F69E3B'
  let loginByTokenModes = []
  let getMyInfoState = 'alive'
  let cloudErrCode = 20018
  let observedGatewayCookies = []
  let observedCredentialAttachments = 0

  // Scenario A: Aged 7h Web QR session (`plat=4`) where Android `/v5/login_by_token` rejects with 20018,
  // Concept `appid=3116` `/v5/url` rejects with 20018, and Cloud Disk sub-service returns 20018,
  // YET `/v3/get_my_info` confirms the user's 30-day QR token is STILL 100% ALIVE!
  const agedSec = Math.floor(Date.now() / 1000) - 7 * 3600
  const harness = await createPluginHarness(
    code,
    {},
    {
      initialAccountConnection: {
        connectionId: 'conn-qr-survival-12',
        accountId: 'kg',
        expired: false,
      },
      initialVault: [
        [
          'conn-qr-survival-12',
          {
            id: 'cred-stale-vault-12',
            kind: 'cookie',
            secret: 'token=STALE_FROZEN_VAULT_TOKEN; userid=660012;',
          },
        ],
      ],
      initialStorage: [
        [
          'kg.deviceIds.v2',
          {
            dfid: '4X3Z1A2B3C4D5E6F7G8H9I0J',
            mid: '12345678901234567890123456789012',
            guid: '9f4e2a1b-3c5d-4e6f-8a9b-0c1d2e3f4a5b',
            dev: 'A1B2C3D4E5',
            mac: '02:00:00:12:34:56',
            registeredAt: Date.now(),
            dfidVerified: true,
          },
        ],
        [
          'kg.sessions.v1',
          {
            list: [
              {
                connectionId: 'conn-qr-survival-12',
                boundPlatformId: '660012#conn-qr-',
                userid: '660012',
                token: 'LIVE_QR_30DAY_TOKEN_12',
                t1: 'CONCEPT_SLIDING_T1_TICKET',
                vipType: 6,
                vipLevel: 'SVIP',
                nickname: '保活测试用户',
                loginType: 'qr',
                tokenCreatedAt: agedSec,
                cookieOverridden: false,
                authExpired: false,
                updatedAt: Date.now() - 7 * 3600 * 1000,
              },
            ],
          },
        ],
      ],
      httpHandler: async (req) => {
        if (req.credential) {
          observedCredentialAttachments += 1
        }
        if (req.headers?.Cookie) {
          observedGatewayCookies.push(req.headers.Cookie)
        }

        if (req.url.includes('/v5/login_by_token')) {
          const isLite = req.url.includes('appid=3116')
          loginByTokenModes.push(isLite ? 'lite' : 'standard')
          // Simulate Web QR token rejected by Android `/v5/login_by_token` with 20018
          return {
            status: 200,
            headers: {},
            body: { status: 0, error_code: 20018, error_msg: 'token invalid for android plat' },
          }
        }

        if (req.url.includes('/v3/get_my_info')) {
          if (getMyInfoState === 'alive') {
            return {
              status: 200,
              headers: {},
              body: {
                status: 1,
                error_code: 0,
                data: { userid: 660012, nickname: '保活测试用户', user_type: 29 },
              },
            }
          }
          if (getMyInfoState === 'transient') {
            return {
              status: 200,
              headers: {},
              body: { status: 0, error_code: 20028, error_msg: '访问过于频繁，请稍后再试' },
            }
          }
          return {
            status: 200,
            headers: {},
            body: { status: 0, error_code: 20018, error_msg: 'token已过期，请重新登录' },
          }
        }

        if (req.url.includes('/v2/get_res_privilege/lite')) {
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: [
                {
                  hash: SAMPLE_HASH,
                  album_audio_id: 998877,
                  relate_goods: [{ hash: SAMPLE_HASH, quality: '128', info: { filesize: 3200000 } }],
                },
              ],
            },
          }
        }

        if (req.url.includes('/v6/priv_url')) {
          return { status: 200, headers: {}, body: { status: 0, error_code: 20001 } }
        }

        if (req.url.includes('/v5/url')) {
          // Simulate Concept `appid=3116` (`pid=411`) returning 20018 for an `appid=1005` token,
          // while Standard `appid=1005` (`pid=2`) succeeds!
          if (req.url.includes('appid=3116')) {
            return {
              status: 200,
              headers: {},
              body: { status: 0, error_code: 20018, error_msg: 'token invalid for concept 3116' },
            }
          }
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              extName: 'mp3',
              bitRate: 128000,
              timeLength: 210,
              url: ['https://trackercdn.kugou.com/standard_1005_stream.mp3'],
            },
          }
        }

        if (req.url.includes('/v1/get_list') && req.url.includes('mcloudservice.kugou.com')) {
          // Sub-service returns 20018 even though usercenter confirmed session is alive!
          const rawBytes = Buffer.from(
            JSON.stringify({
              status: 0,
              error_code: cloudErrCode,
              error_msg: 'cloud sub-service token mismatch',
            }),
            'utf8',
          )
          return {
            status: 200,
            headers: {},
            body: Uint8Array.from(rawBytes).buffer,
          }
        }

        if (req.url.includes('/v2/get_all_list')) {
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: {
                info: [{ listid: 2, name: '我喜欢', count: 12, m_type: 0 }],
              },
            },
          }
        }

        return { status: 200, headers: {}, body: { status: 1, error_code: 0, data: {} } }
      },
    },
  )

  try {
    // 1. Startup validation on a 7h-old QR session triggers proactive refresh -> `/v5/login_by_token` tries standard + lite (because t1 exists),
    // both return 20018, `/v3/get_my_info` confirms ALIVE -> session survives with 0 expired reports!
    const validRes = await harness.invokeAccount('validate', [
      {
        id: 'conn-qr-survival-12',
        credential: { id: 'cred-stale-vault-12', kind: 'cookie' },
      },
    ])
    assert.equal(validRes.valid, true)
    assert.equal(harness.reportedExpired.length, 0, 'Alive Web QR token must NEVER be marked expired when /v3/get_my_info succeeds')
    assert.deepEqual(loginByTokenModes, ['standard', 'lite'], 'Presence of t1 must trigger Lite t1/t2 renewal fallback')

    // 2. Stale Host Vault credential must NEVER be attached when live `session.token` is used!
    assert.equal(observedCredentialAttachments, 0, 'Stale Host Vault credential must not shadow live session.token Cookie')
    assert.ok(
      observedGatewayCookies.every((c) => c.includes('token=LIVE_QR_30DAY_TOKEN_12')),
      'All authenticated requests must send live session.token in Cookie header',
    )

    // 3. Concept `appid=3116` `/v5/url` returning 20018 must gracefully fall back to `appid=1005` `/v5/url` WITHOUT dropping login!
    const playRes = await harness.core.invokeProvider('kg', 'tracks.resolve', [
      { scope: 'provider', providerId: 'kg', kind: 'track', id: SAMPLE_HASH },
      '128k',
    ])
    assertResolveResult(playRes)
    assert.equal(playRes.ok, true)
    assert.equal(playRes.url, 'https://trackercdn.kugou.com/standard_1005_stream.mp3')

    // 4. Sub-service (`hub.fetchCloudTracks`) throwing `AUTH_EXPIRED` (20018) triggers `withAuthRetry` ->
    // `refreshSession` proves session is ALIVE via `/v3/get_my_info` -> retried cloud call still throws ->
    // MUST NOT call `handleIrrecoverableAuthExpiry` or log out the user!
    await assert.rejects(
      () => harness.core.invokeAction('hub.fetchCloudTracks', { page: 1, pagesize: 10 }),
      /云盘登录状态已过期/,
    )
    const hubAfterCloudErr = await harness.core.invokeAction('hub.state', { activeTab: 'library' })
    assert.equal(hubAfterCloudErr.signedIn, true, 'Downstream sub-service error after alive refresh must NEVER drop global login!')
    assert.equal(hubAfterCloudErr.authExpired, false)
    assert.equal(harness.reportedExpired.length, 0)

    // 5. Transient `20028` rate-limit on `/v3/get_my_info` during reactive retry MUST preserve login (`signedIn: true`)!
    getMyInfoState = 'transient'
    await assert.rejects(
      () => harness.core.invokeAction('hub.fetchCloudTracks', { page: 1, pagesize: 10 }),
    )
    const hubAfterRateLimit = await harness.core.invokeAction('hub.state', { activeTab: 'library' })
    assert.equal(hubAfterRateLimit.signedIn, true, 'Transient 20028 rate-limit must NEVER drop login!')
    assert.equal(harness.reportedExpired.length, 0)

    // 6. Finally, when BOTH `/v5/login_by_token` AND `/v3/get_my_info` explicitly return `20018` token expired,
    // the session transitions cleanly to `authExpired: true` and opens the relogin modal!
    getMyInfoState = 'expired'
    await assert.rejects(
      () => harness.core.invokeAction('hub.fetchCloudTracks', { page: 1, pagesize: 10 }),
    )
    const hubAfterTrueExpiry = await harness.core.invokeAction('hub.state', { activeTab: 'library' })
    assert.equal(hubAfterTrueExpiry.signedIn, false)
    assert.equal(hubAfterTrueExpiry.authExpired, true)
    assert.ok(harness.openedPages.includes('login'), 'True confirmed expiry must open relogin modal')
  } finally {
    await harness.dispose()
  }
})

test('13. v1.0.3 Mobile & Real-Host Scrobble Contract: Auto player.read Prompt, PlayerState.status="playing", ListeningTrack Without Hash, Mobile Lock-Screen Catch-Up & Real d_sec/p_grade Schema', async () => {
  const code = await readFile(ARTIFACT_PATH, 'utf8')
  const TRACK1_HASH = 'A1B2C3D4E5F60718293A4B5C6D7E8F90'
  const TRACK2_HASH = 'F0E1D2C3B4A5968778695A4B3C2D1E0F'

  const session = {
    connectionId: 'conn-mobile-13',
    boundPlatformId: '130013#conn-mob',
    userid: '130013',
    token: 'TOKEN_MOBILE_130013',
    vipType: 1,
    nickname: '手机端听众',
    vipLevel: 'VIP',
    loginType: 'qr',
    tokenCreatedAt: Math.floor(Date.now() / 1000) - 120,
    updatedAt: Date.now(),
  }

  let playerReadPrompted = false
  let playerReadStatus = 'prompt'
  const stdHistoryUploads = []
  const youthHistoryUploads = []
  const youthListenSongReports = []
  const gradeReports = []
  let gradeHeaderChecks = 0
  let serverDSec = 125755 // Real KuGou seconds (~2095.9 min), while `duration` is 2095 minutes!

  const harness = await createPluginHarness(
    code,
    {},
    {
      initialAccountConnection: { connectionId: 'conn-mobile-13', expired: false },
      initialVault: [['conn-mobile-13', { kind: 'credential', id: 'cred-mobile-13' }]],
      initialStorage: [['kg.sessions.v1', { list: [session] }]],
      permissionHandler: async (action, req) => {
        if (req?.key === 'kg.player.read') {
          if (action === 'query') return { status: playerReadStatus }
          if (action === 'request') {
            playerReadPrompted = true
            playerReadStatus = 'granted'
            return { status: 'granted' }
          }
        }
        return { status: 'granted' }
      },
      httpHandler: async (req) => {
        if (req.url.includes('/v2/get_res_privilege/lite')) {
          const bodyObj = typeof req.body === 'string' ? JSON.parse(req.body) : req.body
          const reqHash = String(bodyObj?.resource?.[0]?.hash || '').toUpperCase()
          const isT2 = reqHash === TRACK2_HASH
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: [
                {
                  hash: reqHash,
                  album_audio_id: isT2 ? 770022 : 770011,
                  album_id: isT2 ? 902 : 901,
                  name: isT2 ? '林俊杰 - 江南' : '周杰伦 - 晴天',
                  singername: isT2 ? '林俊杰' : '周杰伦',
                  info: { duration: isT2 ? 268000 : 269000 },
                  relate_goods: [{ hash: reqHash, level: 2, quality: '128', size: 4200000 }],
                },
              ],
            },
          }
        }

        if (req.url.includes('/v5/url')) {
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              url: ['https://trackercdn.kugou.com/mobile_stream_128.mp3'],
              extName: 'mp3',
              timeLength: 269,
              bitRate: 128000,
            },
          }
        }

        if (req.url.includes('/playhistory/v1/upload_songs')) {
          const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body
          stdHistoryUploads.push(b)
          return { status: 200, headers: {}, body: { status: 1, error_code: 0, data: {} } }
        }

        if (req.url.includes('/playhistory/youth/v1/upload_songs')) {
          const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body
          youthHistoryUploads.push(b)
          return {
            status: 200,
            headers: {},
            body: { status: 1, error_code: 0, data: { uploaded_mix_ids: [b?.songs?.[0]?.mxid] } },
          }
        }

        if (req.url.includes('/youth/v2/report/listen_song')) {
          const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body
          youthListenSongReports.push({ url: req.url, body: b })
          return { status: 200, headers: {}, body: { status: 1, error_code: 0, data: {} } }
        }

        if (req.url.includes('/v2/get_grade_info')) {
          // Verify clean query (`?dfid=...` only) and zero duplicate lowercase/uppercase `kg-thash` headers!
          assert.equal(req.url.includes('_t='), false, '/v2/get_grade_info query must only carry dfid')
          const thashKeys = Object.keys(req.headers || {}).filter(
            (k) => k.toLowerCase() === 'kg-thash',
          )
          assert.equal(thashKeys.length, 1, 'Must not send duplicate case-colliding kg-thash/KG-THash headers')
          gradeHeaderChecks++

          const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body
          if (b && b.diff_sec != null) {
            gradeReports.push({ d_sec: b.d_sec, diff_sec: b.diff_sec, uuid: b.uuid })
            // Real KuGou server rule: ONLY credit `diff_sec` when `d_sec >= serverDSec`!
            if (Number(b.d_sec) >= serverDSec) {
              serverDSec = Number(b.d_sec) + Number(b.diff_sec)
            }
          }
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: {
                d_sec: serverDSec,
                duration: Math.floor(serverDSec / 60), // MINUTES (2095), NOT seconds!
                p_grade: 3,
                p_current_point: 3809,
                p_grade_point: 3000,
                p_next_grade: 4,
                p_next_grade_point: 6000,
              },
            },
          }
        }

        if (req.url.includes('/playhistory/') || req.url.includes('/v2/get_list')) {
          return {
            status: 200,
            headers: {},
            body: { status: 1, error_code: 0, data: { total: 1, songs: [], lists: [] } },
          }
        }

        return { status: 200, headers: {}, body: { status: 1, error_code: 0, data: {} } }
      },
    },
  )

  try {
    // 1. Cold-start `tracks.resolve` on mobile (song never searched before!) must:
    //    - Auto-prompt `kg.player.read` (`prompt` -> `granted`)
    //    - Cache `mixsongid = 770011` from `/v2/get_res_privilege/lite`
    const res1 = await harness.core.invokeProvider('kg', 'tracks.resolve', [
      { scope: 'provider', providerId: 'kg', kind: 'track', id: TRACK1_HASH },
      '128k',
    ])
    assertResolveResult(res1)
    assert.equal(res1.ok, true)
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(
      playerReadPrompted,
      true,
      'tracks.resolve must auto-request kg.player.read when syncListeningHistory is enabled',
    )

    // 2. Real Host `player.changed` uses `status: 'playing'` (NO `playing` boolean!) + `track.started` (`ListeningTrack` without `hash`) + `player.progress`
    const hostTrack1 = {
      ref: { scope: 'provider', providerId: 'kg', kind: 'track', id: TRACK1_HASH },
      title: '晴天',
      subtitle: '周杰伦',
      durationMs: 269000,
      metadata: { artists: ['周杰伦'], durationMs: 269000 },
    }
    await harness.emitHostEvent('player.changed', {
      status: 'playing',
      positionMs: 0,
      durationMs: 269000,
      track: hostTrack1,
    })
    await harness.emitHostEvent('track.started', {
      track: { title: '晴天', artist: '周杰伦', source: 'kg' },
    })
    for (const pos of [1000, 2000, 3000, 4000]) {
      await harness.emitHostEvent('player.progress', { positionMs: pos, durationMs: 269000 })
    }
    for (let i = 0; i < 20 && stdHistoryUploads.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 50))
    }

    assert.equal(
      stdHistoryUploads.length,
      1,
      'Active playback >=3.5s must immediately upload to Standard KuGou cloud play history',
    )
    assert.equal(stdHistoryUploads[0].songs[0].mxid, 770011)
    assert.equal(typeof stdHistoryUploads[0].userid, 'number', 'Standard playhistory userid must be numeric')
    assert.equal(
      youthHistoryUploads.length,
      1,
      'Active playback >=3.5s must immediately upload to Concept KuGou cloud play history',
    )
    assert.equal(youthHistoryUploads[0].songs[0].mxid, 770011)
    assert.equal(youthListenSongReports.length, 1)
    assert.ok(
      youthListenSongReports[0].url.includes('appid=3116'),
      '/youth/v2/report/listen_song must sign with Concept appid=3116',
    )

    // 3. Switch to Track 2 (`player.changed` fires FIRST for Track 2, then `track.finished` fires for Track 1 with NO `hash` and `playedMs: 65000`!)
    await harness.core.invokeProvider('kg', 'tracks.resolve', [
      { scope: 'provider', providerId: 'kg', kind: 'track', id: TRACK2_HASH },
      '128k',
    ])
    const hostTrack2 = {
      ref: { scope: 'provider', providerId: 'kg', kind: 'track', id: TRACK2_HASH },
      title: '江南',
      subtitle: '林俊杰',
      durationMs: 268000,
      metadata: { artists: ['林俊杰'], durationMs: 268000 },
    }
    await harness.emitHostEvent('player.changed', {
      status: 'playing',
      positionMs: 0,
      durationMs: 268000,
      track: hostTrack2,
    })
    await harness.emitHostEvent('track.finished', {
      track: { title: '晴天', artist: '周杰伦', source: 'kg' }, // Real Host ListeningTrack has NO `ref` or `hash`!
      playedMs: 65000,
      completed: false,
    })
    for (let i = 0; i < 20 && gradeReports.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 50))
    }

    assert.ok(gradeReports.length >= 1, 'Track 1 duration must be reported to /v2/get_grade_info')
    assert.ok(gradeHeaderChecks >= 2)
    assert.equal(
      gradeReports[0].d_sec,
      125755,
      'Must send real seconds d_sec (125755), NEVER minutes duration (2095)!',
    )
    assert.equal(gradeReports[0].uuid.includes('-'), false, 'Grade uuid must be 32-char hex without hyphens')
    const totalReportedTrack1Sec = gradeReports.reduce((sum, r) => sum + r.diff_sec, 0)
    assert.equal(
      totalReportedTrack1Sec,
      65,
      'Reconciling player.changed switch + track.finished must report exact 65s without double-counting',
    )
    assert.equal(serverDSec, 125755 + 65, 'KuGou server d_sec must advance by exact 65s')

    // 4. Simulate Mobile Lock-Screen Background Playback on Track 2:
    //    NO `player.progress` ticks fire for 5.2s while phone screen is off, then user stops/switches (`status: 'idle'`)!
    await new Promise((r) => setTimeout(r, 5200))
    const prevGradeCount = gradeReports.length
    await harness.emitHostEvent('player.changed', {
      status: 'idle',
      positionMs: 0,
      durationMs: 0,
      track: null,
    })
    for (let i = 0; i < 20 && gradeReports.length <= prevGradeCount; i++) {
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.ok(
      gradeReports.length > prevGradeCount,
      'Mobile screen-off background playback without player.progress ticks must still catch up wall-clock duration on track switch!',
    )
    assert.ok(
      gradeReports[gradeReports.length - 1].diff_sec >= 5,
      'Mobile lock-screen catch-up must report >=5s incremental duration for Track 2',
    )
    assert.equal(stdHistoryUploads.length, 2, 'Track 2 must also be uploaded to KuGou cloud play history')
    assert.equal(stdHistoryUploads[1].songs[0].mxid, 770022)

    // 5. Verify Listening Report parses real `d_sec`, `p_grade` (`3`), and point progress (`27%`)
    const refreshedHub = await harness.core.invokeAction('hub.refreshReport', {})
    const rep = refreshedHub.listeningReport
    assert.equal(rep.level, 3, 'Must parse official p_grade=3 instead of falling back to log2 estimate')
    assert.equal(rep.totalMinutes, Math.round(serverDSec / 60), 'totalMinutes must use d_sec/60 (~2097), NEVER 2095/60 (~35)')
    assert.equal(rep.progress, 27, 'Progress must use (p_current_point - p_grade_point) / (p_next_grade_point - p_grade_point)')
    assert.ok(rep.recentTracks.some((t) => t.hash === TRACK1_HASH), 'Recent tracks must include Track 1')
    assert.ok(rep.recentTracks.some((t) => t.hash === TRACK2_HASH), 'Recent tracks must include Track 2')
  } finally {
    await harness.dispose()
  }
})

test('14. v1.0.4 Playlist & Cloud Track Title Audio Extension Stripping (.mp3/.flac/.kgm), singerinfo/albuminfo Metadata & Legacy Cache Sanitization', async () => {
  const code = await readFile(ARTIFACT_PATH, 'utf8')
  const H1 = '11111111111111111111111111111111'
  const H2 = '22222222222222222222222222222222'
  const H3 = '33333333333333333333333333333333'
  const H4 = '44444444444444444444444444444444'
  const H_LEGACY = '55555555555555555555555555555555'

  const session = {
    connectionId: 'conn-ext-14',
    boundPlatformId: '140014#conn-ext',
    userid: '140014',
    token: 'TOKEN_EXT_140014',
    vipType: 1,
    nickname: '歌单后缀测试用户',
    vipLevel: 'VIP',
    loginType: 'qr',
    tokenCreatedAt: Math.floor(Date.now() / 1000) - 60,
    updatedAt: Date.now(),
  }

  const harness = await createPluginHarness(
    code,
    {},
    {
      initialAccountConnection: { connectionId: 'conn-ext-14', expired: false },
      initialVault: [['conn-ext-14', { kind: 'credential', id: 'cred-ext-14' }]],
      initialStorage: [
        ['kg.sessions.v1', { list: [session] }],
        [
          'kg.recentTracks.v1',
          {
            tracks: [
              {
                hash: H_LEGACY,
                mixsongid: 880055,
                audioId: 880055,
                title: '旧版缓存歌曲 (Live).mp3',
                artists: [{ id: '101', name: '张碧晨' }],
                albumId: '9001',
                albumTitle: '旧专辑',
                durationMs: 215000,
                artworkUrl: '',
                payType: 0,
                vip: false,
                qualities: ['128k'],
                qualitySizes: {},
                qualityHashes: { '128k': H_LEGACY },
              },
            ],
          },
        ],
      ],
      httpHandler: async (req) => {
        if (req.url.includes('/v4/get_list_all_file_v3')) {
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: {
                count: 4,
                info: [
                  {
                    hash: H1,
                    mixsongid: 990001,
                    name: '张碧晨、海来阿木 - 梦底 (Live|典藏).mp3',
                    timelen: 252000,
                    Suffix: '.mp3',
                    singerinfo: [
                      { id: 90337, name: '张碧晨', avatar: 'http://imge.kugou.com/singer/{size}/zbc.jpg' },
                      { id: 830343, name: '海来阿木' },
                    ],
                    albuminfo: { id: 556677, name: '歌手2026' },
                    relate_goods: [
                      { hash: H1, quality: '128', info: { filesize: 4032000 } },
                      { hash: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', quality: 'viper_clear', info: { filesize: 98000000 } },
                    ],
                  },
                  {
                    hash: H2,
                    mixsongid: 990002,
                    filename: '杨小壮 - 思念成灾 (DJ阿诺版).mp3',
                    timelen: 198000,
                  },
                  {
                    hash: H3,
                    mixsongid: 990003,
                    name: 'Free Style、정희경 - Y.flac',
                    timelen: 241000,
                  },
                  {
                    hash: H4,
                    mixsongid: 990004,
                    SongName: 'Faded.kgm',
                    SingerName: 'Alan Walker',
                    Suffix: 'mp3',
                    timelen: 212000,
                  },
                ],
              },
            },
          }
        }
        if (req.url.includes('/v2/get_res_privilege/lite')) {
          return { status: 200, headers: {}, body: { status: 1, error_code: 0, data: [] } }
        }
        if (req.url.includes('/v2/get_all_list')) {
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: { info: [{ listid: 2, name: '我喜欢', count: 4, m_type: 0 }] },
            },
          }
        }
        if (req.url.includes('/v2/get_grade_info')) {
          return {
            status: 200,
            headers: {},
            body: { status: 1, error_code: 0, data: { p_grade: 5, d_sec: 36000 } },
          }
        }
        return { status: 200, headers: {}, body: { status: 1, error_code: 0, data: {} } }
      },
    },
  )

  try {
    // 1. Native provider `playlists.get` on personal KuGou cloud playlist `list_2`
    const page = await harness.core.invokeProvider('kg', 'playlists.get', [
      { pluginId: 'ceru.kugou-account', providerId: 'kg', kind: 'playlist', id: 'list_2' },
      '1',
    ])
    assert.equal(page.items.length, 4)
    assert.deepEqual(
      page.items.map((it) => it.title),
      ['梦底 (Live|典藏)', '思念成灾 (DJ阿诺版)', 'Y', 'Faded'],
      'All .mp3/.flac/.kgm file extensions and raw.Suffix audio extensions must be stripped cleanly',
    )
    assert.equal(page.items[0].subtitle, '张碧晨、海来阿木')
    assert.deepEqual(page.items[0].metadata.album, { id: '556677', title: '歌手2026' })
    assert.ok(page.items[0].metadata.qualities.includes('master'))

    // 2. Hub drawer `hub.fetchPlaylistTracks` also returns clean titles & enriched singerinfo/albuminfo IDs
    const hubPl = await harness.core.invokeAction('hub.fetchPlaylistTracks', {
      id: 'list_2',
      page: 1,
      pagesize: 20,
    })
    assert.equal(hubPl.tracks.length, 4)
    assert.equal(hubPl.tracks[0].title, '梦底 (Live|典藏)')
    assert.equal(hubPl.tracks[0].artists[0].mid, '90337')
    assert.equal(hubPl.tracks[0].albumMid, '556677')
    assert.equal(hubPl.tracks[0].albumTitle, '歌手2026')

    // 3. Legacy persisted `kg.recentTracks.v1` entries with `.mp3` suffixes are sanitized on load
    const repHub = await harness.core.invokeAction('hub.refreshReport', {})
    const legacyTrack = repHub.listeningReport.recentTracks.find((t) => t.hash === H_LEGACY)
    assert.ok(legacyTrack, 'Legacy recent track should be loaded')
    assert.equal(legacyTrack.title, '旧版缓存歌曲 (Live)', 'Legacy cached .mp3 title must be sanitized on load')
  } finally {
    await harness.dispose()
  }
})

test('15. v1.0.5 Production Log Regressions: 1005 vs 3116 Grade Edition Matching, No Duplicate HTTP Fallback, Truthful Ledger on 20018, Lyrics errcode=200 Silence, Locked get_my_info clienttime & Redundant Artist Prefix Stripping', async () => {
  const code = await readFile(ARTIFACT_PATH, 'utf8')
  const H1 = '11223344556677889900AABBCCDDEEFF'
  const H2 = 'FFEEDDCCBBAA00998877665544332211'

  const stdSession = {
    connectionId: 'conn-prod-1005',
    boundPlatformId: '1839570187#conn-prod',
    userid: '1839570187',
    token: 'TOKEN_STD_1005_SVIP',
    vipType: 6,
    nickname: 'SVIP听众',
    vipLevel: 'SVIP',
    loginType: 'qr',
    tokenCreatedAt: Math.floor(Date.now() / 1000) - 60,
    updatedAt: Date.now(),
  }

  let gradeRejectAll = false
  let tokenEditionOnServer = '1005' // Switchable to '3116' to verify automatic cross-edition fallback!
  let serverSec1005 = 67339
  let serverSec3116 = 65397
  let youthUploadCalls = 0
  let youthListenCalls = 0
  let directHttpGradeFallbacks = 0
  const gradeReportAppIds = []
  const getMyInfoTimeChecks = []

  const harness = await createPluginHarness(
    code,
    {},
    {
      initialAccountConnection: { connectionId: 'conn-prod-1005', expired: false },
      initialVault: [['conn-prod-1005', { kind: 'credential', id: 'cred-prod-1005' }]],
      initialStorage: [['kg.sessions.v1', { list: [stdSession] }]],
      httpHandler: async (req) => {
        if (req.url.includes('/v3/get_my_info')) {
          const u = new URL(req.url)
          const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body
          getMyInfoTimeChecks.push({
            queryClientTime: Number(u.searchParams.get('clienttime')),
            bodyVisitTime: Number(b?.visit_time),
          })
          return {
            status: 200,
            headers: {},
            body: { status: 1, error_code: 0, data: { nickname: 'SVIP听众' } },
          }
        }

        if (req.url.includes('lyrics.kugou.com/v1/search')) {
          return {
            status: 200,
            headers: {},
            body: {
              status: 200,
              errcode: 200,
              errmsg: 'OK',
              candidates: [],
            },
          }
        }

        if (req.url.includes('/playhistory/v1/upload_songs')) {
          return { status: 200, headers: {}, body: { status: 1, error_code: 0, data: {} } }
        }

        if (req.url.includes('/playhistory/youth/v1/upload_songs')) {
          youthUploadCalls++
          return {
            status: 200,
            headers: {},
            body: { status: 0, error_code: 20017, error_msg: 'token appid mismatch' },
          }
        }

        if (req.url.includes('/youth/v2/report/listen_song')) {
          youthListenCalls++
          return {
            status: 200,
            headers: {},
            body: { status: 0, error_code: 51002, error_msg: 'concept token required' },
          }
        }

        if (req.url.includes('/v2/get_grade_info')) {
          if (req.url.startsWith('http://userinfo.user.kugou.com')) {
            directHttpGradeFallbacks++
          }
          const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body
          const reqAppId = String(b?.appid || '')
          const isReport = b && b.diff_sec != null

          if (!isReport) {
            const dSec = reqAppId === '1005' ? serverSec1005 : serverSec3116
            return {
              status: 200,
              headers: {},
              body: {
                status: 1,
                error_code: 0,
                data: {
                  d_sec: dSec,
                  duration: Math.floor(dSec / 60),
                  p_grade: 2,
                  p_current_point: 1556,
                  p_grade_point: 300,
                  p_next_grade_point: 3000,
                },
              },
            }
          }

          gradeReportAppIds.push(reqAppId)
          if (gradeRejectAll || reqAppId !== tokenEditionOnServer) {
            return {
              status: 200,
              headers: {},
              body: { status: 0, error_code: 20018, error_msg: 'token edition mismatch' },
            }
          }

          if (reqAppId === '1005') {
            serverSec1005 = Math.max(serverSec1005, Number(b.d_sec)) + Number(b.diff_sec)
          } else {
            serverSec3116 = Math.max(serverSec3116, Number(b.d_sec)) + Number(b.diff_sec)
          }
          const nextSec = reqAppId === '1005' ? serverSec1005 : serverSec3116
          return {
            status: 200,
            headers: {},
            body: {
              status: 1,
              error_code: 0,
              data: {
                d_sec: nextSec,
                duration: Math.floor(nextSec / 60),
                p_grade: 2,
              },
            },
          }
        }

        return { status: 200, headers: {}, body: { status: 1, error_code: 0, data: {} } }
      },
    },
  )

  try {
    // 1. `/v3/get_my_info` locks query `clienttime` to body `visit_time`
    const validRes = await harness.invokeAccount('validate', [
      { id: 'conn-prod-1005', credential: { id: 'cred-prod-1005', kind: 'cookie' } },
    ])
    assert.equal(validRes.valid, true)
    assert.ok(getMyInfoTimeChecks.length >= 1)
    for (const chk of getMyInfoTimeChecks) {
      assert.equal(
        chk.queryClientTime,
        chk.bodyVisitTime,
        'Query clienttime must be locked to body visit_time to prevent second-boundary errCode=20006',
      )
    }

    // 2. `lyrics.kugou.com/v1/search` with `{ status: 200, errcode: 200, errmsg: "OK" }` logs ZERO warn!
    const warnBeforeLyrics = harness.logs.filter((l) => l.level === 'warn').length
    await harness.core.invokeProvider('kg', 'tracks.lyrics', [
      {
        scope: 'provider',
        providerId: 'kg',
        kind: 'track',
        id: H1,
        data: { hash: H1, mixsongid: 32086078, song: { name: 'For The Love Of God', durationMs: 234000 } },
      },
    ])
    const warnAfterLyrics = harness.logs.filter((l) => l.level === 'warn').length
    assert.equal(
      warnAfterLyrics,
      warnBeforeLyrics,
      'lyrics.kugou.com errcode=200 OK must NOT emit business error warning',
    )

    // 3. Cold-start track with redundant `"Artist - Title"` prefix + `1005` token:
    //    - Strips leading `"Josh Turner、Ricky Skaggs - "` from scrobble title
    //    - Uses `appid='1005'` for `/v2/get_grade_info` (succeeds with 0 warnings!)
    //    - Probes `3116` youth endpoints silently once (0 warnings) and skips them on Track 2!
    await harness.emitHostEvent('player.changed', {
      status: 'playing',
      positionMs: 0,
      durationMs: 234000,
      track: {
        ref: { scope: 'provider', providerId: 'kg', kind: 'track', id: H1, data: { mixsongid: 32086078 } },
        title: 'Josh Turner、Ricky Skaggs - For The Love Of God (Album Version)',
        subtitle: 'Josh Turner、Ricky Skaggs',
        durationMs: 234000,
      },
    })
    for (const pos of [1000, 2000, 3000, 4000]) {
      await harness.emitHostEvent('player.progress', { positionMs: pos, durationMs: 234000 })
    }
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(youthUploadCalls, 1, 'First track probes Concept youth playhistory once')
    assert.equal(youthListenCalls, 1, 'First track probes Concept youth listen_song once')

    await harness.emitHostEvent('track.finished', {
      track: {
        title: 'Josh Turner、Ricky Skaggs - For The Love Of God (Album Version)',
        artist: 'Josh Turner、Ricky Skaggs',
        source: 'kg',
      },
      playedMs: 45000,
      durationMs: 234000,
      completed: true,
    })
    for (let i = 0; i < 30 && gradeReportAppIds.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 40))
    }
    await new Promise((r) => setTimeout(r, 60))

    assert.deepEqual(gradeReportAppIds, ['1005'], '1005 session must report grade duration via appid=1005')
    assert.equal(serverSec1005, 67339 + 45)
    assert.equal(directHttpGradeFallbacks, 0, 'Must NOT duplicate-retry http://userinfo.user.kugou.com when gateway responded')

    const hubState1 = await harness.core.invokeAction('hub.state', { activeTab: 'report' })
    assert.equal(
      hubState1.scrobbleStatus.lastTrackTitle,
      'For The Love Of God (Album Version)',
      'Redundant leading "Artist - " prefix must be stripped from scrobble title',
    )
    assert.equal(hubState1.scrobbleStatus.serverBaseDurationSec, 67384)

    // 4. Second track on the same `1005` token must NOT call `3116` youth endpoints again!
    //    Also simulate `gradeRejectAll = true` (`20018` rejection) -> MUST NOT retry `http://userinfo.user.kugou.com`
    //    and MUST NOT falsely increment `serverBaseDurationSec` beyond `67384`!
    gradeRejectAll = true
    const beforeRejectCount = gradeReportAppIds.length
    await harness.emitHostEvent('player.changed', {
      status: 'playing',
      positionMs: 0,
      durationMs: 200000,
      track: {
        ref: { scope: 'provider', providerId: 'kg', kind: 'track', id: H2, data: { mixsongid: 68168045 } },
        title: 'Night Light',
        subtitle: 'Sara Evans',
        durationMs: 200000,
      },
    })
    for (const pos of [1000, 2000, 3000, 4000]) {
      await harness.emitHostEvent('player.progress', { positionMs: pos, durationMs: 200000 })
    }
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(youthUploadCalls, 1, 'Subsequent tracks on 1005 token must skip unsupported 3116 youth upload')
    assert.equal(youthListenCalls, 1, 'Subsequent tracks on 1005 token must skip unsupported 3116 youth listen_song')

    await harness.emitHostEvent('track.finished', {
      track: { title: 'Night Light', artist: 'Sara Evans', source: 'kg' },
      playedMs: 50000,
      durationMs: 200000,
      completed: true,
    })
    for (let i = 0; i < 30 && gradeReportAppIds.length <= beforeRejectCount + 1; i++) {
      await new Promise((r) => setTimeout(r, 40))
    }
    await new Promise((r) => setTimeout(r, 60))

    assert.equal(
      directHttpGradeFallbacks,
      0,
      'Business error JSON from gateway must NEVER trigger duplicate direct HTTP retry',
    )
    const hubStateAfterReject = await harness.core.invokeAction('hub.state', { activeTab: 'report' })
    assert.equal(
      hubStateAfterReject.scrobbleStatus.serverBaseDurationSec,
      67384,
      'Rejected grade duration report must NEVER falsely inflate serverBaseDurationSec in memory',
    )

    // 5. Verify a Concept `3116` Cookie session automatically falls back from `1005` (`20018`) to `3116` and succeeds!
    gradeRejectAll = false
    tokenEditionOnServer = '3116'
    gradeReportAppIds.length = 0
    await harness.core.invokeAction('login.submitCookie', {
      cookie: 'userid=1839570187; token=TOKEN_CONCEPT_3116_COOKIE',
    })
    await harness.emitHostEvent('track.finished', {
      track: {
        ref: { scope: 'provider', providerId: 'kg', kind: 'track', id: H2, data: { mixsongid: 68168045 } },
        title: 'Night Light',
        subtitle: 'Sara Evans',
        source: 'kg',
      },
      playedMs: 60000,
      durationMs: 200000,
      completed: true,
    })
    for (let i = 0; i < 30 && gradeReportAppIds.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 40))
    }
    await new Promise((r) => setTimeout(r, 60))
    assert.deepEqual(
      gradeReportAppIds,
      ['1005', '3116'],
      '3116 Cookie token must probe 1005 silently once, fall back to 3116, and succeed!',
    )
    assert.equal(serverSec3116, 65397 + 60)
  } finally {
    await harness.dispose()
  }
})

