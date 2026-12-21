import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { h } from '@luckylillia-dev/plugin-sdk'
import type { Http, NeutralResource } from '@luckylillia-dev/plugin-sdk'
import { fetchHttpFile, KookApi, KookError } from './api.js'
import type { CommandButtons } from './buttons.js'
import { ChannelType, parseChannel } from './ids.js'
import {
  MessageType,
  type CardButton,
  type CardModule,
  type CardObject,
  type KookCreateMessageResult,
} from './types.js'

/** What the encoder requires from the bot */
export interface EncoderHost {
  api: KookApi
  http: Http
  buttons: CommandButtons
  user: NeutralResource
  warn(message: string): void
}

/** KOOK allows up to 8000 chars per KMarkdown message; leave comfortable margin */
const KMD_LIMIT = 7500
/** KOOK CardMessage kmarkdown section limit is 5000 chars */
const CARD_SECTION_LIMIT = 4500
/** KOOK CardMessage action-group accepts up to 4 buttons per row */
const MAX_BUTTONS_PER_ROW = 4

export type MediaKind = 'img' | 'video' | 'audio' | 'file'

interface MediaEntry {
  kind: MediaKind
  element: h
}

const MEDIA_MESSAGE_TYPE: Record<MediaKind, number> = {
  img: MessageType.IMAGE,
  video: MessageType.VIDEO,
  audio: MessageType.AUDIO,
  file: MessageType.FILE,
}

