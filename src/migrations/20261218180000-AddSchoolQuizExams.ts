import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Planned exams: a teacher sets one of the shelf's quizzes for a class to
 * sit between two times, timed, with a number of tries (owner 2026-12-18).
 */
export class AddSchoolQuizExams20261218180000 implements MigrationInterface {
  name = 'AddSchoolQuizExams20261218180000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "pos_school_quiz_exams" (
        "id" BIGSERIAL PRIMARY KEY,
        "branchId" integer NOT NULL,
        "resourceId" bigint NOT NULL REFERENCES "pos_school_curriculum_resources" ("id") ON DELETE CASCADE,
        "classCode" character varying(64) NOT NULL,
        "subject" character varying(120) NOT NULL,
        "title" character varying(200) NOT NULL,
        "opensAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "closesAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "minutes" integer,
        "maxAttempts" integer NOT NULL DEFAULT 1,
        "employeeId" integer,
        "teacherName" character varying(160),
        "createdByUserId" integer,
        "isActive" boolean NOT NULL DEFAULT true,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_pos_school_quiz_exams_branch_class"
        ON "pos_school_quiz_exams" ("branchId", "classCode")
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "pos_school_quiz_exam_starts" (
        "id" BIGSERIAL PRIMARY KEY,
        "examId" bigint NOT NULL REFERENCES "pos_school_quiz_exams" ("id") ON DELETE CASCADE,
        "branchId" integer NOT NULL,
        "folioId" bigint NOT NULL,
        "tryNo" integer NOT NULL,
        "seed" integer NOT NULL,
        "takenBy" character varying(12) NOT NULL,
        "attemptId" bigint,
        "startedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_pos_school_quiz_exam_starts_try"
        ON "pos_school_quiz_exam_starts" ("examId", "folioId", "tryNo")
    `);
    await queryRunner.query(`
      ALTER TABLE "pos_school_quiz_attempts"
        ADD COLUMN IF NOT EXISTS "examId" bigint
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_pos_school_quiz_attempts_exam"
        ON "pos_school_quiz_attempts" ("examId")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_pos_school_quiz_attempts_exam"`,
    );
    await queryRunner.query(
      `ALTER TABLE "pos_school_quiz_attempts" DROP COLUMN IF EXISTS "examId"`,
    );
    await queryRunner.query(
      `DROP TABLE IF EXISTS "pos_school_quiz_exam_starts"`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS "pos_school_quiz_exams"`);
  }
}
