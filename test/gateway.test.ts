import { deflateSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { KookApi, KookError, normalizeEndpoint, redactSecret } from '../src/api.js'
import { Status } from '../src/bot.js'
import { buildGatewayUrl, decodeGatewayFrame, KookGateway, resolveWebSocketOptions } from '../src/gateway.js'
import { STALE_AFTER, UpdateQueue } from '../src/receive.js'
import { GatewaySignal, MessageType, type KookEvent } from '../src/types.js'
import { FakeKookServer, TOKEN } from './fakeKook.js'

describe('KookApi', () => {
  let app: TestApp
  let server: FakeKookServer

  beforeEach(async () => {
    app = await createTestApp()
    server = new FakeKookServer()
    await server.start()
  })

  afterEach(async () => {
    await app.dispose()
    await server.stop()
  })

  it('normalizes endpoint, sends Bot auth header, and uploads assets', async () => {
    expect(normalizeEndpoint('https://www.kookapp.cn/api/v3/')).toBe('https://www.kookapp.cn')
    const api = new KookApi(app.ctx.std.http, { token: TOKEN, endpoint: `${server.endpoint}/api/v3/` })
    const me = await api.get('/user/me')
    expect(me.username).toBe('LilliaKook')
    expect(server.calls[0].authorization).toBe(`Bot ${TOKEN}`)

    const url = await api.uploadAsset(new Blob([Buffer.from('png-bytes')], { type: 'image/png' }), 'pic.png')
    expect(url).toContain('/cdn/uploaded-')
    const uploadCall = server.calls.find(c => c.path === '/asset/create')!
    expect(uploadCall.body.file).toMatchObject({ name: 'pic.png', size: 9 })
  })

  it('retries 429 rate-limit responses and redacts token on errors', async () => {
    let attempts = 0
    server.handlers['GET /guild/list'] = () => {
      attempts++
      if (attempts === 1) throw { httpStatus: 429, code: 429, message: 'Too Many Requests', retryAfter: 0 }
      return { items: [{ id: 'g1', name: 'Guild 1' }] }
    }
    const api = new KookApi(app.ctx.std.http, { token: TOKEN, endpoint: server.endpoint })
    const res = await api.get('/guild/list')
    expect(attempts).toBe(2)
    expect(res.items).toHaveLength(1)

    server.handlers['GET /user/me'] = () => {
      throw { httpStatus: 401, code: 40101, message: `bad token ${TOKEN}` }
    }
    await expect(api.get('/user/me')).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(KookError)
      const kookErr = err as KookError
      expect(kookErr.isAuthError).toBe(true)
      expect(kookErr.message).not.toContain(TOKEN)
      expect(kookErr.message).toContain('<token>')
      return true
    })
    expect(redactSecret(`leak ${TOKEN} here`, TOKEN)).toBe('leak <token> here')
  })
})

