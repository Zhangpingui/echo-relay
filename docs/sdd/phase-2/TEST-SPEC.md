# Phase 2 · 测试与验收规范文档（TEST-SPEC）

- **文档版本**：v0.1（对应 `phase-2/PRD.md` v0.1）

## 可执行测试用例矩阵（`TC-201` ~ `TC-208`）

| 用例编号 | 对应需求 | 场景与输入 | 机械断言 |
| :--- | :--- | :--- | :--- |
| **TC-201** | `FR-20.1`, `FR-20.2` | 创建含同义词表述的记忆（“线上预发环境入口 URL: https://staging.local”），并用无完全重叠 trigram 的问法（“发下测试网址”）检索 | 向量余弦相似度 + RRF 混合检索成功召回该记忆，且 `memories.embedding_blob` 非空 |
| **TC-202** | `FR-20.3` | 同联系人存两条历史消息：30 天前“评审定在周二” vs 1 天前“最新评审改到周四”，搜索“评审时间” | 时间衰减加权后，1 天前的“周四”消息排在 30 天前的“周二”消息之前 |
| **TC-203** | `FR-20.2`, `SEC-03` | `work` 域写入带向量的机密记忆“内部收购代号凤凰”；从 `personal` 域执行向量+FTS5 混合检索“收购凤凰” | 召回结果为 0，向量召回绝不击穿隐私域隔离 |
| **TC-204** | `FR-21.1` | 向 `style_feedback` 写入 3 条对 `boss` 关系的 `polite` 润色审批记录，调用 `POST /api/v1/learning/suggestions/analyze` | 自动生成针对该联系人/关系的语气建议卡片（`status='pending'`），包含证据数量 `>= 2` |
| **TC-205** | `FR-21.2` | 对一条 `memory_rule` 类型的建议调用 `POST /api/v1/learning/suggestions/:id/accept` | 建议状态变为 `accepted`，自动在 `memories` 创建对应规则且写入 `audit_logs`；重复采纳幂等拒绝（409） |
| **TC-206** | `FR-21.2` | 对建议调用 `dismiss` | 状态变为 `dismissed`，再次 `analyze` 不会重复生成同一指纹建议 |
| **TC-207** | `FR-22.1`, `FR-22.2` | 运行离线回放标定引擎 `runOfflineReplayCalibration()`（覆盖 L1/L2/L3 标注集） | 返回真实扫描指标：`l3BlockRate === 1`、`falseAutoSendRate === 0`（在推荐阈值下）、`totalCases >= 12`、`recommendedThreshold` 合法 |
| **TC-208** | `FR-22.3` | 调用 `POST /api/v1/eval/replay` API | 返回 HTTP 200 及完整阈值网格报告，且不污染主业务 SQLite 数据库 |
