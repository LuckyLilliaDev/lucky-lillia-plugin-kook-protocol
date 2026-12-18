# KOOK 协议

用 Bot Token 把 KOOK（原开黑啦）机器人接入 LuckyLillia。它注册为中立层的 Bot（平台 `kook`），通过官方 WebSocket Gateway v3 实时收发事件，无需公网 IP 或域名，零运行时外部依赖：

- 插件的指令、`bot/message` 中间件不用改就能在 KOOK 的服务器频道和私聊里使用；
- Satori 适配器会把它作为一个 `kook` login 提供给外部客户端。

## 开始使用

1. 前往 [KOOK 开发者中心](https://developer.kookapp.cn/app/index) 创建应用，在左侧「机器人」页面开启 **WebSocket** 连接模式并复制 **Bot Token**（形如 `1/MTIzNDU=/...`）。
2. 在应用页面生成邀请链接，将机器人邀请进目标 KOOK 服务器。
3. 在 LuckyLillia WebUI 的「KOOK」或「插件」页面填入 Bot Token，点击「测试连接」确认无误后保存。

一个插件条目对应一个机器人；要接多个机器人就添加多个条目。

> 提示：KOOK 未完成个人实名认证的开发者账号有机器人数量与每日消息配额限制，建议在开发者中心完成认证。

## 连接方式与可靠性

- 使用官方 **WebSocket Gateway v3**（`GET /api/v3/gateway/index?compress=1`，支持内置 `node:zlib` 解压与关闭压缩回退）。
- 30 秒心跳（`PING`/`PONG`），6 秒超时自动断开重连，自动维护 `sn` 序号并在断线时发起 `resume=1` 会话恢复；收到服务端 `RECONNECT` 信令时清空状态重新建连。
- 使用顺序队列串行分发事件，跳过机器人启动前超过 5 分钟的离线积压消息（按钮点击交互事件保留不丢弃）。
- 自动适配内置「代理」插件（HTTP API 与 WebSocket 网关均自动读取全局代理配置）。

## ID 约定

Bot 方法和 Session 使用同一套 ID，原样传回即可：

| 对象 | ID |
|---|---|
| 私聊会话 | `private:<用户 ID>`（`channel.type = 1`） |
| 服务器文字/语音/分组频道 | `<频道 ID>`（`type = 0 / 3 / 2`） |
| 服务器（Guild） | `<服务器 ID>` |
| 消息 | KOOK 的 `msg_id`（UUID） |

## 消息与事件

**发送**：
- 文本与富文本格式（粗体、斜体、下划线、删除线、剧透、行内代码、代码块、链接、引用块、`@` 提及、`#` 频道提及）以 **KMarkdown**（`type=9`）发送，超长文本按行拆分。
- 图片、视频、音频、文件自动上传至 `/api/v3/asset/create` 并按原生媒体类型（`type=2/3/8/4`）发送；复用已收到的 KOOK 资源链接时免重复上传。
- `<button>` / `<button-group>` 和 `<card>` 编码为 **CardMessage**（`type=10`）发送：`link` 为外链跳转按钮，`action` 为回调按钮（点击产生 `interaction/button`），默认指令按钮点击后以点击者身份触发对应指令。
- 支持 `quote` 引用回复与 `<message>` 批量/转发拆分。

**接收**：
- 解码纯文本、KMarkdown（包括 `(met)<selfId>(met)` 转为 `<at id="<selfId>"/>` 并置于 `<quote>` 之后，确保指令匹配生效）、CardMessage 以及图片/视频/音频/文件附件。
- 收到的媒体资源可按配置下载到本地缓存目录（以 `file://` 地址提供），关闭或超出上限时保留清理后的安全链接。

**事件**：`message-created`、`message-updated`、`message-deleted`、`reaction-added`、`reaction-removed`、`guild-member-added`、`guild-member-removed`、`guild-member-updated`、`channel-added`、`channel-updated`、`channel-deleted`、`interaction/button`，以及原始 `internal`（`_type: 'kook/<事件类型>'`）。

## Satori 方法

`sendMessage`、`sendPrivateMessage`、`getMessage`、`editMessage`、`deleteMessage`、`getMessageList`、`getUser`、`getGuild`、`getGuildList`、`getChannel`、`getChannelList`、`createChannel`、`updateChannel`、`deleteChannel`、`createDirectChannel`、`getGuildMember`、`getGuildMemberList`、`kickGuildMember`、`getGuildRoleList`、`setGuildMemberRole`、`unsetGuildMemberRole`、`createReaction`、`deleteReaction`、`getReactionList`。

### `bot.internal`

`bot.internal` 按 KOOK API v3 模块分组提供强类型接口（同时兼容 Satori `/v1/internal/<group>/<method>` 透传）：

```ts
import { internalOf } from '@luckylillia-dev/plugin-sdk'
import type {} from '@luckylillia-dev/plugin-kook-protocol'

const kook = internalOf(session.bot, 'kook')
const guilds = await kook?.guild.list()
```

## 开发

```sh
npm install
npm run check
npm test
npm run build
```

## 许可

GPL-2.0
