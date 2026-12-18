import { createHash } from 'node:crypto'
import { h } from '@luckylillia-dev/plugin-sdk'
import type {
  Bot, Context, Feature, Http, NeutralEvent, NeutralList, NeutralResource, SendOptions, Universal,
} from '@luckylillia-dev/plugin-sdk'
import type { KookApi } from './api.js'
import { CommandButtons } from './buttons.js'
import {
  decodeChannel, decodeEvent, decodeGuild, decodeMember, decodeMessageItem, decodeRole, decodeUser,
  type DecodeContext, type EventData,
} from './decode.js'
import { MessageEncoder, type EncoderHost } from './encode.js'
import { ChannelType, parseChannel, privateChannel, satoriChannelTypeToKook } from './ids.js'
import { createInternal, type KookInternal } from './internal.js'
import type { MediaStore } from './media.js'
import {
  MessageType,
  type KookChannel,
  type KookEvent,
  type KookGuild,
  type KookListData,
  type KookMessageExtra,
  type KookMessageItem,
  type KookRole,
  type KookSystemExtra,
  type KookUser,
  type KookUserChat,
} from './types.js'

/** Satori's Status, which the SDK exports as a type only */
export const Status = {
  OFFLINE: 0,
  ONLINE: 1,
  CONNECT: 2,
  DISCONNECT: 3,
  RECONNECT: 4,
} as const satisfies Record<string, Universal.Status>

export interface BotOptions {
  media?: MediaStore
}

/** Derives a deterministic temporary ID before `GET /api/v3/user/me` returns the real bot user ID */
export function fallbackSelfId(token: string): string {
  const parts = token.split('/')
  if (parts.length >= 2) {
    try {
      const decoded = Buffer.from(parts[1], 'base64').toString('utf8').trim()
      if (/^\d+$/.test(decoded)) return decoded
    } catch {
      // Fall back to token hash below
    }
  }
  return createHash('sha256').update(token).digest('hex').slice(0, 12)
}

/** One KOOK bot per token: guilds, text/voice/category channels, and direct messages */
export class KookBot implements Bot, EncoderHost {
  readonly platform = 'kook'
  selfId: string
  sid: string
  status: Universal.Status = Status.CONNECT
  readonly features: readonly Feature[] = ['message.markdown', 'message.button', 'message.card', 'message.proactive']
  user: NeutralResource
  readonly internal: KookInternal
  readonly buttons = new CommandButtons()
  loggedIn = false

  private sn = 0
  private readonly channelGuilds = new Map<string, string>()
  private readonly userChatCodes = new Map<string, string>()
  private readonly chatCodeUsers = new Map<string, string>()
  private readonly guildOwners = new Map<string, string>()
  private readonly guildRoles = new Map<string, Map<number, KookRole>>()

  constructor(
    readonly ctx: Context,
    readonly api: KookApi,
    readonly http: Http,
    private readonly token: string,
    private readonly options: BotOptions = {},
  ) {
    this.selfId = fallbackSelfId(token)
    this.sid = `${this.platform}:${this.selfId}`
    this.user = { id: this.selfId, name: this.selfId, is_bot: true }
    this.internal = createInternal(api)
  }

  get decodeContext(): DecodeContext {
    return {
      selfId: this.selfId,
      token: this.token,
      media: this.options.media,
      channelGuilds: this.channelGuilds,
      chatCodeUsers: this.chatCodeUsers,
    }
  }

  warn(message: string) {
    this.ctx.logger('kook').warn(message)
  }

  setStatus(status: Universal.Status) {
    if (this.status === status) return
    this.status = status
    this.ctx.parallel('bot/status', this).catch(e => this.warn(String(e)))
  }

  /** Fetches bot identity via `GET /api/v3/user/me` without mutating `selfId`/`sid` */
  fetchMe(signal?: AbortSignal): Promise<KookUser> {
    return this.api.get<KookUser>('/user/me', undefined, signal)
  }

