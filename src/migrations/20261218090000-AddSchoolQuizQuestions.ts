import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The item banks' questions, held in Suuq POS (owner 2026-12-18): the first
 * step to exams a teacher plans and a pupil sits inside the app. Empty on
 * creation — the questions are imported from each bank's Google Form by an
 * admin, and the answers from the answer-key file.
 */
export class AddSchoolQuizQuestions20261218090000
  implements MigrationInterface
{
  name = 'AddSchoolQuizQuestions20261218090000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "pos_school_quiz_questions" (
        "id" BIGSERIAL PRIMARY KEY,
        "resourceId" bigint NOT NULL REFERENCES "pos_school_curriculum_resources" ("id") ON DELETE CASCADE,
        "position" integer NOT NULL,
        "prompt" text NOT NULL,
        "options" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "correctIndex" integer,
        "sourceItemId" character varying(40),
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_pos_school_quiz_questions_position"
        ON "pos_school_quiz_questions" ("resourceId", "position")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "pos_school_quiz_questions"`);
  }
}
