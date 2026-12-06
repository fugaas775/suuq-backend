/**
 * Who may enter marks — by name, like the money and like withdrawal.
 *
 * The schools made rewriting a pupil's record owner-only in August. This is
 * the owner naming the teacher who may enter the marks for what they teach:
 * the branch's owner account, or a staff account the owner has granted
 * ENTER_MARKS. A MANAGER is not on the list by rank, which is the same rule
 * `canWithdrawStudent` and VIEW_SCHOOL_FINANCE follow.
 *
 * The scope is the second half: an OPERATOR holding the grant may write only
 * the subjects their own timetable puts them in front of, in the classes it
 * puts them in. The owner and a granted manager are not scoped — they may
 * correct anything, which is what an owner does at the end of a term.
 */
export const ENTER_MARKS_CAPABILITY = 'ENTER_MARKS';

/**
 * Draft, then approved (2026-11-22, every SCHOOL branch): "allow all home-room
 * teachers to enter marks of their own class, but they must be draft before
 * the director or manager approves them for publishing."
 *
 * WHO ENTERS, beside the owner and a named manager: the HOME-ROOM teacher of a
 * class, for every subject of it — the registry naming them is the grant, no
 * capability is ticked — and a teacher holding ENTER_MARKS, for the subjects
 * their timetable puts them in front of. HOW: what a teacher enters is a
 * DRAFT (`report.draft`), which the family's portal does not show, until a
 * class's term is published; and a published term is closed to them until it
 * is reopened. The owner and a named manager write anything, and a term
 * they OPEN is a draft too (2026-11-29) — approving is what publishes; their
 * corrections to a term already out stay published.
 *
 * WHO APPROVES: the owner, the platform's super-admin, or any MANAGER of the
 * branch — the director. By rank here, unlike entering: approving is the
 * office's check on the teachers, and the owner asked for "managers or
 * directors" without naming them one by one.
 */
export function canPublishMarks({
  actorId,
  ownerId,
  roles,
  assignment,
}: {
  actorId: number | null | undefined;
  ownerId: number | null | undefined;
  roles?: string[] | null;
  assignment?: { role?: string | null; isActive?: boolean } | null;
}): boolean {
  // The platform's own staff, as on the other heads' desks (leave, warnings,
  // notices): an ADMIN was shown the Marks tab and refused on it alone.
  if (
    (roles ?? []).some((r) =>
      ['SUPER_ADMIN', 'ADMIN'].includes(String(r).toUpperCase()),
    )
  ) {
    return true;
  }
  if (actorId == null) return false;
  if (ownerId != null && Number(ownerId) === Number(actorId)) return true;
  if (!assignment || assignment.isActive === false) return false;
  return String(assignment.role ?? '').toUpperCase() === 'MANAGER';
}

export const SCHOOL_MARKS_PUBLISH_REFUSED_MESSAGE =
  "Marks are approved and published by the school's owner, a manager or a director.";

export const SCHOOL_MARKS_REFUSED_MESSAGE =
  "Only the school's owner account, a class's home-room teacher, or a staff account the owner has granted ENTER_MARKS, can enter marks.";

const fold = (v: unknown) =>
  String(v ?? '')
    .trim()
    .toLowerCase();

export function canEnterMarks({
  actorId,
  ownerId,
  assignment,
}: {
  actorId: number | null | undefined;
  ownerId: number | null | undefined;
  assignment?: {
    isActive?: boolean;
    capabilities?: string[] | null;
  } | null;
}): boolean {
  if (actorId == null) return false;
  if (ownerId != null && Number(ownerId) === Number(actorId)) return true;
  if (!assignment || assignment.isActive === false) return false;
  return (assignment.capabilities ?? [])
    .map((c) => String(c).trim().toUpperCase())
    .includes(ENTER_MARKS_CAPABILITY);
}

/**
 * Whether the scope applies: an operator is held to their timetable; the
 * owner and a manager are not.
 */
export function isScopedToTimetable({
  actorId,
  ownerId,
  assignment,
}: {
  actorId: number | null | undefined;
  ownerId: number | null | undefined;
  assignment?: { role?: string | null } | null;
}): boolean {
  if (ownerId != null && Number(ownerId) === Number(actorId)) return false;
  return String(assignment?.role ?? '').toUpperCase() !== 'MANAGER';
}

export const SCHOOL_MARK_REPORTS_REFUSED_MESSAGE =
  "Whole reports are filed by the school's owner, or a manager the owner has granted ENTER_MARKS.";

/**
 * Who may file a pupil's WHOLE term report — the office's hand correction,
 * the marks import — through `PATCH school/marks/reports`.
 *
 * Wider than a sheet in what it writes (every subject, the position, the
 * remark), so narrower in who: the platform's SUPER_ADMIN, the branch's
 * owner, or an account holding ENTER_MARKS that is NOT held to a timetable —
 * i.e. a manager the owner named. A teacher granted ENTER_MARKS enters the
 * marks of what they teach, one sheet at a time, and never rewrites a report.
 */
export function canFileMarkReports({
  actorId,
  ownerId,
  roles,
  assignment,
}: {
  actorId: number | null | undefined;
  ownerId: number | null | undefined;
  roles?: string[] | null;
  assignment?: {
    role?: string | null;
    isActive?: boolean;
    capabilities?: string[] | null;
  } | null;
}): boolean {
  if ((roles ?? []).some((r) => String(r).toUpperCase() === 'SUPER_ADMIN')) {
    return true;
  }
  if (actorId == null) return false;
  if (ownerId != null && Number(ownerId) === Number(actorId)) return true;
  return (
    canEnterMarks({ actorId, ownerId, assignment }) &&
    !isScopedToTimetable({ actorId, ownerId, assignment })
  );
}

