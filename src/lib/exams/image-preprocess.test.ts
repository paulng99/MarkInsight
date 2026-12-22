import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { normalizeImageBuffer, renderPdfToJpegBuffers } from "./image-preprocess.ts";

function buildMinimalPdf(): Buffer {
  const stream = "BT /F1 18 Tf 72 720 Td (MarkInsight Q1: 2x + 3 = 11) Tj ET";
  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n",
    `4 0 obj << /Length ${Buffer.byteLength(stream, "ascii")} >> stream\n${stream}\nendstream endobj\n`,
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "ascii"));
    body += obj;
  }
  const xrefPos = Buffer.byteLength(body, "ascii");
  body += `xref\n0 ${objects.length + 1}\n`;
  body += "0000000000 65535 f \n";
  for (let i = 1; i < offsets.length; i++) {
    body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(body, "ascii");
}

test("normalizeImageBuffer auto-orients EXIF-rotated phone photos and resizes to JPEG", async () => {
  // Raw landscape 2400x1200 image tagged with EXIF Orientation 6 (90 deg CW => portrait 1200x2400)
  const rotatedInput = await sharp({
    create: { width: 2400, height: 1200, channels: 3, background: { r: 240, g: 245, b: 255 } },
  })
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 90 })
    .toBuffer();

  const normalized = await normalizeImageBuffer(rotatedInput, { maxEdge: 1600, quality: 85 });
  assert.equal(normalized.mimeType, "image/jpeg");
  assert.ok(normalized.dataUrl.startsWith("data:image/jpeg;base64,"));
  // Should now be portrait and capped at 1600px on the longest edge
  assert.equal(normalized.height, 1600);
  assert.equal(normalized.width, 800);
});

test("renderPdfToJpegBuffers renders a PDF page via pdftoppm into a valid JPEG buffer", async () => {
  const pdf = buildMinimalPdf();
  const pages = await renderPdfToJpegBuffers(pdf, { dpi: 120, maxEdge: 1200, quality: 80 });
  assert.ok(pages !== null, "pdftoppm should be installed in this environment");
  assert.equal(pages.length, 1);
  // JPEG magic bytes FF D8 FF
  assert.equal(pages[0]![0], 0xff);
  assert.equal(pages[0]![1], 0xd8);
  assert.equal(pages[0]![2], 0xff);
  const meta = await sharp(pages[0]!).metadata();
  assert.ok((meta.width ?? 0) > 0 && (meta.height ?? 0) > 0);
  assert.ok(Math.max(meta.width ?? 0, meta.height ?? 0) <= 1200);
});
