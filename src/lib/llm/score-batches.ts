/** One numbered question and every part that belongs to it. */
export type ScoreBatch<T extends { parentKey: string; questionKey: string }> = {
  parentKey: string;
  questions: T[];
};

/**
 * Split a flat structure list into one batch per numbered question.
 * Scoring the whole paper in a single model call exceeds the request
 * timeout before any score is returned.
 */
export function batchQuestionsByParent<T extends { parentKey: string; questionKey: string }>(
  questions: T[],
): ScoreBatch<T>[] {
  const batches: ScoreBatch<T>[] = [];
  for (const question of questions) {
    const parentKey = question.parentKey.trim() || question.questionKey;
    const last = batches[batches.length - 1];
    if (last && last.parentKey === parentKey) {
      last.questions.push(question);
      continue;
    }
    batches.push({ parentKey, questions: [question] });
  }
  return batches;
}

export type PackedScoreBatch<T extends { parentKey: string; questionKey: string; maxScore?: number }> = {
  label: string;
  parentKeys: string[];
  questions: T[];
};

/**
 * Pack consecutive small parent questions (e.g. MCQs or short 1-2 mark items)
 * into a single scoring batch while keeping every numbered question intact.
 */
export function packScoreBatches<T extends { parentKey: string; questionKey: string; maxScore?: number }>(
  questions: T[],
  options?: { maxPartsPerBatch?: number; maxMarksPerBatch?: number },
): PackedScoreBatch<T>[] {
  const maxParts = Math.max(1, options?.maxPartsPerBatch ?? 5);
  const maxMarks = Math.max(1, options?.maxMarksPerBatch ?? 10);
  const parentBatches = batchQuestionsByParent(questions);
  const packed: PackedScoreBatch<T>[] = [];

  for (const parent of parentBatches) {
    const parentMarks = parent.questions.reduce((sum, row) => sum + Math.max(0, row.maxScore ?? 0), 0);
    const last = packed[packed.length - 1];
    if (last) {
      const lastMarks = last.questions.reduce((sum, row) => sum + Math.max(0, row.maxScore ?? 0), 0);
      if (
        last.questions.length + parent.questions.length <= maxParts &&
        lastMarks + parentMarks <= maxMarks
      ) {
        last.parentKeys.push(parent.parentKey);
        last.questions.push(...parent.questions);
        last.label = `${last.parentKeys[0]}–${last.parentKeys[last.parentKeys.length - 1]}`;
        continue;
      }
    }
    packed.push({
      label: parent.parentKey,
      parentKeys: [parent.parentKey],
      questions: [...parent.questions],
    });
  }

  return packed;
}

