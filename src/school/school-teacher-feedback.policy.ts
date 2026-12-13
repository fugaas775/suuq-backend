/**
 * Teacher feedback — the facts a school reads a teacher's term by.
 *
 * Owner 2026-12-12: "Replace 'Warnings' to 'Feedback' where teachers get
 * feedback for their performance": how each class did in the subject they
 * teach (Mid Exam I — at or above 50 %, or not), whether their own class's
 * register was taken every school day, whether their lessons had a plan, and
 * whether they watched any of the video lessons.
 *
 * Pure: the service reads the rows, this adds them up. It returns FACTS, not
 * verdicts — the app words them, the same for the office and for the teacher,
 * so a teacher reads exactly what the school reads about them.
 */
import {
  canonicalAssessment,
  normalizeAcademicRecord,
} from './school-marks.service';
import {
  canonicalSubject,
  sameSubjectSpelling,
  subjectSpellingKey,
} from './school-marks.policy';

const text = (v: unknown) => String(v ?? '').trim();
const fold = (v: unknown) => text(v).toLowerCase();
const round1 = (n: number) => Math.round(n * 10) / 10;

/** Timetable periods no exam is set for. Keep in step with pos-s `schoolExamTimetable.js`. */
const NOT_EXAMINED =
  /^(break|lunch|assembly|tutorial|revision|study|free|library|reading|sport|sports|p\.?e\.?|physical education|club|clubs|prayer|salaad)\b/i;

/** The mark a paper is passed at, as a share of what it was out of. */
export const PASS_PERCENT = 50;

/** 'YYYY-MM-DD' → ISO weekday (1 = Monday). */
export function isoWeekdayOf(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return wd === 0 ? 7 : wd;
}

/**
 * The days school was OPEN in the window, read off the registers themselves:
 * a day counts when at least `quorum` classes took theirs. No calendar of
 * holidays exists to ask, and a day one teacher marked by mistake on a
 * Saturday must not become a day everybody else "missed".
 *
 * @param taken rows of { day, classCode } — one per class per day it was taken
 */
export function openSchoolDays(
  taken: Array<{ day: string; classCode: string }>,
  classCount: number,
): string[] {
  const byDay = new Map<string, Set<string>>();
  for (const row of taken) {
    const day = text(row.day).slice(0, 10);
    const code = fold(row.classCode);
    if (!day || !code) continue;
    if (!byDay.has(day)) byDay.set(day, new Set());
    byDay.get(day).add(code);
  }
  // A third of the school, and never fewer than two classes (one, in a
  // one-class school).
  const quorum = Math.max(
    Math.min(2, Math.max(1, classCount)),
    Math.ceil(classCount / 3),
  );
  return [...byDay.entries()]
    .filter(([, set]) => set.size >= quorum)
    .map(([day]) => day)
    .sort();
}

export type ExamCell = {
  classCode: string;
  subject: string;
  /** Pupils with a score for the paper. */
  sat: number;
  /** Their mean, as a percentage of what the paper was out of. */
  average: number;
  /** How many reached PASS_PERCENT. */
  passed: number;
};

/**
 * The latest exam every class sat, per class and subject.
 *
 * "Latest" is the newest term any pupil has a report for; "the exam" is the
 * exam-named assessment of that term with the most scores in the school
 * (Mid-exam 1, until the final is sat). A score with no out-of cannot be
 * read as a percentage and is left out rather than guessed at.
 */
