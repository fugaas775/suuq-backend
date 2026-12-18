/**
 * Sitting a quiz: the order a pupil sees the choices in, and the marking.
 * Pure — the service reads and writes.
 */

/** A small deterministic generator (mulberry32) — the same seed, the same order. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The order one question's choices are shown in for one sitting: `order[i]`
 * is the index, in the question's own options, of the choice shown i-th.
 *
 * Shuffled because the bank's right answer sits in the second place more
 * than half the time — a pupil who noticed would pass without reading. The
 * paper carries the seed; the marking rebuilds the same order from it, so
 * the server never has to remember a paper it handed out.
 */
export function shownOrder(
  seed: number,
  questionId: number,
  count: number,
): number[] {
  const next = rng(
    (Number(seed) ^ Math.imul(Number(questionId), 2654435761)) >>> 0,
  );
  const order = Array.from({ length: count }, (_, i) => i);
  for (let i = count - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

export type MarkableQuestion = {
  id: number;
  prompt: string;
  options: string[];
  correctIndex: number | null;
};

export type MarkedQuestion = {
  id: number;
  prompt: string;
  /** In the order the pupil saw them. */
  options: string[];
  /** Positions in that shown order; null = left blank. */
  chosen: number | null;
  correct: number;
  right: boolean;
};

/**
 * Mark a sitting. `shown` maps a question id to the POSITION the pupil
 * picked in the order they were shown; anything else is a blank.
 */
export function markSitting(
  questions: MarkableQuestion[],
  seed: number,
  shown: Record<string, unknown> | null | undefined,
): {
  score: number;
  total: number;
  answers: Record<string, number | null>;
  review: MarkedQuestion[];
} {
  const answers: Record<string, number | null> = {};
  const review: MarkedQuestion[] = [];
  let score = 0;
  for (const q of questions) {
    const order = shownOrder(seed, q.id, q.options.length);
    const raw = shown?.[String(q.id)];
    const pos =
      raw !== null &&
      raw !== undefined &&
      raw !== '' &&
      Number.isInteger(Number(raw)) &&
      Number(raw) >= 0 &&
      Number(raw) < order.length
        ? Number(raw)
        : null;
    const chosenIndex = pos == null ? null : order[pos];
    const right = chosenIndex != null && chosenIndex === q.correctIndex;
    if (right) score += 1;
    answers[String(q.id)] = chosenIndex;
    review.push({
      id: q.id,
      prompt: q.prompt,
      options: order.map((i) => q.options[i]),
      chosen: pos,
      correct: order.indexOf(Number(q.correctIndex)),
      right,
    });
  }
  return { score, total: questions.length, answers, review };
}
