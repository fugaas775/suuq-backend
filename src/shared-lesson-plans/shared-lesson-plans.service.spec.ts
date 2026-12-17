import { SharedLessonPlan } from './entities/shared-lesson-plan.entity';
import {
  REPORTS_TO_HIDE,
  SHARES_PER_DAY,
  SharedLessonPlansService,
} from './shared-lesson-plans.service';

/** Just enough of a repository to hold rows in memory. */
function fakeRepo() {
  const rows: SharedLessonPlan[] = [];
  let nextId = 1;
  const matches = (row: any, where: any) =>
    Object.entries(where).every(([k, v]: [string, any]) => {
      if (v && typeof v === 'object' && v.type === 'isNull')
        return row[k] == null;
      if (v && typeof v === 'object' && v.type === 'moreThan')
        return row[k] > v.value;
      return row[k] === v;
    });
  return {
    rows,
    create: (fields: any) => ({ ...fields }),
    save: async (row: any) => {
      const saved = {
        reporters: [],
        reportCount: 0,
        hiddenAt: null,
        hiddenReason: null,
        createdAt: new Date(),
        ...row,
        id: nextId++,
      };
      rows.push(saved);
      return saved;
    },
    findOne: async ({ where }: any) =>
      rows.find((r) => matches(r, where)) || null,
    count: async ({ where }: any) =>
      rows.filter((r) => matches(r, where)).length,
    update: async (id: number, fields: any) => {
      Object.assign(rows.find((r) => r.id === id) as any, fields);
    },
    delete: async (id: number) => {
      rows.splice(
        rows.findIndex((r) => r.id === id),
        1,
      );
    },
  };
}

const NOW = new Date('2026-12-17T08:00:00Z');
const plan = (over: Record<string, unknown> = {}) =>
  ({
    grade: '4',
    subjectKey: 'G4_Xisaab',
    subjectLabel: 'Mathematics',
    bookId: 'G4_Xisaab',
    weekFrom: '2026-12-14',
    school: '  Dugsiga   Hodan ',
    clientId: 'phone-aaaaaaaaaaaa',
    lessons: [
      {
        day: '2026-12-14',
        topic: '3.7 Isugeynta',
        objectives: 'a\nb',
        activities: 'T: …',
      },
      { day: '2026-12-15', topic: 'Mine\u0007', activities: 'x', edited: true },
    ],
    ...over,
  }) as any;

describe('SharedLessonPlansService', () => {
  let repo: ReturnType<typeof fakeRepo>;
  let service: SharedLessonPlansService;
  beforeEach(() => {
    repo = fakeRepo();
    service = new SharedLessonPlansService(repo as any);
    delete process.env.SHARED_LESSON_PLANS_MOD_KEY;
  });

  it('shares a week as plain text, with no teacher name unless one was sent', async () => {
    const out = await service.share(plan(), NOW);
    expect(out).toMatchObject({ id: 1, replaced: false });
    expect(out.ownerToken).toMatch(/^[a-f0-9]{48}$/);
    const row = repo.rows[0];
    expect(row.school).toBe('Dugsiga Hodan');
    expect(row.teacherName).toBeNull();
    expect(row.lessons[0].objectives).toBe('a\nb');
    expect(row.lessons[1].topic).toBe('Mine');
    expect(row).toMatchObject({ lessonCount: 2, editedCount: 1, lang: 'so' });
    // The token itself is never stored.
    expect(JSON.stringify(row)).not.toContain(out.ownerToken);
  });

  it('shows the teacher’s name only when it was sent', async () => {
    await service.share(plan({ teacherName: ' Hodan Cali ' }), NOW);
    expect(repo.rows[0].teacherName).toBe('Hodan Cali');
  });

  it('replaces the same class and week from the same phone instead of adding a copy', async () => {
    await service.share(plan(), NOW);
    const again = await service.share(
      plan({ lessons: [{ day: '2026-12-16', topic: 'Changed' }] }),
      NOW,
    );
    expect(again).toMatchObject({ id: 1, replaced: true });
    expect(repo.rows).toHaveLength(1);
    expect(repo.rows[0].lessons[0].topic).toBe('Changed');
  });

  it('refuses a week that is not a Monday, is far away, is empty, or holds a stray day', async () => {
    await expect(
      service.share(plan({ weekFrom: '2026-12-15' }), NOW),
    ).rejects.toThrow('Monday');
    await expect(
      service.share(plan({ weekFrom: '2027-12-13' }), NOW),
    ).rejects.toThrow('too far');
    await expect(
      service.share(
        plan({ lessons: [{ day: '2026-12-14', topic: '  ' }] }),
        NOW,
      ),
    ).rejects.toThrow('nothing to share');
    await expect(
      service.share(
        plan({ lessons: [{ day: '2026-12-22', topic: 'x' }] }),
        NOW,
      ),
    ).rejects.toThrow('outside its week');
    expect(repo.rows).toHaveLength(0);
  });

  it('stops a phone that shares too many plans in a day', async () => {
    for (let i = 0; i < SHARES_PER_DAY; i += 1) {
      await service.share(plan({ subjectKey: `s${i}` }), NOW);
    }
    await expect(
      service.share(plan({ subjectKey: 'one-more' }), NOW),
    ).rejects.toMatchObject({
      status: 429,
    });
    // Another phone is not affected.
    await service.share(plan({ clientId: 'phone-bbbbbbbbbbbb' }), NOW);
  });

  it('lets only the teacher who shared it remove it', async () => {
    const { id, ownerToken } = await service.share(plan(), NOW);
    await expect(service.remove(id, 'f'.repeat(48))).rejects.toMatchObject({
      status: 403,
    });
    expect(repo.rows).toHaveLength(1);
    await expect(service.remove(id, ownerToken)).resolves.toEqual({
      removed: true,
    });
    expect(repo.rows).toHaveLength(0);
  });

  it('hides a plan once enough different people report it; one person counts once', async () => {
    const { id } = await service.share(plan(), NOW);
    await service.report(id, '10.0.0.1');
    await service.report(id, '10.0.0.1');
    expect(repo.rows[0]).toMatchObject({ reportCount: 1, hiddenAt: null });
    for (let i = 2; i <= REPORTS_TO_HIDE; i += 1)
      await service.report(id, `10.0.0.${i}`);
    expect(repo.rows[0].reportCount).toBe(REPORTS_TO_HIDE);
    expect(repo.rows[0].hiddenReason).toBe('reports');
    await expect(service.get(id)).rejects.toMatchObject({ status: 404 });
    // No raw address is kept.
    expect(JSON.stringify(repo.rows[0].reporters)).not.toContain('10.0.0');
  });

  it('gives the owner a switch, and nobody else', async () => {
    const { id } = await service.share(plan(), NOW);
    // No key on the server: the switch does not exist.
    await expect(
      service.moderate(id, 'x'.repeat(20), true),
    ).rejects.toMatchObject({ status: 404 });
    process.env.SHARED_LESSON_PLANS_MOD_KEY = 'the-owners-long-key-123';
    await expect(
      service.moderate(id, 'a-wrong-long-key-456789', true),
    ).rejects.toMatchObject({
      status: 404,
    });
    await service.moderate(id, 'the-owners-long-key-123', true);
    expect(repo.rows[0].hiddenReason).toBe('moderator');
    await service.moderate(id, 'the-owners-long-key-123', false);
    expect(repo.rows[0]).toMatchObject({ hiddenAt: null, reportCount: 0 });
    await expect(service.get(id)).resolves.toMatchObject({
      id,
      school: 'Dugsiga Hodan',
    });
  });
});