export function examResults(
  folios: Array<{ classCode: string; record: unknown }>,
): { term: string | null; assessment: string | null; cells: ExamCell[] } {
  const parsed = folios.map((f) => ({
    classCode: fold(f.classCode),
    reports: normalizeAcademicRecord(f.record).reports,
  }));
  /* Approved marks only: a sheet a teacher is half-way through keying — typos
     and all — is not a result until the heads have published it. */
  const published = parsed.map((p) => ({
    classCode: p.classCode,
    reports: p.reports.filter((r) => !r.draft),
  }));
  const terms = [
    ...new Set(published.flatMap((p) => p.reports.map((r) => r.term))),
  ]
    .sort()
    .reverse();
  if (!terms.length) return { term: null, assessment: null, cells: [] };

  type Agg = { sat: number; sum: number; passed: number; subject: string };
  /* The newest term that HAS an exam. One class keying a quiz for the next
     semester must not make every teacher's last exam vanish. */
  let term = terms[0];
  let byAssessment = new Map<string, { label: string; n: number }>();
  let cells = new Map<string, Agg>();
  for (const candidate of terms) {
    byAssessment = new Map();
    cells = new Map();
    for (const p of published) {
      if (!p.classCode) continue;
      const report = p.reports.find((r) => r.term === candidate);
      if (!report) continue;
      for (const s of report.subjects) {
        const subject = canonicalSubject(s.subject);
        for (const a of s.assessments) {
          const label = canonicalAssessment(a.name);
          if (!/exam|imtixaan|final/i.test(label)) continue;
          const outOf = Number(a.outOf);
          if (!(outOf > 0) || !Number.isFinite(a.score)) continue;
          const key = fold(label);
          const seen = byAssessment.get(key) || { label, n: 0 };
          seen.n += 1;
          byAssessment.set(key, seen);
          const cellKey = `${key}|${p.classCode}|${subjectSpellingKey(subject)}`;
          const agg = cells.get(cellKey) || {
            sat: 0,
            sum: 0,
            passed: 0,
            subject,
          };
          const pct = (a.score / outOf) * 100;
          agg.sat += 1;
          agg.sum += pct;
          if (pct >= PASS_PERCENT - 1e-9) agg.passed += 1;
          cells.set(cellKey, agg);
        }
      }
    }
    term = candidate;
    if (byAssessment.size) break;
  }
  const chosen = [...byAssessment.entries()].sort(
    (a, b) => b[1].n - a[1].n || b[0].localeCompare(a[0]),
  )[0];
  if (!chosen) return { term, assessment: null, cells: [] };
  const out: ExamCell[] = [];
  for (const [key, agg] of cells) {
    const [assessment, classCode] = key.split('|');
    if (assessment !== chosen[0]) continue;
    out.push({
      classCode,
      subject: agg.subject,
      sat: agg.sat,
      average: round1(agg.sum / agg.sat),
      passed: agg.passed,
    });
  }
  return { term, assessment: chosen[1].label, cells: out };
}

export type FeedbackSlot = {
  day: number;
  period: string;
  classCode: string;
  subject: string;
  employeeId: number | null;
};

export type TeacherFacts = {
  employeeId: number;
  fullName: string;
  jobTitle: string | null;
  /** Their own class's register, per home room. */
  registers: Array<{
    classCode: string;
    openDays: number;
    takenDays: number;
    missed: string[];
  }>;
  /** Lessons on the timetable on open days, and how many had a plan. */
  plans: { expected: number; written: number; missing: number };
  /** The latest exam, for each class and subject they teach. */
  exam: ExamCell[];
  /** Distinct video lessons opened in the window. */
  videos: { watched: number; tracked: boolean };
  /**
   * Classes and subjects on their timetable the exam has no result for —
   * most often a subject spelled one way on the timetable and another on the
   * marks sheet. Said aloud, so a missing result is not read as "no exam".
   */
  examUnmatched: Array<{ classCode: string; subject: string }>;
};

/**
 * One teacher's facts over the window.
 *
 * `slots` are the whole timetable's (empty classes already left out);
 * `homerooms` the classes they are home room teacher of; `taken` the set of
 * `day|class` the register was taken for; `plans` the set of
 * `day|PERIOD|class` this teacher wrote a plan for.
 */
