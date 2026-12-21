import type { Context } from '@luckylillia-dev/plugin-sdk'
import { KookApi, KookError, sleep } from './api.js'
import { KookBot, Status } from './bot.js'
import { Config, DEFAULT_ENDPOINT, TOKEN_PATTERN } from './config.js'
import { KookGateway } from './gateway.js'
import type { KookInternal } from './internal.js'
import { MediaStore } from './media.js'
import { UpdateQueue } from './receive.js'
import { registerTestRoute } from './testRoute.js'

export { Config }
export { KookApi, KookBot, KookError, KookGateway, Status, type KookInternal }
export type * as Kook from './types.js'

export const name = 'kook'
export const inject = ['bots', 'std:http', 'webuiServer']

declare module '@luckylillia-dev/plugin-sdk' {
  interface PlatformInternals {
    kook: KookInternal
  }
}

const HTTP_TIMEOUT = 120_000
const LOGIN_TIMEOUT = 20_000
const CLEANUP_INTERVAL = 12 * 60 * 60 * 1000

/** One KOOK bot per entry, by its Bot Token; add another entry for another bot. */
export async function apply(ctx: Context, config: Config) {
  const logger = ctx.logger('kook')
  registerTestRoute(ctx, () => config)

  const token = config.token.trim()
  // Waits for settings instead of failing: saving them starts the bot
  if (!token) {
    logger.info('还没有填写 Bot Token，在设置中填好保存后连接')
    return
  }
  if (!TOKEN_PATTERN.test(token)) {
    throw new Error('Bot Token 格式不对，应形如 1/MTIzNDU=/...（从 KOOK 开发者中心应用「机器人」页获取）')
  }

  // Automatically uses the builtin「代理」plugin when enabled
  const http = ctx.std.http.extend({ timeout: HTTP_TIMEOUT })
  const api = new KookApi(http, { token, endpoint: config.endpoint.trim() || DEFAULT_ENDPOINT })

  let bot!: KookBot
  const media = config.mediaMaxSize > 0
    ? new MediaStore(http, () => ctx.storage.dir('bot', bot.sid), config.mediaMaxSize, message => logger.warn(message))
    : undefined
  bot = new KookBot(ctx, api, http, token, { media })

  // A wrong token fails the entry so its card says why; a transient network failure is retried in background
  try {
    const me = await bot.login(AbortSignal.timeout(LOGIN_TIMEOUT))
    const tag = me.identify_num ? `${me.username}#${me.identify_num}` : me.username
    logger.info('KOOK 机器人 %s (%s) 已登录', tag, bot.selfId)
  } catch (e) {
    if (e instanceof KookError && e.isAuthError) {
      throw new Error('Bot Token 无效或已失效，请到 KOOK 开发者中心核对')
    }
    bot.setStatus(Status.RECONNECT)
    logger.warn('连接 KOOK 失败: %s，将在后台重试', (e as Error).message)
  }

  let unregister = ctx.bots.register(bot)
  const controller = new AbortController()
  const { signal } = controller
  const queue = new UpdateQueue(event => bot.handle(event), logger)
  const gateway = new KookGateway(
    ctx,
    api,
    http,
    {
      onEvent: event => queue.push(event),
      onStatus: status => bot.setStatus(status),
    },
    logger,
    { compress: config.compress },
  )

  ctx.effect(() => {
    run().catch(e => logger.error(e))
    const cleanup = media && setInterval(() => {
      media.cleanup(config.mediaCacheDays).catch(e => logger.warn('清理媒体缓存失败: %s', (e as Error).message))
    }, CLEANUP_INTERVAL)
    return () => {
      controller.abort()
      gateway.stop()
      if (cleanup) clearInterval(cleanup)
      unregister()
      bot.dispose()
    }
  })

  async function run() {
    await media?.cleanup(config.mediaCacheDays).catch(e => logger.warn('清理媒体缓存失败: %s', (e as Error).message))

    // Complete login before opening Gateway so selfId is accurate for @mention decoding
    for (let failures = 1; !bot.loggedIn && !signal.aborted; failures++) {
      try {
        const me = await bot.fetchMe(signal)
        if (signal.aborted) return
        const nextSid = `${bot.platform}:${me.id}`
        if (nextSid !== bot.sid) {
          // Unregister before mutating bot.sid so host BotsService deletes the temporary fallback key
          unregister()
          bot.applyMe(me)
          unregister = ctx.bots.register(bot)
        } else {
          bot.applyMe(me)
        }
        const tag = me.identify_num ? `${me.username}#${me.identify_num}` : me.username
        logger.info('KOOK 机器人 %s (%s) 已登录', tag, bot.selfId)
      } catch (e) {
        if (signal.aborted) return
        if (e instanceof KookError && e.isAuthError) {
          logger.error('Bot Token 无效或已失效，请到 KOOK 开发者中心核对')
          bot.setStatus(Status.OFFLINE)
          return
        }
        bot.setStatus(Status.RECONNECT)
        await sleep(Math.min(30_000, 1000 * 2 ** Math.min(failures, 5)), signal)
      }
    }

    if (signal.aborted) return
    await gateway.run(signal)
  }
}
