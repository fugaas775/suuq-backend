import { LessonPlanStatsService } from './lesson-plan-stats.service';

describe('LessonPlanStatsService', () => {
  const query = jest.fn();
  const service = new LessonPlanStatsService({ query } as any);
  beforeEach(() => {
    query.mockReset();
    delete process.env.LESSON_PLAN_STATS_KEY;
    delete process.env.SHARED_LESSON_PLANS_MOD_KEY;
  });

  it('counts a download as one row of numbers and nothing else', async () => {
    query.mockResolvedValue([]);
    await service.recordDownload(true, 5);
    await service.recordDownload(false, 9999);
    await service.recordDownload(false, Number.NaN);
    expect(query).toHaveBeenCalledTimes(3);
    await service.recordDownload(false, 5, true);
    expect(query.mock.calls[3][1]).toEqual([0, 5, 1]);
    const [sql, first] = query.mock.calls[0];
    expect(sql).toContain('ON CONFLICT ("day") DO UPDATE');
    expect(sql).toContain('Africa/Addis_Ababa');
    expect(first).toEqual([1, 5, 0]);
    // Capped, and never anything but two numbers.
    expect(query.mock.calls[1][1]).toEqual([0, 200, 0]);
    expect(query.mock.calls[2][1]).toEqual([0, 0, 0]);
  });

  it('shows the numbers to the owner’s key only', async () => {
    await expect(service.summary('x'.repeat(24))).rejects.toMatchObject({
      status: 404,
    });
    process.env.LESSON_PLAN_STATS_KEY = 'the-owners-long-key-123';
    await expect(
      service.summary('a-wrong-long-key-456789'),
    ).rejects.toMatchObject({ status: 404 });
    expect(query).not.toHaveBeenCalled();

    query
      .mockResolvedValueOnce([
        {
          day: '2026-12-17',
          teachers: '12',
          downloads: '40',
          lessons: '210',
          english: '6',
        },
      ])
      .mockResolvedValueOnce([
        { teachers: '300', downloads: '900', lessons: '4500', english: '70' },
      ])
      .mockResolvedValueOnce([
        { teachers: '12', downloads: '40', lessons: '210' },
      ])
      .mockResolvedValueOnce([
        { teachers: '80', downloads: '500', lessons: '2600' },
      ]);
    await expect(service.summary('the-owners-long-key-123')).resolves.toEqual({
      totals: { teachers: 300, downloads: 900, lessons: 4500, english: 70 },
      today: { teachers: 12, downloads: 40, lessons: 210, english: 0 },
      week: { teachers: 80, downloads: 500, lessons: 2600, english: 0 },
      days: [
        {
          day: '2026-12-17',
          teachers: 12,
          downloads: 40,
          lessons: 210,
          english: 6,
        },
      ],
    });
  });

  it('gives anyone the totals, asking the database at most once a minute', async () => {
    const fresh = new LessonPlanStatsService({ query } as any);
    query.mockResolvedValue([
      { teachers: '7', downloads: '441', lessons: '3608' },
    ]);
    const t0 = 1_000_000;
    await expect(fresh.publicTotals(t0)).resolves.toEqual({
      teachers: 7,
      downloads: 441,
      lessons: 3608,
      english: 0,
    });
    await fresh.publicTotals(t0 + 30_000);
    expect(query).toHaveBeenCalledTimes(1);
    await fresh.publicTotals(t0 + 61_000);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('accepts the key under its older name', async () => {
    process.env.SHARED_LESSON_PLANS_MOD_KEY = 'the-owners-long-key-123';
    query.mockResolvedValue([]);
    await expect(
      service.summary('the-owners-long-key-123'),
    ).resolves.toMatchObject({
      totals: { teachers: 0, downloads: 0, lessons: 0, english: 0 },
      days: [],
    });
  });
});
