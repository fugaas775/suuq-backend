import {
  examResults,
  openSchoolDays,
  teacherFacts,
} from './school-teacher-feedback.policy';

const record = (
  subjects: Array<[string, number, number]>,
  term = '2019-S1',
) => ({
  version: 1,
  reports: [
    {
      term,
      className: '8th',
      subjects: subjects.map(([subject, score, outOf]) => ({
        subject,
        total: score,
        outOf,
        assessments: [{ name: 'Mid-exam 1', score, outOf }],
      })),
    },
  ],
});

describe('teacher feedback — the days school was open', () => {
  it('counts a day when enough classes took their register, not a stray Saturday', () => {
    const taken = [
      ...['6aad', '7th', '8th'].map((classCode) => ({
        day: '2026-12-07',
        classCode,
      })),
      ...['6aad', '7th'].map((classCode) => ({ day: '2026-12-08', classCode })),
      // One teacher marked a Saturday by mistake.
      { day: '2026-12-12', classCode: '8th' },
    ];
    expect(openSchoolDays(taken, 6)).toEqual(['2026-12-07', '2026-12-08']);
    expect(openSchoolDays([{ day: '2026-12-07', classCode: '1a' }], 1)).toEqual(
      ['2026-12-07'],
    );
  });
});

describe('teacher feedback — the latest exam, per class and subject', () => {
  const folios = [
    {
      classCode: '8th',
      record: record([
        ['Mathematics', 12, 15],
        ['English', 6, 15],
      ]),
    },
    {
      classCode: '8th',
      record: record([
        ['Mathematics', 9, 15],
        ['English', 4, 15],
      ]),
    },
    { classCode: '8th', record: record([['Mathematics', 3, 15]]) },
    { classCode: '7th', record: record([['Mathematics', 15, 15]]) },
  ];

  it('averages each paper as a percentage and counts who reached 50 %', () => {
    const out = examResults(folios);
    expect(out.term).toBe('2019-S1');
    expect(out.assessment).toBe('Mid-exam 1');
    const cell = (c: string, s: string) =>
      out.cells.find((x) => x.classCode === c && x.subject === s);
    // 80 %, 60 % and 20 %.
    expect(cell('8th', 'Mathematics')).toMatchObject({
      sat: 3,
      average: 53.3,
      passed: 2,
    });
    expect(cell('8th', 'English')).toMatchObject({
      sat: 2,
      average: 33.3,
      passed: 0,
    });
    expect(cell('7th', 'Mathematics')).toMatchObject({
      sat: 1,
      average: 100,
      passed: 1,
    });
  });

  it('leaves out a score that says nothing of what it was out of', () => {
    const out = examResults([
      {
        classCode: '8th',
        record: {
          reports: [
            {
              term: '2019-S1',
              subjects: [
                {
                  subject: 'Maths',
                  assessments: [{ name: 'Mid-exam 1', score: 40 }],
                },
              ],
            },
          ],
        },
      },
    ]);
    expect(out.cells).toEqual([]);
  });

  it('has nothing to say before any marks exist', () => {
    expect(examResults([{ classCode: '8th', record: null }])).toEqual({
      term: null,
      assessment: null,
      cells: [],
    });
  });
});

describe('teacher feedback — one teacher over the window', () => {
  const slots = [
    // Monday and Tuesday, Mathematics in 8th; Monday in 7th.
    {
      day: 1,
      period: 'P1',
      classCode: '8th',
      subject: 'Mathematics',
      employeeId: 7,
    },
    {
      day: 2,
      period: 'P1',
      classCode: '8th',
      subject: 'Mathematics',
      employeeId: 7,
    },
    {
      day: 1,
      period: 'P2',
      classCode: '7th',
      subject: 'Mathematics',
      employeeId: 7,
    },
    {
      day: 1,
      period: 'P1',
      classCode: '7th',
      subject: 'English',
      employeeId: 9,
    },
  ];
  const open = ['2026-12-07', '2026-12-08']; // a Monday and a Tuesday
  const exam = examResults([
    {
      classCode: '8th',
      record: record([
        ['Mathematics', 12, 15],
        ['English', 6, 15],
      ]),
    },
    { classCode: '7th', record: record([['Maths', 3, 15]]) },
  ]).cells;

  it('reads the register, the plans, the papers and the videos', () => {
    const facts = teacherFacts({
      employee: { id: 7, fullName: 'Ahmed Idris', jobTitle: 'Teacher' },
      slots,
      homerooms: ['8th'],
      open,
      taken: new Set(['2026-12-07|8th']),
      plans: new Set(['2026-12-07|P1|8th']),
      exam,
      watched: 3,
    });
    expect(facts.registers).toEqual([
      { classCode: '8th', openDays: 2, takenDays: 1, missed: ['2026-12-08'] },
    ]);
    // Monday: two lessons; Tuesday: one. One had a plan.
    expect(facts.plans).toEqual({ expected: 3, written: 1, missing: 2 });
    // Their subject only, in each class they teach it — English in 8th is not theirs.
    expect(
      facts.exam.map((c) => `${c.classCode} ${c.subject} ${c.average}`),
    ).toEqual(['7th Maths 20', '8th Mathematics 80']);
    expect(facts.videos).toEqual({ watched: 3 });
  });

  it('asks nothing of a person with no class and no lesson', () => {
    const facts = teacherFacts({
      employee: { id: 50, fullName: 'Guard' },
      slots,
      homerooms: [],
      open,
      taken: new Set(),
      plans: new Set(),
      exam,
      watched: 0,
    });
    expect(facts.registers).toEqual([]);
    expect(facts.plans).toEqual({ expected: 0, written: 0, missing: 0 });
    expect(facts.exam).toEqual([]);
  });
});
