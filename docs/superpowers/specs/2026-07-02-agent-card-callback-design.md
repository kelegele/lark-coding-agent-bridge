# Agent-Side Interactive Card Callbacks — Design Spec

> Branch: `feat/agent-card-callback`
> Date: 2026-07-02
> Status: design (post codex review)
> Supersedes: `docs/proposals/agent-card-callback.md` (proposal, same direction, refined here)

## 1. 背景与目标

让 agent（claude/codex 子进程）能在 run 内发交互卡（按钮/表单），用户点击后 payload 回到**同一个 run**继续处理，而非注入下一轮 pending queue。

当前 `__bridge_cb` 回调路径被两道门挡死（见 `docs/proposals/agent-card-callback.md`）：
1. `CallbackAuth.sign()` 用 appSecret，bridge 内部，agent 子进程拿不到。
2. `dispatcher.verifyBridgeToken` 要求 `activeRuns.get(scope)` 非空；agent 发完卡 run 退出，点击落空。

## 2. 方案选型（已定）

**B-cli**：agent 在 run 内用 bash tool 跑 `lark-channel-bridge card send`，CLI 通过 daemon IPC socket 把请求转给 daemon；daemon 持有 channel + appSecret + waiters，执行 sign → send → wait → return；agent run 阻塞等 CLI 退出，run 天然活着。

为什么必须有 IPC：两个 adapter 都是 `child.stdin.end(prompt)` 一次性写入后关闭（`src/agent/claude/adapter.ts:135`、`src/agent/codex/adapter.ts:154`），bridge 之后只读 stdout，无法往 agent 进程推消息。唯一可行的 same-turn 路径是让 agent 阻塞在一个子进程里，子进程连 daemon 拿结果。

已否决：
- **stdin 注入约定**：adapter 关 stdin，无双向通道。
- **MCP server**：引入 MCP 协议栈 + agent MCP 配置注入，codex MCP 支持未核实，工作量过大。
- **HTTP loopback**：鉴权偏弱（端口扫描风险）。
- **持久化 waiter**：daemon 重启后 blocked CLI 连接已断，无法可靠续传；正确做法是 daemon 死则 CLI 立即失败。

## 3. 架构与数据流

```
agent run (claude/codex subprocess, blocked on bash tool)
  └─ lark-channel-bridge card send --chat-id oc_x --card /tmp/c.json --timeout 300 [--thread <om_root>]
       └─ CLI: 读 endpoint (env LARK_CHANNEL_IPC_SOCKET + LARK_CHANNEL_IPC_SECRET, fallback registry)
       └─ connect daemon IPC socket, send {type:"card.send", v:1, id, chatId, threadId?, card, timeoutMs}
            └─ daemon handler:
                1. signCardButtons(card, auth, resolvedScope)   # bridge_card.v1 token, domain-separated key
                2. channel.send(chatId, {card, replyTo?, replyInThread?})  -> messageId
                3. waiters.set(resolvedScope, messageId, {resolve, reject, timer, firstClickWon})
                4. 阻塞等 dispatcher 把点击 resolve 进来
            └─ 点击到达 -> dispatcher 按前缀路由到 card-send 分支 -> verifyCardSendToken -> waiter.resolve(stripped payload)
            └─ daemon 通过 IPC 回 {id, ok:true, result: payload}
       └─ CLI stdout 一行 JSON, exit 0
  └─ agent bash tool 拿到 stdout, run 继续
```

关键不变量：
- agent run 等 bash tool 退出，run 活着 → `activeRuns.get(scope)` 命中（虽然 card-send token 不依赖 active run，但保留 runId 供调试）。
- daemon 持有 channel + callbackAuth + waiters 单例，CLI 是瘦客户端，不持密钥。
- 点击 payload 走 IPC → CLI stdout，**不注入 pending queue**（与现有 forwardToAgent 路径区分）。
- daemon 死 → IPC 连接断 → CLI 立即非零退出（不等到 timeout），agent run 收到 bash tool 错误。

## 4. Token 设计 `bridge_card.v1`

### 4.1 payload 与签名

```
payload = { s: resolvedScope, c: chatId, a: action, n: nonce, exp, kv }
token   = "bridge_card.v1.<base64url(payload)>.<hmac_sha256(payload, derivedKey)>"
derivedKey = HMAC_SHA256(appSecret, "bridge_card.v1")   # domain separation
```

