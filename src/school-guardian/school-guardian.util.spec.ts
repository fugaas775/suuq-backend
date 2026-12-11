import {
  dedupeUsername,
  folioMoney,
  guardianFolioView,
  guardianReceiptView,
  isPupilRecord,
  localDayIn,
  noticeIsLive,
  noticeReaches,
  normalizePhoneKey,
  isPhoneShaped,
  pupilOf,
  classYearSubjects,
  examTimetableSubjects,
  rankClassByTerm,
  schoolYearsOf,
  readReports,
  reportPercent,
  schoolTimeZone,
  withoutRecorder,
  suggestGuardianUsername,
  suggestStudentUsername,
  generateIssuedPassword,
  usernameFromName,
} from './school-guardian.util';

const pupil = (
  over: Record<string, unknown> = {},
  meta: Record<string, unknown> = {},
) => ({
  id: 10422,
  branchId: 128,
  status: 'SUSPENDED',
  total: 2500,
  label: 'x',
  currency: 'ETB',
  itemCount: 2,
  metadata: meta,
  cartSnapshot: {
    serviceFormat: 'SCHOOL',
    hotelGuestName: 'Faadumo Cali',
    hotelRoomNumber: '3aad',
    schoolAdmissionNo: 'SMAG-0127',
    schoolGuardianName: 'Cali Xasan',
    hotelGuestPhone: '+251 915 333 513',
    hotelCheckInAt: '2026-09-12T08:00:00.000Z',
    schoolStatusBy: 'Office',
    schoolStatusHistory: [{ by: 'Office' }],
    schoolLeavingBills: [{ on: '2026-09-27', by: 'Suuq S', waived: 500 }],
    schoolClassHistory: [{ from: '2aad', to: '3aad', by: 'Fuad' }],
    settledBy: 'Hibo',
    settledByName: 'Hibo',
    paidBy: 'Hibo',
    openedByName: 'Hibo',
    lastSettledByUserId: 77,
    ...over,
  },
});

