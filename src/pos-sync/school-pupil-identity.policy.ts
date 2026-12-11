import { isSchoolPupilFolio } from './school-withdrawal.policy';

/**
 * Who a pupil is to the state, beside who they are to the school.
 *
 * Five optional fields ride on a pupil's folio next to the admission number:
 * the Ministry's student number (`schoolNationalStudentNo`, STU124796195), the
 * National ID FAN (`schoolNationalIdFan`, sixteen digits), and the sex and
 * date — or only the year — of birth. They are the office's to write (see
 * `PUPIL_RECORD_FIELDS`), and the FAN is the office's to READ: everyone else
 * is served it masked to its last four digits.
 *
 * Pure, so the create path, the update path and every route that answers with
 * a folio apply exactly the same rules, and so they are tested without a
 * database.
 */

export const PUPIL_IDENTITY_FIELDS = [
  'schoolNationalStudentNo',
  'schoolNationalIdFan',
  'schoolSex',
  'schoolBirthDate',
  'schoolBirthYear',
] as const;

export const MASK_CHAR = '•';

/** Nobody on a school roll was born before this; an earlier year is a typo. */
export const MIN_BIRTH_YEAR = 1950;

const NATIONAL_STUDENT_NO = /^STU\d{6,12}$/;
const NATIONAL_ID_FAN = /^\d{16}$/;
const FAN_LENGTH = 16;
const FAN_SHOWN = 4;

type Snapshot = Record<string, unknown>;
type Cart = { cartSnapshot?: Snapshot | null } | null | undefined;