  /** Applies fetched bot identity to `selfId`, `sid`, `user`, and `loggedIn` */
  applyMe(me: KookUser): KookUser {
    this.selfId = String(me.id)
    this.sid = `${this.platform}:${this.selfId}`
    this.user = { ...decodeUser(me), id: this.selfId, is_bot: true }
    this.loggedIn = true
    return me
  }

  /** Identifies the bot via `GET /api/v3/user/me`; throws on invalid token */
  async login(signal?: AbortSignal): Promise<KookUser> {
    return this.applyMe(await this.fetchMe(signal))
  }

  event(data: EventData): NeutralEvent {
    return {
      sn: ++this.sn,
      self_id: this.selfId,
      platform: this.platform,
      timestamp: Date.now(),
      login: { sn: 1, user: this.user, platform: this.platform, status: this.status },
      referrer: undefined,
      ...data,
    } as NeutralEvent
  }

  private async dispatch(events: EventData[]) {
    for (const data of events) await this.ctx.bots.dispatch(this, this.event(data))
  }

  /** Handles one decoded KOOK Gateway event (`s = 0`) */
  async handle(event: KookEvent) {
    this.learnMappings(event)

    const rawType = event.type === MessageType.SYSTEM
      ? `kook/${String((event.extra as KookSystemExtra | undefined)?.type ?? 'system').replace(/_/g, '-')}`
      : event.channel_type === 'PERSON'
        ? 'kook/direct-message'
        : 'kook/message'

    await this.dispatch([{ type: 'internal', _type: rawType, _data: event }])

    if (event.type === MessageType.SYSTEM) {
      const sys = event.extra as KookSystemExtra | undefined
      if (sys?.type === 'message_btn_click') {
        await this.onButtonClick(event, sys.body ?? {})
        return
      }
    }

    const decoded = await decodeEvent(event, this.decodeContext)
    if (decoded) await this.dispatch([decoded])
  }

  private learnMappings(event: KookEvent) {
    if (event.type !== MessageType.SYSTEM) {
      const extra = event.extra as KookMessageExtra | undefined
      if (event.channel_type === 'GROUP' && extra?.guild_id) {
        this.channelGuilds.set(String(event.target_id), String(extra.guild_id))
      } else if (event.channel_type === 'PERSON' && extra?.code) {
        const peerId = event.author_id === this.selfId ? event.target_id : event.author_id
        if (peerId) this.rememberChatCode(String(peerId), String(extra.code))
      }
      return
    }
    const sys = event.extra as KookSystemExtra | undefined
    const body = sys?.body ?? {}
    if ((sys?.type === 'added_channel' || sys?.type === 'updated_channel') && body.id) {
      const guildId = String(body.guild_id || event.target_id)
      if (guildId) this.channelGuilds.set(String(body.id), guildId)
    } else if (sys?.type === 'deleted_channel' && body.id) {
      this.channelGuilds.delete(String(body.id))
    } else if (body.chat_code) {
      const peerId = body.author_id && body.author_id !== this.selfId
        ? String(body.author_id)
        : body.target_id && body.target_id !== this.selfId
          ? String(body.target_id)
          : body.user_id && body.user_id !== this.selfId
            ? String(body.user_id)
            : undefined
      if (peerId) this.rememberChatCode(peerId, String(body.chat_code))
    }
  }

  private rememberChatCode(userId: string, chatCode: string) {
    this.userChatCodes.set(userId, chatCode)
    this.chatCodeUsers.set(chatCode, userId)
  }

  private async ensureChatCode(userId: string): Promise<string> {
    const cached = this.userChatCodes.get(userId)
    if (cached) return cached
    const chat = await this.api.post<KookUserChat>('/user-chat/create', { target_id: userId })
    if (chat?.code) this.rememberChatCode(userId, chat.code)
    return chat.code
  }

