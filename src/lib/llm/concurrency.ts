/**
 * Bounded concurrency helpers for LLM batch calls.
 * Zero local imports so Node native --experimental-strip-types tests can import directly.
 */

export const DEFAULT_LLM_CONCURRENCY = 3;

export function llmConcurrency(): number {
  const raw = process.env.MARKINSIGHT_LLM_CONCURRENCY?.trim();
  if (!raw) return DEFAULT_LLM_CONCURRENCY;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_LLM_CONCURRENCY;
  return Math.min(6, Math.max(1, Math.floor(n)));
}

/**
 * Map `items` through `worker` with at most `concurrency` in-flight calls.
 * Preserves input order in the returned array and rejects on the first failure.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let failed = false;
  let firstError: unknown;

  async function runWorker() {
    while (!failed) {
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex += 1;
      try {
        results[index] = await worker(items[index] as T, index);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  if (failed) throw firstError;
  return results;
}
