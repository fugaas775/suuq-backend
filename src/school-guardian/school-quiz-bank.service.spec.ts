import { SchoolQuizBankService } from './school-quiz-bank.service';

const form = (questions: Array<[number, string, string[]]>) =>
  `<script>var FB_PUBLIC_LOAD_DATA_ = ${JSON.stringify([
    null,
    [
      null,
      questions.map(([id, prompt, options]) => [
        id,
        prompt,
        null,
        2,
        [[id + 1, options.map((o) => [o])]],
      ]),
    ],
  ])};</script>`;

function setup(banks: any[]) {
  let rows: any[] = [];
  let nextId = 1;
  const questions: any = {
    find: async ({ where }: any) =>
      rows
        .filter((r) => r.resourceId === where.resourceId)
        .sort((a, b) => a.position - b.position),
    update: async ({ id }: any, patch: any) => {
      Object.assign(
        rows.find((r) => r.id === id),
        patch,
      );
    },
    delete: async ({ resourceId }: any) => {
      rows = rows.filter((r) => r.resourceId !== resourceId);
    },
    create: (r: any) => ({ ...r }),
    save: async (list: any[]) => {
      for (const r of list) rows.push({ id: nextId++, ...r });
    },
  };
  questions.manager = {
    transaction: async (fn: any) => fn({ getRepository: () => questions }),
  };
  const resources: any = {
    find: async ({ where }: any) =>
      banks.filter(
        (b) =>
          !where.id ||
          where.id.value?.includes?.(b.id) ||
          where.id._value?.includes?.(b.id),
      ),
  };
  const svc = new SchoolQuizBankService(resources, questions);
  return { svc, all: () => rows };
}

const BANK = {
  id: 7,
  kind: 'ITEM_BANK',
  isActive: true,
  title: 'Unit 1: Sets',
  studentUrl:
    'https://docs.google.com/forms/d/e/1FAIpQLSdS62rplQz0rReakBkgAAAA/viewform',
  teacherUrl:
    'https://docs.google.com/forms/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit',
};

describe('the item banks, held in Suuq POS (owner 2026-12-18)', () => {
  it('imports a form’s questions, then leaves an unchanged form alone', async () => {
    const { svc, all } = setup([BANK]);
    svc.fetcher = async () =>
      form([
        [10, 'Q1', ['a', 'b']],
        [20, 'Q2', ['c', 'd']],
      ]);
    expect(await svc.importFromForms()).toMatchObject({
      imported: 1,
      unchanged: 0,
      failed: 0,
    });
    expect(all().map((r) => [r.position, r.prompt, r.correctIndex])).toEqual([
      [1, 'Q1', null],
      [2, 'Q2', null],
    ]);
    expect(await svc.importFromForms()).toMatchObject({
      imported: 0,
      unchanged: 1,
    });
  });

  it('loads the answers, and a re-import keeps the answer of a question that did not change', async () => {
    const { svc, all } = setup([BANK]);
    svc.fetcher = async () =>
      form([
        [10, 'Q1', ['a', 'b']],
        [20, 'Q2', ['c', 'd']],
      ]);
    await svc.importFromForms();
    const key = {
      forms: [
        {
          formId: '1AbCdEfGhIjKlMnOpQrStUvWxYz012345',
          items: [
            {
              itemId: 10,
              title: 'Q1',
              choices: [{ value: 'a' }, { value: 'b', isCorrect: true }],
            },
            {
              itemId: 20,
              title: 'Q2',
              choices: [{ value: 'c' }, { value: 'd' }],
            },
          ],
        },
      ],
    };
    expect(await svc.applyAnswerKey(key)).toMatchObject({
      matchedBanks: 1,
      unmatchedBanks: 0,
      answered: 1,
      unsettledCount: 1,
    });
    expect(all().map((r) => r.correctIndex)).toEqual([1, null]);

    // Q2 is reworded on the form; Q1 is not.
    svc.fetcher = async () =>
      form([
        [10, 'Q1', ['a', 'b']],
        [20, 'Q2 (fixed)', ['c', 'd']],
      ]);
    expect(await svc.importFromForms()).toMatchObject({ imported: 1 });
    expect(all().map((r) => [r.prompt, r.correctIndex])).toEqual([
      ['Q1', 1],
      ['Q2 (fixed)', null],
    ]);
  });

  it('names a bank it cannot read and keeps what it held', async () => {
    const { svc, all } = setup([
      BANK,
      {
        ...BANK,
        id: 8,
        title: 'Slides',
        studentUrl: 'https://example.test/quiz',
      },
    ]);
    svc.fetcher = async () => form([[10, 'Q1', ['a', 'b']]]);
    await svc.importFromForms();
    svc.fetcher = async () => {
      throw new Error('Google answered 404');
    };
    const out = await svc.importFromForms();
    expect(out).toMatchObject({ imported: 0, failed: 2 });
    expect(out.rows.map((r) => r.reason)).toEqual([
      'Could not open the form (Google answered 404).',
      'Its link is not a Google Form.',
    ]);
    expect(all()).toHaveLength(1);
  });

  it('refuses an empty answer-key file', async () => {
    const { svc } = setup([BANK]);
    await expect(svc.applyAnswerKey({ forms: [] })).rejects.toThrow(
      'holds no forms',
    );
  });
});
