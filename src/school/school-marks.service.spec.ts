import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  SchoolMarksService,
  applyMarkReport,
  marksOnlySnapshot,
  mergeMark,
  normalizeAcademicRecord,
} from './school-marks.service';
import {
  canFileMarkReports,
  canonicalSubject,
  sameSubjectSpelling,
} from './school-marks.policy';

/**
 * Marks, entered by name. The rule is the withdrawal's — owner, or a granted
 * account — plus a scope: an operator writes only what their timetable puts
 * them in front of. The merge is at the assessment level, so one sheet never
 * touches another, and a subject's total is the sum of its assessments.
 */
const RECORD = {
  version: 1,
  reports: [
    {
      term: '2019-S1',
      className: '3aad',
      position: '2nd',
      remark: 'Good',
      subjects: [
        {
          subject: 'Maths',
          outOf: 100,
          total: 30,
          assessments: [{ name: 'Mid-exam 1', score: 30 }],
        },
        {
          subject: 'Science',
          outOf: 100,
          total: 80,
          assessments: [
            { name: 'Mid-exam 1', score: 35 },
            { name: 'Final-exam 1', score: 45 },
          ],
        },
      ],
    },
  ],
};

describe('mergeMark', () => {
  const base = {
    term: '2019-S1',
    className: '3aad',
    outOf: 100,
    recordedAt: '2026-09-20T08:00:00.000Z',
    recordedBy: 'Cabdiqaadir',
  };

  it('adds an assessment to a subject and re-derives its total, touching nothing else', () => {
    const next = mergeMark(RECORD, {
      ...base,
      subject: 'maths',
      assessment: 'Final-exam 1',
      score: 50,
    });
    const maths = next.reports[0].subjects.find((s) => s.subject === 'Maths');
    expect(maths.assessments).toEqual([
      { name: 'Mid-exam 1', score: 30 },
      { name: 'Final-exam 1', score: 50, outOf: 100 },
    ]);
    expect(maths.total).toBe(80);
    // The imported Mid-exam 1 carries no out-of, so the subject keeps its own.
    expect(maths.outOf).toBe(100);
    expect(
      next.reports[0].subjects.find((s) => s.subject === 'Science').total,
    ).toBe(80);
    expect(next.reports[0].position).toBe('2nd');
    expect(next.reports[0].recordedBy).toBe('Cabdiqaadir');
  });

  it('replaces the same assessment rather than adding a second', () => {
    const next = mergeMark(RECORD, {
      ...base,
      subject: 'Maths',
      assessment: 'MID-EXAM 1',
      score: 35,
    });
    const maths = next.reports[0].subjects.find((s) => s.subject === 'Maths');
    // Stored under the canonical label, whatever case the sheet used.
    expect(maths.assessments).toEqual([
      { name: 'Mid-exam 1', score: 35, outOf: 100 },
    ]);
    expect(maths.total).toBe(35);
  });

  it('clears an assessment with null, and drops a subject left with nothing', () => {
    const next = mergeMark(RECORD, {
      ...base,
      subject: 'Maths',
      assessment: 'Mid-exam 1',
      score: null,
    });
    expect(next.reports[0].subjects.map((s) => s.subject)).toEqual(['Science']);
  });

  it('opens a term and a subject that did not exist, on an empty record', () => {
    const next = mergeMark(undefined, {
      ...base,
      term: '2019-S2',
      subject: 'Amharic',
      assessment: 'Mid-exam 2',
      score: 20,
    });
    expect(next.reports).toHaveLength(1);
    expect(next.reports[0]).toMatchObject({
      term: '2019-S2',
      className: '3aad',
      recordedBy: 'Cabdiqaadir',
    });
    expect(next.reports[0].subjects[0]).toMatchObject({
      subject: 'Amharic',
      total: 20,
      outOf: 100,
    });
  });

  it('folds "Mid 1" and "Mid-exam 1" into one assessment — the exam is not counted twice', () => {
    const next = mergeMark(RECORD, {
      ...base,
      subject: 'Maths',
      assessment: 'Mid 1',
      score: 28,
    });
    const maths = next.reports[0].subjects.find((s) => s.subject === 'Maths');
    expect(maths.assessments).toEqual([
      { name: 'Mid-exam 1', score: 28, outOf: 100 },
    ]);
    expect(maths.total).toBe(28);
  });

  it('keeps two headings written outside a–z apart, rather than folding them to nothing', () => {
    const a = mergeMark(undefined, {
      ...base,
      subject: 'Amharic',
      assessment: 'ፈተና 1',
      score: 10,
      outOf: 20,
    });
    const b = mergeMark(a, {
      ...base,
      subject: 'Amharic',
      assessment: 'ፈተና 2',
      score: 15,
      outOf: 20,
    });
    expect(b.reports[0].subjects[0].assessments).toHaveLength(2);
  });

  it('refuses Total — and its Somali spellings — as an assessment', () => {
    for (const assessment of ['Total', 'wadarta', 'Guud', 'Wadarta Guud']) {
      expect(() =>
        mergeMark(RECORD, { ...base, subject: 'Maths', assessment, score: 9 }),
      ).toThrow(BadRequestException);
    }
  });

  it("sums the subject's out-of from its assessments — 12/15 and 30/30 is 42 of 45, never 42 of 30", () => {
    const one = mergeMark(undefined, {
      ...base,
      subject: 'English',
      assessment: 'Mid-exam 1',
      outOf: 15,
      score: 12,
    });
    const two = mergeMark(one, {
      ...base,
      subject: 'English',
      assessment: 'Final-exam 1',
      outOf: 30,
      score: 30,
    });
    const english = two.reports[0].subjects[0];
    expect(english.total).toBe(42);
    expect(english.outOf).toBe(45);
    expect(english.assessments).toEqual([
      { name: 'Mid-exam 1', score: 12, outOf: 15 },
      { name: 'Final-exam 1', score: 30, outOf: 30 },
    ]);
  });

  it("never lays the sheet's out-of over a legacy subject whose assessments carry none", () => {
    const legacy = {
      reports: [
        {
          term: '2019-S1',
          subjects: [
            {
              subject: 'Maths',
              outOf: 100,
              total: 60,
              assessments: [{ name: 'Mid-exam 1', score: 60 }],
            },
          ],
        },
      ],
    };
    const next = mergeMark(legacy, {
      ...base,
      subject: 'Maths',
      assessment: 'Final-exam 1',
      outOf: 30,
      score: 25,
    });
    expect(next.reports[0].subjects[0]).toMatchObject({
      total: 85,
      outOf: 100,
    });
  });
});

describe('normalizeAcademicRecord', () => {
  it("keeps an assessment's own out-of, and drops a malformed one", () => {
    const out = normalizeAcademicRecord({
      reports: [
        {
          term: '2019-S1',
          subjects: [
            {
              subject: 'Maths',
              assessments: [
                { name: 'Mid-exam 1', score: 12, outOf: 15 },
                { name: 'Final-exam 1', score: 20, outOf: 'x' },
                { name: '', score: 3 },
              ],
            },
          ],
        },
      ],
    });
    expect(out.reports[0].subjects[0].assessments).toEqual([
      { name: 'Mid-exam 1', score: 12, outOf: 15 },
      { name: 'Final-exam 1', score: 20 },
    ]);
  });
});

