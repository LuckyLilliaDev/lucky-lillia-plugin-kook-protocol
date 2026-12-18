import { h } from '@luckylillia-dev/plugin-sdk'
import type { NeutralEvent, NeutralResource, NeutralUser } from '@luckylillia-dev/plugin-sdk'
import { ChannelType, kookChannelTypeToSatori, privateChannel, sanitizeMediaUrl } from './ids.js'
import type { MediaStore } from './media.js'
import {
  MessageType,
  type CardButton,
  type CardModule,
  type CardObject,
  type CardText,
  type KookAttachment,
  type KookChannel,
  type KookEvent,
  type KookGuild,
  type KookKMarkdownInfo,
  type KookMessageExtra,
  type KookMessageItem,
  type KookQuote,
  type KookRole,
  type KookSystemExtra,
  type KookUser,
} from './types.js'

/** Context required to decode KOOK payloads into Satori events and elements */
export interface DecodeContext {
  selfId: string
  token?: string
  media?: MediaStore
  /** Known channel_id → guild_id mappings learned from guild traffic */
  channelGuilds?: Map<string, string>
  /** Known chat_code → peer user_id mappings learned from direct message traffic */
  chatCodeUsers?: Map<string, string>
}

/** An event before the bot stamps it with sn, self_id, platform and login */
export type EventData = Partial<NeutralEvent> & { type: string }

/** KOOK Administrator permission bit (bit 0) */
const KOOK_ADMIN_BIT = 1

export function decodeUser(user: KookUser): NeutralUser {
  const id = String(user.id)
  const name = user.username || user.nickname || id
  const nick = user.nickname || user.username || undefined
  return {
    id,
    name,
    ...nick ? { nick } : {},
    ...user.avatar ? { avatar: user.avatar } : {},
    ...user.bot !== undefined ? { is_bot: user.bot } : {},
  }
}

export function decodeGuild(guild: KookGuild): NeutralResource {
  return {
    id: String(guild.id),
    name: guild.name,
    ...guild.icon ? { avatar: guild.icon } : {},
  }
}

export function decodeChannel(channel: KookChannel): NeutralResource {
  return {
    id: String(channel.id),
    type: kookChannelTypeToSatori(channel),
    name: channel.name,
    ...channel.parent_id ? { parent_id: String(channel.parent_id) } : {},
  }
}

export function decodeRole(role: KookRole): NeutralResource {
  return {
    id: String(role.role_id),
    name: role.name,
  }
}

export function decodeMember(user: KookUser, guildOwnerId?: string, roleMap?: Map<number, KookRole>): NeutralResource {
  const decoded = decodeUser(user)
  const roles: Array<{ id: string; name?: string }> = []
  let hasOwner = false
  let hasAdmin = false

  for (const roleId of user.roles ?? []) {
    const info = roleMap?.get(roleId)
    const name = info?.name
    roles.push({ id: String(roleId), ...name ? { name } : {} })
    if (name === 'owner') hasOwner = true
    if (name === 'admin' || (info?.permissions !== undefined && (info.permissions & KOOK_ADMIN_BIT) === KOOK_ADMIN_BIT)) {
      hasAdmin = true
    }
  }

  if (guildOwnerId && String(user.id) === String(guildOwnerId) && !hasOwner) {
    roles.unshift({ id: 'owner', name: 'owner' })
  } else if (hasAdmin && !roles.some(r => r.name === 'admin')) {
    roles.unshift({ id: 'admin', name: 'admin' })
  }

  return {
    user: decoded,
    nick: decoded.nick,
    ...decoded.avatar ? { avatar: decoded.avatar } : {},
    ...roles.length ? { roles } : {},
    ...user.joined_at ? { joined_at: user.joined_at } : {},
  }
}