describe('school-guardian.util', () => {
  it('folds a phone to digits, +251 to the local form, and suggests it as the username', () => {
    expect(normalizePhoneKey('+251 915 333 513')).toBe('0915333513');
    expect(normalizePhoneKey('0915-333-513')).toBe('0915333513');
    expect(normalizePhoneKey('')).toBe('');
    // However the family's number was written, one number — one family.
    expect(normalizePhoneKey('915333513')).toBe('0915333513');
    expect(normalizePhoneKey('00251915333513')).toBe('0915333513');
    expect(normalizePhoneKey('+251 0915 333 513')).toBe('0915333513');
    expect(normalizePhoneKey('+251 715 333 513')).toBe('0715333513');
    // Not an Ethiopian mobile: left as its digits.
    expect(normalizePhoneKey('115333513')).toBe('115333513');
    expect(normalizePhoneKey('+254 712 345 678')).toBe('254712345678');
    expect(
      suggestGuardianUsername({
        phone: '+251915333513',
        guardianName: 'Cali Xasan',
      }),
    ).toBe('0915333513');
    // Too short a phone → NO username: the phone IS the username (owner
    // 2026-10-18), a name never stands in for it.
    expect(
      suggestGuardianUsername({
        phone: '1234',
        guardianName: 'Cali Xasan Warsame',
      }),
    ).toBe('');
    expect(usernameFromName('  Ali ')).toBe('ali');
    expect(suggestGuardianUsername({ phone: '', guardianName: 'Al' })).toBe('');
  });

  it('de-duplicates a taken username with a numeric suffix', () => {
    const taken = new Set(['0915333513', '0915333513.2']);
    expect(dedupeUsername('0915333513', taken)).toBe('0915333513.3');
    expect(dedupeUsername('free', taken)).toBe('free');
  });

  it('reads a pupil the way the roll does, and knows a leaver and a withdrawn record', () => {
    expect(pupilOf(pupil())).toMatchObject({
      folioId: 10422,
      name: 'Faadumo Cali',
      classCode: '3aad',
      admissionNo: 'SMAG-0127',
      guardianName: 'Cali Xasan',
      guardianPhone: '+251 915 333 513',
      enrolledAt: '2026-09-12',
      status: 'ACTIVE',
      leftOn: null,
    });
    expect(
      pupilOf(
        pupil({ schoolStatus: 'INACTIVE', schoolStatusOn: '2026-09-20' }),
      ),
    ).toMatchObject({ status: 'INACTIVE', leftOn: '2026-09-20' });
    expect(pupilOf({ ...pupil(), status: 'DISCARDED' })).toMatchObject({
      status: 'WITHDRAWN',
    });
  });

  it('mirrors studentFolioMoney: a paid folio has paid its total, a partial reads the instalment, credit is paid beyond the bill', () => {
    expect(folioMoney(pupil())).toEqual({
      total: 2500,
      paidTotal: 0,
      outstanding: 2500,
      credit: 0,
    });
    expect(folioMoney(pupil({ paid: true }))).toEqual({
      total: 2500,
      paidTotal: 2500,
      outstanding: 0,
      credit: 0,
    });
    expect(folioMoney(pupil({}, { partialPaidAmount: 1000 }))).toEqual({
      total: 2500,
      paidTotal: 1000,
      outstanding: 1500,
      credit: 0,
    });
    expect(
      folioMoney({ ...pupil({}, { partialPaidAmount: 2500 }), total: 0 }),
    ).toEqual({ total: 0, paidTotal: 2500, outstanding: 0, credit: 2500 });
  });

  it('counts a SCHOOL record with a name as a pupil, and not an application, a voided row or a shop cart', () => {
    expect(isPupilRecord(pupil())).toBe(true);
    expect(isPupilRecord(pupil({ paid: 'voided' }))).toBe(false);
    expect(isPupilRecord(pupil({ hotelGuestName: '' }))).toBe(false);
    expect(isPupilRecord(pupil({ serviceFormat: 'QSR' }))).toBe(false);
    expect(
      isPupilRecord(pupil({}, { consumerSource: 'SUUQS', orderMode: 'QUOTE' })),
    ).toBe(false);
    // An accepted application that became a pupil is no longer QUOTE-mode.
    expect(
      isPupilRecord(pupil({}, { consumerSource: 'SUUQS', orderMode: 'ORDER' })),
    ).toBe(true);
  });

  it('hands the family the record minus who at the office did what', () => {
    const view = guardianFolioView(
      pupil({}, { partialPaidAmount: 500, registerSessionId: 9 }),
    );
    expect(view.cartSnapshot).not.toHaveProperty('schoolStatusBy');
    expect(view.cartSnapshot).not.toHaveProperty('schoolStatusHistory');
    for (const k of [
      'settledBy',
      'settledByName',
      'paidBy',
      'openedByName',
      'lastSettledByUserId',
    ])
      expect(view.cartSnapshot).not.toHaveProperty(k);
    expect(view.cartSnapshot.hotelGuestName).toBe('Faadumo Cali');
    expect(view.cartSnapshot.schoolLeavingBills).toEqual([
      { on: '2026-09-27', waived: 500 },
    ]);
    expect(view.cartSnapshot.schoolClassHistory).toEqual([
      { from: '2aad', to: '3aad' },
    ]);
    expect(view.metadata).toEqual({
      partialPaidAmount: 500,
      paidReceiptNumber: null,
    });
    expect(view.total).toBe(2500);
  });

  it('keeps the pupil’s state identity — FAN, student number, sex, birth — out of the family’s copy', () => {
    const view = guardianFolioView(
      pupil({
        schoolNationalStudentNo: 'STU124796195',
        schoolNationalIdFan: '6304298217087136',
        schoolSex: 'F',
        schoolBirthDate: '2015-03-04',
        schoolBirthYear: 2015,
      }),
    );
    for (const k of [
      'schoolNationalStudentNo',
      'schoolNationalIdFan',
      'schoolSex',
      'schoolBirthDate',
      'schoolBirthYear',
    ])
      expect(view.cartSnapshot).not.toHaveProperty(k);
    expect(JSON.stringify(view)).not.toContain('6304298217087136');
    expect(view.cartSnapshot.hotelGuestName).toBe('Faadumo Cali');
  });

  it('strips the actor stamps INSIDE the record too — the cashier on a refund — and keeps the teacher on a report', () => {
    const view = guardianFolioView(
      pupil({
        schoolFeeRefunds: [
          {
            amount: 500,
            receiptNumber: 'RET-1',
            refundedBy: 'Ubax',
            approvedByName: 'Hibo',
            approvedByUserId: 7,
          },
        ],
        schoolAcademicRecord: {
          reports: [{ term: 'Semester 1', recordedBy: 'Mustafe' }],
        },
      }),
    );
    expect(view.cartSnapshot.schoolFeeRefunds).toEqual([
      { amount: 500, receiptNumber: 'RET-1' },
    ]);
    expect(view.cartSnapshot.schoolAcademicRecord).toEqual({
      reports: [{ term: 'Semester 1', recordedBy: 'Mustafe' }],
    });
  });

  it('hands the family a register row without who took it', () => {
    expect(
      withoutRecorder({
        id: 1,
        attendanceDate: '2026-09-29',
        status: 'ABSENT',
        note: 'sick',
        recordedByUserId: 30,
        recordedByName: 'Mustafe',
      }),
    ).toEqual({
      id: 1,
      attendanceDate: '2026-09-29',
      status: 'ABSENT',
      note: 'sick',
    });
  });

  it('hands the family a receipt without the cashier', () => {
    const view = guardianReceiptView({
      id: 5,
      receiptNumber: 'POS-128-1',
      transactionType: 'SALE',
      status: 'PROCESSED',
      currency: 'ETB',
      total: 500,
      paidAmount: 500,
      changeDue: 0,
      occurredAt: '2026-09-20T09:00:00.000Z',
      cashierUserId: 77,
      cashierName: 'Hibo',
      tenders: [{ method: 'CASH', amount: 500, reference: 'x' }],
      items: [
        {
          title: 'Registration',
          quantity: 1,
          unitPrice: 500,
          lineTotal: 500,
          metadata: { schoolClass: '3aad', internal: 1 },
        },
      ],
      metadata: {
        folioId: 10422,
        registerId: 'r1',
        returnContext: { sourceReceiptNumber: 'POS-0', refundMethod: 'CASH' },
      },
    });
    expect(view).not.toHaveProperty('cashierName');
    expect(view.tenders).toEqual([{ method: 'CASH', amount: 500 }]);
    expect(view.items[0].metadata).toEqual({ schoolClass: '3aad' });
    expect(view.metadata).toEqual({
      folioId: 10422,
      backendFolioId: null,
      roomNumber: null,
      guestName: null,
      returnContext: { sourceReceiptNumber: 'POS-0' },
    });
    expect(view.sourceReceiptNumber).toBe('POS-0');
  });
});

