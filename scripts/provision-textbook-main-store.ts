/**
 * Provision the Regional Main Store for textbook distribution, and load a
 * distribution plan into it.
 *
 * The Curriculum Development and Implementation Directorate sends textbooks
 * from one regional store to districts and city administrations. Only the
 * store holds stock and only the Directorate's own people use the system, so:
 *
 *   - the Bureau is a tenant of its own, and the store is ONE branch on it,
 *     RETAIL format — the format with the full stock ledger;
 *   - the districts are recipients on the plan, not branches. They have no
 *     login and no shelf, and 144 branches would mean 144 subscriptions for
 *     accounts nobody signs in to.
 *
 * What it writes, in order:
 *   1. the tenant, with POS_CORE and INVENTORY_CORE;
 *   2. the store branch (matched by code), owned by --owner;
 *   3. a complimentary subscription — a government store is not sold a seat.
 *      The branch carries a 100 % discount, which the nightly complimentary
 *      renewal keeps alive;
 *   4. one product per title, with the quantity available as opening stock,
 *      through VendorService so the stock arrives via the inventory ledger.
 *      Left as drafts: nothing here is for sale, and a draft stays off the
 *      marketplace;
 *   5. the plan — titles, recipients, and what each recipient is owed.
 *
 * Idempotent: tenant by name, branch by code, product by name on the branch,
 * plan by name, recipient by name. Re-running corrects the plan in place and
 * never touches stock that already exists or anything already dispatched.
 *
 * DRY RUN by default; pass --execute to write.
 *   node --env-file=.env -r ts-node/register -r tsconfig-paths/register \
 *     scripts/provision-textbook-main-store.ts --owner=<email> [--execute]
 *
 * Options:
 *   --owner=<email>   required. The account that owns the store.
 *   --data=<path>     the plan file (default scripts/data/etol-textbooks-2026-plan.json)
 *   --code=<code>     the store's branch code (default SRSEB-MAIN-STORE)
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { UserRole } from '../src/auth/roles.enum';
import { DistributionService } from '../src/distribution/distribution.service';
import { RetailModule } from '../src/retail/entities/tenant-module-entitlement.entity';
import { RetailEntitlementsService } from '../src/retail/retail-entitlements.service';
import { UsersService } from '../src/users/users.service';
import { VendorService } from '../src/vendor/vendor.service';

const EXECUTE = process.argv.includes('--execute');
const arg = (n: string) => {
  const f = process.argv.find((a) => a.startsWith(`--${n}=`));
  return f ? f.slice(`--${n}=`.length) : null;
};

const OWNER_EMAIL = (arg('owner') || '').trim().toLowerCase();
const DATA_PATH = resolve(
  arg('data') || `${__dirname}/data/etol-textbooks-2026-plan.json`,
);
const STORE_CODE = (arg('code') || 'SRSEB-MAIN-STORE').toUpperCase();

const TENANT_NAME =
  'Somali Regional State Education Bureau — Curriculum Directorate';
const STORE_NAME = 'Regional Main Store — Textbooks';
const PROVISION_REASON =
  'Government textbook store provisioned by the platform owner; the Education Bureau does not buy a POS seat.';

type PlanFile = {
  plan: string;
  description?: string;
  titles: Array<{
    sku: string;
    subject: string;
    grade: string;
    name: string;
    available: number;
    planned: number;
  }>;
  recipients: Array<{
    sn: number;
    group: string;
    zone: string;
    name: string;
    category?: string;
    schools?: number;
    /** One quantity per title, in the titles' order. */
    q: number[];
  }>;
};

function readPlan(): PlanFile {
  const data = JSON.parse(readFileSync(DATA_PATH, 'utf8')) as PlanFile;
  // The file is the allocation; refuse one that does not add up to itself
  // rather than load a plan nobody can reconcile afterwards.
  data.titles.forEach((title, i) => {
    const sum = data.recipients.reduce((s, r) => s + (r.q[i] || 0), 0);
    if (sum !== title.planned) {
      throw new Error(
        `"${title.name}": recipients add up to ${sum}, the plan says ${title.planned}`,
      );
    }
    if (sum > title.available) {
      throw new Error(
        `"${title.name}": plan sends ${sum} but only ${title.available} are available`,
      );
    }
  });
  for (const r of data.recipients) {
    if (r.q.length !== data.titles.length) {
      throw new Error(`"${r.name}" does not have one quantity per title`);
    }
  }
  return data;
}

