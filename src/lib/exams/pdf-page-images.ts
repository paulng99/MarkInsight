import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { encodeRgbToJpeg, normalizeImageBuffer, renderPdfToJpegBuffers } from "@/lib/exams/image-preprocess";
import { readResolvedImage, type ResolvedPdfImage } from "@/lib/exams/pdf-image-lookup";
import { getObjectBytes, isImageMime, isPdfMime } from "@/lib/storage";

export type ScanPage = {
  fileName: string;
  role: "paper" | "scheme";
  page: number;
  pageCount: number;
  dataUrl: string;
};

export type RenderedAssetPage = {
  fileName: string;
  role: "paper" | "scheme" | "script";
  /** 1-based global page number within this role. */
  page: number;
  /** Total pages across all assets of this role. */
  pageCount: number;
  dataUrl: string;
  extractedText?: string;
};

export type AssetRefForRender = {
  kind: string;
  storageKey: string;
  mimeType?: string | null;
  fileName?: string | null;
};

const MAX_EDGE = 1280;

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

export function encodePng(rgb: Uint8Array, width: number, height: number): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let offset = 0;
  for (let y = 0; y < height; y++) {
    raw[offset++] = 0;
    const row = y * width * 3;
    raw.set(rgb.subarray(row, row + width * 3), offset);
    offset += width * 3;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function rotateRgb(
  rgb: Uint8Array,
  width: number,
  height: number,
  degrees: number,
): { rgb: Uint8Array; width: number; height: number } {
  const turns = ((degrees % 360) + 360) % 360;
  if (turns === 0) return { rgb, width, height };
  const out = new Uint8Array(width * height * 3);
  if (turns === 180) {
    const pixels = width * height;
    for (let i = 0; i < pixels; i++) {
      const s = i * 3;
      const d = (pixels - 1 - i) * 3;
      out[d] = rgb[s];
      out[d + 1] = rgb[s + 1];
      out[d + 2] = rgb[s + 2];
    }
    return { rgb: out, width, height };
  }
  const swap = turns === 90 || turns === 270;
  const destW = swap ? height : width;
  const destH = swap ? width : height;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 3;
      let dx = x;
      let dy = y;
      if (turns === 90) {
        dx = height - 1 - y;
        dy = x;
      } else if (turns === 270) {
        dx = y;
        dy = width - 1 - x;
      }
      const d = (dy * destW + dx) * 3;
      out[d] = rgb[s];
      out[d + 1] = rgb[s + 1];
      out[d + 2] = rgb[s + 2];
    }
  }
  return { rgb: out, width: destW, height: destH };
}

export function fitRgb(
  rgb: Uint8Array,
  width: number,
  height: number,
  maxEdge = MAX_EDGE,
): { rgb: Uint8Array; width: number; height: number } {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  if (scale >= 0.99) return { rgb, width, height };
  const destW = Math.max(1, Math.round(width * scale));
  const destH = Math.max(1, Math.round(height * scale));
  const out = new Uint8Array(destW * destH * 3);
  for (let y = 0; y < destH; y++) {
    const sy0 = Math.floor((y * height) / destH);
    const sy1 = Math.max(sy0 + 1, Math.floor(((y + 1) * height) / destH));
    for (let x = 0; x < destW; x++) {
      const sx0 = Math.floor((x * width) / destW);
      const sx1 = Math.max(sx0 + 1, Math.floor(((x + 1) * width) / destW));
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        for (let sx = sx0; sx < sx1; sx++) {
          const i = (sy * width + sx) * 3;
          r += rgb[i];
          g += rgb[i + 1];
          b += rgb[i + 2];
          n += 1;
        }
      }
      const d = (y * destW + x) * 3;
      out[d] = Math.round(r / n);
      out[d + 1] = Math.round(g / n);
      out[d + 2] = Math.round(b / n);
    }
  }
  return { rgb: out, width: destW, height: destH };
}

