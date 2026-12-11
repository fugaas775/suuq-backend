import {
  MASK_CHAR,
  carriesNationalIdFan,
  isMaskedFan,
  keepOmittedPupilIdentity,
  maskNationalIdFan,
  maskPupilIdentity,
  normalizeNationalIdFan,
  normalizeNationalStudentNo,
  normalizePupilIdentity,
  pupilIdentityProblem,
  restoreMaskedFan,
  schoolNationalIdFanOf,
  schoolNationalStudentNoOf,
} from './school-pupil-identity.policy';

/**
 * Who a pupil is to the state: the Ministry's student number, the National ID
 * FAN, and the sex and date of birth — how they are spelled, what is refused,
 * and what everyone but the office is shown of the FAN.
 */
const FAN = '6304298217087136';
const MASKED = `${MASK_CHAR.repeat(12)}7136`;
const TODAY = new Date('2026-12-11T09:00:00Z');
const school = (snap: Record<string, unknown>) => ({
  cartSnapshot: {
    serviceFormat: 'SCHOOL',
    hotelGuestName: 'Amina Cali',
    hotelRoomNumber: '3aad',
    ...snap,
  },
});

describe('normalizeNationalStudentNo / normalizeNationalIdFan', () => {
  it('spells the student number upper-case with no spaces', () => {
    expect(normalizeNationalStudentNo(' stu 1247 96195 ')).toBe('STU124796195');
    expect(normalizeNationalStudentNo(null)).toBe('');
    expect(normalizeNationalStudentNo(undefined)).toBe('');
  });

  it('keeps only the digits of a FAN', () => {
    expect(normalizeNationalIdFan('6304 2982-1708 7136')).toBe(FAN);
    expect(normalizeNationalIdFan(6304298217087136)).toBe(FAN);
    expect(normalizeNationalIdFan('')).toBe('');
    expect(normalizeNationalIdFan(null)).toBe('');
  });

  it('answers only for a pupil folio', () => {
    const snap = {
      schoolNationalStudentNo: 'stu124796195',
      schoolNationalIdFan: '6304 2982 1708 7136',
    };
    expect(schoolNationalStudentNoOf(school(snap))).toBe('STU124796195');
    expect(schoolNationalIdFanOf(school(snap))).toBe(FAN);
    // No pupil, an application from the public form, another format.
    for (const cart of [
      school({ ...snap, hotelGuestName: '' }),
      school({ ...snap, consumerOrder: true }),
      {
        cartSnapshot: { ...snap, serviceFormat: 'HOTEL', hotelGuestName: 'A' },
      },
      null,
    ]) {
      expect(schoolNationalStudentNoOf(cart)).toBe('');
      expect(schoolNationalIdFanOf(cart)).toBe('');
    }
  });
});

describe('maskNationalIdFan / isMaskedFan', () => {
  it('shows twelve bullets and the last four digits', () => {
    expect(maskNationalIdFan(FAN)).toBe(MASKED);
    expect(maskNationalIdFan('6304 2982 1708 7136')).toBe(MASKED);
    expect(maskNationalIdFan(FAN)).toHaveLength(16);
  });

  it('is blank for a blank', () => {
    expect(maskNationalIdFan('')).toBe('');
    expect(maskNationalIdFan(null)).toBe('');
    expect(maskNationalIdFan(undefined)).toBe('');
  });

  it('never hands back a malformed value raw', () => {
    expect(maskNationalIdFan('12345678')).toBe(`${MASK_CHAR.repeat(12)}5678`);
    expect(maskNationalIdFan('ABC-99')).toBe(`${MASK_CHAR.repeat(12)}C-99`);
    // Too short for four characters to hide anything: bullets alone.
    expect(maskNationalIdFan('1234')).toBe(MASK_CHAR.repeat(12));
    expect(maskNationalIdFan('7')).toBe(MASK_CHAR.repeat(12));
  });

  it('knows a mask from a number', () => {
    expect(isMaskedFan(MASKED)).toBe(true);
    expect(isMaskedFan('************7136')).toBe(true);
    expect(isMaskedFan(FAN)).toBe(false);
    expect(isMaskedFan('')).toBe(false);
    expect(isMaskedFan(null)).toBe(false);
    expect(isMaskedFan(6304298217087136)).toBe(false);
  });
});

