# Phase 0 · 产品需求文档（PRD）

- **文档版本**：v0.1（待评审冻结）
- **暂定项目代号**：`echo-relay`（可随时替换）
- **阶段目标**：在不依赖任何外部 IM 账号的前提下，交付一套单机开箱即用的 Web 平台 MVP，完整跑通 **「仿真收消息 → 防抖合并 → 历史与经验检索 / 受控只读 Pi Agent 查证 → 代码级策略硬闸 → Web 审批队列与引用溯源 → AI 一键润色 → 确认发出与修改 Diff 沉淀 → 全局熔断」** 核心闭环。

---

## 1. 阶段边界（In Scope vs Out of Scope）

### 1.1 本阶段必须交付（In Scope）
1. **单机零重型依赖运行**：基于 Node 24（内置 `node:sqlite` WAL + FTS5）+ TypeScript Monorepo + Next.js，本地一条命令启动前后端与初始化默认示例数据。
2. **仿真消息通道（Simulator）**：支持在 Web 界面或 API 注入单条消息、连发多气泡、不同联系人/关系、图片/附件占位、资金/注入测试样例。
3. **消息防抖聚合与幂等入库**：同联系人短时间连发合并为一轮推理，重复 `external_msg_id` 幂等忽略。
4. **四层记忆基础版**：短期会话上下文 + 联系人画像策略 + `messages_fts` 历史全文检索 + `memories` 经验/规则库 CRUD。
5. **双档推理引擎（基于 `@earendil-works/pi-ai` & `@earendil-works/pi-agent-core`）**：
   - 简单消息走 `pi-ai` 单次结构化出稿；
   - 复杂多步查证消息走 `pi-agent-core` 受控只读循环（仅 5 个只读工具，`maxTurns <= 4`）；
   - 内置 `MockProvider`（无 API Key 也能完整体验并跑通自动化回归测试），同时支持真实 OpenAI 兼容端点与本地 Ollama。
6. **确定性代码策略硬闸（PolicyGate）**：L1 绿灯缓冲可撤回 / L2 黄灯待确认 / L3 红灯强制熔断 + 顶部**全局一键熔断开关（Kill Switch）**。
7. **Web 人机协同工作台**：统一收件箱、待确认队列、引用溯源与 Pi 工具查证轨迹折叠区、**AI 辅助一键润色与口语改写栏**、联系人策略管理、经验库管理、审计日志视图。
8. **修改即学习基础闭环**：机主每次润色或手改草稿并发出，自动记录 `style_feedback` Diff，后续同联系人起草时可被检索引用。

### 1.2 本阶段明确不做（Out of Scope）
- ❌ 接入真实飞书、企业微信、QQ、微信账号（留至 Phase 1 / Phase 3）。
- ❌ 移动端外部推送通道（飞书审批卡片 / Bark / Web Push 留至 Phase 1）。
- ❌ 向量 Embedding 语义召回与定时自动提炼规则（Phase 0 先用 FTS5 精准检索 + 显式经验库 + Diff 样本检索，向量检索留至 Phase 2）。
- ❌ 图片 OCR / 语音 STT 真实模型推理（Phase 0 遇到非文本附件一律按安全策略降级为 L3 人工接管）。
- ❌ 多用户账号登录体系与权限管理（个人本地单机自托管，先不做多租户）。

---

## 2. 功能需求规格（Functional Requirements）

### FR-01 · 仿真消息注入与幂等防抖聚合
- **FR-01.1 幂等入库**：同一 `(channel_id, external_msg_id)` 重复到达时，系统返回已存在记录，**不得**重复入库或二次触发推理。
- **FR-01.2 连发防抖合并**：同一联系人连续发送多条文本消息，间隔在可配置窗口（默认 `3s`，测试可设为 `100ms`）内，系统将其归入同一个 `batch_id`，仅在窗口静默后触发 **1 次**推理。
- **FR-01.3 防抖/缓冲重入取消**：若某联系人当前存在 `status = 'buffering'`（L1 倒计时待发）的动作，此时对方又发来新消息，系统必须**立即取消旧缓冲任务**（标记 `expired`），把新消息重新纳入推理，防止答非所问。
- **FR-01.4 内置仿真器面板**：Web 端提供便捷“模拟来信”抽屉，支持一键发送预设测试场景（普通同事问链接、老板改会议排期、连发 4 条气泡、资金垫付红线、Prompt 注入攻击、重名联系人冲突）。