const KMD_TOKEN_RE = /```(?:[^\n]*)\n([\s\S]*?)```|`([^`\n]+)`|\(met\)(all|here|[^()]+)\(met\)|\(chn\)([^()]+)\(chn\)|\(rol\)([^()]+)\(rol\)|\(emj\)([^()]+)\(emj\)\[([^\]]+)\]|\(spl\)([\s\S]+?)\(spl\)|\(ins\)([\s\S]+?)\(ins\)|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|\*\*([\s\S]+?)\*\*|~~([\s\S]+?)~~|\*([^*\n]+)\*|\\([\\*~`[\]()>-])/g

/**
 * Decodes KOOK KMarkdown syntax into Satori elements.
 * Preserves `(met)<selfId>(met)` as `<at id="<selfId>"/>` so `Session.stripped` matches bot mentions.
 */
export function decodeKMarkdown(text: string, kmarkdown?: KookKMarkdownInfo, depth = 0): h[] {
  if (!text) return []
  if (depth > 8) return [h.text(text)]

  const mentionNames = new Map<string, string>()
  for (const part of kmarkdown?.mention_part ?? []) {
    if (part.id) mentionNames.set(String(part.id), part.username || part.full_name || String(part.id))
  }
  const roleNames = new Map<string, string>()
  for (const part of kmarkdown?.mention_role_part ?? []) {
    if (part.role_id !== undefined) roleNames.set(String(part.role_id), part.name)
  }

  const result: h[] = []
  const pushText = (chunk: string) => {
    if (!chunk) return
    const last = result[result.length - 1]
    if (last && last.type === 'text') {
      last.attrs.content = String(last.attrs.content ?? '') + chunk
    } else {
      result.push(h.text(chunk))
    }
  }

  const re = new RegExp(KMD_TOKEN_RE.source, 'g')
  let cursor = 0
  let match: RegExpExecArray | null

  while ((match = re.exec(text)) !== null) {
    if (match.index > cursor) pushText(text.slice(cursor, match.index))
    cursor = match.index + match[0].length

    if (match[1] !== undefined) {
      result.push(h('pre', {}, match[1]))
    } else if (match[2] !== undefined) {
      result.push(h('code', {}, match[2]))
    } else if (match[3] !== undefined) {
      const target = match[3]
      if (target === 'all') {
        result.push(h('at', { type: 'all' }))
      } else if (target === 'here') {
        result.push(h('at', { type: 'here' }))
      } else {
        const name = mentionNames.get(target)
        result.push(h('at', { id: target, ...name ? { name } : {} }))
      }
    } else if (match[4] !== undefined) {
      result.push(h('sharp', { id: match[4] }))
    } else if (match[5] !== undefined) {
      const roleId = match[5]
      const name = roleNames.get(roleId)
      result.push(h('at', { role: roleId, ...name ? { name } : {} }))
    } else if (match[6] !== undefined) {
      pushText(`:${match[6]}:`)
    } else if (match[8] !== undefined) {
      result.push(h('spl', {}, decodeKMarkdown(match[8], kmarkdown, depth + 1)))
    } else if (match[9] !== undefined) {
      result.push(h('u', {}, decodeKMarkdown(match[9], kmarkdown, depth + 1)))
    } else if (match[10] !== undefined && match[11] !== undefined) {
      result.push(h('a', { href: match[11] }, decodeKMarkdown(match[10], kmarkdown, depth + 1)))
    } else if (match[12] !== undefined) {
      result.push(h('b', {}, decodeKMarkdown(match[12], kmarkdown, depth + 1)))
    } else if (match[13] !== undefined) {
      result.push(h('s', {}, decodeKMarkdown(match[13], kmarkdown, depth + 1)))
    } else if (match[14] !== undefined) {
      result.push(h('i', {}, decodeKMarkdown(match[14], kmarkdown, depth + 1)))
    } else if (match[15] !== undefined) {
      pushText(match[15])
    }
  }

  if (cursor < text.length) pushText(text.slice(cursor))
  return result
}

const MEDIA_LABELS: Record<'img' | 'video' | 'audio' | 'file', string> = {
  img: '图片',
  video: '视频',
  audio: '音频',
  file: '文件',
}