function toRgb(
  data: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  kind: number,
): Uint8Array {
  if (kind === 2) return Uint8Array.from(data);
  const rgb = new Uint8Array(width * height * 3);
  if (kind === 3) {
    for (let i = 0, j = 0; j < rgb.length; i += 4, j += 3) {
      rgb[j] = data[i];
      rgb[j + 1] = data[i + 1];
      rgb[j + 2] = data[i + 2];
    }
    return rgb;
  }
  for (let i = 0, j = 0; j < rgb.length; i += 1, j += 3) {
    rgb[j] = rgb[j + 1] = rgb[j + 2] = data[i];
  }
  return rgb;
}

function roleFromKind(kind: string): "paper" | "scheme" | "script" | null {
  if (kind === "QUESTION_PAPER") return "paper";
  if (kind === "ANSWER_KEY") return "scheme";
  if (kind === "STUDENT_SCRIPT") return "script";
  return null;
}

function isImageAsset(ref: AssetRefForRender): boolean {
  if (isImageMime(ref.mimeType)) return true;
  const lower = (ref.fileName || ref.storageKey).toLowerCase();
  return lower.endsWith(".jpg") || lower.endsWith(".jpeg") || lower.endsWith(".png");
}

function isPdfAsset(ref: AssetRefForRender): boolean {
  if (isPdfMime(ref.mimeType)) return true;
  return (ref.fileName || ref.storageKey).toLowerCase().endsWith(".pdf");
}

type PdfImage = ResolvedPdfImage;

type CachedMeta = {
  pageCount: number;
  extractedTexts?: string[];
};

function cacheDirFor(storageKey: string, maxEdge: number, dpi: number): string {
  const hash = createHash("sha256")
    .update(`${storageKey}:${maxEdge}:${dpi}:v1`)
    .digest("hex")
    .slice(0, 24);
  return path.join(process.cwd(), ".data", "rendered-pages", hash);
}

function pageFileName(index: number): string {
  return `page-${String(index + 1).padStart(3, "0")}.jpg`;
}

async function readCachedPages(
  dir: string,
): Promise<Array<{ buffer: Buffer; extractedText?: string }> | null> {
  try {
    const metaRaw = await readFile(path.join(dir, "meta.json"), "utf8");
    const meta = JSON.parse(metaRaw) as CachedMeta;
    if (!meta || typeof meta.pageCount !== "number" || meta.pageCount < 1) return null;
    const files = await readdir(dir);
    const out: Array<{ buffer: Buffer; extractedText?: string }> = [];
    for (let i = 0; i < meta.pageCount; i++) {
      const name = pageFileName(i);
      if (!files.includes(name)) return null;
      const buffer = await readFile(path.join(dir, name));
      if (buffer.length === 0) return null;
      const text = meta.extractedTexts?.[i];
      out.push({
        buffer,
        ...(text && text.trim() ? { extractedText: text.trim() } : {}),
      });
    }
    return out;
  } catch {
    return null;
  }
}

async function writeCachedPages(
  dir: string,
  pages: Array<{ buffer: Buffer; extractedText?: string }>,
): Promise<void> {
  if (pages.length === 0) return;
  try {
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < pages.length; i++) {
      await writeFile(path.join(dir, pageFileName(i)), pages[i]!.buffer);
    }
    const meta: CachedMeta = {
      pageCount: pages.length,
      extractedTexts: pages.map((page) => page.extractedText ?? ""),
    };
    await writeFile(path.join(dir, "meta.json"), JSON.stringify(meta), "utf8");
  } catch (error) {
    console.warn(
      "[pdf-page-images] cache write failed",
      error instanceof Error ? error.message : "error",
    );
  }
}

