import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Where a question's answer came from and whether a person has checked it
 * (owner 2026-12-18: no Google Forms or scripts — the answers are suggested
 * here and "teachers check"). NONE: no answer. SUGGESTED: an answer nobody
 * has confirmed. CHECKED: a teacher or an admin set or confirmed it.
 */
export class AddQuizAnswerStatus20261218120000 implements MigrationInterface {
  name = 'AddQuizAnswerStatus20261218120000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "pos_school_quiz_questions"
        ADD COLUMN IF NOT EXISTS "answerStatus" character varying(12) NOT NULL DEFAULT 'NONE',
        ADD COLUMN IF NOT EXISTS "answerUnsure" boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS "checkedByName" character varying(160),
        ADD COLUMN IF NOT EXISTS "checkedAt" TIMESTAMP WITH TIME ZONE
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "pos_school_quiz_questions"
        DROP COLUMN IF EXISTS "checkedAt",
        DROP COLUMN IF EXISTS "checkedByName",
        DROP COLUMN IF EXISTS "answerUnsure",
        DROP COLUMN IF EXISTS "answerStatus"
    `);
  }
}
