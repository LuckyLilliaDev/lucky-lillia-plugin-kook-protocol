import { Schema } from '@luckylillia-dev/plugin-sdk'

export interface Config {
  token: string
  /** Enable zlib compression on the KOOK WebSocket gateway (`compress=1`) */
  compress: boolean
  /** KOOK API origin, e.g. https://www.kookapp.cn */
  endpoint: string
  /** Max inbound media download size in MB (0 keeps original clean CDN URLs) */
  mediaMaxSize: number
  /** Days to retain locally cached inbound media */
  mediaCacheDays: number
}

export const DEFAULT_ENDPOINT = 'https://www.kookapp.cn'

/** KOOK Bot Token format: `<version>/<base64>/<base64>`, e.g. `1/MTIzNDU=/xxxxxxxx==` */
export const TOKEN_PATTERN = /^\d+\/[A-Za-z0-9+/=_-]+\/[A-Za-z0-9+/=_-]+$/

// Root Schema.object so WebUI SchemaForm renders native inputs instead of falling back to raw JSON.
export const Config: Schema<Config> = Schema.object({
  token: Schema.string().role('secret').default('')
    .description('Bot Token：在 KOOK 开发者中心应用「机器人」页开启 WebSocket 模式后获取，形如 1/MTIzNDU=/...'),
  compress: Schema.boolean().default(true)
    .description('网关传输压缩：开启后 Gateway 下行帧使用 zlib 压缩（compress=1），排查问题或兼容代理时可关闭'),
  endpoint: Schema.string().role('link').default(DEFAULT_ENDPOINT)
    .description('API 地址：默认官方接口 https://www.kookapp.cn，使用反向代理时修改'),
  mediaMaxSize: Schema.natural().min(0).max(50).default(20)
    .description('媒体下载上限（MB）：收到的图片、语音、视频和文件不超过此大小时下载到本地缓存（0 为不下载，直接保留原始链接）'),
  mediaCacheDays: Schema.natural().min(1).default(7)
    .description('媒体缓存保留天数：下载到本地的媒体文件保留天数'),
}) as Schema<Config>
