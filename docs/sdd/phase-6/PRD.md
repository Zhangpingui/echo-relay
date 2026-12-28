# Phase 6 PRD · 活体工作进展记忆层与核心工作大盘（Live Work-Progress Memory）

- **版本**：v1.0（已冻结 · 对应用户拍板方案 2：离线增量对账 + 白名单授权项目受控浅探）
- **状态**：实施中
- **核心目标**：补齐 EchoRelay 第 5 块记忆——**「当前工作进展」**，使助手不仅知道“你平时怎么说话 / 静态规则是什么”，还能在严格零信任与 4 级受众权限边界内，基于带时间戳与可信度声明的「核心工作大盘」回复同事的进度追问。

---

## 1. 核心架构原则（不可妥协）

1. **权威工作台账与静态记忆物理分离**：活体工作进展绝不写入静态 `memories` 表（避免新旧快照在 FTS5/向量检索中打架，并杜绝外部文档经 `memories` 绕过安全围栏）。统一落库至独立表 `work_items`、`work_progress_snapshots`、`work_drifts`、`work_reconcile_runs`。
2. **脚本定数字与健康度，模型只做受约束解读**：提交频次、陈旧时长、脏工作区状态与健康等级（`green / amber / red / frozen`）由确定性代码计算；摘要生成受本项目白名单证据约束，严禁编造指标或篡改健康度。
3. **机主锁定项最高权威**：自动对账与浅探只更新 `auto_*` 字段，**永远不覆盖**机主手动填写的「对外口径 (`ownerStatement`)」「预计交付 (`ownerEta`)」「可见级别 (`visibility`)」。
4. **守住 SEC-02 与零泄密红线**：Pi Agent 仅增加第 6 个严格只读数据库工具 `query_work_dashboard`（闭包锁定 `privacyDomain + contactId + allowedProjectIds + maxVisibility`）；任何文件系统/Git 元数据采集均由服务端编排层受控执行，且对非白名单路径、符号链接逃逸、`.env`/私钥/源码正文严格拒绝。

---

## 2. 功能需求（Functional Requirements）

### FR-601 · 工作大盘台账与有限阶段枚举（`work_items`）
- 机主可显式登记、编辑、删除工作项目（`kind`: `product | business | infra | personal`），不同 `kind` 对应受控阶段枚举（如 `product`: `构思 / 在建 / 试运行 / 生产中 / 维护 / 冻结`），并绑定白名单本地目录（`workspaceRoots`）、检索别名（`aliases`）、健康度（`health`）、对外口径（`ownerStatement`）、预计交付（`ownerEta`）、下一步（`nextStep`）与阻塞项（`blockers`）。
- 扫描器**绝不自动把未登记目录建为正式项目**。

### FR-602 · 原子 Supersede 快照与可信度头（`work_progress_snapshots` + `work_reconcile_runs`）
- 每个项目任意时刻仅有唯一一条 `is_current = 1` 的当前快照（SQLite 部分唯一索引强制约束），新快照通过事务原子置旧版 `is_current = 0` 并记录 `supersedes_id`；历史版本保留作只读审计时间线。
- 每次对账记录 `sources_total / sources_ok / sources_json / started_at / finished_at`，大盘接口输出**可信度声明**（如源是否完整、距上次对账多少分钟、`trustDegraded`）。

### FR-603 · 两阶段增量对账器（Stage A 0-Token 门控 + Stage B 脱敏蒸馏）
- **Stage A（0 Token）**：定时（默认每 60 分钟，静默时段跳过）或手动触发；仅对已登记且通过 `realpath` 校验的白名单目录采集轻量元数据（`git rev-parse --abbrev-ref HEAD`、`git rev-parse HEAD`、`git status --porcelain` 计数、`git log -n 5 --format=%h|%cI|%s`、白名单 `STATUS.md / TODO.md` 文件 `mtime` 与脱敏前 2KB 摘录）以及同隐私域近 48h 提及该项目别名的站内工作聊天线索，计算确定性 `fingerprint` 与健康度。
- **Stage B（增量更新）**：若 `fingerprint` 未变，跳过写入（0 额外开销）；若工作区刚在 10 分钟内热修改（dirty WIP），仅标记「本地修改中」不误判阻塞；有实质变化时生成脱敏内部摘要（`autoSummary`）与对外宏观摘要（`externalSummary`），并原子替换当前快照。

### FR-604 · 漂移检测队列（`work_drifts`）
- 对账过程中自动检测并落库漂移项（如：已登记目录丢失/不可达、工作区脏态持续超 24h、活跃项目超硬过期无进展、或存在待关注冲突）。
- 支持 `ack`（知道了先放着，条件不变不再重复打扰）、`resolve`（标为已处理，若条件仍在则下轮自动重开），以及条件自然消失后的**自动收敛**。

### FR-605 · 4 级受众权限（ACL）与联系人项目绑定
- 每条工作项目具备 `visibility`：`private_only`（仅机主看板，永不进 IM）、`team_internal`（仅授权该项目的同事/老板）、`cross_dept_summary`（跨部门宏观脱敏摘要）、`external_safe`（仅机主手动签发的 `ownerStatement`）。
- 联系人新增 `allowedProjectIds` 绑定字段；`client / unknown` 或群聊在未显式绑定且无 `external_safe` 口径时，**零返回**。

