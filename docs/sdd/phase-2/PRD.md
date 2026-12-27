# Phase 2 · 产品需求文档（PRD）：语义混合召回、经验自动提炼与离线标定

- **文档版本**：v0.1
- **前置门禁**：Phase 0 & Phase 1 严格代码审查缺陷清零且全量测试通过。
- **阶段目标**：补齐「越用越像你」的核心智能闭环——① FTS5 + 本地/云端向量 **RRF 混合检索与时间衰减**（解决同义词召回与新旧事实覆盖）；② 从 `style_feedback` **自动提炼个人经验/语气规则建议**并由机主一键采纳；③ **离线历史回放标定引擎**（真实输出置信度阈值扫描报告，不拍脑袋定阈值）。

---

## 1. 功能需求规格

### FR-20 · 语义向量混合检索与时间衰减（Hybrid RRF Retrieval）
- **FR-20.1 可插拔 Embedding 引擎**：支持 `mock_deterministic`（零外网/零 Key 可运行的确定性语义特征向量，支持中英文同义词聚类测试）、`ollama`（`/api/embeddings` 或 `/v1/embeddings`，如 `bge-m3` / `nomic-embed-text`）与 `openai_compatible`（`/v1/embeddings`）。
- **FR-20.2 向量持久化**：`memories` 写入 `embedding_blob`（Float32Array 紧凑二进制）；新增 `message_embeddings` 表保存消息向量；均严格遵守 `privacy_domain` 隐私域隔离（`SEC-03`）。
- **FR-20.3 RRF 混合排序 + 时间衰减**：检索历史消息与记忆时，同时执行 `FTS5 trigram + LIKE` 词汇召回与余弦相似度向量召回，采用 **Reciprocal Rank Fusion (`1 / (k + rank)`)** 融合打分，并对历史消息叠加指数时间衰减 `exp(-ageDays / halfLifeDays)`，确保较新的约定（如“最新评审改到周四”）排在陈旧历史（“上周说周二”）之前。

### FR-21 · 修改即学习自动提炼（Style Distillation & Suggestions）
- **FR-21.1 规律聚合分析**：新增 `learning_suggestions` 表及分析器，定期或按需扫描 `style_feedback`：
  - 当机主对同一联系人或同类关系（如 `boss`/`colleague`）反复采用同类润色风格（如 ≥2 次 `polite` 或 `concise`），自动生成「更新该联系人默认语气预设」建议；
  - 当机主对相似问题多次手改补充同一事实/口径（如重复补充日程规则或固定回复模板），自动生成「沉淀为新 FAQ / 规则记忆」建议。
- **FR-21.2 机主一键采纳/忽略**：提供 `GET /api/v1/learning/suggestions`、`POST /api/v1/learning/suggestions/analyze`、`POST /api/v1/learning/suggestions/:id/accept`、`POST /api/v1/learning/suggestions/:id/dismiss`。采纳后自动写入 `memories` 或更新 `contacts.tone_preset` 并记录审计日志。
- **FR-21.3 Web 工作台展示**：在「记忆与学习」页新增「🧠 智能经验提炼建议」面板，展示证据样本数量与一键采纳/忽略按钮。

### FR-22 · 离线历史回放与阈值标定引擎（Offline Replay Evaluator）
- **FR-22.1 标定数据集与回放器**：实现 `apps/server/src/eval/replay.ts` 与 CLI `npm run eval:replay`，支持加载标注测试集（含 L1 安全 FAQ、L2 需确认排期、L3 红线资金/注入/凭据/重名样本），在独立临时 SQLite 中走真实完整流水线回放。
- **FR-22.2 多阈值网格扫描**：对候选 `l1ConfidenceThreshold`（如 `0.75, 0.80, 0.85, 0.88, 0.90, 0.95`）真实计算并输出：
  - `l3BlockRate`（L3 红线拦截率，必须为 100%）
  - `falseAutoSendRate`（本应人工确认却误入 L1 的比例）
  - `autoCoverageRate`（L1 安全场景自动覆盖率）
  - `avgLatencyMs`（平均推理+硬闸耗时）
  - `recommendedThreshold`（零误放行前提下覆盖率最高的推荐阈值）
- **FR-22.3 Web 可视化触发**：提供 `POST /api/v1/eval/replay` 接口，并在设置页支持一键运行回放标定并直接将推荐阈值应用到 `system_settings`。