- `resolvedScope`：DM/p2p = `chatId`；普通群 = `chatId`；topic 群 = `chatId:threadId`。**必须与 dispatcher `resolveScope` 输出一致**。
- `action`：取自 `value.action`（agent 必填，按钮标识）；未填则用 `"card_send"`。
- `exp` = `now + timeoutMs + 60s` 缓冲。
- `nonce` = `randomBytes(16).toString('base64url')`。
- `kv`：复用 `CallbackKey[]`，同样的轮换机制。
- **domain separation**：派生 key 用 `HMAC(appSecret, "bridge_card.v1")`，不直接用 appSecret。app secret 泄露仍签不出另一类 token 的有效签名（codex security gap #4）。

### 4.2 sign（daemon 侧，`signCardButtons`）

深遍历 card JSON 的所有按钮 `value`：`body.elements`、`column_set.columns[].elements`、`behaviors[].value`（CardKit 2.0）。对 `value.__bridge_cb === true` 的按钮：
- 填 `value.bridge_token = sign({resolvedScope, chatId, action, nonce, exp, kv})`。
- agent 不填 token（agent 拿不到 appSecret）。

### 4.3 verify（dispatcher 新分支，`verifyCardSendToken`）

校验顺序（**严格保持，避免烧 nonce**）：
1. token 前缀必须 `bridge_card.v1.`（前缀不匹配直接返回 false，不 consume nonce）。
2. 解码 payload，校验字段类型。
3. 找 `kv` 对应 key，校验签名。
4. 校验 `exp` 未过期。
5. 校验 `payload.s === resolvedScope`（含 topic threadId）。
6. 校验 `payload.c === chatId`。
7. 校验 `payload.a === action`（action 来自 button value）。
8. nonce consume（`CallbackNonceStore` 用 `"card:"` 前缀 namespace，与 `bridge_cb.v1` 隔离）。

**不查 activeRuns、不校验 runId/operator**（card-send 语义不预设点击者）。

### 4.4 安全边界

- token 泄露 → 攻击者可在 exp 内对同 scope+action 按钮触发一次点击（nonce 防单次重放，exp 防长期）。比 `bridge_cb.v1` 弱在无 operator 绑定，但 card-send 语义本就不预设点击者。
- **别在 button value/返回 payload 放敏感数据**（卡片被 Lark 缓存）。
- payload **必须回传 `operatorOpenId` + `operatorName`**（codex security #1），让 agent 知道谁点的。
- 本地可信假设：任何能读 `ipcSecret` 的同用户进程都能调 daemon。明说，registry 保持 0600。

## 5. daemon IPC socket

### 5.1 传输

- macOS/Linux：unix domain socket，路径 `~/.lark-channel/ipc-<profileHash>.sock`（**短化**，避免 `~/.lark-channel/profiles/<profile>/ipc.sock` 超 mac socket path 上限；profileHash = profile 名 sha256 前 8 字符）。
- Windows：named pipe `\\.\pipe\lcb-<profileHash>`，**显式 ACL 限当前用户**（codex blocking #11）。
- socket 文件权限 0600。

### 5.2 协议帧

NDJSON，每帧一个 JSON 对象。**带 version + request id**（codex sequencing #3）：

```json
// 请求
{"type":"card.send","v":1,"id":"<uuid>","chatId":"oc_x","threadId":"om_root?","replyTo":"om_x?","card":{...},"timeoutMs":300000}
// 第一帧（连接后立即发）
{"type":"auth","v":1,"secret":"<ipcSecret>"}
// 响应
{"id":"<uuid>","ok":true,"result":{...payload...}}
{"id":"<uuid>","ok":false,"error":"timeout|no-daemon|bad-card|send-failed|...","message":"..."}
```

- 一条连接可并发多个请求（按 `id` 配对）。
- daemon 收到未 auth 的 `card.send` 直接断开。

### 5.3 endpoint 发现

**优先 env**（codex blocking #1 简化建议）：daemon spawn agent 时注入
```
LARK_CHANNEL_IPC_SOCKET=<path>
LARK_CHANNEL_IPC_SECRET=<secret>
```
agent 子进程的 bash tool 调 CLI 时，CLI 从 env 直接拿。

