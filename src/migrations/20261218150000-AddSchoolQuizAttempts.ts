import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A pupil's sittings of the in-app quizzes, marked here (owner 2026-12-18:
 * Suuq POS with no outside links — the quizzes stop being Google Forms).
 */
export class AddSchoolQuizAttempts20261218150000 implements MigrationInterface {
  name = 'AddSchoolQuizAttempts20261218150000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "pos_school_quiz_attempts" (
        "id" BIGSERIAL PRIMARY KEY,
        "resourceId" bigint NOT NULL REFERENCES "pos_school_curriculum_resources" ("id") ON DELETE CASCADE,
        "branchId" integer NOT NULL,
        "folioId" bigint NOT NULL,
        "answers" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "score" integer NOT NULL,
        "total" integer NOT NULL,
        "takenBy" character varying(12) NOT NULL,
        "submittedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_pos_school_quiz_attempts_pupil"
        ON "pos_school_quiz_attempts" ("folioId", "resourceId")
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_pos_school_quiz_attempts_branch"
        ON "pos_school_quiz_attempts" ("branchId", "resourceId")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "pos_school_quiz_attempts"`);
  }
}
