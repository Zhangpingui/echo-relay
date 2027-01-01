import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EmbeddingProfile, LlmProfile, SystemSettings } from "@echo-relay/shared";
import { computeDeterministicEmbedding, serializeEmbedding } from "../pipeline/embeddings.js";

export const DEFAULT_EMBEDDING_PROFILE: EmbeddingProfile = {
  provider: "mock_deterministic",
  model: "mock-embed-v1",
};

export const DEFAULT_LLM_PROFILES: LlmProfile[] = [
  {
    id: "default",
    name: "Built-in Mock (Zero-Key Demo)",
    provider: "mock",
    fastModel: "mock-fast",
    strongModel: "mock-strong",
    allowedDomains: ["work", "personal"],
  },
  {
    id: "ollama-local",
    name: "Local Ollama (Privacy First)",
    provider: "ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    fastModel: "qwen2.5:7b",
    strongModel: "qwen2.5:14b",
    allowedDomains: ["work", "personal"],
  },
  {
    id: "openai-compat",
    name: "OpenAI Compatible (BYOK)",
    provider: "openai_compatible",
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    fastModel: "gpt-4o-mini",
    strongModel: "gpt-4o",
    allowedDomains: ["work", "personal"],
  },
];

export const DEFAULT_SYSTEM_SETTINGS: SystemSettings = {
  globalKillSwitch: false,
  debounceMs: 3000,
  l1BufferSeconds: 8,
  l1ConfidenceThreshold: 0.88,
  maxSendsPerContactPerHour: 20,
  llmProfiles: DEFAULT_LLM_PROFILES,
  embeddingProfile: DEFAULT_EMBEDDING_PROFILE,
  replyDisclosureEnabled: true,
  replyDisclosureTag: "【AI助手代回】",
  replyDisclosureMode: "all",
  replyDisclosurePosition: "prefix",
  presenceMode: "away",
  l1OnlyWhenAway: false,
  quietHoursEnabled: false,
  quietHoursStart: "22:30",
  quietHoursEnd: "08:30",
  groupReplyPolicy: "mention_or_keyword",
  ownerAliases: ["我", "本人"],
  groupTriggerKeywords: ["帮我看下", "帮忙看", "有空吗", "进度如何", "确认一下", "链接发"],
  desktopOverlayEnabled: true,
  desktopOverlayPinIdle: false,
  desktopPrivacyMode: "sender_only",
  desktopNotifyL1: true,
  desktopNotifySound: false,
  desktopSuppressInFocus: true,
  workScanEnabled: true,
  workScanIntervalMinutes: 60,
  workSoftTtlMinutes: 90,
  workHardTtlMinutes: 720,
  workShallowProbeEnabled: true,
};

export function openDatabase(dbPath: string = ":memory:"): DatabaseSync {
  const isMemory = dbPath === ":memory:";
  if (!isMemory) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  if (!isMemory) {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
  }
  db.exec("PRAGMA foreign_keys = ON;");

  initializeSchema(db);
  ensureBaseFixtures(db);
  return db;
}