export function teacherFacts({
  employee,
  slots,
  homerooms,
  open,
  taken,
  plans,
  exam,
  watched,
  away = new Set<string>(),
  examSat = false,
  homeroomSince = {},
  videosTracked = true,
  since = null,
}: {
  employee: { id: number; fullName: string; jobTitle?: string | null };
  slots: FeedbackSlot[];
  homerooms: string[];
  open: string[];
  taken: Set<string>;
  plans: Set<string>;
  exam: ExamCell[];
  watched: number;
  /** Days the staff register has them ABSENT or EXCUSED (leave, illness). */
  away?: Set<string>;
  /** Whether the school has an exam with results at all. */
  examSat?: boolean;
  /**
   * The day each home room (lower-cased code) came to this teacher, where the
   * registry kept one. Days before it were another teacher's to answer for.
   */
  homeroomSince?: Record<string, string | null | undefined>;
  /** False for a member of staff with no login: they cannot open a video. */
  videosTracked?: boolean;
  /** The day they came onto the staff list; nothing is asked of days before it. */
  since?: string | null;
}): TeacherFacts {
  const id = Number(employee.id);
  const mine = slots.filter((s) => Number(s.employeeId) === id);

  /* The days asked of THIS person: a day they were on leave or absent is
     answered for by their attendance, not counted again as a register not
     taken and five lessons with no plan. */
  const from = text(since).slice(0, 10);
  const theirDays = open.filter(
    (day) => !away.has(day) && (!from || day >= from),
  );

  const registers = homerooms.map((code) => {
    const c = fold(code);
    const since = text(homeroomSince[c]).slice(0, 10);
    const days = since ? theirDays.filter((day) => day >= since) : theirDays;
    const missed = days.filter((day) => !taken.has(`${day}|${c}`));
    return {
      classCode: code,
      openDays: days.length,
      takenDays: days.length - missed.length,
      missed,
    };
  });

  let expected = 0;
  let written = 0;
  for (const day of theirDays) {
    const weekday = isoWeekdayOf(day);
    for (const s of mine) {
      if (Number(s.day) !== weekday) continue;
      expected += 1;
      if (
        plans.has(`${day}|${text(s.period).toUpperCase()}|${fold(s.classCode)}`)
      )
        written += 1;
    }
  }

  // The papers of the classes they teach that subject to. One cell per class
  // and subject, however many lessons a week it takes.
  // The timetable and the marks sheet are typed by different people, so a
  // subject is matched the way the marks routes match it ("Maths" on one,
  // "Mathematics" on the other).
  const theirs = exam
    .filter((c) =>
      mine.some(
        (s) =>
          fold(s.classCode) === c.classCode &&
          sameSubjectSpelling(s.subject, c.subject),
      ),
    )
    .sort(
      (a, b) =>
        a.classCode.localeCompare(b.classCode, undefined, { numeric: true }) ||
        a.subject.localeCompare(b.subject),
    );

  const pairs = new Map<string, { classCode: string; subject: string }>();
  for (const s of mine) {
    const key = `${fold(s.classCode)}|${subjectSpellingKey(s.subject)}`;
    if (!pairs.has(key))
      pairs.set(key, { classCode: s.classCode, subject: s.subject });
  }
  const unmatched = [...pairs.values()].filter(
    (pair) =>
      // A period nobody sits a paper in is not a result gone missing (seen
      // live: "No Mid-exam 1 result found for 6aad Reading").
      !NOT_EXAMINED.test(text(pair.subject)) &&
      !theirs.some(
        (c) =>
          c.classCode === fold(pair.classCode) &&
          sameSubjectSpelling(pair.subject, c.subject),
      ),
  );

  return {
    employeeId: id,
    fullName: employee.fullName,
    jobTitle: employee.jobTitle ?? null,
    registers,
    plans: { expected, written, missing: Math.max(0, expected - written) },
    exam: theirs,
    videos: { watched, tracked: videosTracked },
    examUnmatched: examSat ? unmatched : [],
  };
}