/** Escapes special KOOK KMarkdown syntax characters in plain text */
export function escapeKmd(text: string): string {
  return text.replace(/([\\*~`[\]()>])/g, '\\$1')
}

/** Plain text of elements, e.g. for button labels */
export function plainText(elements: h[]): string {
  return elements.map(e => (e.type === 'text' ? String(e.attrs.content ?? '') : plainText(e.children))).join('')
}

const ATOMIC_KMD_RE = /\((met|chn|rol)\)[^()]*\(\1\)/g

/**
 * Splits long KMarkdown text into chunks of at most `limit` characters, preferring line breaks
 * and never splitting inside `(met)...(met)` / `(chn)...(chn)` / `(rol)...(rol)` tokens.
 */
export function splitKmd(text: string, limit = KMD_LIMIT): string[] {
  if (text.length <= limit) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit)
    if (cut <= 0) {
      cut = limit
      const re = new RegExp(ATOMIC_KMD_RE.source, 'g')
      let match: RegExpExecArray | null
      while ((match = re.exec(rest)) !== null) {
        const start = match.index
        const end = start + match[0].length
        if (start >= cut) break
        if (end > cut) {
          cut = start > 0 ? start : end
          break
        }
      }
    }
    const piece = rest.slice(0, cut).trimEnd()
    if (piece) chunks.push(piece)
    rest = rest.slice(rest[cut] === '\n' ? cut + 1 : cut)
  }
  if (rest.trim()) chunks.push(rest)
  return chunks.length ? chunks : [text.slice(0, limit)]
}

/**
 * Turns Satori elements into KOOK API v3 message calls:
 * - Rich text & mentions → KMarkdown (`type = 9`)
 * - Images / videos / audio / files → uploaded via `/api/v3/asset/create`, sent as native media (`type = 2/3/8/4`)
 * - `<button>` / `<button-group>` / `<card>` → KOOK CardMessage (`type = 10`)
 */
export class MessageEncoder {
  private kmd = ''
  private media: MediaEntry[] = []
  private buttonRows: CardButton[][] = []
  private cards: CardObject[] = []
  private quoteId?: string
  private readonly results: NeutralResource[] = []
  private readonly target

  constructor(private readonly host: EncoderHost, private readonly channelId: string) {
    this.target = parseChannel(channelId)
  }

  async send(elements: h[]): Promise<NeutralResource[]> {
    await this.render(elements)
    await this.flush()
    return this.results
  }

  /** Produces a single payload suitable for `/message/update` or `/direct-message/update` */
  async renderEdit(elements: h[]): Promise<{ content: string; quote?: string }> {
    await this.render(elements)
    const text = this.kmd.trim()
    const rows = this.takeButtonRows()
    const quote = this.quoteId
    if (rows.length || this.cards.length) {
      const cardList = await this.buildCards(text, [], rows, this.cards)
      return { content: JSON.stringify(cardList), quote }
    }
    return { content: text, quote }
  }

  private async render(elements: h[]) {
    for (const element of elements) await this.visit(element)
  }

  private async wrap(open: string, close: string, children: h[]) {
    this.kmd += open
    await this.render(children)
    this.kmd += close
  }

  private async visit(element: h) {
    const { type, attrs, children } = element
    switch (type) {
      case 'text':
        this.kmd += escapeKmd(String(attrs.content ?? ''))
        return
      case 'br':
        this.kmd += '\n'
        return
      case 'p':
        if (this.kmd && !this.kmd.endsWith('\n')) this.kmd += '\n'
        await this.render(children)
        this.kmd += '\n'
        return
      case 'b': case 'strong':
        return this.wrap('**', '**', children)
      case 'i': case 'em':
        return this.wrap('*', '*', children)
      case 'u': case 'ins':
        return this.wrap('(ins)', '(ins)', children)
      case 's': case 'del':
        return this.wrap('~~', '~~', children)
      case 'spl':
        return this.wrap('(spl)', '(spl)', children)
      case 'code': {
        const raw = attrs.content !== undefined ? String(attrs.content) : plainText(children)
        this.kmd += '`' + raw.replace(/`/g, '\\`') + '`'
        return
      }
      case 'pre': {
        const lang = typeof attrs.lang === 'string' ? attrs.lang : ''
        const raw = attrs.content !== undefined ? String(attrs.content) : plainText(children)
        if (this.kmd && !this.kmd.endsWith('\n')) this.kmd += '\n'
        this.kmd += '```' + lang + '\n' + raw + '\n```\n'
        return
      }
      case 'markdown': {
        const raw = attrs.content !== undefined ? String(attrs.content) : plainText(children)
        this.kmd += raw
        return
      }
      case 'a': {
        const href = String(attrs.href ?? '')
        if (!href) return this.render(children)
        const label = children.length ? plainText(children) : href
        this.kmd += `[${escapeKmd(label)}](${href})`
        return
      }
      case 'at': {
        if (attrs.type === 'all') {
          this.kmd += '(met)all(met)'
        } else if (attrs.type === 'here') {
          this.kmd += '(met)here(met)'
        } else if (attrs.role) {
          this.kmd += `(rol)${attrs.role}(rol)`
        } else if (attrs.id) {
          this.kmd += `(met)${attrs.id}(met)`
        } else if (attrs.name) {
          this.kmd += '@' + escapeKmd(String(attrs.name))
        }
        return
      }
      case 'sharp':
        if (attrs.id) this.kmd += `(chn)${attrs.id}(chn)`
        else if (attrs.name) this.kmd += '#' + escapeKmd(String(attrs.name))
        return
      case 'quote':
        if (attrs.id !== undefined) {
          this.quoteId = String(attrs.id)
          return
        }
        if (this.kmd && !this.kmd.endsWith('\n')) this.kmd += '\n'
        this.kmd += '> '
        await this.render(children)
        this.kmd += '\n\n'
        return
      case 'img': case 'image':
        this.media.push({ kind: 'img', element })
        return
      case 'video':
        this.media.push({ kind: 'video', element })
        return
      case 'audio':
        this.media.push({ kind: 'audio', element })
        return
      case 'file':
        this.media.push({ kind: 'file', element })
        return
      case 'button':
        this.addButton(attrs, plainText(children))
        return
      case 'button-group':
        this.buttonRows.push([])
        await this.render(children)
        this.buttonRows.push([])
        return
      case 'card':
        await this.addCard(attrs)
        return
      case 'message':
        await this.flush()
        await this.render(children)
        await this.flush()
        return
      case 'author':
        return
      default:
        return this.render(children)
    }
  }

  private addButton(attrs: Record<string, any>, label: string) {
    let btn: CardButton | undefined
    const theme = buttonTheme(attrs.theme)
    if (attrs.type === 'link') {
      const href = String(attrs.href ?? '')
      if (href) {
        btn = {
          type: 'button',
          theme: theme ?? 'primary',
          click: 'link',
          value: href,
          text: { type: 'plain-text', content: label || href },
        }
      }
    } else if (attrs.type === 'action') {
      const id = String(attrs.id ?? '')
      if (id) {
        btn = {
          type: 'button',
          theme: theme ?? 'primary',
          click: 'return-val',
          value: id,
          text: { type: 'plain-text', content: label || id },
        }
      } else {
        this.host.warn(`按钮 ${label} 缺少 id，已丢弃`)
      }
    } else {
      const text = String(attrs.text ?? label)
      if (text) {
        btn = {
          type: 'button',
          theme: theme ?? 'primary',
          click: 'return-val',
          value: this.host.buttons.encode(text),
          text: { type: 'plain-text', content: label || text },
        }
      }
    }
    if (!btn) return
    if (!this.buttonRows.length) this.buttonRows.push([])
    let row = this.buttonRows[this.buttonRows.length - 1]
    if (row.length >= MAX_BUTTONS_PER_ROW) {
      row = []
      this.buttonRows.push(row)
    }
    row.push(btn)
  }

  private async addCard(attrs: Record<string, any>) {
    const modules: CardModule[] = []
    const title = String(attrs.title ?? '')
    const url = String(attrs.url ?? '')
    const desc = String(attrs.desc ?? '')
    const image = String(attrs.image ?? '')

    if (title) {
      modules.push({
        type: 'header',
        text: { type: 'plain-text', content: title.slice(0, 100) },
      })
    }

    const bodyParts: string[] = []
    if (desc) bodyParts.push(escapeKmd(desc))
    if (url) bodyParts.push(`[打开链接](${url})`)

    let uploadedImg: string | undefined
    if (image) {
      try {
        uploadedImg = await this.uploadFromElement(h('img', { src: image }))
      } catch (e) {
        this.host.warn(`上传卡片图片失败: ${(e as Error).message}`)
      }
    }

    if (bodyParts.length) {
      modules.push({
        type: 'section',
        text: { type: 'kmarkdown', content: bodyParts.join('\n') },
        ...uploadedImg ? { mode: 'right' as const, accessory: { type: 'image' as const, src: uploadedImg, size: 'sm' as const } } : {},
      })
    } else if (uploadedImg) {
      modules.push({ type: 'container', elements: [{ type: 'image', src: uploadedImg }] })
    }

    if (url && !bodyParts.length) {
      modules.push({
        type: 'action-group',
        elements: [{
          type: 'button',
          theme: 'primary',
          click: 'link',
          value: url,
          text: { type: 'plain-text', content: title || '打开链接' },
        }],
      })
    }

    if (modules.length) {
      this.cards.push({ type: 'card', theme: 'secondary', size: 'lg', modules })
    }
  }

  private takeButtonRows(): CardButton[][] {
    const rows = this.buttonRows.filter(row => row.length > 0)
    this.buttonRows = []
    return rows
  }

  private async flush() {
    const text = this.kmd.trim()
    const media = this.media
    const rows = this.takeButtonRows()
    const cards = this.cards
    this.kmd = ''
    this.media = []
    this.cards = []

    if (!text && !media.length && !rows.length && !cards.length) return

    // Use CardMessage when buttons or explicit <card> elements are present
    if (rows.length || cards.length) {
      const cardList = await this.buildCards(text, media, rows, cards)
      if (cardList.length) {
        await this.sendRaw(MessageType.CARD, JSON.stringify(cardList))
      }
      return
    }

    if (text) {
      for (const chunk of splitKmd(text)) {
        await this.sendRaw(MessageType.KMARKDOWN, chunk)
      }
    }

    for (const item of media) {
      await this.sendMedia(item)
    }
  }

  private async buildCards(
    text: string,
    media: MediaEntry[],
    rows: CardButton[][],
    extraCards: CardObject[],
  ): Promise<CardObject[]> {
    const modules: CardModule[] = []

    if (text) {
      for (const piece of splitKmd(text, CARD_SECTION_LIMIT)) {
        modules.push({ type: 'section', text: { type: 'kmarkdown', content: piece } })
      }
    }

    for (const item of media) {
      const url = await this.uploadFromElement(item.element)
      const title = String(item.element.attrs.title ?? item.element.attrs.filename ?? '') || undefined
      if (item.kind === 'img') {
        modules.push({ type: 'container', elements: [{ type: 'image', src: url }] })
      } else {
        modules.push({ type: item.kind, src: url, ...title ? { title } : {} })
      }
    }

    for (const row of rows) {
      for (let i = 0; i < row.length; i += MAX_BUTTONS_PER_ROW) {
        modules.push({ type: 'action-group', elements: row.slice(i, i + MAX_BUTTONS_PER_ROW) })
      }
    }

    const result: CardObject[] = []
    if (modules.length) {
      result.push({ type: 'card', theme: 'secondary', size: 'lg', modules })
    }
    result.push(...extraCards)
    return result
  }

  private async sendMedia(item: MediaEntry) {
    const reuseUrl = kookAssetUrl(item.element)
    if (reuseUrl) {
      try {
        await this.sendRaw(MEDIA_MESSAGE_TYPE[item.kind], reuseUrl)
        return
      } catch (e) {
        if (!(e instanceof KookError) || !item.element.attrs.src) throw e
      }
    }
    const url = await this.uploadFromElement(item.element)
    await this.sendRaw(MEDIA_MESSAGE_TYPE[item.kind], url)
  }

  private async uploadFromElement(element: h): Promise<string> {
    const reuseUrl = kookAssetUrl(element)
    if (reuseUrl && !element.attrs.src) return reuseUrl
    const { blob, filename } = await this.load(element)
    return this.host.api.uploadAsset(blob, filename)
  }

  private async load(element: h): Promise<{ blob: Blob; filename: string }> {
    const src = String(element.attrs.src ?? element.attrs.url ?? '')
    const explicitName = String(element.attrs.title ?? element.attrs.filename ?? '')
    if (!src) throw new Error(`${element.type} 元素缺少 src`)
    if (src.startsWith('base64://')) {
      return {
        blob: new Blob([Buffer.from(src.slice(9), 'base64')]),
        filename: explicitName || defaultFilename(element.type),
      }
    }
    if (/^(https?|data):/i.test(src)) {
      const file = await fetchHttpFile(this.host.http, src)
      return {
        blob: new Blob([file.data], { type: file.type }),
        filename: explicitName || file.filename || defaultFilename(element.type, file.type),
      }
    }
    const local = src.startsWith('file:') ? fileURLToPath(src) : src
    return {
      blob: new Blob([await readFile(local)]),
      filename: explicitName || path.basename(local),
    }
  }

  private async sendRaw(type: number, content: string) {
    const quote = this.quoteId
    this.quoteId = undefined

    const endpoint = this.target.isDirect ? '/direct-message/create' : '/message/create'
    const res = await this.host.api.post<KookCreateMessageResult>(endpoint, {
      type,
      target_id: this.target.targetId,
      content,
      quote,
    })

    this.results.push({
      id: String(res.msg_id),
      content,
      created_at: res.msg_timestamp || Date.now(),
      channel: { id: this.channelId, type: this.target.isDirect ? ChannelType.DIRECT : ChannelType.TEXT },
      user: this.host.user,
    })
  }
}

function kookAssetUrl(element: h): string | undefined {
  const url = element.attrs.kookAssetUrl
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : undefined
}

function buttonTheme(theme: unknown): CardButton['theme'] | undefined {
  const allowed = new Set(['primary', 'success', 'danger', 'warning', 'info', 'secondary'])
  return typeof theme === 'string' && allowed.has(theme) ? theme as CardButton['theme'] : undefined
}

function defaultFilename(elementType: string, mime?: string): string {
  const extByMime: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'video/mp4': 'mp4',
    'audio/mpeg': 'mp3',
    'audio/ogg': 'ogg',
  }
  const cleanMime = mime?.split(';')[0].trim().toLowerCase()
  if (cleanMime && extByMime[cleanMime]) return `file.${extByMime[cleanMime]}`
  if (elementType === 'img' || elementType === 'image') return 'image.png'
  if (elementType === 'video') return 'video.mp4'
  if (elementType === 'audio') return 'audio.mp3'
  return 'file.bin'
}