describe('KookGateway helpers & lifecycle', () => {
  let app: TestApp
  let server: FakeKookServer

  beforeEach(async () => {
    app = await createTestApp()
    server = new FakeKookServer()
    await server.start()
  })

  afterEach(async () => {
    await app.dispose()
    await server.stop()
  })

  it('decodes zlib binary frames, uncompressed binary frames, and plain JSON strings', () => {
    const packet = { s: GatewaySignal.HELLO, d: { code: 0, session_id: 's1' } }
    const json = JSON.stringify(packet)
    expect(decodeGatewayFrame(json)).toEqual(packet)
    const compressed = deflateSync(Buffer.from(json, 'utf8'))
    expect(decodeGatewayFrame(compressed)).toEqual(packet)
    expect(decodeGatewayFrame(compressed.buffer.slice(compressed.byteOffset, compressed.byteOffset + compressed.byteLength))).toEqual(packet)
    expect(decodeGatewayFrame(Buffer.from(json, 'utf8'))).toEqual(packet)
  })

  it('builds resume gateway URLs cleanly', () => {
    expect(buildGatewayUrl('wss://gw.kookapp.cn:8888/gateway?compress=1', '', 0))
      .toBe('wss://gw.kookapp.cn:8888/gateway?compress=1')
    const resumed = new URL(buildGatewayUrl('wss://gw.kookapp.cn:8888/gateway?compress=1', 'sess-abc', 42))
    expect(resumed.searchParams.get('compress')).toBe('1')
    expect(resumed.searchParams.get('resume')).toBe('1')
    expect(resumed.searchParams.get('sn')).toBe('42')
    expect(resumed.searchParams.get('session_id')).toBe('sess-abc')
  })

  it('resolves proxy dispatcher from ctx.http.proxy and http/fetch-init', () => {
    const fakeAgent = { id: 'proxy-agent' }
    app.ctx.on('http/proxy', (_url, proxy) => { proxy.url = 'http://127.0.0.1:7890' })
    app.ctx.on('http/fetch-init', (_url, init) => { init.dispatcher = fakeAgent })
    const opts = resolveWebSocketOptions(app.ctx, app.ctx.std.http, 'wss://gw.kookapp.cn/gateway')
    expect(opts).toEqual({ dispatcher: fakeAgent })
  })

  it('handles compress=1 zlib inflation, deduplicates sn, sends PING/PONG, and resumes on timeout', async () => {
    const api = new KookApi(app.ctx.std.http, { token: TOKEN, endpoint: server.endpoint })
    const events: KookEvent[] = []
    const statuses: number[] = []
    let dropPong = false

    server.onWsPacket = (client, packet) => {
      if (packet.s === GatewaySignal.PING && !dropPong) {
        client.sendPacket({ s: GatewaySignal.PONG })
      }
    }

    const gateway = new KookGateway(
      app.ctx,
      api,
      app.ctx.std.http,
      {
        onEvent: e => events.push(e),
        onStatus: s => statuses.push(s),
      },
      app.ctx.logger('kook-test'),
      {
        compress: true,
        heartbeatInterval: 80,
        heartbeatJitter: 0,
        ackTimeout: 120,
        backoffBase: 30,
        backoffMax: 100,
      },
    )

    const controller = new AbortController()
    const running = gateway.run(controller.signal)

    const ws1 = await server.waitForWs(1)
    expect(ws1.compressed).toBe(true)
    await waitUntil(() => statuses.includes(Status.ONLINE))

    // Push sn=1, duplicate sn=1, and sn=2
    const sampleEvent = {
      channel_type: 'GROUP',
      type: MessageType.KMARKDOWN,
      target_id: 'ch1',
      author_id: 'u1',
      content: 'hello',
      msg_id: 'm1',
      msg_timestamp: Date.now(),
      extra: { type: MessageType.KMARKDOWN, guild_id: 'g1' },
    }
    server.pushEvent(sampleEvent, 1)
    server.pushEvent({ ...sampleEvent, msg_id: 'dup' }, 1)
    server.pushEvent({ ...sampleEvent, msg_id: 'm2' }, 2)

    await waitUntil(() => events.length === 2)
    expect(events.map(e => e.msg_id)).toEqual(['m1', 'm2'])

    // Wait for a PING with sn=2 and PONG response
    await waitUntil(() => ws1.received.some(p => p.s === GatewaySignal.PING && p.sn === 2))

    // Now simulate lost PONG so gateway times out and reconnects with resume=1&sn=2&session_id=sess-1
    dropPong = true
    const ws2 = await server.waitForWs(2)
    expect(ws2.query.resume).toBe('1')
    expect(ws2.query.sn).toBe('2')
    expect(ws2.query.session_id).toBe('sess-1')
    dropPong = false

    // Server pushes missed event sn=3 after RESUME_ACK
    await waitUntil(() => statuses[statuses.length - 1] === Status.ONLINE)
    server.pushEvent({ ...sampleEvent, msg_id: 'm3' }, 3)
    await waitUntil(() => events.length === 3)
    expect(events[2].msg_id).toBe('m3')

    controller.abort()
    await running
  })

  it('supports compress=0 and resets session & sn on server RECONNECT (s=5)', async () => {
    const api = new KookApi(app.ctx.std.http, { token: TOKEN, endpoint: server.endpoint })
    const events: KookEvent[] = []
    const statuses: number[] = []

    const gateway = new KookGateway(
      app.ctx,
      api,
      app.ctx.std.http,
      { onEvent: e => events.push(e), onStatus: s => statuses.push(s) },
      app.ctx.logger('kook-test'),
      { compress: false, heartbeatInterval: 5000, heartbeatJitter: 0, ackTimeout: 500, backoffBase: 30, backoffMax: 100 },
    )

    const controller = new AbortController()
    const running = gateway.run(controller.signal)

    const ws1 = await server.waitForWs(1)
    expect(ws1.compressed).toBe(false)
    await waitUntil(() => statuses.includes(Status.ONLINE))

    server.pushEvent({
      channel_type: 'GROUP',
      type: MessageType.TEXT,
      target_id: 'ch1',
      author_id: 'u1',
      content: 'before reconnect',
      msg_id: 'm-before',
      msg_timestamp: Date.now(),
      extra: { type: MessageType.TEXT, guild_id: 'g1' },
    }, 5)
    await waitUntil(() => gateway.state.sn === 5)

    // Send RECONNECT signal (s=5): client must clear session_id & sn and connect fresh without resume=1
    ws1.sendPacket({ s: GatewaySignal.RECONNECT, d: { code: 40107, err: 'session expired' } })
    const ws2 = await server.waitForWs(2)
    expect(ws2.query.resume).toBeUndefined()
    expect(gateway.state.sn).toBe(0)

    controller.abort()
    await running
  })

  it('halts with OFFLINE on fatal HELLO auth error (40101)', async () => {
    server.onWsConnect = (client) => {
      client.sendPacket({ s: GatewaySignal.HELLO, d: { code: 40101 } })
    }
    const api = new KookApi(app.ctx.std.http, { token: TOKEN, endpoint: server.endpoint })
    const statuses: number[] = []
    const gateway = new KookGateway(
      app.ctx,
      api,
      app.ctx.std.http,
      { onEvent: () => {}, onStatus: s => statuses.push(s) },
      app.ctx.logger('kook-test'),
      { compress: true, backoffBase: 20, ackTimeout: 300 },
    )

    const controller = new AbortController()
    await gateway.run(controller.signal)
    expect(statuses[statuses.length - 1]).toBe(Status.OFFLINE)
    expect(server.wsConnections).toHaveLength(1)
  })
})