describe('restoreMaskedFan', () => {
  it('puts the stored number back over an echoed mask', () => {
    const incoming = { hotelGuestName: 'Amina', schoolNationalIdFan: MASKED };
    const out = restoreMaskedFan({ schoolNationalIdFan: FAN }, incoming);
    expect(out.schoolNationalIdFan).toBe(FAN);
    expect(incoming.schoolNationalIdFan).toBe(MASKED);
  });

  it('takes the key out when nothing is stored — a create', () => {
    expect(
      restoreMaskedFan(null, { a: 1, schoolNationalIdFan: MASKED }),
    ).toEqual({ a: 1 });
    expect(
      restoreMaskedFan(
        { schoolNationalIdFan: '' },
        { schoolNationalIdFan: '****7136' },
      ),
    ).toEqual({});
  });

  it('leaves a real number, a blank and an absent key alone', () => {
    for (const incoming of [
      { schoolNationalIdFan: '1111222233334444' },
      { schoolNationalIdFan: '' },
      { schoolNationalIdFan: null },
      {},
    ]) {
      expect(restoreMaskedFan({ schoolNationalIdFan: FAN }, incoming)).toBe(
        incoming,
      );
    }
  });
});

describe('keepOmittedPupilIdentity', () => {
  const stored = {
    schoolNationalStudentNo: 'STU124796195',
    schoolNationalIdFan: FAN,
    schoolSex: 'F',
    schoolBirthDate: '2015-03-04',
    schoolBirthYear: 2015,
  };

  it('keeps every field a write leaves out', () => {
    const incoming = { hotelGuestName: 'Amina Cali' };
    expect(keepOmittedPupilIdentity(stored, incoming)).toEqual({
      ...incoming,
      ...stored,
    });
    expect(incoming).toEqual({ hotelGuestName: 'Amina Cali' });
  });

  it('lets an explicit null or blank clear one', () => {
    const out = keepOmittedPupilIdentity(stored, {
      schoolNationalIdFan: null,
      schoolSex: '',
    });
    expect(out.schoolNationalIdFan).toBeNull();
    expect(out.schoolSex).toBe('');
    expect(out.schoolNationalStudentNo).toBe('STU124796195');
  });

  it('does not put a stored year back beside a date that was sent', () => {
    const { schoolBirthDate, ...yearOnly } = stored;
    expect(schoolBirthDate).toBe('2015-03-04');
    const out = keepOmittedPupilIdentity(yearOnly, {
      schoolBirthDate: '2015-06-01',
    });
    expect(out.schoolBirthDate).toBe('2015-06-01');
    expect(out).not.toHaveProperty('schoolBirthYear');
    // A blank date is not a date: the year is kept.
    expect(
      keepOmittedPupilIdentity(yearOnly, { schoolBirthDate: '' })
        .schoolBirthYear,
    ).toBe(2015);
  });

  it('adds nothing when nothing is stored', () => {
    const incoming = { hotelGuestName: 'Amina Cali' };
    expect(keepOmittedPupilIdentity({}, incoming)).toBe(incoming);
    expect(keepOmittedPupilIdentity(null, incoming)).toBe(incoming);
    expect(keepOmittedPupilIdentity({ schoolSex: '' }, incoming)).toBe(
      incoming,
    );
  });
});