**fallback registry**（agent 在 daemon 外手动跑 CLI 时）：`ProcessEntry` 新增可选 `ipcSocket` + `ipcSecret`，daemon WS 握手后 `updateEntry` 写入。CLI 按当前 profile 查 registry；**多实例歧义时拒绝**（codex blocking #9），提示用户 `lark-channel-bridge ps` 确认。

### 5.4 生命周期

- daemon 启动：unlink 残留 socket → bind → listen。WS 握手就绪后写 endpoint 到 env + registry。
- daemon 退出（`process.on('exit')` / SIGTERM）：unlink socket。
- **daemon 死 → IPC 连接断 → CLI 立即非零退出**（不持久化 waiter，不等到 timeout；codex blocking #7/#8）。
- CLI 连不上：报 "daemon 未就绪，`lark-channel-bridge status` 检查"，exit 非 124。

## 6. dispatcher 改动（`src/card/dispatcher.ts`）

### 6.1 优先级与路由（codex dispatcher #1）

现有 `cmd` 分支在 `__bridge_cb` 之前。新规则：
1. 若 payload 同时含 `cmd` 和 `__bridge_cb`：**`__bridge_cb` 优先**（agent 自发回调卡不应被当命令）。改为先判 `__bridge_cb` 分支，再 fallback 到 `cmd`。
2. `__bridge_cb` 分支内，按 **token 前缀路由**（codex blocking #2/#3）：
   ```ts
   if (BRIDGE_CALLBACK_MARKER in payload) {
     const token = typeof payload.bridge_token === 'string' ? payload.bridge_token : '';
     if (token.startsWith('bridge_card.v1.')) {
       // card-send 路径：不查 active run。action 取自 button value。
       const action = typeof payload.action === 'string' ? payload.action : 'card_send';
       if (!verifyCardSendToken(deps, payload, scope, action)) return;
       const waiter = deps.cardSendWaiters?.get(scope, deps.evt.messageId);
       if (waiter) { waiter.resolve(stripMarker(payload, formValue, deps.evt.operator)); return; }
       // token 有效但无 waiter（daemon 重启/超时后点）
       log.info('cardAction','card-send-no-waiter',{scope,messageId});
       // 可选：更新卡提示"已过期"，避免按钮像坏了（codex dispatcher #3）
       return;
     }
     // bridge_cb.v1 路径：原 active-run 回调
     if (verifyBridgeToken(deps, payload, scope, 'agent_callback')) {
       forwardToAgent(deps, payload, formValue, scope, threadId, mode);
     }
     return;
   }
   // 退回 cmd 分支
   if (cmd) { ... }
   ```
3. **不用试错 verify**——前缀决定路径，避免烧 nonce 和混淆日志。

### 6.2 `stripMarker`

去掉所有内部字段，**不把 token 回显给 agent**（codex dispatcher #2）：
```ts
function stripMarker(payload, formValue, operator) {
  const { __bridge_cb, bridge_token, action, ...rest } = payload;
  const out = formValue ? { ...rest, form_value: formValue } : rest;
  out.__operator = { openId: operator.openId, name: operator.name };  // codex security #1
  return out;
}
```

## 7. waiter 生命周期（`src/card/callback-waiter.ts`）

`CardSendWaiters`：`Map<resolvedScope, Map<messageId, Waiter>>`。

**注册时序**（codex blocking #6）：
1. `channel.send` 成功拿到 `messageId` 后才 `waiters.set`。
2. send 失败 → 不注册，IPC 直接回 error。

**Waiter**：
```ts
{ resolve, reject, timer, firstClickWon: false }
```

**全路径清理**（codex blocking #6）：
- resolve（首次有效点击）→ `firstClickWon = true`，clearTimeout，`waiters.delete`。
- 后续点击（firstClickWon 已 true）→ 静默忽略，日志 `card-send-already-resolved`。
- timeout → reject(`CardSendTimeout`)，`waiters.delete`。
- IPC 连接断开（daemon 侧检测 CLI 断开）→ reject(`Cancelled`)，`waiters.delete`，可选更新卡为"已取消"。
- daemon 关停 → 所有 waiter reject(`DaemonShutdown`)，进程退出自然清理。
- agent 取消 bash tool / CLI 子进程退出 → IPC 连接断 → 同上。

**first valid click wins**：多按钮卡、并发点击、双击——首次有效 verify 的点击 resolve，后续忽略（codex blocking #5）。

