# EchoRelay 企微消息捕捉与发送复核 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal**　只处理可信的新来信，程序让出人工操作，防止确认不明后的重复发送。

**Architecture**　Swift 负责读取与单次操作。TypeScript 本机桥维护持久待查、待投、末条证据和发送记录。服务端固定触发来信并校验回执。数据接口见测试规范的对接合同。

**Tech Stack**　Node.js 24、TypeScript、SQLite、ws、Swift、macOS AX、React。

**Spec**　[PRD](../../sdd/phase-7/PRD.md) · [TEST-SPEC](../../sdd/phase-7/TEST-SPEC.md) · [投入估算及取舍](../../sdd/phase-7/DECISIONS.md)

## Global Constraints

仅限本机企微 AX 和相关防护，不增加录屏、账号权限或模型操作能力。先失败后修复，用合成来信、隔离数据库和本机 WS。保留标识、白名单、二次确认与熔断。禁止将新代码替换到正在运行的应用。阶段交付保留工作区差异供审阅。

## Review Focus

同名两行及换部门不能复用授权。重启或掉线未确认的入站消息不能消失。人工操作不能被恢复窗口或清草稿覆盖。重拟同一来信不能绕过未知发送记录。旧连接、过期命令不能改变当前发送结果。

### Task 1: 协议与网关

- [x] 在 `bridges/wecom-local-bridge/test` 与 `apps/server/test` 通过 TC-707、712、713 复现拒绝回执仍成功、迟到串单、旧能力路径和掉线。
- [x] 按对接合同扩展 `packages/shared/src/index.ts` 和 `apps/server/src/adapters/base.ts`，保留可选字段。构建 shared 后改 `apps/server/src/adapters/bridge-gateway.ts`、`bridges/wecom-local-bridge/src/index.ts`，实现能力协商、确认与截止时间。
- [x] `npm --workspace=@echo-relay/shared run build`，再以 `node --import tsx --test` 运行指定用例。正负回执与幂等核对必须符合规范。

### Task 2: 原生读取与单次操作

- [x] 先在 `bridges/wecom-local-bridge/native` 以合成窗口与可计数动作覆盖 TC-703、708、710，验证不合法状态不会产生落键动作。
- [x] 在 `wecom-ax.swift` 落实 `read-verified` 和 `send-verified`，原生证据不足时拒绝。以无界面测试及 `node bridges/wecom-local-bridge/scripts/build-native.mjs --require-native` 核验。

### Task 3: 本机持久队列与身份

- [x] 在 `bridges/wecom-local-bridge/test` 先固定 TC-701–706、709、711。分别检验重启、失败退避、同文、换部门和未知尝试。
- [x] 在 `src/native-ax-transport.ts` 和同目录独立存储模块分离观察快照、待查、消息窗口、待投事件与发送尝试。用 `npm --workspace=@echo-relay/wecom-local-bridge test` 验证。

### Task 4: 服务端与界面

- [x] 在 `apps/server/test` 验证 TC-705、709、711。在 `apps/server/src/db` 增量迁移、隔离新旧检索和授权，`pipeline/orchestrator.ts` 创建动作时冻结外部来信 ID，重启不得重新批准未知动作。
- [x] 调整 `apps/server/src/app.ts` 历史导入及 `apps/web/src/components` 未知提示。运行 `npm --workspace=@echo-relay/server test` 和 `npm --workspace=@echo-relay/web run typecheck`。

### Task 5: 集成和验证

- [x] 以本机 WS 实测合成来信到审批、确认、未知拦截和重启恢复。执行 `npm test`、`npm run typecheck`、`npm run test:security`、`npm run eval:replay` 和独立构建。用例与证据对应 TC-713、714。
- [x] 单列实机未测、回退边界与用户确认事项，更新 SDD 索引。实机不在本地自动核验内。

## 本地验证状态

阶段结果见[验收记录](../../sdd/phase-7/COMPLETION-AUDIT.md)和[测试数据](../../sdd/phase-7/evidence.json)。以上勾选仅对应本地实施与离线证据，真实 IM 验收、实际安装、发布和机主确认未包含在这些勾选内。