async function decodeMedia(
  kind: 'img' | 'video' | 'audio' | 'file',
  rawUrl: string | undefined,
  attachment: KookAttachment | null | undefined,
  ctx: DecodeContext,
): Promise<h> {
  const cleanUrl = sanitizeMediaUrl(attachment?.url || rawUrl, ctx.token)
  const name = attachment?.name
  let src = cleanUrl
  if (cleanUrl && ctx.media) {
    const cached = await ctx.media.url({ url: cleanUrl, name, size: attachment?.size })
    if (cached) src = cached
  }
  if (!src) {
    return h.text(`[${MEDIA_LABELS[kind]}${name ? ' ' + name : ''}]`)
  }
  return h(kind, {
    src,
    ...cleanUrl ? { kookAssetUrl: cleanUrl } : {},
    ...name ? { title: name } : {},
  })
}

function decodeCardText(text: CardText | undefined): h[] {
  if (!text?.content) return []
  return text.type === 'kmarkdown' ? decodeKMarkdown(text.content) : [h.text(text.content)]
}

function decodeCardButton(button: CardButton): h {
  const label = button.text?.content ?? ''
  if (button.click === 'link') {
    return h('button', { type: 'link', href: button.value }, label || button.value)
  }
  return h('button', { type: 'action', id: button.value }, label || button.value)
}

/** Decodes a KOOK CardMessage JSON string (`type = 10`) into Satori elements */
export async function decodeCardMessage(content: string, ctx: DecodeContext): Promise<h[]> {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return content ? [h.text(content)] : []
  }
  const cards = (Array.isArray(parsed) ? parsed : [parsed]) as CardObject[]
  const elements: h[] = []

  const separate = () => {
    if (elements.length) elements.push(h.text('\n'))
  }

  for (const card of cards) {
    if (!card || typeof card !== 'object' || !Array.isArray(card.modules)) continue
    for (const mod of card.modules as CardModule[]) {
      if (!mod || typeof mod !== 'object') continue
      switch (mod.type) {
        case 'header':
          separate()
          elements.push(...decodeCardText(mod.text))
          break
        case 'section':
          separate()
          elements.push(...decodeCardText(mod.text))
          if (mod.accessory?.type === 'image') {
            elements.push(await decodeMedia('img', mod.accessory.src, undefined, ctx))
          } else if (mod.accessory?.type === 'button') {
            elements.push(decodeCardButton(mod.accessory))
          }
          break
        case 'image-group':
        case 'container':
          for (const item of mod.elements ?? []) {
            if (item?.type === 'image') {
              elements.push(await decodeMedia('img', item.src, undefined, ctx))
            }
          }
          break
        case 'file':
        case 'audio':
        case 'video':
          elements.push(await decodeMedia(mod.type, mod.src, { type: mod.type, url: mod.src, name: mod.title }, ctx))
          break
        case 'action-group':
          if (mod.elements?.length) {
            elements.push(h('button-group', {}, mod.elements.map(decodeCardButton)))
          }
          break
        case 'context':
          separate()
          for (const item of mod.elements ?? []) {
            if (item?.type === 'image') {
              elements.push(await decodeMedia('img', item.src, undefined, ctx))
            } else {
              elements.push(...decodeCardText(item))
            }
          }
          break
        case 'divider':
          elements.push(h.text('\n---\n'))
          break
        default:
          break
      }
    }
  }
  return elements
}

/**
 * Decodes message content into Satori elements.
 * Places `<quote>` strictly before text and `<at>` elements so `Session.stripped` works for commands.
 */