async function extractPdfTexts(bytes: Buffer): Promise<string[]> {
  try {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const doc = await pdfjs
      .getDocument({
        data: new Uint8Array(bytes),
        password: "",
        disableWorker: true,
        isEvalSupported: false,
        verbosity: 0,
      } as Parameters<typeof pdfjs.getDocument>[0])
      .promise;
    const texts: string[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      const text = content.items
        .map((item) => ("str" in item ? item.str : ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      texts.push(text);
    }
    return texts;
  } catch {
    return [];
  }
}

/**
 * Fallback used only when `pdftoppm` is not available: extract largest embedded image
 * per page from scanned PDFs and encode as compact JPEG via sharp (or PNG if sharp fails).
 */
async function extractEmbeddedScanJpegs(
  bytes: Buffer,
  maxEdge: number,
  onPage?: (update: { page: number; pageCount: number }) => void | Promise<void>,
): Promise<Array<{ buffer: Buffer; mime: "image/jpeg" | "image/png" }>> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs
    .getDocument({
      data: new Uint8Array(bytes),
      password: "",
      disableWorker: true,
      isEvalSupported: false,
      verbosity: 0,
    } as Parameters<typeof pdfjs.getDocument>[0])
    .promise;

  // Check whether this PDF actually has image-only scanned pages.
  let textChars = 0;
  const pageCount = doc.numPages;
  const sample = Math.min(pageCount, 2);
  for (let n = 1; n <= sample; n++) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    textChars += content.items
      .map((item) => ("str" in item ? item.str : ""))
      .join(" ")
      .trim().length;
  }
  if (textChars / Math.max(1, sample) > 80) return [];

  const out: Array<{ buffer: Buffer; mime: "image/jpeg" | "image/png" }> = [];
  for (let n = 1; n <= pageCount; n++) {
    await onPage?.({ page: n, pageCount });
    const page = await doc.getPage(n);
    const ops = await page.getOperatorList();
    let best: PdfImage | null = null;
    for (let i = 0; i < ops.fnArray.length; i++) {
      if (ops.fnArray[i] !== pdfjs.OPS.paintImageXObject) continue;
      const name = String(ops.argsArray[i]?.[0] ?? "");
      if (!name) continue;
      const img = readResolvedImage([page.objs, page.commonObjs], name);
      if (!img) continue;
      if (!best || img.width * img.height > best.width * best.height) best = img;
    }
    if (!best) continue;
    const upright = rotateRgb(
      toRgb(best.data, best.width, best.height, best.kind),
      best.width,
      best.height,
      page.rotate || 0,
    );
    const jpeg = await encodeRgbToJpeg(upright.rgb, upright.width, upright.height, {
      maxEdge,
      quality: 85,
    });
    if (jpeg) {
      out.push({ buffer: jpeg, mime: "image/jpeg" });
    } else {
      const fitted = fitRgb(upright.rgb, upright.width, upright.height, maxEdge);
      out.push({ buffer: encodePng(fitted.rgb, fitted.width, fitted.height), mime: "image/png" });
    }
  }
  return out;
}

/**
 * Render QUESTION_PAPER / ANSWER_KEY / STUDENT_SCRIPT assets to upright JPEG page data URLs.
 * Strictly respects `ref.kind` (never guesses paper vs answer key by filename or page count).
 * Caches rendered JPEGs on disk under `.data/rendered-pages/<hash>/` for instant re-use.
 */
