export const PLUGIN_ID = 'ceru.kugou-account' as const
export const PROVIDER_ID = 'kg' as const
export const ACCOUNT_ID = 'kg' as const
export const IMPORTER_ID = 'kg-playlist' as const
export const LYRIC_CONVERTER_ID = 'kg-krc' as const

export const PERMISSION_KEYS = {
  NETWORK: 'kg.network',
  CREDENTIAL: 'kg.credential',
  PLAYER_CONTROL: 'kg.player.control',
  PLAYER_READ: 'kg.player.read',
  LIBRARY_READ: 'kg.library.read',
  LIBRARY_WRITE: 'kg.library.write',
  LIBRARY_DELETE: 'kg.library.delete',
  LIBRARY_INTERCEPT: 'kg.library.intercept',
} as const

export const PERMISSION_LABELS: Record<string, string> = {
  [PERMISSION_KEYS.NETWORK]: '网络访问',
  [PERMISSION_KEYS.CREDENTIAL]: '账号凭据',
  [PERMISSION_KEYS.PLAYER_CONTROL]: '播放控制',
  [PERMISSION_KEYS.PLAYER_READ]: '播放状态读取',
  [PERMISSION_KEYS.LIBRARY_READ]: '歌单读取',
  [PERMISSION_KEYS.LIBRARY_WRITE]: '歌单修改',
  [PERMISSION_KEYS.LIBRARY_DELETE]: '歌单删除',
  [PERMISSION_KEYS.LIBRARY_INTERCEPT]: '红心同步拦截',
}

export const QUALITIES = [
  '128k',
  '192k',
  '320k',
  'flac',
  'hires',
  'atmos',
  'atmos_plus',
  'master',
] as const

export type KgQuality = (typeof QUALITIES)[number]

/**
 * Maps CeruMusic canonical 8-tier quality IDs to KuGou upstream quality identifiers.
 * - `atmos`: 蝰蛇全景声 (`viper_atmos`, ~60-85 MB multichannel spatial audio)
 * - `atmos_plus`: 全景增强 (`viper_surround` / `viper_atmos`)
 * - `master`: 蝰蛇超清母带 (`viper_clear`, 192kHz/24bit ~3600 kbps, ~90-140 MB FLAC)
 *   Note: KuGou `viper_tape` is a 320 kbps analog tape DSP preset (same hash as `320`) and must NOT map to `master`.
 */
export const QUALITY_TO_KG: Record<KgQuality, string> = {
  '128k': '128',
  '192k': '320',
  '320k': '320',
  flac: 'flac',
  hires: 'high',
  atmos: 'viper_atmos',
  atmos_plus: 'viper_atmos',
  master: 'viper_clear',
}

export const KG_TO_QUALITY: Record<string, KgQuality> = {
  '128': '128k',
  '192': '192k',
  '320': '320k',
  flac: 'flac',
  high: 'hires',
  viper_atmos: 'atmos',
  viper_surround: 'atmos_plus',
  magic_atmos: 'atmos_plus',
  dolby: 'atmos_plus',
  viper_clear: 'master',
  viper_master: 'master',
  super: 'master',
}

export const KG_APPID = 1005
export const KG_CLIENTVER = 20489
export const KG_TRACKER_VER = 11430
export const KG_SRCAPPID = 2919
export const KG_CONCEPT_APPID = 3116
export const KG_CONCEPT_CLIENTVER = 11621
export const KG_GRADE_CLIENTVER = '10597'

export const KG_WX_APPID = 'wx79f2c4418704b4f8'
export const KG_WX_SECRET = '4efcab88b700769e376e3f6087b8abc9'

export const KG_GATEWAY_BASE = 'https://gateway.kugou.com'
export const KG_LOGIN_USER_BASE = 'https://login-user.kugou.com'
export const KG_USERSERVICE_BASE = 'https://userservice.kugou.com'
export const KG_LYRICS_BASE = 'https://lyrics.kugou.com'
export const KG_VIP_BASE = 'https://kugouvip.kugou.com'
export const KG_CLOUD_BASE = 'https://mcloudservice.kugou.com'
export const KG_LISTEN_BASE = 'https://listenservice.kugou.com'
export const KG_IMAGE_BASE = 'https://expendablekmr.kugou.com'
export const KG_RELATED_BASE = 'https://listkmrp3cdnretry.kugou.com'
export const KG_OPENAPI_BASE = 'https://openapi.kugou.com'
export const KG_MOBILECDN_BASE = 'http://mobilecdn.kugou.com'

export const KG_ANDROID_SALT = 'OIlwieks28dk2k092lksi2UIkp'
export const KG_CONCEPT_SALT = 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA'
export const KG_WEB_SALT = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt'
export const KG_SIGN_KEY_SALT = '57ae12eb6890223e355ccfcb74edf70d'
export const KG_LITE_SIGN_KEY_SALT = '185672dd44712f60bb1736df5a377e82'
export const KG_CLOUD_SALT = 'ebd1ac3134c880bda6a2194537843caa0162e2e7'

export const KG_TOKEN_REFRESH_KEY = '90b8382a1bb4ccdcf063102053fd75b8'
export const KG_TOKEN_REFRESH_IV = 'f063102053fd75b8'
export const KG_LITE_TOKEN_REFRESH_KEY = 'c24f74ca2820225badc01946dba4fdf7'
export const KG_LITE_TOKEN_REFRESH_IV = 'adc01946dba4fdf7'
export const KG_LITE_T1_KEY = '5e4ef500e9597fe004bd09a46d8add98'
export const KG_LITE_T1_IV = '04bd09a46d8add98'
export const KG_LITE_T2_KEY = 'fd14b35e3f81af3817a20ae7adae7020'
export const KG_LITE_T2_IV = '17a20ae7adae7020'
export const KG_FM_UINFO_KEY = '269b560a2955ee7c8aeeeefaafe136da'
export const KG_FM_UINFO_IV = '6a74a4b145d6a017'

export const KG_ANDROID_UA = 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi'

export const PUBLIC_RSA_KEY =
  '-----BEGIN PUBLIC KEY-----\n' +
  'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDIAG7QOELSYoIJvTFJhMpe1s/gbjDJX51HBNnEl5HXqTW6lQ7LC8jr9fWZTwusknp+sVGzwd40MwP6U5yDE27M/X1+UR4tvOGOqp94TJtQ1EPnWGWXngpeIW5GxoQGao1rmYWAu6oi1z9XkChrsUdC6DJE5E221wf/4WLFxwAtRQIDAQAB\n' +
  '-----END PUBLIC KEY-----'

export const PUBLIC_LITE_RSA_KEY =
  '-----BEGIN PUBLIC KEY-----\n' +
  'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDECi0Np2UR87scwrvTr72L6oO01rBbbBPriSDFPxr3Z5syug0O24QyQO8bg27+0+4kBzTBTBOZ/WWU0WryL1JSXRTXLgFVxtzIY41Pe7lPOgsfTCn5kZcvKhYKJesKnnJDNr5/abvTGf+rHG3YRwsCHcQ08/q6ifSioBszvb3QiwIDAQAB\n' +
  '-----END PUBLIC KEY-----'

export const NEW_SONG_AREAS = [
  { id: 0, label: '全部' },
  { id: 21608, label: '华语' },
  { id: 28, label: '欧美' },
  { id: 24045, label: '韩国' },
  { id: 24047, label: '日本' },
] as const