export async function decodeMessageElements(
  type: number,
  content: string,
  extra: Pick<KookMessageExtra, 'attachments' | 'quote' | 'kmarkdown'> | undefined,
  ctx: DecodeContext,
): Promise<h[]> {
  const elements: h[] = []
  if (extra?.quote?.id) {
    elements.push(h('quote', { id: String(extra.quote.id) }))
  }
  switch (type) {
    case MessageType.IMAGE:
      elements.push(await decodeMedia('img', content, extra?.attachments, ctx))
      break
    case MessageType.VIDEO:
      elements.push(await decodeMedia('video', content, extra?.attachments, ctx))
      break
    case MessageType.FILE:
      elements.push(await decodeMedia('file', content, extra?.attachments, ctx))
      break
    case MessageType.AUDIO:
      elements.push(await decodeMedia('audio', content, extra?.attachments, ctx))
      break
    case MessageType.KMARKDOWN:
      elements.push(...decodeKMarkdown(content, extra?.kmarkdown))
      break
    case MessageType.CARD:
      elements.push(...await decodeCardMessage(content, ctx))
      break
    case MessageType.TEXT:
    default:
      if (content) {
        if (/\((?:met|chn|rol)\)/.test(content)) {
          elements.push(...decodeKMarkdown(content, extra?.kmarkdown))
        } else {
          elements.push(h.text(content))
        }
      }
      break
  }
  return elements
}

async function decodeQuote(quote: KookQuote, ctx: DecodeContext): Promise<NeutralResource> {
  const elements = await decodeMessageElements(
    quote.type ?? MessageType.KMARKDOWN,
    quote.content ?? '',
    undefined,
    { ...ctx, media: undefined },
  )
  return {
    id: String(quote.id),
    content: elements.join(''),
    ...quote.create_at ? { created_at: quote.create_at } : {},
    ...quote.author ? { user: decodeUser(quote.author) } : {},
  }
}

/** Decodes a KOOK REST message item (from `/message/view`, `/message/list`, `/direct-message/*`) */
export async function decodeMessageItem(
  item: KookMessageItem,
  ctx: DecodeContext,
  channel?: { id: string; type: number },
): Promise<NeutralResource> {
  const elements = await decodeMessageElements(
    item.type,
    item.content,
    {
      attachments: item.attachments,
      quote: item.quote,
      kmarkdown: item.mention_info,
    },
    ctx,
  )
  return {
    id: String(item.id),
    content: elements.join(''),
    created_at: item.create_at,
    ...item.updated_at ? { updated_at: item.updated_at } : {},
    ...item.author ? { user: decodeUser(item.author) } : {},
    ...channel ? { channel } : {},
    ...item.quote?.id ? { quote: await decodeQuote(item.quote, ctx) } : {},
  }
}

function peerUserOf(authorId: string | undefined, targetId: string | undefined, selfId: string): string | undefined {
  if (authorId && authorId !== selfId) return authorId
  if (targetId && targetId !== selfId) return targetId
  return authorId || targetId
}

/** Decodes a KOOK Gateway event (`s = 0`) into a Satori `EventData` */
export async function decodeEvent(event: KookEvent, ctx: DecodeContext): Promise<EventData | undefined> {
  if (event.type !== MessageType.SYSTEM) {
    return decodeChatMessageEvent(event, ctx)
  }
  return decodeSystemEvent(event, ctx)
}

async function decodeChatMessageEvent(event: KookEvent, ctx: DecodeContext): Promise<EventData> {
  const extra = (event.extra ?? {}) as KookMessageExtra
  const isDirect = event.channel_type === 'PERSON'
  const user = extra.author ? decodeUser(extra.author) : { id: String(event.author_id) }

  let channel: { id: string; type: number; name?: string }
  let guild: { id: string } | undefined

  if (isDirect) {
    const peerId = peerUserOf(event.author_id, event.target_id, ctx.selfId) ?? event.author_id
    channel = { id: privateChannel(peerId), type: ChannelType.DIRECT }
  } else {
    channel = {
      id: String(event.target_id),
      type: ChannelType.TEXT,
      ...extra.channel_name ? { name: extra.channel_name } : {},
    }
    if (extra.guild_id) guild = { id: String(extra.guild_id) }
  }

  const elements = await decodeMessageElements(event.type, event.content, extra, ctx)
  const message: NeutralEvent['message'] = {
    id: String(event.msg_id),
    content: elements.join(''),
    created_at: event.msg_timestamp,
    ...extra.quote?.id ? { quote: await decodeQuote(extra.quote, ctx) } : {},
  }

  return {
    type: 'message-created',
    channel,
    ...guild ? { guild } : {},
    user,
    ...guild ? { member: extra.author ? decodeMember(extra.author) : { user, nick: user.nick } } : {},
    message,
    timestamp: event.msg_timestamp || Date.now(),
  }
}

