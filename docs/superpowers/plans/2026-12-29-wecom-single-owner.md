# EchoRelay 企业微信统一入口 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal**　EchoRelay 和原有归档、CLI、MCP 在同一台 Mac 上共用一个可验证的 AX 执行者。

**Architecture**　内置桥持有用户级排他锁，配对后只向本机旧客户端提供有限的读取接口。原生复核与发送仍在本进程。归档和发送使用同一队列。使用迁移工具在隔离副本中复验。

**Tech Stack**　Node.js 24、TypeScript、Swift、SQLite、Unix domain socket。

**Spec**　[PRD](../../sdd/phase-8/PRD.md) · [TEST-SPEC](../../sdd/phase-8/TEST-SPEC.md)

## Global Constraints

仅本机 macOS。合成消息、私有临时目录、真实操作系统进程。不得接入实际聊天、现役应用或旧工具配置。保留 Phase 7 的全部工作区差异。各任务以本地验证记录交付，避免把已有未提交改动混入新提交。

## Review Focus

状态查询绕过队列、排队后客户端消失、父进程异常留下原生子进程、迁移回退时入口已被重新安装、旧的 send --dry-run 参数中带有正文。

### Task 1: 共享队列与只读语义

- [x] 在 bridges/wecom-local-bridge/test/phase8-observe.test.ts 复现 TC-801、803、804、806，要求状态也必须排队，过期请求和伪造目标动作计数为零。
- [x] 在 src/native-ax-transport.ts 和 src/ax-observe.ts 实现 observe(request, current) 及只读适配。队列覆盖整次事务，返回白名单字段，拒绝未核实名字和非当前未读。
- [x] 运行 node --import tsx --test bridges/wecom-local-bridge/test/phase8-observe.test.ts，复核方向、范围、失败恢复和发送相邻性。

### Task 2: 用户级排他与本机协议

- [x] 用 test/phase8-owner.test.ts 先证明 TC-802、805、808 的双开、退出回收、断开、帧协议和权限约束。
- [x] 在 src/ax-owner.ts、src/ax-ipc.ts 实现 acquire、listen、close，接收 Task 1 的 observe。native/AxLease.swift 与编译脚本接入原生非阻塞锁。
- [x] 运行 node --import tsx --test bridges/wecom-local-bridge/test/phase8-owner.test.ts，验证真实子进程及互斥。

### Task 3: 旧版迁移与兼容客户端

- [x] 在 test/phase8-compat.test.ts 以临时 HOME 重现 TC-806、807、809。确认离线不回落旧原生程序，回退逐字节一致。
- [x] 在 compat/client.cjs 和 scripts/wecom-unify.ts 实现受限转换、只读检查、配对、撤销。共享 Task 2 的路径和所有权。转发无正文，配对无读库。
- [x] 运行 node --import tsx --test bridges/wecom-local-bridge/test/phase8-compat.test.ts。用单独的本机集成入口，在隔离的旧工具源文件副本复跑实际 CLI、MCP 和归档。

### Task 4: 启动、诊断与阶段审计

- [x] 在 test/phase8-entry.test.ts 和现有 UI 测试中以 TC-808 和 810 验证启动顺序、冲突拦截和状态显示。
- [x] 将 Tasks 1–3 接入 src/index.ts、packages/shared/src/index.ts、apps/web/src/lib/labels.ts 与桌面打包。共用入口在网关前取得排他权，退出先停止新工作。
- [x] 运行 node --import tsx --test bridges/wecom-local-bridge/test/phase8-entry.test.ts，随后执行全仓回归、类型检查、安全回归、回放、严格编译、独立打包和隔离回环。记录未测边界、回退和复核结果。

## 验收追踪

[测试结果与范围](../../sdd/phase-8/COMPLETION-AUDIT.md) · [接入与回退](../../sdd/phase-8/MIGRATION.md) · [本机验证证据](../../sdd/phase-8/evidence.json)

计划执行期间新增诊断、资源分发、进程终止和迁移回退的补充用例，先写入对应版本的需求与验收规格。独立复核意见及处置见验收记录。勾选状态只表示本地开发和离线验证，不包含现役切换、签名发布或真实收发。