describe('notices', () => {
  it('reach everyone when ALL, and a family with a child in a named class when CLASSES', () => {
    expect(noticeReaches({ audience: 'ALL' }, [])).toBe(true);
    expect(
      noticeReaches({ audience: 'CLASSES', classCodes: ['4aad'] }, [
        '3aad',
        '4AAD',
      ]),
    ).toBe(true);
    expect(
      noticeReaches({ audience: 'CLASSES', classCodes: ['4aad'] }, ['3aad']),
    ).toBe(false);
    expect(
      noticeReaches({ audience: 'CLASSES', classCodes: [] }, ['3aad']),
    ).toBe(false);
  });
  it('are live while active and not past their last day', () => {
    expect(
      noticeIsLive({ isActive: true, expiresAt: null }, '2026-09-27'),
    ).toBe(true);
    expect(
      noticeIsLive({ isActive: true, expiresAt: '2026-09-27' }, '2026-09-27'),
    ).toBe(true);
    expect(
      noticeIsLive({ isActive: true, expiresAt: '2026-09-26' }, '2026-09-27'),
    ).toBe(false);
    expect(
      noticeIsLive({ isActive: false, expiresAt: null }, '2026-09-27'),
    ).toBe(false);
  });
});

describe('class position — rankClassByTerm (a port of the office’s result sheet)', () => {
  const withMarks = (
    id: number,
    term: string,
    subjects: Array<[string, number | null, number?]>,
    position = '',
  ) => ({
    id,
    cartSnapshot: {
      schoolAcademicRecord: {
        reports: [
          {
            term,
            position,
            subjects: subjects.map(([subject, total, outOf]) => ({
              subject,
              total,
              outOf: outOf ?? 100,
              assessments: [],
            })),
          },
        ],
      },
    },
  });

  it('ranks complete pupils first by percent with shared places, and incomplete ones after them', () => {
    const rows = [
      withMarks(1, '2019-S1', [
        ['Maths', 80],
        ['English', 80],
        ['Somali', 80],
      ]), // 80, complete
      withMarks(2, '2019-S1', [
        ['Maths', 90],
        ['English', 88],
        ['Somali', 86],
        ['Science', 40],
      ]), // 76, complete (4 subjects)
      withMarks(3, '2019-S1', [
        ['Maths', 45, 50],
        ['English', 90],
        ['Somali', 90],
        ['Science', 90],
      ]), // 90, complete
      withMarks(4, '2019-S1', [
        ['Maths', 90],
        ['English', 88],
        ['Somali', 86],
        ['Science', 40],
      ]), // 76 tie
      withMarks(5, '2019-S1', [
        ['Maths', null],
        ['English', null],
      ]), // nothing marked
      withMarks(6, '2019-S2', [['Maths', 100]]), // another term
    ];
    const ranks = rankClassByTerm(rows, '2019-S1');
    expect(ranks.get(3)).toMatchObject({
      position: 1,
      of: 4,
      percent: 90,
      complete: true,
      subjectsMarked: 4,
      subjectsInClass: 4,
    });
    expect(ranks.get(2)).toMatchObject({ position: 2, complete: true });
    expect(ranks.get(4)).toMatchObject({ position: 2, complete: true });
    // Three subjects of four: incomplete, ranked after the complete three even at 80%.
    expect(ranks.get(1)).toMatchObject({
      position: 4,
      complete: false,
      subjectsMarked: 3,
      subjectsInClass: 4,
    });
    expect(ranks.has(5)).toBe(false);
    expect(ranks.has(6)).toBe(false);
    expect(readReports(rows[0])[0]).toMatchObject({
      term: '2019-S1',
      position: '',
    });
    expect(reportPercent(readReports(rows[2])[0])).toBe(90);
  });

  /* SMAG 8aad, 2026-11-28: the family's average and place count the
     class's every subject, 0 where unmarked — the office's result sheet. */
  const mid = (
    id: number,
    marks: Record<string, number>,
    term = '2019-S1',
    paper = 'Mid-exam 1',
  ) => ({
    id,
    cartSnapshot: {
      schoolAcademicRecord: {
        reports: [
          {
            term,
            subjects: Object.entries(marks).map(([subject, score]) => ({
              subject,
              total: score,
              outOf: 20,
              assessments: [{ name: paper, score, outOf: 20 }],
            })),
          },
        ],
      },
    },
  });

  it('lists the subjects the class sat an exam in — Mid-exam 1 first, one spelling each, never one without an exam', () => {
    const rows = [
      mid(1, { English: 16, Soomaali: 19 }),
      mid(2, { English: 11 }),
      mid(3, { Maths: 10 }, '2019-S1', 'Final-exam 1'),
      // Grade 8's Reading: marked, but never in an exam.
      mid(4, { Reading: 9 }, '2019-S1', 'Reading'),
    ];
    expect(classYearSubjects(rows, '2019')).toEqual({
      subjects: ['English', 'Soomaali', 'Maths'],
      counted: ['English', 'Soomaali', 'Maths'],
    });
    // An imported year (no Mid-exam 1) is read as the school gave it.
    expect(
      classYearSubjects([mid(1, { Maths: 80 }, '2018', 'Exam')], '2018', [
        'English',
      ]).counted,
    ).toEqual([]);
  });

  it('reads the class’s exam timetable for its subjects — Citizenship before its first mark, never Reading', () => {
    expect([...schoolYearsOf('2026-11-16')]).toEqual(['2026', '2019']);
    expect([...schoolYearsOf('2026-03-10')]).toEqual(['2026', '2018']);
    const exams = [
      {
        startsOn: '2026-11-16',
        sittings: [
          { date: '2026-11-17', start: '08:00', subject: 'Citizenship' },
          { date: '2026-11-16', start: '08:00', subject: 'English' },
          { date: '2026-11-18', start: '08:00', subject: 'Reading' },
        ],
      },
      {
        startsOn: '2026-03-10',
        sittings: [{ date: '2026-03-10', start: '08:00', subject: 'Art' }],
      },
    ];
    expect(examTimetableSubjects(exams, '2019')).toEqual([
      'English',
      'Citizenship',
    ]);
    const rows = [mid(1, { English: 16 })];
    expect(
      classYearSubjects(rows, '2019', examTimetableSubjects(exams, '2019'))
        .counted,
    ).toEqual(['English', 'Citizenship']);
  });

  it('counts an unmarked class subject as 0 in the average and the place', () => {
    const rows = [
      mid(1, { English: 16, Soomaali: 20 }), // (80 + 100 + 0) / 3 = 60, missing Maths
      mid(2, { English: 18, Soomaali: 18, Maths: 6 }), // (90 + 90 + 30) / 3 = 70, complete
    ];
    const classSubjects = ['English', 'Soomaali', 'Maths'];
    expect(reportPercent(readReports(rows[0])[0], classSubjects)).toBe(60);
    expect(reportPercent(readReports(rows[0])[0])).toBe(90);
    const ranks = rankClassByTerm(rows, '2019-S1', { classSubjects });
    expect(ranks.get(2)).toMatchObject({
      position: 1,
      complete: true,
      subjectsInClass: 3,
    });
    expect(ranks.get(1)).toMatchObject({
      position: 2,
      complete: false,
      subjectsMarked: 2,
      subjectsInClass: 3,
      percent: 60,
    });
  });

  it('reads today in the school’s zone', () => {
    const late = new Date('2026-09-28T21:30:00Z'); // 00:30 next day in Addis Ababa
    expect(localDayIn('Africa/Addis_Ababa', late)).toBe('2026-09-29');
    expect(localDayIn('UTC', late)).toBe('2026-09-28');
    expect(localDayIn('Not/AZone', late)).toBe('2026-09-28');
    expect(schoolTimeZone({ timezone: null, country: 'ET' })).toBe(
      'Africa/Addis_Ababa',
    );
    expect(schoolTimeZone({ timezone: 'Africa/Nairobi', country: 'ET' })).toBe(
      'Africa/Nairobi',
    );
    expect(schoolTimeZone({ timezone: '', country: 'KE' })).toBe('UTC');
  });
});

