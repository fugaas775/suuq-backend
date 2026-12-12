import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A teacher's note to the office about their own report — "that day I was
 * marked absent I was at the bureau" — and the office's answer to it. The
 * automatic report told a teacher to "tell the office" with nowhere in the
 * app to do it (teacher-account review, 2026-12-13).
 *
 * A new table only; nothing existing is altered.
 */
export class AddSchoolFeedbackNotes20261213090000
  implements MigrationInterface
{
  name = 'AddSchoolFeedbackNotes20261213090000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "pos_school_feedback_notes" (
        "id" SERIAL PRIMARY KEY,
        "branchId" integer NOT NULL,
        "employeeId" integer NOT NULL,
        "employeeName" varchar(160),
        "userId" integer,
        "body" text NOT NULL,
        "reply" text,
        "repliedByName" varchar(160),
        "repliedAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT now()
      )`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_pos_school_feedback_notes_branch" ON "pos_school_feedback_notes" ("branchId", "createdAt")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_pos_school_feedback_notes_employee" ON "pos_school_feedback_notes" ("branchId", "employeeId")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "pos_school_feedback_notes"`);
  }
}
