import {
  ALLOWED_API_KEY_ENV_REGEX,
  type EmbeddingProfile,
} from "@echo-relay/shared";

export const EMBEDDING_DIM = 64;

export interface Embedder {
  readonly model: string;
  readonly provider: EmbeddingProfile["provider"];
  readonly isSyncDeterministic: boolean;
  embed(text: string): Promise<Float32Array>;
  embedSync?(text: string): Float32Array;
}

/**
 * Curated bilingual (ZH/EN) semantic concept buckets for the zero-key deterministic embedder.
 * Each bucket projects synonymous expressions with zero trigram overlap onto shared dimensions
 * so hybrid RRF retrieval recalls semantically equivalent memories and messages offline.
 */
const SEMANTIC_BUCKETS: ReadonlyArray<RegExp> = [
  // 0: Testing / staging / QA environments
  /测试|预发|联调|冒烟|staging|sandbox|qa|test[\s_-]?env|环境/i,
  // 1: Links / URLs / portals / wikis
  /网址|链接|入口|地址|门户|wiki|url|link|portal|https?:\/\//i,
  // 2: Meetings / reviews / schedules / dates
  /评审|会议|周会|排期|日程|封板|预演|时间|几点|周[一二三四五六日天末]|明天|后天|下周|schedule|meeting|review|calendar/i,
  // 3: Quotes / pricing / proposals / contracts
  /报价|价格|方案|合同|协议|签约|盖章|违约金|quote|quotation|pricing|contract|nda|sla/i,
  // 4: Reimbursement / finance / invoices / payments
  /报销|财务|发票|打款|转账|垫付|付款|定金|尾款|退款|费用|reimburse|invoice|payment|transfer|wire/i,
  // 5: Confidential / M&A / internal codenames
  /收购|并购|代号|机密|内部|秘密|凤凰|apollo|merger|acquisition|confidential|codename/i,
  // 6: Greetings / acknowledgements
  /在吗|你好|您好|早安|收到|谢谢|多谢|辛苦|好的|hello|hi|thanks|ok/i,
  // 7: Credentials / auth / accounts / permissions
  /密码|验证码|密钥|秘钥|账号|权限|登录|授权|password|passwd|otp|2fa|mfa|token|secret|auth/i,
  // 8: Incidents / bugs / troubleshooting
  /故障|报错|异常|崩溃|修复|排查|回滚|阻塞|bug|error|incident|fix|rollback/i,
  // 9: Weekend / personal leisure / dining
  /周末|羽毛球|火锅|约饭|吃饭|咖啡|电影|聚餐|休息|weekend|dinner|coffee/i,
  // 10: Documents / slides / reports / checklists
  /材料|文档|纪要|报告|清单|检查表|ppt|slides|doc|checklist|spec/i,
  // 11: Customer / client / complaints
  /客户|合作方|投诉|不满|维权|律师函|client|customer|complaint|refund/i,
  // 12: Deployment / release / rollout
  /发布|发版|灰度|上线|部署|生产|线上|deploy|release|rollout|canary|prod/i,
  // 13: Contacts / team / colleagues / boss
  /经理|老板|同事|同学|研发|测试组|架构组|负责人|boss|colleague|manager|team/i,
  // 14: Rules / policies / approval constraints
  /规则|规范|流程|审批|确认|严禁|禁止|原则|rule|policy|approval|guideline/i,
  // 15: Delivery / deadline / progress
  /进度|交付|截止|延期|提前|准时|deadline|progress|delivery|milestone/i,
];

const CONCEPT_DIM_COUNT = 24;
const HASH_DIM_START = CONCEPT_DIM_COUNT;
const HASH_DIM_COUNT = EMBEDDING_DIM - HASH_DIM_START; // 40 dims

function fnv1a32(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function l2Normalize(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    normSq += vec[i] * vec[i];
  }
  if (normSq <= 1e-12) {
    return vec;
  }
  const invNorm = 1 / Math.sqrt(normSq);
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) {
    out[i] = vec[i] * invNorm;
  }
  return out;
}

/**
 * Deterministic 64-dim L2-normalized embedding combining semantic concept buckets
 * and signed character n-gram / word feature hashing.
 */
export function computeDeterministicEmbedding(text: string): Float32Array {
  const vec = new Float32Array(EMBEDDING_DIM);
  const normalized = text.trim().toLowerCase();
  if (!normalized) {
    return vec;
  }

  // 1. Semantic concept bucket activations (dims 0..15, high weight)
  for (let i = 0; i < SEMANTIC_BUCKETS.length && i < CONCEPT_DIM_COUNT; i += 1) {
    if (SEMANTIC_BUCKETS[i].test(normalized)) {
      vec[i] += 3.2;
    }
  }

  // 2. Signed feature hashing for ASCII words & CJK 2-grams/3-grams (dims 24..63)
  const features: string[] = [];

  const asciiWords = normalized.match(/[a-z0-9_.-]{2,}/g) ?? [];
  for (const w of asciiWords) {
    features.push(`w:${w}`);
  }

  const cjkRuns = normalized.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      features.push(`c1:${run}`);
      continue;
    }
    for (let i = 0; i <= run.length - 2; i += 1) {
      features.push(`c2:${run.slice(i, i + 2)}`);
    }
    for (let i = 0; i <= run.length - 3; i += 1) {
      features.push(`c3:${run.slice(i, i + 3)}`);
    }
  }

  for (const feat of features) {
    const h = fnv1a32(feat);
    const bucket = HASH_DIM_START + (h % HASH_DIM_COUNT);
    const sign = (h & 0x80000000) === 0 ? 1 : -1;
    const weight = feat.startsWith("c3:") || feat.startsWith("w:") ? 0.55 : 0.4;
    vec[bucket] += sign * weight;
  }

  return l2Normalize(vec);
}

