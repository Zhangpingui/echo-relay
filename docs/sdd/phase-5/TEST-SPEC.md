# Phase 5 · 测试与验收规范文档（TEST-SPEC）

- **文档版本**：v1.0（对应 `phase-5/PRD.md` v1.0 · Tauri 2 一体化桌面端方案）
- **验收原则**：所有后端接口、安全硬闸、静态导出、Sidecar 单文件运行、前端 `/overlay` 交互与 Rust 编译均有可执行自动化测试；macOS Tauri 2 真机 `.app` 与悬浮小图标行为执行真机实测与进程回收核验。

---

## 1. 自动化可执行测试用例矩阵（`TC-501` ~ `TC-512`）

| 用例编号 | 对应需求 | 场景与输入 | 机械断言 |
| :--- | :--- | :--- | :--- |
| **TC-501** | `FR-50.1` | 库中存在 1 条 `L1 buffering`、2 条 `L2 pending`、1 条 `L3 pending`、2 条已处理动作；请求 `GET /api/v1/tray/summary` | 返回 `totalActiveCount === 4`、`l1BufferingCount === 1`、`l2PendingCount === 2`、`l3PendingCount === 1`；`items` 长度 4 且 L3 排首位，不含已处理动作，`incomingSnippet.length <= 120`，`shouldPopupOverlay === true` |
| **TC-502** | `FR-50.2`, `SEC-502` | `PATCH /api/v1/settings` 更新 6 个 `desktop*` 设置（含 `desktopPrivacyMode='count_only'`）；校验返回并重启读库 | 全部字段持久化一致；`GET /api/v1/tray/summary` 正确反映最新 `desktopPrivacyMode` 与隐私脱敏字段 |
| **TC-503** | `SEC-501` | 触发 `MONEY_OR_PAYMENT_RISK` 生成 L3 待办；① 不带 `l3Confirmed` 调 `POST /api/v1/actions/:id/approve`；② 带 `l3Confirmed: true` 再调一次 | ① 后端返回 `400` 且错误码包含 `L3_CONFIRMATION_REQUIRED`，IM 外发数为 `0`；② 带 `l3Confirmed: true` 后正常发送成功 |
| **TC-504** | `FR-50.3` | 模拟 `Origin: tauri://localhost` 和 `Origin: https://evil.example.com` 访问 `GET /api/v1/tray/summary` | `tauri://localhost` 允许 CORS；外部恶意域被拒绝 |
| **TC-505** | `FR-50.2`, `FR-54` | 开启 `desktopSuppressInFocus=true`，切为 `presenceMode='focus'`（以及 `quietHoursEnabled=true` 命中时段）后注入 L2 消息 | `tray/summary` 中 `totalActiveCount >= 1`，但 `shouldPopupOverlay === false`；切回 `away` 后 `shouldPopupOverlay === true` |
| **TC-506** | `SEC-504` | 对同一 `L2 pending` 动作并发触发 2 次 `POST /api/v1/actions/:id/approve` | 原子发送锁保证 IM 仅发出 1 次，另一个请求返回 `409` |
| **TC-507** | `FR-51.1`, `SEC-503` | 单元测试/页面测试 API 基址解析：传入 `?api=http://127.0.0.1:4199` vs `?api=https://evil.example.com` | 环回地址被采纳；非环回外部地址被拒绝并回退至默认本地地址 |
| **TC-508** | `FR-51.3`, `SEC-501` | 无头 Chrome 以 `360×420` 视口打开 `/overlay`，库中有 1 条 L2 与 1 条 L3 | 页面无侧栏、无水平滚动、0 控制台错误；默认胶囊态严格按 `sender_only` 防窥不露正文；展开后 L2 可点「委婉」并「确认发送」；L3 禁用直接发送按钮并展示红框与「去完整工作台复核」入口 |
| **TC-509** | `FR-51.4`, `FR-53` | ① 无头 Chrome 打开 `/?action=<targetId>`；② `/overlay` 打开时后端收到同一联系人原生 `outbound` 回复 | ① 主工作台自动选中 `<targetId>`；② `/overlay` 通过 SSE 在 `< 1s` 内自动移除被原生回复消解的待办 |
| **TC-510** | `FR-51.2`, `FR-52.1` | 运行 `ECHORELAY_STATIC_EXPORT=true npm --workspace=@echo-relay/web run build` 与 `node scripts/prepare-desktop-sidecar.mjs`，并直接用 `node apps/desktop/src-tauri/resources/server/server.mjs` 在临时端口与临时 DB 启动单文件后端 | `apps/web/out/index.html` 与 `apps/web/out/overlay/index.html` 均产出；单文件 `server.mjs` 在零 `node_modules` 路径下独立启动，`/api/v1/tray/summary` 返回 `200` |
| **TC-511** | `FR-52.2`, `FR-53.1` | 对 `apps/desktop/src-tauri` 执行 `cargo test` 与 `cargo tauri build`（macOS） | Rust 单元测试通过（含 URL 校验、端口选择、状态机逻辑），成功产出 `EchoRelay.app` 与 `.dmg` 安装包 |
| **TC-512** | `FR-52.3`, `NFR-501`, `NFR-502` | macOS 真机启动编译产出的 `EchoRelay.app`（指向临时测试 DB），验证内嵌 Sidecar 启动、注入消息触发托盘与浮标响应、采样内存 RSS、发送退出信号后检查进程表 | Sidecar 健康就绪返回 `200`，退出后 0 遗留 `echorelay-node` 僵尸进程 |

---

## 2. Codex 独立评审门禁

1. **Spec 评审门禁（代码编写前）**：调用只读 Codex 评审 `docs/sdd/phase-5/PRD.md` 与 `TEST-SPEC.md`，修补架构/安全漏洞后再编码；
2. **代码与安全评审门禁（测试通过后）**：调用只读 Codex 审计全量 Phase 5 变更（Rust Sidecar、CORS、L3 强校验、XSS/外链拦截、Windows 兼容性与 CI），逐条整改后再推送。

---

## 3. 最终交付门禁

1. `npm run build && npm run typecheck && npm test && npm run test:security && npm run eval:replay && npm run doctor` 100% 通过；
2. `TC-501` ~ `TC-512` 全量验证通过；
3. GitHub Actions（`ubuntu-latest` + `windows-latest` + `docker` + `desktop-check`）全部绿灯。
