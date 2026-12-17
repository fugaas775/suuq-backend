import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Weekly lesson plans teachers chose to share from the free maker at
 * pos.suuq-s.com/lesson-plans (owner 2026-12-16: "can we show in public
 * those plans created using this page"). Opt-in: the maker stores nothing
 * here unless the teacher taps Share.
 *
 * A new table only; nothing existing is altered.
 */
export class CreateSharedLessonPlans20261217090000
  implements MigrationInterface
{
  name = 'CreateSharedLessonPlans20261217090000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "shared_lesson_plans" (
        "id" SERIAL PRIMARY KEY,
        "grade" varchar(8) NOT NULL,
        "subjectKey" varchar(80) NOT NULL,
        "subjectLabel" varchar(80) NOT NULL,
        "bookId" varchar(40),
        "weekFrom" date NOT NULL,
        "school" varchar(120) NOT NULL,
        "district" varchar(80),
        "teacherName" varchar(80),
        "lang" varchar(4) NOT NULL DEFAULT 'so',
        "lessons" jsonb NOT NULL,
        "lessonCount" integer NOT NULL DEFAULT 0,
        "editedCount" integer NOT NULL DEFAULT 0,
        "clientId" varchar(64) NOT NULL,
        "ownerKey" varchar(64) NOT NULL,
        "reporters" jsonb NOT NULL DEFAULT '[]',
        "reportCount" integer NOT NULL DEFAULT 0,
        "hiddenAt" timestamptz,
        "hiddenReason" varchar(24),
        "createdAt" timestamptz NOT NULL DEFAULT now()
      )`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_shared_lesson_plans_browse" ON "shared_lesson_plans" ("grade", "weekFrom")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_shared_lesson_plans_client" ON "shared_lesson_plans" ("clientId", "createdAt")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "shared_lesson_plans"`);
  }
}