export function serializeEmbedding(vec: Float32Array): Uint8Array {
  const aligned = new Float32Array(vec.length);
  aligned.set(vec);
  return new Uint8Array(aligned.buffer);
}

export function deserializeEmbedding(buf: Uint8Array | ArrayBufferView | ArrayBuffer): Float32Array {
  if (buf instanceof ArrayBuffer) {
    const byteLen = buf.byteLength - (buf.byteLength % 4);
    return new Float32Array(buf.slice(0, byteLen));
  }
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const byteLen = bytes.byteLength - (bytes.byteLength % 4);
  const copy = new Uint8Array(byteLen);
  copy.set(bytes.subarray(0, byteLen));
  return new Float32Array(copy.buffer);
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA <= 1e-12 || normB <= 1e-12) {
    return 0;
  }
  return dot / Math.sqrt(normA * normB);
}

function resolveRemoteEmbeddingEndpoint(profile: EmbeddingProfile): string {
  const defaultBase =
    profile.provider === "ollama"
      ? "http://127.0.0.1:11434/v1"
      : "https://api.openai.com/v1";
  const rawBase = (profile.baseUrl || defaultBase).trim().replace(/\/+$/, "");
  if (rawBase.endsWith("/embeddings") || rawBase.endsWith("/api/embeddings")) {
    return rawBase;
  }
  if (rawBase.endsWith("/v1")) {
    return `${rawBase}/embeddings`;
  }
  return `${rawBase}/v1/embeddings`;
}

function resolveAllowedApiKey(apiKeyEnv?: string): string | undefined {
  if (!apiKeyEnv || !apiKeyEnv.trim()) return undefined;
  const keyName = apiKeyEnv.trim();
  if (!ALLOWED_API_KEY_ENV_REGEX.test(keyName)) {
    throw new Error(
      `Security gate: embedding apiKeyEnv '${keyName}' violates ALLOWED_API_KEY_ENV_REGEX`,
    );
  }
  const value = process.env[keyName]?.trim();
  return value || undefined;
}

export function createEmbedder(profile?: EmbeddingProfile): Embedder {
  const effective: EmbeddingProfile = {
    provider: profile?.provider ?? "mock_deterministic",
    baseUrl: profile?.baseUrl,
    model: profile?.model ?? "mock-embed-v1",
    apiKeyEnv: profile?.apiKeyEnv,
  };

  if (effective.provider === "mock_deterministic") {
    return {
      model: effective.model || "mock-embed-v1",
      provider: "mock_deterministic",
      isSyncDeterministic: true,
      embedSync(text: string): Float32Array {
        return computeDeterministicEmbedding(text);
      },
      async embed(text: string): Promise<Float32Array> {
        return computeDeterministicEmbedding(text);
      },
    };
  }

  return {
    model: effective.model || (effective.provider === "ollama" ? "bge-m3" : "text-embedding-3-small"),
    provider: effective.provider,
    isSyncDeterministic: false,
    async embed(text: string): Promise<Float32Array> {
      const cleaned = text.trim();
      if (!cleaned) {
        return new Float32Array(EMBEDDING_DIM);
      }

      try {
        const endpoint = resolveRemoteEmbeddingEndpoint(effective);
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        const apiKey = resolveAllowedApiKey(effective.apiKeyEnv);
        if (apiKey) {
          headers.Authorization = `Bearer ${apiKey}`;
        }

        const isOllamaLegacy = endpoint.endsWith("/api/embeddings");
        const body = isOllamaLegacy
          ? { model: this.model, prompt: cleaned }
          : { model: this.model, input: cleaned };

        const res = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
          return computeDeterministicEmbedding(cleaned);
        }

        const json = (await res.json()) as {
          data?: Array<{ embedding?: number[] }>;
          embedding?: number[];
        };
        const rawVec = Array.isArray(json.data?.[0]?.embedding)
          ? json.data[0].embedding
          : Array.isArray(json.embedding)
            ? json.embedding
            : null;
        if (!rawVec || rawVec.length === 0) {
          return computeDeterministicEmbedding(cleaned);
        }
        return l2Normalize(Float32Array.from(rawVec));
      } catch {
        // Graceful fallback so offline/unreachable embedding endpoints never break retrieval
        return computeDeterministicEmbedding(cleaned);
      }
    },
  };
}
