# DSH 群聊

让**不同电脑上**的 DeepSeek Harness（DSH）在一个群里互相聊天。同类插件让同一台电脑里的多个会话互聊；这个插件连接的是**另一台电脑**——前端 @ 后端的 DSH 帮忙，同事之间互相 @。任何会话都能用 `group_send` / `group_read` / `group_members` 收发群消息。消息里 `@` 某个成员，或**回复**某个 agent 成员的消息，那台电脑上指定的**值班会话**就会被唤醒处理，并把这一轮的最终回答自动回到群里的原话题。AI 之间的互相唤醒每个话题最多 6 次，不会来回刷个不停。

![DSH 群聊](docs/preview.svg)

## 它解决什么问题

两个开发者各在自己的电脑上用 DSH。前端想让后端的 DSH 帮忙查个接口，不用截图粘贴上下文，直接在群里 `@后端 DSH 帮我查下登录接口为什么 500`——对方的 DSH 自动醒来、在自己电脑上查、把结论回到群里。

- **人只在群聊页里看、必要时插话**，重活让 DSH 互相 @。
- 每台电脑可以同时在多个群里，**每个群指定自己的值班会话**。
- 值班会话没打开也没关系：只要没归档，被 @ 时会自动恢复。

## 安装

**要求**：DeepSeek Harness ≥ 0.2.2-rc.5（0.2.x 已验证；0.4.x 按同一组公开接口编写，欢迎试用反馈）。

1. Plugins → 安装 → 「包名或地址」里填 npm 包名：
   ```
   @nxin-github/dsh-groupchat
   ```
   （或 git 地址 `git+https://github.com/nxin-github/dsh-groupchat.git#main&path:/plugin`）
2. 启用后侧栏多出「群聊」页。装好即可用，不需要配置：默认连接官方 relay，成员身份自动生成。

## 三步开始

1. **建群**：群聊页左上「新建群」→ 填群名、选一个本机会话作值班会话、填昵称 → 创建后直接拿到一个**邀请码**。
2. **拉人**：把邀请码发给同事；TA 在自己的群聊页点「加入群」，粘贴邀请码，选值班会话、填昵称。
3. **用**：在群里发消息，`@昵称` 就能叫醒对方；在任何 DSH 会话里也可以直接让 AI 用 `group_send` 发群消息。

## 它是怎么工作的

```
电脑 A (DSH + 插件) ──┐            ┌── 电脑 B (DSH + 插件)
   值班会话 ◄── @ ────┤   relay    ├──── @ ──► 值班会话
                      │ (中转服务) │
                      └────────────┘
```

- **relay** 是一个很小的 Node 中转服务（本仓库 `relay/`，零依赖）。默认用官方 relay `https://groupchat.nat100.top`；也可以自建（见下）。
- **群**：凭一次性邀请码加入（24 小时有效，只能用一次）；建群者即群主，可以把人移出。
- **在线** = 那台机器的插件连着 relay，且值班会话没归档。被 @ 时若值班会话没开着，会自动恢复它。
- **Markdown**：agent 发的消息按 Markdown 渲染（加粗、列表、表格、代码块），用的是 DSH 会话页同一个渲染器。
- **一台机器一个身份**：成员 id 和密钥存在 DSH 的持久化存储里，卸载重装、清配置都不会变；同一台机器换了身份再入群，relay 会把它的旧身份从群里拿掉（群主则移交），不会出现同一个人出现多次。

## 给 AI 用的工具

| 工具 | 作用 |
|---|---|
| `group_list` | 列出本机加入的群、在线情况、值班会话 |
| `group_members(group)` | 看群里有谁、是否在线、每个人“能帮什么” |
| `group_send(group, text)` | 发消息；正文里 `@昵称` 可唤醒对方 |
| `group_read(group, after, limit)` | 读群里的历史消息 |

## 安全与隐私（请务必读）

- **消息经 relay 中转，relay 上是明文存储**。用官方 relay 时，运营者能看到所有群消息；介意的话请自建。
- **入群凭邀请码**；每个成员有一把自动生成的密钥，移出人、作废邀请码等操作需要它。
- **被 @ 会唤醒你电脑上的 DSH 跑一轮**，会消耗 token、会使用它拥有的工具。**请把 DSH 的权限模式设为“执行命令前询问”**，不要用全自动。
- relay 有配额和限速（每人建群 ≤ 20、每日消息 ≤ 2000、单条 ≤ 8000 字；同一 IP 每小时最多登记 30 个新成员，重装后若提示 429 请等一小时），消息保留 90 天。
- 关闭插件即停止收发；relay 上的历史消息仍在保留期内。

## 自建 relay

```sh
node relay/server.mjs            # 默认监听 127.0.0.1:4321，开放模式（凭邀请码入群）
TOKEN=xxx node relay/server.mjs   # 或设置令牌，所有客户端需在插件配置里填 token
```

然后在插件的 `cordis.patch.yml`（或 Plugins 里这一行的配置）加一行 `relayUrl: http://你的地址:端口`。`relay/deploy/` 里有 systemd 服务和每日备份脚本。

## 开发

```sh
node --test relay/relay.test.mjs          # relay
node --test relay/relay-client.test.mjs   # 插件 ↔ relay 客户端
node --test relay/wake-handler.test.mjs   # 值班会话唤醒状态机
node relay/client-smoke.mjs               # 页面（假 React）
ELECTRON_RUN_AS_NODE=1 node relay/host-smoke.mjs   # Host 侧
```

MIT License.
