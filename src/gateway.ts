import { inflateSync } from 'node:zlib'
import type { Context, Http, Universal } from '@luckylillia-dev/plugin-sdk'
import { KookApi, KookError, sleep } from './api.js'
import { GatewaySignal, type GatewayPacket, type KookEvent, type KookGatewayIndex } from './types.js'

type Logger = ReturnType<Context['logger']>

/** Runtime status enum values matching Satori Universal.Status */
const Status = {
  OFFLINE: 0,
  ONLINE: 1,
  CONNECT: 2,
  DISCONNECT: 3,
  RECONNECT: 4,
} as const satisfies Record<string, Universal.Status>

/** Permanent auth failure codes in KOOK HELLO */
const FATAL_HELLO_CODES = new Set([40101, 40102])
/** Session invalid / expired codes in HELLO or RECONNECT */
const SESSION_RESET_CODES = new Set([40100, 40103, 40106, 40107, 40108])

export interface GatewayOptions {
  compress: boolean
  /** Heartbeat interval in ms (default 30_000 per KOOK spec) */
  heartbeatInterval?: number
  /** Max jitter added/subtracted to heartbeat interval in ms (default 3_000) */
  heartbeatJitter?: number
  /** Max wait for HELLO / PONG / RESUME_ACK in ms (default 6_000 per KOOK spec) */
  ackTimeout?: number
  /** Base reconnect backoff in ms (default 1_000) */
  backoffBase?: number
  /** Max reconnect backoff in ms (default 30_000) */
  backoffMax?: number
  /** Duration of online time before resetting backoff (default 30_000) */
  stableAfter?: number
}

export interface GatewayCallbacks {
  onEvent(event: KookEvent): void
  onStatus(status: Universal.Status): void
}

/**
 * Decodes a single KOOK WebSocket frame (string JSON or zlib-compressed binary ArrayBuffer / Uint8Array / Buffer).
 */
export function decodeGatewayFrame(data: string | ArrayBuffer | ArrayBufferView): GatewayPacket {
  if (typeof data === 'string') {
    return JSON.parse(data) as GatewayPacket
  }
  const buf = data instanceof ArrayBuffer
    ? Buffer.from(data)
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  // Plain UTF-8 JSON sent in binary frame starts with '{' (0x7b)
  if (buf.length > 0 && buf[0] === 0x7b) {
    return JSON.parse(buf.toString('utf8')) as GatewayPacket
  }
  const inflated = inflateSync(buf)
  return JSON.parse(inflated.toString('utf8')) as GatewayPacket
}

/**
 * Appends `resume=1&sn=<sn>&session_id=<sessionId>` to a KOOK Gateway URL when resuming a session.
 */
export function buildGatewayUrl(baseUrl: string, sessionId: string, sn: number): string {
  const url = new URL(baseUrl)
  if (sessionId) {
    url.searchParams.set('resume', '1')
    url.searchParams.set('sn', String(sn))
    url.searchParams.set('session_id', sessionId)
  }
  return url.toString()
}

/**
 * Resolves the effective proxy dispatcher for Node's built-in `WebSocket` using `ctx.http.proxy()` and
 * the host's `http/fetch-init` hook (populated by `builtin:proxy` with its cached undici `ProxyAgent`),
 * requiring zero runtime dependencies.
 */
export function resolveWebSocketOptions(ctx: Context, http: Http, wsUrl: string): { dispatcher?: unknown } | undefined {
  let parsed: URL
  try {
    parsed = new URL(wsUrl)
  } catch {
    return undefined
  }
  // Convert ws/wss to http/https for proxy rules that inspect HTTP(S) schemes
  const httpUrl = new URL(wsUrl)
  if (httpUrl.protocol === 'wss:') httpUrl.protocol = 'https:'
  else if (httpUrl.protocol === 'ws:') httpUrl.protocol = 'http:'

  const proxyRes = { url: '' }
  ctx.emit('http/proxy' as never, httpUrl, proxyRes)
  if (!proxyRes.url) return undefined

  const init: { dispatcher?: unknown } = {}
  ctx.emit('http/fetch-init' as never, httpUrl, init, {})
  if (init.dispatcher) return { dispatcher: init.dispatcher }

  // Also check with the raw ws(s) URL in case a custom listener inspects ws/wss
  ctx.emit('http/fetch-init' as never, parsed, init, {})
  if (init.dispatcher) return { dispatcher: init.dispatcher }
  return undefined
}