async function main() {
  if (!OWNER_EMAIL) {
    throw new Error(
      'Pass --owner=<email>. A store with no owner is invisible to every user on the platform.',
    );
  }
  const data = readPlan();
  const totalAvailable = data.titles.reduce((s, t) => s + t.available, 0);
  const totalPlanned = data.titles.reduce((s, t) => s + t.planned, 0);

  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  const db = app.get(DataSource);
  const users = app.get(UsersService);
  const vendor = app.get(VendorService);
  const entitlements = app.get(RetailEntitlementsService);
  const distribution = app.get(DistributionService);

  console.log(
    `\n[main-store] ${EXECUTE ? 'EXECUTING' : 'DRY RUN — pass --execute to write'}`,
  );
  console.log(`[main-store] plan   : ${data.plan}`);
  console.log(
    `[main-store] titles : ${data.titles.length}, ${totalAvailable.toLocaleString()} copies in store`,
  );
  console.log(
    `[main-store] sending: ${totalPlanned.toLocaleString()} to ${data.recipients.length} recipients, ` +
      `${(totalAvailable - totalPlanned).toLocaleString()} stay\n`,
  );

  try {
    // ── 1. Owner ──────────────────────────────────────────────────────────
    let owner = await users.findByEmail(OWNER_EMAIL);
    if (owner) {
      console.log(`  owner exists          id=${owner.id}`);
    } else if (EXECUTE) {
      owner = await users.create({
        email: OWNER_EMAIL,
        displayName: 'Curriculum Directorate',
        roles: [UserRole.CUSTOMER],
        isActive: true,
      } as any);
      console.log(`  owner created         id=${owner.id}`);
    } else {
      console.log(`  owner would be created (${OWNER_EMAIL})`);
    }

    // ── 2. Tenant ─────────────────────────────────────────────────────────
    let tenant = (
      await db.query(`SELECT id FROM retail_tenants WHERE name = $1`, [
        TENANT_NAME,
      ])
    )?.[0];
    if (tenant) {
      console.log(`  tenant exists         id=${tenant.id}`);
    } else if (EXECUTE && owner) {
      tenant = (
        await db.query(
          `INSERT INTO retail_tenants (name, status, "billingEmail", "defaultCurrency", "ownerUserId", "createdAt", "updatedAt")
           VALUES ($1, 'ACTIVE', $2, 'ETB', $3, now(), now()) RETURNING id`,
          [TENANT_NAME, OWNER_EMAIL, owner.id],
        )
      )[0];
      console.log(`  tenant created        id=${tenant.id}`);
    } else {
      console.log(`  tenant would be created ("${TENANT_NAME}")`);
    }

    if (EXECUTE && tenant) {
      for (const module of [
        RetailModule.POS_CORE,
        RetailModule.INVENTORY_CORE,
      ]) {
        await entitlements.upsertModuleEntitlement(tenant.id, module, {
          enabled: true,
          reason: PROVISION_REASON,
        } as any);
      }
      console.log('  entitlements          POS_CORE, INVENTORY_CORE');
    }

    // ── 3. The store ──────────────────────────────────────────────────────
    let branch = (
      await db.query(
        `SELECT id, "retailTenantId", "ownerId" FROM branches WHERE code = $1`,
        [STORE_CODE],
      )
    )?.[0];
    if (branch) {
      console.log(`  store exists          id=${branch.id} (${STORE_CODE})`);
    } else if (EXECUTE && tenant && owner) {
      branch = (
        await db.query(
          `INSERT INTO branches (name, code, "serviceFormat", "retailTenantId", "ownerId", "isActive",
                                 city, country, timezone, "taxEnabled", "taxRate", "taxInclusive",
                                 "subscriptionDiscountPercent", "subscriptionDiscountReason",
                                 "createdAt", "updatedAt")
           VALUES ($1, $2, 'RETAIL', $3, $4, true, 'Jigjiga', 'ET', 'Africa/Addis_Ababa',
                   false, 0, false, 100, $5, now(), now())
           RETURNING id, "retailTenantId", "ownerId"`,
          [STORE_NAME, STORE_CODE, tenant.id, owner.id, PROVISION_REASON],
        )
      )[0];
      console.log(`  store created         id=${branch.id} (${STORE_CODE})`);
    } else {
      console.log(`  store would be created ("${STORE_NAME}", RETAIL)`);
    }

    if (branch && owner && Number(branch.ownerId) !== Number(owner.id)) {
      throw new Error(
        `Branch ${STORE_CODE} belongs to user ${branch.ownerId}, not ${OWNER_EMAIL}. Refusing to load a plan into someone else's store.`,
      );
    }

    // ── 4. Subscription — without it no POS route opens for the branch ───
    if (EXECUTE && tenant && branch) {
      const existing = (
        await db.query(
          `SELECT id, status FROM tenant_subscriptions WHERE "tenantId" = $1 AND "branchId" = $2 LIMIT 1`,
          [tenant.id, branch.id],
        )
      )?.[0];
      if (existing) {
        console.log(
          `  subscription exists   id=${existing.id} (${existing.status})`,
        );
      } else {
        const startsAt = new Date();
        const endsAt = new Date(startsAt);
        endsAt.setFullYear(endsAt.getFullYear() + 1);
        const [sub] = await db.query(
          `INSERT INTO tenant_subscriptions
             ("tenantId", "planCode", status, "billingInterval", amount, currency,
              "periodMonths", "amountTotal", "branchId", "startsAt", "endsAt",
              "autoRenew", metadata, "createdAt", "updatedAt")
           VALUES ($1, 'POS_BRANCH_1Y', 'ACTIVE', 'ONE_YEAR', 0, 'ETB',
                   12, 0, $2, $3, $4, false, $5::jsonb, now(), now())
           RETURNING id`,
          [
            tenant.id,
            branch.id,
            startsAt,
            endsAt,
            JSON.stringify({
              fundingMode: 'MANUAL_PROVISION',
              reason: PROVISION_REASON,
              provisionedAt: startsAt.toISOString(),
            }),
          ],
        );
        console.log(`  subscription created  id=${sub.id} (ACTIVE, 1 year)`);
      }
    }

    // ── 5. Titles with opening stock ──────────────────────────────────────
    const productIds: number[] = [];
    let created = 0;
    for (const title of data.titles) {
      const existing = branch
        ? (
            await db.query(
              `SELECT p.id, bi."quantityOnHand" FROM product p
                 JOIN branch_inventory bi ON bi."productId" = p.id AND bi."branchId" = $1
                WHERE p.name = $2`,
              [branch.id, title.name],
            )
          )?.[0]
        : null;
      if (existing) {
        productIds.push(Number(existing.id));
        continue;
      }
      if (!EXECUTE || !branch || !owner) {
        productIds.push(0);
        continue;
      }
      const product: any = await vendor.createMyProduct(
        owner.id,
        {
          name: title.name,
          sku: title.sku,
          price: 0,
          currency: 'ETB',
          productType: 'physical',
          stockQuantity: title.available,
          // Off the consumer marketplace: nothing here is for sale.
          publishToConsumerApp: false,
          description: `${title.subject} ${title.grade} — ETOL textbook held at the Regional Main Store for distribution to districts and city administrations. Not for sale.`,
        } as any,
        owner as any,
        { branchId: branch.id, bypassPostingLimits: true },
      );
      productIds.push(Number(product.id));
      created += 1;
    }
    const existingCount = productIds.filter(Boolean).length - created;
    console.log(
      `  titles                ${existingCount} already on the shelf, ` +
        (EXECUTE
          ? `${created} created with opening stock`
          : `${data.titles.length - existingCount} would be created with opening stock`),
    );

    // ── 6. The plan ───────────────────────────────────────────────────────
    if (EXECUTE && branch && productIds.every(Boolean)) {
      const result = await distribution.importPlan(
        branch.id,
        {
          name: data.plan,
          description: data.description ?? null,
          titles: data.titles.map((title, i) => ({
            productId: productIds[i],
            subject: title.subject,
            grade: title.grade,
            sortOrder: i + 1,
            reserveQuantity: title.available - title.planned,
          })),
          recipients: data.recipients.map((r) => ({
            serialNo: r.sn,
            name: r.name,
            groupName: r.group,
            zone: r.zone,
            category: r.category ?? null,
            schoolCount: r.schools ?? null,
            quantities: Object.fromEntries(
              r.q.map((quantity, i) => [productIds[i], quantity]),
            ),
          })),
        },
        owner?.id ?? null,
      );
      console.log(
        `  plan loaded           id=${result.planId}: ${result.recipients} recipients, ` +
          `${result.titles} titles, ${result.lines} lines`,
      );

      const [check] = await db.query(
        `SELECT COALESCE(SUM("plannedQuantity"), 0)::int AS planned FROM distribution_plan_lines WHERE "planId" = $1`,
        [result.planId],
      );
      const [shelf] = await db.query(
        `SELECT COALESCE(SUM(bi."quantityOnHand"), 0)::int AS "onHand"
           FROM distribution_plan_titles t
           JOIN branch_inventory bi ON bi."productId" = t."productId" AND bi."branchId" = $2
          WHERE t."planId" = $1`,
        [result.planId, branch.id],
      );
      console.log(
        `  check                 planned ${Number(check.planned).toLocaleString()} ` +
          `(file ${totalPlanned.toLocaleString()}), on the shelf ${Number(shelf.onHand).toLocaleString()}`,
      );
      if (Number(check.planned) !== totalPlanned) {
        throw new Error('The plan in the database does not match the file.');
      }
    } else {
      console.log(
        `  plan would be loaded  ${data.recipients.length} recipients × ${data.titles.length} titles`,
      );
    }

    if (!EXECUTE) {
      console.log('\n[main-store] nothing written. Re-run with --execute.\n');
    } else {
      console.log(
        `\n[main-store] done. ${OWNER_EMAIL} signs in at pos.suuq-s.com and opens Distribution.\n`,
      );
    }
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error('\n[main-store] FAILED:', e?.message || e, '\n');
  process.exit(1);
});