  private async onButtonClick(event: KookEvent, body: Record<string, any>) {
    const decoded = await decodeEvent(event, this.decodeContext)
    if (!decoded) return
    const value = String(body.value ?? '')
    if (!this.buttons.isCommand(value)) {
      await this.dispatch([decoded])
      return
    }
    const text = this.buttons.decode(value)
    if (text === undefined) {
      this.warn(`指令按钮已过期或未知: ${value}`)
      return
    }
    await this.dispatch([{
      type: 'message-created',
      channel: decoded.channel,
      guild: decoded.guild,
      user: decoded.user,
      member: decoded.member,
      message: { id: decoded.message?.id ?? String(event.msg_id), content: h.escape(text), created_at: decoded.timestamp },
      timestamp: decoded.timestamp,
    }])
  }

  dispose() {
    this.channelGuilds.clear()
    this.userChatCodes.clear()
    this.chatCodeUsers.clear()
    this.guildOwners.clear()
    this.guildRoles.clear()
  }

  // --- Messaging ---

  async sendMessage(channelId: string, content: h.Fragment, options: SendOptions = {}): Promise<NeutralResource[]> {
    const elements = h.normalize(content)
    if (options.quote) elements.unshift(h('quote', { id: options.quote }))
    const outgoing = await this.ctx.bots.beforeSend(this, channelId, elements, options)
    if (!outgoing.length) return []
    return new MessageEncoder(this, channelId).send(outgoing)
  }

  sendPrivateMessage(userId: string, content: h.Fragment, options?: SendOptions): Promise<NeutralResource[]> {
    return this.sendMessage(privateChannel(userId), content, options)
  }

  async getMessage(channelId: string, messageId: string): Promise<NeutralResource> {
    const target = parseChannel(channelId)
    if (target.isDirect) {
      const chat_code = await this.ensureChatCode(target.targetId)
      const item = await this.api.get<KookMessageItem>('/direct-message/view', { chat_code, msg_id: messageId })
      return decodeMessageItem(item, this.decodeContext, { id: channelId, type: ChannelType.DIRECT })
    }
    const item = await this.api.get<KookMessageItem>('/message/view', { msg_id: messageId })
    return decodeMessageItem(item, this.decodeContext, { id: channelId, type: ChannelType.TEXT })
  }

  async editMessage(channelId: string, messageId: string, content: h.Fragment): Promise<void> {
    const target = parseChannel(channelId)
    const elements = h.normalize(content)
    const payload = await new MessageEncoder(this, channelId).renderEdit(elements)
    const endpoint = target.isDirect ? '/direct-message/update' : '/message/update'
    await this.api.post(endpoint, {
      msg_id: messageId,
      content: payload.content,
      quote: payload.quote,
    })
  }

  async deleteMessage(channelId: string, messageId: string): Promise<void> {
    const target = parseChannel(channelId)
    const endpoint = target.isDirect ? '/direct-message/delete' : '/message/delete'
    await this.api.post(endpoint, { msg_id: messageId })
  }

  async getMessageList(
    channelId: string,
    next?: string,
    direction?: string,
    limit?: number,
    order?: 'asc' | 'desc',
  ): Promise<NeutralList> {
    const target = parseChannel(channelId)
    const flag = direction === 'after' ? 'after' : direction === 'around' ? 'around' : 'before'
    const page_size = limit ?? 50
    let res: { items: KookMessageItem[] }
    if (target.isDirect) {
      res = await this.api.get<{ items: KookMessageItem[] }>('/direct-message/list', {
        target_id: target.targetId,
        chat_code: this.userChatCodes.get(target.targetId),
        msg_id: next,
        flag: next ? flag : undefined,
        page_size,
      })
    } else {
      res = await this.api.get<{ items: KookMessageItem[] }>('/message/list', {
        target_id: target.targetId,
        msg_id: next,
        flag: next ? flag : undefined,
        page_size,
      })
    }
    const items = res?.items ?? []
    const channel = { id: channelId, type: target.isDirect ? ChannelType.DIRECT : ChannelType.TEXT }
    const decoded = await Promise.all(items.map(item => decodeMessageItem(item, this.decodeContext, channel)))
    const ordered = order === 'desc' ? decoded.slice().reverse() : decoded
    const nextCursor = items.length >= page_size
      ? String(flag === 'after' ? items[items.length - 1].id : items[0].id)
      : undefined
    return { data: ordered, ...nextCursor ? { next: nextCursor } : {} }
  }