function decodeSystemEvent(event: KookEvent, ctx: DecodeContext): EventData | undefined {
  const extra = event.extra as KookSystemExtra | undefined
  const sysType = extra?.type
  const body = extra?.body ?? {}
  const timestamp = event.msg_timestamp || Date.now()

  switch (sysType) {
    case 'updated_message': {
      const channelId = String(body.channel_id ?? '')
      const guildId = String(event.target_id || ctx.channelGuilds?.get(channelId) || '')
      const elements = decodeKMarkdown(String(body.content ?? ''))
      return {
        type: 'message-updated',
        channel: { id: channelId, type: ChannelType.TEXT },
        ...guildId ? { guild: { id: guildId } } : {},
        message: { id: String(body.msg_id ?? ''), content: elements.join('') },
        timestamp: Number(body.updated_at) || timestamp,
      }
    }

    case 'deleted_message': {
      const channelId = String(body.channel_id ?? '')
      const guildId = String(event.target_id || ctx.channelGuilds?.get(channelId) || '')
      return {
        type: 'message-deleted',
        channel: { id: channelId, type: ChannelType.TEXT },
        ...guildId ? { guild: { id: guildId } } : {},
        message: { id: String(body.msg_id ?? '') },
        timestamp,
      }
    }

    case 'updated_private_message': {
      const peerId = peerUserOf(body.author_id, body.target_id, ctx.selfId)
        ?? (body.chat_code ? ctx.chatCodeUsers?.get(String(body.chat_code)) : undefined)
      if (!peerId) return undefined
      const elements = decodeKMarkdown(String(body.content ?? ''))
      return {
        type: 'message-updated',
        channel: { id: privateChannel(peerId), type: ChannelType.DIRECT },
        ...body.author_id ? { user: { id: String(body.author_id) } } : {},
        message: { id: String(body.msg_id ?? ''), content: elements.join('') },
        timestamp: Number(body.updated_at) || timestamp,
      }
    }

    case 'deleted_private_message': {
      const peerId = peerUserOf(body.author_id, body.target_id, ctx.selfId)
        ?? (body.chat_code ? ctx.chatCodeUsers?.get(String(body.chat_code)) : undefined)
      if (!peerId) return undefined
      return {
        type: 'message-deleted',
        channel: { id: privateChannel(peerId), type: ChannelType.DIRECT },
        ...body.author_id ? { user: { id: String(body.author_id) } } : {},
        message: { id: String(body.msg_id ?? '') },
        timestamp,
      }
    }

    case 'added_reaction':
    case 'deleted_reaction': {
      const channelId = String(body.channel_id ?? '')
      const guildId = String(event.target_id || ctx.channelGuilds?.get(channelId) || '')
      const channelType = body.channel_type === 2 ? ChannelType.VOICE : ChannelType.TEXT
      return {
        type: sysType === 'added_reaction' ? 'reaction-added' : 'reaction-removed',
        channel: { id: channelId, type: channelType },
        ...guildId ? { guild: { id: guildId } } : {},
        ...body.user_id ? { user: { id: String(body.user_id) } } : {},
        message: { id: String(body.msg_id ?? '') },
        emoji: { id: String(body.emoji?.id ?? ''), name: body.emoji?.name ? String(body.emoji.name) : undefined },
        timestamp,
      }
    }

    case 'private_added_reaction':
    case 'private_deleted_reaction': {
      const peerId = (body.chat_code ? ctx.chatCodeUsers?.get(String(body.chat_code)) : undefined)
        ?? peerUserOf(body.user_id, event.target_id, ctx.selfId)
      if (!peerId) return undefined
      return {
        type: sysType === 'private_added_reaction' ? 'reaction-added' : 'reaction-removed',
        channel: { id: privateChannel(peerId), type: ChannelType.DIRECT },
        ...body.user_id ? { user: { id: String(body.user_id) } } : {},
        message: { id: String(body.msg_id ?? '') },
        emoji: { id: String(body.emoji?.id ?? ''), name: body.emoji?.name ? String(body.emoji.name) : undefined },
        timestamp,
      }
    }

    case 'joined_guild': {
      const userId = String(body.user_id ?? '')
      return {
        type: 'guild-member-added',
        guild: { id: String(event.target_id) },
        user: { id: userId },
        member: { user: { id: userId }, ...body.joined_at ? { joined_at: Number(body.joined_at) } : {} },
        timestamp: Number(body.joined_at) || timestamp,
      }
    }

    case 'exited_guild': {
      const userId = String(body.user_id ?? '')
      return {
        type: 'guild-member-removed',
        guild: { id: String(event.target_id) },
        user: { id: userId },
        member: { user: { id: userId } },
        timestamp: Number(body.exited_at) || timestamp,
      }
    }

    case 'updated_guild_member': {
      const userId = String(body.user_id ?? '')
      const nick = typeof body.nickname === 'string' ? body.nickname : undefined
      return {
        type: 'guild-member-updated',
        guild: { id: String(event.target_id) },
        user: { id: userId, ...nick !== undefined ? { nick } : {} },
        member: { user: { id: userId }, ...nick !== undefined ? { nick } : {} },
        timestamp,
      }
    }

    case 'added_channel':
    case 'updated_channel': {
      const ch = body as KookChannel
      const guildId = String(ch.guild_id || event.target_id)
      return {
        type: sysType === 'added_channel' ? 'channel-added' : 'channel-updated',
        guild: { id: guildId },
        channel: decodeChannel(ch) as NeutralEvent['channel'],
        timestamp,
      }
    }

    case 'deleted_channel': {
      const channelType = body.type === 2 ? ChannelType.VOICE : body.type === 0 ? ChannelType.CATEGORY : ChannelType.TEXT
      return {
        type: 'channel-deleted',
        guild: { id: String(event.target_id) },
        channel: { id: String(body.id ?? ''), type: channelType },
        timestamp: Number(body.deleted_at) || timestamp,
      }
    }

    case 'message_btn_click': {
      return decodeButtonClick(event, body, ctx)
    }

    default:
      return undefined
  }
}

