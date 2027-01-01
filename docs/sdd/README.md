# SDD（Spec-Driven Development）规范驱动开发总纲

> 本项目严格采用 **SDD（规范驱动开发）** 分阶段推进：**先冻结阶段 PRD 与测试规范，再写测试用例与代码实现，所有验收以机械化测试结果为唯一准绳。**

---

## 1. 单阶段开发闭环（不可跳步）

```text
[1. 冻结阶段 PRD] ──► [2. 冻结阶段 TEST-SPEC] ──► [3. 先建测试桩 / 回归集]
                                                           │
[6. 机主确认收尾] ◄── [5. 机械门禁全绿 + 审计报告] ◄── [4. 实现代码直至全部通过]
```

- **需求可追踪**：PRD 中每条需求必须有唯一编号（`FR-*` / `NFR-*` / `SEC-*`），并在 `TEST-SPEC` 中映射到至少一条具体测试用例（`TC-*`）。
- **边界显式化**：每份阶段 PRD 必须写明「本阶段明确不做（Out of Scope）」，防止开发过程范围蔓延。
- **变更先改 Spec**：开发过程中如发现设计缺陷或需求变更，必须**先更新对应 PRD / TEST-SPEC**，再改代码，禁止口头偏移。

---

## 2. 阶段文档索引

| 阶段 | 目标 | 产品需求文档（PRD） | 测试与验收规范（TEST-SPEC） | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| **Phase 0** | 无真 IM 的核心闭环（Monorepo + `node:sqlite` + 受控只读 Pi Agent + 策略硬闸 + Web 审批润色台 + 模拟器） | [phase-0/PRD.md](./phase-0/PRD.md) | [phase-0/TEST-SPEC.md](./phase-0/TEST-SPEC.md) | **已完成 · 审查加固通过** |
| **Phase 1** | 飞书官方 WS（含手机审批卡片）+ 外部 Bridge WS 网关 + 本机企微 `wecom-bridge` 外挂桥 | [phase-1/PRD.md](./phase-1/PRD.md) | [phase-1/TEST-SPEC.md](./phase-1/TEST-SPEC.md) | **已完成 · 审查加固通过** |
| **Phase 2** | 混合向量 RRF 检索与时间衰减 + 修改 Diff 自动提炼建议 + 离线回放阈值标定 | [phase-2/PRD.md](./phase-2/PRD.md) | [phase-2/TEST-SPEC.md](./phase-2/TEST-SPEC.md) | **已完成 · 全量测试通过** |
| **Phase 3** | OneBot v11（QQ）适配器 + 个人微信只读物理隔离桥 + Setup Wizard + Docker 一键部署 | [phase-3/PRD.md](./phase-3/PRD.md) | [phase-3/TEST-SPEC.md](./phase-3/TEST-SPEC.md) | **已完成 · 全量测试通过** |
| **Phase 4** | 日常实战加固：群聊防插嘴、原生回复自动消待办+被动学习、办公/离开/静默时段、真实 RAG 降噪与 LLM 一键测通 | [phase-4/PRD.md](./phase-4/PRD.md) | [phase-4/TEST-SPEC.md](./phase-4/TEST-SPEC.md) | **已完成 · 全量测试通过** |
| **Phase 5** | Tauri 2 一体化桌面端、桌面悬浮小图标与免切窗快捷审批（静态前端 + Node 24 Sidecar + `/overlay` + 跨平台打包） | [phase-5/PRD.md](./phase-5/PRD.md) | [phase-5/TEST-SPEC.md](./phase-5/TEST-SPEC.md) | **已完成 · 双轮 Codex 审查与实机验证通过** |
| **Phase 6** | 活体工作进展记忆层与核心工作大盘（独立工作台账 + 两阶段增量对账 + 漂移队列 + 4 级 ACL + 方案 2 受控浅探 + PolicyGate 5 道新闸门） | [phase-6/PRD.md](./phase-6/PRD.md) | [phase-6/TEST-SPEC.md](./phase-6/TEST-SPEC.md) | **开发中 · 已冻结 v1.0 规格** |
| **Phase 7** | macOS 企微来信核对、人工接管与发送回执 · [讨论及估算](./phase-7/DECISIONS.md) | [phase-7/PRD.md](./phase-7/PRD.md) | [phase-7/TEST-SPEC.md](./phase-7/TEST-SPEC.md) | [离线验证通过](./phase-7/COMPLETION-AUDIT.md) · [交互回放](./phase-7/企微消息捕捉与发送复核.html) · **实机与机主验收待确认** |
| **Phase 8** | 统一企微本机桥、旧客户端只读接入与安全回退 · [切换手册](./phase-8/MIGRATION.md) | [phase-8/PRD.md](./phase-8/PRD.md) | [phase-8/TEST-SPEC.md](./phase-8/TEST-SPEC.md) | [离线验收记录](./phase-8/COMPLETION-AUDIT.md) · [接入示意](./phase-8/企微桥统一接入与验收.html) |
| **Phase 9** | 开源部署、通道恢复与自动回复验收 | [phase-9/PRD.md](./phase-9/PRD.md) | [phase-9/TEST-SPEC.md](./phase-9/TEST-SPEC.md) | [部署与回复流程验收](./phase-9/COMPLETION-AUDIT.md) · [使用说明](../../README.md) |
| **Phase 10** | 企微身份、最小化接入、审批与发送保护 | [phase-10/PRD.md](./phase-10/PRD.md) | [phase-10/TEST-SPEC.md](./phase-10/TEST-SPEC.md) | 候选版，安装验收与真实会话分开记录 |

---

## 3. 上游参考架构文档

- 架构与安全设计：[01-architecture.md](../01-architecture.md)
- 数据模型、Pi 只读工具契约与 Bridge 协议：[02-data-schema-and-bridge-protocol.md](../02-data-schema-and-bridge-protocol.md)
- 全局路线图与本机环境基线：[03-implementation-roadmap.md](../03-implementation-roadmap.md)
