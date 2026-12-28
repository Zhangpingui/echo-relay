export {
  MAX_AGENT_TURNS,
  type DraftReplyInput,
  type DraftReplyOutput,
  type LlmMessage,
  type PolishDraftInput,
  type PolishDraftOutput,
  type ReadonlyDataProvider,
} from "./types.js";

export {
  createConvertToLlm,
  escapeUntrustedTagMarkers,
  fenceUntrustedMessage,
  fenceWorkspaceFact,
  type ExternalImAgentMessage,
} from "./fencing.js";

export {
  assertReadonlyToolsOnly,
  createReadonlyAgentTools,
  isReadonlyAgentToolName,
  neutralizeFenceInToolText,
} from "./tools.js";

export {
  resolveChatCompletionsEndpoint,
  resolveProfileApiKey,
  testLlmProfileConnectivity,
  type LlmConnectivityTestResult,
} from "./model-router.js";

export {
  createReadonlyDraftAgent,
  draftReply,
  shouldUseReadonlyAgent,
} from "./drafter.js";

export {
  extractMonetaryAmounts,
  extractUrls,
  polishDraft,
  verifyNoHallucinatedFacts,
  type HallucinationCheckResult,
} from "./polisher.js";
