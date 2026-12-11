import {
  canEditPupilRecord,
  keepStoredPupilRecord,
  pupilRecordDelta,
  pupilRecordRefusal,
} from './school-pupil-record.policy';

const changedPupilFields = (a: any, b: any) => pupilRecordDelta(a, b).changed;

/** A pupil's own record vs the fee work that travels in the same PATCH. */
describe('school-pupil-record.policy', () => {
  const stored = {
    serviceFormat: 'SCHOOL',
    hotelGuestName: 'Amina Cali',
    hotelRoomNumber: '3aad',
    schoolAdmissionNo: 'SMAG-0127',
    hotelGuestPhone: '0915333513',
    hotelCheckInAt: '2026-09-11',
    hotelCheckOutAt: '2026-10-10',
    schoolBillingCycle: 'ETHIOPIAN_MONTH',
    schoolScholarshipRate: 0.5,
    cartLines: [
      { name: 'Tuition', total: 1500 },
      {
        name: '50% scholarship',
        total: -750,
        metadata: { schoolScholarship: true },
      },
    ],
  };

  it('sees no change in fee work: lines, waiver total, paid-through, paid markers', () => {
    expect(
      changedPupilFields(stored, {
        ...stored,
        hotelCheckOutAt: '2026-11-09',
        paid: true,
        cartLines: [
          { name: 'Tuition', total: 1500 },
          { name: 'Tuition — Tikimt', total: 1500 },
          {
            name: '50% scholarship',
            total: -1500,
            metadata: { schoolScholarship: true, scholarshipRate: 0.5 },
          },
        ],
      }),
    ).toEqual([]);
  });

  it('forgives what a round trip does to a value: whitespace, an ISO date, a cadence’s case, null vs blank', () => {
    expect(
      changedPupilFields(
        { ...stored, schoolGuardianName: '' },
        {
          ...stored,
          hotelGuestName: ' Amina  Cali ',
          hotelCheckInAt: '2026-09-11T00:00:00.000Z',
          schoolBillingCycle: 'ethiopian_month',
          schoolGuardianName: null,
        },
      ),
    ).toEqual([]);
  });

  it('names every pupil field that moved', () => {
    expect(
      changedPupilFields(stored, {
        ...stored,
        hotelGuestName: 'Amina Xasan',
        hotelRoomNumber: '4aad',
        hotelGuestPhone: '0911000000',
        schoolScholarshipRate: 1,
      }),
    ).toEqual([
      'hotelGuestName',
      'hotelRoomNumber',
      'hotelGuestPhone',
      'schoolScholarshipRate',
    ]);
  });

  it('counts a scholarship granted or revoked, by rate or by waiver line', () => {
    const plain = {
      ...stored,
      schoolScholarshipRate: undefined,
      cartLines: [{ name: 'Tuition', total: 1500 }],
    };
    expect(
      changedPupilFields(plain, {
        ...plain,
        cartLines: [
          ...plain.cartLines,
          { total: -1500, metadata: { schoolScholarship: true } },
        ],
      }),
    ).toEqual(['scholarship']);
    expect(
      changedPupilFields(stored, {
        ...stored,
        schoolScholarshipRate: 0,
        cartLines: [{ name: 'Tuition', total: 1500 }],
      }),
    ).toEqual(['schoolScholarshipRate', 'scholarship']);
  });

  it('lets a pupil whose rate is on file get their first waiver line with their first charge', () => {
    const noLineYet = { ...stored, cartLines: [] };
    expect(changedPupilFields(noLineYet, stored)).toEqual([]);
  });

  it('tells a blank filled in and a field left out apart from a change — and keeps the stored value for both', () => {
    const { schoolAdmissionNo, ...withoutNumber } = stored;
    const delta = pupilRecordDelta(
      { ...stored, schoolGuardianName: '' },
      { ...withoutNumber, schoolGuardianName: 'Cali Xasan' },
    );
    expect(delta).toEqual({
      changed: [],
      filled: ['schoolGuardianName'],
      dropped: ['schoolAdmissionNo'],
    });
    const kept = keepStoredPupilRecord(
      { ...stored, schoolGuardianName: '' },
      { ...withoutNumber, schoolGuardianName: 'Cali Xasan' },
      [...delta.filled, ...delta.dropped],
    );
    expect(kept.schoolAdmissionNo).toBe(schoolAdmissionNo);
    expect(kept.schoolGuardianName).toBe('');
  });

  it('sees nothing at all in a plain fee save', () => {
    expect(
      pupilRecordDelta(stored, {
        ...stored,
        paid: true,
        hotelCheckOutAt: '2026-11-09',
      }),
    ).toEqual({ changed: [], filled: [], dropped: [] });
  });

  it('lets the owner, a platform admin, a manager and the office edit — not the cashier or a teacher', () => {
    const op = (permissions: string[]) => ({
      isActive: true,
      role: 'OPERATOR',
      permissions,
    });
    expect(
      canEditPupilRecord({ actorId: 7, ownerId: 7, assignment: null }),
    ).toBe(true);
    expect(
      canEditPupilRecord({ actorId: 9, ownerId: 7, roles: ['SUPER_ADMIN'] }),
    ).toBe(true);
    expect(
      canEditPupilRecord({
        actorId: 9,
        ownerId: 7,
        assignment: { isActive: true, role: 'MANAGER', permissions: [] },
      }),
    ).toBe(true);
    expect(
      canEditPupilRecord({
        actorId: 9,
        ownerId: 7,
        assignment: op(['ENROL_STUDENT']),
      }),
    ).toBe(true);
    expect(
      canEditPupilRecord({
        actorId: 9,
        ownerId: 7,
        assignment: op(['POST_FEE_CHARGE', 'MANAGE_SCHOOL_LOGINS']),
      }),
    ).toBe(false);
    expect(
      canEditPupilRecord({
        actorId: 9,
        ownerId: 7,
        assignment: op(['VIEW_CLASS_BOARD', 'MARK_ATTENDANCE']),
      }),
    ).toBe(false);
    expect(
      canEditPupilRecord({
        actorId: 9,
        ownerId: 7,
        assignment: { ...op(['ENROL_STUDENT']), isActive: false },
      }),
    ).toBe(false);
    expect(canEditPupilRecord({ actorId: null, ownerId: 7 })).toBe(false);
    // A global POS_MANAGER (every vendor) is not the office; the tenant owner is the owner.
    expect(
      canEditPupilRecord({
        actorId: 9,
        ownerId: 7,
        roles: ['POS_MANAGER'],
        assignment: null,
      }),
    ).toBe(false);
    expect(
      canEditPupilRecord({
        actorId: 9,
        ownerId: 7,
        tenantOwnerId: 9,
        assignment: null,
      }),
    ).toBe(true);
  });

  it('refuses in the school’s words', () => {
    expect(
      pupilRecordRefusal([
        'hotelGuestName',
        'schoolScholarshipRate',
        'scholarship',
      ]),
    ).toBe(
      "Only the school office can change a student's details (name, scholarship). Fees can still be charged and taken, and the parent's phone can be set from the logins desk.",
    );
  });

  describe('the identity fields — student number, National ID FAN, sex, birth', () => {
    const onFile = {
      ...stored,
      schoolNationalStudentNo: 'STU124796195',
      schoolNationalIdFan: '6304298217087136',
      schoolSex: 'F',
      schoolBirthDate: '2015-03-04',
      schoolBirthYear: 2015,
    };

    it('sees no change in the same values spelled another way', () => {
      expect(
        pupilRecordDelta(onFile, {
          ...onFile,
          schoolNationalStudentNo: ' stu 1247 96195 ',
          schoolNationalIdFan: '6304 2982-1708 7136',
          schoolSex: 'f',
          schoolBirthDate: '2015-03-04T00:00:00.000Z',
          schoolBirthYear: '2015',
        }),
      ).toEqual({ changed: [], filled: [], dropped: [] });
    });

    it('counts a different value as changed — the cashier is refused it', () => {
      expect(
        changedPupilFields(onFile, {
          ...onFile,
          schoolNationalStudentNo: 'STU999999999',
          schoolNationalIdFan: '1111222233334444',
          schoolSex: 'M',
          schoolBirthDate: '2015-03-05',
          schoolBirthYear: 2014,
        }),
      ).toEqual([
        'schoolNationalStudentNo',
        'schoolNationalIdFan',
        'schoolSex',
        'schoolBirthDate',
        'schoolBirthYear',
      ]);
      // Clearing one is a change too: only the office may.
      expect(
        changedPupilFields(onFile, { ...onFile, schoolNationalIdFan: null }),
      ).toEqual(['schoolNationalIdFan']);
    });

    it('tells a blank filled in and a field left out apart, as for every pupil field', () => {
      const { schoolSex, ...withoutSex } = onFile;
      expect(schoolSex).toBe('F');
      expect(
        pupilRecordDelta(
          { ...onFile, schoolNationalIdFan: '' },
          { ...withoutSex, schoolNationalIdFan: '6304298217087136' },
        ),
      ).toEqual({
        changed: [],
        filled: ['schoolNationalIdFan'],
        dropped: ['schoolSex'],
      });
      // A value with no digit in it is still something filled in, not nothing.
      expect(
        pupilRecordDelta(stored, { ...stored, schoolNationalIdFan: 'abcd' })
          .filled,
      ).toEqual(['schoolNationalIdFan']);
    });

    it('names them in the school’s words', () => {
      expect(
        pupilRecordRefusal([
          'schoolNationalStudentNo',
          'schoolNationalIdFan',
          'schoolSex',
          'schoolBirthDate',
          'schoolBirthYear',
        ]),
      ).toContain(
        '(national student number, National ID number, sex, date of birth)',
      );
    });
  });

  it('gives the logins desk the guardian phone and nothing else', () => {
    const {
      deltaBeyondScope,
      pupilEditScope,
    } = require('./school-pupil-record.policy');
    const op = (permissions: string[]) => ({
      isActive: true,
      role: 'OPERATOR',
      permissions,
    });
    expect(
      pupilEditScope({
        actorId: 9,
        ownerId: 7,
        assignment: op(['MANAGE_SCHOOL_LOGINS']),
      }),
    ).toBe('GUARDIAN_PHONE');
    expect(
      pupilEditScope({
        actorId: 9,
        ownerId: 7,
        assignment: op(['ENROL_STUDENT']),
      }),
    ).toBe('ALL');
    expect(
      pupilEditScope({
        actorId: 9,
        ownerId: 7,
        assignment: op(['POST_FEE_CHARGE']),
      }),
    ).toBe('NONE');
    const delta = {
      changed: ['hotelGuestPhone', 'hotelGuestName'],
      filled: ['hotelGuestPhone', 'schoolGuardianName'],
      dropped: ['hotelGuestPhone'],
    };
    expect(deltaBeyondScope(delta, 'GUARDIAN_PHONE')).toEqual({
      changed: ['hotelGuestName'],
      filled: ['schoolGuardianName'],
      dropped: ['hotelGuestPhone'],
    });
    expect(deltaBeyondScope(delta, 'ALL')).toEqual({
      changed: [],
      filled: [],
      dropped: [],
    });
    expect(deltaBeyondScope(delta, 'NONE')).toBe(delta);
  });
});
