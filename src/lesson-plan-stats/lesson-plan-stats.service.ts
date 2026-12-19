import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, timingSafeEqual } from 'crypto';
import { Repository } from 'typeorm';
import { LessonPlanDownloadDay } from './lesson-plan-download-day.entity';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const TODAY = `(now() AT TIME ZONE 'Africa/Addis_Ababa')::date`;

export interface PlanCounts {
  teachers: number;
  downloads: number;
  lessons: number;
  /** Downloads in the English medium (an English-medium private school). */
  english: number;
}

@Injectable()
export class LessonPlanStatsService {
  constructor(
    @InjectRepository(LessonPlanDownloadDay)
    private readonly days: Repository<LessonPlanDownloadDay>,
  ) {}

  /** A PDF was made: today's numbers go up. Nothing else is written. */
  async recordDownload(
    first: boolean,
    lessons: number,
    english = false,
  ): Promise<void> {
    const n = Number.isFinite(lessons)
      ? Math.max(0, Math.min(200, Math.trunc(lessons)))
      : 0;
    await this.days.query(
      `INSERT INTO "lesson_plan_download_days" ("day", "downloads", "newTeachers", "lessons", "english")
       VALUES (${TODAY}, 1, $1, $2, $3)
       ON CONFLICT ("day") DO UPDATE SET
         "downloads" = "lesson_plan_download_days"."downloads" + 1,
         "newTeachers" = "lesson_plan_download_days"."newTeachers" + EXCLUDED."newTeachers",
         "lessons" = "lesson_plan_download_days"."lessons" + EXCLUDED."lessons",
         "english" = "lesson_plan_download_days"."english" + EXCLUDED."english",
         "updatedAt" = now()`,
      [first ? 1 : 0, n, english ? 1 : 0],
    );
  }

  /**
   * The totals anyone may see — shown on the maker's own page. Numbers only,
   * and remembered for a minute so a busy morning costs one query, not one
   * per visitor.
   */
  private publicCache: { at: number; value: PlanCounts } | null = null;

  async publicTotals(now = Date.now()): Promise<PlanCounts> {
    if (this.publicCache && now - this.publicCache.at < 60_000) {
      return this.publicCache.value;
    }
    const value = await this.sum('TRUE');
    this.publicCache = { at: now, value };
    return value;
  }

  private assertOwner(key: string) {
    const expected =
      process.env.LESSON_PLAN_STATS_KEY ||
      process.env.SHARED_LESSON_PLANS_MOD_KEY ||
      '';
    const a = Buffer.from(sha(String(key || '')));
    const b = Buffer.from(sha(expected));
    // No key on the server means nobody may read: say nothing is here.
    if (expected.length < 16 || !timingSafeEqual(a, b)) {
      throw new NotFoundException();
    }
  }

  private async sum(where: string): Promise<PlanCounts> {
    const rows: Array<Record<string, string | null>> = await this.days.query(
      `SELECT COALESCE(SUM("newTeachers"), 0) AS teachers,
              COALESCE(SUM("downloads"), 0) AS downloads,
              COALESCE(SUM("lessons"), 0) AS lessons,
              COALESCE(SUM("english"), 0) AS english
         FROM "lesson_plan_download_days" WHERE ${where}`,
    );
    const row = rows[0] || {};
    return {
      teachers: Number(row.teachers || 0),
      downloads: Number(row.downloads || 0),
      lessons: Number(row.lessons || 0),
      english: Number(row.english || 0),
    };
  }

  /** The owner's numbers: all time, today, the last seven days, and by day. */
  async summary(key: string) {
    this.assertOwner(key);
    const days: Array<Record<string, string>> = await this.days.query(
      `SELECT to_char("day", 'YYYY-MM-DD') AS day, "newTeachers" AS teachers, "downloads", "lessons", "english"
         FROM "lesson_plan_download_days" ORDER BY "day" DESC LIMIT 90`,
    );
    return {
      totals: await this.sum('TRUE'),
      today: await this.sum(`"day" = ${TODAY}`),
      week: await this.sum(`"day" > ${TODAY} - 7`),
      days: days.map((d) => ({
        day: d.day,
        teachers: Number(d.teachers),
        downloads: Number(d.downloads),
        lessons: Number(d.lessons),
        english: Number(d.english || 0),
      })),
    };
  }
}
