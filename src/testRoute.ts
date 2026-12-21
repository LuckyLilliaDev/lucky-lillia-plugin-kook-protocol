import type { Context, WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { KookApi, KookError, redactSecret } from './api.js'
import { DEFAULT_ENDPOINT, TOKEN_PATTERN, type Config } from './config.js'
import type { KookUser } from './types.js'

export const KOOK_API_PREFIX = '/api/kook'

const TEST_TIMEOUT = 15_000
const SECRET_MASK = /^\*{8}(?:#.*)?$/

interface RouteEntry {
  ctx: Context
  storedConfig: () => Config
}

interface RouteRegistry {
  entries: Map<symbol, RouteEntry>
  owner?: symbol
  dispose?: () => void
}

const registries = new WeakMap<WebUIServer, RouteRegistry>()

/**
 * Registers the private `/api/kook/test` route shared across entries of this plugin on the same WebUI server.
 * Disposing the route owner hands it off to the next live entry until the last one unloads.
 */
export function registerTestRoute(ctx: Context, storedConfig: () => Config) {
  const server = ctx.webuiServer
  let registry = registries.get(server)
  if (!registry) {
    registry = { entries: new Map() }
    registries.set(server, registry)
  }
  const id = Symbol('kook-entry')
  registry.entries.set(id, { ctx, storedConfig })
  if (!registry.owner) mount(server, registry, id)

  ctx.effect(() => () => {
    registry.entries.delete(id)
    if (registry.owner !== id) return
    registry.dispose?.()
    registry.owner = undefined
    registry.dispose = undefined
    const next = registry.entries.keys().next()
    if (!next.done) mount(server, registry, next.value)
    else registries.delete(server)
  })
}

function mount(server: WebUIServer, registry: RouteRegistry, owner: symbol) {
  registry.owner = owner
  registry.dispose = server.route(KOOK_API_PREFIX, {
    fetch: request => handleApiRequest(registry, request),
  }, { public: false })
}

function parseHttpUrl(value: string): URL | undefined {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined
  } catch {
    return undefined
  }
}

async function handleApiRequest(registry: RouteRegistry, request: Request): Promise<Response> {
  const pathname = new URL(request.url).pathname
  if (pathname !== `${KOOK_API_PREFIX}/test`) {
    return Response.json({ success: false, message: 'Not Found' }, { status: 404 })
  }
  if (request.method !== 'POST') {
    return Response.json({ success: false, message: 'Method Not Allowed' }, { status: 405 })
  }

  const primary = registry.entries.values().next().value
  if (!primary) {
    return Response.json({ success: false, message: 'KOOK 插件未就绪' }, { status: 503 })
  }

  const body = await request.json().catch(() => undefined) as { config?: unknown } | undefined
  if (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body))) {
    return Response.json({ success: false, message: '请求参数格式不正确' }, { status: 400 })
  }

  const saved = primary.storedConfig()
  const raw = (body?.config && typeof body.config === 'object' && !Array.isArray(body.config)
    ? body.config
    : saved) as Record<string, unknown>

  const endpointInput = typeof raw.endpoint === 'string' && raw.endpoint.trim()
    ? raw.endpoint.trim()
    : DEFAULT_ENDPOINT
  const endpointUrl = parseHttpUrl(endpointInput)
  if (!endpointUrl) {
    return Response.json({ success: false, message: 'API 地址格式不正确，需要 http:// 或 https:// 开头' }, { status: 400 })
  }

  const draftToken = typeof raw.token === 'string' ? raw.token.trim() : ''
  let token = draftToken
  if (SECRET_MASK.test(draftToken)) {
    const savedToken = saved.token.trim()
    if (!savedToken) {
      return Response.json({ success: false, message: '未找到已保存的 Bot Token，请重新填写后再测试' }, { status: 400 })
    }
    const savedEndpointUrl = parseHttpUrl(saved.endpoint.trim() || DEFAULT_ENDPOINT)
    if (!savedEndpointUrl || savedEndpointUrl.origin !== endpointUrl.origin) {
      return Response.json({ success: false, message: 'API 地址已改变，请重新填写 Bot Token 后再测试' }, { status: 400 })
    }
    token = savedToken
  }

  if (!token) {
    return Response.json({ success: false, message: '请先填写 Bot Token' }, { status: 400 })
  }
  if (!TOKEN_PATTERN.test(token)) {
    return Response.json({
      success: false,
      message: 'Bot Token 格式不对，应形如 1/MTIzNDU=/...（从 KOOK 开发者中心应用「机器人」页获取）',
    }, { status: 400 })
  }

  const http = primary.ctx.std.http.extend({ timeout: TEST_TIMEOUT })
  const api = new KookApi(http, { token, endpoint: endpointInput })
  const started = Date.now()
  try {
    const me = await api.get<KookUser>('/user/me', undefined, AbortSignal.timeout(TEST_TIMEOUT))
    return Response.json({
      success: true,
      data: {
        id: String(me.id),
        username: me.username ?? '',
        identifyNum: me.identify_num ?? '',
        name: me.nickname || me.username || String(me.id),
        avatar: me.avatar ?? '',
        online: Boolean(me.online),
        mobileVerified: me.mobile_verified,
        latency: Date.now() - started,
      },
    })
  } catch (e) {
    if (e instanceof KookError && e.isAuthError) {
      return Response.json({ success: false, message: 'Bot Token 无效或已失效，请到 KOOK 开发者中心核对' }, { status: 400 })
    }
    if (e instanceof KookError) {
      return Response.json({ success: false, message: redactSecret(e.message, token) }, { status: 502 })
    }
    const reason = redactSecret(e instanceof Error ? e.message : String(e), token)
    return Response.json({ success: false, message: `连接 KOOK 失败：${reason}` }, { status: 502 })
  }
}