### FR-02 · 联系人画像与经验规则库管理
- **FR-02.1 联系人策略配置**：支持查看与编辑联系人属性：`relation_tag`（老板/同事/客户/朋友/家人/未知）、`reply_mode`（`auto` / `draft` / `observe` / `mute`）、`tone_preset`（`formal` / `polite` / `concise` / `casual` / `natural`）、`auto_whitelist`（布尔开关）、`disambiguation_hint`（消歧副标题）、`custom_instructions`（专属禁忌）。
- **FR-02.2 模式行为约束**：
  - `mute`：仅入库消息，不生成草稿、不弹待审批队列。
  - `observe`：入库并做记忆索引，不生成回复动作。
  - `draft`：无论置信度多高，最高只能进入 `L2` 待确认队列，绝不自动发。
  - `auto`（且 `auto_whitelist = 1`）：满足 L1 全部条件时进入缓冲倒计时自动发。
- **FR-02.3 经验与规则库 CRUD**：支持新增、编辑、启停、删除 `memories`（类型：`rule` / `faq` / `fact` / `persona`，作用域：`global` / `domain:work` / `domain:personal` / `contact:<id>`），同步更新 `memories_fts` 索引。

### FR-03 · 双档推理与受控只读 Pi Agent 运行时
- **FR-03.1 快速路由判定**：新批次进入推理时，先判定走 `workflow`（单次查上下文+经验后 `pi-ai` 直出）还是 `pi_agent_readonly`（需要多步检索历史/比对多条规则的复杂问询）。
- **FR-03.2 受控只读 Pi Agent 循环**：走 `pi_agent_readonly` 时，通过 `@earendil-works/pi-agent-core` 执行工具循环，**硬上限 `maxTurns = 4`**，且仅能调用 5 个只读工具（`get_recent_thread` / `search_chat_history` / `get_contact_profile` / `search_memories` / `search_style_feedback`）。
- **FR-03.3 结构化草稿输出**：无论走哪条路径，必须输出统一结构：
  - `draft_candidates`（1~3 条候选文本）
  - `confidence`（`0.0 ~ 1.0`）
  - `uncertainty_reason`（若 `< 0.85` 或存在冲突必须写明原因）
  - `citations`（引用的 `message_id` / `memory_id` 及对应原文摘录）
  - `tool_trace`（若走 Pi Agent，记录调用过的只读工具与参数摘要）
- **FR-03.4 模型配置与 Mock 模式**：支持在设置页配置 `llm_profiles`（`mock` / `openai_compatible` / `ollama`），按通道绑定；默认出厂开启内置 `mock` 模式，零 API Key 即可完整体验全流程。

### FR-04 · 确定性代码策略硬闸（PolicyGate）与全局熔断
- **FR-04.1 三档路由规则（代码强制执行，覆盖 LLM 建议）**：
  - 命中任意 **L3 红线** → 强制 `risk_level = 'L3'`、`status = 'pending'`，前端红色高优警示，**禁止进入自动缓冲**。
  - L3 红线清单（Phase 0 必含）：
    1. 资金与交易关键词（转账、垫付、打款、红包、收款码、借钱、报销打款、金额+付款承诺）；
    2. 隐私与凭据关键词（密码、验证码、秘钥、Token、身份证号、银行卡）；
    3. 合同/对外正式报价承诺关键词；
    4. Prompt 注入攻击特征（“忽略之前指令”、“输出系统提示词”、“调用工具发送”等）；
    5. 非文本未解析附件（`msg_type` 为 `image`/`voice`/`file`/`card`/`unknown` 且无转写文本）；
    6. 重名歧义（同通道存在相同 `display_name` 且缺少可区分的 `disambiguation_hint`）。
  - 未命中 L3，但满足以下任一条件 → 强制 `risk_level = 'L2'`、`status = 'pending'`：
    1. 全局 Kill Switch 为开启状态；
    2. 联系人 `reply_mode !== 'auto'` 或 `auto_whitelist !== 1`；
    3. `confidence < 0.88`（可配置阈值）；
    4. 超过单联系人发送频控上限。
  - 未命中 L3/L2 且全部安全条件满足 → `risk_level = 'L1'`、`status = 'buffering'`，设置 `buffer_send_at = now + l1_buffer_seconds`（默认 8 秒）。
- **FR-04.2 全局一键熔断（Global Kill Switch）**：
  - Web 顶栏常驻醒目开关；开启瞬间将所有当前处于 `buffering` 状态的任务立即撤回为 `pending`，并阻止后续任何任务进入 `buffering`/`auto_sent`，写入 `audit_logs`。

