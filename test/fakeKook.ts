import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { deflateSync } from 'node:zlib'
import { GatewaySignal, type GatewayPacket } from '../src/types.js'

export const TOKEN = '1/MTAxMjM0/abcdef1234567890ABCDEF=='
export const BOT_ID = '990001'

export interface HttpCall {
  method: string
  path: string
  query: Record<string, string>
  body: Record<string, any>
  authorization?: string
}

export interface FakeWsClient {
  url: string
  query: Record<string, string>
  compressed: boolean
  received: GatewayPacket[]
  sendPacket(packet: GatewayPacket, options?: { compress?: boolean }): void
  close(code?: number, reason?: string): void
}

/**
 * Local zero-dep KOOK API v3 HTTP + RFC 6455 WebSocket Gateway v3 test server.
 * Supports zlib-compressed binary frames (`compress=1`), plain JSON frames (`compress=0`),
 * custom REST handlers, media CDN downloads, and full gateway lifecycle simulation.
 */
export class FakeKookServer {
  calls: HttpCall[] = []
  wsConnections: FakeWsClient[] = []
  /** Keyed by `"METHOD /path"`, e.g. `"GET /user/me"` or `"POST /message/create"` */
  handlers: Record<string, (call: HttpCall) => unknown> = {}
  /** Optional custom WS handshake handler; default automatically sends HELLO or RESUME_ACK */
  onWsConnect?: (client: FakeWsClient) => void
  /** Optional custom WS client packet handler; default replies PONG to PING */
  onWsPacket?: (client: FakeWsClient, packet: GatewayPacket) => void
  /** Mock CDN files served under `/cdn/<name>` */
  cdnFiles: Record<string, { data: Buffer; contentType?: string }> = {}
  /** Auto-incremented message ID counter */
  private nextMsg = 1
  private nextSn = 0
  private server!: Server
  private sockets = new Set<Socket>()
  endpoint = ''
  wsEndpoint = ''

