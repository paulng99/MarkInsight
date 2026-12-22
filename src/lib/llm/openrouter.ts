import {
  applyPrintedPartMarksOnly,
  applySyllabusLabels,
  buildPaperBatchSystemPrompt,
  dedupePartRows,
  digestStructureBuffer,
  flattenRawQuestion,
  flattenStructurePayload,
  formatMarkAllocation,
  mergeParentRows,
  missingAllocatedQuestions,
  normalizeQuestionKeyForLookup,
  parentsMissingParts,
  preferQuestionWording,
  readMarkAllocation,
  replaceParentQuestions,
  scanBatchInstruction,
  STRUCTURE_PROMPT_ADDENDUM,
  usableScanQuestion,
  type DigestedQuestion,
  type FlatStructureQuestion,
  type SyllabusLabel,
} from "@/lib/exams/structure-questions";
import {
  formatUploadedMarkingBlock,
  parseMarkingGuidePayload,
  type MarkingGuide,
} from "@/lib/exams/marking-scheme";
import { normalizeImageBuffer } from "@/lib/exams/image-preprocess";
import {
  indexStudentTranscriptions,
  parseTranscriptionPayload,
  selectRelevantPagesForBatch,
  type PageTranscriptionItem,
  type StudentAnswerExtract,
} from "@/lib/exams/script-transcription";
import {
  buildDemoStudyReport,
  parseSubmissionScorePayload,
  readBilingual,
} from "@/lib/exams/study-report";
import type {
  AnalyzeExamStructureInput,
  AnalyzeExamStructureResult,
  LlmChatRequest,
  LlmChatResponse,
  LlmClient,
  LlmContentPart,
  LlmUsageTotals,
  ScoreSubmissionInput,
  ScoreSubmissionResult,
  StructureProgressUpdate,
} from "@/lib/llm/types";
import { parseOpenRouterModelAllowlist } from "@/lib/config/openrouter-model-allowlist";
import { addUsage, emptyUsage, parseProviderUsage, type ProviderUsage } from "@/lib/llm/usage";
import {
  ANALYSIS_BUSY,
  ANALYSIS_FAILED_GENERIC,
  ANALYSIS_NOT_CONFIGURED,
  ANALYSIS_UNSUPPORTED_FILE,
  AppError,
  sanitizeVendorLeak,
} from "@/lib/errors";
import { llmConcurrency, mapWithConcurrency } from "@/lib/llm/concurrency";
import { DEFAULT_SYSTEM_PROMPTS, SCORING_PROMPT_ADDENDUM } from "@/lib/llm/system-prompts";
import { packScoreBatches } from "@/lib/llm/score-batches";
import {
  ANALYSIS_TIMEOUT_ZH,
  isAbortError,
  llmTimeoutMs,
  SCORING_LLM_TIMEOUT_MS,
} from "@/lib/llm/timeout";
import { renderAssetsToPages, type RenderedAssetPage } from "@/lib/exams/pdf-page-images";
import { readSyllabusExcerpt } from "@/lib/exams/syllabus-excerpt";
import { getObjectBytes, isImageMime, isPdfMime, toDataUrl } from "@/lib/storage";

/**
 * OpenRouter-backed LLM client.
 *
 * Base URL: OPENROUTER_BASE_URL (default https://openrouter.ai/api/v1)
 * Auth: Authorization: Bearer OPENROUTER_API_KEY
 *
 * When OPENROUTER_API_KEY is missing:
 * - If MARKINSIGHT_ANALYSIS_DEMO=true → deterministic offline results (local verify)
 * - Else → fail with vendor-neutral AppError
 *
 * Product UI must never show vendor brand names.
 */

export type OpenRouterClientConfig = {
  apiKey: string | undefined;
  baseUrl: string;
  /** Default model for exam structure (multimodal). */
  examStructureModel: string;
  /** Default model for student submission scoring (multimodal). */
  scoringModel: string;
  /** Optional OpenRouter ranking headers. */
  siteUrl?: string;
  siteName?: string;
  demoMode: boolean;
};

export function loadOpenRouterConfigFromEnv(): OpenRouterClientConfig {
  const allowlist = parseOpenRouterModelAllowlist();
  const fallback = allowlist[0] ?? "openrouter/auto";
  const structure =
    process.env.OPENROUTER_EXAM_STRUCTURE_MODEL || fallback;
  const scoring = process.env.OPENROUTER_SCORING_MODEL || fallback;

  return {
    apiKey: process.env.OPENROUTER_API_KEY?.trim() || undefined,
    baseUrl:
      process.env.OPENROUTER_BASE_URL?.replace(/\/$/, "") ||
      "https://openrouter.ai/api/v1",
    examStructureModel: structure,
    scoringModel: scoring,
    siteUrl: process.env.OPENROUTER_SITE_URL || undefined,
    siteName: process.env.OPENROUTER_SITE_NAME || "MarkInsight",
    demoMode: process.env.MARKINSIGHT_ANALYSIS_DEMO === "true",
  };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Large multimodal requests often hit provider rate limits (429).
 * Retry those, and brief 503s, with bounded backoff (honoring Retry-After up to 30s).
 * Each attempt is bounded by MARKINSIGHT_LLM_TIMEOUT_MS (default 120s).
 */
async function fetchChatWithRetry(
  url: string,
  headers: Record<string, string>,
  body: string,
  model: string,
  timeoutMs = llmTimeoutMs(),
): Promise<Response> {
  const waitsMs = [0, 3_000, 8_000, 18_000];
  let last: Response | null = null;
  let retryAfterMs: number | null = null;

  for (let attempt = 0; attempt < waitsMs.length; attempt++) {
    const waitMs = attempt > 0 ? (retryAfterMs ?? waitsMs[attempt]!) : 0;
    retryAfterMs = null;
    if (waitMs > 0) {
      await sleep(waitMs);
    }
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (isAbortError(error)) {
        throw new AppError(ANALYSIS_TIMEOUT_ZH, 504, "llm_timeout");
      }
      throw error;
    }
    if (response.ok) return response;
    last = response;
    const retryable = response.status === 429 || response.status === 503;
    const retryHeader = response.headers.get("retry-after");
    if (retryable && retryHeader) {
      const secs = Number(retryHeader.trim());
      if (Number.isFinite(secs) && secs > 0) {
        retryAfterMs = Math.min(30_000, Math.round(secs * 1000));
      }
    }
    console.error(
      "[llm] chat HTTP",
      response.status,
      "model=",
      model,
      "attempt=",
      attempt + 1,
    );
    if (!retryable) return response;
  }

  if (!last) {
    throw new AppError(ANALYSIS_FAILED_GENERIC, 502, "llm_network_error");
  }
  return last;
}

function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new AppError(ANALYSIS_FAILED_GENERIC, 502, "llm_parse_error");
  }
}

export class OpenRouterLlmClient implements LlmClient {
  private usageLedger: LlmUsageTotals = emptyUsage();

  constructor(private readonly config: OpenRouterClientConfig) {}

  snapshotUsage(): LlmUsageTotals {
    return { ...this.usageLedger };
  }

  private recordUsage(usage: ProviderUsage | undefined | null) {
    const parsed = parseProviderUsage(usage);
    if (!parsed) return;
    this.usageLedger = addUsage(this.usageLedger, parsed);
  }

