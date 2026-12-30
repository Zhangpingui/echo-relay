import type { Message as PiLlmMessage } from "@earendil-works/pi-ai";
import type {
  Channel,
  Citation,
  Contact,
  ExecutionPath,
  LlmProfile,
  Memory,
  MemoryType,
  Message,
  PolishPreset,
  PrivacyDomain,
  RelationTag,
  StyleFeedback,
  ToolTraceEntry,
  WorkProgressCardForPrompt,
} from "@echo-relay/shared";

export const MAX_AGENT_TURNS = 4;

export type LlmMessage = PiLlmMessage;

export interface ReadonlyDataProvider {
  getRecentThread(contactId: string, privacyDomain: PrivacyDomain, limit: number): Promise<Message[]>;
  searchChatHistory(
    query: string,
    privacyDomain: PrivacyDomain,
    contactId?: string,
    limit?: number,
  ): Promise<Message[]>;
  getContactProfile(contactId: string, privacyDomain: PrivacyDomain): Promise<Contact | null>;
  searchMemories(
    query: string,
    privacyDomain: PrivacyDomain,
    contactId?: string,
    memoryTypes?: MemoryType[],
    limit?: number,
  ): Promise<Memory[]>;
  searchStyleFeedback(
    relationTag: RelationTag,
    privacyDomain: PrivacyDomain,
    contactId?: string,
    limit?: number,
  ): Promise<StyleFeedback[]>;
  queryWorkDashboard?(
    query: string,
    privacyDomain: PrivacyDomain,
    contactId: string,
    limit?: number,
    probedWorkItemIds?: Set<string>,
  ): Promise<WorkProgressCardForPrompt[]>;
}

export interface DraftReplyInput {
  channel: Channel;
  contact: Contact;
  incomingMessages: Message[];
  combinedText: string;
  profile: LlmProfile;
  dataProvider: ReadonlyDataProvider;
  maxTurns?: number;
  probedWorkItemIds?: Set<string>;
  testOptions?: {
    forceInfiniteToolLoop?: boolean;
    overrideConfidence?: number;
    forcePath?: ExecutionPath;
  };
}

export interface DraftReplyOutput {
  executionPath: ExecutionPath;
  toolTrace: ToolTraceEntry[];
  draftCandidates: string[];
  confidence: number;
  uncertaintyReason: string;
  citations: Citation[];
  maxTurnsExceeded: boolean;
  /** A fallback cannot become eligible for automatic dispatch by lowering a threshold. */
  requiresReview?: boolean;
  detectedNegativeEmotion?: boolean;
  workProgressCards?: WorkProgressCardForPrompt[];
}

export interface PolishDraftInput {
  currentText: string;
  preset: PolishPreset;
  instruction?: string;
  contact: Contact;
  citations: Citation[];
  profile: LlmProfile;
}

export interface PolishDraftOutput {
  polishedText: string;
  presetUsed: PolishPreset;
  note: string;
}

export interface ReadonlyToolDetails {
  toolName: string;
  privacyDomain: PrivacyDomain;
  resultCount: number;
  summary: string;
  citations: Citation[];
  messages?: Message[];
  memories?: Memory[];
  styleFeedback?: StyleFeedback[];
  contactProfile?: Contact | null;
  workProgressCards?: WorkProgressCardForPrompt[];
}

export interface PrefetchedContext {
  contactProfile: Contact;
  recentThread: Message[];
  historyHits: Message[];
  memories: Memory[];
  styleFeedback: StyleFeedback[];
  workProgressCards?: WorkProgressCardForPrompt[];
}
