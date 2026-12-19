import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Counts, per day, the lesson-plan PDFs made in the English medium for the
 * grades public schools teach in Somali (KG–4 and 6) — how much the
 * English-medium private schools use the free maker (owner 2026-12-19).
 * One integer column on the counters table; nothing else changes.
 */
export class LessonPlanDownloadEnglish20261219090000
  implements MigrationInterface
{
  name = 'LessonPlanDownloadEnglish20261219090000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "lesson_plan_download_days" ADD COLUMN IF NOT EXISTS "english" integer NOT NULL DEFAULT 0`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "lesson_plan_download_days" DROP COLUMN IF EXISTS "english"`,
    );
  }
}