  async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    if (!this.config.apiKey) {
      throw new AppError(ANALYSIS_NOT_CONFIGURED, 503, "llm_not_configured");
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.config.apiKey}`,
      "Content-Type": "application/json",
    };
    if (this.config.siteUrl) headers["HTTP-Referer"] = this.config.siteUrl;
    if (this.config.siteName) headers["X-Title"] = this.config.siteName;

    const payload = JSON.stringify({
      model: request.model,
      messages: request.messages,
      temperature: request.temperature ?? 0.2,
      ...(request.maxTokens ? { max_tokens: request.maxTokens } : {}),
      ...(request.responseFormat === "json_object"
        ? { response_format: { type: "json_object" } }
        : {}),
    });

    let response: Response;
    try {
      response = await fetchChatWithRetry(
        `${this.config.baseUrl}/chat/completions`,
        headers,
        payload,
        request.model,
        request.timeoutMs,
      );
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (isAbortError(error)) {
        throw new AppError(ANALYSIS_TIMEOUT_ZH, 504, "llm_timeout");
      }
      throw new AppError(ANALYSIS_FAILED_GENERIC, 502, "llm_network_error");
    }

    if (!response.ok) {
      // Never surface provider body (may contain vendor names) to clients.
      console.error("[llm] chat HTTP", response.status, "model=", request.model);
      if (response.status === 429 || response.status === 503) {
        throw new AppError(ANALYSIS_BUSY, 503, "llm_busy");
      }
      if (response.status === 400 || response.status === 415 || response.status === 413) {
        throw new AppError(ANALYSIS_UNSUPPORTED_FILE, 502, "llm_http_error");
      }
      throw new AppError(ANALYSIS_FAILED_GENERIC, 502, "llm_http_error");
    }

    const data = (await response.json()) as {
      model?: string;
      choices?: Array<{ message?: { content?: string | null } }>;
      usage?: ProviderUsage;
    };

    this.recordUsage(data.usage);

    const content = data.choices?.[0]?.message?.content ?? "";
    if (!content) {
      console.error("[llm] empty content model=", request.model);
      throw new AppError(
        "Analysis failed. The selected model returned no result for this file. Try another analysis model or re-upload as JPEG/PNG.",
        502,
        "llm_empty_response",
      );
    }

    return {
      content,
      llmModel: data.model || request.model,
      usage: {
        promptTokens: data.usage?.prompt_tokens,
        completionTokens: data.usage?.completion_tokens,
        totalTokens: data.usage?.total_tokens,
        costUsd: parseProviderUsage(data.usage)?.costUsd ?? null,
      },
    };
  }

  private async *chatDeltas(request: LlmChatRequest): AsyncGenerator<{
    text?: string;
    reasoning?: string;
    finishReason?: string;
  }> {
    if (!this.config.apiKey) {
      throw new AppError(ANALYSIS_NOT_CONFIGURED, 503, "llm_not_configured");
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.config.apiKey}`,
      "Content-Type": "application/json",
    };
    if (this.config.siteUrl) headers["HTTP-Referer"] = this.config.siteUrl;
    if (this.config.siteName) headers["X-Title"] = this.config.siteName;

    const payload = JSON.stringify({
      model: request.model,
      messages: request.messages,
      temperature: request.temperature ?? 0.2,
      stream: true,
      stream_options: { include_usage: true },
      ...(request.maxTokens ? { max_tokens: request.maxTokens } : {}),
      ...(request.responseFormat === "json_object"
        ? { response_format: { type: "json_object" } }
        : {}),
    });

    let response: Response;
    try {
      response = await fetchChatWithRetry(
        `${this.config.baseUrl}/chat/completions`,
        headers,
        payload,
        request.model,
        request.timeoutMs,
      );
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (isAbortError(error)) {
        throw new AppError(ANALYSIS_TIMEOUT_ZH, 504, "llm_timeout");
      }
      throw new AppError(ANALYSIS_FAILED_GENERIC, 502, "llm_network_error");
    }

    if (!response.ok || !response.body) {
      console.error("[llm] stream HTTP", response.status, "model=", request.model);
      if (response.status === 429 || response.status === 503) {
        throw new AppError(ANALYSIS_BUSY, 503, "llm_busy");
      }
      throw new AppError(ANALYSIS_FAILED_GENERIC, 502, "llm_http_error");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let carry = "";
    let streamUsage: ProviderUsage | null = null;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        carry += decoder.decode(value, { stream: true });
        const lines = carry.split("\n");
        carry = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const data = trimmed.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          let parsed: {
            usage?: ProviderUsage;
            choices?: Array<{
              finish_reason?: string | null;
              delta?: {
                content?: string | null;
                reasoning?: string | null;
                reasoning_content?: string | null;
              };
            }>;
          };
          try {
            parsed = JSON.parse(data) as typeof parsed;
          } catch {
            continue;
          }
          if (parsed.usage) streamUsage = parsed.usage;
          const choice = parsed.choices?.[0];
          const delta = choice?.delta;
          const reasoning = delta?.reasoning || delta?.reasoning_content;
          if (typeof reasoning === "string" && reasoning.trim()) {
            yield { reasoning: reasoning.trim() };
          }
          if (typeof delta?.content === "string" && delta.content) {
            yield { text: delta.content };
          }
          if (choice?.finish_reason) yield { finishReason: choice.finish_reason };
        }
      }
    } finally {
      this.recordUsage(streamUsage);
    }
  }

  private async assetParts(
    assetRefs: Array<{ kind: string; storageKey: string; mimeType?: string | null; fileName?: string | null }>,
  ) {
    const parts: Array<
      | { type: "text"; text: string }
      | { type: "image_url"; image_url: { url: string } }
      | { type: "file"; file: { filename: string; file_data: string } }
    > = [];
    const kindLabel: Record<string, string> = {
      QUESTION_PAPER: "Question Paper",
      ANSWER_KEY: "Answer Key",
      STUDENT_SCRIPT: "Student Script",
      SYLLABUS: "Syllabus",
    };
    const counts = new Map<string, number>();

    for (const ref of assetRefs) {
      const idx = (counts.get(ref.kind) ?? 0) + 1;
      counts.set(ref.kind, idx);
      const label = kindLabel[ref.kind] ?? ref.kind;
      parts.push({
        type: "text",
        text: `${label} — File ${idx}${ref.fileName ? ` (${ref.fileName})` : ""}`,
      });
      try {
        if ((ref.mimeType || "").startsWith("text/")) {
          const text = (await getObjectBytes(ref.storageKey)).toString("utf8").slice(0, 80_000);
          parts.push({
            type: "text",
            text: `Text content:\n${text}`,
          });
          continue;
        }

        if (isImageMime(ref.mimeType)) {
          const rawBytes = await getObjectBytes(ref.storageKey);
          const normalized = await normalizeImageBuffer(rawBytes, { maxEdge: 1800, quality: 85 });
          parts.push({ type: "image_url", image_url: { url: normalized.dataUrl } });
          continue;
        }

        // PDFs must use OpenRouter `file` parts when falling back from rendered page images.
        if (isPdfMime(ref.mimeType) || ref.storageKey.toLowerCase().endsWith(".pdf")) {
          const url = await toDataUrl(ref.storageKey, "application/pdf");
          const filename =
            ref.fileName?.replace(/[^\w.\-]+/g, "_") ||
            ref.storageKey.split("/").pop()?.replace(/[^\w.\-]+/g, "_") ||
            "document.pdf";
          parts.push({
            type: "file",
            file: { filename, file_data: url },
          });
          continue;
        }

        parts.push({
          type: "text",
          text: `Unsupported asset mime ${ref.mimeType || "unknown"}; upload PDF or image.`,
        });
      } catch (error) {
        throw error instanceof AppError
          ? error
          : new AppError("請檢查檔案", 400, "asset_read_error");
      }
    }
    return parts;
  }

  async analyzeExamStructure(
    input: AnalyzeExamStructureInput,
  ): Promise<AnalyzeExamStructureResult> {
    let llmModel = input.modelOverride || this.config.examStructureModel;

    if (!this.config.apiKey && this.config.demoMode) {
      return playDemoStructure(llmModel, input.onProgress);
    }
    if (!this.config.apiKey) {
      throw new AppError(ANALYSIS_NOT_CONFIGURED, 503, "llm_not_configured");
    }

    let pulse: StructureProgressUpdate = {
      stage: "reading",
      completed: 0,
      total: 0,
      questionKey: null,
      partKeys: [],
      note: null,
      commit: false,
    };
    const report = async (update: StructureProgressUpdate) => {
      pulse = update;
      await emitProgress(input, update);
    };
    const beat = setInterval(() => {
      void emitProgress(input, { ...pulse, commit: false, questions: undefined });
    }, 15_000);

    try {
      const paperRefs = input.assetRefs.filter((ref) => ref.kind === "QUESTION_PAPER");
      const answerKeyRefs = input.assetRefs.filter((ref) => ref.kind === "ANSWER_KEY");
      const syllabusRefs = input.assetRefs.filter((ref) => ref.kind === "SYLLABUS");

      await report({
        stage: "reading",
        completed: 0,
        total: 0,
        questionKey: null,
        partKeys: [],
        note: "正在把試題紙及答案卷逐頁轉成清晰圖片。",
        commit: false,
      });

      const rendered = await renderAssetsToPages(
        [...paperRefs, ...answerKeyRefs],
        {
          roles: ["paper", "scheme"],
          maxEdge: 1800,
          dpi: 180,
          onPage: async ({ role, page, pageCount }) => {
            if (role !== "paper") return;
            await report({
              stage: "reading",
              completed: page - 1,
              total: pageCount,
              questionKey: null,
              partKeys: [],
              note: `正在渲染試題紙（第 ${page}/${pageCount} 頁）。`,
              commit: false,
            });
          },
        },
      ).catch((error: unknown) => {
        console.error(
          "[llm] page render failed",
          error instanceof Error ? error.message : "error",
        );
        return [] as RenderedAssetPage[];
      });

      const paperPages = rendered.filter((page) => page.role === "paper");
      const schemePages = rendered.filter((page) => page.role === "scheme");

      let questions: FlatStructureQuestion[] = [];
      let rawModelText = "";

      if (paperPages.length > 0) {
        const scanned = await this.analyzeScannedPaper(llmModel, input, paperPages, report);
        if (scanned.length > 0) {
          questions = scanned;
        } else {
          console.error("[llm] rendered paper yielded no questions; falling back to file analysis");
          await report({
            stage: "reading",
            completed: 0,
            total: 0,
            questionKey: null,
            partKeys: [],
            note: "圖片逐頁分析未能抽出題目，改以原檔分析。",
            commit: false,
          });
        }
      }

      if (questions.length === 0) {
        // Fallback: send ONLY question papers (+ syllabus), never mixing answer keys into question stems.
        const structureRefs = paperRefs.length > 0 ? [...paperRefs, ...syllabusRefs] : [...input.assetRefs];
        const assetParts = await this.assetParts(structureRefs);
        const request = structureChatRequest(llmModel, input, assetParts);
        let buffer = "";
        let emitted = 0;
        let total = 0;
        let finishReason = "";

        const absorb = async (text: string) => {
          buffer = text;
          const digested = digestStructureBuffer(buffer, emitted);
          total = Math.max(total, digested.total);
          for (const item of digested.fresh) {
            emitted += 1;
            total = Math.max(total, emitted);
            questions.push(...item.rows);
            await report({
              stage: "question",
              completed: emitted,
              total,
              questionKey: item.questionKey,
              partKeys: item.partKeys,
              note: item.note || null,
              commit: true,
              questions: item.rows,
            });
          }
          return digested;
        };

        try {
          let lastDraftAt = 0;
          for await (const delta of this.chatDeltas(request)) {
            if (delta.finishReason) finishReason = delta.finishReason;
            if (delta.reasoning) {
              const now = Date.now();
              if (now - lastDraftAt > 800) {
                lastDraftAt = now;
                await report({
                  stage: "receiving",
                  completed: emitted,
                  total,
                  questionKey: null,
                  partKeys: [],
                  note: delta.reasoning.slice(-180),
                  commit: false,
                });
              }
              continue;
            }
            if (!delta.text) continue;
            buffer += delta.text;
            const digested = await absorb(buffer);
            if (digested.draft && Date.now() - lastDraftAt > 700) {
              lastDraftAt = Date.now();
              await report({
                stage: "receiving",
                completed: emitted,
                total: Math.max(total, digested.total),
                questionKey: digested.draft.questionKey,
                partKeys: [],
                note: digested.draft.note,
                commit: false,
              });
            }
          }
        } catch (error) {
          if (!buffer.trim()) {
            const chat = await this.chat(request);
            buffer = chat.content;
            llmModel = chat.llmModel || llmModel;
          } else if (error instanceof AppError && error.code !== "llm_http_error") {
            throw error;
          }
        }

        if (buffer.trim()) {
          await absorb(buffer);
        }

        if (questions.length === 0 && buffer.trim()) {
          try {
            const parsed = flattenStructurePayload(extractJsonObject(buffer));
            if (parsed.length > 0) {
              const grouped = new Map<string, FlatStructureQuestion[]>();
              for (const row of parsed) {
                const list = grouped.get(row.parentKey) ?? [];
                list.push(row);
                grouped.set(row.parentKey, list);
              }
              for (const [questionKey, rows] of grouped) {
                emitted += 1;
                questions.push(...rows);
                await report({
                  stage: "question",
                  completed: emitted,
                  total: Math.max(total, grouped.size),
                  questionKey,
                  partKeys: rows.map((row) => row.partKey).filter(Boolean),
                  note: null,
                  commit: true,
                  questions: rows,
                });
              }
              total = Math.max(total, grouped.size);
            }
          } catch (error) {
            if (error instanceof AppError) throw error;
            throw new AppError(sanitizeVendorLeak(ANALYSIS_FAILED_GENERIC), 502, "llm_parse_error");
          }
        }

        if (questions.length === 0) {
          throw new AppError(ANALYSIS_FAILED_GENERIC, 502, "llm_no_questions");
        }
        if (finishReason === "length" && (total === 0 || total > emitted)) {
          throw new AppError(
            "分析未完成，試卷題目未能全部抽出，請再試一次。",
            502,
            "llm_truncated",
          );
        }

        const missingParts = parentsMissingParts(questions);
        if (missingParts.length > 0) {
          try {
            const filled = await this.readLetterParts(
              llmModel,
              input,
              assetParts,
              missingParts,
              questions,
              report,
            );
            let merged = questions.slice();
            for (const item of filled) {
              if (item.partKeys.length === 0) continue;
              merged = replaceParentQuestions(merged, item.questionKey, item.rows);
            }
            questions.splice(0, questions.length, ...merged);
          } catch (error) {
            console.error(
              "[llm] part analysis failed",
              error instanceof Error ? error.name : "error",
            );
            await report({
              stage: "receiving",
              completed: emitted,
              total,
              questionKey: null,
              partKeys: [],
              note: "分題分析未完成，已保留各題內容。",
              commit: false,
            });
          }
        }
        rawModelText = buffer;
      }

      questions = await this.classifyAgainstSyllabus(llmModel, input, questions, report);

      // Extract official answer & marking criteria upfront when an answer key is uploaded,
      // so student scoring can start immediately without re-reading the answer key.
      if (answerKeyRefs.length > 0 && questions.length > 0) {
        try {
          const guides = await this.extractMarkingGuidesFromAssets(
            llmModel,
            questions,
            answerKeyRefs,
            report,
            schemePages,
          );
          if (guides.length > 0) {
            const byNorm = new Map(
              guides.map((guide) => [normalizeQuestionKeyForLookup(guide.questionKey), guide]),
            );
            let matchedCount = 0;
            for (const row of questions) {
              const guide =
                guides.find((item) => item.questionKey === row.questionKey) ??
                byNorm.get(normalizeQuestionKeyForLookup(row.questionKey));
              if (!guide) continue;
              row.modelAnswer = guide.modelAnswer;
              row.markingCriteria = guide.markingCriteria;
              matchedCount += 1;
            }
            await report({
              stage: "saving",
              completed: matchedCount,
              total: questions.length,
              questionKey: null,
              partKeys: [],
              note: `已同時抽取 ${matchedCount}/${questions.length} 個分題的標準答案及評分標準。`,
              commit: false,
            });
          }
        } catch (error) {
          console.error(
            "[llm] upfront answer-key extraction failed",
            error instanceof Error ? error.message : "error",
          );
          await report({
            stage: "receiving",
            completed: questions.length,
            total: questions.length,
            questionKey: null,
            partKeys: [],
            note: "答案卷暫未完整抽取，評分時或手動編輯時可補回。",
            commit: false,
          });
        }
      }

      return {
        llmModel,
        questions,
        rawModelText,
      };
    } finally {
      clearInterval(beat);
    }
  }

  private async analyzeScannedPaper(
    llmModel: string,
    input: AnalyzeExamStructureInput,
    pages: RenderedAssetPage[],
    report: (update: StructureProgressUpdate) => Promise<void>,
  ): Promise<FlatStructureQuestion[]> {
    const batches = pageBatches(pages, 4, 3);
    const system = buildPaperBatchSystemPrompt(input.systemPrompt);
    const allocation = await this.readPrintedMarkAllocation(llmModel, pages);
    const concurrency = llmConcurrency();

    await report({
      stage: "receiving",
      completed: 0,
      total: Math.max(Object.keys(allocation).length, batches.length),
      questionKey: null,
      partKeys: [],
      note: `正在並行分析試題紙（共 ${pages.length} 頁，${batches.length} 批）。`,
      commit: false,
    });

    const parseBatchBuffer = (
      buffer: string,
      onlyKeys?: string[],
    ): DigestedQuestion[] => {
      if (!buffer.trim()) return [];
      try {
        const extra = readMarkAllocation(extractJsonObject(buffer));
        for (const [key, score] of Object.entries(extra)) {
          if (allocation[key] == null) allocation[key] = score;
        }
      } catch {
        // Partial question payload may omit marks table.
      }
      let items = digestStructureBuffer(buffer, 0).fresh;
      if (items.length === 0) {
        try {
          const parsed = flattenStructurePayload(extractJsonObject(buffer));
          const grouped = new Map<string, FlatStructureQuestion[]>();
          for (const row of parsed) {
            const list = grouped.get(row.parentKey) ?? [];
            list.push(row);
            grouped.set(row.parentKey, list);
          }
          items = [...grouped.entries()].map(([questionKey, rows]) => ({
            questionKey,
            partKeys: rows.map((row) => row.partKey).filter(Boolean),
            note: "",
            rows,
          }));
        } catch {
          return [];
        }
      }
      return items.filter((item) => {
        if (onlyKeys && onlyKeys.length > 0) {
          const wanted = new Set(onlyKeys.map((k) => normalizeQuestionKeyForLookup(k)));
          if (!onlyKeys.includes(item.questionKey) && !wanted.has(normalizeQuestionKeyForLookup(item.questionKey))) {
            return false;
          }
        }
        return true;
      });
    };

    const runBatch = async (
      batch: RenderedAssetPage[],
      onlyKeys: string[] | undefined,
    ): Promise<{ batch: RenderedAssetPage[]; items: DigestedQuestion[] }> => {
      const from = batch[0]?.page ?? 1;
      const to = batch[batch.length - 1]?.page ?? from;
      const textHints = batch
        .map((page) =>
          page.extractedText && page.extractedText.length > 30
            ? `[Page ${page.page} text hint]\n${page.extractedText.slice(0, 1500)}`
            : "",
        )
        .filter(Boolean)
        .join("\n");
      const content: LlmContentPart[] = [
        {
          type: "text",
          text:
            scanBatchInstruction(from, to, allocation, onlyKeys) +
            (textHints ? `\n\nOptional text layer (trust the page images if anything differs):\n${textHints}` : ""),
        },
        ...batch.flatMap((page) => [
          {
            type: "text" as const,
            text: `Question Paper — Page ${page.page} of ${page.pageCount}.`,
          },
          { type: "image_url" as const, image_url: { url: page.dataUrl } },
        ]),
      ];
      const buffer = await this.completeScanChat(
        llmModel,
        system,
        content,
        onlyKeys && onlyKeys.length > 0 ? 12288 : 8192,
      );
      return { batch, items: parseBatchBuffer(buffer, onlyKeys) };
    };

    // Run page batches concurrently!
    let batchesDone = 0;
    const batchResults = await mapWithConcurrency(batches, concurrency, async (batch) => {
      const res = await runBatch(batch, undefined);
      batchesDone += 1;
      await report({
        stage: "receiving",
        completed: batchesDone,
        total: Math.max(batches.length, Object.keys(allocation).length),
        questionKey: null,
        partKeys: [],
        note: `已完成試題紙第 ${batch[0]?.page ?? 1}–${batch[batch.length - 1]?.page ?? 1} 頁（${batchesDone}/${batches.length} 批）。`,
        commit: false,
      });
      return res;
    });

    let questions: FlatStructureQuestion[] = [];
    const fingerprints = new Map<string, string>();
    const questionPageMap = new Map<string, Set<number>>();
    const committedParents = new Set<string>();

    const integrate = async (
      batch: RenderedAssetPage[],
      items: DigestedQuestion[],
    ) => {
      for (const item of items) {
        const rowsForCheck = preferQuestionWording(item.rows);
        const checked = { ...item, rows: rowsForCheck };
        if (!usableScanQuestion(checked)) continue;
        const fingerprint = rowsForCheck.map((row) => row.prompt.trim()).join("\n");
        const duplicate = [...fingerprints.entries()].find(
          ([key, value]) => key !== item.questionKey && value === fingerprint && fingerprint.length >= 40,
        );
        if (duplicate) continue;
        fingerprints.set(item.questionKey, fingerprint);

        const pageSet = questionPageMap.get(item.questionKey) ?? new Set<number>();
        for (const p of batch) pageSet.add(p.page);
        questionPageMap.set(item.questionKey, pageSet);

        const expected = allocation[item.questionKey];
        questions = mergeParentRows(questions, rowsForCheck, expected);
        const rows = questions.filter((row) => row.parentKey === item.questionKey);
        const done = new Set(questions.map((row) => row.parentKey));
        committedParents.add(item.questionKey);
        await report({
          stage: "question",
          completed: done.size,
          total: Math.max(Object.keys(allocation).length, done.size),
          questionKey: item.questionKey,
          partKeys: rows.map((row) => row.partKey).filter(Boolean),
          note: item.note || "已抽出此題分題。",
          commit: true,
          replaceParentKeys: [item.questionKey],
          questions: rows,
        });
      }
    };

    for (const res of batchResults) {
      await integrate(res.batch, res.items);
    }

    // Bounded 1-pass targeted recovery for missing cover questions (max 3 calls, using neighboring page bounds).
    const missing = missingAllocatedQuestions(questions, allocation);
    if (missing.length > 0 && pages.length > 0) {
      const targetJobs: Array<{ pages: RenderedAssetPage[]; keys: string[] }> = [];
      const chunks: string[][] = [];
      for (let i = 0; i < missing.length; i += 4) {
        chunks.push(missing.slice(i, i + 4));
      }
      const presentNums = [...questionPageMap.entries()]
        .map(([k, ps]) => ({ num: Number(k), pages: [...ps] }))
        .filter((item) => Number.isFinite(item.num) && item.pages.length > 0)
        .sort((a, b) => a.num - b.num);

      for (const chunk of chunks.slice(0, 3)) {
        const nums = chunk.map((k) => Number(k)).filter((n) => Number.isFinite(n));
        let lo = 1;
        let hi = pages.length;
        if (nums.length > 0 && presentNums.length > 0) {
          const minQ = Math.min(...nums);
          const maxQ = Math.max(...nums);
          const prev = [...presentNums].reverse().find((item) => item.num < minQ);
          const next = presentNums.find((item) => item.num > maxQ);
          if (prev) lo = Math.max(1, Math.min(...prev.pages));
          if (next) hi = Math.min(pages.length, Math.max(...next.pages));
        }
        const scoped = pages.filter((p) => p.page >= lo && p.page <= hi).slice(0, 4);
        if (scoped.length > 0) {
          targetJobs.push({ pages: scoped, keys: chunk });
        }
      }

      if (targetJobs.length > 0) {
        await report({
          stage: "receiving",
          completed: committedParents.size,
          total: Math.max(Object.keys(allocation).length, committedParents.size),
          questionKey: null,
          partKeys: [],
          note: `正在補抽封面表未見的題目：第 ${missing.join("、")} 題。`,
          commit: false,
        });
        const recovered = await mapWithConcurrency(targetJobs, concurrency, (job) =>
          runBatch(job.pages, job.keys),
        );
        for (const res of recovered) {
          await integrate(res.batch, res.items);
        }
      }
    }

    questions = dedupePartRows(questions);
    const reconciled = applyPrintedPartMarksOnly(questions, allocation);
    questions = reconciled.rows;
    if (questions.length === 0) return [];

    const finalMissing = missingAllocatedQuestions(questions, reconciled.allocation);
    const parents = [...new Set(questions.map((row) => row.parentKey))];
    const noteParts: string[] = [];
    if (finalMissing.length > 0) {
      noteParts.push(`未能抽出封面表第 ${finalMissing.join("、")} 題。`);
    }
    if (reconciled.mismatched.length > 0) {
      noteParts.push(
        `第 ${reconciled.mismatched.join("、")} 題分題總分與封面分數表（${formatMarkAllocation(
          Object.fromEntries(reconciled.mismatched.map((k) => [k, reconciled.allocation[k]!])),
        )}）有差異，請教師覆核。`,
      );
    }
    const note =
      noteParts.length > 0
        ? noteParts.join(" ")
        : Object.keys(reconciled.allocation).length > 0
          ? "已按封面分數表核對各題分數。"
          : "已整理各題內容。";

    await report({
      stage: "question",
      completed: parents.length,
      total: Math.max(parents.length + finalMissing.length, Object.keys(reconciled.allocation).length),
      questionKey: null,
      partKeys: [],
      note,
      commit: true,
      replaceParentKeys: [...committedParents],
      questions,
    });
    return questions;
  }

  private async readPrintedMarkAllocation(
    llmModel: string,
    pages: RenderedAssetPage[],
  ): Promise<Record<string, number>> {
    const head = pages.slice(0, 2);
    if (head.length === 0) return {};
    const content: LlmContentPart[] = [
      {
        type: "text",
        text:
          "Look only for a printed marks table (Question No. / Marks, or 題號 / 分數) whose mark cells are filled in. " +
          "A blank score grid for the marker to fill in is not a printed marks table. " +
          'Return JSON {"allocation":[{"questionKey":"1","maxScore":5}]}. ' +
          "questionKey is the question number (e.g. 1 or A1). maxScore is a number: that question's total marks from the table, not a part mark. " +
          'If no printed marks are visible, return {"allocation":[]}. Do not extract question text.',
      },
      ...head.flatMap((page) => [
        { type: "text" as const, text: `Page ${page.page}.` },
        { type: "image_url" as const, image_url: { url: page.dataUrl } },
      ]),
    ];
    try {
      const chat = await this.chat({
        model: llmModel,
        temperature: 0,
        maxTokens: 512,
        responseFormat: "json_object",
        messages: [
          {
            role: "system",
            content: "You read a marks table from an exam cover. Reply with JSON only.",
          },
          { role: "user", content },
        ],
      });
      return readMarkAllocation(extractJsonObject(chat.content));
    } catch (error) {
      console.error(
        "[llm] marks table failed",
        error instanceof Error ? error.name : "error",
      );
      return {};
    }
  }

  private async completeScanChat(
    llmModel: string,
    system: string,
    content: LlmContentPart[],
    maxTokens = 12288,
  ): Promise<string> {
    const request: LlmChatRequest = {
      model: llmModel,
      temperature: 0.1,
      maxTokens,
      responseFormat: "json_object",
      messages: [
        { role: "system", content: system },
        { role: "user", content },
      ],
    };
    let buffer = "";
    try {
      for await (const delta of this.chatDeltas(request)) {
        if (delta.text) buffer += delta.text;
      }
    } catch (error) {
      if (!buffer.trim()) {
        try {
          const chat = await this.chat(request);
          buffer = chat.content;
        } catch (fallbackError) {
          console.error(
            "[llm] page batch failed",
            fallbackError instanceof Error ? fallbackError.name : "error",
          );
          return "";
        }
      } else if (error instanceof AppError && error.code !== "llm_http_error") {
        throw error;
      }
    }
    return buffer;
  }

  async classifyAgainstSyllabus(
    llmModel: string,
    input: AnalyzeExamStructureInput,
    questions: FlatStructureQuestion[],
    report: (update: StructureProgressUpdate) => Promise<void>,
  ): Promise<FlatStructureQuestion[]> {
    if (!input.assetRefs.some((ref) => ref.kind === "SYLLABUS") || questions.length === 0) {
      return questions;
    }
    const parents = new Set(questions.map((row) => row.parentKey));
    await report({
      stage: "receiving",
      completed: parents.size,
      total: parents.size,
      questionKey: null,
      partKeys: [],
      note: "正在對照已上載的教學大綱，以中英對照寫出教學內容、題型同題目種類。 Matching the uploaded syllabus and writing teaching content, item type, and question category in Chinese and English.",
      commit: false,
    });

    let excerpt = "";
    try {
      excerpt = await readSyllabusExcerpt(input.assetRefs, [
        ...new Set(questions.map((row) => row.topic).filter((topic) => topic && topic !== "—")),
      ]);
    } catch (error) {
      console.error(
        "[llm] syllabus read failed",
        error instanceof Error ? error.name : "error",
      );
      return questions;
    }
    if (!excerpt) return questions;

    const slices: FlatStructureQuestion[][] = [];
    const size = 12;
    for (let start = 0; start < questions.length; start += size) {
      slices.push(questions.slice(start, start + size));
    }
    const sliceResults = await mapWithConcurrency(slices, llmConcurrency(), async (slice) => {
      try {
        return await this.classifySyllabusSlice(llmModel, excerpt, slice);
      } catch (error) {
        console.error(
          "[llm] syllabus classification failed",
          error instanceof Error ? error.name : "error",
        );
        return [] as SyllabusLabel[];
      }
    });
    const labels: SyllabusLabel[] = sliceResults.flat();
    if (labels.length === 0) return questions;
    const next = applySyllabusLabels(questions, labels);
    const changed = new Set<string>();
    for (let i = 0; i < questions.length; i++) {
      const before = questions[i];
      const after = next[i];
      if (!before || !after) continue;
      if (
        after.itemTypeZh !== before.itemTypeZh ||
        after.itemTypeEn !== before.itemTypeEn ||
        after.questionCategoryZh !== before.questionCategoryZh ||
        after.questionCategoryEn !== before.questionCategoryEn ||
        after.topicZh !== before.topicZh ||
        after.topicEn !== before.topicEn ||
        after.teachingContentZh !== before.teachingContentZh ||
        after.teachingContentEn !== before.teachingContentEn ||
        after.assessmentObjectiveZh !== before.assessmentObjectiveZh ||
        after.assessmentObjectiveEn !== before.assessmentObjectiveEn ||
        after.difficultyPointsZh !== before.difficultyPointsZh ||
        after.difficultyPointsEn !== before.difficultyPointsEn
      ) {
        changed.add(after.parentKey);
      }
    }
    let cursor = 0;
    for (const parent of changed) {
      cursor += 1;
      const rows = next.filter((row) => row.parentKey === parent);
      await report({
        stage: "question",
        completed: cursor,
        total: changed.size,
        questionKey: parent,
        partKeys: rows.map((row) => row.partKey).filter(Boolean),
        note: "已按教學大綱以中英對照寫出教學內容、題型與題目種類。 Wrote teaching content, item type, and question category in Chinese and English from the syllabus.",
        commit: true,
        replaceParentKeys: [parent],
        questions: rows,
      });
    }
    return next;
  }

  private async classifySyllabusSlice(
    llmModel: string,
    excerpt: string,
    questions: FlatStructureQuestion[],
  ): Promise<SyllabusLabel[]> {
    const brief = questions.map((row) => ({
      questionKey: row.questionKey,
      prompt: row.prompt.slice(0, 400),
      assessmentObjective: row.assessmentObjectiveZh || row.assessmentObjective,
      difficultyPoints: row.difficultyPointsZh || row.difficultyPoints,
    }));
    const request: LlmChatRequest = {
      model: llmModel,
      temperature: 0.1,
      maxTokens: 8000,
      responseFormat: "json_object",
      messages: [
        {
          role: "system",
          content:
            "You classify exam parts against an uploaded syllabus. Reply with JSON only. " +
            "Every text field must have a Traditional Chinese (Hong Kong) version and an English version. " +
            '{"questions":[{"questionKey":"1(a)","itemTypeZh":"","itemTypeEn":"","questionCategoryZh":"","questionCategoryEn":"","topicZh":"","topicEn":"","teachingContentZh":"","teachingContentEn":"","assessmentObjectiveZh":"","assessmentObjectiveEn":"","difficultyPointsZh":"","difficultyPointsEn":""}]}',
        },
        {
          role: "user",
          content: [
            {
              type: "text",
              text:
                "Use only the syllabus excerpt below. Write every field in Traditional Chinese (Hong Kong) and in English. Do not leave either language blank.\n" +
                "itemTypeZh is 題型 and itemTypeEn is its English name. Match the item formats listed in the syllabus when present; otherwise use standard names (e.g. 多項選擇題 / Multiple-choice question, 短題目 / Short question, 結構題 / Structured question, 論述題 / Essay).\n" +
                "questionCategory is 題目種類. Choose the one assessment objective in the syllabus that best fits that part. " +
                "questionCategoryZh is Traditional Chinese and questionCategoryEn is the matching English. " +
                "Do not give every part the same category. " +
                "Do not use a curriculum heading such as Skills and Processes or Values and Attitudes as the category.\n" +
                "topicZh and topicEn are the syllabus topic name in Chinese and English.\n" +
                "teachingContent is 教學內容 / Teaching content. From Students should learn / Students should be able to, write the curriculum points this part assesses. " +
                "teachingContentZh and teachingContentEn must say the same points. State what students are taught. Do not copy or paraphrase the exam question.\n" +
                "assessmentObjective is 考核要求 / Assessment requirement. Keep the supplied demand in both languages.\n" +
                "difficultyPoints is 難點 / Difficulty points. Keep the supplied point in both languages.\n" +
                "Return one object for every questionKey.\n\n" +
                `Syllabus excerpt:\n${excerpt}\n\nParts:\n${JSON.stringify(brief)}`,
            },
          ],
        },
      ],
    };
    const chat = await this.chat(request);
    const parsed = extractJsonObject(chat.content) as { questions?: SyllabusLabel[] };
    return Array.isArray(parsed.questions) ? parsed.questions : [];
  }

  private async readLetterParts(
    llmModel: string,
    input: AnalyzeExamStructureInput,
    assetParts: LlmContentPart[],
    missing: string[],
    current: FlatStructureQuestion[],
    report: (update: StructureProgressUpdate) => Promise<void>,
  ): Promise<DigestedQuestion[]> {
    await report({
      stage: "receiving",
      completed: 0,
      total: missing.length,
      questionKey: missing[0] ?? null,
      partKeys: [],
      note: "正在拆開每一題的分題，並逐項寫考核要求與難點。",
      commit: false,
    });

    const request: LlmChatRequest = {
      model: llmModel,
      temperature: 0.1,
      maxTokens: 16384,
      responseFormat: "json_object",
      messages: [
        {
          role: "system",
          content: [
            "You analyse lettered parts of a Hong Kong exam paper.",
            "Reply with JSON only:",
            '{"questions":[{"questionKey":"1","workingNote":"string","stem":"shared stem","parts":[{"partKey":"a","prompt":"full part text","maxScore":1,"itemType":"short","assessmentObjective":"string","difficultyPoints":"string"}]}]}',
            "Every listed question has parts on the paper, such as (a), (b), (c), (i), (ii), or （甲）（乙）.",
            "Copy each part's wording in full. Do not summarise, translate, or merge parts into the stem.",
            "partKey is the letter or numeral without brackets, for example a or ii.",
            "An empty partKey is invalid.",
            "Each part needs its own maxScore, assessmentObjective (考核要求), and difficultyPoints (難點).",
            "Write assessmentObjective and difficultyPoints in Traditional Chinese (Hong Kong), about that part only.",
            "Use the questionKey values exactly as given.",
          ].join(" "),
        },
        {
          role: "user",
          content: [
            {
              type: "text",
              text:
                `These numbered questions still need part-by-part analysis: ${missing.join(", ")}. ` +
                "Read the question paper. For each questionKey return every part in order, with the full part text and a separate analysis of that part.",
            },
            ...assetParts,
          ],
        },
      ],
    };

    let buffer = "";
    let emitted = 0;
    const found: DigestedQuestion[] = [];
    const wanted = new Set(missing);

    const accept = async (item: DigestedQuestion) => {
      if (!wanted.has(item.questionKey) || item.partKeys.length === 0) return;
      const previous = current.find((row) => row.parentKey === item.questionKey);
      const rows = item.rows.map((row) => ({
        ...row,
        topic: row.topic && row.topic !== "—" ? row.topic : previous?.topic || row.topic,
        questionCategory: row.questionCategory || previous?.questionCategory || "",
        itemType: row.itemType && row.itemType !== "short" ? row.itemType : previous?.itemType || row.itemType,
      }));
      const next = { ...item, rows };
      found.push(next);
      await report({
        stage: "question",
        completed: found.length,
        total: missing.length,
        questionKey: item.questionKey,
        partKeys: item.partKeys,
        note: item.note || "已分析此題的分題。",
        commit: true,
        replaceParentKeys: [item.questionKey],
        questions: rows,
      });
    };

    const take = async (text: string) => {
      const digested = digestStructureBuffer(text, emitted);
      for (const item of digested.fresh) {
        emitted += 1;
        await accept(item);
      }
    };

    try {
      for await (const delta of this.chatDeltas(request)) {
        if (!delta.text) continue;
        buffer += delta.text;
        await take(buffer);
      }
    } catch (error) {
      if (!buffer.trim()) {
        const chat = await this.chat(request);
        buffer = chat.content;
      } else if (error instanceof AppError && error.code !== "llm_http_error") {
        throw error;
      }
    }

    if (buffer.trim()) await take(buffer);
    if (found.length === 0 && buffer.trim()) {
      const parsed = flattenStructurePayload(extractJsonObject(buffer));
      const grouped = new Map<string, FlatStructureQuestion[]>();
      for (const row of parsed) {
        const list = grouped.get(row.parentKey) ?? [];
        list.push(row);
        grouped.set(row.parentKey, list);
      }
      for (const [questionKey, rows] of grouped) {
        const partKeys = rows.map((row) => row.partKey).filter(Boolean);
        if (!wanted.has(questionKey) || partKeys.length === 0) continue;
        const item: DigestedQuestion = { questionKey, partKeys, note: "", rows };
        await accept(item);
      }
    }

    return found;
  }

  async scoreSubmission(
    input: ScoreSubmissionInput,
  ): Promise<ScoreSubmissionResult> {
    const llmModel = input.modelOverride || this.config.scoringModel;

    if (!this.config.apiKey && this.config.demoMode) {
      return demoScoreResult(llmModel, input.questions);
    }
    if (!this.config.apiKey) {
      throw new AppError(ANALYSIS_NOT_CONFIGURED, 503, "llm_not_configured");
    }

    const batches = packScoreBatches(input.questions, {
      maxPartsPerBatch: 5,
      maxMarksPerBatch: 10,
    });
    const concurrency = llmConcurrency();

    let pulse: StructureProgressUpdate = {
      stage: "reading",
      completed: 0,
      total: batches.length,
      questionKey: null,
      partKeys: [],
      note: "正在把答卷轉成清晰圖片。",
      commit: false,
    };
    const report = async (update: StructureProgressUpdate) => {
      pulse = update;
      await input.onProgress?.(update);
    };
    const beat = setInterval(() => {
      void input.onProgress?.({ ...pulse, commit: false, questions: undefined });
    }, 15_000);

    try {
      await report(pulse);
      await this.ensureMarkingGuides(llmModel, input, report);

      const scriptPages = await renderAssetsToPages(
        input.assetRefs.map((ref) => ({ ...ref, kind: "STUDENT_SCRIPT" })),
        {
          roles: ["script"],
          maxEdge: 2048,
          dpi: 180,
          onPage: async ({ page, pageCount }) => {
            await report({
              stage: "reading",
              completed: page - 1,
              total: pageCount,
              questionKey: null,
              partKeys: [],
              note: `正在清晰化答卷（第 ${page}/${pageCount} 頁）。`,
              commit: false,
            });
          },
        },
      ).catch((error: unknown) => {
        console.error(
          "[llm] script render failed",
          error instanceof Error ? error.message : "error",
        );
        return [] as RenderedAssetPage[];
      });

      const fallbackAssetParts =
        scriptPages.length === 0 ? await this.assetParts(input.assetRefs) : [];

      // Stage 1: concurrent page-by-page handwriting transcription (NO official answers in prompt!).
      const orderedKeys = input.questions.map((row) => row.questionKey);
      const transcriptionIndex =
        scriptPages.length > 0
          ? await this.transcribeStudentScript(llmModel, scriptPages, input.questions, report)
          : new Map<string, StudentAnswerExtract>();

      const system = `${(input.systemPrompt?.trim() || DEFAULT_SYSTEM_PROMPTS.submission_scoring).trim()}\n\n${SCORING_PROMPT_ADDENDUM}`;
      let usedModel = llmModel;
      let batchesDone = 0;

      // Stage 2: concurrent evidence-grounded scoring sending ONLY relevant page image(s).
      const batchOutputs = await mapWithConcurrency(batches, concurrency, async (batch) => {
        const partKeys = batch.questions.map((row) => row.partKey).filter(Boolean);
        const batchKeys = batch.questions.map((row) => row.questionKey);
        const selectedPages =
          scriptPages.length > 0
            ? selectRelevantPagesForBatch(
                batchKeys,
                transcriptionIndex,
                scriptPages.length,
                orderedKeys,
                4,
              )
                .map((pageNum) => scriptPages.find((p) => p.page === pageNum))
                .filter((page): page is RenderedAssetPage => Boolean(page))
            : [];

        const imageParts: LlmContentPart[] =
          selectedPages.length > 0
            ? selectedPages.flatMap((page) => [
                {
                  type: "text" as const,
                  text: `Student Script — Page ${page.page} of ${page.pageCount}.`,
                },
                { type: "image_url" as const, image_url: { url: page.dataUrl } },
              ])
            : fallbackAssetParts;

        const batchScores: ScoreSubmissionResult["scores"] = [];
        const batchRaws: string[] = [];
        let pending = batch.questions;

        for (let attempt = 0; attempt < 3 && pending.length > 0; attempt++) {
          const chat = await this.chatScoring({
            model: llmModel,
            temperature: 0.1,
            maxTokens: 6144,
            timeoutMs: SCORING_LLM_TIMEOUT_MS,
            responseFormat: "json_object",
            messages: [
              { role: "system", content: system },
              {
                role: "user",
                content: [
                  {
                    type: "text",
                    text: scoringInstruction(
                      input.submissionId,
                      batch.label,
                      pending,
                      transcriptionIndex,
                    ),
                  },
                  ...imageParts,
                ],
              },
            ],
          });
          usedModel = chat.llmModel || usedModel;
          batchRaws.push(chat.content);
          let parsed: ReturnType<typeof parseSubmissionScorePayload>;
          try {
            parsed = parseSubmissionScorePayload(extractJsonObject(chat.content), pending);
          } catch (error) {
            if (error instanceof AppError) throw error;
            throw new AppError(ANALYSIS_FAILED_GENERIC, 502, "llm_parse_error");
          }
          const returned = new Set(parsed.scores.map((row) => row.questionKey));
          batchScores.push(...parsed.scores);
          pending = pending.filter((row) => !returned.has(row.questionKey));
        }

        if (pending.length > 0) {
          throw new AppError(ANALYSIS_FAILED_GENERIC, 502, "llm_no_scores");
        }

        batchesDone += 1;
        await report({
          stage: "question",
          completed: batchesDone,
          total: batches.length,
          questionKey: batch.label,
          partKeys,
          note: `已完成第 ${batch.label} 題評閱（${batchesDone}/${batches.length} 批）。`,
          commit: true,
        });

        return { batchScores, batchRaws };
      });

      const scores = batchOutputs.flatMap((out) => out.batchScores);
      const rawParts = batchOutputs.flatMap((out) => out.batchRaws);

      await report({
        stage: "saving",
        completed: batches.length,
        total: batches.length,
        questionKey: null,
        partKeys: [],
        note: "正在整理全卷溫習重點。",
        commit: false,
      });
      const focus = await this.writeStudyFocus(usedModel, scores);
      return {
        llmModel: usedModel,
        studyFocusZh: focus.zh,
        studyFocusEn: focus.en,
        scores,
        rawModelText: rawParts.join("\n"),
      };
    } finally {
      clearInterval(beat);
    }
  }

  /**
   * Stage 1 of scoring: transcribe the student's actual handwritten/circled/drawn work
   * page by page (2 pages per call, concurrent) WITHOUT showing any official answers.
   */
  private async transcribeStudentScript(
    model: string,
    scriptPages: RenderedAssetPage[],
    questions: ScoreSubmissionInput["questions"],
    report: (update: StructureProgressUpdate) => Promise<void>,
  ): Promise<Map<string, StudentAnswerExtract>> {
    const pageGroups = pageBatches(scriptPages, 2, 2);
    const questionIndex = questions
      .map((row) => `${row.questionKey}: ${(row.prompt || row.stem).replace(/\s+/g, " ").slice(0, 80)}`)
      .join("\n");
    const expectedKeys = questions.map((row) => row.questionKey);

    await report({
      stage: "reading",
      completed: 0,
      total: pageGroups.length,
      questionKey: null,
      partKeys: [],
      note: `正在逐頁辨認學生作答（共 ${scriptPages.length} 頁，${pageGroups.length} 批）。`,
      commit: false,
    });

    let done = 0;
    const itemsByGroup = await mapWithConcurrency(
      pageGroups,
      llmConcurrency(),
      async (group) => {
        const pageNums = group.map((page) => page.page);
        try {
          const chat = await this.chat({
            model,
            temperature: 0,
            maxTokens: 4096,
            timeoutMs: SCORING_LLM_TIMEOUT_MS,
            responseFormat: "json_object",
            messages: [
              {
                role: "system",
                content:
                  "You transcribe a student's handwritten exam script accurately. Do NOT grade and do NOT solve the questions. " +
                  "Copy exactly what the student wrote, circled, ticked, crossed out, or drew — preserve math notation, signs, units, and MCQ option letters. " +
                  "Explicitly note crossed-out attempts vs final kept answer, and mark blank/unattempted items. " +
                  'Reply with JSON only: {"pages":[{"page":1,"items":[{"questionKey":"1(a)","attempted":true,"transcription":"exact student work","visualNotes":"circled option / crossed out / diagram note"}]}]}',
              },
              {
                role: "user",
                content: [
                  {
                    type: "text",
                    text:
                      `Transcribe every student answer visible on script page(s) ${pageNums.join(", ")}. Match labels to this exam's question keys:\n${questionIndex}`,
                  },
                  ...group.flatMap((page) => [
                    {
                      type: "text" as const,
                      text: `Student Script — Page ${page.page} of ${page.pageCount}.`,
                    },
                    { type: "image_url" as const, image_url: { url: page.dataUrl } },
                  ]),
                ],
              },
            ],
          });
          return parseTranscriptionPayload(extractJsonObject(chat.content), pageNums);
        } catch (error) {
          console.error(
            "[llm] script transcription failed for pages",
            pageNums.join(","),
            error instanceof Error ? error.message : "error",
          );
          return [] as PageTranscriptionItem[];
        } finally {
          done += 1;
          await report({
            stage: "reading",
            completed: done,
            total: pageGroups.length,
            questionKey: null,
            partKeys: [],
            note: `已辨認答卷第 ${pageNums.join("–")} 頁（${done}/${pageGroups.length} 批）。`,
            commit: false,
          });
        }
      },
    );

    return indexStudentTranscriptions(itemsByGroup.flat(), expectedKeys);
  }

  /**
   * Extract official answers and marking criteria from uploaded ANSWER_KEY assets
   * using rendered JPEG page batches run concurrently. Shared by structure analysis
   * and scoring fallback.
   */
  private async extractMarkingGuidesFromAssets(
    model: string,
    questions: FlatStructureQuestion[],
    answerKeyRefs: Array<{ kind: string; storageKey: string; mimeType?: string | null; fileName?: string | null }>,
    report: (update: StructureProgressUpdate) => Promise<void>,
    preRenderedSchemePages?: RenderedAssetPage[],
  ): Promise<MarkingGuide[]> {
    const missingRows = questions.filter((row) => !row.markingCriteria.trim());
    if (missingRows.length === 0 || answerKeyRefs.length === 0) return [];

    const schemePages =
      preRenderedSchemePages && preRenderedSchemePages.length > 0
        ? preRenderedSchemePages
        : await renderAssetsToPages(
            answerKeyRefs.map((ref) => ({ ...ref, kind: "ANSWER_KEY" })),
            { roles: ["scheme"], maxEdge: 1800, dpi: 180 },
          ).catch((error: unknown) => {
            console.error(
              "[llm] answer-key render failed",
              error instanceof Error ? error.message : "error",
            );
            return [] as RenderedAssetPage[];
          });

    const compactList = (rows: FlatStructureQuestion[]) =>
      rows.map((row) => ({
        questionKey: row.questionKey,
        partKey: row.partKey,
        maxScore: row.maxScore,
        prompt: (row.prompt || row.stem).replace(/\s+/g, " ").slice(0, 220),
      }));

    const foundByNorm = new Map<string, MarkingGuide>();
    const rowByNorm = new Map(
      questions.map((row) => [normalizeQuestionKeyForLookup(row.questionKey), row]),
    );
    const recordGuides = (guides: MarkingGuide[]) => {
      for (const guide of guides) {
        const norm = normalizeQuestionKeyForLookup(guide.questionKey);
        const target = rowByNorm.get(norm);
        const canonicalKey = target?.questionKey ?? guide.questionKey;
        foundByNorm.set(norm, { ...guide, questionKey: canonicalKey });
      }
    };

    const callGuideExtraction = async (
      rows: FlatStructureQuestion[],
      mediaParts: LlmContentPart[],
      scopeNote: string,
    ): Promise<MarkingGuide[]> => {
      if (rows.length === 0) return [];
      const chat = await this.chatScoring({
        model,
        temperature: 0.1,
        maxTokens: 6144,
        timeoutMs: SCORING_LLM_TIMEOUT_MS,
        responseFormat: "json_object",
        messages: [
          {
            role: "system",
            content:
              "You copy a marking scheme from the attached answer key pages. " +
              "Return ONLY the questionKeys whose official answers and mark allocations are visible on these pages. " +
              "For each found questionKey, copy modelAnswer and markingCriteria verbatim (include how each mark is awarded and accepted alternatives). " +
              "Do not invent marks or change maxScore. " +
              'Reply with JSON only: {"items":[{"questionKey":"string","modelAnswer":"string","markingCriteria":"string"}]}',
          },
          {
            role: "user",
            content: [
              {
                type: "text",
                text:
                  `${scopeNote}\nMatch to these questionKeys:\n` +
                  JSON.stringify(compactList(rows)),
              },
              ...mediaParts,
            ],
          },
        ],
      });
      try {
        return parseMarkingGuidePayload(extractJsonObject(chat.content));
      } catch (error) {
        console.error(
          "[llm] marking guide parse failed",
          error instanceof Error ? error.name : "error",
        );
        return [];
      }
    };

    const concurrency = llmConcurrency();

    if (schemePages.length > 0) {
      const batches = pageBatches(schemePages, 4, 3);
      await report({
        stage: "reading",
        completed: 0,
        total: batches.length,
        questionKey: null,
        partKeys: [],
        note: `正在並行讀取答案卷及評分標準（共 ${schemePages.length} 頁，${batches.length} 批）。`,
        commit: false,
      });

      let done = 0;
      const batchGuides = await mapWithConcurrency(batches, concurrency, async (batch) => {
        const from = batch[0]?.page ?? 1;
        const to = batch[batch.length - 1]?.page ?? from;
        const textHints = batch
          .map((page) =>
            page.extractedText && page.extractedText.length > 30
              ? `[Answer Key Page ${page.page} text hint]\n${page.extractedText.slice(0, 1500)}`
              : "",
          )
          .filter(Boolean)
          .join("\n");
        const parts: LlmContentPart[] = [
          ...(textHints
            ? [{ type: "text" as const, text: `Optional text layer:\n${textHints}` }]
            : []),
          ...batch.flatMap((page) => [
            {
              type: "text" as const,
              text: `Answer Key — Page ${page.page} of ${page.pageCount}.`,
            },
            { type: "image_url" as const, image_url: { url: page.dataUrl } },
          ]),
        ];
        const result = await callGuideExtraction(
          missingRows,
          parts,
          `Extract official answers and marking criteria visible on answer key pages ${from}–${to}.`,
        );
        done += 1;
        await report({
          stage: "reading",
          completed: done,
          total: batches.length,
          questionKey: null,
          partKeys: [],
          note: `已讀取答案卷第 ${from}–${to} 頁（${done}/${batches.length} 批）。`,
          commit: false,
        });
        return result;
      });
      for (const list of batchGuides) recordGuides(list);

      // At most 1 targeted batched retry for any still-missing keys (grouped by 8 per call).
      const stillMissing = missingRows.filter(
        (row) => !foundByNorm.has(normalizeQuestionKeyForLookup(row.questionKey)),
      );
      if (stillMissing.length > 0 && schemePages.length <= 6) {
        const chunks: FlatStructureQuestion[][] = [];
        for (let i = 0; i < stillMissing.length; i += 8) {
          chunks.push(stillMissing.slice(i, i + 8));
        }
        const allParts: LlmContentPart[] = schemePages.flatMap((page) => [
          { type: "text" as const, text: `Answer Key — Page ${page.page} of ${page.pageCount}.` },
          { type: "image_url" as const, image_url: { url: page.dataUrl } },
        ]);
        const retryResults = await mapWithConcurrency(chunks, concurrency, (chunk) =>
          callGuideExtraction(
            chunk,
            allParts,
            `Retry: copy official answers and marking criteria for ONLY these missing questionKeys: ${chunk.map((r) => r.questionKey).join(", ")}.`,
          ),
        );
        for (const list of retryResults) recordGuides(list);
      }
    } else {
      // Fallback when rendering failed / pdftoppm missing: batched raw file calls (up to 8 parts/call).
      const keyParts = await this.assetParts(answerKeyRefs);
      const chunks: FlatStructureQuestion[][] = [];
      for (let i = 0; i < missingRows.length; i += 8) {
        chunks.push(missingRows.slice(i, i + 8));
      }
      const results = await mapWithConcurrency(chunks, concurrency, (chunk) =>
        callGuideExtraction(
          chunk,
          keyParts,
          `Copy the official answer and marking criteria for every questionKey: ${chunk.map((row) => row.questionKey).join(", ")}.`,
        ),
      );
      for (const list of results) recordGuides(list);
    }

    return [...foundByNorm.values()];
  }

  /**
   * Copy the official answer and mark scheme from the uploaded answer key
   * onto each question before any student mark is awarded.
   * Always persists partial guides before throwing if some remain missing.
   */
  private async ensureMarkingGuides(
    model: string,
    input: ScoreSubmissionInput,
    report: (update: StructureProgressUpdate) => Promise<void>,
  ) {
    const missing = () => input.questions.filter((row) => !row.markingCriteria.trim());
    if (missing().length === 0) return;
    if (input.answerKeyRefs.length === 0) {
      throw new AppError(
        "請先上載答案。評分必須對照已上載的題目、答案和評分標準。",
        400,
        "missing_answer_key",
      );
    }

    const guides = await this.extractMarkingGuidesFromAssets(
      model,
      input.questions,
      input.answerKeyRefs,
      report,
    );

    if (guides.length > 0) {
      const byNorm = new Map(
        guides.map((guide) => [normalizeQuestionKeyForLookup(guide.questionKey), guide]),
      );
      for (const row of input.questions) {
        const guide =
          guides.find((item) => item.questionKey === row.questionKey) ??
          byNorm.get(normalizeQuestionKeyForLookup(row.questionKey));
        if (!guide) continue;
        row.modelAnswer = guide.modelAnswer;
        row.markingCriteria = guide.markingCriteria;
      }
      // Persist extracted guides even if a subset is still missing so retries reuse them.
      await input.onMarkingGuides?.(guides);
    }

    const left = missing();
    if (left.length > 0) {
      throw new AppError(
        `未能從上載的答案讀取第 ${left.map((r) => r.questionKey).join("、")} 題的評分標準，已保存其他已讀取題目。請檢查答案檔或手動補充。`,
        502,
        "missing_marking_criteria",
      );
    }
  }

  /** One extra attempt when a scoring call is aborted before any score returns. */
  private async chatScoring(request: LlmChatRequest): Promise<LlmChatResponse> {
    try {
      return await this.chat(request);
    } catch (error) {
      if (error instanceof AppError && error.code === "llm_timeout") {
        return await this.chat(request);
      }
      throw error;
    }
  }

  private async writeStudyFocus(
    model: string,
    scores: ScoreSubmissionResult["scores"],
  ): Promise<{ zh: string; en: string }> {
    const brief = scores
      .map((row) => `${row.questionKey}: ${row.score}/${row.maxScore}. ${row.weaknessZh || row.weaknessEn}`)
      .join("\n");
    try {
      const chat = await this.chat({
        model,
        temperature: 0.2,
        maxTokens: 1024,
        timeoutMs: llmTimeoutMs(),
        responseFormat: "json_object",
        messages: [
          {
            role: "system",
            content:
              'Return JSON only: {"studyFocus":{"zh":"...","en":"..."}}. ' +
              "zh is Traditional Chinese (Hong Kong). " +
              "List two to four revision priorities for the whole paper, highest first. No markdown.",
          },
          {
            role: "user",
            content: `Write the study order from these results:\n${brief}`,
          },
        ],
      });
      const parsed = extractJsonObject(chat.content);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { zh: "", en: "" };
      }
      return readBilingual((parsed as Record<string, unknown>).studyFocus);
    } catch (error) {
      console.error(
        "[llm] study focus failed",
        error instanceof Error ? error.message : "error",
      );
      return { zh: "", en: "" };
    }
  }
}