describe('suggestStudentUsername', () => {
  it('folds the admission number, else the name, else nothing', () => {
    expect(
      suggestStudentUsername({
        admissionNo: 'SMAG-0127',
        name: 'Faadumo Cali',
      }),
    ).toBe('smag-0127');
    expect(
      suggestStudentUsername({ admissionNo: ' SMAQ/2019/44 ', name: 'x' }),
    ).toBe('smaq-2019-44');
    expect(
      suggestStudentUsername({
        admissionNo: '--7--',
        name: 'Hodan Nuur Warsame',
      }),
    ).toBe('hodan.warsame');
    expect(suggestStudentUsername({ admissionNo: '', name: 'Al' })).toBe('');
    expect(suggestStudentUsername({ admissionNo: '12', name: '' })).toBe('');
  });
});

describe('generateIssuedPassword', () => {
  it('is eight unambiguous characters, different each time', () => {
    const a = generateIssuedPassword();
    const b = generateIssuedPassword();
    expect(a).toMatch(/^[abcdefghjkmnpqrstuvwxyz23456789]{8}$/);
    expect(a).not.toBe(b);
    expect(generateIssuedPassword(12)).toHaveLength(12);
  });
});

describe('students’ logins start at Grade 6', () => {
  const {
    studentLoginGradeAllowed,
    STUDENT_LOGIN_MIN_GRADE,
  } = require('./school-guardian.util');
  it('offers 6aad, 7th, 8aad B, Grade 9, 10th — and not 5aad, 1aad, KG II or a blank', () => {
    expect(STUDENT_LOGIN_MIN_GRADE).toBe(6);
    for (const code of ['6aad', '7th', '8aad B', 'Grade 9', '10th'])
      expect(studentLoginGradeAllowed(code)).toBe(true);
    for (const code of ['5aad', '1aad', 'KG II', '', null])
      expect(studentLoginGradeAllowed(code)).toBe(false);
    // A phone is a family's username: never a pupil's, nor suggested as one.
    expect(isPhoneShaped('0915333513')).toBe(true);
    expect(isPhoneShaped('915333513')).toBe(true);
    expect(isPhoneShaped('12345678-2')).toBe(false);
    expect(isPhoneShaped('sm-1042')).toBe(false);
    expect(
      suggestStudentUsername({ admissionNo: '0915333513', name: 'Ayaan Ali' }),
    ).toBe('ayaan.ali');
    // The class registry's grade first: a section named "Bilal" in Grade 8.
    expect(studentLoginGradeAllowed('Bilal', 'Grade 8')).toBe(true);
    expect(studentLoginGradeAllowed('Bilal', 'Grade 4')).toBe(false);
    expect(studentLoginGradeAllowed('7A', null)).toBe(true);
  });
});

describe('draft marks are the school’s working copy, not the family’s', () => {
  const row = {
    id: 7,
    branchId: 150,
    cartSnapshot: {
      hotelGuestName: 'Amina',
      schoolAcademicRecord: {
        version: 1,
        reports: [
          {
            term: '2019-S1',
            draft: true,
            subjects: [{ subject: 'Maths', total: 40, outOf: 100 }],
          },
          {
            term: '2018-S2',
            subjects: [{ subject: 'Maths', total: 70, outOf: 100 }],
          },
        ],
      },
    },
  };

  it('leaves a draft term out of the folio the family reads, and keeps the published one', () => {
    const record = guardianFolioView(row).cartSnapshot.schoolAcademicRecord as {
      reports: Array<{ term: string }>;
    };
    expect(record.reports.map((r) => r.term)).toEqual(['2018-S2']);
  });

  it('leaves a draft term out of the rank', () => {
    expect(readReports(row).map((r) => r.term)).toEqual(['2018-S2']);
  });
});
