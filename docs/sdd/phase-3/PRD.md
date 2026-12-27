# Phase 3 · 产品需求文档（PRD）：OneBot v11（QQ）、微信隔离桥与开源自托管打磨

- **文档版本**：v0.1
- **前置门禁**：Phase 0–2 全部自动化测试通过。
- **阶段目标**：完成四平台生态闭环与开源开箱体验——① 内置标准 **OneBot v11** 协议适配器对接 QQ（防风控节流+人性化随机延迟+默认仅草稿）；② 提供严格**只读/仅草稿隔离**的微信桌面桥接协议参考实现（物理禁止自动外发）；③ 完善首次启动引导向导（Setup Wizard）、Docker Compose 一键部署与最终开源文档。

---

## 1. 功能需求规格

### FR-30 · OneBot v11 标准协议适配器（QQ 生态，`WS /ws/onebot/:channelId`）
- **FR-30.1 标准反向 WS 接入**：支持 NapCat / LLOneBot 等遵循 OneBot v11 标准的协议端通过 `WS /ws/onebot/:channelId` 接入，校验 `Authorization: Bearer <TOKEN>`（或 `?access_token=`）。
- **FR-30.2 事件归一化与防循环**：
  - 解析 `post_type === 'message'`（私聊 `private` / 群聊 `group`）；
  - 过滤 `user_id === self_id` 自回声消息；
  - 解析 CQ 码：提取 `[CQ:at,qq=<self_id>]` 标记 `mentionedMe: true`；若消息仅含 `[CQ:image]` / `[CQ:record]` / `[CQ:file]` / `[CQ:json]` 等未解析媒体，标准化为对应 `msgType` 且 `content: ""` 交由硬闸强制走 `L3`。
- **FR-30.3 防风控安全发送**：
  - 默认 `default_mode = 'draft'`；
  - 发送 `send_private_msg` / `send_group_msg` 前执行可配置**人性化随机延迟**（默认 `800~2200ms`，测试可设 `0ms`）与每分钟频控上限；
  - 通过 `echo` 字段关联回执，返回平台 `message_id`。

### FR-31 · 个人微信隔离桥接参考实现（`bridges/wechat-isolated-bridge`）
- **FR-31.1 物理禁止自动发信（Hard Isolated Mode）**：
  - 连接 `WS /ws/bridge/wechat-isolated`（`platform = 'wechat'`, `capabilities.send_text = false`）；
  - 任何尝试下发的 `message.send` 指令均被桥接端硬编码拒绝，返回 `ok: false, error_code: "ISOLATED_READONLY_CHANNEL"`，确保高风控个人微信账号**绝对零自动外发风险**，仅将消息安全同步至 Web 工作台辅助起草与一键复制。
- **FR-31.2 开源合规声明**：绝不包含微信协议逆向、内存 Hook 或数据库破解代码。

### FR-32 · 开源自托管开箱体验与部署套件
- **FR-32.1 Web 首次启动引导向导（Setup Wizard）**：在工作台顶栏提供「🚀 快速向导」入口（且首次打开时可轻量引导），3 步完成：① 选择/验证模型配置（Mock 体验 / 本地 Ollama / OpenAI 兼容）；② 检查 4 通道状态与隐私域隔离策略；③ 一键运行模拟器或离线阈值标定。
- **FR-32.2 一键容器化部署**：提供多阶段 `Dockerfile`（Node 24 slim，同时打包 `server` 与 `web`）与 `docker-compose.yml`（挂载 `./data` SQLite 持久化卷 + `.env` 配置）。
