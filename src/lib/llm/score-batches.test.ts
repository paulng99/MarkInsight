import assert from "node:assert/strict";
import test from "node:test";
import { batchQuestionsByParent, packScoreBatches } from "./score-batches.ts";

test("batchQuestionsByParent keeps each numbered question together", () => {
  const batches = batchQuestionsByParent([
    { questionKey: "1(a(i))", parentKey: "1" },
    { questionKey: "1(b(ii))", parentKey: "1" },
    { questionKey: "2(a)", parentKey: "2" },
    { questionKey: "10(c)", parentKey: "10" },
  ]);

  assert.deepEqual(
    batches.map((batch) => [batch.parentKey, batch.questions.map((row) => row.questionKey)]),
    [
      ["1", ["1(a(i))", "1(b(ii))"]],
      ["2", ["2(a)"]],
      ["10", ["10(c)"]],
    ],
  );
});

test("batchQuestionsByParent uses questionKey when parentKey is blank", () => {
  const batches = batchQuestionsByParent([{ questionKey: "3", parentKey: "  " }]);
  assert.equal(batches.length, 1);
  assert.equal(batches[0]?.parentKey, "3");
});

test("packScoreBatches packs small consecutive parents without splitting multi-part questions", () => {
  const packed = packScoreBatches(
    [
      { questionKey: "1", parentKey: "1", maxScore: 1 },
      { questionKey: "2", parentKey: "2", maxScore: 1 },
      { questionKey: "3", parentKey: "3", maxScore: 2 },
      { questionKey: "4(a)", parentKey: "4", maxScore: 4 },
      { questionKey: "4(b)", parentKey: "4", maxScore: 5 },
      { questionKey: "5", parentKey: "5", maxScore: 2 },
    ],
    { maxPartsPerBatch: 5, maxMarksPerBatch: 10 },
  );

  assert.deepEqual(
    packed.map((b) => [b.label, b.questions.map((q) => q.questionKey)]),
    [
      ["1–3", ["1", "2", "3"]],
      ["4", ["4(a)", "4(b)"]],
      ["5", ["5"]],
    ],
  );
});