/**
 * KOOK WebSocket Gateway v3 client:
 * - Fetches gateway URL via `GET /api/v3/gateway/index?compress=1|0`
 * - Inflates zlib binary frames synchronously (`binaryType = 'arraybuffer'`)
 * - Handles opcodes 0 (EVENT), 1 (HELLO), 2 (PING), 3 (PONG), 4 (RESUME), 5 (RECONNECT), 6 (RESUME_ACK)
 * - Tracks monotonic `sn`, sends 30s heartbeats with 6s PONG timeout, and resumes sessions on transient drops
 */
export class KookGateway {
  private socket?: WebSocket
  private gatewayUrl = ''
  private sessionId = ''
  private sn = 0
  private resumeFailures = 0
  private reconnectAttempts = 0
  private onlineAt = 0
  private stopped = false
  private awaitingPong = false
  private freshConnectNext = false

  private helloTimer?: ReturnType<typeof setTimeout>
  private pingTimer?: ReturnType<typeof setTimeout>
  private pongTimer?: ReturnType<typeof setTimeout>

  private readonly heartbeatInterval: number
  private readonly heartbeatJitter: number
  private readonly ackTimeout: number
  private readonly backoffBase: number
  private readonly backoffMax: number
  private readonly stableAfter: number

  constructor(
    private readonly ctx: Context,
    private readonly api: KookApi,
    private readonly http: Http,
    private readonly callbacks: GatewayCallbacks,
    private readonly logger: Logger,
    private readonly options: GatewayOptions,
  ) {
    this.heartbeatInterval = options.heartbeatInterval ?? 30_000
    this.heartbeatJitter = options.heartbeatJitter ?? 3_000
    this.ackTimeout = options.ackTimeout ?? 6_000
    this.backoffBase = options.backoffBase ?? 1_000
    this.backoffMax = options.backoffMax ?? 30_000
    this.stableAfter = options.stableAfter ?? 30_000
  }

  /** Exposed for diagnostics and tests */
  get state() {
    return {
      sessionId: this.sessionId,
      sn: this.sn,
      gatewayUrl: this.gatewayUrl,
    }
  }

  /** Runs the connect/reconnect loop until `signal` aborts or a fatal auth error occurs */
  async run(signal: AbortSignal): Promise<void> {
    this.stopped = false
    const onAbort = () => this.stop()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (!this.stopped && !signal.aborted) {
        const shouldResume = Boolean(this.sessionId && this.gatewayUrl && !this.freshConnectNext)
        this.freshConnectNext = false
        this.callbacks.onStatus(shouldResume || this.reconnectAttempts > 0 ? Status.RECONNECT : Status.CONNECT)

        let connectUrl: string
        if (shouldResume) {
          connectUrl = buildGatewayUrl(this.gatewayUrl, this.sessionId, this.sn)
        } else {
          try {
            const index = await this.api.get<KookGatewayIndex>(
              '/gateway/index',
              { compress: this.options.compress ? 1 : 0 },
              signal,
            )
            if (!index?.url) throw new Error('网关响应缺少 url')
            this.gatewayUrl = index.url
            connectUrl = index.url
          } catch (e) {
            if (this.stopped || signal.aborted) return
            if (e instanceof KookError && e.isAuthError) {
              this.logger.error('Bot Token 无效，已停止连接 KOOK 网关: %s', e.description)
              this.callbacks.onStatus(Status.OFFLINE)
              return
            }
            this.reconnectAttempts++
            const delay = this.backoffDelay()
            this.logger.warn('获取 KOOK 网关地址失败: %s，%d 秒后重试', (e as Error).message, Math.round(delay / 1000))
            await sleep(delay, signal)
            continue
          }
        }

        if (this.stopped || signal.aborted) return
        const outcome = await this.connectOnce(connectUrl, shouldResume)
        if (this.stopped || signal.aborted) return

        if (outcome === 'fatal') {
          this.callbacks.onStatus(Status.OFFLINE)
          return
        }

        if (this.onlineAt && Date.now() - this.onlineAt >= this.stableAfter) {
          this.reconnectAttempts = 0
        }
        this.onlineAt = 0

        if (outcome === 'reset') {
          this.resetSession()
          this.freshConnectNext = true
        } else if (shouldResume && outcome === 'resume-failed') {
          this.resumeFailures++
          if (this.resumeFailures >= 2) {
            this.logger.warn('KOOK 会话恢复连续失败，清空会话并重新建连')
            this.resetSession()
            this.freshConnectNext = true
          }
        }

        this.reconnectAttempts++
        const delay = outcome === 'reset' ? this.backoffBase : this.backoffDelay()
        this.callbacks.onStatus(Status.RECONNECT)
        await sleep(delay, signal)
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.stop()
    }
  }

