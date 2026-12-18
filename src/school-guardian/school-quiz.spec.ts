import { markSitting, shownOrder } from './school-quiz.policy';
import { SchoolQuizService } from './school-quiz.service';

const Q = (id: number, correctIndex: number | null, status = 'CHECKED') => ({
  id,
  resourceId: 7,
  position: id,
  prompt: `Q${id}`,
  options: ['a', 'b', 'c', 'd'],
  correctIndex,
  answerStatus: status,
});

describe('the order a pupil sees the choices in', () => {
  it('is a shuffle of all the choices, the same for the same paper', () => {
    const order = shownOrder(12345, 9, 4);
    expect([...order].sort()).toEqual([0, 1, 2, 3]);
    expect(shownOrder(12345, 9, 4)).toEqual(order);
  });

  it('moves the right answer about: not the second place most of the time', () => {
    // The bank's own answers sit at index 1 more than half the time.
    let second = 0;
    for (let seed = 1; seed <= 400; seed += 1)
      if (shownOrder(seed, 3, 4).indexOf(1) === 1) second += 1;
    expect(second).toBeGreaterThan(60);
    expect(second).toBeLessThan(140);
  });
});

describe('marking a sitting', () => {
  it('marks by the position the pupil picked in the order they were shown', () => {
    const seed = 77;
    const questions = [Q(1, 2), Q(2, 0)];
    const rightPos = (q: any) =>
      shownOrder(seed, q.id, 4).indexOf(q.correctIndex);
    const wrongPos = (q: any) => (rightPos(q) + 1) % 4;
    const out = markSitting(questions, seed, {
      1: rightPos(questions[0]),
      2: wrongPos(questions[1]),
    });
    expect(out).toMatchObject({ score: 1, total: 2 });
    expect(out.answers['1']).toBe(2);
    expect(out.review[0]).toMatchObject({
      right: true,
      chosen: rightPos(questions[0]),
      correct: rightPos(questions[0]),
    });
    expect(out.review[1].right).toBe(false);
    // The review lists the choices as the pupil saw them.
    expect(out.review[0].options[out.review[0].correct]).toBe('c');
  });

  it('counts a blank, or anything that is not one of the choices, as wrong', () => {
    const out = markSitting([Q(1, 2), Q(2, 0), Q(3, 1)], 5, {
      1: '',
      2: 9,
      3: 'x',
    });
    expect(out.score).toBe(0);
    expect(out.answers).toEqual({ 1: null, 2: null, 3: null });
    expect(markSitting([Q(1, 2)], 5, null).score).toBe(0);
  });
});

function setup(rows: any[]) {
  const saved: any[] = [];
  const resources: any = {
    findOne: async ({ where }: any) =>
      where.id === 7
        ? { id: 7, subject: 'Mathematics', title: 'Unit 1' }
        : null,
  };
  const questions: any = { find: async () => rows };
  const attempts: any = {
    create: (r: any) => ({ ...r }),
    save: async (r: any) => {
      saved.push(r);
      return { id: saved.length, ...r };
    },
  };
  return { svc: new SchoolQuizService(resources, questions, attempts), saved };
}

describe('sitting a quiz inside Suuq POS (owner 2026-12-18)', () => {
  it('hands out a paper without the answers, and refuses a quiz whose answers are not all checked', async () => {
    const ready = setup([Q(1, 2), Q(2, 0)]);
    const paper = await ready.svc.paper(7);
    expect(paper.questions).toHaveLength(2);
    expect(JSON.stringify(paper)).not.toContain('correctIndex');
    expect([...paper.questions[0].options].sort()).toEqual([
      'a',
      'b',
      'c',
      'd',
    ]);

    const pending = setup([Q(1, 2), Q(2, 0, 'SUGGESTED')]);
    await expect(pending.svc.paper(7)).rejects.toThrow('not ready yet');
    await expect(
      pending.svc.submit(
        7,
        { branchId: 128, folioId: 5, takenBy: 'STUDENT' },
        { seed: 1, answers: {} },
      ),
    ).rejects.toThrow('not ready yet');
    await expect(setup([]).svc.paper(7)).rejects.toThrow('not ready yet');
    await expect(ready.svc.paper(8)).rejects.toThrow('no longer on the shelf');
  });

  it('marks a paper handed in, records it against the pupil, and shows the review', async () => {
    const { svc, saved } = setup([Q(1, 2), Q(2, 0)]);
    const paper = await svc.paper(7);
    const pick = (qid: number, text: string) =>
      paper.questions.find((q) => q.id === qid).options.indexOf(text);
    const out = await svc.submit(
      7,
      { branchId: 128, folioId: 5, takenBy: 'GUARDIAN' },
      { seed: paper.seed, answers: { 1: pick(1, 'c'), 2: pick(2, 'b') } },
    );
    expect(out).toMatchObject({ score: 1, total: 2, percent: 50 });
    expect(saved[0]).toMatchObject({
      resourceId: 7,
      branchId: 128,
      folioId: 5,
      takenBy: 'GUARDIAN',
      score: 1,
      total: 2,
      answers: { 1: 2, 2: 1 },
    });
  });
});