function scoringInstruction(
  submissionId: string,
  batchLabel: string,
  questions: ScoreSubmissionInput["questions"],
  transcriptions: ReadonlyMap<string, StudentAnswerExtract>,
): string {
  const blocks = questions.map((row) => {
    const block = formatUploadedMarkingBlock(row);
    if (!block) {
      throw new AppError(
        "未能從上載的答案讀取評分標準，請檢查答案檔後再分析。",
        502,
        "missing_marking_criteria",
      );
    }
    const extract = transcriptions.get(row.questionKey);
    const ocrLines = extract
      ? [
          `Stage-1 script transcription (pages: ${extract.pages.join(", ") || "unknown"}; attempted: ${extract.attempted ? "yes" : "no"}):`,
          extract.transcription || "(none detected — double-check the image directly)",
          ...(extract.visualNotes ? [`Visual notes: ${extract.visualNotes}`] : []),
        ].join("\n")
      : "Stage-1 script transcription: (not located — inspect the attached page images carefully; if blank, set recognizedAnswer to \"未作答 / Blank\" and score 0).";
    return `${block}\n${ocrLines}`;
  });
  return [
    `Score ONLY these questions (${batchLabel}) on submission ${submissionId}.`,
    `Return one scores item for every questionKey: ${questions.map((row) => row.questionKey).join(", ")}.`,
    "Do not merge parts. Use each questionKey exactly as given.",
    "FIRST verify the student's actual work on the attached page image(s) against the Stage-1 transcription, and record it in recognizedAnswer.",
    "The uploaded question, official answer, and marking criteria below are the only mark scheme.",
    "Award marks only as the marking criteria describe.",
    "studyFocus may be empty; the whole-paper focus is written later.",
    blocks.join("\n\n"),
  ].join("\n");
}

