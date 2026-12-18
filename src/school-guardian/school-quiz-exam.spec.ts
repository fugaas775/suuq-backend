import {
  cleanExamPlan,
  examState,
  sittingDeadline,
} from './school-quiz-exam.policy';
import { SchoolQuizExamService } from './school-quiz-exam.service';
import { shownOrder } from './school-quiz.policy';

const at = (iso: string) => new Date(iso);

describe('when a planned exam is open', () => {
  const exam = {
    opensAt: at('2026-12-20T06:00:00Z'),
    closesAt: at('2026-12-20T08:00:00Z'),
    minutes: 30,
    isActive: true,
  };

  it('is upcoming, open, then closed — and cancelled whatever the time', () => {
    expect(examState(exam, at('2026-12-20T05:59:00Z'))).toBe('UPCOMING');
    expect(examState(exam, at('2026-12-20T06:00:00Z'))).toBe('OPEN');
    expect(examState(exam, at('2026-12-20T08:00:00Z'))).toBe('CLOSED');
    expect(
      examState({ ...exam, isActive: false }, at('2026-12-20T07:00:00Z')),
    ).toBe('CANCELLED');
  });

  it('gives a sitting its minutes, but never past the close', () => {
    expect(sittingDeadline(exam, at('2026-12-20T06:10:00Z'))).toEqual(
      at('2026-12-20T06:40:00Z'),
    );
    expect(sittingDeadline(exam, at('2026-12-20T07:50:00Z'))).toEqual(
      at('2026-12-20T08:00:00Z'),
    );
    expect(
      sittingDeadline({ ...exam, minutes: null }, at('2026-12-20T06:10:00Z')),
    ).toEqual(at('2026-12-20T08:00:00Z'));
  });
});

describe('what a teacher may ask for', () => {
  const now = at('2026-12-19T00:00:00Z');
  const ok = {
    opensAt: '2026-12-20T06:00:00Z',
    closesAt: '2026-12-20T08:00:00Z',
  };

  it('takes a sound plan: one try and no limit unless said', () => {
    expect(cleanExamPlan(ok, now)).toEqual({
      plan: {
        opensAt: at(ok.opensAt),
        closesAt: at(ok.closesAt),
        minutes: null,
        maxAttempts: 1,
      },
    });
    expect(
      cleanExamPlan({ ...ok, minutes: 40, maxAttempts: 2 }, now),
    ).toMatchObject({ plan: { minutes: 40, maxAttempts: 2 } });
  });

  it('says what is wrong with an unsound one', () => {
    const err = (b: any) => (cleanExamPlan(b, now) as { error: string }).error;
    expect(err({ closesAt: ok.closesAt })).toMatch(/when the exam opens/);
    expect(err({ opensAt: ok.closesAt, closesAt: ok.opensAt })).toMatch(
      /close after it opens/,
    );
    expect(
      err({
        opensAt: '2026-12-01T06:00:00Z',
        closesAt: '2026-12-02T06:00:00Z',
      }),
    ).toMatch(/already passed/);
    expect(err({ ...ok, minutes: 2 })).toMatch(/5 to 240/);
    expect(err({ ...ok, maxAttempts: 9 })).toMatch(/1 to 5/);
    expect(err({ ...ok, closesAt: '2027-06-01T00:00:00Z' })).toMatch(/60 days/);
  });
});

/* ── the service, over small in-memory tables ───────────────────────────── */

const QUESTIONS = [1, 2].map((id) => ({
  id,
  resourceId: 7,
  position: id,
  prompt: `Q${id}`,
  options: ['a', 'b', 'c', 'd'],
  correctIndex: id === 1 ? 2 : 0,
  answerStatus: 'CHECKED',
}));

function table<T extends Record<string, any>>(rows: T[] = []) {
  const match = (row: any, where: any) =>
    Object.entries(where ?? {}).every(([k, v]: [string, any]) => {
      if (v && typeof v === 'object' && '_type' in v) {
        if (v._type === 'in')
          return v._value.map(Number).includes(Number(row[k]));
        if (v._type === 'isNull') return row[k] == null;
        if (v._type === 'moreThanOrEqual')
          return new Date(row[k]).getTime() >= new Date(v._value).getTime();
      }
      return typeof v === 'number' ? Number(row[k]) === v : row[k] === v;
    });
  return {
    rows,
    create: (r: any) => ({ ...r }),
    save: async (r: any) => {
      if (r.id == null) {
        r.id = rows.length + 1;
        if (!('startedAt' in r)) r.startedAt = new Date();
        if (!('submittedAt' in r)) r.submittedAt = new Date();
        rows.push(r);
      }
      return r;
    },
    find: async ({ where }: any = {}) => rows.filter((r) => match(r, where)),
    findOne: async ({ where }: any) =>
      rows.find((r) => match(r, where)) ?? null,
  };
}

