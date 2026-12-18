import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The Distribution page and its server side are removed (owner 2026-12-18),
 * and with them the Education Bureau's textbook plan they held: one plan, its
 * recipients, titles and lines. Nothing had been dispatched.
 *
 * Each table is first copied to `backup_<table>_20261218` (rows only, no
 * constraints), so the plan can be read or restored by hand if ever needed.
 * `down` does not rebuild the feature; restore from those copies.
 */
const TABLES = [
  'distribution_consignment_items',
  'distribution_consignments',
  'distribution_plan_lines',
  'distribution_plan_titles',
  'distribution_recipients',
  'distribution_plans',
];

export class DropDistributionPlans20261218200000 implements MigrationInterface {
  name = 'DropDistributionPlans20261218200000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const table of TABLES) {
      const [{ present }] = await queryRunner.query(
        `SELECT to_regclass($1) IS NOT NULL AS present`,
        [`public.${table}`],
      );
      if (!present) continue;
      await queryRunner.query(
        `CREATE TABLE IF NOT EXISTS "backup_${table}_20261218" AS TABLE "${table}"`,
      );
    }
    for (const table of TABLES) {
      await queryRunner.query(`DROP TABLE IF EXISTS "${table}"`);
    }
  }

  public async down(): Promise<void> {
    // Deliberately empty: the rows are kept in backup_<table>_20261218.
  }
}
