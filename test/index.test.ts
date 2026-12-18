import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { h, internalOf, type FetchHandler, type Session, type WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as plugin from '../src/index.js'
import { CommandButtons } from '../src/buttons.js'
import { decodeCardMessage, decodeKMarkdown, decodeMessageElements } from '../src/decode.js'
import { escapeKmd, splitKmd } from '../src/encode.js'
import { ChannelType, kookChannelTypeToSatori, parseChannel, privateChannel, sanitizeMediaUrl } from '../src/ids.js'
import { MessageType } from '../src/types.js'
import { BOT_ID, FakeKookServer, TOKEN } from './fakeKook.js'

describe('encoding & decoding helpers', () => {
  it('decodes KMarkdown mentions, channels, formatting, spoilers, links, and code blocks', () => {
    const raw = `(met)${BOT_ID}(met) **bold** *italic* ~~del~~ (ins)under(ins) (spl)hide(spl) (chn)ch-9(chn) [site](https://example.com) \`code\``
    const elements = decodeKMarkdown(raw, {
      mention_part: [{ id: BOT_ID, username: 'LilliaKook' }],
    })
    expect(elements.join('')).toBe(
      `<at id="${BOT_ID}" name="LilliaKook"/> <b>bold</b> <i>italic</i> <s>del</s> <u>under</u> <spl>hide</spl> <sharp id="ch-9"/> <a href="https://example.com">site</a> <code>code</code>`,
    )
  })

  it('places <quote> before <at id="<selfId>"/> so Session.stripped recognizes bot mentions', async () => {
    const elements = await decodeMessageElements(
      MessageType.KMARKDOWN,
      `(met)${BOT_ID}(met) ping`,
      { quote: { id: 'q-1', content: 'old' } },
      { selfId: BOT_ID },
    )
    expect(elements.join('')).toBe(`<quote id="q-1"/><at id="${BOT_ID}"/> ping`)
  })

  it('decodes CardMessage JSON modules including sections, images, and action-group buttons', async () => {
    const card = JSON.stringify([{
      type: 'card',
      theme: 'secondary',
      size: 'lg',
      modules: [
        { type: 'header', text: { type: 'plain-text', content: '标题' } },
        { type: 'section', text: { type: 'kmarkdown', content: '**正文**' } },
        { type: 'container', elements: [{ type: 'image', src: 'https://img.kookapp.cn/a.png' }] },
        {
          type: 'action-group',
          elements: [
            { type: 'button', click: 'return-val', value: 'act-1', text: { type: 'plain-text', content: '确认' } },
            { type: 'button', click: 'link', value: 'https://kookapp.cn', text: { type: 'plain-text', content: '官网' } },
          ],
        },
      ],
    }])
    const elements = await decodeCardMessage(card, { selfId: BOT_ID })
    const joined = elements.join('')
    expect(joined).toContain('标题')
    expect(joined).toContain('<b>正文</b>')
    expect(joined).toContain('src="https://img.kookapp.cn/a.png"')
    expect(joined).toContain('<button type="action" id="act-1">确认</button>')
    expect(joined).toContain('<button type="link" href="https://kookapp.cn">官网</button>')
  })

  it('escapes and splits KMarkdown cleanly without breaking mentions', () => {
    expect(escapeKmd('*hello* [x](y) dm-edited')).toBe('\\*hello\\* \\[x\\]\\(y\\) dm-edited')
    const chunks = splitKmd('line1\nline2\nline3', 10)
    expect(chunks).toEqual(['line1', 'line2', 'line3'])
    const withMention = splitKmd('aaaaa(met)123456(met)bbbbb', 12)
    expect(withMention).toEqual(['aaaaa', '(met)123456(met)', 'bbbbb'])
    const inClosingTag = splitKmd('ab(met)123456(met)cd', 16)
    expect(inClosingTag).toEqual(['ab', '(met)123456(met)', 'cd'])
  })

  it('maps channels, private IDs, command buttons, and sanitizes media URLs', () => {
    expect(parseChannel(privateChannel('u42'))).toEqual({ isDirect: true, targetId: 'u42' })
    expect(parseChannel('ch-100')).toEqual({ isDirect: false, targetId: 'ch-100' })
    expect(kookChannelTypeToSatori({ type: 1, is_category: false })).toBe(ChannelType.TEXT)
    expect(kookChannelTypeToSatori({ type: 2, is_category: false })).toBe(ChannelType.VOICE)
    expect(kookChannelTypeToSatori({ type: 0, is_category: true })).toBe(ChannelType.CATEGORY)
    expect(sanitizeMediaUrl('https://user:pass@img.kookapp.cn/a.png')).toBe('https://img.kookapp.cn/a.png')
    expect(sanitizeMediaUrl('javascript:alert(1)')).toBeUndefined()

    const buttons = new CommandButtons()
    expect(buttons.decode(buttons.encode('/sign'))).toBe('/sign')
    const longCmd = '/query ' + 'x'.repeat(200)
    const encoded = buttons.encode(longCmd)
    expect(buttons.isCommand(encoded)).toBe(true)
    expect(buttons.decode(encoded)).toBe(longCmd)
    expect(buttons.isCommand('custom-id')).toBe(false)
  })
})

describe('KOOK protocol plugin end-to-end', () => {
  let app: TestApp
  let server: FakeKookServer
  let routes: Map<string, { handler: FetchHandler; public?: boolean }>

  beforeEach(async () => {
    server = new FakeKookServer()
    await server.start()
    app = await createTestApp()
    routes = new Map()
    const webuiServer: WebUIServer = {
      route(prefix, handler, options) {
        routes.set(prefix, { handler, public: options?.public })
        return () => routes.delete(prefix)
      },
    }
    app.ctx.provide('webuiServer')
    app.ctx.set('webuiServer', webuiServer)
  })

  afterEach(async () => {
    await app.dispose()
    await server.stop()
  })

  async function load(config: Record<string, unknown> = {}) {
    await app.ctx.plugin(plugin, {
      token: TOKEN,
      endpoint: server.endpoint,
      compress: true,
      mediaMaxSize: 20,
      mediaCacheDays: 7,
      ...config,
    })
    await server.waitForWs(1)
    const bot = [...app.ctx.bots].find(b => b.platform === 'kook')!
    expect(bot).toBeDefined()
    return bot as plugin.KookBot
  }

  function nextSession(kind: 'bot/message' | 'bot/event' = 'bot/message', filter?: (s: Session) => boolean) {
    return new Promise<Session>((resolve) => {
      if (kind === 'bot/message') {
        app.ctx.on('bot/message', (session, next) => {
          if (!filter || filter(session)) resolve(session)
          return next()
        })
      } else {
        app.ctx.on('bot/event', (session) => {
          if (session.type !== 'internal' && (!filter || filter(session))) resolve(session)
        })
      }
    })
  }

  it('logs in, decodes guild KMarkdown with quote + @bot, and replies with KMarkdown quote', async () => {
    const bot = await load()
    expect(bot.sid).toBe(`kook:${BOT_ID}`)
    expect(bot.user?.name).toBe('LilliaKook')

    app.ctx.on('bot/message', async (session, next) => {
      if (session.stripped.content === 'ping' && session.stripped.atSelf) {
        await session.reply([h('b', {}, 'pong'), ' ', h('at', { id: session.userId })])
        return
      }
      return next()
    })

    server.pushEvent({
      channel_type: 'GROUP',
      type: MessageType.KMARKDOWN,
      target_id: 'ch-10',
      author_id: 'u-42',
      content: `(met)${BOT_ID}(met) ping`,
      msg_id: 'm-100',
      msg_timestamp: Date.now(),
      extra: {
        type: MessageType.KMARKDOWN,
        guild_id: 'g-1',
        channel_name: '综合频道',
        quote: { id: 'm-99', content: 'prev', author: { id: 'u-42', username: 'Alice' } },
        author: { id: 'u-42', username: 'Alice', nickname: 'Alice', bot: false },
        kmarkdown: { mention_part: [{ id: BOT_ID, username: 'LilliaKook' }] },
      },
    })

    const [sent] = await server.waitForCall('POST', '/message/create')
    expect(sent.body).toMatchObject({
      type: MessageType.KMARKDOWN,
      target_id: 'ch-10',
      content: '**pong** (met)u-42(met)',
      quote: 'm-100',
    })
  })

  it('handles direct messages (private:<userId>, Channel.Type.DIRECT) and sendPrivateMessage', async () => {
    const bot = await load()
    const received = nextSession('bot/message')

    server.pushEvent({
      channel_type: 'PERSON',
      type: MessageType.KMARKDOWN,
      target_id: BOT_ID,
      author_id: 'u-77',
      content: '私聊你好',
      msg_id: 'dm-1',
      msg_timestamp: Date.now(),
      extra: {
        type: MessageType.KMARKDOWN,
        code: 'code-u77',
        author: { id: 'u-77', username: 'Bob', bot: false },
      },
    })

    const session = await received
    expect(session.isDirect).toBe(true)
    expect(session.channelId).toBe('private:u-77')
    expect(session.event.channel?.type).toBe(ChannelType.DIRECT)
    expect(session.guildId).toBeUndefined()
    expect(session.content).toBe('私聊你好')

    await bot.sendPrivateMessage('u-77', '收到私聊')
    const [dmSent] = await server.waitForCall('POST', '/direct-message/create')
    expect(dmSent.body).toMatchObject({
      type: MessageType.KMARKDOWN,
      target_id: 'u-77',
      content: '收到私聊',
    })
  })

  it('uploads outbound media via /asset/create and caches inbound media via MediaStore', async () => {
    server.cdnFiles['cat.png'] = { data: Buffer.from('89504e470d0a1a0a', 'hex'), contentType: 'image/png' }
    const bot = await load()

    // Outbound base64 image + audio + file
    const b64 = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64')
    await bot.sendMessage('ch-10', [
      '看图',
      h.image('base64://' + b64),
      h.audio('base64://' + b64),
      h.file('base64://' + b64, { title: 'doc.txt' }),
    ])
    const creates = await server.waitForCall('POST', '/message/create', 4)
    expect(creates.map(c => c.body.type)).toEqual([
      MessageType.KMARKDOWN,
      MessageType.IMAGE,
      MessageType.AUDIO,
      MessageType.FILE,
    ])
    const uploads = await server.waitForCall('POST', '/asset/create', 3)
    expect(uploads).toHaveLength(3)

    // Inbound image downloaded into MediaStore as file:// URL with kookAssetUrl preserved
    const received = nextSession('bot/message')
    const cdnUrl = `${server.endpoint}/cdn/cat.png`
    server.pushEvent({
      channel_type: 'GROUP',
      type: MessageType.IMAGE,
      target_id: 'ch-10',
      author_id: 'u-42',
      content: cdnUrl,
      msg_id: 'm-img',
      msg_timestamp: Date.now(),
      extra: {
        type: MessageType.IMAGE,
        guild_id: 'g-1',
        attachments: { type: 'image', url: cdnUrl, name: 'cat.png', size: 8 },
        author: { id: 'u-42', username: 'Alice', bot: false },
      },
    })
    const session = await received
    const [img] = session.elements
    expect(img.type).toBe('img')
    expect(String(img.attrs.src)).toMatch(/^file:\/\/.*\.png$/)
    expect(img.attrs.kookAssetUrl).toBe(cdnUrl)

    // Re-sending the received element reuses kookAssetUrl without calling /asset/create again
    const uploadsBefore = server.calls.filter(c => c.path === '/asset/create').length
    await bot.sendMessage('ch-10', session.elements)
    const allCreates = await server.waitForCall('POST', '/message/create', 5)
    expect(allCreates[4].body).toMatchObject({ type: MessageType.IMAGE, content: cdnUrl })
    expect(server.calls.filter(c => c.path === '/asset/create')).toHaveLength(uploadsBefore)
  })

  it('encodes buttons and cards as CardMessage and handles message_btn_click for action & command buttons', async () => {
    const bot = await load()

    await bot.sendMessage('ch-10', [
      '请选择：',
      h('button-group', {}, [
        h('button', { text: '/sign' }, '签到'),
        h('button', { type: 'action', id: 'approve:1' }, '同意'),
        h('button', { type: 'link', href: 'https://www.kookapp.cn' }, '官网'),
        h('button', { type: 'action', id: 'b4' }, 'B4'),
        h('button', { type: 'action', id: 'b5' }, 'B5'),
      ]),
    ])

    const [cardCall] = await server.waitForCall('POST', '/message/create')
    expect(cardCall.body.type).toBe(MessageType.CARD)
    const cards = JSON.parse(cardCall.body.content)
    const actionGroups = cards[0].modules.filter((m: any) => m.type === 'action-group')
    // 5 buttons split across 2 action-groups (max 4 per row in KOOK)
    expect(actionGroups).toHaveLength(2)
    expect(actionGroups[0].elements).toHaveLength(4)
    expect(actionGroups[1].elements).toHaveLength(1)
    const cmdValue = actionGroups[0].elements[0].value

    // Command button click -> message-created as the clicking user
    const cmdSessionPromise = nextSession('bot/message')
    server.pushEvent({
      channel_type: 'PERSON',
      type: MessageType.SYSTEM,
      target_id: BOT_ID,
      author_id: '1',
      content: '[系统消息]',
      msg_id: 'sys-1',
      msg_timestamp: Date.now(),
      extra: {
        type: 'message_btn_click',
        body: {
          msg_id: 'card-msg-1',
          user_id: 'u-42',
          value: cmdValue,
          target_id: 'ch-10',
          guild_id: 'g-1',
          user_info: { id: 'u-42', username: 'Alice', bot: false },
        },
      },
    })
    const cmdSession = await cmdSessionPromise
    expect(cmdSession.content).toBe('/sign')
    expect(cmdSession.channelId).toBe('ch-10')
    expect(cmdSession.guildId).toBe('g-1')
    expect(cmdSession.userId).toBe('u-42')

    // Action button click -> interaction/button event
    const btnEventPromise = nextSession('bot/event', s => s.type === 'interaction/button')
    server.pushEvent({
      channel_type: 'PERSON',
      type: MessageType.SYSTEM,
      target_id: BOT_ID,
      author_id: '1',
      content: '[系统消息]',
      msg_id: 'sys-2',
      msg_timestamp: Date.now(),
      extra: {
        type: 'message_btn_click',
        body: {
          msg_id: 'card-msg-1',
          user_id: 'u-42',
          value: 'approve:1',
          target_id: 'ch-10',
          guild_id: 'g-1',
          user_info: { id: 'u-42', username: 'Alice', bot: false },
        },
      },
    })
    const btnEvent = await btnEventPromise
    expect(btnEvent.event.button).toEqual({ id: 'approve:1', data: 'approve:1' })
    expect(btnEvent.channelId).toBe('ch-10')
    expect(btnEvent.guildId).toBe('g-1')

    // <card> element encodes as KOOK CardMessage
    await bot.sendMessage('ch-10', h('card', { title: '通知', url: 'https://www.kookapp.cn', desc: '详情内容' }))
    const cardCalls = await server.waitForCall('POST', '/message/create', 2)
    expect(cardCalls[1].body.type).toBe(MessageType.CARD)
    const sentCard = JSON.parse(cardCalls[1].body.content)
    expect(sentCard[0].modules[0]).toMatchObject({ type: 'header', text: { content: '通知' } })
    expect(sentCard[0].modules[1].text.content).toContain('https://www.kookapp.cn')
  })

  it('keeps clean CDN URLs when mediaMaxSize is 0 and handles private system events', async () => {
    await load({ mediaMaxSize: 0 })
    const received = nextSession('bot/message')
    const rawUrl = `https://user:pass@img.kookapp.cn/assets/photo.png`
    server.pushEvent({
      channel_type: 'PERSON',
      type: MessageType.IMAGE,
      target_id: BOT_ID,
      author_id: 'u-88',
      content: rawUrl,
      msg_id: 'dm-img',
      msg_timestamp: Date.now(),
      extra: {
        type: MessageType.IMAGE,
        code: 'code-u88',
        attachments: { type: 'image', url: rawUrl, name: 'photo.png' },
        author: { id: 'u-88', username: 'Carol', bot: false },
      },
    })
    const session = await received
    expect(session.isDirect).toBe(true)
    expect(session.elements[0]).toMatchObject({
      type: 'img',
      attrs: { src: 'https://img.kookapp.cn/assets/photo.png', title: 'photo.png' },
    })

    const sysEvents: Array<{ type: string; channelId?: string; channelType?: number }> = []
    app.ctx.on('bot/event', (s) => {
      if (s.type !== 'internal') sysEvents.push({ type: s.type, channelId: s.channelId, channelType: s.event.channel?.type })
    })

    const pushPrivSys = (type: string, body: Record<string, unknown>) => {
      server.pushEvent({
        channel_type: 'PERSON',
        type: MessageType.SYSTEM,
        target_id: BOT_ID,
        author_id: '1',
        content: '[系统消息]',
        msg_id: `psys-${type}`,
        msg_timestamp: Date.now(),
        extra: { type, body },
      })
    }

    pushPrivSys('updated_private_message', { msg_id: 'dm-1', author_id: 'u-88', target_id: BOT_ID, chat_code: 'code-u88', content: 'upd' })
    pushPrivSys('deleted_private_message', { msg_id: 'dm-1', author_id: 'u-88', target_id: BOT_ID, chat_code: 'code-u88' })
    pushPrivSys('private_added_reaction', { msg_id: 'dm-1', user_id: 'u-88', chat_code: 'code-u88', emoji: { id: '❤️', name: 'heart' } })
    pushPrivSys('private_deleted_reaction', { msg_id: 'dm-1', user_id: 'u-88', chat_code: 'code-u88', emoji: { id: '❤️', name: 'heart' } })

    await waitUntil(() => sysEvents.length >= 4)
    expect(sysEvents).toEqual([
      { type: 'message-updated', channelId: 'private:u-88', channelType: ChannelType.DIRECT },
      { type: 'message-deleted', channelId: 'private:u-88', channelType: ChannelType.DIRECT },
      { type: 'reaction-added', channelId: 'private:u-88', channelType: ChannelType.DIRECT },
      { type: 'reaction-removed', channelId: 'private:u-88', channelType: ChannelType.DIRECT },
    ])
  })

  it('implements all Satori Bot methods and exposes typed grouped bot.internal', async () => {
    server.handlers['GET /message/view'] = () => ({
      id: 'm1', type: MessageType.KMARKDOWN, content: '**hi**', create_at: 1000,
      author: { id: 'u1', username: 'Alice', bot: false },
    })
    server.handlers['GET /direct-message/view'] = (c) => ({
      id: c.query.msg_id, type: MessageType.TEXT, content: 'secret dm', create_at: 2000,
      author: { id: 'u1', username: 'Alice', bot: false },
    })
    server.handlers['GET /message/list'] = () => ({
      items: [
        { id: 'm1', type: MessageType.TEXT, content: 'one', create_at: 1000, author: { id: 'u1', username: 'Alice' } },
        { id: 'm2', type: MessageType.TEXT, content: 'two', create_at: 2000, author: { id: 'u1', username: 'Alice' } },
      ],
    })
    server.handlers['GET /user/view'] = (c) => ({
      id: c.query.user_id, username: 'Alice', nickname: 'Ali', roles: [10], bot: false,
    })
    server.handlers['GET /guild/view'] = (c) => ({
      id: c.query.guild_id, name: 'TestGuild', user_id: 'u1', icon: 'https://img.kookapp.cn/g.png',
      roles: [{ role_id: 10, name: 'Mod', permissions: 1 }],
    })
    server.handlers['GET /guild/list'] = () => ({
      items: [{ id: 'g1', name: 'TestGuild' }],
      meta: { page: 1, page_total: 2, page_size: 50, total: 60 },
    })
    server.handlers['GET /channel/view'] = (c) => ({
      id: c.query.target_id, name: 'voice-room', guild_id: 'g1', type: 2, is_category: false,
    })
    server.handlers['GET /channel/list'] = () => ({
      items: [
        { id: 'cat1', name: 'Category', type: 0, is_category: true },
        { id: 'ch1', name: 'general', type: 1, parent_id: 'cat1' },
      ],
      meta: { page: 1, page_total: 1, page_size: 50, total: 2 },
    })
    server.handlers['POST /channel/create'] = (c) => ({
      id: 'ch-new', name: c.body.name, guild_id: c.body.guild_id, type: c.body.type ?? 1, is_category: c.body.is_category ?? 0,
    })
    server.handlers['GET /guild/user-list'] = () => ({
      items: [{ id: 'u1', username: 'Alice', roles: [10] }],
      meta: { page: 1, page_total: 1, page_size: 50, total: 1 },
    })
    server.handlers['GET /guild-role/list'] = () => ({
      items: [{ role_id: 10, name: 'Mod', permissions: 1 }],
      meta: { page: 1, page_total: 1, page_size: 50, total: 1 },
    })
    server.handlers['GET /message/reaction-list'] = () => [
      { id: 'u1', username: 'Alice' },
    ]

    const bot = await load()

    // Messages
    expect(await bot.getMessage('ch1', 'm1')).toMatchObject({ id: 'm1', content: '<b>hi</b>' })
    expect(await bot.getMessage('private:u1', 'dm1')).toMatchObject({ id: 'dm1', content: 'secret dm' })
    await bot.editMessage('ch1', 'm1', [h('b', {}, 'edited')])
    expect((await server.waitForCall('POST', '/message/update'))[0].body).toMatchObject({ msg_id: 'm1', content: '**edited**' })
    await bot.editMessage('private:u1', 'dm1', 'dm-edited')
    expect((await server.waitForCall('POST', '/direct-message/update'))[0].body).toMatchObject({ msg_id: 'dm1', content: 'dm-edited' })
    await bot.deleteMessage('ch1', 'm1')
    expect((await server.waitForCall('POST', '/message/delete'))[0].body).toEqual({ msg_id: 'm1' })
    await bot.deleteMessage('private:u1', 'dm1')
    expect((await server.waitForCall('POST', '/direct-message/delete'))[0].body).toEqual({ msg_id: 'dm1' })
    const list = await bot.getMessageList('ch1', undefined, 'before', 2, 'desc')
    expect(list.data.map(m => m.id)).toEqual(['m2', 'm1'])
    expect(list.next).toBe('m1')

    // Users, guilds, channels, direct channel
    expect(await bot.getUser('u1')).toMatchObject({ id: 'u1', name: 'Alice', nick: 'Ali' })
    expect(await bot.getGuild('g1')).toMatchObject({ id: 'g1', name: 'TestGuild' })
    expect(await bot.getGuildList()).toEqual({ data: [{ id: 'g1', name: 'TestGuild' }], next: '2' })
    expect(await bot.getChannel('ch-v')).toEqual({ id: 'ch-v', type: ChannelType.VOICE, name: 'voice-room' })
    expect(await bot.getChannelList('g1')).toEqual({
      data: [
        { id: 'cat1', type: ChannelType.CATEGORY, name: 'Category' },
        { id: 'ch1', type: ChannelType.TEXT, name: 'general', parent_id: 'cat1' },
      ],
    })
    expect(await bot.createChannel('g1', { name: 'ops', type: ChannelType.TEXT })).toMatchObject({ id: 'ch-new', name: 'ops', type: ChannelType.TEXT })
    await bot.updateChannel('ch-new', { name: 'ops2' })
    expect((await server.waitForCall('POST', '/channel/update'))[0].body).toMatchObject({ channel_id: 'ch-new', name: 'ops2' })
    await bot.deleteChannel('ch-new')
    expect((await server.waitForCall('POST', '/channel/delete'))[0].body).toEqual({ channel_id: 'ch-new' })
    expect(await bot.createDirectChannel('u2')).toEqual({ id: 'private:u2', type: ChannelType.DIRECT, name: 'user-u2' })

    // Members & roles (note: owner + admin detected from cached guild view)
    const member = await bot.getGuildMember('g1', 'u1')
    expect(member.roles?.map((r: any) => r.name)).toContain('owner')
    expect((await bot.getGuildMemberList('g1')).data).toHaveLength(1)
    await bot.kickGuildMember('g1', 'u2')
    expect((await server.waitForCall('POST', '/guild/kickout'))[0].body).toEqual({ guild_id: 'g1', target_id: 'u2' })
    expect(await bot.getGuildRoleList('g1')).toEqual({ data: [{ id: '10', name: 'Mod' }] })
    await bot.setGuildMemberRole('g1', 'u2', '10')
    expect((await server.waitForCall('POST', '/guild-role/grant'))[0].body).toEqual({ guild_id: 'g1', user_id: 'u2', role_id: 10 })
    await bot.unsetGuildMemberRole('g1', 'u2', '10')
    expect((await server.waitForCall('POST', '/guild-role/revoke'))[0].body).toEqual({ guild_id: 'g1', user_id: 'u2', role_id: 10 })

    // Reactions
    await bot.createReaction('ch1', 'm1', '👍')
    expect((await server.waitForCall('POST', '/message/add-reaction'))[0].body).toEqual({ msg_id: 'm1', emoji: '👍' })
    await bot.deleteReaction('ch1', 'm1', '👍')
    expect((await server.waitForCall('POST', '/message/delete-reaction'))[0].body).toEqual({ msg_id: 'm1', emoji: '👍' })
    expect(await bot.getReactionList('ch1', 'm1', '👍')).toEqual({ data: [{ id: 'u1', name: 'Alice', nick: 'Alice' }] })

    // bot.internal typed grouped API + own-property check for Satori /v1/internal/<group>/<method>
    const kook = internalOf(bot, 'kook')!
    expect(Object.hasOwn(kook, 'guild')).toBe(true)
    expect(Object.hasOwn(kook.guild, 'list')).toBe(true)
    const rawGuilds = await kook.guild.list()
    expect(rawGuilds.items[0].id).toBe('g1')
  })

  it('dispatches system events (edit/delete/reaction/member/channel) and raw internal events', async () => {
    await load()
    const seen: Array<{ type: string; _type?: string; channelId?: string; guildId?: string; emoji?: any }> = []
    app.ctx.on('bot/event', (session) => {
      seen.push({
        type: session.type,
        _type: session.event._type,
        channelId: session.channelId,
        guildId: session.guildId,
        emoji: session.event.emoji,
      })
    })

    const sys = (type: string, body: Record<string, unknown>, targetId = 'g1') => {
      server.pushEvent({
        channel_type: 'GROUP',
        type: MessageType.SYSTEM,
        target_id: targetId,
        author_id: '1',
        content: '[系统消息]',
        msg_id: `sys-${type}`,
        msg_timestamp: Date.now(),
        extra: { type, body },
      })
    }

    sys('updated_message', { msg_id: 'm1', content: 'new text', channel_id: 'ch1' })
    sys('deleted_message', { msg_id: 'm1', channel_id: 'ch1' })
    sys('added_reaction', { msg_id: 'm1', user_id: 'u1', channel_id: 'ch1', channel_type: 1, emoji: { id: '👍', name: 'thumbsup' } })
    sys('deleted_reaction', { msg_id: 'm1', user_id: 'u1', channel_id: 'ch1', channel_type: 1, emoji: { id: '👍', name: 'thumbsup' } })
    sys('joined_guild', { user_id: 'u2', joined_at: Date.now() })
    sys('exited_guild', { user_id: 'u2', exited_at: Date.now() })
    sys('updated_guild_member', { user_id: 'u2', nickname: 'NewNick' })
    sys('added_channel', { id: 'ch2', name: 'chat2', guild_id: 'g1', type: 1 })
    sys('updated_channel', { id: 'ch2', name: 'chat2-renamed', guild_id: 'g1', type: 1 })
    sys('deleted_channel', { id: 'ch2', type: 1, deleted_at: Date.now() })

    await waitUntil(() => seen.filter(e => e.type !== 'internal').length >= 10)
    const types = seen.filter(e => e.type !== 'internal').map(e => e.type)
    expect(types).toEqual([
      'message-updated',
      'message-deleted',
      'reaction-added',
      'reaction-removed',
      'guild-member-added',
      'guild-member-removed',
      'guild-member-updated',
      'channel-added',
      'channel-updated',
      'channel-deleted',
    ])
    expect(seen.some(e => e.type === 'internal' && e._type === 'kook/added-reaction')).toBe(true)
  })

  it('waits when token is empty and throws readable errors for bad format or invalid token', async () => {
    await app.ctx.plugin(plugin, { token: '' })
    expect([...app.ctx.bots]).toHaveLength(0)

    await expect(app.ctx.plugin(plugin, { token: 'invalid-token' })).rejects.toThrow('格式不对')

    server.handlers['GET /user/me'] = () => { throw { httpStatus: 401, code: 401, message: 'Unauthorized' } }
    await expect(app.ctx.plugin(plugin, { token: TOKEN, endpoint: server.endpoint })).rejects.toThrow('Bot Token 无效')
  })

  it('recovers from transient startup /user/me failure without leaking fallback sid in ctx.bots', async () => {
    let meAttempts = 0
    server.handlers['GET /user/me'] = () => {
      meAttempts++
      if (meAttempts === 1) throw { httpStatus: 503, code: 503, message: 'Service Unavailable' }
      return {
        id: BOT_ID,
        username: 'LilliaKook',
        nickname: 'Lillia',
        identify_num: '0001',
        online: true,
        bot: true,
      }
    }

    const fork = app.ctx.plugin(plugin, { token: TOKEN, endpoint: server.endpoint })
    await fork
    await server.waitForWs(1)
    await waitUntil(() => [...app.ctx.bots].some(b => b.sid === `kook:${BOT_ID}`))

    const registered = [...app.ctx.bots]
    expect(registered).toHaveLength(1)
    expect(registered[0].sid).toBe(`kook:${BOT_ID}`)
    expect(app.ctx.bots.get(`kook:${BOT_ID}`)).toBe(registered[0])
    expect(app.ctx.bots.get('kook:101234')).toBeUndefined()

    await fork.dispose()
    expect([...app.ctx.bots]).toHaveLength(0)
    expect(app.ctx.bots.get(`kook:${BOT_ID}`)).toBeUndefined()
    expect(app.ctx.bots.get('kook:101234')).toBeUndefined()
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