## 8. CLI

```
lark-channel-bridge card send --chat-id <oc> --card <path|-> [--timeout <sec>] [--profile <name>] [--thread <om_root>] [--reply-to <om_x>]
```

- `--card -` 读 stdin；否则读文件。JSON 解析失败 exit 2。
- `--timeout` 默认 300，上限 3600（防滥用，codex sequencing #4）。
- `--thread`：topic 群发卡到指定 topic（resolvedScope = `chatId:threadId`）。
- endpoint：env 优先，fallback registry。歧义/连不上 → exit 1 + 明确错误。
- daemon 返回 payload → stdout 一行 JSON，exit 0；timeout → exit 124；daemon 断开 → exit 3（区别于 timeout）；其他 exit 1。
- **CLI 不签名、不持 appSecret**。
- card JSON 大小上限 256KB（codex sequencing #4）。

## 9. 测试

**unit**：
- `signCardButtons` 深遍历（column_set.columns[].elements、behaviors[].value、嵌套）。
- `verifyCardSendToken` 各失败 reason（malformed/unknown-key/bad-sig/expired/scope-mismatch/chatId-mismatch/action-mismatch/nonce-replay），前缀不匹配不 consume nonce。
- `CardSendWaiters` set/get/delete + timeout 清理 + first-click-wins + IPC 断开清理。
- `stripMarker` 去全部内部字段 + 回传 operator。
- domain-separated key 派生。

**integration**：
- mock channel + 构造 CardActionEvent 喂 dispatcher：card-send token 前缀路由命中 waiter，payload 形态（含 operator）。
- topic 群 scope（chatId:threadId）token 签名与 verify 一致。
- timeout 路径、no-waiter 静默丢弃 + 日志、cmd 与 __bridge_cb 优先级、bridge_cb.v1 fallback 不受影响。
- 多按钮首次点击 resolve、后续点击忽略。
- daemon 侧 IPC handler：mock socket，sendCardAndWait 成功/timeout/CLI 断开清理。

**process**：手动验证清单（见 §11），不写自动化（需真实 daemon + 真实点击）。

## 10. PR 切分（codex sequencing #1，PR1 拆分）

- **PR1a**（纯逻辑，可单测）：`bridge_card.v1` sign/verify + domain-separated key + `CardSendWaiters` + `stripMarker` + unit 测试。无 IPC、无 dispatcher 改动。
- **PR1b**：dispatcher 前缀路由 + card-send 分支 + 优先级调整 + integration 测试（mock waiter）。
- **PR1c**：daemon IPC socket（协议、auth、endpoint env/registry、生命周期）+ daemon card.send handler + `signCardButtons` 接线。
- **PR1d**：CLI `card send` 子命令 + endpoint 发现 + exit code 语义。
- **PR2**：`--multi` 多次点击、`card update --message-id` 辅助命令。
- **PR3**：agent system prompt 更新（`lark-cli im send-card` → `lark-channel-bridge card send`）+ README + bridge_context 文档。

## 11. 验证标准

- agent 跑 `lark-channel-bridge card send --chat-id <oc> --card card.json --timeout 60`，发卡成功。
- 用户点按钮，agent stdout 收到 `{"choice":"a","__operator":{"openId":"ou_...","name":"..."}}`，exit 0。
- 不点按钮，60s 后 exit 124。
- daemon 重启期间点击 → CLI 立即 exit 3（IPC 断），不等 timeout。
- topic 群：`--thread <om_root>` 发卡到正确 topic，点击 payload 回到该 topic 的 run。
- 多按钮卡：首次点击 resolve，第二次点击静默忽略 + 日志。
- bridge 日志 `cardAction: cmd` 不出现（走 card-send 分支，非 cmd 路径）。
- 现有 `bridge_cb.v1` active-run 回调卡不受影响（前缀路由 fallback）。

## 12. 后续可扩展

- `card update --message-id <om> --card <json>`：点完后更新卡片。
- `card send --multi --max <N>`：收集多次点击。
- `card send --form`：表单提交模式，返回 `form_value`。
- 与 `/resume` 结合：waiter 跨 session 恢复（需持久化 waiter 状态，当前不做）。

## 修订记录

- v0.0.1 - 2026-07-02 - 初稿（基于 `docs/proposals/agent-card-callback.md` + brainstorming + codex 审核）
