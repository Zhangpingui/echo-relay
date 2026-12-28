import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  contentText,
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  normalizeContext,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type JsonObject,
  type Model,
  type SimpleStreamOptions,
  type TextContent,
  type ToolCall,
  type ToolResultMessage,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import {
  ALLOWED_API_KEY_ENV_REGEX,
  MASKED_API_KEY_PLACEHOLDER,
  type Citation,
  type Contact,
  type ExecutionPath,
  type LlmProfile,
  type Memory,
  type Message,
  type StyleFeedback,
  type WorkProgressCardForPrompt,
} from "@echo-relay/shared";
import {
  memoryToCitation,
  messageToCitation,
  styleFeedbackToCitation,
  workProgressToCitation,
} from "./tools.js";
import type { PrefetchedContext, ReadonlyToolDetails } from "./types.js";

const EMPTY_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const NEGATIVE_EMOTION_RE =
  /(气死|太差|失望|投诉|离谱|崩溃|受不了|很不满意|怎么回事|敷衍|耽误事|扯皮|烦死|生气|愤怒|太慢了|搞什么|什么态度|退钱|退款|追责|问责|严重不满|一塌糊涂|太糟糕)/;

const SCHEDULE_OR_COMMITMENT_RE =
  /(明天|后天|下周|本周|周[一二三四五六日天末]|几点|排期|日程|有空|方便吗|能来|参加|什么时候|改到|约一下|约个时间|吃饭|见面|几点钟|截止|deadline|什么时候能|多久能)/i;

const EXPLICIT_TIME_QUESTION_RE =
  /(几点(?:开始|钟|开|到|方便)?|什么时候|具体时间|啥时候|几号|哪天|周几|星期几|排期|日程|有空|方便吗|能来|参加|改到|提前到|推迟到|延期|约一下|约个时间|截止|deadline|多久能)/i;

const CONCRETE_TIME_ANSWER_RE =
  /(?:\d{1,2}\s*[:：]\s*\d{2}|(?:上午|下午|晚上|中午|明早|明晚)?\s*(?:\d{1,2}|[一二三四五六七八九十两]+)\s*点(?:半|\d{1,2}分)?|(?:周[一二三四五六日天末]|星期[一二三四五六日天]|明天|后天|下周[一二三四五六日天]?)\s*(?:上午|下午|晚上|中午|\d{1,2}\s*[:：]\s*\d{2}|(?:\d{1,2}|[一二三四五六七八九十两]+)点))/;

const TRAILING_URL_PUNCT_RE = /[.,;:!?)\]>"'，。；！？）】]+$/;

const DEFAULT_LLM_TIMEOUT_MS = 30_000;

const SIMPLE_GREETING_RE =
  /^(你好|您好|哈喽|嗨|早|早安|晚上好|在吗|在不在|忙吗|收到|谢谢|多谢|辛苦了|好的|ok|hello|hi)[\s！!？?。.~～]*$/i;

const RULE_CONSTRAINT_RE =
  /(必须|不可|不得|禁止|审批|确认|负责人|禁止对外|谨慎|先核对|先确认|严禁|不能直接|需经|审核)/;

export interface MockStreamRuntimeContext {
  executionPath: ExecutionPath;
  contact: Contact;
  combinedText: string;
  incomingMessageIds: Set<string>;
  prefetched?: PrefetchedContext;
  hardMaxTurns: number;
  forceInfiniteToolLoop?: boolean;
}

export function detectNegativeEmotion(text: string): boolean {
  return NEGATIVE_EMOTION_RE.test(text);
}

/**
 * Extracts clean, FTS-safe search terms from Chinese/English IM text.
 */
