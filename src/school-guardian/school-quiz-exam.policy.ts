/**
 * Planned exams: when one is open, how long a sitting has, and what a
 * teacher may ask for. Pure — the service reads and writes.
 */

export type ExamTimes = {
  opensAt: Date | string;
  closesAt: Date | string;
  minutes?: number | null;
  isActive?: boolean;
};

export type ExamState = 'CANCELLED' | 'UPCOMING' | 'OPEN' | 'CLOSED';

/** A paper handed in this long after its time is still taken — a slow phone, not a cheat. */
export const HAND_IN_GRACE_MS = 2 * 60_000;

const ms = (v: Date | string) => new Date(v).getTime();

export function examState(exam: ExamTimes, now = new Date()): ExamState {
  if (exam.isActive === false) return 'CANCELLED';
  const t = now.getTime();
  if (t < ms(exam.opensAt)) return 'UPCOMING';
  if (t >= ms(exam.closesAt)) return 'CLOSED';
  return 'OPEN';
}

/** When a sitting begun at `startedAt` must be handed in: its minutes, or the exam's close — whichever is first. */
export function sittingDeadline(exam: ExamTimes, startedAt: Date | string) {
  const close = ms(exam.closesAt);
  const mins = Number(exam.minutes);
  if (!(mins > 0)) return new Date(close);
  return new Date(Math.min(close, ms(startedAt) + mins * 60_000));
}

export type ExamPlan = {
  opensAt: Date;
  closesAt: Date;
  minutes: number | null;
  maxAttempts: number;
};

const MAX_WINDOW_DAYS = 60;

/**
 * What a teacher asked for, made safe — or the sentence that says what is
 * wrong with it. `current` fills what an edit leaves out.
 */
export function cleanExamPlan(
  body: Record<string, unknown> | null | undefined,
  now = new Date(),
  current?: ExamPlan,
): { plan: ExamPlan } | { error: string } {
  const b = body ?? {};
  const time = (v: unknown, fallback?: Date) => {
    if (v === undefined || v === null || v === '') return fallback ?? null;
    const d = new Date(String(v));
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const opensAt = time(b.opensAt, current?.opensAt);
  const closesAt = time(b.closesAt, current?.closesAt);
  if (!opensAt) return { error: 'Say when the exam opens.' };
  if (!closesAt) return { error: 'Say when the exam closes.' };
  if (closesAt.getTime() <= opensAt.getTime())
    return { error: 'The exam must close after it opens.' };
  if (closesAt.getTime() <= now.getTime())
    return { error: 'The closing time has already passed.' };
  if (closesAt.getTime() - opensAt.getTime() > MAX_WINDOW_DAYS * 86_400_000)
    return { error: `An exam stays open ${MAX_WINDOW_DAYS} days at most.` };

  let minutes: number | null = current?.minutes ?? null;
  if (b.minutes !== undefined) {
    if (b.minutes === null || b.minutes === '' || Number(b.minutes) === 0)
      minutes = null;
    else {
      const n = Number(b.minutes);
      if (!Number.isInteger(n) || n < 5 || n > 240)
        return { error: 'The time limit is 5 to 240 minutes, or none.' };
      minutes = n;
    }
  }
  let maxAttempts = current?.maxAttempts ?? 1;
  if (b.maxAttempts !== undefined && b.maxAttempts !== null) {
    const n = Number(b.maxAttempts);
    if (!Number.isInteger(n) || n < 1 || n > 5)
      return { error: 'A student may be given 1 to 5 tries.' };
    maxAttempts = n;
  }
  return { plan: { opensAt, closesAt, minutes, maxAttempts } };
}

/** The better of two marked sittings — by share right, the earlier on a tie. */
export function betterSitting<T extends { score: number; total: number }>(
  a: T | null,
  b: T,
): T {
  if (!a) return b;
  return b.score / (b.total || 1) > a.score / (a.total || 1) ? b : a;
}