describe('pupilIdentityProblem', () => {
  const problem = (incoming: any, stored: any = null) =>
    pupilIdentityProblem(stored, incoming, TODAY);

  it('accepts a well-formed set, however it is spelled', () => {
    expect(
      problem({
        schoolNationalStudentNo: 'stu 124796195',
        schoolNationalIdFan: '6304 2982 1708 7136',
        schoolSex: 'f',
        schoolBirthDate: '2015-03-04T00:00:00.000Z',
        schoolBirthYear: '2015',
      }),
    ).toBeNull();
    expect(problem({ schoolBirthDate: '2026-12-11' })).toBeNull();
    expect(problem({ schoolBirthYear: 1950 })).toBeNull();
    expect(problem({ schoolBirthYear: 2026 })).toBeNull();
  });

  it('asks nothing of a blank or absent field', () => {
    expect(problem({})).toBeNull();
    expect(problem(null)).toBeNull();
    expect(
      problem({
        schoolNationalStudentNo: '',
        schoolNationalIdFan: null,
        schoolSex: ' ',
        schoolBirthDate: undefined,
        schoolBirthYear: null,
      }),
    ).toBeNull();
  });

  it('refuses a student number that is not STU and digits', () => {
    const message =
      'The national student number must be STU followed by digits, like STU124796195.';
    for (const bad of [
      '124796195',
      'STU12345',
      'STU1234567890123',
      'STX124796195',
      'STU12479619A',
    ])
      expect(problem({ schoolNationalStudentNo: bad })).toBe(message);
  });

  it('refuses a FAN that is not sixteen digits', () => {
    const message = 'The National ID FAN must be 16 digits.';
    for (const bad of [
      '630429821708713',
      '63042982170871366',
      'abcd',
      'X6304298217087136',
      MASKED,
    ])
      expect(problem({ schoolNationalIdFan: bad })).toBe(message);
  });

  it('refuses a sex that is not M or F', () => {
    expect(problem({ schoolSex: 'X' })).toBe('Sex must be Male or Female.');
    expect(problem({ schoolSex: 'male' })).toBe('Sex must be Male or Female.');
  });

  it('refuses a date of birth that is not real, is in the future, or is before 1950', () => {
    for (const bad of [
      '2015-02-30',
      '2015-13-01',
      '04/03/2015',
      '2015-3-4',
      'yesterday',
    ])
      expect(problem({ schoolBirthDate: bad })).toBe(
        'The date of birth is not a real date.',
      );
    expect(problem({ schoolBirthDate: '2027-01-01' })).toBe(
      'The date of birth cannot be in the future.',
    );
    expect(problem({ schoolBirthDate: '1949-12-31' })).toBe(
      'The date of birth cannot be before 1950.',
    );
  });

  it('refuses a year of birth outside 1950..this year', () => {
    const message = 'The year of birth must be between 1950 and 2026.';
    for (const bad of [1949, 2027, '20x5', 2015.5, -2015])
      expect(problem({ schoolBirthYear: bad })).toBe(message);
  });

  it('never refuses a value already on file, however malformed — a fee save re-sends it', () => {
    const onFile = {
      schoolNationalStudentNo: 'S-77',
      schoolNationalIdFan: '1234',
      schoolSex: 'X',
      schoolBirthDate: '2015-02-30',
      schoolBirthYear: 1900,
    };
    expect(problem({ ...onFile }, onFile)).toBeNull();
    // The same values as a round trip respells them.
    expect(
      problem(
        {
          schoolNationalStudentNo: 's-77',
          schoolNationalIdFan: '12 34',
          schoolSex: 'x',
          schoolBirthDate: '2015-02-30T00:00:00Z',
          schoolBirthYear: '1900',
        },
        onFile,
      ),
    ).toBeNull();
    // …but a different malformed value is a change, and is judged.
    expect(problem({ ...onFile, schoolNationalIdFan: '12345' }, onFile)).toBe(
      'The National ID FAN must be 16 digits.',
    );
    expect(
      problem({ schoolNationalIdFan: 'abcd' }, { schoolNationalIdFan: 'abcd' }),
    ).toBeNull();
    expect(
      problem({ schoolNationalIdFan: 'abcd' }, { schoolNationalIdFan: 'wxyz' }),
    ).toBe('The National ID FAN must be 16 digits.');
  });
});

