import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A school's medium of instruction: 'so' (Af-Soomaali) or 'en' (English).
 * Public schools teach KG–4 and Grade 6 in Somali; most private schools teach
 * the same curriculum in English (owner, 2026-12-19). The textbook lesson
 * plans follow it. One column on branches, Somali for every existing branch.
 */
export class AddBranchSchoolMedium20261219120000 implements MigrationInterface {
  name = 'AddBranchSchoolMedium20261219120000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "schoolMedium" varchar(4) NOT NULL DEFAULT 'so'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "branches" DROP COLUMN IF EXISTS "schoolMedium"`,
    );
  }
}