const DEMO_STRUCTURE_RAW: Array<Record<string, unknown>> = [
  {
    questionKey: "1",
    workingNote: "核對第 1 題是否有 (a)(b)，並抄下題幹。",
    stem: "解下列方程，並寫出檢驗步驟。",
    topic: "algebra",
    itemType: "calculation",
    questionCategory: "計算題",
    maxScore: 6,
    assessmentObjective: "考核能否正確應用一次方程求解並檢驗。",
    difficultyPoints: "易忽略單位換算或符號錯誤。",
    parts: [
      {
        partKey: "a",
        prompt: "求 2x + 3 = 11 的解。",
        maxScore: 2,
        itemType: "calculation",
        assessmentObjective: "考核移項與基本運算。",
        difficultyPoints: "移項時符號容易寫錯。",
      },
      {
        partKey: "b",
        prompt: "把 (a) 的答案代回方程，說明它是否正確。",
        maxScore: 4,
        itemType: "short",
        assessmentObjective: "考核檢驗答案的習慣。",
        difficultyPoints: "學生往往只寫答案，沒有代回原式。",
      },
    ],
  },
  {
    questionKey: "2",
    workingNote: "第 2 題沒有分題，抄錄整題並列出幾何推理難點。",
    stem: "如圖，AB = AC，∠ABC = 50°。求 ∠BAC。",
    topic: "geometry",
    itemType: "short",
    questionCategory: "應用題",
    maxScore: 4,
    assessmentObjective: "考核等腰三角形底角相等的推理。",
    difficultyPoints: "需正確選用等腰三角形底角，步驟易缺漏。",
    parts: [
      {
        partKey: "",
        prompt: "如圖，AB = AC，∠ABC = 50°。求 ∠BAC。",
        maxScore: 4,
        itemType: "short",
      },
    ],
  },
];

