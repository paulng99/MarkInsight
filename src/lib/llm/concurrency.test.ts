import assert from "node:assert/strict";
import test from "node:test";
import { mapWithConcurrency } from "./concurrency.ts";

test("mapWithConcurrency returns empty array for empty input", async () => {
  const result = await mapWithConcurrency([], 3, async (item: number) => item * 2);
  assert.deepEqual(result, []);
});

test("mapWithConcurrency preserves input order and enforces max concurrency cap", async () => {
  const items = [40, 10, 30, 5, 25, 15];
  let inFlight = 0;
  let peak = 0;

  const result = await mapWithConcurrency(items, 2, async (ms, index) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, ms));
    inFlight -= 1;
    return `${index}:${ms}`;
  });

  assert.equal(peak, 2);
  assert.deepEqual(result, ["0:40", "1:10", "2:30", "3:5", "4:25", "5:15"]);
});

test("mapWithConcurrency propagates errors cleanly", async () => {
  await assert.rejects(
    mapWithConcurrency([1, 2, 3, 4], 2, async (n) => {
      if (n === 2) throw new Error("boom");
      await new Promise((resolve) => setTimeout(resolve, 10));
      return n;
    }),
    /boom/,
  );
});