const has = (snap: Snapshot | null | undefined, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(snap ?? {}, key);

const text = (value: unknown): string =>
  value == null || typeof value === 'object' ? '' : String(value).trim();

/** Upper-case, no spaces: `stu 1247 96195` is `STU124796195`. */
export function normalizeNationalStudentNo(value: unknown): string {
  return text(value).replace(/\s+/g, '').toUpperCase();
}

/** Digits only: `6304 2982 1708 7136` is `6304298217087136`. */
export function normalizeNationalIdFan(value: unknown): string {
  return text(value).replace(/\D/g, '');
}

function isPupil(cart: Cart): boolean {
  const snap = cart?.cartSnapshot ?? {};
  return isSchoolPupilFolio({ cartSnapshot: snap }) && !snap.consumerOrder;
}

/** The national student number a live-roll collision is checked on, or ''. */
export function schoolNationalStudentNoOf(cart: Cart): string {
  if (!isPupil(cart)) return '';
  return normalizeNationalStudentNo(
    cart?.cartSnapshot?.schoolNationalStudentNo,
  );
}

/** The FAN a live-roll collision is checked on, or ''. */
export function schoolNationalIdFanOf(cart: Cart): string {
  if (!isPupil(cart)) return '';
  return normalizeNationalIdFan(cart?.cartSnapshot?.schoolNationalIdFan);
}

/**
 * The FAN as everyone but the office sees it: twelve bullets and the last
 * four digits. A value that is not sixteen digits is still never handed back
 * raw — bullets and its last four characters, or bullets alone when it is too
 * short for four characters to hide anything.
 */
export function maskNationalIdFan(fan: unknown): string {
  const raw = text(fan);
  if (!raw) return '';
  const bullets = MASK_CHAR.repeat(FAN_LENGTH - FAN_SHOWN);
  const digits = normalizeNationalIdFan(raw);
  if (NATIONAL_ID_FAN.test(digits)) return bullets + digits.slice(-FAN_SHOWN);
  return raw.length > FAN_SHOWN ? bullets + raw.slice(-FAN_SHOWN) : bullets;
}

/** A FAN that is the mask a reader was served, not a number someone typed. */
export function isMaskedFan(value: unknown): boolean {
  return typeof value === 'string' && /[•*]/.test(value);
}

/** The last four digits of a FAN, for a message that must not show the rest. */
export function fanLastFour(fan: unknown): string {
  return normalizeNationalIdFan(fan).slice(-FAN_SHOWN);
}

/**
 * A masked FAN coming back in a write is the reader's own copy echoed, not an
 * edit: the stored number is put back (or the key taken out when nothing is
 * stored — pass `null` on a create). Whoever sent it.
 */
export function restoreMaskedFan(
  stored: Snapshot | null | undefined,
  incoming: Snapshot,
): Snapshot {
  if (!isMaskedFan(incoming?.schoolNationalIdFan)) return incoming;
  const out: Snapshot = { ...incoming };
  const kept = stored?.schoolNationalIdFan;
  if (text(kept) && !isMaskedFan(kept)) out.schoolNationalIdFan = kept;
  else delete out.schoolNationalIdFan;
  return out;
}

/**
 * A write that LEAVES OUT one of the five keeps the stored value — for
 * everyone, the office included. The till rebuilds the whole snapshot from
 * its form on every save, and a tablet on an older build knows nothing of
 * these fields: an office user's ordinary save from one would wipe them. An
 * explicit null or '' is the only way to clear one.
 *
 * The date and the year of birth are alternatives: a write carrying a date
 * does not get a stored year put back beside it.
 */
export function keepOmittedPupilIdentity(
  stored: Snapshot | null | undefined,
  incoming: Snapshot,
): Snapshot {
  let out: Snapshot | null = null;
  for (const field of PUPIL_IDENTITY_FIELDS) {
    if (has(incoming, field)) continue;
    const kept = stored?.[field];
    if (!text(kept)) continue;
    if (field === 'schoolBirthYear' && text(incoming?.schoolBirthDate))
      continue;
    out = out ?? { ...incoming };
    out[field] = kept;
  }
  return out ?? incoming;
}

function birthYearOf(value: unknown): number | null {
  const raw = text(value);
  if (!/^\d{1,4}$/.test(raw)) return null;
  return Number(raw);
}

/** One identity value as two saves of the same thing compare equal. */
function canonical(field: string, value: unknown): string {
  switch (field) {
    case 'schoolNationalStudentNo':
      return normalizeNationalStudentNo(value);
    case 'schoolNationalIdFan':
      return normalizeNationalIdFan(value);
    case 'schoolSex':
      return text(value).toUpperCase();
    case 'schoolBirthDate':
      return text(value).slice(0, 10);
    case 'schoolBirthYear': {
      const year = birthYearOf(value);
      return year == null ? '' : String(year);
    }
    default:
      return text(value);
  }
}

function problemWith(
  field: string,
  value: unknown,
  today: Date,
): string | null {
  const raw = text(value);
  switch (field) {
    case 'schoolNationalStudentNo':
      return NATIONAL_STUDENT_NO.test(normalizeNationalStudentNo(raw))
        ? null
        : 'The national student number must be STU followed by digits, like STU124796195.';
    case 'schoolNationalIdFan':
      return /^[\d\s-]+$/.test(raw) &&
        NATIONAL_ID_FAN.test(normalizeNationalIdFan(raw))
        ? null
        : 'The National ID FAN must be 16 digits.';
    case 'schoolSex':
      return ['M', 'F'].includes(raw.toUpperCase())
        ? null
        : 'Sex must be Male or Female.';
    case 'schoolBirthDate': {
      const day = raw.slice(0, 10);
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
      if (!m) return 'The date of birth is not a real date.';
      const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
      const at = new Date(Date.UTC(y, mo - 1, d));
      if (
        at.getUTCFullYear() !== y ||
        at.getUTCMonth() !== mo - 1 ||
        at.getUTCDate() !== d
      )
        return 'The date of birth is not a real date.';
      // A day's grace: the school's "today" runs ahead of the server's UTC.
      const latest = new Date(today.getTime() + 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10);
      if (day > latest) return 'The date of birth cannot be in the future.';
      if (y < MIN_BIRTH_YEAR)
        return `The date of birth cannot be before ${MIN_BIRTH_YEAR}.`;
      return null;
    }
    case 'schoolBirthYear': {
      const year = birthYearOf(value);
      const thisYear = today.getUTCFullYear();
      return year != null && year >= MIN_BIRTH_YEAR && year <= thisYear
        ? null
        : `The year of birth must be between ${MIN_BIRTH_YEAR} and ${thisYear}.`;
    }
    default:
      return null;
  }
}

/**
 * What is wrong with the identity fields of this write, in a clerk's words —
 * or null. A field is judged ONLY when it is sent non-blank and is not the
 * value already on file: a fee save that re-sends an old value, however
 * malformed, must never be the thing refused. `stored` is null on a create.
 */
export function pupilIdentityProblem(
  stored: Snapshot | null | undefined,
  incoming: Snapshot | null | undefined,
  today: Date = new Date(),
): string | null {
  for (const field of PUPIL_IDENTITY_FIELDS) {
    const sent = incoming?.[field];
    if (!text(sent)) continue;
    const before = stored?.[field];
    const a = canonical(field, sent);
    const same =
      a === canonical(field, before) &&
      (a !== '' || text(sent) === text(before));
    if (same) continue;
    const problem = problemWith(field, sent, today);
    if (problem) return problem;
  }
  return null;
}

/**
 * The snapshot as it is stored: the two numbers in their one spelling, the
 * sex as M / F, the date as its ten characters, the year as a number. A blank
 * value is left as it is and no key is added. A value with nothing of its
 * kind in it (a FAN with no digit) is left alone rather than emptied — it can
 * only be one already on file.
 */
export function normalizePupilIdentity(snapshot: Snapshot): Snapshot {
  const out: Snapshot = { ...snapshot };
  for (const field of PUPIL_IDENTITY_FIELDS) {
    if (!has(out, field) || !text(out[field])) continue;
    if (field === 'schoolBirthYear') {
      const year = birthYearOf(out[field]);
      if (year != null) out[field] = year;
      continue;
    }
    const value = canonical(field, out[field]);
    if (value) out[field] = value;
  }
  return out;
}

const fanOf = (item: unknown): unknown =>
  (item as { cartSnapshot?: Snapshot | null } | null)?.cartSnapshot
    ?.schoolNationalIdFan;

const itemsOf = (payload: unknown): unknown[] | null =>
  payload && Array.isArray((payload as { items?: unknown }).items)
    ? (payload as { items: unknown[] }).items
    : null;

/** Does this folio — or any folio on this page — carry a FAN at all? */
export function carriesNationalIdFan(payload: unknown): boolean {
  const items = itemsOf(payload);
  return items
    ? items.some((item) => text(fanOf(item)) !== '')
    : text(fanOf(payload)) !== '';
}

function maskOne<T>(item: T): T {
  if (!text(fanOf(item))) return item;
  const cart = item as unknown as { cartSnapshot: Snapshot };
  return {
    ...cart,
    cartSnapshot: {
      ...cart.cartSnapshot,
      schoolNationalIdFan: maskNationalIdFan(
        cart.cartSnapshot.schoolNationalIdFan,
      ),
    },
  } as unknown as T;
}

/**
 * A folio, or a page of them, as someone who is not the office is served it:
 * a copy with every FAN masked. Nothing passed in is changed.
 */
export function maskPupilIdentity<T>(payload: T): T {
  const items = itemsOf(payload);
  if (items) return { ...payload, items: items.map(maskOne) };
  return payload && typeof payload === 'object' ? maskOne(payload) : payload;
}