function pageBatches<T>(pages: T[], size: number, stride: number): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < pages.length; index += stride) {
    batches.push(pages.slice(index, index + size));
    if (index + size >= pages.length) break;
  }
  return batches;
}

function structureChatRequest(
  llmModel: string,
  input: AnalyzeExamStructureInput,
  parts: LlmContentPart[],
): LlmChatRequest {
  const hasSyllabus = input.assetRefs.some((ref) => ref.kind === "SYLLABUS");
  const system = `${(input.systemPrompt?.trim() || DEFAULT_SYSTEM_PROMPTS.exam_structure).trim()}\n\n${STRUCTURE_PROMPT_ADDENDUM}`;
  return {
    model: llmModel,
    temperature: 0.1,
    maxTokens: 16384,
    responseFormat: "json_object",
    messages: [
      { role: "system", content: system },
      {
        role: "user",
        content: [
          {
            type: "text",
            text:
              `Extract the full question paper for exam ${input.examId}. ` +
              "Include every numbered question and every part (a), (b), (c). Copy the question wording in full. " +
              "For each question include 題型 (itemType), 題目種類 (questionCategory), 考核要求 (assessmentObjective), and 難點 (difficultyPoints)." +
              (hasSyllabus ? " Follow the attached syllabus." : ""),
          },
          ...parts,
        ],
      },
    ],
  };
}