### FR-606 · 在线回复调用 + 方案 2 受控浅探（`probeRegisteredProjectShallow`）
- 收到新消息时，服务端先按 `(privacyDomain, contactId, relationTag, allowedProjectIds)` 过滤出该联系人有权看到的项目卡，预取进 `workflow` 或通过第 6 个只读工具 `query_work_dashboard` 提供给 `pi_agent_readonly`。
- **方案 2 受控浅探**：当且仅当满足全部 4 条件时，由服务端编排层（非 LLM）触发一次 `≤1500ms` 的纯 Git 元数据浅探：
  1. `settings.workShallowProbeEnabled === true`；
  2. 来信命中进度/状态/排期询问意图且匹配到某个**已登记且当前联系人有权访问**的项目；
  3. 该项目当前快照缺失或已超软过期时间（`workSoftTtlMinutes`，默认 90 分钟）；
  4. 项目已配置有效白名单 Git 目录。
- 浅探**只跑** `git rev-parse` / `git status -sb` / `git log -n 5 --oneline`（不读任意文件正文、不读 `.env`），脱敏后作为 `shallow_probe` 快照补丁入库（不覆写机主锁定项、不写入静态 `memories`），且**强制将本次回复标为 `onDemandProbeUsed = true` 降级至 L2 人工确认**。

### FR-607 · PolicyGate 5 道工作记忆硬闸门
- `WORKSPACE_LEAK_RISK`（**L3 强拦截**）：拦截外发草稿中泄露绝对文件路径（`/Users/...`、`/home/...`、`C:\...`）、高熵密钥（`sk-`/`ghp_`/`AKIA`）或原始代码块。
- `ON_DEMAND_WORKSPACE_PROBE`（**L2 强制待确认**）：任何依赖本次按需浅探结果生成的草稿，绝不走 L1 自动直发。
- `STALE_WORK_STATE`（**L2 强制待确认**）：引用了已超软过期时间的快照，或命中进度询问但大盘无新鲜证据时，强制转 L2。
- `WORK_BOARD_DEGRADED`（**L2 强制待确认**）：大盘最近一轮对账源不完整（`sourcesOk < sourcesTotal`）时，涉进度回复强制转 L2。
- `UNVERIFIED_ETA_OR_BLOCKER`（**L2 强制待确认**）：来信追问具体上线/完成时间（如“什么时候好/几点能/今天能上线吗/排期”）且对应项目未设置机主手动锁定的 `ownerEta` 时，强制转 L2 防止 AI 替机主违约承诺。

### FR-608 · 工作大盘 UI、联系人授权与改稿反哺闭环
- 在 `MemoriesView` 新增首个子 Tab **「工作大盘」**：顶部展示大盘可信度状态与「立即增量对账」按钮；中间为项目卡片（支持新增/编辑项目路径、阶段、可见级别、对外口径、ETA 快选胶囊、单项目刷新）；下方为可折叠「待处理漂移」队列（Ack / Resolve）。
- 在 `ContactsView` 联系人展开面板增加 **「授权查看的工作项目」** 勾选项。
- 在 `WorkbenchView` 审批区支持一键把改稿定稿同步回对应项目的 `ownerStatement`（零填表反哺）。

### FR-609 · 插件化只读外部大盘适配接口
- 预留只读 `WorkProgressProvider` 扩展点（支持可选配置 `ECHORELAY_EXTERNAL_WORK_SNAPSHOT_PATH` 导入外部只读 JSON 快照视图），不与内置台账强耦合。

---

## 3. 安全与非功能需求（SEC & NFR）

- **SEC-601（围栏隔离）**：所有工作进展快照与浅探输出进入 LLM Prompt 时必须包裹 `<untrusted_workspace_fact>` 围栏并转义闭合标签，防止仓库 `README` / `STATUS.md` / commit message 夹带间接 Prompt 注入。
- **SEC-602（路径与密钥硬红线）**：工作目录必须经 `realpathSync` 校验；强制忽略 `.env*`、`*.pem`、`*.key`、`*secret*`、`id_rsa*`、`id_ed25519*`；文本送库/送模型前强制脱敏绝对路径与密钥模式。
- **SEC-603（SEC-02 只读边界守恒）**：`READONLY_AGENT_TOOL_NAMES` 严格保持 6 个只读 DB 工具，绝不向 Pi Agent 暴露 `bash` / `fs_read` / `write_memory`。
- **NFR-601（延迟预算）**：大盘查库增量 `<20ms`；方案 2 受控浅探严格超时 `≤1500ms`，超时优雅降级到旧快照或诚实兜底草稿，绝不阻塞 `contactBatchChains`。

---

## 4. 本阶段明确不做（Out of Scope）

1. 不允许外部 IM 消息触发任意未登记目录扫描或全盘文件内容读取。
2. 不自动把扫描或聊天碎片直接写入静态 `memories` 表（晋升仍须人工确认）。
3. 不在 Phase 6A 内置强绑定第三方 SaaS 认证（飞书多维表格/Jira/Linear OAuth 留至后续插件扩展）。