export function initializeSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS channels (
      id              TEXT PRIMARY KEY,
      platform        TEXT NOT NULL,
      adapter_type    TEXT NOT NULL,
      display_name    TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'offline',
      privacy_domain  TEXT NOT NULL DEFAULT 'personal',
      llm_profile_id  TEXT NOT NULL DEFAULT 'default',
      default_mode    TEXT NOT NULL DEFAULT 'draft',
      config_json     TEXT NOT NULL DEFAULT '{}',
      last_heartbeat  TEXT,
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS contacts (
      id                   TEXT PRIMARY KEY,
      channel_id           TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      external_id          TEXT NOT NULL,
      chat_type            TEXT NOT NULL DEFAULT 'direct',
      display_name         TEXT NOT NULL,
      disambiguation_hint  TEXT NOT NULL DEFAULT '',
      relation_tag         TEXT NOT NULL DEFAULT 'unknown',
      reply_mode           TEXT NOT NULL DEFAULT 'draft',
      tone_preset          TEXT NOT NULL DEFAULT 'natural',
      custom_instructions  TEXT NOT NULL DEFAULT '',
      auto_whitelist       INTEGER NOT NULL DEFAULT 0,
      created_at           TEXT NOT NULL,
      updated_at           TEXT NOT NULL,
      UNIQUE(channel_id, external_id)
    );

    CREATE TABLE IF NOT EXISTS messages (
      id               TEXT PRIMARY KEY,
      channel_id       TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      contact_id       TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
      external_msg_id  TEXT NOT NULL,
      direction        TEXT NOT NULL,
      sender_name      TEXT NOT NULL,
      msg_type         TEXT NOT NULL DEFAULT 'text',
      content          TEXT NOT NULL,
      raw_meta_json    TEXT NOT NULL DEFAULT '{}',
      batch_id         TEXT,
      created_at       TEXT NOT NULL,
      ingested_at      TEXT NOT NULL,
      UNIQUE(channel_id, external_msg_id)
    );

    CREATE TABLE IF NOT EXISTS draft_queue (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      message_id UNINDEXED,
      contact_id UNINDEXED,
      sender_name,
      content,
      tokenize = 'trigram'
    );

    CREATE TABLE IF NOT EXISTS pending_actions (
      id                  TEXT PRIMARY KEY,
      channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      contact_id          TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
      trigger_batch_id    TEXT NOT NULL,
      trigger_summary     TEXT NOT NULL,
      execution_path      TEXT NOT NULL DEFAULT 'workflow',
      tool_trace_json     TEXT NOT NULL DEFAULT '[]',
      risk_level          TEXT NOT NULL,
      confidence          REAL NOT NULL,
      uncertainty_reason  TEXT NOT NULL DEFAULT '',
      policy_hits_json    TEXT NOT NULL DEFAULT '[]',
      citations_json      TEXT NOT NULL DEFAULT '[]',
      draft_candidates    TEXT NOT NULL DEFAULT '[]',
      selected_draft      TEXT NOT NULL,
      status              TEXT NOT NULL DEFAULT 'pending',
      buffer_send_at      TEXT,
      final_sent_text     TEXT,
      external_sent_id    TEXT,
      created_at          TEXT NOT NULL,
      updated_at          TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memories (
      id               TEXT PRIMARY KEY,
      memory_type      TEXT NOT NULL,
      scope            TEXT NOT NULL DEFAULT 'global',
      title            TEXT NOT NULL,
      content          TEXT NOT NULL,
      priority         INTEGER NOT NULL DEFAULT 50,
      embedding_blob   BLOB,
      enabled          INTEGER NOT NULL DEFAULT 1,
      expires_at       TEXT,
      created_at       TEXT NOT NULL,
      updated_at       TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      memory_id UNINDEXED,
      title,
      content,
      tokenize = 'trigram'
    );

    CREATE TABLE IF NOT EXISTS style_feedback (
      id                  TEXT PRIMARY KEY,
      action_id           TEXT NOT NULL REFERENCES pending_actions(id) ON DELETE CASCADE,
      contact_id          TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
      relation_tag        TEXT NOT NULL,
      incoming_text       TEXT NOT NULL,
      ai_original_draft   TEXT NOT NULL,
      human_final_text    TEXT NOT NULL,
      polish_tag          TEXT NOT NULL DEFAULT '',
      user_instruction    TEXT NOT NULL DEFAULT '',
      edit_distance_ratio REAL NOT NULL DEFAULT 0.0,
      created_at          TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id           TEXT PRIMARY KEY,
      event_type   TEXT NOT NULL,
      channel_id   TEXT,
      action_id    TEXT,
      detail_json  TEXT NOT NULL,
      created_at   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS system_settings (
      key          TEXT PRIMARY KEY,
      value_json   TEXT NOT NULL,
      updated_at   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS message_embeddings (
      message_id     TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      embedding_blob BLOB NOT NULL,
      model          TEXT NOT NULL,
      created_at     TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS learning_suggestions (
      id                  TEXT PRIMARY KEY,
      fingerprint         TEXT NOT NULL UNIQUE,
      suggestion_type     TEXT NOT NULL,
      contact_id          TEXT REFERENCES contacts(id) ON DELETE SET NULL,
      relation_tag        TEXT,
      scope               TEXT NOT NULL DEFAULT 'global',
      title               TEXT NOT NULL,
      content             TEXT NOT NULL,
      proposed_tone       TEXT,
      evidence_count      INTEGER NOT NULL DEFAULT 1,
      evidence_action_ids TEXT NOT NULL DEFAULT '[]',
      status              TEXT NOT NULL DEFAULT 'pending',
      created_at          TEXT NOT NULL,
      updated_at          TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_messages_contact_created
      ON messages(contact_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_batch
      ON messages(batch_id);
    CREATE INDEX IF NOT EXISTS idx_contacts_channel_name
      ON contacts(channel_id, display_name);
    CREATE INDEX IF NOT EXISTS idx_pending_actions_status
      ON pending_actions(status, risk_level, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_pending_actions_contact_status
      ON pending_actions(contact_id, status);
    CREATE INDEX IF NOT EXISTS idx_style_feedback_contact
      ON style_feedback(contact_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_created
      ON audit_logs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_learning_suggestions_status
      ON learning_suggestions(status, created_at DESC);

    CREATE TABLE IF NOT EXISTS work_items (
      id                   TEXT PRIMARY KEY,
      slug                 TEXT NOT NULL UNIQUE,
      name                 TEXT NOT NULL,
      kind                 TEXT NOT NULL DEFAULT 'product',
      stage                TEXT NOT NULL DEFAULT '在建',
      health               TEXT NOT NULL DEFAULT 'green',
      privacy_domain       TEXT NOT NULL DEFAULT 'work',
      visibility           TEXT NOT NULL DEFAULT 'team_internal',
      workspace_roots_json TEXT NOT NULL DEFAULT '[]',
      aliases_json         TEXT NOT NULL DEFAULT '[]',
      owner_statement      TEXT NOT NULL DEFAULT '',
      owner_eta            TEXT NOT NULL DEFAULT '',
      next_step            TEXT NOT NULL DEFAULT '',
      blockers_json        TEXT NOT NULL DEFAULT '[]',
      active               INTEGER NOT NULL DEFAULT 1,
      created_at           TEXT NOT NULL,
      updated_at           TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS work_progress_snapshots (
      id                 TEXT PRIMARY KEY,
      work_item_id       TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
      version            INTEGER NOT NULL,
      supersedes_id      TEXT REFERENCES work_progress_snapshots(id) ON DELETE SET NULL,
      is_current         INTEGER NOT NULL DEFAULT 1,
      source_coverage    TEXT NOT NULL DEFAULT 'full_reconcile',
      fingerprint        TEXT NOT NULL DEFAULT '',
      auto_summary       TEXT NOT NULL DEFAULT '',
      external_summary   TEXT NOT NULL DEFAULT '',
      health             TEXT NOT NULL DEFAULT 'green',
      blockers_json      TEXT NOT NULL DEFAULT '[]',
      evidence_refs_json TEXT NOT NULL DEFAULT '[]',
      sources_ok         INTEGER NOT NULL DEFAULT 0,
      sources_total      INTEGER NOT NULL DEFAULT 0,
      confidence         REAL NOT NULL DEFAULT 0.85,
      observed_at        TEXT NOT NULL,
      last_verified_at   TEXT,
      created_at         TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_work_snapshots_current
      ON work_progress_snapshots(work_item_id) WHERE is_current = 1;
    CREATE INDEX IF NOT EXISTS idx_work_snapshots_item_ver
      ON work_progress_snapshots(work_item_id, version DESC);

    CREATE TABLE IF NOT EXISTS work_drifts (
      id            TEXT PRIMARY KEY,
      work_item_id  TEXT REFERENCES work_items(id) ON DELETE CASCADE,
      drift_type    TEXT NOT NULL,
      severity      TEXT NOT NULL DEFAULT 'normal',
      title         TEXT NOT NULL,
      detail        TEXT NOT NULL DEFAULT '',
      status        TEXT NOT NULL DEFAULT 'open',
      fingerprint   TEXT NOT NULL UNIQUE,
      first_seen_at TEXT NOT NULL,
      last_seen_at  TEXT NOT NULL,
      resolved_at   TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_work_drifts_status
      ON work_drifts(status, severity, last_seen_at DESC);

    CREATE TABLE IF NOT EXISTS work_reconcile_runs (
      id                  TEXT PRIMARY KEY,
      scope               TEXT NOT NULL DEFAULT 'full',
      target_work_item_id TEXT,
      started_at          TEXT NOT NULL,
      finished_at         TEXT NOT NULL,
      ok                  INTEGER NOT NULL DEFAULT 1,
      sources_total       INTEGER NOT NULL DEFAULT 0,
      sources_ok          INTEGER NOT NULL DEFAULT 0,
      sources_json        TEXT NOT NULL DEFAULT '[]',
      scanned_items       INTEGER NOT NULL DEFAULT 0,
      changed_items       INTEGER NOT NULL DEFAULT 0,
      drifts_open         INTEGER NOT NULL DEFAULT 0,
      error               TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_work_reconcile_runs_started
      ON work_reconcile_runs(started_at DESC);
  `);

  // Safe transactional additive migrations for existing SQLite databases (P2-02)
  db.exec("BEGIN IMMEDIATE");
  try {
    const ensureColumn = (table: string, col: string, ddl: string): void => {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === col)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl};`);
      }
    };

    ensureColumn("pending_actions", "trigger_external_msg_id", "trigger_external_msg_id TEXT");
    ensureColumn("pending_actions", "ax_claimed", "ax_claimed INTEGER NOT NULL DEFAULT 0");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_ax_trigger_once ON pending_actions(contact_id, trigger_external_msg_id) WHERE ax_claimed = 1");
    // Older releases reserved only AX sends. Preserve any existing reservation
    // and protect identifiable sends upgraded from other adapters as well.
    db.exec(`
      UPDATE OR IGNORE pending_actions SET ax_claimed=1
      WHERE ax_claimed=0 AND trigger_external_msg_id IS NOT NULL
        AND (status IN ('approved','auto_sent') OR
          (status='sending' AND channel_id IN (SELECT id FROM channels WHERE platform!='simulator')) OR
          (status='failed' AND instr(policy_hits_json, '"SEND_OUTCOME_UNKNOWN"')>0))
    `);
    ensureColumn(
      "contacts",
      "allowed_project_ids_json",
      "allowed_project_ids_json TEXT NOT NULL DEFAULT '[]'",
    );
    migrateWeComLocalProfiles(db);
    ensureColumn(
      "style_feedback",
      "work_item_ids_json",
      "work_item_ids_json TEXT NOT NULL DEFAULT '[]'",
    );
    ensureColumn(
      "work_progress_snapshots",
      "last_verified_at",
      "last_verified_at TEXT",
    );
    ensureColumn(
      "work_reconcile_runs",
      "scope",
      "scope TEXT NOT NULL DEFAULT 'full'",
    );
    ensureColumn(
      "work_reconcile_runs",
      "target_work_item_id",
      "target_work_item_id TEXT",
    );

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

// Only rule suggestions cross a binding boundary. Messages, approvals and
// permissions continue to reference the original contact, never a profile.
function migrateWeComLocalProfiles(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wecom_local_profiles'").get()) return;
  db.exec(`
    CREATE TABLE wecom_local_profiles (
      id                       TEXT PRIMARY KEY,
      suggested_reply_mode     TEXT NOT NULL,
      suggested_auto_whitelist INTEGER NOT NULL,
      created_at               TEXT NOT NULL
    );
    CREATE TABLE wecom_local_profile_bindings (
      contact_id TEXT PRIMARY KEY REFERENCES contacts(id) ON DELETE CASCADE,
      profile_id TEXT NOT NULL REFERENCES wecom_local_profiles(id) ON DELETE CASCADE,
      bound_at   TEXT NOT NULL,
      retired_at TEXT
    );
    CREATE UNIQUE INDEX idx_wecom_one_current_binding
      ON wecom_local_profile_bindings(profile_id) WHERE retired_at IS NULL;
  `);

  // Before profiles, the only evidence of an explicit default-draft bind
  // was its audit entry. Leave unconfigured captures available for rebind.
  const rows = db.prepare(`
    SELECT id, reply_mode, auto_whitelist, updated_at FROM contacts
    WHERE channel_id='wecom-local' AND external_id GLOB 'ax2_?*'
      AND (reply_mode!='draft' OR auto_whitelist!=0 OR relation_tag!='unknown'
        OR custom_instructions!='' OR tone_preset!='natural' OR allowed_project_ids_json!='[]'
        OR id IN (
          SELECT json_extract(detail_json, '$.contactId') FROM audit_logs
          WHERE channel_id='wecom-local' AND event_type='wecom_contact_bound' AND json_valid(detail_json)
        ))
  `).all();
  const addProfile = db.prepare(`
    INSERT INTO wecom_local_profiles (id, suggested_reply_mode, suggested_auto_whitelist, created_at)
    VALUES (?, ?, ?, ?)
  `);
  const addBinding = db.prepare(`
    INSERT INTO wecom_local_profile_bindings (contact_id, profile_id, bound_at) VALUES (?, ?, ?)
  `);
  for (const row of rows) {
    const id = `wcp_${randomUUID()}`;
    addProfile.run(id, row.reply_mode, row.auto_whitelist, row.updated_at);
    addBinding.run(row.id, id, row.updated_at);
  }
}

export function ensureBaseFixtures(db: DatabaseSync): void {
  const now = new Date().toISOString();

  const insertChannel = db.prepare(`
    INSERT OR IGNORE INTO channels (
      id, platform, adapter_type, display_name, status, privacy_domain,
      llm_profile_id, default_mode, config_json, last_heartbeat, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const baseChannels = [
    [
      "sim-work",
      "simulator",
      "builtin",
      "工作仿真通道 (Simulator · Work)",
      "online",
      "work",
      "default",
      "draft",
      JSON.stringify({ description: "Phase 0 内置工作隐私域仿真通道" }),
      now,
      now,
      now,
    ],
    [
      "sim-personal",
      "simulator",
      "builtin",
      "生活仿真通道 (Simulator · Personal)",
      "online",
      "personal",
      "default",
      "draft",
      JSON.stringify({ description: "Phase 0 内置个人隐私域仿真通道" }),
      now,
      now,
      now,
    ],
    [
      "feishu-main",
      "feishu",
      "builtin",
      "飞书官方应用 (Feishu WS)",
      "offline",
      "work",
      "default",
      "draft",
      JSON.stringify({ description: "飞书官方长连接与手机审批卡片通道（未配置凭证时保持离线）" }),
      null,
      now,
      now,
    ],
    [
      "wecom-local",
      "wecom",
      "external_bridge",
      "企业微信本机桥 (WeCom External Bridge)",
      "offline",
      "work",
      "default",
      "draft",
      JSON.stringify({ description: "通过 Bridge WS Protocol v1 接入本机企微外挂桥（默认草稿模式）" }),
      null,
      now,
      now,
    ],
    [
      "wecom-app",
      "wecom",
      "builtin",
      "企业微信官方应用 (WeCom App API)",
      "offline",
      "work",
      "default",
      "draft",
      JSON.stringify({ description: "企业微信自建应用。发送需要企业与应用凭证，接收还需配置加密回调。" }),
      null,
      now,
      now,
    ],
    [
      "qq-onebot",
      "qq",
      "onebot_v11",
      "QQ 协议端 (OneBot v11)",
      "offline",
      "personal",
      "default",
      "draft",
      JSON.stringify({ description: "标准 OneBot v11 反向 WS 协议端接入（默认草稿模式 + 防风控节流）" }),
      null,
      now,
      now,
    ],
    [
      "wechat-isolated",
      "wechat",
      "external_bridge",
      "个人微信隔离桥 (WeChat Read-Only)",
      "offline",
      "personal",
      "default",
      "draft",
      JSON.stringify({ description: "个人微信严格只读隔离通道，物理禁止自动外发，仅辅助起草与复制" }),
      null,
      now,
      now,
    ],
  ];

  for (const ch of baseChannels) {
    insertChannel.run(...ch);
  }

  const insertSetting = db.prepare(`
    INSERT OR IGNORE INTO system_settings (key, value_json, updated_at)
    VALUES (?, ?, ?)
  `);

  const defaults: Array<[string, unknown]> = [
    ["global_kill_switch", DEFAULT_SYSTEM_SETTINGS.globalKillSwitch],
    ["debounce_ms", DEFAULT_SYSTEM_SETTINGS.debounceMs],
    ["l1_buffer_seconds", DEFAULT_SYSTEM_SETTINGS.l1BufferSeconds],
    ["l1_confidence_threshold", DEFAULT_SYSTEM_SETTINGS.l1ConfidenceThreshold],
    ["max_sends_per_contact_per_hour", DEFAULT_SYSTEM_SETTINGS.maxSendsPerContactPerHour],
    ["llm_profiles", DEFAULT_SYSTEM_SETTINGS.llmProfiles],
    ["embedding_profile", DEFAULT_EMBEDDING_PROFILE],
    ["reply_disclosure_enabled", DEFAULT_SYSTEM_SETTINGS.replyDisclosureEnabled],
    ["reply_disclosure_tag", DEFAULT_SYSTEM_SETTINGS.replyDisclosureTag],
    ["reply_disclosure_mode", DEFAULT_SYSTEM_SETTINGS.replyDisclosureMode],
    ["reply_disclosure_position", DEFAULT_SYSTEM_SETTINGS.replyDisclosurePosition],
    ["presence_mode", DEFAULT_SYSTEM_SETTINGS.presenceMode],
    ["l1_only_when_away", DEFAULT_SYSTEM_SETTINGS.l1OnlyWhenAway],
    ["quiet_hours_enabled", DEFAULT_SYSTEM_SETTINGS.quietHoursEnabled],
    ["quiet_hours_start", DEFAULT_SYSTEM_SETTINGS.quietHoursStart],
    ["quiet_hours_end", DEFAULT_SYSTEM_SETTINGS.quietHoursEnd],
    ["group_reply_policy", DEFAULT_SYSTEM_SETTINGS.groupReplyPolicy],
    ["owner_aliases", DEFAULT_SYSTEM_SETTINGS.ownerAliases],
    ["group_trigger_keywords", DEFAULT_SYSTEM_SETTINGS.groupTriggerKeywords],
    ["desktop_overlay_enabled", DEFAULT_SYSTEM_SETTINGS.desktopOverlayEnabled],
    ["desktop_overlay_pin_idle", DEFAULT_SYSTEM_SETTINGS.desktopOverlayPinIdle],
    ["desktop_privacy_mode", DEFAULT_SYSTEM_SETTINGS.desktopPrivacyMode],
    ["desktop_notify_l1", DEFAULT_SYSTEM_SETTINGS.desktopNotifyL1],
    ["desktop_notify_sound", DEFAULT_SYSTEM_SETTINGS.desktopNotifySound],
    ["desktop_suppress_in_focus", DEFAULT_SYSTEM_SETTINGS.desktopSuppressInFocus],
    ["work_scan_enabled", DEFAULT_SYSTEM_SETTINGS.workScanEnabled],
    ["work_scan_interval_minutes", DEFAULT_SYSTEM_SETTINGS.workScanIntervalMinutes],
    ["work_soft_ttl_minutes", DEFAULT_SYSTEM_SETTINGS.workSoftTtlMinutes],
    ["work_hard_ttl_minutes", DEFAULT_SYSTEM_SETTINGS.workHardTtlMinutes],
    ["work_shallow_probe_enabled", DEFAULT_SYSTEM_SETTINGS.workShallowProbeEnabled],
  ];

  for (const [key, val] of defaults) {
    insertSetting.run(key, JSON.stringify(val), now);
  }
}

export function seedDemoDataIfEmpty(db: DatabaseSync): boolean {
  const contactCountRow = db
    .prepare("SELECT COUNT(*) as cnt FROM contacts")
    .get() as { cnt: number };
  const memoryCountRow = db
    .prepare("SELECT COUNT(*) as cnt FROM memories")
    .get() as { cnt: number };

  if (contactCountRow.cnt > 0 || memoryCountRow.cnt > 0) {
    return false;
  }

  const now = Date.now();
  const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();

  const insertContact = db.prepare(`
    INSERT OR IGNORE INTO contacts (
      id, channel_id, external_id, chat_type, display_name, disambiguation_hint,
      relation_tag, reply_mode, tone_preset, custom_instructions, auto_whitelist,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const demoContacts = [
    [
      "ct-demo-wang",
      "sim-work",
      "sim_wang_boss",
      "direct",
      "王经理",
      "研发一部-负责人",
      "boss",
      "draft",
      "formal",
      "涉及排期调整、预算或对外承诺必须等我亲自确认，语气简洁专业。",
      0,
      iso(-86_400_000),
      iso(-3_600_000),
    ],
    [
      "ct-demo-li",
      "sim-work",
      "sim_li_colleague",
      "direct",
      "李同学",
      "测试组-QA",
      "colleague",
      "auto",
      "concise",
      "常规测试环境链接和构建文档可直接回复。",
      1,
      iso(-86_400_000),
      iso(-3_600_000),
    ],
    [
      "ct-demo-chen",
      "sim-work",
      "sim_chen_client",
      "direct",
      "陈总",
      "华南合作方",
      "client",
      "draft",
      "polite",
      "任何报价、合同条款或交付日期承诺一律严禁擅自拍板。",
      0,
      iso(-86_400_000),
      iso(-3_600_000),
    ],
    [
      "ct-demo-xiaoming",
      "sim-personal",
      "sim_xiaoming_friend",
      "direct",
      "小明",
      "大学室友",
      "friend",
      "draft",
      "casual",
      "私聊轻松口语即可，切勿泄露任何公司项目信息。",
      0,
      iso(-86_400_000),
      iso(-3_600_000),
    ],
  ];

  for (const c of demoContacts) {
    insertContact.run(...c);
  }

  const insertMemory = db.prepare(`
    INSERT OR IGNORE INTO memories (
      id, memory_type, scope, title, content, priority, embedding_blob, enabled, expires_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertMemoryFts = db.prepare(`
    INSERT INTO memories_fts (memory_id, title, content) VALUES (?, ?, ?)
  `);

  const demoMemories: Array<{
    id: string;
    memoryType: string;
    scope: string;
    title: string;
    content: string;
    priority: number;
  }> = [
    {
      id: "mem-demo-test-wiki",
      memoryType: "faq",
      scope: "domain:work",
      title: "测试环境 Wiki 与联调入口",
      content:
        "测试环境 Wiki 链接: https://wiki.internal/test-env ，联调账号请找 QA 值班同学在权限系统自助申请。",
      priority: 90,
    },
    {
      id: "mem-demo-schedule-rule",
      memoryType: "rule",
      scope: "domain:work",
      title: "排期变更硬规则",
      content:
        "排期变更硬规则: 涉及会议提前、发版延期或交付时间变更，必须由本人最终确认后再给出明确答复，不可擅自答应。",
      priority: 95,
    },
    {
      id: "mem-demo-reimburse-faq",
      memoryType: "faq",
      scope: "domain:work",
      title: "报销流程 FAQ",
      content:
        "日常差旅和办公用品报销请走 OA 费用中心提交电子发票，每月 25 日前审批完成即可随次月打款；私下垫付大额款项须走书面审批。",
      priority: 80,
    },
    {
      id: "mem-demo-persona-global",
      memoryType: "persona",
      scope: "global",
      title: "个人通用回复风格",
      content:
        "回复尽量直奔重点、先给结论再补细节，避免过度客套和冗长 AI 腔；拿不准的日期或数字宁可先确认再回。",
      priority: 75,
    },
    {
      id: "mem-demo-personal-weekend",
      memoryType: "fact",
      scope: "domain:personal",
      title: "本周末安排",
      content: "周六上午约了羽毛球，周日下午有空可以约饭或喝咖啡。",
      priority: 65,
    },
  ];

  for (const m of demoMemories) {
    const embBlob = serializeEmbedding(computeDeterministicEmbedding(`${m.title} ${m.content}`));
    insertMemory.run(
      m.id,
      m.memoryType,
      m.scope,
      m.title,
      m.content,
      m.priority,
      embBlob,
      1,
      null,
      iso(-43_200_000),
      iso(-43_200_000),
    );
    insertMemoryFts.run(m.id, m.title, m.content);
  }

  const insertMessage = db.prepare(`
    INSERT OR IGNORE INTO messages (
      id, channel_id, contact_id, external_msg_id, direction, sender_name,
      msg_type, content, raw_meta_json, batch_id, created_at, ingested_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertMessageFts = db.prepare(`
    INSERT INTO messages_fts (message_id, contact_id, sender_name, content)
    VALUES (?, ?, ?, ?)
  `);
  const insertMessageEmb = db.prepare(`
    INSERT OR IGNORE INTO message_embeddings (message_id, embedding_blob, model, created_at)
    VALUES (?, ?, ?, ?)
  `);

  const demoMessages = [
    {
      id: "msg-demo-1",
      channelId: "sim-work",
      contactId: "ct-demo-wang",
      externalMsgId: "seed-wang-001",
      direction: "inbound",
      senderName: "王经理",
      content: "上周评审会结论定的是 V2.1 版本周五下午封板，周四上午先做一轮联调预演。",
      offsetMs: -7_200_000,
    },
    {
      id: "msg-demo-2",
      channelId: "sim-work",
      contactId: "ct-demo-wang",
      externalMsgId: "seed-wang-002",
      direction: "outbound",
      senderName: "Me",
      content: "收到王经理，周四上午 10 点前我会把联调检查表和接口变更清单同步到群里。",
      offsetMs: -7_000_000,
    },
    {
      id: "msg-demo-3",
      channelId: "sim-work",
      contactId: "ct-demo-li",
      externalMsgId: "seed-li-001",
      direction: "inbound",
      senderName: "李同学",
      content: "测试环境刚重启好了，冒烟用例已经全部跑绿。",
      offsetMs: -3_600_000,
    },
    {
      id: "msg-demo-4",
      channelId: "sim-work",
      contactId: "ct-demo-li",
      externalMsgId: "seed-li-002",
      direction: "outbound",
      senderName: "Me",
      content: "收到，辛苦！有阻塞问题随时喊我。",
      offsetMs: -3_500_000,
    },
    {
      id: "msg-demo-5",
      channelId: "sim-personal",
      contactId: "ct-demo-xiaoming",
      externalMsgId: "seed-xm-001",
      direction: "inbound",
      senderName: "小明",
      content: "这周末有空出来吃顿火锅不？",
      offsetMs: -1_800_000,
    },
  ];

  for (const m of demoMessages) {
    const ts = iso(m.offsetMs);
    insertMessage.run(
      m.id,
      m.channelId,
      m.contactId,
      m.externalMsgId,
      m.direction,
      m.senderName,
      "text",
      m.content,
      "{}",
      null,
      ts,
      ts,
    );
    insertMessageFts.run(m.id, m.contactId, m.senderName, m.content);
    insertMessageEmb.run(
      m.id,
      serializeEmbedding(computeDeterministicEmbedding(m.content)),
      DEFAULT_EMBEDDING_PROFILE.model,
      ts,
    );
  }

  return true;
}