const pupil = (id: number, name: string, classCode: string) => ({
  id,
  branchId: 128,
  status: 'SUSPENDED',
  cartSnapshot: { hotelGuestName: name, hotelRoomNumber: classCode },
});

function setup({ head = false, ready = true } = {}) {
  const pupils = [
    pupil(5, 'Ayaan', '6aad'),
    pupil(6, 'Bile', '6aad'),
    pupil(9, 'Cali', '7aad'),
  ];
  const exams = table<any>();
  const starts = table<any>();
  const attempts = table<any>();
  const carts = table<any>(pupils);
  const quizzes: any = {
    readyBank: async () => ({
      bank: { id: 7, subject: 'Mathematics', title: 'Unit 1' },
      rows: QUESTIONS,
    }),
  };
  const bank: any = {
    status: async () => ({
      items: [
        {
          resourceId: 7,
          subject: 'Mathematics',
          title: 'Unit 1',
          grades: [6],
          held: 2,
          ready,
        },
      ],
    }),
    listForStaff: async () => ({ questions: QUESTIONS }),
  };
  const curriculum: any = {
    forStaff: async () => ({ items: [{ id: 7, kind: 'ITEM_BANK' }] }),
  };
  const guardians: any = { pupilRecords: async () => pupils };
  const reachSvc: any = {
    resolve: async () => ({
      head,
      classes: head ? null : new Set(['6aad']),
      assigned: new Set(),
      pairs: new Set(),
      employee: { id: 3, fullName: 'Deq' },
      name: 'Deq',
    }),
  };
  const marks: any = {
    save: jest.fn(async (dto: any) => ({
      saved: dto.entries.length,
      draft: true,
    })),
  };
  const svc = new SchoolQuizExamService(
    exams as any,
    starts as any,
    attempts as any,
    carts as any,
    quizzes,
    bank,
    curriculum,
    guardians,
    reachSvc,
    marks,
  );
  return { svc, exams, starts, attempts, marks };
}

const actor = { id: 44, email: null, roles: null };
const soon = () => new Date(Date.now() + 3600_000).toISOString();
const past = () => new Date(Date.now() - 60_000).toISOString();
const ayaan = { branchId: 128, folioId: 5, takenBy: 'STUDENT' as const };

describe('planning an exam (owner 2026-12-18)', () => {
  it('lets a teacher set a checked quiz for a class of theirs, and nobody else’s', async () => {
    const { svc } = setup();
    const made = await svc.plan(128, actor, {
      classCode: '6AAD',
      resourceId: 7,
      opensAt: past(),
      closesAt: soon(),
      minutes: 30,
    });
    expect(made).toMatchObject({
      classCode: '6aad',
      title: 'Unit 1',
      state: 'OPEN',
      maxAttempts: 1,
      teacherName: 'Deq',
    });
    await expect(
      svc.plan(128, actor, {
        classCode: '7aad',
        resourceId: 7,
        opensAt: past(),
        closesAt: soon(),
      }),
    ).rejects.toThrow('not one of your classes');
  });

  it('refuses a quiz whose answers are not all checked, and one for another grade', async () => {
    await expect(
      setup({ ready: false }).svc.plan(128, actor, {
        classCode: '6aad',
        resourceId: 7,
        opensAt: past(),
        closesAt: soon(),
      }),
    ).rejects.toThrow('Check every answer');
    await expect(
      setup({ head: true }).svc.plan(128, actor, {
        classCode: '7aad',
        resourceId: 7,
        opensAt: past(),
        closesAt: soon(),
      }),
    ).rejects.toThrow('written for Grade 6');
  });
});