export async function renderAssetsToPages(
  refs: readonly AssetRefForRender[],
  options?: {
    roles?: Array<"paper" | "scheme" | "script">;
    maxEdge?: number;
    dpi?: number;
    onPage?: (update: { role: "paper" | "scheme" | "script"; page: number; pageCount: number }) => void | Promise<void>;
  },
): Promise<RenderedAssetPage[]> {
  const allowedRoles = options?.roles ? new Set(options.roles) : null;
  const maxEdge = options?.maxEdge ?? 1800;
  const dpi = options?.dpi ?? 180;

  const grouped = new Map<"paper" | "scheme" | "script", RenderedAssetPage[]>();

  for (const ref of refs) {
    const role = roleFromKind(ref.kind);
    if (!role) continue;
    if (allowedRoles && !allowedRoles.has(role)) continue;

    const fileName = ref.fileName?.trim() || ref.storageKey.split("/").pop() || `${role}.pdf`;
    const cacheDir = cacheDirFor(ref.storageKey, maxEdge, dpi);
    const bucket = grouped.get(role) ?? [];

    const cached = await readCachedPages(cacheDir);
    if (cached && cached.length > 0) {
      for (const page of cached) {
        bucket.push({
          fileName,
          role,
          page: 0,
          pageCount: 0,
          dataUrl: `data:image/jpeg;base64,${page.buffer.toString("base64")}`,
          ...(page.extractedText ? { extractedText: page.extractedText } : {}),
        });
      }
      grouped.set(role, bucket);
      continue;
    }

    if (isImageAsset(ref)) {
      const bytes = await getObjectBytes(ref.storageKey);
      const normalized = await normalizeImageBuffer(bytes, { maxEdge, quality: 85 });
      await writeCachedPages(cacheDir, [{ buffer: normalized.buffer }]);
      bucket.push({
        fileName,
        role,
        page: 0,
        pageCount: 0,
        dataUrl: normalized.dataUrl,
      });
      await options?.onPage?.({ role, page: bucket.length, pageCount: bucket.length });
      grouped.set(role, bucket);
      continue;
    }

    if (!isPdfAsset(ref)) continue;

    const bytes = await getObjectBytes(ref.storageKey);
    const renderedBuffers = await renderPdfToJpegBuffers(bytes, { dpi, maxEdge, quality: 85 });
    if (renderedBuffers && renderedBuffers.length > 0) {
      const texts = await extractPdfTexts(bytes);
      const toCache = renderedBuffers.map((buffer, idx) => {
        const text = texts[idx]?.trim() || "";
        return { buffer, ...(text ? { extractedText: text } : {}) };
      });
      await writeCachedPages(cacheDir, toCache);
      for (let i = 0; i < toCache.length; i++) {
        const item = toCache[i]!;
        await options?.onPage?.({ role, page: i + 1, pageCount: toCache.length });
        bucket.push({
          fileName,
          role,
          page: 0,
          pageCount: 0,
          dataUrl: `data:image/jpeg;base64,${item.buffer.toString("base64")}`,
          ...(item.extractedText ? { extractedText: item.extractedText } : {}),
        });
      }
      grouped.set(role, bucket);
      continue;
    }

    // Fallback when pdftoppm is absent: embedded image extraction for scanned PDFs.
    const fallbackPages = await extractEmbeddedScanJpegs(bytes, maxEdge, ({ page, pageCount }) =>
      options?.onPage?.({ role, page, pageCount }),
    );
    if (fallbackPages.length > 0) {
      const jpegOnly = fallbackPages.every((item) => item.mime === "image/jpeg");
      if (jpegOnly) {
        await writeCachedPages(
          cacheDir,
          fallbackPages.map((item) => ({ buffer: item.buffer })),
        );
      }
      for (const item of fallbackPages) {
        bucket.push({
          fileName,
          role,
          page: 0,
          pageCount: 0,
          dataUrl: `data:${item.mime};base64,${item.buffer.toString("base64")}`,
        });
      }
      grouped.set(role, bucket);
    }
  }

  // Assign contiguous 1-based page numbers and shared pageCount per role.
  const all: RenderedAssetPage[] = [];
  for (const [, pages] of grouped) {
    const total = pages.length;
    for (let i = 0; i < total; i++) {
      pages[i]!.page = i + 1;
      pages[i]!.pageCount = total;
      all.push(pages[i]!);
    }
  }
  return all;
}

/**
 * Legacy helper kept for compatibility. Uses strict `ref.kind` mapping and
 * full PDF rendering via `renderAssetsToPages` (no longer guesses by filename/pageCount).
 */
export async function rasterizeScanPages(
  refs: Array<{
    kind: string;
    storageKey: string;
    mimeType?: string | null;
    fileName?: string | null;
  }>,
  onPage?: (update: { page: number; pageCount: number }) => void | Promise<void>,
): Promise<ScanPage[]> {
  const rendered = await renderAssetsToPages(refs, {
    roles: ["paper", "scheme"],
    maxEdge: 1800,
    dpi: 180,
    onPage: onPage
      ? ({ role, page, pageCount }) => {
          if (role === "paper") return onPage({ page, pageCount });
        }
      : undefined,
  });
  return rendered
    .filter((page): page is RenderedAssetPage & { role: "paper" | "scheme" } => page.role === "paper" || page.role === "scheme")
    .map((page) => ({
      fileName: page.fileName,
      role: page.role,
      page: page.page,
      pageCount: page.pageCount,
      dataUrl: page.dataUrl,
    }));
}
