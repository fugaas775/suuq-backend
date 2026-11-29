import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Teachers asking the office to reopen a class's published term. One row per
 * request, never deleted. No backfill.
 */
export class AddSchoolMarksReopenRequests20261129090000
  implements MigrationInterface
{
  name = 'AddSchoolMarksReopenRequests20261129090000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "pos_school_marks_reopen_requests" (
        "id" BIGSERIAL PRIMARY KEY,
        "branchId" integer NOT NULL,
        "classCode" character varying(64) NOT NULL,
        "term" character varying(32) NOT NULL,
        "status" character varying(12) NOT NULL DEFAULT 'PENDING',
        "reason" text,
        "requestedByUserId" integer,
        "requestedByName" character varying(160),
        "decidedByName" character varying(160),
        "decidedAt" TIMESTAMP WITH TIME ZONE,
        "decisionNote" text,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_pos_school_marks_reopen_branch_status"
        ON "pos_school_marks_reopen_requests" ("branchId", "status")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TABLE IF EXISTS "pos_school_marks_reopen_requests"`,
    );
  }
}
