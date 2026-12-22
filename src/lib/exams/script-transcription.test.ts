import assert from "node:assert/strict";
import test from "node:test";
import {
  indexStudentTranscriptions,
  parseTranscriptionPayload,
  selectRelevantPagesForBatch,
} from "./script-transcription.ts";

test("parseTranscriptionPayload reads grouped pages and flat items", () => {
  const grouped = parseTranscriptionPayload(
    {
      pages: [
        {
          page: 1,
          items: [
            { questionKey: "1(a)", attempted: true, transcription: "2x = 8, x = 4", visualNotes: "circled" },
            { questionKey: "1(b)", attempted: false, transcription: "", visualNotes: "blank" },
          ],
        },
        {
          page: 2,
          items: [{ questionKey: "1(b)(i)", attempted: true, transcription: "y = 3 m/s" }],
        },
      ],
    },
    [1, 2],
  );
  assert.equal(grouped.length, 3);
  assert.equal(grouped[0]?.page, 1);
  assert.equal(grouped[1]?.attempted, false);
  assert.equal(grouped[2]?.page, 2);

  const flat = parseTranscriptionPayload(
    { items: [{ questionKey: "2", transcription: "C" }] },
    [3],
  );
  assert.equal(flat.length, 1);
  assert.equal(flat[0]?.page, 3);
  assert.equal(flat[0]?.attempted, true);
});

test("indexStudentTranscriptions matches normalized keys and merges cross-page answers", () => {
  const items = parseTranscriptionPayload(
    {
      pages: [
        { page: 1, items: [{ questionKey: "1(b)(i)", transcription: "First part of working." }] },
        { page: 2, items: [{ questionKey: "Q1b(i)", transcription: "Final answer = 12 N." }] },
        { page: 2, items: [{ questionKey: "1(ii)", transcription: "Option B" }] },
      ],
    },
    [1, 2],
  );
  const index = indexStudentTranscriptions(items, ["1(b(i))", "1(ii)", "2"]);

  const nested = index.get("1(b(i))");
  assert.ok(nested);
  assert.deepEqual(nested.pages, [1, 2]);
  assert.match(nested.transcription, /\[Page 1\] First part/);
  assert.match(nested.transcription, /\[Page 2\] Final answer = 12 N/);

  // Ensure 1(ii) was NOT falsely split into 1(i)(i)
  const roman = index.get("1(ii)");
  assert.ok(roman);
  assert.equal(roman.transcription, "Option B");
  assert.equal(index.get("2"), undefined);
});

test("selectRelevantPagesForBatch routes to located pages, neighbor span, or all pages when short", () => {
  const items = parseTranscriptionPayload(
    {
      pages: [
        { page: 1, items: [{ questionKey: "1", transcription: "A" }] },
        { page: 3, items: [{ questionKey: "2", transcription: "B" }] },
        { page: 5, items: [{ questionKey: "4", transcription: "D" }] },
      ],
    },
    [1, 3, 5],
  );
  const ordered = ["1", "2", "3", "4", "5"];
  const index = indexStudentTranscriptions(items, ordered);

  assert.deepEqual(selectRelevantPagesForBatch(["2"], index, 6, ordered, 4), [3]);
  // Missing question 3 falls between page 3 (Q2) and page 5 (Q4)
  assert.deepEqual(selectRelevantPagesForBatch(["3"], index, 6, ordered, 4), [3, 4, 5]);
  // Missing question 5 comes after page 5 (Q4)
  assert.deepEqual(selectRelevantPagesForBatch(["5"], index, 6, ordered, 4), [5, 6]);
  // Short scripts include all pages when not located
  assert.deepEqual(selectRelevantPagesForBatch(["3"], new Map(), 3, ordered, 4), [1, 2, 3]);
});
