import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FetchHandler, WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as plugin from '../src/index.js'
import { KOOK_API_PREFIX } from '../src/testRoute.js'
import { BOT_ID, FakeKookServer, TOKEN } from './fakeKook.js'

vi.mock('react', () => ({
  createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
  useEffect: () => {},
  useId: () => 'id-1',
  useMemo: (fn: () => unknown) => fn(),
  useState: (initial: unknown) => [initial, () => {}],
}))

vi.mock('@luckylillia-dev/plugin-sdk/webui', () => ({
  Icon: () => null,
  SchemaForm: () => null,
  useBots: () => [],
  usePluginConfig: () => ({
    value: null, setValue: () => {}, schema: null, error: '', errors: {}, saving: false, save: async () => true, clearSecret: () => {},
  }),
  usePluginContext: () => ({}),
  usePlugins: () => [],
  usePluginStatus: () => ({ state: 'active', disabled: false }),
}))

describe('webui sidebar page module', () => {
  it('exposes a flat object Config schema with all expected fields', () => {
    const json = plugin.Config.toJSON() as { type?: string; dict?: Record<string, unknown>; uid?: number; refs?: Record<string, { type?: string; dict?: Record<string, unknown> }> }
    const root = json.refs && json.uid !== undefined ? json.refs[json.uid] : json
    expect(root.type).toBe('object')
    expect(Object.keys(root.dict ?? {})).toEqual([
      'token', 'compress', 'endpoint', 'mediaMaxSize', 'mediaCacheDays',
    ])
  })

  it('registers a sidebar settings page and custom config editor matching package.json metadata', async () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(pkg.llbot.webui).toBe('webui/index.js')
    expect(pkg.llbot.category).toBe('protocol')
    expect(pkg.llbot.title).toBe('KOOK')
    expect(pkg.files).toContain('webui')
    expect(pkg.files).toContain('assets')
    expect(pkg.dependencies).toBeUndefined()

    const mod = await import('../webui/index.js')
    expect(mod.name).toBe(pkg.name)

    const pages: Record<string, any>[] = []
    const editors: unknown[] = []
    mod.default({
      page(options: Record<string, any>) {
        pages.push(options)
        return () => {}
      },
      config(component: unknown) {
        editors.push(component)
        return () => {}
      },
    })

    expect(editors).toHaveLength(1)
    expect(typeof editors[0]).toBe('function')
    expect(pages).toHaveLength(1)
    expect(pages[0]).toMatchObject({
      id: 'kook',
      title: 'KOOK',
      icon: 'messages-square',
      order: 9,
      settings: true,
    })
    expect(typeof pages[0].component).toBe('function')
  })
})