  // --- Users & Direct Channels ---

  async getUser(userId: string): Promise<NeutralResource> {
    const user = await this.api.get<KookUser>('/user/view', { user_id: userId })
    return decodeUser(user)
  }

  async createDirectChannel(userId: string): Promise<NeutralResource> {
    const chat = await this.api.post<KookUserChat>('/user-chat/create', { target_id: userId })
    if (chat?.code) this.rememberChatCode(userId, chat.code)
    const name = chat?.target_info?.nickname || chat?.target_info?.username
    return {
      id: privateChannel(userId),
      type: ChannelType.DIRECT,
      ...name ? { name } : {},
    }
  }

  // --- Guilds ---

  async getGuild(guildId: string): Promise<NeutralResource> {
    const guild = await this.api.get<KookGuild>('/guild/view', { guild_id: guildId })
    if (guild.user_id) this.guildOwners.set(String(guild.id), String(guild.user_id))
    if (guild.roles?.length) {
      this.guildRoles.set(String(guild.id), new Map(guild.roles.map(r => [r.role_id, r])))
    }
    for (const ch of guild.channels ?? []) {
      this.channelGuilds.set(String(ch.id), String(guild.id))
    }
    return decodeGuild(guild)
  }

  async getGuildList(next?: string): Promise<NeutralList> {
    const page = next ? Number(next) : 1
    const res = await this.api.get<KookListData<KookGuild>>('/guild/list', { page })
    for (const g of res.items ?? []) {
      if (g.user_id) this.guildOwners.set(String(g.id), String(g.user_id))
    }
    return pagedList(res, decodeGuild)
  }

  // --- Channels ---

  async getChannel(channelId: string): Promise<NeutralResource> {
    const target = parseChannel(channelId)
    if (target.isDirect) {
      const user = await this.api.get<KookUser>('/user/view', { user_id: target.targetId })
      return { id: channelId, type: ChannelType.DIRECT, name: user.nickname || user.username }
    }
    const ch = await this.api.get<KookChannel>('/channel/view', { target_id: target.targetId })
    if (ch.guild_id) this.channelGuilds.set(String(ch.id), String(ch.guild_id))
    return decodeChannel(ch)
  }

  async getChannelList(guildId: string, next?: string): Promise<NeutralList> {
    const page = next ? Number(next) : 1
    const res = await this.api.get<KookListData<KookChannel>>('/channel/list', { guild_id: guildId, page })
    for (const ch of res.items ?? []) {
      this.channelGuilds.set(String(ch.id), guildId)
    }
    return pagedList(res, decodeChannel)
  }

  async createChannel(guildId: string, data: NeutralResource): Promise<NeutralResource> {
    const kind = satoriChannelTypeToKook(data.type)
    const ch = await this.api.post<KookChannel>('/channel/create', {
      guild_id: guildId,
      name: String(data.name ?? 'new-channel'),
      parent_id: data.parent_id ? String(data.parent_id) : undefined,
      ...kind,
    })
    this.channelGuilds.set(String(ch.id), guildId)
    return decodeChannel(ch)
  }

  async updateChannel(channelId: string, data: NeutralResource): Promise<void> {
    const target = parseChannel(channelId)
    if (target.isDirect) return
    await this.api.post('/channel/update', {
      channel_id: target.targetId,
      name: data.name !== undefined ? String(data.name) : undefined,
      parent_id: data.parent_id !== undefined ? String(data.parent_id) : undefined,
      topic: data.topic !== undefined ? String(data.topic) : undefined,
    })
  }