describe('UpdateQueue', () => {
  it('serializes updates, drops stale messages older than 5 min, and keeps button clicks', async () => {
    const app = await createTestApp()
    const order: string[] = []
    const now = 1_700_000_000_000
    const queue = new UpdateQueue(async (event) => {
      if (event.msg_id === 'first') await new Promise(r => setTimeout(r, 30))
      order.push(event.msg_id)
    }, app.ctx.logger('kook-queue'), now)

    const makeEvent = (id: string, ts: number, type: number = MessageType.TEXT, extra: any = { type }): KookEvent => ({
      channel_type: 'GROUP',
      type,
      target_id: 'ch1',
      author_id: 'u1',
      content: 'hi',
      msg_id: id,
      msg_timestamp: ts,
      extra,
    })

    // Older than STALE_AFTER (5 min) -> skipped
    queue.push(makeEvent('stale', now - (STALE_AFTER + 10) * 1000))
    // Stale button click -> ALWAYS kept
    queue.push(makeEvent('old-btn', now - (STALE_AFTER + 60) * 1000, MessageType.SYSTEM, {
      type: 'message_btn_click',
      body: { msg_id: 'old-btn', user_id: 'u1', value: 'ok', target_id: 'ch1' },
    }))
    // Fresh events -> serialized strictly in order
    queue.push(makeEvent('first', now - 1000))
    queue.push(makeEvent('second', now))

    await queue.idle()
    expect(order).toEqual(['old-btn', 'first', 'second'])
    await app.dispose()
  })
})

async function waitUntil(condition: () => boolean, timeout = 3000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (condition()) return
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error('Timed out waiting for condition')
}