export function decodeButtonClick(event: KookEvent, body: Record<string, any>, ctx: DecodeContext): EventData {
  const user = body.user_info
    ? decodeUser(body.user_info as KookUser)
    : { id: String(body.user_id ?? '') }
  const targetId = String(body.target_id ?? '')
  const explicitGuildId = body.guild_id ? String(body.guild_id) : undefined
  const cachedGuildId = targetId ? ctx.channelGuilds?.get(targetId) : undefined

  const isGuildClick = Boolean(explicitGuildId)
    || event.channel_type === 'GROUP'
    || Boolean(cachedGuildId && targetId !== user.id && targetId !== ctx.selfId)

  let channel: { id: string; type: number }
  let guild: { id: string } | undefined

  if (isGuildClick) {
    const channelId = targetId || String(event.target_id)
    const guildId = explicitGuildId
      || cachedGuildId
      || (event.channel_type === 'GROUP' && event.target_id !== channelId ? String(event.target_id) : undefined)
    channel = { id: channelId, type: ChannelType.TEXT }
    if (guildId) guild = { id: guildId }
  } else {
    channel = { id: privateChannel(user.id), type: ChannelType.DIRECT }
  }

  const value = String(body.value ?? '')
  return {
    type: 'interaction/button',
    channel,
    ...guild ? { guild } : {},
    user,
    ...guild ? { member: { user, nick: user.nick } } : {},
    button: { id: value, data: value },
    message: { id: String(body.msg_id ?? event.msg_id ?? '') },
    timestamp: event.msg_timestamp || Date.now(),
  }
}