function makeService({
  ownerId = 1863,
  assignment = null as any,
  carts = [] as any[],
  mine = { employee: null, slots: [] } as any,
  homerooms = { employee: null, items: [] } as any,
  // The school's weekly timetable: the subjects each class HAS, which a
  // teacher picks from (owner 2026-11-29: select only, never type one).
  week = {
    slots: ['3aad', '4aad'].flatMap((classCode) =>
      ['Maths', 'English', 'Art', 'Science'].map((subject) => ({
        classCode,
        subject,
      })),
    ),
  } as any,
  examSittings = [] as any[],
  // Reopen requests, held in memory.
  requests = [] as any[],
} = {}) {
  // What reached the database: one entry per snapshot-only UPDATE, and the
  // options every locked read was made with.
  const saved: any[] = [];
  const reads: any[] = [];
  const matches = (row: any, where: any) =>
    Object.entries(where).every(([k, v]) => row[k] === v);
  const em: any = {
    find: async (entity: any, opts: any) => {
      if (entity?.name === 'SchoolMarksReopenRequest') {
        return requests.filter((r) => matches(r, opts.where));
      }
      reads.push(opts);
      const ids = (opts.where.id._value ?? opts.where.id.value ?? []).map(
        Number,
      );
      return carts
        .filter(
          (c) =>
            ids.includes(Number(c.id)) && c.branchId === opts.where.branchId,
        )
        .sort((a, b) => Number(a.id) - Number(b.id));
    },
    update: async (entity: any, criteria: any, partial: any) => {
      if (entity?.name === 'SchoolMarksReopenRequest') {
        Object.assign(
          requests.find((r) => r.id === criteria.id),
          partial,
        );
        return { affected: 1 };
      }
      saved.push({ id: criteria.id, ...partial });
      return { affected: 1 };
    },
    // The publish route reads the class's roll by class code, locked.
    createQueryBuilder: () => {
      const q: any = { cls: '', locked: false };
      q.where = () => q;
      q.andWhere = (_sql: string, params: any) => {
        if (params?.cls !== undefined) q.cls = params.cls;
        return q;
      };
      q.orderBy = () => q;
      q.setLock = (mode: string) => {
        reads.push({ lock: { mode } });
        return q;
      };
      q.getMany = async () =>
        carts.filter(
          (c) =>
            String(c.cartSnapshot?.hotelRoomNumber ?? '').toLowerCase() ===
            q.cls,
        );
      return q;
    },
  };
  const cartsRepo: any = {
    manager: { transaction: async (fn: any) => fn(em) },
    // The approvals board reads without a lock, off the repository.
    createQueryBuilder: () => {
      const q: any = { cls: null };
      q.select = () => q;
      q.where = () => q;
      q.andWhere = (_sql: string, params: any) => {
        if (params?.cls !== undefined) q.cls = params.cls;
        return q;
      };
      q.orderBy = () => q;
      q.getMany = async () =>
        carts.filter(
          (c) =>
            q.cls === null ||
            String(c.cartSnapshot?.hotelRoomNumber ?? '').toLowerCase() ===
              q.cls,
        );
      return q;
    },
    // A whole-entity save would write back total, status and metadata from
    // the copy read — the marks routes must never use it.
    save: async () => {
      throw new Error('save(entity) used on a marks write');
    },
  };
  const branches: any = { findOne: async () => ({ id: 128, ownerId }) };
  const assignments: any = { findOne: async () => assignment };
  const timetable: any = { mine: async () => mine, get: async () => week };
  const exams: any = {
    publishedFor: async (_b: number, cls: string) => [
      {
        sittings: examSittings.filter(
          (x) =>
            String(x.classCode).toLowerCase() === String(cls).toLowerCase(),
        ),
      },
    ],
  };
  const svc = new SchoolMarksService(
    cartsRepo,
    branches,
    assignments,
    timetable,
    { mine: async () => homerooms } as any,
    exams,
    {
      findOne: async ({ where }: any) =>
        requests.find((r) => matches(r, where)) ?? null,
      find: async ({ where, take }: any) =>
        requests.filter((r) => matches(r, where)).slice(0, take ?? undefined),
      create: (row: any) => ({ ...row }),
      save: async (row: any) => {
        if (!row.id) {
          row.id = requests.length + 1;
          row.createdAt = new Date('2026-11-29T09:00:00Z');
          requests.push(row);
        }
        return row;
      },
    } as any,
  );
  return { svc, saved, reads, requests };
}

const pupil = (id: number, cls = '3aad') => ({
  id,
  branchId: 128,
  status: 'SUSPENDED',
  total: 2500,
  metadata: { partialPaidAmount: 500 },
  cartSnapshot: {
    serviceFormat: 'SCHOOL',
    hotelRoomNumber: cls,
    hotelGuestName: `P${id}`,
    cartLines: [],
  },
});

const SHEET = {
  branchId: 128,
  term: '2019-S1',
  subject: 'Maths',
  assessment: 'Mid-exam 1',
  outOf: 100,
  entries: [{ folioId: 1, score: 40 }],
};