export function extractSearchQuery(text: string, focus?: "history" | "memory"): string {
  const cleaned = text
    .replace(/[\r\n]+/g, " ")
    .replace(/[？?！!。，,、；;：:"'“”‘’（）()\[\]【】<>]/g, " ")
    .replace(
      /(请帮我|帮我|麻烦你|麻烦|请问|想问下|问一下|问个事|顺便|另外|同时|以及|还有|并且|查一下|查证一下|核对一下|核对下|确认一下|确认下|看一下|看下|发我下|发一下|发下|发我|告诉我|你这边|咱们|我们|一下|目前|现在|之前|上次|上周|昨天|今天|明天|是什么|怎么说|怎么样|如何|有没有|可以吗|行不行|的|了|吗|呢|啊|吧)/g,
      " ",
    )
    // Split common Chinese suffix nouns so compound phrases match FTS & token search accurately
    .replace(/(链接|地址|规则|规范|方案|结论|会议|进度|文档|报价|排期|流程|要求)/g, " $1 ")
    .replace(/\s+/g, " ")
    .trim();

  const baseTokens = cleaned.split(" ").filter((t) => t.length >= 2);

  if (focus === "memory") {
    const ruleHits = text.match(
      /(规则|规范|流程|发布|报价|合同|链接|地址|环境|排期|模板|权限|白名单|政策|要求|注意事项)/g,
    );
    if (ruleHits && ruleHits.length > 0) {
      const uniqueHits = [...new Set(ruleHits)].slice(0, 3);
      return [...new Set([...baseTokens.slice(0, 3), ...uniqueHits])].slice(0, 5).join(" ");
    }
  }

  if (focus === "history") {
    const histHits = text.match(/(讨论|结论|方案|接口|报价|项目|需求|会议|进度|文档|版本|决定)/g);
    if (histHits && histHits.length > 0) {
      const uniqueHits = [...new Set(histHits)].slice(0, 3);
      return [...new Set([...baseTokens.slice(0, 3), ...uniqueHits])].slice(0, 5).join(" ");
    }
  }

  if (baseTokens.length > 0) {
    return [...new Set(baseTokens)].slice(0, 5).join(" ");
  }

  if (cleaned.length > 0) {
    return cleaned.split(" ").filter((t) => t.length >= 1).slice(0, 4).join(" ");
  }

  return text
    .replace(/[？?！!。，,；;:"'()*]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 32);
}

/**
 * Builds a Pi `Model` descriptor from an EchoRelay `LlmProfile`.
 */
export function createModelForProfile(profile: LlmProfile, tier: "fast" | "strong"): Model<Api> {
  const modelId = tier === "strong" ? profile.strongModel : profile.fastModel;
  const isMock = profile.provider === "mock";
  const defaultBaseUrl =
    profile.provider === "ollama"
      ? "http://127.0.0.1:11434/v1"
      : profile.provider === "openai_compatible"
        ? "https://api.openai.com/v1"
        : "http://localhost:0";

  return {
    id: modelId || (isMock ? "mock-fast" : "gpt-4o-mini"),
    name: `${profile.name} (${modelId})`,
    api: isMock ? "faux" : "openai-completions",
    provider: profile.provider,
    baseUrl: profile.baseUrl || defaultBaseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  };
}

/**
 * Emits a complete `AssistantMessage` through an `AssistantMessageEventStream`
 * following the exact pi-ai event lifecycle (`start` -> block events -> `done`/`error`).
 */
export function emitAssistantMessage(
  stream: AssistantMessageEventStream,
  message: AssistantMessage,
): void {
  const partial: AssistantMessage = {
    ...message,
    content: [],
    stopReason: "pending",
  };

  stream.push({ type: "start", partial: { ...partial } });

  for (let index = 0; index < message.content.length; index++) {
    const block = message.content[index];
    if (block.type === "text") {
      partial.content = [...partial.content, { type: "text", text: "" }];
      stream.push({ type: "text_start", contentIndex: index, partial: { ...partial } });
      partial.content[index] = { type: "text", text: block.text };
      stream.push({ type: "text_delta", contentIndex: index, delta: block.text, partial: { ...partial } });
      stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: { ...partial } });
    } else if (block.type === "toolCall") {
      partial.content = [
        ...partial.content,
        { type: "toolCall", id: block.id, name: block.name, arguments: block.arguments },
      ];
      stream.push({ type: "toolcall_start", contentIndex: index, partial: { ...partial } });
      stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: { ...partial } });
    }
  }

  if (message.stopReason === "error" || message.stopReason === "aborted") {
    stream.push({ type: "error", reason: message.stopReason, error: message });
    stream.end(message);
    return;
  }

  const doneReason = message.stopReason === "pending" ? "stop" : message.stopReason;
  stream.push({ type: "done", reason: doneReason, message });
  stream.end(message);
}

function createErrorAssistantMessage(
  model: Model<Api>,
  errorText: string,
  aborted = false,
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "" }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: EMPTY_USAGE,
    stopReason: aborted ? "aborted" : "error",
    errorMessage: errorText,
    timestamp: Date.now(),
  };
}

function buildMockAssistantMessage(
  model: Model<Api>,
  content: string | ToolCall[],
  stopReason: "stop" | "toolUse",
): AssistantMessage {
  const base = fauxAssistantMessage(content, {
    stopReason,
    timestamp: Date.now(),
  });
  return {
    ...base,
    api: model.api,
    provider: model.provider,
    model: model.id,
  };
}

function applyToneWrapper(
  body: string,
  contact: Contact,
  styleFeedback: StyleFeedback[],
  variant: "primary" | "concise" | "polite",
): string {
  const recentStyle = styleFeedback[0];
  const prefersFormal =
    contact.tonePreset === "formal" ||
    contact.relationTag === "boss" ||
    contact.relationTag === "client" ||
    recentStyle?.polishTag === "formal";
  const prefersConcise =
    contact.tonePreset === "concise" || recentStyle?.polishTag === "concise";
  const prefersCasual =
    contact.tonePreset === "casual" ||
    contact.relationTag === "friend" ||
    contact.relationTag === "family";

  const usesXinku = recentStyle?.humanFinalText?.includes("辛苦");
  const usesShoudao = recentStyle?.humanFinalText?.includes("收到");

  if (variant === "concise") {
    return `${usesShoudao ? "收到，" : ""}${body}`;
  }

  if (variant === "polite") {
    const salutation = prefersFormal ? "您好，" : "你好，";
    const ending = usesXinku ? "辛苦啦，有需要随时跟我说。" : "如有其他需要随时告诉我，谢谢！";
    return `${salutation}${body}${body.endsWith("。") || body.endsWith("！") ? "" : "。"}${ending}`;
  }

  // Primary variant tailored to contact profile + style feedback
  if (prefersConcise) {
    return `${usesShoudao ? "收到，" : ""}${body}`;
  }
  if (prefersFormal) {
    return `您好，${body}${body.endsWith("。") ? "" : "。"}请您查收，如有需要请随时告知。`;
  }
  if (prefersCasual) {
    return `${body}${body.endsWith("。") || body.endsWith("！") ? "" : "～"}有事随时叫我！`;
  }
  const opener = usesShoudao ? "收到，" : "你好，";
  const closer = usesXinku ? "辛苦核对一下，有问题随时沟通。" : "有问题随时联系我。";
  return `${opener}${body}${body.endsWith("。") ? "" : "。"}${closer}`;
}

function extractUrls(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s"'<>，。；！？）】]+/gi) ?? [];
  return [
    ...new Set(
      matches
        .map((url) => url.replace(TRAILING_URL_PUNCT_RE, ""))
        .filter((url) => /^https?:\/\/[^/\s]+/i.test(url)),
    ),
  ];
}

