/**
 * Image normalization (EXIF auto-orient, resize, JPEG encode) and PDF page rendering via pdftoppm.
 */

import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type NormalizedImage = {
  buffer: Buffer;
  dataUrl: string;
  mimeType: "image/jpeg";
  width: number;
  height: number;
};

function sniffMime(bytes: Buffer): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  return "image/jpeg";
}

/**
 * Auto-orient using EXIF Orientation metadata (critical for phone photos),
 * cap longest edge while preserving aspect ratio, flatten transparency onto white,
 * and encode as compact JPEG. Falls back to raw bytes if sharp cannot decode the buffer.
 */
export async function normalizeImageBuffer(
  bytes: Buffer,
  options?: { maxEdge?: number; quality?: number },
): Promise<NormalizedImage> {
  const maxEdge = options?.maxEdge ?? 1800;
  const quality = options?.quality ?? 85;
  try {
    const sharpMod = await import("sharp");
    const sharp = sharpMod.default;
    const { data, info } = await sharp(bytes, { failOn: "none" })
      .rotate()
      .resize({
        width: maxEdge,
        height: maxEdge,
        fit: "inside",
        withoutEnlargement: true,
      })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });

    return {
      buffer: data,
      dataUrl: `data:image/jpeg;base64,${data.toString("base64")}`,
      mimeType: "image/jpeg",
      width: info.width,
      height: info.height,
    };
  } catch (error) {
    console.warn(
      "[image-preprocess] sharp normalize failed; using raw bytes",
      error instanceof Error ? error.message : "error",
    );
    const mime = sniffMime(bytes);
    return {
      buffer: bytes,
      dataUrl: `data:${mime};base64,${bytes.toString("base64")}`,
      mimeType: "image/jpeg",
      width: 0,
      height: 0,
    };
  }
}

/**
 * Encode raw interleaved RGB pixel bytes as JPEG via sharp.
 * Returns null if sharp fails so callers can fall back cleanly.
 */
export async function encodeRgbToJpeg(
  rgb: Uint8Array,
  width: number,
  height: number,
  options?: { maxEdge?: number; quality?: number },
): Promise<Buffer | null> {
  const maxEdge = options?.maxEdge ?? 1800;
  const quality = options?.quality ?? 85;
  try {
    const sharpMod = await import("sharp");
    const sharp = sharpMod.default;
    return await sharp(Buffer.from(rgb.buffer, rgb.byteOffset, rgb.byteLength), {
      raw: { width, height, channels: 3 },
    })
      .resize({
        width: maxEdge,
        height: maxEdge,
        fit: "inside",
        withoutEnlargement: true,
      })
      .jpeg({ quality, mozjpeg: true })
      .toBuffer();
  } catch {
    return null;
  }
}

function pageSuffixNumber(fileName: string): number {
  const match = /-(\d+)\.jpe?g$/i.exec(fileName);
  return match ? Number(match[1]) : 0;
}

/**
 * Render every page of a PDF to upright JPEG buffers using `pdftoppm`.
 * Properly renders vector text, math formulas, diagrams, multi-strip scans,
 * MRC layers, JBIG2 masks, and page rotation.
 *
 * Returns `null` if `pdftoppm` is not installed (ENOENT) so the caller can fall back.
 */
export async function renderPdfToJpegBuffers(
  pdfBytes: Buffer,
  options?: { dpi?: number; maxEdge?: number; quality?: number; timeoutMs?: number },
): Promise<Buffer[] | null> {
  const dpi = options?.dpi ?? 180;
  const maxEdge = options?.maxEdge ?? 1800;
  const quality = options?.quality ?? 85;
  const timeoutMs = options?.timeoutMs ?? 60_000;

  let tempDir = "";
  try {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "mi-pdf-"));
    const pdfPath = path.join(tempDir, "input.pdf");
    const outPrefix = path.join(tempDir, "page");
    await writeFile(pdfPath, pdfBytes);

    try {
      await execFileAsync(
        "pdftoppm",
        [
          "-jpeg",
          "-jpegopt",
          `quality=${quality}`,
          "-r",
          String(dpi),
          pdfPath,
          outPrefix,
        ],
        { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 },
      );
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (code === "ENOENT") {
        return null;
      }
      console.error(
        "[image-preprocess] pdftoppm failed",
        error instanceof Error ? error.message : "error",
      );
      return null;
    }

    const entries = await readdir(/*turbopackIgnore: true*/ tempDir);
    const jpegFiles = entries
      .filter((name) => /^page-\d+\.jpe?g$/i.test(name))
      .sort((a, b) => pageSuffixNumber(a) - pageSuffixNumber(b));
    if (jpegFiles.length === 0) return [];

    const buffers: Buffer[] = [];
    for (const name of jpegFiles) {
      const raw = await readFile(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ tempDir, name));
      if (maxEdge > 0) {
        const normalized = await normalizeImageBuffer(raw, { maxEdge, quality });
        buffers.push(normalized.buffer);
      } else {
        buffers.push(raw);
      }
    }
    return buffers;
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