describe('connection test route', () => {
  let app: TestApp
  let server: FakeKookServer
  let routes: Map<string, { handler: FetchHandler; public?: boolean }>
  let mounts: number

  beforeEach(async () => {
    server = new FakeKookServer()
    await server.start()
    app = await createTestApp()
    routes = new Map()
    mounts = 0
    const webuiServer: WebUIServer = {
      route(prefix, handler, options) {
        mounts++
        routes.set(prefix, { handler, public: options?.public })
        return () => {
          if (routes.get(prefix)?.handler === handler) routes.delete(prefix)
        }
      },
    }
    app.ctx.provide('webuiServer')
    app.ctx.set('webuiServer', webuiServer)
  })

  afterEach(async () => {
    await app.dispose()
    await server.stop()
  })

  async function postTest(body?: unknown, path = `${KOOK_API_PREFIX}/test`, method = 'POST') {
    const route = routes.get(KOOK_API_PREFIX)
    expect(route).toBeDefined()
    expect(route!.public).toBe(false)
    const response = await route!.handler.fetch(new Request(`http://localhost${path}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: response.status, json: await response.json() as any }
  }

  it('mounts before a token is saved and tests a draft token', async () => {
    await app.ctx.plugin(plugin, { token: '' })
    const res = await postTest({ config: { token: TOKEN, endpoint: server.endpoint } })
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      success: true,
      data: {
        id: BOT_ID,
        username: 'LilliaKook',
        identifyNum: '0001',
        name: 'Lillia',
      },
    })
    expect(typeof res.json.data.latency).toBe('number')
  })

  it('reuses the saved token when masked and blocks sending it to a changed endpoint origin', async () => {
    await app.ctx.plugin(plugin, { token: TOKEN, endpoint: server.endpoint })
    await server.waitForWs(1)

    const ok = await postTest({ config: { token: '********', endpoint: server.endpoint } })
    expect(ok.status).toBe(200)
    expect(ok.json.success).toBe(true)
    expect(ok.json.data.id).toBe(BOT_ID)

    const okTagged = await postTest({ config: { token: '********#1', endpoint: server.endpoint } })
    expect(okTagged.status).toBe(200)
    expect(okTagged.json.success).toBe(true)

    const changed = await postTest({ config: { token: '********', endpoint: 'https://evil.example.com' } })
    expect(changed.status).toBe(400)
    expect(changed.json.success).toBe(false)
    expect(changed.json.message).toContain('API 地址已改变')
  })

  it('validates input, reports invalid tokens, and redacts tokens on network failure', async () => {
    await app.ctx.plugin(plugin, { token: '' })

    const empty = await postTest({ config: { token: '', endpoint: server.endpoint } })
    expect(empty.status).toBe(400)
    expect(empty.json.message).toContain('Bot Token')

    const badFormat = await postTest({ config: { token: 'not-a-kook-token', endpoint: server.endpoint } })
    expect(badFormat.status).toBe(400)
    expect(badFormat.json.message).toContain('格式不对')

    const badUrl = await postTest({ config: { token: TOKEN, endpoint: 'ftp://example.com' } })
    expect(badUrl.status).toBe(400)
    expect(badUrl.json.message).toContain('API 地址')

    server.handlers['GET /user/me'] = () => { throw { httpStatus: 401, code: 401, message: 'Unauthorized' } }
    const invalid = await postTest({ config: { token: TOKEN, endpoint: server.endpoint } })
    expect(invalid.status).toBe(400)
    expect(invalid.json.message).toContain('Bot Token 无效')

    const unreachable = await postTest({ config: { token: TOKEN, endpoint: 'http://127.0.0.1:1' } })
    expect(unreachable.status).toBe(502)
    expect(unreachable.json.success).toBe(false)
    expect(unreachable.json.message).not.toContain(TOKEN)

    const notFound = await postTest(undefined, `${KOOK_API_PREFIX}/other`, 'POST')
    expect(notFound.status).toBe(404)

    const wrongMethod = await postTest(undefined, `${KOOK_API_PREFIX}/test`, 'GET')
    expect(wrongMethod.status).toBe(405)
  })

  it('shares the route across multiple entries and hands off on disposal', async () => {
    const first = app.ctx.plugin(plugin, { token: '' })
    await first
    expect(mounts).toBe(1)

    const second = app.ctx.plugin(plugin, { token: TOKEN, endpoint: server.endpoint })
    await second
    await server.waitForWs(1)
    expect(mounts).toBe(1)

    await first.dispose()
    expect(routes.has(KOOK_API_PREFIX)).toBe(true)
    const res = await postTest({ config: { token: '********', endpoint: server.endpoint } })
    expect(res.status).toBe(200)
    expect(res.json.data.id).toBe(BOT_ID)

    await second.dispose()
    expect(routes.has(KOOK_API_PREFIX)).toBe(false)
  })

  it('removes the route if plugin startup fails on an invalid token', async () => {
    server.handlers['GET /user/me'] = () => { throw { httpStatus: 401, code: 401, message: 'Unauthorized' } }
    await expect(app.ctx.plugin(plugin, { token: TOKEN, endpoint: server.endpoint })).rejects.toThrow('Bot Token 无效')
    expect(routes.has(KOOK_API_PREFIX)).toBe(false)
  })
})