  stop(): void {
    this.stopped = true
    this.clearTimers()
    const ws = this.socket
    this.socket = undefined
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, 'shutdown')
        }
      } catch {
        // Ignore close errors during teardown
      }
    }
  }

  private resetSession() {
    this.sessionId = ''
    this.sn = 0
    this.gatewayUrl = ''
    this.resumeFailures = 0
  }

  private backoffDelay(): number {
    return Math.min(this.backoffMax, this.backoffBase * 2 ** Math.min(this.reconnectAttempts - 1, 5))
  }

  private clearTimers() {
    if (this.helloTimer) { clearTimeout(this.helloTimer); this.helloTimer = undefined }
    if (this.pingTimer) { clearTimeout(this.pingTimer); this.pingTimer = undefined }
    if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = undefined }
    this.awaitingPong = false
  }

  private connectOnce(url: string, resuming: boolean): Promise<'closed' | 'reset' | 'resume-failed' | 'fatal'> {
    return new Promise((resolve) => {
      let settled = false
      let handshakeDone = false
      let result: 'closed' | 'reset' | 'resume-failed' | 'fatal' = 'closed'

      const finish = (outcome: 'closed' | 'reset' | 'resume-failed' | 'fatal') => {
        if (settled) return
        settled = true
        this.clearTimers()
        if (this.socket === ws) this.socket = undefined
        resolve(outcome)
      }

      const wsOptions = resolveWebSocketOptions(this.ctx, this.http, url)
      let ws: WebSocket
      try {
        // Node's undici WebSocket accepts `{ dispatcher }` as its 2nd argument
        ws = wsOptions
          ? new WebSocket(url, wsOptions as unknown as string[])
          : new WebSocket(url)
      } catch (e) {
        this.logger.warn('创建 KOOK WebSocket 连接失败: %s', (e as Error).message)
        return resolve('closed')
      }

      ws.binaryType = 'arraybuffer'
      this.socket = ws

      const armHelloTimeout = () => {
        if (this.helloTimer) clearTimeout(this.helloTimer)
        this.helloTimer = setTimeout(() => {
          this.logger.warn('KOOK 网关握手超时（%d ms 未收到 %s），断开重连', this.ackTimeout, resuming ? 'RESUME_ACK' : 'HELLO')
          result = resuming ? 'resume-failed' : 'closed'
          try { ws.close(4000, 'hello timeout') } catch { /* ignore */ }
          finish(result)
        }, this.ackTimeout)
      }

      const schedulePing = () => {
        if (this.pingTimer) clearTimeout(this.pingTimer)
        const jitter = this.heartbeatJitter > 0 ? Math.floor((Math.random() * 2 - 1) * this.heartbeatJitter) : 0
        const wait = Math.max(50, this.heartbeatInterval + jitter)
        this.pingTimer = setTimeout(() => sendPing(), wait)
      }

      const sendPing = () => {
        if (this.stopped || this.socket !== ws || ws.readyState !== WebSocket.OPEN) return
        this.awaitingPong = true
        try {
          ws.send(JSON.stringify({ s: GatewaySignal.PING, sn: this.sn }))
        } catch (e) {
          this.logger.warn('发送 KOOK 心跳失败: %s', (e as Error).message)
          try { ws.close(4000, 'ping failed') } catch { /* ignore */ }
          return
        }
        if (this.pongTimer) clearTimeout(this.pongTimer)
        this.pongTimer = setTimeout(() => {
          if (!this.awaitingPong) return
          this.logger.warn('KOOK 网关心跳 PONG 超时（%d ms），断开重连', this.ackTimeout)
          try { ws.close(4000, 'pong timeout') } catch { /* ignore */ }
          finish('closed')
        }, this.ackTimeout)
      }

      ws.addEventListener('open', () => {
        if (this.stopped) {
          try { ws.close(1000, 'shutdown') } catch { /* ignore */ }
          return
        }
        armHelloTimeout()
      })

      ws.addEventListener('message', (event) => {
        if (this.stopped || this.socket !== ws) return
        let packet: GatewayPacket
        try {
          packet = decodeGatewayFrame(event.data as string | ArrayBuffer | ArrayBufferView)
        } catch (e) {
          this.logger.warn('解析 KOOK 网关消息失败: %s', (e as Error).message)
          return
        }

        switch (packet.s) {
          case GatewaySignal.HELLO: {
            if (this.helloTimer) { clearTimeout(this.helloTimer); this.helloTimer = undefined }
            const code = Number(packet.d?.code ?? 0)
            if (code === 0) {
              handshakeDone = true
              this.resumeFailures = 0
              if (typeof packet.d?.session_id === 'string' && packet.d.session_id) {
                this.sessionId = packet.d.session_id
              }
              this.onlineAt = Date.now()
              this.callbacks.onStatus(Status.ONLINE)
              if (resuming) {
                this.logger.info('KOOK 网关已重新建立会话')
              } else {
                this.logger.info('KOOK 网关已连接')
              }
              schedulePing()
            } else if (FATAL_HELLO_CODES.has(code)) {
              this.logger.error('KOOK 网关鉴权失败 (%d): Token 无效', code)
              result = 'fatal'
              try { ws.close(1000, 'auth failed') } catch { /* ignore */ }
              finish('fatal')
            } else {
              this.logger.warn('KOOK 网关 HELLO 返回错误 (%d)，重新建连', code)
              result = SESSION_RESET_CODES.has(code) ? 'reset' : 'closed'
              try { ws.close(4000, `hello error ${code}`) } catch { /* ignore */ }
              finish(result)
            }
            break
          }

          case GatewaySignal.RESUME_ACK: {
            if (this.helloTimer) { clearTimeout(this.helloTimer); this.helloTimer = undefined }
            handshakeDone = true
            this.resumeFailures = 0
            if (typeof packet.d?.session_id === 'string' && packet.d.session_id) {
              this.sessionId = packet.d.session_id
            }
            this.onlineAt = Date.now()
            this.callbacks.onStatus(Status.ONLINE)
            this.logger.info('KOOK 网关会话已恢复 (sn=%d)', this.sn)
            schedulePing()
            break
          }

          case GatewaySignal.EVENT: {
            if (typeof packet.sn === 'number') {
              if (packet.sn <= this.sn) return
              this.sn = packet.sn
            }
            if (packet.d && typeof packet.d === 'object') {
              try {
                this.callbacks.onEvent(packet.d as KookEvent)
              } catch (e) {
                this.logger.warn('分发 KOOK 事件失败: %s', (e as Error).message)
              }
            }
            break
          }

          case GatewaySignal.PONG: {
            this.awaitingPong = false
            if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = undefined }
            schedulePing()
            break
          }

          case GatewaySignal.RECONNECT: {
            const code = packet.d?.code
            const err = packet.d?.err ?? ''
            this.logger.warn('KOOK 网关要求重连 (%s%s)，清空会话并重新连接', String(code ?? 'reconnect'), err ? `: ${err}` : '')
            result = 'reset'
            try { ws.close(4000, 'server reconnect') } catch { /* ignore */ }
            finish('reset')
            break
          }

          default:
            break
        }
      })

      ws.addEventListener('error', () => {
        if (!this.stopped) {
          this.logger.warn('KOOK 网关 WebSocket 连接出错')
        }
      })

      ws.addEventListener('close', (event) => {
        if (this.stopped) return finish('closed')
        if (!handshakeDone && resuming && result === 'closed') {
          result = 'resume-failed'
        }
        this.logger.info('KOOK 网关连接断开 (code=%d%s)', event.code, event.reason ? `, ${event.reason}` : '')
        finish(result)
      })
    })
  }
}
