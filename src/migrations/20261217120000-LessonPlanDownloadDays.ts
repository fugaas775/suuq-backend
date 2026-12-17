import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The owner does not want to keep teachers' plans on the server, only to
 * know how many teachers the free lesson-plan maker helped (2026-12-17).
 *
 * - Adds "lesson_plan_download_days": one row of counters per day.
 * - Retires "shared_lesson_plans" (the public gallery, live for an hour and
 *   switched off the same day): dropped when it is empty, otherwise kept
 *   under a backup name so nothing a teacher shared is destroyed.
 */
export class LessonPlanDownloadDays20261217120000
  implements MigrationInterface
{
  name = 'LessonPlanDownloadDays20261217120000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "lesson_plan_download_days" (
        "day" date PRIMARY KEY,
        "downloads" integer NOT NULL DEFAULT 0,
        "newTeachers" integer NOT NULL DEFAULT 0,
        "lessons" integer NOT NULL DEFAULT 0,
        "updatedAt" timestamptz NOT NULL DEFAULT now()
      )`);
    await queryRunner.query(`
      DO $$
      BEGIN
        IF to_regclass('public.shared_lesson_plans') IS NOT NULL THEN
          IF (SELECT count(*) FROM "shared_lesson_plans") = 0 THEN
            DROP TABLE "shared_lesson_plans";
          ELSE
            ALTER TABLE "shared_lesson_plans" RENAME TO "shared_lesson_plans_bak_20261217";
          END IF;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "lesson_plan_download_days"`);
  }
}