describe('SchoolMarksService.save — who may, and for what', () => {
  it('lets the owner enter any subject in any class', async () => {
    const { svc, saved } = makeService({ carts: [pupil(1)] });
    const out = await svc.save(SHEET, { id: 1863, email: 'owner@x' });
    expect(out).toMatchObject({ saved: 1, subject: 'Maths' });
    expect(
      saved[0].cartSnapshot.schoolAcademicRecord.reports[0].subjects[0],
    ).toMatchObject({ subject: 'Maths', total: 40 });
    // Money and lines survive the write.
    expect(saved[0].cartSnapshot.hotelGuestName).toBe('P1');
  });

  /* SMAQ, 2026-11-28: the platform's super-admin acting as the owner was
     refused re-filing a paper from the approvals board — an account that is
     not the owner's id and holds no assignment. */
  it('lets the platform’s super-admin file a sheet as the owner does', async () => {
    const { svc, saved } = makeService({ carts: [pupil(1)] });
    const out = await svc.save(SHEET, { id: 7, roles: ['SUPER_ADMIN'] });
    // A term it OPENS is a draft, as the owner's is (review 2026-11-29).
    expect(out).toMatchObject({ saved: 1, draft: true });
    expect(saved[0].cartSnapshot.schoolAcademicRecord.reports[0].draft).toBe(
      true,
    );
    // No other stranger: the same account without the role is refused.
    await expect(svc.save(SHEET, { id: 7 })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('refuses a manager who was not named — a mark is not a rank’s to rewrite', async () => {
    const { svc } = makeService({
      carts: [pupil(1)],
      assignment: {
        role: 'MANAGER',
        isActive: true,
        capabilities: ['MANAGE_BRANCH_STAFF'],
      },
    });
    await expect(svc.save(SHEET, { id: 2379 })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('lets a named teacher write the subject their timetable puts them in front of', async () => {
    const { svc, saved } = makeService({
      carts: [pupil(1)],
      assignment: {
        role: 'OPERATOR',
        isActive: true,
        capabilities: ['ENTER_MARKS'],
      },
      mine: {
        employee: { id: 27, fullName: 'Cabdiqaadir' },
        slots: [{ classCode: '3AAD', subject: 'maths' }],
      },
    });
    await svc.save(SHEET, { id: 2465, email: 't@x' });
    expect(
      saved[0].cartSnapshot.schoolAcademicRecord.reports[0].recordedBy,
    ).toBe('Cabdiqaadir');
  });

  /* Owner 2026-11-28: the sheet files under the class's Mid-exam 1 name;
     the timetable may spell the same subject its own way. */
  it("reads the timetable's spelling of a subject as the class's own — Math is Maths, Science is not", async () => {
    const teacher = (subject: string) =>
      makeService({
        carts: [pupil(1)],
        assignment: {
          role: 'OPERATOR',
          isActive: true,
          capabilities: ['ENTER_MARKS'],
        },
        mine: {
          employee: { id: 27, fullName: 'Cabdiqaadir' },
          slots: [{ classCode: '3aad', subject }],
        },
      });
    for (const spelling of ['Math', 'Mathematics', 'MATHS.']) {
      const { svc, saved } = teacher(spelling);
      await svc.save(SHEET, { id: 2465 });
      expect(
        saved[0].cartSnapshot.schoolAcademicRecord.reports[0].subjects[0]
          .subject,
      ).toBe('Maths');
    }
    const { svc } = teacher('Mat');
    await expect(svc.save(SHEET, { id: 2465 })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('holds a named teacher to their timetable — not another class, not another subject', async () => {
    const { svc } = makeService({
      carts: [pupil(1, '7th')],
      assignment: {
        role: 'OPERATOR',
        isActive: true,
        capabilities: ['ENTER_MARKS'],
      },
      mine: {
        employee: { id: 27, fullName: 'Cabdiqaadir' },
        slots: [{ classCode: '3aad', subject: 'Maths' }],
      },
    });
    await expect(svc.save(SHEET, { id: 2465 })).rejects.toThrow(
      /7th for Maths/,
    );
    const { svc: svc2 } = makeService({
      carts: [pupil(1)],
      assignment: {
        role: 'OPERATOR',
        isActive: true,
        capabilities: ['ENTER_MARKS'],
      },
      mine: {
        employee: { id: 27, fullName: 'Cabdiqaadir' },
        slots: [{ classCode: '3aad', subject: 'Science' }],
      },
    });
    await expect(svc2.save(SHEET, { id: 2465 })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('refuses a teacher without the grant, however many permissions they hold', async () => {
    const { svc } = makeService({
      carts: [pupil(1)],
      assignment: { role: 'OPERATOR', isActive: true, capabilities: [] },
    });
    await expect(svc.save(SHEET, { id: 2465 })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('names a folio that is not on the branch', async () => {
    const { svc } = makeService({ carts: [] });
    await expect(svc.save(SHEET, { id: 1863 })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it("refuses a score above the sheet's out-of by name, before any folio is written", async () => {
    const { svc, saved } = makeService({
      carts: [pupil(1), pupil(2)],
    });
    await expect(
      svc.save(
        {
          ...SHEET,
          outOf: 30,
          entries: [
            { folioId: 1, score: 25 },
            { folioId: 2, score: 87 },
          ],
        },
        { id: 1863 },
      ),
    ).rejects.toThrow(/above 30/);
    expect(saved).toHaveLength(0);
  });
});

describe('SchoolMarksService.save — one transaction, the rows locked, the snapshot alone written', () => {
  it('locks the folios in id order and writes ONLY the snapshot column', async () => {
    const { svc, saved, reads } = makeService({
      carts: [pupil(2), pupil(1)],
    });
    await svc.save(
      {
        ...SHEET,
        entries: [
          { folioId: 2, score: 30 },
          { folioId: 1, score: 40 },
        ],
      },
      { id: 1863 },
    );
    expect(reads[0].lock).toEqual({ mode: 'pessimistic_write' });
    expect(reads[0].order).toEqual({ id: 'ASC' });
    expect(saved.map((w) => w.id)).toEqual([1, 2]);
    // Nothing but the snapshot: no total, no status, no metadata.
    for (const write of saved) {
      expect(Object.keys(write).sort()).toEqual(['cartSnapshot', 'id']);
    }
  });

  it('refuses a folio no longer on the roll by name, writing nothing', async () => {
    const gone = { ...pupil(2), status: 'DISCARDED' };
    const { svc, saved } = makeService({ carts: [pupil(1), gone] });
    await expect(
      svc.save(
        {
          ...SHEET,
          entries: [
            { folioId: 1, score: 40 },
            { folioId: 2, score: 30 },
          ],
        },
        { id: 1863 },
      ),
    ).rejects.toThrow(/P2 \(folio 2\) is no longer on the roll/);
    expect(saved).toHaveLength(0);
  });

  it('stores the canonical assessment name and refuses Total before reading a row', async () => {
    const { svc, saved, reads } = makeService({ carts: [pupil(1)] });
    const out = await svc.save(
      {
        ...SHEET,
        assessment: 'mid 1',
        outOf: 20,
        entries: [{ folioId: 1, score: 15 }],
      },
      { id: 1863 },
    );
    expect(out.assessment).toBe('Mid-exam 1');
    const subject =
      saved[0].cartSnapshot.schoolAcademicRecord.reports[0].subjects[0];
    expect(subject.assessments).toEqual([
      { name: 'Mid-exam 1', score: 15, outOf: 20 },
    ]);
    expect(subject.outOf).toBe(20);
    await expect(
      svc.save({ ...SHEET, assessment: 'Wadarta' }, { id: 1863 }),
    ).rejects.toThrow(/Total is the sum/);
    expect(reads).toHaveLength(1);
  });
});

describe('canFileMarkReports — whole reports are the owner’s or a named manager’s', () => {
  const base = { actorId: 2379, ownerId: 1863 };
  it('lets the owner and the platform super-admin', () => {
    expect(canFileMarkReports({ actorId: 1863, ownerId: 1863 })).toBe(true);
    expect(
      canFileMarkReports({ ...base, roles: ['SUPER_ADMIN'], assignment: null }),
    ).toBe(true);
  });
  it('lets a manager holding ENTER_MARKS, and nobody else on staff', () => {
    expect(
      canFileMarkReports({
        ...base,
        assignment: {
          role: 'MANAGER',
          isActive: true,
          capabilities: ['ENTER_MARKS'],
        },
      }),
    ).toBe(true);
    // A manager by rank alone.
    expect(
      canFileMarkReports({
        ...base,
        assignment: { role: 'MANAGER', isActive: true, capabilities: [] },
      }),
    ).toBe(false);
    // A teacher granted ENTER_MARKS enters sheets, not reports.
    expect(
      canFileMarkReports({
        ...base,
        assignment: {
          role: 'OPERATOR',
          isActive: true,
          capabilities: ['ENTER_MARKS'],
        },
      }),
    ).toBe(false);
    // A platform ADMIN is not the school.
    expect(canFileMarkReports({ ...base, roles: ['ADMIN'] })).toBe(false);
  });
});

describe('applyMarkReport — the office’s per-subject merge', () => {
  const stamp = { className: '3aad', recordedAt: 'T', recordedBy: 'Office' };

  it('replaces the named subject in place and leaves every other subject alone', () => {
    const next = applyMarkReport(
      RECORD,
      {
        folioId: 1,
        term: '2019-S1',
        subjects: [
          {
            subject: 'maths',
            assessments: [
              { name: 'Mid 1', score: 12, outOf: 15 },
              { name: 'Final-exam 1', score: 25, outOf: 30 },
            ],
          },
        ],
      },
      stamp,
    );
    const [maths, science] = next.reports[0].subjects;
    expect(maths).toEqual({
      subject: 'maths',
      total: 37,
      outOf: 45,
      assessments: [
        { name: 'Mid-exam 1', score: 12, outOf: 15 },
        { name: 'Final-exam 1', score: 25, outOf: 30 },
      ],
    });
    expect(science).toMatchObject({ subject: 'Science', total: 80 });
    expect(next.reports[0]).toMatchObject({
      position: '2nd',
      remark: 'Good',
      recordedBy: 'Office',
    });
  });

  it('takes a given total and out-of as given, and defaults the out-of to 100 when assessments do not say', () => {
    const next = applyMarkReport(
      undefined,
      {
        folioId: 1,
        term: '2019-S2',
        subjects: [
          { subject: 'Arabic', total: 71 },
          { subject: 'Somali', total: 40, outOf: 50 },
          { subject: 'Art', assessments: [{ name: 'Project', score: 9 }] },
        ],
      },
      stamp,
    );
    const bySubject = Object.fromEntries(
      next.reports[0].subjects.map((s) => [s.subject, s]),
    );
    expect(bySubject.Arabic).toMatchObject({ total: 71, outOf: 100 });
    // Filed under the school's own name ("Use Soomaali only").
    expect(bySubject.Soomaali).toMatchObject({ total: 40, outOf: 50 });
    expect(bySubject.Art).toMatchObject({ total: 9, outOf: 100 });
    expect(next.reports[0].className).toBe('3aad');
  });

  it('drops removed subjects before placing the given ones — a re-cased subject survives', () => {
    const next = applyMarkReport(
      RECORD,
      {
        folioId: 1,
        term: '2019-S1',
        removeSubjects: ['maths', 'SCIENCE'],
        subjects: [{ subject: 'Maths', total: 55 }],
      },
      stamp,
    );
    expect(next.reports[0].subjects.map((s) => s.subject)).toEqual(['Maths']);
  });

  it('sets position and remark only when sent, clears them with null, and removes a term left empty', () => {
    const kept = applyMarkReport(
      RECORD,
      { folioId: 1, term: '2019-S1', position: null },
      stamp,
    );
    expect(kept.reports[0].position).toBe('');
    expect(kept.reports[0].remark).toBe('Good');
    const emptied = applyMarkReport(
      RECORD,
      {
        folioId: 1,
        term: '2019-S1',
        removeSubjects: ['Maths', 'Science'],
        position: null,
        remark: null,
      },
      stamp,
    );
    expect(emptied.reports).toEqual([]);
  });

  it('drops a whole term on removeTerm, and sorts the terms newest first', () => {
    const two = applyMarkReport(
      RECORD,
      {
        folioId: 1,
        term: '2020-S1',
        subjects: [{ subject: 'Maths', total: 1 }],
      },
      stamp,
    );
    expect(two.reports.map((r) => r.term)).toEqual(['2020-S1', '2019-S1']);
    const one = applyMarkReport(
      two,
      { folioId: 1, term: '2019-S1', removeTerm: true },
      stamp,
    );
    expect(one.reports.map((r) => r.term)).toEqual(['2020-S1']);
  });

  it('refuses Total keyed as an assessment', () => {
    expect(() =>
      applyMarkReport(
        RECORD,
        {
          folioId: 1,
          term: '2019-S1',
          subjects: [
            { subject: 'Maths', assessments: [{ name: 'TOTAL', score: 80 }] },
          ],
        },
        stamp,
      ),
    ).toThrow(/Total is the sum/);
  });
});

describe('SchoolMarksService.saveReports', () => {
  const ENTRY = {
    folioId: 1,
    term: '2019-S1',
    subjects: [{ subject: 'Maths', total: 70 }],
  };

  it('files a whole report for the owner, snapshot only, and answers each pupil’s record', async () => {
    const { svc, saved, reads } = makeService({
      carts: [pupil(1)],
      mine: { employee: { id: 4, fullName: 'Hibo Office' }, slots: [] },
    });
    const out = await svc.saveReports(
      {
        branchId: 128,
        entries: [ENTRY, { folioId: 1, term: '2019-S1', remark: 'Well done' }],
      },
      { id: 1863, email: 'owner@x' },
    );
    expect(reads[0].lock).toEqual({ mode: 'pessimistic_write' });
    expect(out.saved).toBe(1);
    expect(out.items[0].folioId).toBe(1);
    const report = out.items[0].schoolAcademicRecord.reports[0];
    expect(report).toMatchObject({
      term: '2019-S1',
      className: '3aad',
      remark: 'Well done',
      recordedBy: 'Hibo Office',
    });
    expect(report.subjects).toEqual([
      { subject: 'Maths', total: 70, outOf: 100, assessments: [] },
    ]);
    expect(Object.keys(saved[0]).sort()).toEqual(['cartSnapshot', 'id']);
    // The rest of the snapshot is the row's own.
    expect(saved[0].cartSnapshot.hotelGuestName).toBe('P1');
  });

  it('refuses a teacher holding ENTER_MARKS — a sheet is theirs, a report is not', async () => {
    const { svc, saved } = makeService({
      carts: [pupil(1)],
      assignment: {
        role: 'OPERATOR',
        isActive: true,
        capabilities: ['ENTER_MARKS'],
      },
    });
    await expect(
      svc.saveReports({ branchId: 128, entries: [ENTRY] }, { id: 2465 }),
    ).rejects.toThrow(/Whole reports are filed by the school's owner/);
    expect(saved).toHaveLength(0);
  });

  it('lets a super-admin and a named manager, and names a folio that is not a pupil here', async () => {
    const admin = makeService({ carts: [pupil(1)] });
    await admin.svc.saveReports(
      { branchId: 128, entries: [ENTRY] },
      { id: 5, email: 'root@x', roles: ['SUPER_ADMIN'] },
    );
    expect(admin.saved).toHaveLength(1);
    const manager = makeService({
      carts: [],
      assignment: {
        role: 'MANAGER',
        isActive: true,
        capabilities: ['ENTER_MARKS'],
      },
    });
    await expect(
      manager.svc.saveReports({ branchId: 128, entries: [ENTRY] }, { id: 9 }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('writes nothing when any entry of the batch is refused', async () => {
    const { svc, saved } = makeService({ carts: [pupil(1), pupil(2)] });
    await expect(
      svc.saveReports(
        {
          branchId: 128,
          entries: [
            ENTRY,
            {
              folioId: 2,
              term: '2019-S1',
              subjects: [
                { subject: 'Maths', assessments: [{ name: 'Guud', score: 1 }] },
              ],
            },
          ],
        },
        { id: 1863 },
      ),
    ).rejects.toThrow(/Total is the sum/);
    expect(saved).toHaveLength(0);
  });
});

describe('home-room marks — entered as a draft, published by the office', () => {
  // No capability: the registry naming them home-room teacher is the grant.
  const HOMEROOM = { role: 'OPERATOR', isActive: true, capabilities: [] };
  const mine3 = {
    employee: { id: 27, fullName: 'Nimo' },
    items: [{ code: '3aad' }],
  };
  const withReport = (id: number, report: any, cls = '3aad') => {
    const p: any = pupil(id, cls);
    p.cartSnapshot.schoolAcademicRecord = { version: 1, reports: [report] };
    return p;
  };
  const report = (over: any = {}) => ({
    term: '2019-S1',
    className: '3aad',
    subjects: [
      {
        subject: 'Maths',
        total: 40,
        outOf: 100,
        assessments: [{ name: 'Mid-exam 1', score: 40 }],
      },
    ],
    ...over,
  });

  it('lets the home-room teacher enter ANY subject of their own class, as a draft', async () => {
    const { svc, saved } = makeService({
      carts: [pupil(1)],
      assignment: HOMEROOM,
      homerooms: mine3,
      // The timetable does not put them in front of Maths — it does not matter.
      mine: { employee: { id: 27, fullName: 'Nimo' }, slots: [] },
    });
    const res = await svc.save(SHEET, { id: 2465, email: 't@x' });
    expect(res).toMatchObject({ saved: 1, draft: true });
    const r = saved[0].cartSnapshot.schoolAcademicRecord.reports[0];
    expect(r).toMatchObject({
      term: '2019-S1',
      draft: true,
      recordedBy: 'Nimo',
    });
  });

  it('refuses another class, and a teacher no class names', async () => {
    const other = makeService({
      carts: [pupil(1, '4aad')],
      assignment: HOMEROOM,
      homerooms: mine3,
    });
    await expect(other.svc.save(SHEET, { id: 2465 })).rejects.toThrow(
      /4aad is not your home room/,
    );
    expect(other.saved).toHaveLength(0);
    const none = makeService({ carts: [pupil(1)], assignment: HOMEROOM });
    await expect(none.svc.save(SHEET, { id: 2465 })).rejects.toThrow(
      /a class's home-room teacher, or a staff account/,
    );
  });

  it('keeps a draft a draft on the next sheet, and closes a published term to the teacher', async () => {
    const draft = makeService({
      carts: [withReport(1, report({ draft: true }))],
      assignment: HOMEROOM,
      homerooms: mine3,
    });
    await draft.svc.save({ ...SHEET, subject: 'English' }, { id: 2465 });
    const r = draft.saved[0].cartSnapshot.schoolAcademicRecord.reports[0];
    expect(r.draft).toBe(true);
    expect(r.subjects.map((x: any) => x.subject)).toEqual(['Maths', 'English']);

    const published = makeService({
      carts: [withReport(1, report())],
      assignment: HOMEROOM,
      homerooms: mine3,
    });
    await expect(published.svc.save(SHEET, { id: 2465 })).rejects.toThrow(
      /2019-S1 is already published for 3aad/,
    );
    expect(published.saved).toHaveLength(0);
  });

  it('a teacher holding ENTER_MARKS enters a draft too — their subjects, plus any subject of their own home room', async () => {
    const TEACHER = {
      role: 'OPERATOR',
      isActive: true,
      capabilities: ['ENTER_MARKS'],
    };
    const mine = {
      employee: { id: 27, fullName: 'Nimo' },
      slots: [{ classCode: '4aad', subject: 'Maths' }],
    };
    const taught = makeService({
      carts: [pupil(1, '4aad')],
      assignment: TEACHER,
      mine,
      homerooms: mine3,
    });
    await expect(taught.svc.save(SHEET, { id: 2465 })).resolves.toMatchObject({
      draft: true,
    });
    const home = makeService({
      carts: [pupil(1)],
      assignment: TEACHER,
      mine,
      homerooms: mine3,
    });
    await home.svc.save({ ...SHEET, subject: 'Art' }, { id: 2465 });
    expect(
      home.saved[0].cartSnapshot.schoolAcademicRecord.reports[0].draft,
    ).toBe(true);
    const neither = makeService({
      carts: [pupil(1, '4aad')],
      assignment: TEACHER,
      mine,
      homerooms: mine3,
    });
    await expect(
      neither.svc.save({ ...SHEET, subject: 'Art' }, { id: 2465 }),
    ).rejects.toThrow(/not your home room/);
    const published = makeService({
      carts: [withReport(1, report(), '4aad')],
      assignment: TEACHER,
      mine,
    });
    await expect(published.svc.save(SHEET, { id: 2465 })).rejects.toThrow(
      /already published for 4aad/,
    );
  });

  /* SMAQ 3aad, 2026-11-28: re-filing a class's Mid-exam from out of 100 to
     out of 20 signed every report "Entered by suuqsapp" — and never
     published anything: a re-file keeps a draft a draft. */
  it('keeps the teacher as the one who entered a mark the office only re-files, and keeps it a draft', async () => {
    const teacherDraft = report({
      draft: true,
      recordedBy: 'Cabdirisaaq Faarax Cabdi',
      recordedAt: '2026-11-27T08:00:00.000Z',
    });
    const refiled = makeService({ carts: [withReport(1, teacherDraft)] });
    await refiled.svc.save(
      { ...SHEET, outOf: 40, entries: [{ folioId: 1, score: 40 }] },
      { id: 7, email: 'suuqsapp@x', roles: ['SUPER_ADMIN'] },
    );
    const kept = refiled.saved[0].cartSnapshot.schoolAcademicRecord.reports[0];
    expect(kept).toMatchObject({
      draft: true,
      recordedBy: 'Cabdirisaaq Faarax Cabdi',
      recordedAt: '2026-11-27T08:00:00.000Z',
    });
    expect(kept.publishedBy).toBeUndefined();
    expect(kept.subjects[0].assessments[0]).toMatchObject({
      score: 40,
      outOf: 40,
    });
    // A changed score is a new entry, and is signed by whoever changed it.
    const changed = makeService({ carts: [withReport(1, teacherDraft)] });
    await changed.svc.save(
      { ...SHEET, entries: [{ folioId: 1, score: 35 }] },
      { id: 1863, email: 'owner@x' },
    );
    expect(
      changed.saved[0].cartSnapshot.schoolAcademicRecord.reports[0].recordedBy,
    ).not.toBe('Cabdirisaaq Faarax Cabdi');
  });

  /* Review 2026-11-29: the office going first opened the term published —
     families saw one subject of a report card, and every teacher of the
     class was locked out of the term. A term the office opens is a draft;
     its corrections to a term already out stay published. */
  it('the owner opens a term as a draft, corrects a published one as published, and a draft they touch stays a draft', async () => {
    const owner = makeService({ carts: [pupil(1)] });
    const res = await owner.svc.save(SHEET, { id: 1863 });
    expect(res.draft).toBe(true);
    expect(
      owner.saved[0].cartSnapshot.schoolAcademicRecord.reports[0].draft,
    ).toBe(true);
    // The home-room teacher can still enter the rest of the class's term.
    const after = makeService({
      carts: [
        withReport(
          1,
          owner.saved[0].cartSnapshot.schoolAcademicRecord.reports[0],
        ),
      ],
      assignment: HOMEROOM,
      homerooms: mine3,
    });
    await expect(
      after.svc.save({ ...SHEET, subject: 'English' }, { id: 2465 }),
    ).resolves.toMatchObject({ draft: true });

    // The class's term already out: a correction, and a new pupil joining
    // it, are published with it — one class is never half draft.
    const out = makeService({ carts: [withReport(1, report()), pupil(2)] });
    const res2 = await out.svc.save(
      {
        ...SHEET,
        entries: [
          { folioId: 1, score: 45 },
          { folioId: 2, score: 30 },
        ],
      },
      { id: 1863 },
    );
    expect(res2.draft).toBe(false);
    for (const w of out.saved) {
      expect(
        w.cartSnapshot.schoolAcademicRecord.reports[0].draft,
      ).toBeUndefined();
    }
    const onDraft = makeService({
      carts: [withReport(1, report({ draft: true }))],
    });
    await onDraft.svc.save(SHEET, { id: 1863 });
    expect(
      onDraft.saved[0].cartSnapshot.schoolAcademicRecord.reports[0].draft,
    ).toBe(true);
  });

  /* Review 2026-11-29: "Check every class's out-of" on the approvals board
     re-files papers through the sheet route, and a manager — who approves by
     rank — was refused it unless also granted ENTER_MARKS. */
  it('lets an approving manager re-file a paper (scores unchanged), and nothing else', async () => {
    const MANAGER = { role: 'MANAGER', isActive: true, capabilities: [] };
    const refile = makeService({
      carts: [withReport(1, report())],
      assignment: MANAGER,
    });
    await expect(
      refile.svc.save(
        { ...SHEET, outOf: 40, entries: [{ folioId: 1, score: 40 }] },
        { id: 2379 },
      ),
    ).resolves.toMatchObject({ saved: 1, draft: false });
    const r = refile.saved[0].cartSnapshot.schoolAcademicRecord.reports[0];
    expect(r.draft).toBeUndefined();
    expect(r.subjects[0].assessments[0]).toMatchObject({
      score: 40,
      outOf: 40,
    });

    // A changed score is an entry, which is not theirs.
    const changed = makeService({
      carts: [withReport(1, report())],
      assignment: MANAGER,
    });
    await expect(
      changed.svc.save(
        { ...SHEET, entries: [{ folioId: 1, score: 35 }] },
        { id: 2379 },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(changed.saved).toHaveLength(0);
    // Nor is a teacher's re-file: they do not approve.
    const teacher = makeService({
      carts: [withReport(1, report(), '4aad')],
      assignment: HOMEROOM,
      homerooms: mine3,
    });
    await expect(
      teacher.svc.save(
        { ...SHEET, outOf: 40, entries: [{ folioId: 1, score: 40 }] },
        { id: 2465 },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('publishes a class’s term for the owner, and reopens it', async () => {
    const carts = [
      withReport(1, report({ draft: true })),
      withReport(2, report()), // already published — left alone
      withReport(3, report({ draft: true }), '4aad'), // another class
      pupil(4), // no marks this term
    ];
    const { svc, saved } = makeService({ carts });
    const out = await svc.publish(
      { branchId: 128, classCode: '3AAD', term: '2019-S1' },
      { id: 1863, email: 'owner@x' },
    );
    expect(out).toMatchObject({ published: true, changed: 1, pupils: 2 });
    expect(saved.map((w) => w.id)).toEqual([1]);
    const r = saved[0].cartSnapshot.schoolAcademicRecord.reports[0];
    expect(r.draft).toBeUndefined();
    expect(r.publishedAt).toBeTruthy();
    // The money on the row is not this route's: the snapshot column alone.
    expect(Object.keys(saved[0]).sort()).toEqual(['cartSnapshot', 'id']);

    const back = makeService({
      carts: [withReport(1, report({ publishedAt: 'x', publishedBy: 'y' }))],
    });
    const reopened = await back.svc.publish(
      { branchId: 128, classCode: '3aad', term: '2019-S1', publish: false },
      { id: 1863 },
    );
    expect(reopened).toMatchObject({ published: false, changed: 1 });
    const again = back.saved[0].cartSnapshot.schoolAcademicRecord.reports[0];
    expect(again.draft).toBe(true);
    expect(again.publishedAt).toBeUndefined();
  });

  it('reads the approvals board for whoever approves: drafts first, and one class’s roll on request', async () => {
    const carts = [
      withReport(
        1,
        report({
          draft: true,
          recordedBy: 'Nimo',
          recordedAt: '2026-11-20T08:00:00.000Z',
        }),
      ),
      withReport(
        2,
        report({
          draft: true,
          recordedBy: 'Nimo',
          recordedAt: '2026-11-21T08:00:00.000Z',
        }),
      ),
      withReport(
        3,
        report({
          publishedAt: '2026-11-19T08:00:00.000Z',
          publishedBy: 'Hibo',
        }),
        '2aad',
      ),
      withReport(5, report({ subjects: [] }), '2aad'), // an empty report is nobody's result
      pupil(4), // no marks
    ];
    const { svc, saved } = makeService({ carts });
    const board = await svc.publication({ branchId: 128 }, { id: 1863 });
    expect(board.waiting).toBe(1);
    expect(board.items).toEqual([
      expect.objectContaining({
        classCode: '3aad',
        term: '2019-S1',
        draft: 2,
        published: 0,
        recordedBy: ['Nimo'],
        lastRecordedAt: '2026-11-21T08:00:00.000Z',
      }),
      expect.objectContaining({
        classCode: '2aad',
        term: '2019-S1',
        draft: 0,
        published: 1,
        publishedBy: 'Hibo',
      }),
    ]);
    expect(board).not.toHaveProperty('folios');
    const one = await svc.publication(
      { branchId: 128, classCode: '3AAD' },
      { id: 1863 },
    );
    expect(one.folios?.map((f: any) => f.id)).toEqual([1, 2, 4]);
    expect(one.items).toHaveLength(1);
    expect(saved).toHaveLength(0);
    // A teacher — home room or not — does not read it.
    const asTeacher = makeService({
      carts,
      assignment: HOMEROOM,
      homerooms: mine3,
    });
    await expect(
      asTeacher.svc.publication({ branchId: 128 }, { id: 2465 }),
    ).rejects.toThrow(/approved and published by/);
  });

  it('refuses a teacher, whatever they hold; lets any manager — the director — approve', async () => {
    for (const assignment of [
      HOMEROOM,
      { role: 'OPERATOR', isActive: true, capabilities: ['ENTER_MARKS'] },
      { role: 'MANAGER', isActive: false, capabilities: [] },
    ]) {
      const { svc, saved } = makeService({
        carts: [withReport(1, report({ draft: true }))],
        assignment,
      });
      await expect(
        svc.publish(
          { branchId: 128, classCode: '3aad', term: '2019-S1' },
          { id: 9 },
        ),
      ).rejects.toThrow(/approved and published by/);
      expect(saved).toHaveLength(0);
    }
    const director = makeService({
      carts: [withReport(1, report({ draft: true }))],
      assignment: { role: 'MANAGER', isActive: true, capabilities: [] },
    });
    await expect(
      director.svc.publish(
        { branchId: 128, classCode: '3aad', term: '2019-S1' },
        { id: 9 },
      ),
    ).resolves.toMatchObject({ changed: 1 });
  });
});

describe('who approves — the platform’s staff and the business owner too', () => {
  const { canPublishMarks } = jest.requireActual('./school-marks.policy');
  it('lets a platform ADMIN approve, as on the other heads’ desks', () => {
    expect(
      canPublishMarks({
        actorId: 9,
        ownerId: 1,
        roles: ['ADMIN'],
        assignment: null,
      }),
    ).toBe(true);
    expect(
      canPublishMarks({
        actorId: 9,
        ownerId: 1,
        roles: ['POS_MANAGER'],
        assignment: null,
      }),
    ).toBe(false);
  });
});

describe('sameSubjectSpelling — one subject, not a neighbour', () => {
  it('reads Math, Maths and Mathematics as one, and Social as Social Studies', () => {
    expect(sameSubjectSpelling('Math', 'Mathematics')).toBe(true);
    expect(sameSubjectSpelling('MATHS', 'Mathematics')).toBe(true);
    expect(sameSubjectSpelling('maths.', 'Math')).toBe(true);
    expect(sameSubjectSpelling('Social', 'Social Studies')).toBe(true);
  });

  /* Review 2026-11-29: the dropped plural made "Physics" the start of
     "Physical Education", so a Physics teacher could write PE's marks. */
  it('does not read Physics as Physical Education', () => {
    expect(sameSubjectSpelling('Physics', 'Physical Education')).toBe(false);
    expect(sameSubjectSpelling('Physical Education', 'Physics')).toBe(false);
    expect(sameSubjectSpelling('Physics', 'physics')).toBe(true);
  });
});

/* Owner 2026-11-29: "Use Soomaali only". The timetables say Soomaali; marks
   said Somali and Afsomali, and every class read an empty Soomaali column. */
describe('Soomaali — one name for the subject', () => {
  it('reads Somali, Afsomali and Af-Soomaali as Soomaali, and stores them so', () => {
    for (const name of ['Somali', 'Afsomali', 'Af-Soomaali', 'SOMALI ']) {
      expect(sameSubjectSpelling(name, 'Soomaali')).toBe(true);
      expect(canonicalSubject(name)).toBe('Soomaali');
    }
    expect(canonicalSubject('Maths')).toBe('Maths');
    expect(sameSubjectSpelling('Somali', 'Social Studies')).toBe(false);
  });

  it('files a sheet typed "Afsomali" under Soomaali, into the subject already on file', () => {
    const next = mergeMark(
      {
        version: 1,
        reports: [
          {
            term: '2019-S1',
            className: '8th',
            subjects: [
              {
                subject: 'Somali',
                total: 15,
                outOf: 20,
                assessments: [{ name: 'Mid-exam 1', score: 15, outOf: 20 }],
              },
            ],
          },
        ],
      },
      {
        term: '2019-S1',
        className: '8th',
        subject: canonicalSubject('Afsomali'),
        assessment: 'Final-exam 1',
        outOf: 30,
        score: 25,
        recordedAt: '2026-11-29T08:00:00.000Z',
        recordedBy: 'Waciid Cali',
      },
    );
    const subjects = next.reports[0].subjects;
    expect(subjects).toHaveLength(1);
    expect(subjects[0]).toMatchObject({
      subject: 'Soomaali',
      total: 40,
      outOf: 50,
    });
  });
});

/* Owner 2026-11-29: "Do not allow teachers to add a subject, instead allow to
   select only." A teacher's sheet names a subject the class has — on its
   weekly or exam timetable, or already on a pupil's record. */
describe('a teacher picks one of the class’s subjects, never a new one', () => {
  const HOMEROOM = { role: 'OPERATOR', isActive: true, capabilities: [] };
  const mine3 = {
    employee: { id: 27, fullName: 'Nimo' },
    items: [{ code: '3aad' }],
  };

  it('refuses a subject the class does not have, by name', async () => {
    const { svc, saved } = makeService({
      carts: [pupil(1)],
      assignment: HOMEROOM,
      homerooms: mine3,
    });
    await expect(
      svc.save({ ...SHEET, subject: 'Handwriting' }, { id: 2465 }),
    ).rejects.toThrow(/Handwriting is not one of 3aad's subjects/);
    expect(saved).toHaveLength(0);
  });

  it('takes a subject from the exam timetable, under another spelling too', async () => {
    const { svc } = makeService({
      carts: [pupil(1)],
      assignment: HOMEROOM,
      homerooms: mine3,
      examSittings: [{ classCode: '3aad', subject: 'Soomaali' }],
    });
    await expect(
      svc.save({ ...SHEET, subject: 'Somali' }, { id: 2465 }),
    ).resolves.toMatchObject({ saved: 1, subject: 'Soomaali' });
  });

  it('leaves the owner free to open a new subject', async () => {
    const { svc } = makeService({ carts: [pupil(1)] });
    await expect(
      svc.save({ ...SHEET, subject: 'Handwriting' }, { id: 1863 }),
    ).resolves.toMatchObject({ saved: 1 });
  });
});

describe('review 2026-11-29 — approving, what the board reads, and who signs', () => {
  const MANAGER = { role: 'MANAGER', isActive: true, capabilities: [] };
  const draftOf = (id: number) => {
    const p: any = pupil(id);
    p.cartSnapshot.schoolAcademicRecord = {
      version: 1,
      reports: [
        {
          term: '2019-S1',
          draft: true,
          subjects: [
            {
              subject: 'Maths',
              total: 12,
              outOf: 20,
              assessments: [{ name: 'Mid-exam 1', score: 12, outOf: 20 }],
            },
          ],
        },
      ],
    };
    return p;
  };
  const PUBLISH = { branchId: 128, classCode: '3aad', term: '2019-S1' };

  it('refuses a manager approving the class they are home-room teacher of; another manager may', async () => {
    const own = makeService({
      carts: [draftOf(1)],
      assignment: MANAGER,
      homerooms: { employee: null, items: [{ code: '3AAD' }] },
    });
    await expect(own.svc.publish(PUBLISH, { id: 2379 })).rejects.toThrow(
      /3aad's home-room teacher/,
    );
    expect(own.saved).toHaveLength(0);
    // Reopening is not approving: still theirs.
    await expect(
      own.svc.publish({ ...PUBLISH, publish: false }, { id: 2379 }),
    ).resolves.toMatchObject({ published: false });
    const other = makeService({ carts: [draftOf(1)], assignment: MANAGER });
    await expect(
      other.svc.publish(PUBLISH, { id: 2379 }),
    ).resolves.toMatchObject({
      published: true,
      changed: 1,
    });
  });

  it('hands the approvals board a pupil’s name, class and marks — no fee, no amount', () => {
    const view = marksOnlySnapshot({
      serviceFormat: 'SCHOOL',
      hotelGuestName: 'Amina',
      hotelRoomNumber: '3aad',
      schoolAdmissionNo: 'SMAQ-0001',
      schoolAcademicRecord: { version: 1, reports: [] },
      cartLines: [{ title: 'Tuition', unitPrice: 2500, quantity: 1 }],
      schoolFeePlan: { monthly: 2500 },
      hotelGuestPhone: '0911000000',
    });
    expect(view).toEqual({
      serviceFormat: 'SCHOOL',
      hotelGuestName: 'Amina',
      hotelRoomNumber: '3aad',
      schoolAdmissionNo: 'SMAQ-0001',
      schoolAcademicRecord: { version: 1, reports: [] },
      cartLines: [{}],
    });
  });

  it('signs the platform’s own account as Suuq support, not its login name', async () => {
    const { svc, saved } = makeService({ carts: [pupil(1)] });
    await svc.save(SHEET, {
      id: 7,
      email: 'suuqsapp@gmail.com',
      roles: ['SUPER_ADMIN'],
    });
    expect(
      saved[0].cartSnapshot.schoolAcademicRecord.reports[0].recordedBy,
    ).toBe('Suuq support');
  });
});

/* Owner 2026-11-29: "Add a 'Request a Reopen' button where teachers can
   request to reopen to enter or update marks." */
describe('reopen requests — a teacher asks, a head reopens or declines', () => {
  const HOMEROOM = { role: 'OPERATOR', isActive: true, capabilities: [] };
  const MANAGER = { role: 'MANAGER', isActive: true, capabilities: [] };
  const mine3 = {
    employee: { id: 27, fullName: 'Nimo' },
    items: [{ code: '3aad' }],
  };
  const published = (id: number) => {
    const p: any = pupil(id);
    p.cartSnapshot.schoolAcademicRecord = {
      version: 1,
      reports: [
        {
          term: '2019-S1',
          subjects: [
            {
              subject: 'Maths',
              total: 12,
              outOf: 20,
              assessments: [{ name: 'Mid-exam 1', score: 12, outOf: 20 }],
            },
          ],
        },
      ],
    };
    return p;
  };
  const ASK = {
    branchId: 128,
    classCode: '3aad',
    term: '2019-S1',
    reason: 'Cabdi sat Maths late',
  };

  it('lets the home-room teacher ask once; asking again answers the one waiting', async () => {
    const { svc, requests } = makeService({
      carts: [published(1)],
      assignment: HOMEROOM,
      homerooms: mine3,
    });
    const first = await svc.requestReopen(ASK, { id: 2465 });
    expect(first).toMatchObject({
      alreadyWaiting: false,
      request: {
        status: 'PENDING',
        requestedByName: 'Nimo',
        reason: 'Cabdi sat Maths late',
      },
    });
    const again = await svc.requestReopen(ASK, { id: 2465 });
    expect(again.alreadyWaiting).toBe(true);
    expect(requests).toHaveLength(1);
    // The teacher reads their class's latest.
    await expect(
      svc.reopenRequests(
        { branchId: 128, classCode: '3aad', term: '2019-S1' },
        { id: 2465 },
      ),
    ).resolves.toMatchObject({ items: [{ status: 'PENDING' }] });
  });

  it('refuses another class, a term still open, and tells a head to reopen it themselves', async () => {
    const other = makeService({
      carts: [published(1)],
      assignment: HOMEROOM,
      homerooms: { employee: null, items: [{ code: '4aad' }] },
    });
    await expect(other.svc.requestReopen(ASK, { id: 2465 })).rejects.toThrow(
      /do not enter 3aad's marks/,
    );
    const open = makeService({
      carts: [pupil(1)],
      assignment: HOMEROOM,
      homerooms: mine3,
    });
    await expect(open.svc.requestReopen(ASK, { id: 2465 })).rejects.toThrow(
      /not published for 3aad/,
    );
    const head = makeService({ carts: [published(1)], assignment: MANAGER });
    await expect(head.svc.requestReopen(ASK, { id: 2379 })).rejects.toThrow(
      /reopen this term yourself/,
    );
  });

  it('shows the heads every pending request; reopening the term approves it', async () => {
    const t = makeService({
      carts: [published(1)],
      assignment: HOMEROOM,
      homerooms: mine3,
    });
    await t.svc.requestReopen(ASK, { id: 2465 });
    const head = makeService({
      carts: [published(1)],
      assignment: MANAGER,
      requests: t.requests,
    });
    const board = await head.svc.publication({ branchId: 128 }, { id: 2379 });
    expect(board.reopenRequests).toHaveLength(1);
    expect(board.waiting).toBe(1);
    const res = await head.svc.publish(
      { branchId: 128, classCode: '3AAD', term: '2019-S1', publish: false },
      { id: 2379 },
    );
    expect(res).toMatchObject({ published: false, changed: 1, answered: 1 });
    expect(t.requests[0].status).toBe('APPROVED');
  });

  it('lets a head decline with a note, and nobody else', async () => {
    const t = makeService({
      carts: [published(1)],
      assignment: HOMEROOM,
      homerooms: mine3,
    });
    const { request } = await t.svc.requestReopen(ASK, { id: 2465 });
    await expect(
      t.svc.declineReopen(request.id, { branchId: 128 }, { id: 2465 }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const head = makeService({ assignment: MANAGER, requests: t.requests });
    const out = await head.svc.declineReopen(
      request.id,
      { branchId: 128, note: 'Bring the paper to the office first' },
      { id: 2379, email: 'abdi@x' },
    );
    expect(out.request).toMatchObject({
      status: 'DECLINED',
      decisionNote: 'Bring the paper to the office first',
    });
  });
});

/* Review 2026-12-03 (SMAQ 8th, SMAG 4aad): one spelling per subject. */
describe('a sheet files under the class’s own spelling of its subject', () => {
  it('reads Carabi as Arabic', () => {
    expect(canonicalSubject('Carabi')).toBe('Arabic');
    expect(sameSubjectSpelling('carabi', 'Arabic')).toBe(true);
  });

  it('files a sheet typed MATHS under the exam timetable’s Mathematics, into the subject on file', async () => {
    const p: any = pupil(1, '8th');
    p.cartSnapshot.schoolAcademicRecord = {
      version: 1,
      reports: [
        {
          term: '2019-S1',
          draft: true,
          subjects: [
            {
              subject: 'MATHS',
              total: 12,
              outOf: 20,
              assessments: [{ name: 'Mid-exam 1', score: 12, outOf: 20 }],
            },
          ],
        },
      ],
    };
    const { svc, saved } = makeService({
      carts: [p],
      examSittings: [{ classCode: '8th', subject: 'Mathematics' }],
    });
    const res = await svc.save(
      {
        ...SHEET,
        subject: 'MATHS',
        assessment: 'Final-exam 1',
        outOf: 30,
        entries: [{ folioId: 1, score: 20 }],
      },
      { id: 1863 },
    );
    expect(res.subject).toBe('Mathematics');
    const subjects =
      saved[0].cartSnapshot.schoolAcademicRecord.reports[0].subjects;
    expect(subjects).toHaveLength(1);
    expect(subjects[0]).toMatchObject({
      subject: 'Mathematics',
      total: 32,
      outOf: 50,
    });
  });

  it('keeps a subject the class does not have as the office typed it', async () => {
    const { svc, saved } = makeService({ carts: [pupil(1)] });
    await svc.save({ ...SHEET, subject: 'Handwriting' }, { id: 1863 });
    expect(
      saved[0].cartSnapshot.schoolAcademicRecord.reports[0].subjects[0].subject,
    ).toBe('Handwriting');
  });
});
