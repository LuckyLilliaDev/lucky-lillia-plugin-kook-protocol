import type { KookApi, RequestOptions } from './api.js'
import type {
  KookAssetResult,
  KookChannel,
  KookCreateMessageResult,
  KookGatewayIndex,
  KookGuild,
  KookListData,
  KookMessageItem,
  KookRole,
  KookUser,
  KookUserChat,
} from './types.js'

type Method = (...args: any[]) => Promise<any>

export interface KookGuildInternal {
  list(params?: { page?: number; page_size?: number; sort?: string }): Promise<KookListData<KookGuild>>
  view(params: { guild_id: string }): Promise<KookGuild>
  userList(params: { guild_id: string; channel_id?: string; search?: string; role_id?: number; mobile_verified?: number; active_time?: number; joined_at?: number; page?: number; page_size?: number }): Promise<KookListData<KookUser>>
  nickname(data: { guild_id: string; nickname?: string; user_id?: string }): Promise<void>
  leave(data: { guild_id: string }): Promise<void>
  kickout(data: { guild_id: string; target_id: string }): Promise<void>
}

export interface KookGuildRoleInternal {
  list(params: { guild_id: string; page?: number; page_size?: number }): Promise<KookListData<KookRole>>
  create(data: { guild_id: string; name?: string }): Promise<KookRole>
  update(data: { guild_id: string; role_id: number; name?: string; color?: number; hoist?: number; mentionable?: number; permissions?: number }): Promise<KookRole>
  delete(data: { guild_id: string; role_id: number }): Promise<void>
  grant(data: { guild_id: string; user_id: string; role_id: number }): Promise<{ user_id: string; guild_id: string; roles: number[] }>
  revoke(data: { guild_id: string; user_id: string; role_id: number }): Promise<{ user_id: string; guild_id: string; roles: number[] }>
}

export interface KookChannelInternal {
  list(params: { guild_id: string; page?: number; page_size?: number; type?: number }): Promise<KookListData<KookChannel>>
  view(params: { target_id: string; need_children?: boolean }): Promise<KookChannel>
  create(data: { guild_id: string; name: string; parent_id?: string; type?: number; limit_amount?: number; voice_quality?: string; is_category?: number }): Promise<KookChannel>
  update(data: { channel_id: string; name?: string; level?: number; parent_id?: string; topic?: string; slow_mode?: number; limit_amount?: number; voice_quality?: string; password?: string }): Promise<KookChannel>
  delete(data: { channel_id: string }): Promise<void>
}

export interface KookMessageInternal {
  list(params: { target_id: string; msg_id?: string; pin?: number; flag?: 'before' | 'around' | 'after'; page_size?: number }): Promise<{ items: KookMessageItem[] }>
  view(params: { msg_id: string }): Promise<KookMessageItem>
  create(data: { type?: number; target_id: string; content: string; quote?: string; nonce?: string; temp_target_id?: string }): Promise<KookCreateMessageResult>
  update(data: { msg_id: string; content: string; quote?: string; temp_target_id?: string }): Promise<void>
  delete(data: { msg_id: string }): Promise<void>
  reactionList(params: { msg_id: string; emoji: string }): Promise<KookUser[]>
  addReaction(data: { msg_id: string; emoji: string }): Promise<void>
  deleteReaction(data: { msg_id: string; emoji: string; user_id?: string }): Promise<void>
}

export interface KookDirectMessageInternal {
  list(params: { chat_code?: string; target_id?: string; msg_id?: string; flag?: 'before' | 'around' | 'after'; page?: number; page_size?: number }): Promise<{ items: KookMessageItem[] }>
  view(params: { chat_code: string; msg_id: string }): Promise<KookMessageItem>
  create(data: { type?: number; target_id?: string; chat_code?: string; content: string; quote?: string; nonce?: string }): Promise<KookCreateMessageResult>
  update(data: { msg_id: string; content: string; quote?: string }): Promise<void>
  delete(data: { msg_id: string }): Promise<void>
  reactionList(params: { msg_id: string; emoji: string }): Promise<KookUser[]>
  addReaction(data: { msg_id: string; emoji: string }): Promise<void>
  deleteReaction(data: { msg_id: string; emoji: string; user_id?: string }): Promise<void>
}

export interface KookUserChatInternal {
  list(params?: { page?: number; page_size?: number }): Promise<KookListData<KookUserChat>>
  view(params: { chat_code: string }): Promise<KookUserChat>
  create(data: { target_id: string }): Promise<KookUserChat>
  delete(data: { chat_code: string }): Promise<void>
}