/** The (class, subject) pairs a timetable puts a teacher in front of. */
export function taughtPairs(
  slots:
    | Array<{ classCode?: string | null; subject?: string | null }>
    | null
    | undefined,
): Set<string> {
  const out = new Set<string>();
  for (const slot of slots ?? []) {
    const cls = fold(slot?.classCode);
    const subject = fold(slot?.subject);
    if (cls && subject) out.add(`${cls}|${subject}`);
  }
  return out;
}

export function teachesSubjectIn(
  pairs: Set<string>,
  classCode: unknown,
  subject: unknown,
): boolean {
  return pairs.has(`${fold(classCode)}|${fold(subject)}`);
}

/**
 * A subject's spelling folded down to what it names: case, spaces and
 * punctuation gone, and a plural "s" — "Math", "maths" and "MATHS." are one.
 */
export function subjectSpellingKey(name: unknown): string {
  const key = String(name ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
  if (SUBJECT_ALIASES[key]) return subjectSpellingKey(SUBJECT_ALIASES[key]);
  return key.length > 3 && key.endsWith('s') ? key.slice(0, -1) : key;
}

/**
 * One subject under several names, folded to the school's own (owner
 * 2026-11-29: "Use Soomaali only"). The exam and weekly timetables say
 * Soomaali; the marks said Somali in four classes and Afsomali in 8th, so
 * each class read an empty Soomaali beside its own and every pupil came out
 * "incomplete", a 0 in their average. Keyed by the folded spelling (lower
 * case, letters and digits only). Keep in step with pos-s
 * `SUBJECT_ALIASES` (features/register/schoolAcademicRecord.js).
 */
export const SUBJECT_ALIASES: Record<string, string> = {
  somali: 'Soomaali',
  afsomali: 'Soomaali',
  afsoomaali: 'Soomaali',
  afsomaali: 'Soomaali',
  afsoomali: 'Soomaali',
  // SMAG 4aad, 2026-12-03: marks under "Carabi" (Somali for Arabic) while the
  // exam timetable says Arabic — an empty Arabic column beside a full Carabi.
  carabi: 'Arabic',
  afcarabi: 'Arabic',
  // SMAG 5aad's week, 2026-12-06: one Amharic lesson typed "Ahmaric".
  ahmaric: 'Amharic',
};

/** The name a subject is STORED under: its alias's, else as typed. */
export function canonicalSubject(name: unknown): string {
  const raw = String(name ?? '').trim();
  const key = raw.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  return SUBJECT_ALIASES[key] ?? raw;
}

/**
 * Two spellings of one subject: the same key, or one a whole-word-start of
 * the other at four letters or more ("Math" and "Mathematics", "Social" and
 * "Social Studies"). The timetable and the class's Mid-exam 1 are typed by
 * different people; owner 2026-11-28 asked that a subject teacher's sheet
 * carry the class's own names, so the server must read them as theirs.
 */
export function sameSubjectSpelling(a: unknown, b: unknown): boolean {
  const x = subjectSpellingKey(a);
  const y = subjectSpellingKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long, shortName, longName] =
    x.length <= y.length ? [x, y, a, b] : [y, x, b, a];
  if (short.length < 4 || !long.startsWith(short)) return false;
  // The start match leaned on a dropped plural "s" ("Physics" → "physic")?
  // Then the longer must be a plural too ("Maths" / "Mathematics") — or
  // "Physics" reads as "Physical Education", and a Physics teacher could
  // write PE's marks (review 2026-11-29).
  const raw = (v: unknown) =>
    String(v ?? '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '');
  if (raw(shortName) === short) return true;
  return raw(longName) !== long;
}

/**
 * `teachesSubjectIn`, reading the subject by its spelling key — for marks,
 * where the sheet files under the class's Mid-exam 1 name for a subject the
 * timetable spells its own way.
 */
export function teachesSubjectSpelledIn(
  pairs: Set<string>,
  classCode: unknown,
  subject: unknown,
): boolean {
  if (teachesSubjectIn(pairs, classCode, subject)) return true;
  const prefix = `${fold(classCode)}|`;
  for (const pair of pairs) {
    if (
      pair.startsWith(prefix) &&
      sameSubjectSpelling(pair.slice(prefix.length), subject)
    )
      return true;
  }
  return false;
}

/**
 * The platform's own staff (SUPER_ADMIN, ADMIN) — for how a mark or an
 * approval is SIGNED. Who may write stays as it was: an ADMIN approves (as on
 * the other heads' desks) but writes no mark, because "a platform ADMIN is not
 * the school" (canFileMarkReports); only a SUPER_ADMIN files as the owner.
 */
export function isPlatformStaff(roles?: string[] | null): boolean {
  return (roles ?? []).some((r) =>
    ['SUPER_ADMIN', 'ADMIN'].includes(String(r).toUpperCase()),
  );
}

/**
 * The name a platform account signs a mark or an approval with. Its login
 * name ("suuqsapp") read on the board as if a member of staff had entered
 * 3aad's marks (review 2026-11-29).
 */
export const PLATFORM_SIGNATURE = 'Suuq support';