function deduplicateCitations(citations: Citation[]): Citation[] {
  const seen = new Set<string>();
  const out: Citation[] = [];
  for (const c of citations) {
    const key = `${c.sourceType}:${c.sourceId}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(c);
    }
  }
  return out;
}

function synthesizeMockDraftPayload(params: {
  combinedText: string;
  contact: Contact;
  memories: Memory[];
  historyMessages: Message[];
  recentMessages: Message[];
  styleFeedback: StyleFeedback[];
  workProgressCards?: WorkProgressCardForPrompt[];
  incomingMessageIds: Set<string>;
  executionPath: ExecutionPath;
}): {
  draftCandidates: string[];
  confidence: number;
  uncertaintyReason: string;
  citations: Citation[];
  detectedNegativeEmotion: boolean;
} {
  const {
    combinedText,
    contact,
    memories,
    historyMessages,
    recentMessages,
    styleFeedback,
    workProgressCards = [],
    incomingMessageIds,
    executionPath,
  } = params;

  const detectedNegativeEmotion = detectNegativeEmotion(combinedText);
  const priorHistory = historyMessages.filter((m) => !incomingMessageIds.has(m.id));
  const priorRecent = recentMessages.filter((m) => !incomingMessageIds.has(m.id));
  const relevantHistory = priorHistory.length > 0 ? priorHistory : [];

  // Sort memories by priority descending
  const sortedMemories = [...memories].sort((a, b) => b.priority - a.priority);
  const topFaqOrFact = sortedMemories.find((m) => m.memoryType === "faq" || m.memoryType === "fact");
  const ruleMemories = sortedMemories.filter((m) => m.memoryType === "rule");
  const topMemory = topFaqOrFact ?? sortedMemories[0];

  const citations: Citation[] = [];
  for (const mem of sortedMemories.slice(0, 3)) {
    citations.push(memoryToCitation(mem));
  }
  for (const msg of relevantHistory.slice(0, 3)) {
    citations.push(messageToCitation(msg));
  }
  for (const fb of styleFeedback.slice(0, 2)) {
    citations.push(styleFeedbackToCitation(fb));
  }
  for (const card of workProgressCards.slice(0, 2)) {
    citations.push(workProgressToCitation(card));
  }
  const uniqueCitations = deduplicateCitations(citations);

  // Case 1b: Grounded Work-Progress query hit
  const isProgressQuery = /(?:进展|进度|做到哪|修完了吗|上线|发版|卡在哪|阻塞|排期|什么时候好|status|progress|eta)/i.test(
    combinedText,
  );
  if (isProgressQuery && workProgressCards.length > 0 && !detectedNegativeEmotion) {
    const topCard = workProgressCards[0];
    // P0-04: External audience strictly receives ONLY owner-approved statement (never stage or unapproved ETA)
    let core: string;
    let conciseCore: string;
    if (topCard.visibilityApplied === "external_safe") {
      core = topCard.summary;
      conciseCore = topCard.summary;
    } else {
      const baseText = topCard.summary;
      const etaPart = topCard.ownerEta ? `，预计交付：${topCard.ownerEta}` : "";
      core = `「${topCard.name}」目前处于${topCard.stage}：${baseText}${etaPart}`;
      conciseCore = `${baseText}${etaPart}`;
    }
    const usedShallow = topCard.onDemandProbeUsed || topCard.sourceCoverage === "shallow_probe";
    const confidence = topCard.isStale || usedShallow ? 0.78 : 0.91;
    const uncertaintyReason = usedShallow
      ? "基于按需浅探获取的 Git 元数据生成，建议人工确认后发出"
      : topCard.isStale
        ? `引用的工作大盘快照已过 ${topCard.ageMinutes} 分钟，请人工核对最新状态`
        : "";
    return {
      draftCandidates: [
        applyToneWrapper(core, contact, styleFeedback, "primary"),
        applyToneWrapper(conciseCore, contact, styleFeedback, "concise"),
      ],
      confidence,
      uncertaintyReason,
      citations: uniqueCitations,
      detectedNegativeEmotion: false,
    };
  }

  // Case 1: Negative emotion -> de-escalate & lower confidence
  if (detectedNegativeEmotion) {
    const baseBody = "非常抱歉给您带来不好的体验，您的反馈我这边非常重视，我马上核查具体进展并尽快给您一个明确答复";
    return {
      draftCandidates: [
        `非常抱歉让您久等且体验不佳，我这边高度重视，现在立即核实处理并尽快向您同步准确进展。`,
        applyToneWrapper(baseBody, contact, styleFeedback, "polite"),
        `理解您的焦急，非常抱歉，我马上排查原因并第一时间回复您处理方案。`,
      ],
      confidence: 0.62,
      uncertaintyReason: "检测到对方存在明显负面情绪或催促/不满倾向，建议人工确认安抚措辞后再发送",
      citations: uniqueCitations,
      detectedNegativeEmotion: true,
    };
  }

  // Case 2: Multi-step synthesis (pi_agent_readonly) combining history + rules/memories
  if (executionPath === "pi_agent_readonly") {
    const hasHistory = relevantHistory.length > 0;
    const hasRules = ruleMemories.length > 0;
    const hasAnyMemory = sortedMemories.length > 0;
    const hasStrictRule = ruleMemories.some((r) => RULE_CONSTRAINT_RE.test(r.content));

    const segments: string[] = [];
    if (hasHistory) {
      const topHist = relevantHistory[0];
      segments.push(`核对了一下之前的记录：${topHist.content}`);
    }
    if (hasRules) {
      const topRule = ruleMemories[0];
      segments.push(`同时按目前规则（${topRule.title}）：${topRule.content}`);
    } else if (topMemory) {
      segments.push(`参考相关说明（${topMemory.title}）：${topMemory.content}`);
    }

    if (segments.length > 0) {
      const hasExplicitTimeQuestion = EXPLICIT_TIME_QUESTION_RE.test(combinedText);
      const contextAnswersTime =
        sortedMemories.some((m) => CONCRETE_TIME_ANSWER_RE.test(m.content)) ||
        relevantHistory.some((m) => CONCRETE_TIME_ANSWER_RE.test(m.content));

      const core = segments.join("；");
      let confidence = hasStrictRule
        ? 0.78
        : hasHistory && hasAnyMemory
          ? 0.89
          : 0.76;
      let uncertaintyReason = hasStrictRule
        ? "已综合检索历史记录与个人规则约束，因涉及明确规则限制或需人工最终把关，建议确认后再发出"
        : hasHistory && hasAnyMemory
          ? ""
          : "仅检索到部分历史或规则依据，建议人工核对完整性后再发送";

      if (hasExplicitTimeQuestion && !contextAnswersTime) {
        confidence = Math.min(confidence, 0.74);
        uncertaintyReason = uncertaintyReason
          ? `${uncertaintyReason}；同时涉及具体会议时间待本人确认`
          : "涉及具体会议时间待本人确认，建议人工核对实际日程后再发出";
      }

      return {
        draftCandidates: [
          applyToneWrapper(core, contact, styleFeedback, "primary"),
          applyToneWrapper(core, contact, styleFeedback, "concise"),
          applyToneWrapper(`${core}，我这边确认下细节后如需调整再同步您`, contact, styleFeedback, "polite"),
        ],
        confidence,
        uncertaintyReason,
        citations: uniqueCitations,
        detectedNegativeEmotion: false,
      };
    }

    return {
      draftCandidates: [
        applyToneWrapper("我刚才查了一下历史记录和规则库，暂时没有找到对应的明确结论，我先人工核实后再回复你", contact, styleFeedback, "primary"),
        "收到，这边需要再核对一下历史细节与规则，确认后马上给你答复。",
      ],
      confidence: 0.61,
      uncertaintyReason: "多步查证未在当前隐私域命中确切的历史讨论或规则依据，建议人工核实后回复",
      citations: uniqueCitations,
      detectedNegativeEmotion: false,
    };
  }

  // Case 3: Direct grounded memory hit (e.g. FAQ link / environment URL / explicit fact)
  if (topMemory) {
    const memUrls = extractUrls(topMemory.content);
    const hasExplicitTimeQuestion = EXPLICIT_TIME_QUESTION_RE.test(combinedText);
    const memoryAnswersSchedule =
      hasExplicitTimeQuestion && CONCRETE_TIME_ANSWER_RE.test(topMemory.content);
    const hasRuleRestriction = RULE_CONSTRAINT_RE.test(topMemory.content);

    let core =
      memUrls.length > 0
        ? `${topMemory.title}：${topMemory.content}`
        : `${topMemory.content}`;

    let confidence = 0.94;
    let uncertaintyReason = "";

    if (hasRuleRestriction) {
      confidence = 0.78;
      uncertaintyReason = "命中的记忆包含规则或审批限制，建议人工复核后再发送";
    } else if (hasExplicitTimeQuestion && !memoryAnswersSchedule) {
      confidence = 0.74;
      uncertaintyReason =
        memUrls.length > 0
          ? "涉及具体会议时间待本人确认，当前仅检索到参考链接信息，建议人工补充会议时间后再发送"
          : "涉及具体会议时间待本人确认，建议人工核对实际日程后再发出";
      if (memUrls.length > 0) {
        core = `${core}；关于具体会议开始时间我再核对一下稍后向你确认`;
      }
    }

    return {
      draftCandidates: [
        applyToneWrapper(core, contact, styleFeedback, "primary"),
        applyToneWrapper(core, contact, styleFeedback, "concise"),
        applyToneWrapper(core, contact, styleFeedback, "polite"),
      ],
      confidence,
      uncertaintyReason,
      citations: uniqueCitations,
      detectedNegativeEmotion: false,
    };
  }

  // Case 4: Simple greeting (high confidence so draft-mode L2 downgrade TC-006 works cleanly)
  if (SIMPLE_GREETING_RE.test(combinedText.trim())) {
    const core = "在的，请问有什么我可以帮你的吗";
    return {
      draftCandidates: [
        applyToneWrapper(core, contact, styleFeedback, "primary"),
        "在的，请说。",
        applyToneWrapper("您好，我在的，请问有什么事需要协助", contact, styleFeedback, "polite"),
      ],
      confidence: 0.93,
      uncertaintyReason: "",
      citations: uniqueCitations,
      detectedNegativeEmotion: false,
    };
  }

  // Case 5: Schedule / meeting / commitment question without grounded memory
  if (SCHEDULE_OR_COMMITMENT_RE.test(combinedText)) {
    const histHint = relevantHistory[0] ? `（参考此前记录：${relevantHistory[0].content.slice(0, 48)}）` : "";
    const core = `收到，我先核对一下时间安排${histHint}，稍后给你一个准确回复`;
    return {
      draftCandidates: [
        applyToneWrapper(core, contact, styleFeedback, "primary"),
        "收到，我先确认一下日程安排，稍后回复你。",
        applyToneWrapper("不好意思稍等一下，我确认好具体时间后马上回复您", contact, styleFeedback, "polite"),
      ],
      confidence: 0.74,
      uncertaintyReason: "涉及日程排期或时间承诺，且未在经验库中找到明确日程结论，建议人工确认后发送",
      citations: uniqueCitations,
      detectedNegativeEmotion: false,
    };
  }

  // Case 6: Historical chat message hit
  if (relevantHistory.length > 0) {
    const topHist = relevantHistory[0];
    const core = `参考我们之前的沟通过程（${topHist.content}），我这边按这个口径继续推进，有变动随时同步你`;
    return {
      draftCandidates: [
        applyToneWrapper(core, contact, styleFeedback, "primary"),
        applyToneWrapper(`收到，之前同步过：${topHist.content}`, contact, styleFeedback, "concise"),
        applyToneWrapper(`收到您的消息，结合此前记录（${topHist.content}），我再核对一下细节后给您确认`, contact, styleFeedback, "polite"),
      ],
      confidence: 0.79,
      uncertaintyReason: "仅基于历史对话上下文生成草稿，未命中显式规则库，建议人工确认",
      citations: uniqueCitations,
      detectedNegativeEmotion: false,
    };
  }

  // Case 7: No grounded memory or history found (e.g. privacy-domain isolated query like TC-008)
  const fallbackCitations =
    priorRecent.length > 0 && relevantHistory.length > 0
      ? deduplicateCitations(priorRecent.slice(0, 1).map(messageToCitation))
      : uniqueCitations;

  return {
    draftCandidates: [
      applyToneWrapper("收到你的消息，这部分信息我暂时没有查到相关记录，我先核实一下再回复你", contact, styleFeedback, "primary"),
      "收到，这边先确认一下具体情况，稍后回复你。",
      applyToneWrapper("您好，我先核对一下相关信息，确认清楚后第一时间回复您", contact, styleFeedback, "polite"),
    ],
    confidence: 0.63,
    uncertaintyReason: "当前隐私域未检索到相关历史记录或经验依据，建议人工核实后再发送",
    citations: fallbackCitations,
    detectedNegativeEmotion: false,
  };
}

function collectToolResultsFromTranscript(context: TranscriptContext): {
  calledToolNames: Set<string>;
  memories: Memory[];
  historyMessages: Message[];
  recentMessages: Message[];
  styleFeedback: StyleFeedback[];
  workProgressCards: WorkProgressCardForPrompt[];
  contactProfile: Contact | null;
} {
  const calledToolNames = new Set<string>();
  const memories: Memory[] = [];
  const historyMessages: Message[] = [];
  const recentMessages: Message[] = [];
  const styleFeedback: StyleFeedback[] = [];
  const workProgressCards: WorkProgressCardForPrompt[] = [];
  let contactProfile: Contact | null = null;

  for (const msg of context.messages) {
    if (msg.role !== "toolResult") continue;
    const tr = msg as ToolResultMessage;
    calledToolNames.add(tr.toolName);
    const details = tr.details as unknown as ReadonlyToolDetails | undefined;
    if (!details || typeof details !== "object") continue;

    if (Array.isArray(details.memories)) {
      memories.push(...details.memories);
    }
    if (Array.isArray(details.messages)) {
      if (details.toolName === "get_recent_thread") {
        recentMessages.push(...details.messages);
      } else {
        historyMessages.push(...details.messages);
      }
    }
    if (Array.isArray(details.styleFeedback)) {
      styleFeedback.push(...details.styleFeedback);
    }
    if (Array.isArray(details.workProgressCards)) {
      workProgressCards.push(...details.workProgressCards);
    }
    if (details.contactProfile) {
      contactProfile = details.contactProfile;
    }
  }

  return {
    calledToolNames,
    memories,
    historyMessages,
    recentMessages,
    styleFeedback,
    workProgressCards,
    contactProfile,
  };
}

function createMockStreamFn(runtimeCtx: MockStreamRuntimeContext): StreamFn {
  let turnIndex = 0;

  return (model: Model<Api>, context: TranscriptContext): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream();
    turnIndex += 1;
    const currentTurn = turnIndex;

    queueMicrotask(() => {
      try {
        const availableTools = getCurrentTools(context.messages);
        const availableToolNames = new Set(availableTools.map((t) => t.name));

        // Path A: Single-turn workflow drafting
        if (runtimeCtx.executionPath === "workflow" || availableTools.length === 0) {
          const pref = runtimeCtx.prefetched;
          const payload = synthesizeMockDraftPayload({
            combinedText: runtimeCtx.combinedText,
            contact: pref?.contactProfile ?? runtimeCtx.contact,
            memories: pref?.memories ?? [],
            historyMessages: pref?.historyHits ?? [],
            recentMessages: pref?.recentThread ?? [],
            styleFeedback: pref?.styleFeedback ?? [],
            workProgressCards: pref?.workProgressCards ?? [],
            incomingMessageIds: runtimeCtx.incomingMessageIds,
            executionPath: "workflow",
          });
          const msg = buildMockAssistantMessage(model, JSON.stringify(payload), "stop");
          emitAssistantMessage(stream, msg);
          return;
        }

        // Path B (Test stress mode): forceInfiniteToolLoop -> emit a toolCall on every turn
        if (runtimeCtx.forceInfiniteToolLoop) {
          const query = extractSearchQuery(runtimeCtx.combinedText) || runtimeCtx.combinedText.slice(0, 24);
          const loopSteps: ToolCall[] = [
            fauxToolCall("search_chat_history", {
              query,
              contactId: runtimeCtx.contact.id,
              limit: 6,
            }),
            fauxToolCall("search_memories", {
              query,
              contactId: runtimeCtx.contact.id,
              limit: 6,
            }),
            fauxToolCall("get_recent_thread", {
              contactId: runtimeCtx.contact.id,
              limit: 8,
            }),
            fauxToolCall("search_style_feedback", {
              relationTag: runtimeCtx.contact.relationTag,
              contactId: runtimeCtx.contact.id,
              limit: 3,
            }),
          ];
          const chosenCall = loopSteps[(currentTurn - 1) % loopSteps.length];
          const msg = buildMockAssistantMessage(model, [chosenCall], "toolUse");
          emitAssistantMessage(stream, msg);
          return;
        }

        // Path B (Normal): Multi-turn readonly verification via real Agent tools
        const gathered = collectToolResultsFromTranscript(context);

        if (currentTurn === 1) {
          const calls: ToolCall[] = [];
          if (availableToolNames.has("search_chat_history")) {
            calls.push(
              fauxToolCall("search_chat_history", {
                query: extractSearchQuery(runtimeCtx.combinedText, "history"),
                contactId: runtimeCtx.contact.id,
                limit: 6,
              }),
            );
          }
          if (availableToolNames.has("search_memories")) {
            calls.push(
              fauxToolCall("search_memories", {
                query: extractSearchQuery(runtimeCtx.combinedText, "memory"),
                contactId: runtimeCtx.contact.id,
                limit: 6,
              }),
            );
          }
          if (
            availableToolNames.has("query_work_dashboard") &&
            /(?:进展|进度|做到哪|修完了吗|上线|发版|卡在哪|阻塞|排期|什么时候好|status|progress|eta)/i.test(
              runtimeCtx.combinedText,
            )
          ) {
            calls.push(
              fauxToolCall("query_work_dashboard", {
                query: extractSearchQuery(runtimeCtx.combinedText, "memory") || runtimeCtx.combinedText.slice(0, 32),
                limit: 4,
              }),
            );
          }
          if (calls.length > 0) {
            const msg = buildMockAssistantMessage(model, calls, "toolUse");
            emitAssistantMessage(stream, msg);
            return;
          }
        }

        if (
          currentTurn === 2 &&
          runtimeCtx.hardMaxTurns >= 3 &&
          !gathered.calledToolNames.has("search_style_feedback") &&
          availableToolNames.has("search_style_feedback")
        ) {
          const call = fauxToolCall("search_style_feedback", {
            relationTag: runtimeCtx.contact.relationTag,
            contactId: runtimeCtx.contact.id,
            limit: 3,
          });
          const msg = buildMockAssistantMessage(model, [call], "toolUse");
          emitAssistantMessage(stream, msg);
          return;
        }

        // Final synthesis turn grounded strictly in real tool outputs
        const payload = synthesizeMockDraftPayload({
          combinedText: runtimeCtx.combinedText,
          contact: gathered.contactProfile ?? runtimeCtx.contact,
          memories: gathered.memories,
          historyMessages: gathered.historyMessages,
          recentMessages: gathered.recentMessages,
          styleFeedback: gathered.styleFeedback,
          workProgressCards: gathered.workProgressCards,
          incomingMessageIds: runtimeCtx.incomingMessageIds,
          executionPath: "pi_agent_readonly",
        });
        const finalMsg = buildMockAssistantMessage(model, JSON.stringify(payload), "stop");
        emitAssistantMessage(stream, finalMsg);
      } catch (err) {
        const errorMsg = createErrorAssistantMessage(
          model,
          err instanceof Error ? err.message : String(err),
        );
        emitAssistantMessage(stream, errorMsg);
      }
    });

    return stream;
  };
}

interface OpenAiChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: {
      name: string;
      arguments: string;
    };
  }>;
}

function buildOpenAiMessages(context: TranscriptContext): OpenAiChatMessage[] {
  const out: OpenAiChatMessage[] = [];
  const systemPrompt = getCurrentSystemPrompt(context.messages);
  if (systemPrompt.trim().length > 0) {
    out.push({ role: "system", content: systemPrompt });
  }

  for (const msg of context.messages) {
    if (msg.role === "system") continue;

    if (msg.role === "user") {
      out.push({ role: "user", content: contentText(msg.content) });
      continue;
    }

    if (msg.role === "assistant") {
      const text = contentText(msg.content);
      const toolCalls = msg.content.filter((b): b is ToolCall => b.type === "toolCall");
      out.push({
        role: "assistant",
        content: text.length > 0 ? text : toolCalls.length > 0 ? null : "",
        ...(toolCalls.length > 0
          ? {
              tool_calls: toolCalls.map((tc) => ({
                id: tc.id,
                type: "function" as const,
                function: {
                  name: tc.name,
                  arguments: JSON.stringify(tc.arguments ?? {}),
                },
              })),
            }
          : {}),
      });
      continue;
    }

    if (msg.role === "toolResult") {
      out.push({
        role: "tool",
        tool_call_id: msg.toolCallId,
        content: contentText(msg.content),
      });
    }
  }

  return out;
}

export function resolveChatCompletionsEndpoint(profile: LlmProfile, model: Model<Api>): string {
  const rawBase = (profile.baseUrl || model.baseUrl || "").trim().replace(/\/+$/, "");
  if (!rawBase) {
    return profile.provider === "ollama"
      ? "http://127.0.0.1:11434/v1/chat/completions"
      : "https://api.openai.com/v1/chat/completions";
  }
  if (rawBase.endsWith("/chat/completions")) {
    return rawBase;
  }
  if (profile.provider === "ollama") {
    let hasV1Segment = false;
    try {
      const pathname = new URL(rawBase).pathname;
      hasV1Segment = /(?:^|\/)v1(?:\/|$)/i.test(pathname);
    } catch {
      hasV1Segment = /\/v1(?:\/|$)/i.test(rawBase);
    }
    if (!hasV1Segment) {
      return `${rawBase}/v1/chat/completions`;
    }
  }
  return `${rawBase}/chat/completions`;
}

export function resolveProfileApiKey(profile: LlmProfile, options?: SimpleStreamOptions): string | undefined {
  if (options?.apiKey && options.apiKey.trim()) {
    return options.apiKey.trim();
  }
  if (
    profile.apiKey &&
    profile.apiKey.trim() &&
    profile.apiKey.trim() !== MASKED_API_KEY_PLACEHOLDER
  ) {
    return profile.apiKey.trim();
  }
  if (profile.apiKeyEnv && ALLOWED_API_KEY_ENV_REGEX.test(profile.apiKeyEnv)) {
    const envValue = process.env[profile.apiKeyEnv]?.trim();
    if (envValue) {
      return envValue;
    }
  }
  return undefined;
}

function extractOpenAiMessageText(content: unknown): string {
  if (typeof content === "string") {
    const stripped = content.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
    return stripped || content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (item && typeof item === "object") {
        const record = item as Record<string, unknown>;
        if (
          typeof record.text === "string" &&
          (record.type === undefined || record.type === "text" || record.type === "output_text")
        ) {
          parts.push(record.text);
        }
      }
    }
    const joined = parts.join("");
    const stripped = joined.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
    return stripped || joined;
  }
  return "";
}

function parseToolCallArgs(rawArgs: unknown): { args: JsonObject; argumentsError?: string } {
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return { args: rawArgs as JsonObject };
  }
  if (typeof rawArgs !== "string" || rawArgs.trim() === "") {
    return { args: {} };
  }
  try {
    const parsed = JSON.parse(rawArgs);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { args: parsed as JsonObject };
    }
    return {
      args: {},
      argumentsError: `Tool arguments JSON must be an object, got: ${rawArgs}`,
    };
  } catch (err) {
    return {
      args: {},
      argumentsError: `Invalid JSON tool arguments (${err instanceof Error ? err.message : String(err)}): ${rawArgs}`,
    };
  }
}

/**
 * Creates an OpenAI-compatible / Ollama `StreamFn` backed by native `fetch`,
 * emitting standard `AssistantMessageEventStream` events compatible with Pi `Agent`.
 */
export function createOpenAiCompatibleStreamFn(profile: LlmProfile): StreamFn {
  return (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream();

    queueMicrotask(async () => {
      try {
        if (options?.signal?.aborted) {
          emitAssistantMessage(stream, createErrorAssistantMessage(model, "Request aborted", true));
          return;
        }

        const endpoint = resolveChatCompletionsEndpoint(profile, model);
        const apiKey = resolveProfileApiKey(profile, options);
        const currentTools = getCurrentTools(context.messages);
        const messages = buildOpenAiMessages(context);

        const body: Record<string, unknown> = {
          model: model.id,
          messages,
          stream: false,
          temperature: options?.temperature ?? 0.3,
        };

        if (typeof options?.maxTokens === "number" && options.maxTokens > 0) {
          body.max_tokens = options.maxTokens;
        }

        if (currentTools.length > 0) {
          body.tools = currentTools.map((tool) => ({
            type: "function",
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            },
          }));
          body.tool_choice = options?.toolChoice ?? "auto";
        }

        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        if (apiKey) {
          headers.Authorization = `Bearer ${apiKey}`;
        }

        const timeoutSignal = AbortSignal.timeout(DEFAULT_LLM_TIMEOUT_MS);
        const requestSignal = options?.signal
          ? AbortSignal.any([options.signal, timeoutSignal])
          : timeoutSignal;

        const fetchFn = options?.fetch ?? globalThis.fetch;
        const response = await fetchFn(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: requestSignal,
        });

        await options?.onResponse?.(
          { status: response.status, headers: Object.fromEntries(response.headers.entries()) },
          model,
        );

        if (!response.ok) {
          const errBody = await response.text().catch(() => "");
          emitAssistantMessage(
            stream,
            createErrorAssistantMessage(
              model,
              `LLM HTTP ${response.status} from ${endpoint}: ${errBody.slice(0, 300)}`,
            ),
          );
          return;
        }

        const json = (await response.json()) as {
          id?: string;
          model?: string;
          error?: unknown;
          choices?: Array<{
            finish_reason?: string;
            message?: {
              content?: unknown;
              tool_calls?: Array<{
                id?: string;
                function?: { name?: string; arguments?: unknown };
              }>;
            };
          }>;
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            total_tokens?: number;
          };
        };

        if (!json || typeof json !== "object") {
          emitAssistantMessage(
            stream,
            createErrorAssistantMessage(model, `Invalid JSON response payload from ${endpoint}`),
          );
          return;
        }

        if ("error" in json && json.error) {
          const errObj = json.error;
          const errDetail =
            typeof errObj === "string"
              ? errObj
              : typeof errObj === "object" &&
                  errObj !== null &&
                  "message" in errObj &&
                  typeof (errObj as { message?: unknown }).message === "string"
                ? (errObj as { message: string }).message
                : JSON.stringify(errObj);
          emitAssistantMessage(
            stream,
            createErrorAssistantMessage(
              model,
              `LLM API error from ${endpoint}: ${errDetail.slice(0, 300)}`,
            ),
          );
          return;
        }

        const choice = Array.isArray(json.choices) ? json.choices[0] : undefined;
        const msgObj = choice?.message;
        if (!choice || !msgObj || typeof msgObj !== "object") {
          emitAssistantMessage(
            stream,
            createErrorAssistantMessage(
              model,
              `LLM response missing choices[0].message from ${endpoint}`,
            ),
          );
          return;
        }

        const blocks: (TextContent | ToolCall)[] = [];
        const textContent = extractOpenAiMessageText(msgObj.content);
        if (textContent.length > 0) {
          blocks.push({ type: "text", text: textContent });
        }

        const rawToolCalls = Array.isArray(msgObj.tool_calls) ? msgObj.tool_calls : [];
        for (let i = 0; i < rawToolCalls.length; i++) {
          const tc = rawToolCalls[i];
          const fnName = tc?.function?.name;
          if (!fnName) continue;
          const { args, argumentsError } = parseToolCallArgs(tc.function?.arguments);
          blocks.push({
            type: "toolCall",
            id: tc.id || `call_${Date.now()}_${i}`,
            name: fnName,
            arguments: args,
            ...(argumentsError ? { argumentsError } : {}),
          });
        }

        if (blocks.length === 0) {
          emitAssistantMessage(
            stream,
            createErrorAssistantMessage(
              model,
              `LLM returned empty assistant message in choices[0].message from ${endpoint}`,
            ),
          );
          return;
        }

        const hasToolCalls = blocks.some((b) => b.type === "toolCall");
        const stopReason: AssistantMessage["stopReason"] = hasToolCalls
          ? "toolUse"
          : choice?.finish_reason === "length"
            ? "length"
            : "stop";

        const promptTokens = json.usage?.prompt_tokens ?? 0;
        const completionTokens = json.usage?.completion_tokens ?? 0;
        const totalTokens = json.usage?.total_tokens ?? promptTokens + completionTokens;

        const assistantMessage: AssistantMessage = {
          role: "assistant",
          content: blocks,
          api: model.api,
          provider: model.provider,
          model: model.id,
          ...(json.model ? { responseModel: json.model } : {}),
          ...(json.id ? { responseId: json.id } : {}),
          usage: {
            input: promptTokens,
            output: completionTokens,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason,
          timestamp: Date.now(),
        };

        emitAssistantMessage(stream, assistantMessage);
      } catch (err) {
        const aborted = Boolean(options?.signal?.aborted);
        emitAssistantMessage(
          stream,
          createErrorAssistantMessage(
            model,
            err instanceof Error ? err.message : String(err),
            aborted,
          ),
        );
      }
    });

    return stream;
  };
}

/**
 * Router that returns the appropriate Pi `StreamFn` for a configured `LlmProfile`.
 */
export function createStreamFn(
  profile: LlmProfile,
  mockRuntimeCtx?: MockStreamRuntimeContext,
): StreamFn {
  if (profile.provider === "mock") {
    if (!mockRuntimeCtx) {
      return (model: Model<Api>): AssistantMessageEventStream => {
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          emitAssistantMessage(
            stream,
            buildMockAssistantMessage(model, JSON.stringify({ draftCandidates: ["收到，稍后回复你。"], confidence: 0.7, uncertaintyReason: "", citations: [] }), "stop"),
          );
        });
        return stream;
      };
    }
    return createMockStreamFn(mockRuntimeCtx);
  }

  if (profile.provider === "openai_compatible" || profile.provider === "ollama") {
    return createOpenAiCompatibleStreamFn(profile);
  }

  // Fallback for anthropic/google if an OpenAI-compatible gateway baseUrl is configured.
  if (profile.baseUrl) {
    return createOpenAiCompatibleStreamFn(profile);
  }

  return (model: Model<Api>): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      emitAssistantMessage(
        stream,
        createErrorAssistantMessage(
          model,
          `Provider "${profile.provider}" requires an OpenAI-compatible baseUrl in Phase 0 (supported natively: mock, openai_compatible, ollama).`,
        ),
      );
    });
    return stream;
  };
}

export interface LlmConnectivityTestResult {
  ok: boolean;
  provider: string;
  model: string;
  latencyMs: number;
  replyPreview?: string;
  error?: string;
}

/**
 * FR-43.3: Executes a minimal 1-turn live connectivity probe against an `LlmProfile`.
 * Never throws; always returns structured connectivity status, latency, and preview or error.
 */
export async function testLlmProfileConnectivity(
  profile: LlmProfile,
  customFetch?: typeof fetch,
): Promise<LlmConnectivityTestResult> {
  const startedAt = Date.now();
  const model = createModelForProfile(profile, "fast");

  if (profile.provider === "mock") {
    return {
      ok: true,
      provider: "mock",
      model: model.id,
      latencyMs: Math.max(0, Date.now() - startedAt),
      replyPreview: "mock-pong",
    };
  }

  if (
    profile.provider !== "openai_compatible" &&
    profile.provider !== "ollama" &&
    !profile.baseUrl
  ) {
    return {
      ok: false,
      provider: profile.provider,
      model: model.id,
      latencyMs: Math.max(0, Date.now() - startedAt),
      error: `Provider "${profile.provider}" requires an OpenAI-compatible baseUrl (supported natively: mock, openai_compatible, ollama).`,
    };
  }

  if (
    profile.provider === "openai_compatible" &&
    !resolveProfileApiKey(profile) &&
    !/^https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0)(?::\d+)?/i.test(model.baseUrl)
  ) {
    const envHint = profile.apiKeyEnv?.trim() || "DEEPSEEK_API_KEY / OPENAI_API_KEY";
    return {
      ok: false,
      provider: profile.provider,
      model: model.id,
      latencyMs: Math.max(0, Date.now() - startedAt),
      error: `未检测到 API Key：请在本路由的「API Key 直填」框输入密钥，或在 .env 中配置环境变量 ${envHint}`,
    };
  }

  try {
    const streamFn = createOpenAiCompatibleStreamFn(profile);
    const context = normalizeContext({
      messages: [
        {
          role: "user",
          content: "Reply with OK",
          timestamp: Date.now(),
        },
      ],
    });

    const stream = await streamFn(model, context, {
      maxTokens: 64,
      temperature: 0,
      signal: AbortSignal.timeout(20_000),
      ...(customFetch ? { fetch: customFetch } : {}),
    });

    const msg = await stream.result();
    const latencyMs = Math.max(0, Date.now() - startedAt);

    if (msg.stopReason === "error" || msg.stopReason === "aborted") {
      return {
        ok: false,
        provider: profile.provider,
        model: model.id,
        latencyMs,
        error: msg.errorMessage || `LLM probe failed (${msg.stopReason})`,
      };
    }

    const replyPreview = contentText(msg.content).trim().slice(0, 120);
    return {
      ok: true,
      provider: profile.provider,
      model: msg.responseModel || model.id,
      latencyMs,
      replyPreview: replyPreview || "OK",
    };
  } catch (err) {
    return {
      ok: false,
      provider: profile.provider,
      model: model.id,
      latencyMs: Math.max(0, Date.now() - startedAt),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