describe('normalizePupilIdentity', () => {
  it('stores each field in its one spelling', () => {
    const snap = {
      hotelGuestName: 'Amina Cali',
      schoolNationalStudentNo: ' stu 124796195',
      schoolNationalIdFan: '6304-2982-1708-7136',
      schoolSex: 'f',
      schoolBirthDate: '2015-03-04T00:00:00.000Z',
      schoolBirthYear: '2015',
    };
    expect(normalizePupilIdentity(snap)).toEqual({
      hotelGuestName: 'Amina Cali',
      schoolNationalStudentNo: 'STU124796195',
      schoolNationalIdFan: FAN,
      schoolSex: 'F',
      schoolBirthDate: '2015-03-04',
      schoolBirthYear: 2015,
    });
    expect(snap.schoolSex).toBe('f');
  });

  it('leaves blanks as they are and adds no key', () => {
    const snap = {
      hotelGuestName: 'Amina Cali',
      schoolNationalIdFan: '',
      schoolSex: null,
    };
    expect(normalizePupilIdentity(snap)).toEqual(snap);
    expect(normalizePupilIdentity({})).toEqual({});
  });

  it('does not empty a value with nothing of its kind in it', () => {
    expect(
      normalizePupilIdentity({
        schoolNationalIdFan: 'abcd',
        schoolBirthYear: 'x',
      }),
    ).toEqual({ schoolNationalIdFan: 'abcd', schoolBirthYear: 'x' });
  });
});

describe('maskPupilIdentity', () => {
  const row = (id: number, snap: Record<string, unknown>) => ({
    id,
    label: '3aad',
    cartSnapshot: { hotelGuestName: 'Amina Cali', ...snap } as Record<
      string,
      unknown
    >,
  });

  it('masks the FAN on one folio, on a copy', () => {
    const cart = row(1, { schoolNationalIdFan: FAN, schoolSex: 'F' });
    const out = maskPupilIdentity(cart);
    expect(out.cartSnapshot.schoolNationalIdFan).toBe(MASKED);
    expect(out.cartSnapshot.schoolSex).toBe('F');
    expect(out.id).toBe(1);
    expect(cart.cartSnapshot.schoolNationalIdFan).toBe(FAN);
    expect(out).not.toBe(cart);
    expect(JSON.stringify(out)).not.toContain(FAN);
  });

  it('masks every folio of a page that carries one, and leaves the rest as they were', () => {
    const plain = row(2, {});
    const page = {
      items: [row(1, { schoolNationalIdFan: FAN }), plain],
      total: 2,
      page: 1,
      perPage: 500,
      totalPages: 1,
    };
    const out = maskPupilIdentity(page);
    expect(out.items[0].cartSnapshot.schoolNationalIdFan).toBe(MASKED);
    expect(out.items[1]).toBe(plain);
    expect(out.total).toBe(2);
    expect(page.items[0].cartSnapshot.schoolNationalIdFan).toBe(FAN);
  });

  it('passes through what carries none', () => {
    const cart = row(3, { schoolNationalIdFan: '' });
    expect(maskPupilIdentity(cart)).toBe(cart);
    expect(maskPupilIdentity(null)).toBeNull();
    expect(maskPupilIdentity(undefined)).toBeUndefined();
    expect(maskPupilIdentity({ id: 4, cartSnapshot: null })).toEqual({
      id: 4,
      cartSnapshot: null,
    });
  });

  it('says whether there is anything to mask at all', () => {
    expect(carriesNationalIdFan(row(1, { schoolNationalIdFan: FAN }))).toBe(
      true,
    );
    expect(carriesNationalIdFan(row(1, {}))).toBe(false);
    expect(
      carriesNationalIdFan({
        items: [row(1, {}), row(2, { schoolNationalIdFan: FAN })],
      }),
    ).toBe(true);
    expect(carriesNationalIdFan({ items: [row(1, {})] })).toBe(false);
    expect(carriesNationalIdFan(null)).toBe(false);
    expect(carriesNationalIdFan(undefined)).toBe(false);
  });
});
