import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Which video lessons a member of staff has opened — one row per person per
 * video, the first time they open it. Until now "watched" lived only in the
 * browser, so the school could not say whether a teacher had used the video
 * lessons at all (teacher feedback, 2026-12-12).
 *
 * A new table only; nothing existing is altered.
 */
export class AddSchoolVideoWatches20261212090000 implements MigrationInterface {
  name = 'AddSchoolVideoWatches20261212090000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "pos_school_video_watches" (
        "id" SERIAL PRIMARY KEY,
        "branchId" integer NOT NULL,
        "userId" integer NOT NULL,
        "videoId" varchar(120) NOT NULL,
        "watchedAt" timestamptz NOT NULL DEFAULT now()
      )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_pos_school_video_watches_person_video" ON "pos_school_video_watches" ("branchId", "userId", "videoId")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_pos_school_video_watches_branch_at" ON "pos_school_video_watches" ("branchId", "watchedAt")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "pos_school_video_watches"`);
  }
}