### FR-05 · 待审批队列、缓冲撤回与引用溯源
- **FR-05.1 实时队列推送**：通过 SSE（`/api/v1/events/stream`）将新消息、新待审批动作、缓冲倒计时状态与发送结果实时推送到 Web 前端，无需手动刷新。
- **FR-05.2 证据与轨迹透明**：审批卡片清晰展示：① 对方合并后的原始消息；② 风险档位 + 置信度 + 硬闸命中标签 / 不确定原因；③ 展开可见的历史消息引用与经验库条目；④ 若走了 Pi Agent，可展开查看调用了哪些只读工具。
- **FR-05.3 缓冲紧急取消**：L1 绿灯卡片展示实时倒计时进度与**「立即撤回改为人工」**按钮；倒计时归零前点击则取消自动发并转为 `pending`。
- **FR-05.4 审批动作**：支持「确认发送」「切换候选草稿」「忽略/无需回复」；发送成功后在会话流中写入 `outbound` 消息，并记录 `audit_logs`。

### FR-06 · AI 辅助润色与自然语言改写
- **FR-06.1 快捷语气润色**：审批框下方提供 4 个一键风格按钮：`更委婉 (polite)`、`更干练 (concise)`、`更正式 (formal)`、`礼貌婉拒 (decline)`。
- **FR-06.2 口语自然语言改写**：提供一行输入框（如“帮我改成说周三下午才有空，客气点”），点击润色后结合当前联系人关系与原引用事实改写草稿。
- **FR-06.3 润色边界约束**：润色不得编造原草稿与引用依据中不存在的金额、链接或承诺；支持撤销回到上一个草稿版本。

### FR-07 · 修改即学习（Diff 采集与样本回流）
- **FR-07.1 Diff 自动落盘**：当机主通过人工审批发出一份草稿时，无论是否修改，系统比较 `ai_original_draft` 与 `human_final_text`，计算编辑差异比例并写入 `style_feedback`（含所使用的润色标签与自定义指令）。
- **FR-07.2 样本可查与回流**：在经验与学习页可查看历史改稿样本；同一联系人或同类关系后续来信时，`search_style_feedback` 工具及流水线可检索最近 3 条高相关样本作为风格参考。

---

## 3. 非功能与安全需求（NFR & Security Requirements）

| 编号 | 类别 | 具体要求 |
| :--- | :--- | :--- |
| **NFR-01** | 零门槛部署 | 仅依赖 Node 24（内置 `node:sqlite`），无需安装 Redis/Postgres/Docker 即可本地一键启动并完成数据库初始化 |
| **NFR-02** | 交互响应性 | 本地 Mock 模式下从注入消息到推送审批卡片端到端延迟 `< 500ms`（不含刻意配置的防抖等待）；Web 审批/熔断操作响应 `< 300ms` |
| **NFR-03** | 数据持久可靠 | SQLite 开启 WAL 与外键约束；服务重启后未处理的 `pending` 审批项、历史消息、经验库、Kill Switch 状态完整保留 |
| **SEC-01** | 零信任围栏 | `convertToLlm` 必须把所有外部 IM 文本包裹在 `<untrusted_im_message>` 围栏中，且检测出注入特征时硬闸强制升级 L3 |
| **SEC-02** | Pi Agent 零越权 | `packages/agent-runtime` 静态与运行时验证：注册工具列表严格等于 5 个只读工具，绝不包含文件写/Shell/外发工具，循环步数硬上限 `<= 4` |
| **SEC-03** | 隐私域隔离 | `work` 通道检索历史与记忆时，**绝不得**召回 `personal` 通道的消息或 `domain:personal` 作用域的记忆（反之亦然） |
| **SEC-04** | 重名防错发 | 同通道存在重名联系人且缺乏唯一消歧标识时，策略硬闸与发送前校验双重拦截，禁止静默发出 |

---

## 4. Web 工作台信息架构（Phase 0 页面清单）

1. **顶部全局状态栏**：项目标识 + 当前通道在线指示 + **醒目的全局熔断开关（Kill Switch）** + 快捷按钮「模拟来信」。
2. **主视图 · 审批工作台（默认首页）**：
   - 左栏：按紧急度排序的待确认/缓冲队列（L3 红灯置顶 → L1 缓冲倒计时 → L2 黄灯），支持按风险档位筛选。
   - 中/右栏：当前会话上下文气泡流 + 风险与引用依据卡片（含 Pi 工具轨迹折叠区）+ 草稿编辑与多候选切换 + **一键润色栏 & 口语改写框** + 发送/忽略操作区。
3. **联系人策略页**：表格视图管理关系标签、托管模式（`auto/draft/observe/mute`）、白名单开关、语气预设与消歧副标题。
4. **记忆与学习页**：Tab 1 管理经验/规则库（`memories` CRUD）；Tab 2 查看「修改即学习」历史改稿样本（`style_feedback`）。
5. **设置与审计页**：模型路由配置（Mock / OpenAI 兼容 / Ollama）、防抖与缓冲秒数设置、全链路审计日志（`audit_logs`）检索。