async function emitProgress(
  input: AnalyzeExamStructureInput,
  update: StructureProgressUpdate,
): Promise<void> {
  await input.onProgress?.(update);
}

async function playDemoStructure(
  llmModel: string,
  onProgress: AnalyzeExamStructureInput["onProgress"],
): Promise<AnalyzeExamStructureResult> {
  const total = DEMO_STRUCTURE_RAW.length;
  await onProgress?.({
    stage: "reading",
    completed: 0,
    total,
    questionKey: null,
    partKeys: [],
    note: null,
    commit: false,
  });
  const questions: FlatStructureQuestion[] = [];
  let completed = 0;
  for (const raw of DEMO_STRUCTURE_RAW) {
    await sleep(400);
    const rows = flattenRawQuestion(raw);
    completed += 1;
    questions.push(...rows);
    await onProgress?.({
      stage: "question",
      completed,
      total,
      questionKey: rows[0]?.parentKey ?? null,
      partKeys: rows.map((row) => row.partKey).filter(Boolean),
      note: typeof raw.workingNote === "string" ? raw.workingNote : null,
      commit: true,
      questions: rows,
    });
  }
  return { llmModel, questions, rawModelText: '{"demo":true}' };
}

function demoStructureResult(llmModel: string): AnalyzeExamStructureResult {
  return {
    llmModel,
    questions: DEMO_STRUCTURE_RAW.flatMap((item) => flattenRawQuestion(item)),
    rawModelText: '{"demo":true}',
  };
}

function demoScoreResult(
  llmModel: string,
  questions: AnalyzeExamStructureResult["questions"],
): ScoreSubmissionResult {
  const list =
    questions.length > 0
      ? questions
      : demoStructureResult(llmModel).questions;
  const report = buildDemoStudyReport(list);
  return {
    llmModel,
    studyFocusZh: report.studyFocusZh,
    studyFocusEn: report.studyFocusEn,
    scores: report.scores,
    rawModelText: '{"demo":true}',
  };
}

/** Factory used by jobs/workers — always OpenRouter for MVP. */
export function createLlmClient(
  config: OpenRouterClientConfig = loadOpenRouterConfigFromEnv(),
): LlmClient {
  return new OpenRouterLlmClient(config);
}
