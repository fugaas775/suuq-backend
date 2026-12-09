import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Distribution plans: a store (a branch) sending planned quantities of its
 * titles to recipients that hold no account — districts, city
 * administrations, boarding schools — with a dispatch note per delivery and
 * the shortages and damage recorded when the signed note comes back.
 *
 * New tables only; nothing existing is altered.
 */
export class CreateDistributionPlans20261209090000
  implements MigrationInterface
{
  name = 'CreateDistributionPlans20261209090000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "distribution_plans" (
        "id" SERIAL PRIMARY KEY,
        "branchId" integer NOT NULL REFERENCES "branches"("id") ON DELETE CASCADE,
        "name" varchar(160) NOT NULL,
        "description" text,
        "createdByUserId" integer,
        "createdAt" timestamp NOT NULL DEFAULT now(),
        "updatedAt" timestamp NOT NULL DEFAULT now()
      )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_distribution_plans_branch_name" ON "distribution_plans" ("branchId", "name")`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "distribution_recipients" (
        "id" SERIAL PRIMARY KEY,
        "planId" integer NOT NULL REFERENCES "distribution_plans"("id") ON DELETE CASCADE,
        "serialNo" integer NOT NULL,
        "name" varchar(160) NOT NULL,
        "groupName" varchar(64) NOT NULL,
        "zone" varchar(96) NOT NULL,
        "category" varchar(160),
        "schoolCount" numeric(10,2),
        "contactName" varchar(160),
        "contactPhone" varchar(32),
        "branchId" integer,
        "createdAt" timestamp NOT NULL DEFAULT now(),
        "updatedAt" timestamp NOT NULL DEFAULT now()
      )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_distribution_recipients_plan_name" ON "distribution_recipients" ("planId", "name")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_distribution_recipients_plan_group" ON "distribution_recipients" ("planId", "groupName", "zone")`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "distribution_plan_titles" (
        "id" SERIAL PRIMARY KEY,
        "planId" integer NOT NULL REFERENCES "distribution_plans"("id") ON DELETE CASCADE,
        "productId" integer NOT NULL REFERENCES "product"("id") ON DELETE RESTRICT,
        "subject" varchar(96) NOT NULL,
        "grade" varchar(16) NOT NULL,
        "sortOrder" integer NOT NULL DEFAULT 0,
        "reserveQuantity" integer NOT NULL DEFAULT 0
      )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_distribution_plan_titles_plan_product" ON "distribution_plan_titles" ("planId", "productId")`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "distribution_plan_lines" (
        "id" SERIAL PRIMARY KEY,
        "planId" integer NOT NULL REFERENCES "distribution_plans"("id") ON DELETE CASCADE,
        "recipientId" integer NOT NULL REFERENCES "distribution_recipients"("id") ON DELETE CASCADE,
        "productId" integer NOT NULL REFERENCES "product"("id") ON DELETE RESTRICT,
        "plannedQuantity" integer NOT NULL CHECK ("plannedQuantity" >= 0)
      )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_distribution_plan_lines_recipient_product" ON "distribution_plan_lines" ("recipientId", "productId")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_distribution_plan_lines_plan" ON "distribution_plan_lines" ("planId")`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "distribution_consignments" (
        "id" SERIAL PRIMARY KEY,
        "consignmentNumber" varchar(64) NOT NULL UNIQUE,
        "planId" integer NOT NULL REFERENCES "distribution_plans"("id") ON DELETE RESTRICT,
        "recipientId" integer NOT NULL REFERENCES "distribution_recipients"("id") ON DELETE RESTRICT,
        "branchId" integer NOT NULL,
        "status" varchar(16) NOT NULL,
        "vehiclePlate" varchar(32),
        "driverName" varchar(160),
        "driverPhone" varchar(32),
        "note" text,
        "dispatchedByUserId" integer,
        "dispatchedAt" timestamp NOT NULL,
        "receivedByName" varchar(160),
        "receiptNote" text,
        "receivedByUserId" integer,
        "receivedAt" timestamp,
        "cancelledByUserId" integer,
        "cancelledAt" timestamp,
        "createdAt" timestamp NOT NULL DEFAULT now(),
        "updatedAt" timestamp NOT NULL DEFAULT now()
      )`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_distribution_consignments_plan_recipient" ON "distribution_consignments" ("planId", "recipientId")`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_distribution_consignments_plan_status" ON "distribution_consignments" ("planId", "status")`,
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "distribution_consignment_items" (
        "id" SERIAL PRIMARY KEY,
        "consignmentId" integer NOT NULL REFERENCES "distribution_consignments"("id") ON DELETE CASCADE,
        "productId" integer NOT NULL REFERENCES "product"("id") ON DELETE RESTRICT,
        "quantity" integer NOT NULL CHECK ("quantity" > 0),
        "shortQuantity" integer NOT NULL DEFAULT 0,
        "damagedQuantity" integer NOT NULL DEFAULT 0,
        CHECK ("shortQuantity" >= 0 AND "damagedQuantity" >= 0
               AND "shortQuantity" + "damagedQuantity" <= "quantity")
      )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_distribution_consignment_items" ON "distribution_consignment_items" ("consignmentId", "productId")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TABLE IF EXISTS "distribution_consignment_items"`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS "distribution_consignments"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "distribution_plan_lines"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "distribution_plan_titles"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "distribution_recipients"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "distribution_plans"`);
  }
}