  async start() {
    this.server = createServer(async (req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1')

      // Mock CDN media files
      if (url.pathname.startsWith('/cdn/')) {
        const key = url.pathname.slice(5)
        const file = this.cdnFiles[key]
        if (!file) {
          res.writeHead(404)
          return res.end('Not Found')
        }
        res.writeHead(200, { 'content-type': file.contentType ?? 'application/octet-stream' })
        return res.end(file.data)
      }

      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const raw = Buffer.concat(chunks)

      if (!url.pathname.startsWith('/api/v3/')) {
        res.writeHead(404, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ code: 404, message: 'Not Found', data: {} }))
      }

      const apiPath = url.pathname.slice('/api/v3'.length)
      const auth = req.headers.authorization
      const query: Record<string, string> = {}
      url.searchParams.forEach((v, k) => { query[k] = v })
      const body = await parseBody(raw, String(req.headers['content-type'] ?? ''))
      const call: HttpCall = { method: req.method ?? 'GET', path: apiPath, query, body, authorization: auth }
      this.calls.push(call)

      if (auth !== `Bot ${TOKEN}` && !this.handlers[`${call.method} ${apiPath}`]) {
        res.writeHead(401, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ code: 401, message: 'Unauthorized', data: {} }))
      }

      try {
        const data = await this.answer(call)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, message: '操作成功', data }))
      } catch (e) {
        const err = e as { httpStatus?: number; code?: number; message?: string; retryAfter?: number }
        const status = err.httpStatus ?? 400
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (err.retryAfter !== undefined) headers['x-rate-limit-reset'] = String(err.retryAfter)
        res.writeHead(status, headers)
        res.end(JSON.stringify({ code: err.code ?? status, message: err.message ?? 'Error', data: {} }))
      }
    })

    this.server.on('upgrade', (req, socket: Socket) => {
      this.handleUpgrade(req, socket)
    })

    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
    const port = (this.server.address() as AddressInfo).port
    this.endpoint = `http://127.0.0.1:${port}`
    this.wsEndpoint = `ws://127.0.0.1:${port}/gateway`
  }

  async stop() {
    for (const sock of this.sockets) {
      try { sock.destroy() } catch { /* ignore */ }
    }
    this.sockets.clear()
    this.server.closeAllConnections()
    await new Promise(resolve => this.server.close(resolve))
  }

  /** Pushes a KOOK `s=0` EVENT packet to the latest connected WS client */
  pushEvent(event: Record<string, unknown>, sn?: number) {
    const client = this.wsConnections[this.wsConnections.length - 1]
    if (!client) throw new Error('No connected WS client')
    const seq = sn ?? ++this.nextSn
    if (seq > this.nextSn) this.nextSn = seq
    client.sendPacket({ s: GatewaySignal.EVENT, d: event, sn: seq })
    return seq
  }

  async waitForWs(count = 1, timeout = 3000): Promise<FakeWsClient> {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (this.wsConnections.length >= count) return this.wsConnections[count - 1]
      await new Promise(r => setTimeout(r, 15))
    }
    throw new Error(`Timed out waiting for WS connection #${count}; have ${this.wsConnections.length}`)
  }

  async waitForCall(method: string, path: string, count = 1, timeout = 3000): Promise<HttpCall[]> {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const found = this.calls.filter(c => c.method === method && c.path === path)
      if (found.length >= count) return found
      await new Promise(r => setTimeout(r, 15))
    }
    throw new Error(`Timed out waiting for ${count} call(s) to ${method} ${path}; got ${this.calls.map(c => `${c.method} ${c.path}`).join(', ')}`)
  }

  private async answer(call: HttpCall): Promise<unknown> {
    const key = `${call.method} ${call.path}`
    if (this.handlers[key]) return this.handlers[key](call)

    switch (key) {
      case 'GET /user/me':
        return {
          id: BOT_ID,
          username: 'LilliaKook',
          nickname: 'Lillia',
          identify_num: '0001',
          online: true,
          bot: true,
          avatar: `${this.endpoint}/cdn/bot.png`,
          mobile_verified: true,
        }
      case 'GET /gateway/index': {
        const compress = call.query.compress ?? '1'
        return { url: `${this.wsEndpoint}?compress=${compress}&token=gw-ticket` }
      }
      case 'POST /message/create':
      case 'POST /direct-message/create':
        return { msg_id: `msg-${this.nextMsg++}`, msg_timestamp: Date.now(), nonce: call.body.nonce ?? '' }
      case 'POST /asset/create':
        return { url: `${this.endpoint}/cdn/uploaded-${this.nextMsg++}.bin` }
      case 'POST /user-chat/create':
        return {
          code: `chat-${call.body.target_id}`,
          target_info: { id: String(call.body.target_id), username: `user-${call.body.target_id}` },
        }
      default:
        return {}
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: Socket) {
    const key = req.headers['sec-websocket-key']
    if (!key) {
      socket.destroy()
      return
    }
    const accept = createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    this.sockets.add(socket)
    socket.on('close', () => this.sockets.delete(socket))

    const url = new URL(req.url!, 'http://127.0.0.1')
    const query: Record<string, string> = {}
    url.searchParams.forEach((v, k) => { query[k] = v })
    const compressed = query.compress !== '0'

    const client: FakeWsClient = {
      url: req.url!,
      query,
      compressed,
      received: [],
      sendPacket(packet, opts) {
        if (socket.destroyed) return
        const useCompress = opts?.compress ?? compressed
        const json = Buffer.from(JSON.stringify(packet), 'utf8')
        if (useCompress) {
          socket.write(encodeWsFrame(0x2, deflateSync(json)))
        } else {
          socket.write(encodeWsFrame(0x1, json))
        }
      },
      close(code = 1000, reason = '') {
        if (socket.destroyed) return
        const reasonBuf = Buffer.from(reason, 'utf8')
        const payload = Buffer.alloc(2 + reasonBuf.length)
        payload.writeUInt16BE(code, 0)
        reasonBuf.copy(payload, 2)
        socket.write(encodeWsFrame(0x8, payload))
        socket.end()
      },
    }

    this.wsConnections.push(client)

    let buffer = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      while (true) {
        const frame = decodeWsFrame(buffer)
        if (!frame) break
        buffer = buffer.subarray(frame.consumed)
        if (frame.opcode === 0x8) {
          if (!socket.destroyed) {
            socket.write(encodeWsFrame(0x8, Buffer.alloc(0)))
            socket.end()
          }
          break
        }
        if (frame.opcode === 0x9) {
          if (!socket.destroyed) socket.write(encodeWsFrame(0xa, frame.payload))
          continue
        }
        if (frame.opcode === 0x1 || frame.opcode === 0x2) {
          let packet: GatewayPacket
          try {
            packet = JSON.parse(frame.payload.toString('utf8')) as GatewayPacket
          } catch {
            continue
          }
          client.received.push(packet)
          if (this.onWsPacket) {
            this.onWsPacket(client, packet)
          } else if (packet.s === GatewaySignal.PING) {
            client.sendPacket({ s: GatewaySignal.PONG })
          }
        }
      }
    })

    if (this.onWsConnect) {
      this.onWsConnect(client)
    } else if (query.resume === '1') {
      client.sendPacket({ s: GatewaySignal.RESUME_ACK, d: { session_id: query.session_id || 'sess-resumed' } })
    } else {
      client.sendPacket({ s: GatewaySignal.HELLO, d: { code: 0, session_id: `sess-${this.wsConnections.length}` } })
    }
  }
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.alloc(2)
    header[0] = 0x80 | opcode
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

function decodeWsFrame(buf: Buffer): { opcode: number; payload: Buffer; consumed: number } | null {
  if (buf.length < 2) return null
  const opcode = buf[0] & 0x0f
  const masked = (buf[1] & 0x80) !== 0
  let len = buf[1] & 0x7f
  let offset = 2
  if (len === 126) {
    if (buf.length < 4) return null
    len = buf.readUInt16BE(2)
    offset = 4
  } else if (len === 127) {
    if (buf.length < 10) return null
    len = Number(buf.readBigUInt64BE(2))
    offset = 10
  }
  const maskLen = masked ? 4 : 0
  if (buf.length < offset + maskLen + len) return null
  const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len))
  if (masked) {
    const mask = buf.subarray(offset, offset + 4)
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
  }
  return { opcode, payload, consumed: offset + maskLen + len }
}

async function parseBody(raw: Buffer, contentType: string): Promise<Record<string, any>> {
  if (!raw.length) return {}
  if (contentType.includes('application/json')) return JSON.parse(raw.toString('utf8'))
  if (contentType.includes('multipart/form-data')) {
    const form = await new Response(raw, { headers: { 'content-type': contentType } }).formData()
    const result: Record<string, any> = {}
    for (const [key, value] of form) {
      result[key] = typeof value === 'string' ? value : { name: value.name, size: value.size, type: value.type }
    }
    return result
  }
  return {}
}
