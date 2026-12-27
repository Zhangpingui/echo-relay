# Phase 3 · 测试与验收规范文档（TEST-SPEC）

- **文档版本**：v0.1（对应 `phase-3/PRD.md` v0.1）

## 可执行测试用例矩阵（`TC-301` ~ `TC-308`）

| 用例编号 | 对应需求 | 场景与输入 | 机械断言 |
| :--- | :--- | :--- | :--- |
| **TC-301** | `FR-30.1` | 无 Token 连接 `WS /ws/onebot/qq-onebot` vs 合法 Token 连接 | 无效连接被拒（1008）；合法连接上线并更新 `channels.status = 'online'` |
| **TC-302** | `FR-30.2` | 推送 OneBot v11 私聊文本、群聊 `[CQ:at,qq=10001]` 与 `user_id === self_id` 自回声事件 | 文本与群@正确归一化入库并触发草稿；自回声事件被静默忽略 |
| **TC-303** | `FR-30.2` | 推送仅含 `[CQ:image,file=abc.jpg]` 的 OneBot 消息 | 归一化为 `msgType='image', content=''`，PolicyGate 强制命中 `UNSUPPORTED_MEDIA_TYPE` → `L3` |
| **TC-304** | `FR-30.3` | 审批 OneBot 待确认草稿，服务端下发 `send_private_msg` 并由模拟协议端返回 `{ status: 'ok', echo, data: { message_id: 7788 } }` | 动作变为 `approved`，`externalSentId === '7788'`，并受频控/延迟参数保护 |
| **TC-305** | `FR-30.1` | OneBot 协议端断开 WS 连接 | `qq-onebot` 状态切回 `offline`，不影响 `sim-work` 与 `wecom-local` |
| **TC-306** | `FR-31.1` | `WeChatIsolatedBridge` 连接到 `WS /ws/bridge/wechat-isolated` 并上报一条微信入站消息，随后尝试向其下发 `message.send` | 入站消息正常生成待确认草稿；下发 `message.send` 时桥端返回 `ok: false, error_code: "ISOLATED_READONLY_CHANNEL"`，动作标记 `failed` 且写入审计日志，绝不外发 |
| **TC-307** | `FR-32.1` | Web 前端包含 Setup Wizard、通道模型绑定、记忆编辑、智能提炼建议面板与离线回放标定按钮，`tsc --noEmit` + `next build` 全通过 | 0 TypeScript 错误、0 构建警告阻断 |
| **TC-308** | `FR-32.2` | 校验 `Dockerfile` 与 `docker-compose.yml` 存在且配置路径/端口/卷挂载一致 | 配置完整且无语法/端口冲突 |