  async deleteChannel(channelId: string): Promise<void> {
    const target = parseChannel(channelId)
    if (target.isDirect) {
      const chatCode = this.userChatCodes.get(target.targetId)
      if (chatCode) {
        await this.api.post('/user-chat/delete', { chat_code: chatCode })
        this.userChatCodes.delete(target.targetId)
        this.chatCodeUsers.delete(chatCode)
      }
      return
    }
    await this.api.post('/channel/delete', { channel_id: target.targetId })
    this.channelGuilds.delete(target.targetId)
  }

  // --- Guild Members & Roles ---

  async getGuildMember(guildId: string, userId: string): Promise<NeutralResource> {
    const user = await this.api.get<KookUser>('/user/view', { user_id: userId, guild_id: guildId })
    return decodeMember(user, this.guildOwners.get(guildId), this.guildRoles.get(guildId))
  }

  async getGuildMemberList(guildId: string, next?: string): Promise<NeutralList> {
    const page = next ? Number(next) : 1
    const res = await this.api.get<KookListData<KookUser>>('/guild/user-list', { guild_id: guildId, page })
    const owner = this.guildOwners.get(guildId)
    const roles = this.guildRoles.get(guildId)
    return pagedList(res, u => decodeMember(u, owner, roles))
  }

  async kickGuildMember(guildId: string, userId: string): Promise<void> {
    await this.api.post('/guild/kickout', { guild_id: guildId, target_id: userId })
  }

  async getGuildRoleList(guildId: string, next?: string): Promise<NeutralList> {
    const page = next ? Number(next) : 1
    const res = await this.api.get<KookListData<KookRole>>('/guild-role/list', { guild_id: guildId, page })
    const existing = this.guildRoles.get(guildId) ?? new Map<number, KookRole>()
    for (const r of res.items ?? []) existing.set(r.role_id, r)
    this.guildRoles.set(guildId, existing)
    return pagedList(res, decodeRole)
  }

  async setGuildMemberRole(guildId: string, userId: string, roleId: string): Promise<void> {
    await this.api.post('/guild-role/grant', { guild_id: guildId, user_id: userId, role_id: Number(roleId) })
  }

  async unsetGuildMemberRole(guildId: string, userId: string, roleId: string): Promise<void> {
    await this.api.post('/guild-role/revoke', { guild_id: guildId, user_id: userId, role_id: Number(roleId) })
  }

  // --- Reactions ---

  async createReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
    const target = parseChannel(channelId)
    const endpoint = target.isDirect ? '/direct-message/add-reaction' : '/message/add-reaction'
    await this.api.post(endpoint, { msg_id: messageId, emoji })
  }

  async deleteReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
    const target = parseChannel(channelId)
    const endpoint = target.isDirect ? '/direct-message/delete-reaction' : '/message/delete-reaction'
    await this.api.post(endpoint, { msg_id: messageId, emoji })
  }

  async getReactionList(channelId: string, messageId: string, emoji: string): Promise<NeutralList> {
    const target = parseChannel(channelId)
    const endpoint = target.isDirect ? '/direct-message/reaction-list' : '/message/reaction-list'
    const res = await this.api.get<KookUser[] | { items?: KookUser[] }>(endpoint, { msg_id: messageId, emoji })
    const users = Array.isArray(res) ? res : (res?.items ?? [])
    return { data: users.map(decodeUser) }
  }
}

function pagedList<T>(res: KookListData<T>, map: (item: T) => NeutralResource): NeutralList {
  const data = (res?.items ?? []).map(map)
  const meta = res?.meta
  const next = meta && meta.page < meta.page_total ? String(meta.page + 1) : undefined
  return { data, ...next ? { next } : {} }
}
