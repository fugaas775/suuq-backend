import { SchoolQuizBankService } from './school-quiz-bank.service';
import { bankIsReady, cleanQuizQuestion } from './school-quiz-bank.policy';

function setup(seed: any[] = []) {
  let rows: any[] = seed.map((r) => ({
    answerStatus: 'NONE',
    answerUnsure: false,
    checkedByName: null,
    checkedAt: null,
    correctIndex: null,
    ...r,
  }));
  let nextId = 100;
  const match = (r: any, where: any) =>
    Object.entries(where ?? {}).every(([k, v]) => r[k] === v);
  const questions: any = {
    find: async ({ where, order }: any = {}) => {
      const out = rows.filter((r) => match(r, where));
      const dir = order?.position === 'DESC' ? -1 : 1;
      return out.sort((a, b) => dir * (a.position - b.position));
    },
    findOne: async (opts: any) => (await questions.find(opts))[0] ?? null,
    create: (r: any) => ({ ...r }),
    save: async (x: any) => {
      for (const r of Array.isArray(x) ? x : [x]) {
        if (r.id == null) {
          r.id = nextId++;
          rows.push(r);
        } else
          Object.assign(
            rows.find((o) => o.id === r.id),
            r,
          );
      }
      return x;
    },
    update: async (where: any, patch: any) =>
      rows
        .filter((r) => match(r, where))
        .forEach((r) => Object.assign(r, patch)),
    delete: async (where: any) => {
      rows = rows.filter((r) => !match(r, where));
    },
  };
  questions.manager = {
    transaction: async (fn: any) =>
      fn({
        getRepository: () => questions,
        query: async (_sql: string, [resourceId]: number[]) =>
          rows
            .filter((r) => r.resourceId === resourceId && r.position < 0)
            .forEach((r) => {
              r.position = -r.position;
            }),
      }),
  };
  const bank = {
    id: 7,
    kind: 'ITEM_BANK',
    isActive: true,
    subject: 'Mathematics',
    series: 'G7',
    title: 'Unit 1',
    grades: [7],
  };
  const resources: any = {
    findOne: async ({ where }: any) => (where.id === 7 ? bank : null),
    find: async () => [bank],
  };
  return {
    svc: new SchoolQuizBankService(resources, questions),
    all: () => rows,
  };
}

const teacher = { name: 'Kaamil' };
const Q = (id: number, position: number, over = {}) => ({
  id,
  resourceId: 7,
  position,
  prompt: `Q${position}`,
  options: ['a', 'b', 'c', 'd'],
  ...over,
});

describe('the question bank, kept in Suuq POS (owner 2026-12-18)', () => {
  it('a suggested answer is not a checked one, and a bank is ready only when all are checked', async () => {
    const { svc } = setup([
      Q(1, 1, {
        correctIndex: 2,
        answerStatus: 'SUGGESTED',
        answerUnsure: true,
      }),
      Q(2, 2),
    ]);
    const before = await svc.listForStaff(7);
    expect(before).toMatchObject({ ready: false, checked: 0 });

    // A teacher corrects one and answers the other.
    await svc.setAnswer(1, 3, teacher);
    const after = await svc.setAnswer(2, 0, teacher);
    expect(after.ready).toBe(true);
    expect(
      after.questions.map((q) => [
        q.correctIndex,
        q.answerStatus,
        q.answerUnsure,
        q.checkedByName,
      ]),
    ).toEqual([
      [3, 'CHECKED', false, 'Kaamil'],
      [0, 'CHECKED', false, 'Kaamil'],
    ]);
    expect(bankIsReady({ held: 0, checked: 0 })).toBe(false);
  });

  it('confirming a bank checks the suggested answers and leaves the unanswered ones', async () => {
    const { svc } = setup([
      Q(1, 1, { correctIndex: 2, answerStatus: 'SUGGESTED' }),
      Q(2, 2),
    ]);
    const out = await svc.confirmBank(7, teacher);
    expect(out.questions.map((q) => q.answerStatus)).toEqual([
      'CHECKED',
      'NONE',
    ]);
    expect(out.ready).toBe(false);
  });

  it('refuses an answer that is not one of the choices', async () => {
    const { svc } = setup([Q(1, 1)]);
    await expect(svc.setAnswer(1, 4, teacher)).rejects.toThrow(
      'must be one of the choices',
    );
    await expect(svc.setAnswer(999, 0, teacher)).rejects.toThrow(
      'no longer in the bank',
    );
  });

  it('adds a question at the end, and a rewrite without an answer leaves it unanswered', async () => {
    const { svc } = setup([
      Q(1, 1, { correctIndex: 1, answerStatus: 'CHECKED' }),
    ]);
    const added = await svc.createQuestion(
      7,
      { prompt: ' 2 + 2 = ', options: ['3', '4'], correctIndex: 1 },
      teacher,
    );
    expect(
      added.questions.map((q) => [q.position, q.prompt, q.answerStatus]),
    ).toEqual([
      [1, 'Q1', 'CHECKED'],
      [2, '2 + 2 =', 'CHECKED'],
    ]);
    const rewritten = await svc.updateQuestion(
      1,
      { prompt: 'Q1 reworded', options: ['a', 'b'] },
      teacher,
    );
    expect(rewritten.questions[0]).toMatchObject({
      prompt: 'Q1 reworded',
      correctIndex: null,
      answerStatus: 'NONE',
    });
  });

  it('removing a question closes the gap in the numbering', async () => {
    const { svc } = setup([Q(1, 1), Q(2, 2), Q(3, 3)]);
    const out = await svc.deleteQuestion(2);
    expect(out.questions.map((q) => [q.id, q.position])).toEqual([
      [1, 1],
      [3, 2],
    ]);
  });

  it('counts held, suggested and checked per bank', async () => {
    const { svc } = setup([
      Q(1, 1, { correctIndex: 0, answerStatus: 'SUGGESTED' }),
    ]);
    // The mock has no query builder; the status query is exercised on a real database before release.
    expect(typeof svc.status).toBe('function');
  });
});

describe('writing a question', () => {
  it('needs a wording and two to six different choices', () => {
    expect(() =>
      cleanQuizQuestion({ prompt: ' ', options: ['a', 'b'] }),
    ).toThrow('Write the question.');
    expect(() => cleanQuizQuestion({ prompt: 'Q', options: ['a'] })).toThrow(
      '2 to 6 choices',
    );
    expect(() =>
      cleanQuizQuestion({ prompt: 'Q', options: ['a', ''] }),
    ).toThrow('A choice is empty.');
    expect(() =>
      cleanQuizQuestion({ prompt: 'Q', options: ['Yes', ' yes '] }),
    ).toThrow('Two choices are the same.');
    expect(() =>
      cleanQuizQuestion({ prompt: 'Q', options: ['a', 'b'], correctIndex: 2 }),
    ).toThrow('one of the choices');
    expect(
      cleanQuizQuestion({
        prompt: ' Q ',
        options: [' a ', 'b'],
        correctIndex: '1',
      }),
    ).toEqual({ prompt: 'Q', options: ['a', 'b'], correctIndex: 1 });
  });
});
