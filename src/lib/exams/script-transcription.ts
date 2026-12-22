/**
 * Pure helpers for Stage-1 student script transcription and targeted page routing.
 * Zero local imports so Node native --experimental-strip-types tests can import directly.
 */

export type PageTranscriptionItem = {
  page: number;
  questionKey: string;
  attempted: boolean;
  transcription: string;
  visualNotes: string;
};

export type StudentAnswerExtract = {
  questionKey: string;
  pages: number[];
  attempted: boolean;
  transcription: string;
  visualNotes: string;
};

function foldFullWidth(text: string): string {
  return text
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xff10 + 0x30))
    .replace(/（/g, "(")
    .replace(/）/g, ")");
}

function normalizeLookupKey(raw: string): string {
  let s = foldFullWidth(raw.trim());
  s = s.replace(/^第\s*/, "").replace(/\s*題(?=\s|$|\()/g, "");
  s = s.replace(/^[Qq]\s*(?=\d)/, "");
  s = s.replace(/[.．、:：]\s*$/, "");
  s = s.replace(/\s+/g, "");

  // Normalize leading parenthesized number like "(2)" -> "2"
  const onlyParen = /^\((\d+)\)$/.exec(s);
  if (onlyParen) return onlyParen[1];

  // Canonicalize nested parens: "1(b)(i)", "1b(i)", or "1(b(i))" -> "1(b)(i)"
  const nestedWrapped = /^((?:[A-Za-z甲乙丙丁]-?)?\d+)\(([a-zA-Z])\(([ivxIVX]+|\d+)\)\)$/.exec(s);
  if (nestedWrapped) {
    const parent = stripLeadingZeros(nestedWrapped[1]);
    return `${parent}(${nestedWrapped[2]!.toLowerCase()})(${nestedWrapped[3]!.toLowerCase()})`;
  }

  const nested = /^((?:[A-Za-z甲乙丙丁]-?)?\d+)(?:\(([a-zA-Z])\)\(([ivxIVX]+|\d+)\)|([a-zA-Z])\(([ivxIVX]+|\d+)\))$/.exec(s);
  if (nested) {
    const parent = stripLeadingZeros(nested[1]);
    const letter = (nested[2] ?? nested[4])!.toLowerCase();
    const sub = (nested[3] ?? nested[5])!.toLowerCase();
    return `${parent}(${letter})(${sub})`;
  }

  // Single part: "1(a)" or "1a" or "A1(a)" -> "1(a)" / "a1(a)"
  const single = /^((?:[A-Za-z甲乙丙丁]-?)?\d+)\(?([a-zA-Z]|[ivxIVX]+)\)?$/.exec(s);
  if (single) {
    const parent = stripLeadingZeros(single[1]);
    return `${parent}(${single[2]!.toLowerCase()})`;
  }

  // Plain parent question: "01" -> "1", "A01" -> "a1"
  return stripLeadingZeros(s).toLowerCase();
}

function stripLeadingZeros(parent: string): string {
  const m = /^([A-Za-z甲乙丙丁]-?)?0*(\d+)$/.exec(parent);
  if (!m) return parent.toLowerCase();
  const prefix = (m[1] ?? "").toLowerCase();
  return `${prefix}${Number(m[2])}`;
}

function parentFromKey(key: string): string {
  const norm = normalizeLookupKey(key);
  const idx = norm.indexOf("(");
  return idx >= 0 ? norm.slice(0, idx) : norm;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function positivePage(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (Number.isFinite(n) && n >= 1) return Math.floor(n);
  return fallback;
}

/**
 * Parse Stage-1 OCR/transcription output.
 * Accepts either `{ pages: [{ page, items: [...] }] }` or flat `{ items: [...] }`.
 */
export function parseTranscriptionPayload(
  payload: unknown,
  fallbackPages: number[],
): PageTranscriptionItem[] {
  const defaultPage = fallbackPages[0] ?? 1;
  const root =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  const results: PageTranscriptionItem[] = [];

  const pushItem = (raw: unknown, pageHint: number) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const rec = raw as Record<string, unknown>;
    const questionKey = textOf(rec.questionKey || rec.key || rec.question);
    if (!questionKey) return;
    const page = positivePage(rec.page, pageHint);
    const transcription = textOf(
      rec.transcription || rec.answer || rec.studentAnswer || rec.text || rec.working,
    );
    const visualNotes = textOf(rec.visualNotes || rec.notes || rec.marks || rec.diagram);
    const attemptedRaw = rec.attempted;
    const attempted =
      typeof attemptedRaw === "boolean"
        ? attemptedRaw
        : Boolean(transcription && !/^(blank|unattempted|none|未作答|空白)$/i.test(transcription));
    results.push({ page, questionKey, attempted, transcription, visualNotes });
  };

  if (Array.isArray(root.pages)) {
    for (let i = 0; i < root.pages.length; i++) {
      const pageEntry = root.pages[i];
      if (!pageEntry || typeof pageEntry !== "object" || Array.isArray(pageEntry)) continue;
      const pageRec = pageEntry as Record<string, unknown>;
      const page = positivePage(pageRec.page, fallbackPages[i] ?? defaultPage);
      const items = Array.isArray(pageRec.items)
        ? pageRec.items
        : Array.isArray(pageRec.answers)
          ? pageRec.answers
          : [];
      for (const item of items) pushItem(item, page);
    }
  }

  if (results.length === 0) {
    const flat = Array.isArray(root.items)
      ? root.items
      : Array.isArray(root.answers)
        ? root.answers
        : Array.isArray(payload)
          ? payload
          : [];
    for (const item of flat) pushItem(item, defaultPage);
  }

  return results;
}

/**
 * Align page-level transcription items onto the exam's expected questionKeys.
 * Supports exact matches, normalized key matches (e.g. `1(b)(i)` <-> `1(b(i))`),
 * and parent-level matches when the student wrote an undivided question or grouped parts.
 */
export function indexStudentTranscriptions(
  items: readonly PageTranscriptionItem[],
  expectedQuestionKeys: readonly string[],
): Map<string, StudentAnswerExtract> {
  const exactMap = new Map<string, string>();
  const normMap = new Map<string, string>();
  const byParent = new Map<string, string[]>();

  for (const key of expectedQuestionKeys) {
    exactMap.set(key, key);
    normMap.set(normalizeLookupKey(key), key);
    const parent = parentFromKey(key);
    const list = byParent.get(parent) ?? [];
    list.push(key);
    byParent.set(parent, list);
  }

  type Bucket = {
    pages: Set<number>;
    attempted: boolean;
    parts: Array<{ page: number; text: string }>;
    notes: Array<{ page: number; text: string }>;
  };
  const buckets = new Map<string, Bucket>();

  const appendTo = (targetKey: string, item: PageTranscriptionItem) => {
    let bucket = buckets.get(targetKey);
    if (!bucket) {
      bucket = { pages: new Set<number>(), attempted: false, parts: [], notes: [] };
      buckets.set(targetKey, bucket);
    }
    bucket.pages.add(item.page);
    if (item.attempted) bucket.attempted = true;
    if (item.transcription) {
      bucket.parts.push({ page: item.page, text: item.transcription });
    }
    if (item.visualNotes) {
      bucket.notes.push({ page: item.page, text: item.visualNotes });
    }
  };

  for (const item of items) {
    const exact = exactMap.get(item.questionKey);
    if (exact) {
      appendTo(exact, item);
      continue;
    }
    const normKey = normalizeLookupKey(item.questionKey);
    const normalized = normMap.get(normKey);
    if (normalized) {
      appendTo(normalized, item);
      continue;
    }
    // Parent-level fallback: student labeled answer as "1" while exam has "1(a)", "1(b)"
    const siblings = byParent.get(normKey);
    if (siblings && siblings.length > 0) {
      for (const sibling of siblings) appendTo(sibling, item);
    }
  }

  const out = new Map<string, StudentAnswerExtract>();
  for (const [questionKey, bucket] of buckets) {
    const pages = [...bucket.pages].sort((a, b) => a - b);
    const transcription = bucket.parts
      .slice()
      .sort((a, b) => a.page - b.page)
      .map((entry) => (pages.length > 1 ? `[Page ${entry.page}] ${entry.text}` : entry.text))
      .join("\n");
    const visualNotes = bucket.notes
      .slice()
      .sort((a, b) => a.page - b.page)
      .map((entry) => (pages.length > 1 ? `[Page ${entry.page}] ${entry.text}` : entry.text))
      .join("\n");
    out.set(questionKey, {
      questionKey,
      pages,
      attempted: bucket.attempted,
      transcription,
      visualNotes,
    });
  }
  return out;
}

function capPages(pages: number[], maxPages: number): number[] {
  const unique = [...new Set(pages)].sort((a, b) => a - b);
  if (unique.length <= maxPages) return unique;
  if (maxPages <= 1) return [unique[0]!];
  if (maxPages === 2) return [unique[0]!, unique[unique.length - 1]!];
  const head = unique.slice(0, maxPages - 1);
  head.push(unique[unique.length - 1]!);
  return head;
}

/**
 * Pick the most relevant 1-based script page numbers for a scoring batch.
 * - Uses transcribed page hits first.
 * - When a question was missed or blank, falls back to the span between neighboring
 *   located questions (or all pages for short scripts <= maxPages).
 */
export function selectRelevantPagesForBatch(
  batchQuestionKeys: readonly string[],
  index: ReadonlyMap<string, StudentAnswerExtract>,
  totalPages: number,
  orderedQuestionKeys: readonly string[],
  maxPages = 4,
): number[] {
  if (totalPages <= 0) return [];
  const cap = Math.max(1, maxPages);
  const hitPages = new Set<number>();
  for (const key of batchQuestionKeys) {
    const entry = index.get(key);
    if (!entry) continue;
    for (const p of entry.pages) {
      if (p >= 1 && p <= totalPages) hitPages.add(p);
    }
  }
  if (hitPages.size > 0) {
    return capPages([...hitPages], cap);
  }

  if (totalPages <= cap) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }

  const positions = batchQuestionKeys
    .map((key) => orderedQuestionKeys.indexOf(key))
    .filter((pos) => pos >= 0);
  const firstPos = positions.length > 0 ? Math.min(...positions) : -1;
  const lastPos = positions.length > 0 ? Math.max(...positions) : -1;

  let prevMaxPage: number | null = null;
  if (firstPos > 0) {
    for (let i = firstPos - 1; i >= 0; i--) {
      const entry = index.get(orderedQuestionKeys[i]!);
      if (entry && entry.pages.length > 0) {
        prevMaxPage = Math.max(...entry.pages);
        break;
      }
    }
  }

  let nextMinPage: number | null = null;
  if (lastPos >= 0 && lastPos < orderedQuestionKeys.length - 1) {
    for (let i = lastPos + 1; i < orderedQuestionKeys.length; i++) {
      const entry = index.get(orderedQuestionKeys[i]!);
      if (entry && entry.pages.length > 0) {
        nextMinPage = Math.min(...entry.pages);
        break;
      }
    }
  }

  if (prevMaxPage != null && nextMinPage != null) {
    const lo = Math.max(1, Math.min(prevMaxPage, nextMinPage));
    const hi = Math.min(totalPages, Math.max(prevMaxPage, nextMinPage));
    const span: number[] = [];
    for (let p = lo; p <= hi; p++) span.push(p);
    return capPages(span, cap);
  }
  if (prevMaxPage != null) {
    const lo = Math.max(1, prevMaxPage);
    const hi = Math.min(totalPages, lo + cap - 1);
    const span: number[] = [];
    for (let p = lo; p <= hi; p++) span.push(p);
    return span;
  }
  if (nextMinPage != null) {
    const hi = Math.min(totalPages, nextMinPage);
    const lo = Math.max(1, hi - cap + 1);
    const span: number[] = [];
    for (let p = lo; p <= hi; p++) span.push(p);
    return span;
  }

  return Array.from({ length: Math.min(totalPages, cap) }, (_, i) => i + 1);
}
