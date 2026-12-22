import type { FlatStructureQuestion } from "@/lib/exams/structure-questions";

/**
 * Multimodal LLM client contract for MarkInsight.
 *
 * Product lock: MVP scoring/analysis goes through **OpenRouter** only
 * (OpenAI-compatible Chat Completions API at https://openrouter.ai/api/v1).
 *
 * TODO(knife-1): Implement real HTTP calls (fetch/openai SDK) — no live calls in scaffold.
 * TODO(knife-1): Structured outputs → QuestionScore (topic, itemType, score, maxScore).
 * TODO(optional): Jina for syllabus/PDF text extraction or embeddings — not on the critical path.
 */

export type LlmContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  /** OpenRouter / OpenAI-compatible PDF (and other file) attachment. */
  | {
      type: "file";
      file: { filename: string; file_data: string };
    };

export type LlmChatMessage = {
  role: "system" | "user" | "assistant";
  content: string | LlmContentPart[];
};

export type LlmChatRequest = {
  /** OpenRouter model id, e.g. `google/gemini-2.5-flash` (placeholder until locked). */
  model: string;
  messages: LlmChatMessage[];
  temperature?: number;
  /** Hint for JSON object responses when the model supports it. */
  responseFormat?: "json_object" | "text";
  maxTokens?: number;
  /** Overrides the default per-request abort. Scoring batches need longer than a short chat. */
  timeoutMs?: number;
};

/** Token and USD totals for one model call, or a sum of calls. */
export type LlmUsageTotals = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Provider-reported USD. Null when no call included a cost figure. */
  costUsd: number | null;
  /** False when at least one call omitted cost, so costUsd is a partial sum. */
  costComplete: boolean;
  callCount: number;
};

export type LlmChatResponse = {
  content: string;
  /** Model id actually used (from request or provider response). Persist on AnalysisJob / result rows. */
  llmModel: string;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    costUsd?: number | null;
  };
};

/** Exam paper / answer-key structure extraction (multimodal). */
export type AnalyzeExamStructureInput = {
  schoolId: string;
  examId: string;
  /** Object-storage keys or signed URLs for question paper / answer key assets. */
  assetRefs: Array<{
    kind: string;
    storageKey: string;
    mimeType?: string | null;
    fileName?: string | null;
  }>;
  /** Allowlisted model id from SchoolSettings for this run. */
  modelOverride?: string;
  /** Admin-configured system prompt. Falls back to the built-in default when omitted. */
  systemPrompt?: string;
  /** Called as questions are recognised so the exam page can show live progress. */
  onProgress?: (update: StructureProgressUpdate) => void | Promise<void>;
};

export type StructureProgressUpdate = {
  stage: "reading" | "receiving" | "question" | "saving";
  completed: number;
  total: number;
  questionKey: string | null;
  partKeys: string[];
  note: string | null;
  /** True when a whole numbered question has been committed. */
  commit: boolean;
  /** When set, drop existing rows for these parent keys before appending questions. */
  replaceParentKeys?: string[];
  questions?: FlatStructureQuestion[];
};

export type AnalyzeExamStructureResult = {
  /** Model id used for this structure analysis — must be persisted (Exam.structureLlmModel + AnalysisJob.llmModel). */
  llmModel: string;
  questions: FlatStructureQuestion[];
  rawModelText?: string;
};

/** Per-submission scoring against known structure (multimodal). */
export type ScoreSubmissionInput = {
  schoolId: string;
  examId: string;
  submissionId: string;
  /** Student script asset ref(s). */
  assetRefs: Array<{ kind: string; storageKey: string; mimeType?: string | null; fileName?: string | null }>;
  /** Uploaded answer key. Scoring copies its mark scheme before judging the script. */
  answerKeyRefs: Array<{ kind: string; storageKey: string; mimeType?: string | null; fileName?: string | null }>;
  /** Optional question paper asset ref(s) for visual context when needed. */
  paperRefs?: Array<{ kind: string; storageKey: string; mimeType?: string | null; fileName?: string | null }>;
  /** Expected items from prior exam-structure analysis. */
  questions: AnalyzeExamStructureResult["questions"];
  /** Persist guides copied from the answer key so the next run can reuse them. */
  onMarkingGuides?: (guides: Array<{
    questionKey: string;
    modelAnswer: string;
    markingCriteria: string;
  }>) => void | Promise<void>;
  /** Allowlisted model id from SchoolSettings for this run. */
  modelOverride?: string;
  /** Admin-configured system prompt. Falls back to the built-in default when omitted. */
  systemPrompt?: string;
  /** Called as each numbered question is scored so the result page can show progress. */
  onProgress?: (update: StructureProgressUpdate) => void | Promise<void>;
};

export type ScoreSubmissionResult = {
  /** Model id used for this scoring — must be persisted (Submission.scoringLlmModel + AnalysisJob.llmModel). */
  llmModel: string;
  /** Whole-paper revision order, Traditional Chinese (Hong Kong) and English. */
  studyFocusZh: string;
  studyFocusEn: string;
  scores: Array<{
    questionKey: string;
    topic: string;
    itemType: string;
    score: number;
    maxScore: number;
    recognizedAnswer?: string;
    feedback?: string;
    didWellZh: string;
    didWellEn: string;
    weaknessZh: string;
    weaknessEn: string;
    mistakesToWatchZh: string;
    mistakesToWatchEn: string;
    howToImproveZh: string;
    howToImproveEn: string;
  }>;
  rawModelText?: string;
};

/**
 * Provider-agnostic interface; MVP implementation MUST target OpenRouter.
 */
export interface LlmClient {
  /** Sum of token and cost figures from every call on this client instance. */
  snapshotUsage(): LlmUsageTotals;

  /** Low-level chat/completions (OpenAI-compatible). */
  chat(request: LlmChatRequest): Promise<LlmChatResponse>;

  /** High-level: derive exam question structure + tags. */
  analyzeExamStructure(
    input: AnalyzeExamStructureInput,
  ): Promise<AnalyzeExamStructureResult>;

  /** High-level: score one student submission. */
  scoreSubmission(input: ScoreSubmissionInput): Promise<ScoreSubmissionResult>;
}