export interface KookUserInternal {
  me(): Promise<KookUser>
  view(params: { user_id: string; guild_id?: string }): Promise<KookUser>
  offline(): Promise<void>
}

export interface KookAssetInternal {
  create(data: FormData): Promise<KookAssetResult>
}

export interface KookGatewayInternal {
  index(params?: { compress?: 0 | 1 }): Promise<KookGatewayIndex>
}

/**
 * Typed KOOK API v3 helper exposed on `bot.internal`.
 * Own-property grouped namespaces also work directly with Satori `/v1/internal/<group>/<method>`.
 */
export type KookInternal = Record<string, Method> & {
  get<T = any>(path: string, params?: Record<string, string | number | boolean | undefined>): Promise<T>
  post<T = any>(path: string, data?: Record<string, unknown> | FormData): Promise<T>
  request<T = any>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, options?: RequestOptions): Promise<T>
  readonly guild: Readonly<KookGuildInternal>
  readonly guildRole: Readonly<KookGuildRoleInternal>
  readonly channel: Readonly<KookChannelInternal>
  readonly message: Readonly<KookMessageInternal>
  readonly directMessage: Readonly<KookDirectMessageInternal>
  readonly userChat: Readonly<KookUserChatInternal>
  readonly user: Readonly<KookUserInternal>
  readonly asset: Readonly<KookAssetInternal>
  readonly gateway: Readonly<KookGatewayInternal>
}

export function createInternal(api: KookApi): KookInternal {
  const guild = Object.freeze<KookGuildInternal>({
    list: params => api.get('/guild/list', params),
    view: params => api.get('/guild/view', params),
    userList: params => api.get('/guild/user-list', params),
    nickname: data => api.post('/guild/nickname', data),
    leave: data => api.post('/guild/leave', data),
    kickout: data => api.post('/guild/kickout', data),
  })

  const guildRole = Object.freeze<KookGuildRoleInternal>({
    list: params => api.get('/guild-role/list', params),
    create: data => api.post('/guild-role/create', data),
    update: data => api.post('/guild-role/update', data),
    delete: data => api.post('/guild-role/delete', data),
    grant: data => api.post('/guild-role/grant', data),
    revoke: data => api.post('/guild-role/revoke', data),
  })

  const channel = Object.freeze<KookChannelInternal>({
    list: params => api.get('/channel/list', params),
    view: params => api.get('/channel/view', params),
    create: data => api.post('/channel/create', data),
    update: data => api.post('/channel/update', data),
    delete: data => api.post('/channel/delete', data),
  })

  const message = Object.freeze<KookMessageInternal>({
    list: params => api.get('/message/list', params),
    view: params => api.get('/message/view', params),
    create: data => api.post('/message/create', data),
    update: data => api.post('/message/update', data),
    delete: data => api.post('/message/delete', data),
    reactionList: params => api.get('/message/reaction-list', params),
    addReaction: data => api.post('/message/add-reaction', data),
    deleteReaction: data => api.post('/message/delete-reaction', data),
  })

  const directMessage = Object.freeze<KookDirectMessageInternal>({
    list: params => api.get('/direct-message/list', params),
    view: params => api.get('/direct-message/view', params),
    create: data => api.post('/direct-message/create', data),
    update: data => api.post('/direct-message/update', data),
    delete: data => api.post('/direct-message/delete', data),
    reactionList: params => api.get('/direct-message/reaction-list', params),
    addReaction: data => api.post('/direct-message/add-reaction', data),
    deleteReaction: data => api.post('/direct-message/delete-reaction', data),
  })

  const userChat = Object.freeze<KookUserChatInternal>({
    list: params => api.get('/user-chat/list', params),
    view: params => api.get('/user-chat/view', params),
    create: data => api.post('/user-chat/create', data),
    delete: data => api.post('/user-chat/delete', data),
  })

  const user = Object.freeze<KookUserInternal>({
    me: () => api.get('/user/me'),
    view: params => api.get('/user/view', params),
    offline: () => api.post('/user/offline', {}),
  })

  const asset = Object.freeze<KookAssetInternal>({
    create: data => api.post('/asset/create', data),
  })

  const gateway = Object.freeze<KookGatewayInternal>({
    index: params => api.get('/gateway/index', params),
  })

  return {
    get: <T = any>(path: string, params?: Record<string, string | number | boolean | undefined>) => api.get<T>(path, params),
    post: <T = any>(path: string, data?: Record<string, unknown> | FormData) => api.post<T>(path, data),
    request: <T = any>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, options?: RequestOptions) => api.request<T>(method, path, options),
    guild,
    guildRole,
    channel,
    message,
    directMessage,
    userChat,
    user,
    asset,
    gateway,
  } as unknown as KookInternal
}