describe('sitting a planned exam', () => {
  async function open(extra: Record<string, unknown> = {}) {
    const ctx = setup();
    const exam = await ctx.svc.plan(128, actor, {
      classCode: '6aad',
      resourceId: 7,
      opensAt: past(),
      closesAt: soon(),
      minutes: 30,
      ...extra,
    });
    return { ...ctx, exam };
  }

  it('starts the clock once, hands the same paper back, marks it, and keeps the answers back', async () => {
    const { svc, exam, attempts } = await open();
    const paper = await svc.start(ayaan, exam.id);
    expect(JSON.stringify(paper)).not.toContain('correctIndex');
    const again = await svc.start(ayaan, exam.id);
    expect(again.seed).toBe(paper.seed);
    expect(again.tryNo).toBe(1);

    const pos = (qid: number, correct: number) =>
      shownOrder(paper.seed, qid, 4).indexOf(correct);
    const out = await svc.submit(ayaan, exam.id, {
      answers: { 1: pos(1, 2), 2: pos(2, 3) },
    });
    expect(out).toMatchObject({
      score: 1,
      total: 2,
      percent: 50,
      review: null,
    });
    expect(attempts.rows[0]).toMatchObject({ examId: exam.id, folioId: 5 });

    // The same hand-in again (the answer never reached the phone): no second paper.
    expect(await svc.submit(ayaan, exam.id, { answers: {} })).toMatchObject({
      score: 1,
    });
    expect(attempts.rows).toHaveLength(1);
    await expect(svc.start(ayaan, exam.id)).rejects.toThrow('already sat');
    await expect(svc.review(ayaan, exam.id)).rejects.toThrow(
      'when the exam has closed',
    );
  });

  it('is not for another class, not before it opens, and closes practice on that quiz meanwhile', async () => {
    const { svc, exam, exams } = await open();
    await expect(
      svc.start({ branchId: 128, folioId: 9, takenBy: 'STUDENT' }, exam.id),
    ).rejects.toThrow('not set for this class');
    await expect(svc.assertPracticeOpen(ayaan, 7)).rejects.toThrow(
      'set this quiz as an exam',
    );
    await expect(
      svc.assertPracticeOpen({ branchId: 128, folioId: 9 }, 7),
    ).resolves.toBeUndefined();

    exams.rows[0].opensAt = new Date(Date.now() + 60_000);
    await expect(svc.start(ayaan, exam.id)).rejects.toThrow('not opened yet');
  });

  it('does not take a paper handed in long after its time', async () => {
    const { svc, exam, starts } = await open();
    await svc.start(ayaan, exam.id);
    starts.rows[0].startedAt = new Date(Date.now() - 40 * 60_000);
    await expect(svc.submit(ayaan, exam.id, { answers: {} })).rejects.toThrow(
      'time for this paper is over',
    );
  });

  it('shows the teacher the class pupil by pupil, and the pupil their answers once it has closed', async () => {
    const { svc, exam, exams } = await open();
    const paper = await svc.start(ayaan, exam.id);
    await svc.submit(ayaan, exam.id, {
      answers: { 1: shownOrder(paper.seed, 1, 4).indexOf(2) },
    });
    const res = await svc.results(exam.id, 128, actor);
    expect(res.summary).toEqual({ pupils: 2, sat: 1, average: 50 });
    expect(res.pupils).toEqual([
      expect.objectContaining({ name: 'Ayaan', status: 'DONE', percent: 50 }),
      expect.objectContaining({ name: 'Bile', status: 'NOT_STARTED' }),
    ]);
    // Hardest first: nobody got Q2.
    expect(res.questions[0]).toMatchObject({ id: 2, right: 0, sat: 1 });

    const desk = await svc.desk(128, actor);
    expect(desk.classes.map((c) => c.code)).toEqual(['6aad']);
    expect(desk.exams[0]).toMatchObject({ sat: 1, pupils: 2, average: 50 });

    exams.rows[0].closesAt = new Date(Date.now() - 1000);
    const review = await svc.review(ayaan, exam.id);
    expect(review.review[0]).toMatchObject({ right: true, correct: 2 });
    expect(review.review[1]).toMatchObject({ right: false, chosen: null });
    await expect(svc.assertPracticeOpen(ayaan, 7)).resolves.toBeUndefined();
  });

  it('hands the marks to the Marks sheet as the person asking: best papers only, scaled to the out-of', async () => {
    const { svc, exam, marks } = await open();
    await expect(
      svc.toMarks(exam.id, 128, actor, {
        term: '2019-S1',
        assessment: 'Quiz 1',
      }),
    ).rejects.toThrow('Nobody has handed this exam in');
    const paper = await svc.start(ayaan, exam.id);
    await svc.submit(ayaan, exam.id, {
      answers: { 1: shownOrder(paper.seed, 1, 4).indexOf(2) },
    });
    await expect(
      svc.toMarks(exam.id, 128, actor, { assessment: 'Quiz 1' }),
    ).rejects.toThrow('Choose the term');
    const out = await svc.toMarks(exam.id, 128, actor, {
      term: '2019-S1',
      assessment: 'Quiz 1',
      outOf: 10,
    });
    expect(out).toMatchObject({ sent: 1, draft: true });
    expect(marks.save).toHaveBeenCalledWith(
      {
        branchId: 128,
        term: '2019-S1',
        subject: 'Mathematics',
        assessment: 'Quiz 1',
        outOf: 10,
        // 1 of 2 right, out of 10. Bile did not sit it: no mark, not a zero.
        entries: [{ folioId: 5, score: 5 }],
      },
      actor,
    );
  });
});
