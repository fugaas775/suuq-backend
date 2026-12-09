import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { InventoryLedgerService } from '../branches/inventory-ledger.service';
import { StockMovementType } from '../branches/entities/stock-movement.entity';
import {
  DispatchConsignmentsDto,
  ReceiveConsignmentDto,
} from './dto/distribution.dto';
import {
  DistributionConsignment,
  DistributionConsignmentItem,
  DistributionConsignmentStatus,
} from './entities/distribution-consignment.entity';
import {
  DistributionPlan,
  DistributionPlanLine,
  DistributionPlanTitle,
  DistributionRecipient,
} from './entities/distribution-plan.entity';

export const DISTRIBUTION_MOVEMENT_SOURCE = 'DISTRIBUTION_CONSIGNMENT';

export type DistributionPlanImport = {
  name: string;
  description?: string | null;
  titles: Array<{
    productId: number;
    subject: string;
    grade: string;
    sortOrder: number;
    reserveQuantity?: number;
  }>;
  recipients: Array<{
    serialNo: number;
    name: string;
    groupName: string;
    zone: string;
    category?: string | null;
    schoolCount?: number | null;
    /** productId → copies owed */
    quantities: Record<number, number>;
  }>;
};

/** What has moved, for one recipient or one title. */
type Moved = {
  dispatched: number;
  inTransit: number;
  short: number;
  damaged: number;
};

const NO_MOVEMENT: Moved = {
  dispatched: 0,
  inTransit: 0,
  short: 0,
  damaged: 0,
};

/**
 * What a recipient is still owed: the plan, less what was loaded for it, plus
 * what was loaded but never arrived usable. A short or damaged copy puts the
 * recipient back in the queue for it — it is the store that is out the book,
 * not the district.
 */
export function owedQuantity(planned: number, moved: Moved): number {
  return Math.max(planned - moved.dispatched + moved.short + moved.damaged, 0);
}

export function recipientStatus(planned: number, moved: Moved): string {
  if (planned <= 0) return 'NOTHING_PLANNED';
  if (moved.dispatched <= 0) return 'NOT_STARTED';
  if (moved.inTransit > 0) return 'IN_TRANSIT';
  return owedQuantity(planned, moved) > 0 ? 'PART_DELIVERED' : 'DELIVERED';
}

@Injectable()
export class DistributionService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly ledger: InventoryLedgerService,
  ) {}

  // ── Reading ───────────────────────────────────────────────────────────

  listPlans(branchId: number) {
    return this.dataSource
      .getRepository(DistributionPlan)
      .find({ where: { branchId }, order: { id: 'DESC' } });
  }

  private async planOrThrow(
    branchId: number,
    planId: number,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<DistributionPlan> {
    const plan = await manager
      .getRepository(DistributionPlan)
      .findOne({ where: { id: planId, branchId } });
    if (!plan) throw new NotFoundException('Distribution plan not found');
    return plan;
  }

  /**
   * Movement totals keyed by recipient and by title. Cancelled consignments
   * are left out everywhere: their books went back on the shelf.
   */
  private async movedBy(
    manager: EntityManager,
    planId: number,
    key: 'recipientId' | 'productId',
    recipientId?: number,
  ): Promise<Map<number, Moved>> {
    const column = key === 'recipientId' ? 'c."recipientId"' : 'i."productId"';
    const rows: Array<Record<string, string>> = await manager.query(
      `SELECT ${column} AS key,
              SUM(i.quantity) AS dispatched,
              SUM(i.quantity) FILTER (WHERE c.status = 'DISPATCHED') AS "inTransit",
              SUM(i."shortQuantity") AS short,
              SUM(i."damagedQuantity") AS damaged
         FROM distribution_consignment_items i
         JOIN distribution_consignments c ON c.id = i."consignmentId"
        WHERE c."planId" = $1 AND c.status <> 'CANCELLED'
          AND ($2::int IS NULL OR c."recipientId" = $2)
        GROUP BY ${column}`,
      [planId, recipientId ?? null],
    );
    return new Map(
      rows.map((r) => [
        Number(r.key),
        {
          dispatched: Number(r.dispatched) || 0,
          inTransit: Number(r.inTransit) || 0,
          short: Number(r.short) || 0,
          damaged: Number(r.damaged) || 0,
        },
      ]),
    );
  }

  private async titles(
    manager: EntityManager,
    plan: DistributionPlan,
  ): Promise<
    Array<{
      productId: number;
      name: string;
      subject: string;
      grade: string;
      sortOrder: number;
      reserveQuantity: number;
      onHand: number;
    }>
  > {
    const rows: Array<Record<string, any>> = await manager.query(
      `SELECT t."productId", p.name, t.subject, t.grade, t."sortOrder",
              t."reserveQuantity", COALESCE(bi."quantityOnHand", 0) AS "onHand"
         FROM distribution_plan_titles t
         JOIN product p ON p.id = t."productId"
         LEFT JOIN branch_inventory bi
           ON bi."branchId" = $2 AND bi."productId" = t."productId"
        WHERE t."planId" = $1
        ORDER BY t."sortOrder", t.id`,
      [plan.id, plan.branchId],
    );
    return rows.map((r) => ({
      productId: Number(r.productId),
      name: String(r.name),
      subject: String(r.subject),
      grade: String(r.grade),
      sortOrder: Number(r.sortOrder),
      reserveQuantity: Number(r.reserveQuantity),
      onHand: Number(r.onHand),
    }));
  }

  /** The whole plan on one screen: every recipient, every title, how far. */
  async getBoard(branchId: number, planId: number) {
    const manager = this.dataSource.manager;
    const plan = await this.planOrThrow(branchId, planId);

    const [titles, recipients, plannedRows, byRecipient, byTitle] =
      await Promise.all([
        this.titles(manager, plan),
        manager.getRepository(DistributionRecipient).find({
          where: { planId },
          order: { serialNo: 'ASC' },
        }),
        manager.query(
          `SELECT "recipientId", "productId", "plannedQuantity"
             FROM distribution_plan_lines WHERE "planId" = $1`,
          [planId],
        ),
        this.movedBy(manager, planId, 'recipientId'),
        this.movedBy(manager, planId, 'productId'),
      ]);

    const plannedByRecipient = new Map<number, number>();
    const plannedByTitle = new Map<number, number>();
    for (const row of plannedRows) {
      const qty = Number(row.plannedQuantity);
      plannedByRecipient.set(
        row.recipientId,
        (plannedByRecipient.get(row.recipientId) ?? 0) + qty,
      );
      plannedByTitle.set(
        row.productId,
        (plannedByTitle.get(row.productId) ?? 0) + qty,
      );
    }

    const summarise = (planned: number, moved: Moved) => ({
      planned,
      dispatched: moved.dispatched,
      inTransit: moved.inTransit,
      short: moved.short,
      damaged: moved.damaged,
      delivered:
        moved.dispatched - moved.inTransit - moved.short - moved.damaged,
      owed: owedQuantity(planned, moved),
    });

    return {
      plan,
      titles: titles.map((t) => ({
        ...t,
        ...summarise(
          plannedByTitle.get(t.productId) ?? 0,
          byTitle.get(t.productId) ?? NO_MOVEMENT,
        ),
      })),
      recipients: recipients.map((r) => {
        const planned = plannedByRecipient.get(r.id) ?? 0;
        const moved = byRecipient.get(r.id) ?? NO_MOVEMENT;
        return {
          id: r.id,
          serialNo: r.serialNo,
          name: r.name,
          groupName: r.groupName,
          zone: r.zone,
          category: r.category ?? null,
          schoolCount: r.schoolCount ?? null,
          status: recipientStatus(planned, moved),
          ...summarise(planned, moved),
        };
      }),
    };
  }

  /** One recipient: title by title, and every dispatch note it has had. */
  async getRecipient(branchId: number, planId: number, recipientId: number) {
    const manager = this.dataSource.manager;
    const plan = await this.planOrThrow(branchId, planId);
    const recipient = await manager
      .getRepository(DistributionRecipient)
      .findOne({ where: { id: recipientId, planId } });
    if (!recipient) throw new NotFoundException('Recipient not found');

    const [titles, lines, moved, consignments] = await Promise.all([
      this.titles(manager, plan),
      manager
        .getRepository(DistributionPlanLine)
        .find({ where: { planId, recipientId } }),
      this.movedBy(manager, planId, 'productId', recipientId),
      manager.getRepository(DistributionConsignment).find({
        where: { planId, recipientId },
        relations: { items: true },
        order: { id: 'DESC' },
      }),
    ]);

    const planned = new Map(lines.map((l) => [l.productId, l.plannedQuantity]));
    return {
      plan,
      recipient,
      lines: titles.map((t) => {
        const plannedQuantity = planned.get(t.productId) ?? 0;
        const m = moved.get(t.productId) ?? NO_MOVEMENT;
        return {
          productId: t.productId,
          name: t.name,
          subject: t.subject,
          grade: t.grade,
          onHand: t.onHand,
          planned: plannedQuantity,
          dispatched: m.dispatched,
          short: m.short,
          damaged: m.damaged,
          owed: owedQuantity(plannedQuantity, m),
        };
      }),
      consignments,
    };
  }

  async getConsignment(branchId: number, consignmentId: number) {
    const manager = this.dataSource.manager;
    const consignment = await manager
      .getRepository(DistributionConsignment)
      .findOne({
        where: { id: consignmentId, branchId },
        relations: { items: true },
      });
    if (!consignment) throw new NotFoundException('Consignment not found');
    const plan = await this.planOrThrow(branchId, consignment.planId);
    const [recipient, titles] = await Promise.all([
      manager
        .getRepository(DistributionRecipient)
        .findOne({ where: { id: consignment.recipientId } }),
      this.titles(manager, plan),
    ]);
    return { plan, recipient, consignment, titles };
  }

  // ── Dispatch ──────────────────────────────────────────────────────────

  /**
   * Load the lorries. Each recipient named gets one dispatch note carrying
   * everything it is still owed (or, for a single recipient, the part-load
   * given), and the stock leaves the store in the same transaction — all of
   * it or none, so a zone is never left half-loaded on paper.
   */
  async dispatch(
    branchId: number,
    planId: number,
    dto: DispatchConsignmentsDto,
    actorUserId: number | null,
  ) {
    const recipientIds = [...new Set(dto.recipientIds)];
    if (dto.items?.length && recipientIds.length !== 1) {
      throw new BadRequestException(
        'A part-load can only be given for a single recipient',
      );
    }

    return this.dataSource.transaction(async (manager) => {
      // One dispatch at a time per plan: two clerks loading the same zone
      // would otherwise both read "nothing sent yet".
      const locked = await manager.query(
        `SELECT id FROM distribution_plans
          WHERE id = $1 AND "branchId" = $2 FOR UPDATE`,
        [planId, branchId],
      );
      if (!locked.length) {
        throw new NotFoundException('Distribution plan not found');
      }
      const plan = await this.planOrThrow(branchId, planId, manager);

      const recipients = await manager
        .getRepository(DistributionRecipient)
        .createQueryBuilder('r')
        .where('r.planId = :planId', { planId })
        .andWhere('r.id IN (:...recipientIds)', { recipientIds })
        .orderBy('r.serialNo', 'ASC')
        .getMany();
      if (recipients.length !== recipientIds.length) {
        throw new NotFoundException(
          'One or more recipients are not on this plan',
        );
      }

      const titles = await this.titles(manager, plan);
      const titleById = new Map(titles.map((t) => [t.productId, t]));

      const loads: Array<{
        recipient: DistributionRecipient;
        items: Array<{ productId: number; quantity: number }>;
      }> = [];
      const skipped: Array<{ id: number; name: string }> = [];

      for (const recipient of recipients) {
        const [lines, moved] = await Promise.all([
          manager
            .getRepository(DistributionPlanLine)
            .find({ where: { planId, recipientId: recipient.id } }),
          this.movedBy(manager, planId, 'productId', recipient.id),
        ]);
        const owed = new Map<number, number>();
        for (const line of lines) {
          owed.set(
            line.productId,
            owedQuantity(
              line.plannedQuantity,
              moved.get(line.productId) ?? NO_MOVEMENT,
            ),
          );
        }

        let items: Array<{ productId: number; quantity: number }>;
        if (dto.items?.length) {
          const seen = new Set<number>();
          items = [];
          for (const item of dto.items) {
            if (item.quantity <= 0) continue;
            const title = titleById.get(item.productId);
            if (!title || seen.has(item.productId)) {
              throw new BadRequestException(
                'The part-load names a title twice or one that is not on the plan',
              );
            }
            seen.add(item.productId);
            const stillOwed = owed.get(item.productId) ?? 0;
            if (item.quantity > stillOwed) {
              throw new BadRequestException(
                `${recipient.name} is owed ${stillOwed} of "${title.name}", not ${item.quantity}`,
              );
            }
            items.push({ productId: item.productId, quantity: item.quantity });
          }
        } else {
          items = titles
            .map((t) => ({
              productId: t.productId,
              quantity: owed.get(t.productId) ?? 0,
            }))
            .filter((i) => i.quantity > 0);
        }

        if (items.length) loads.push({ recipient, items });
        else skipped.push({ id: recipient.id, name: recipient.name });
      }

      if (!loads.length) {
        throw new BadRequestException(
          'Nothing is owed to the recipients named — everything planned has already been dispatched',
        );
      }

      // The shelf has to cover the whole load before any of it moves, and the
      // refusal names the book, which the ledger's own error cannot.
      const needed = new Map<number, number>();
      for (const load of loads) {
        for (const item of load.items) {
          needed.set(
            item.productId,
            (needed.get(item.productId) ?? 0) + item.quantity,
          );
        }
      }
      for (const [productId, quantity] of needed) {
        const title = titleById.get(productId);
        if (title.onHand < quantity) {
          throw new BadRequestException(
            `The store holds ${title.onHand} of "${title.name}" but this load needs ${quantity}`,
          );
        }
      }

      const consignmentsRepo = manager.getRepository(DistributionConsignment);
      const now = new Date();
      const created: DistributionConsignment[] = [];

      for (const load of loads) {
        // The number carries the recipient's serial, and a corrected plan may
        // renumber the serials (refugee schools were slotted in under their
        // hosts). A number an earlier note already holds is stepped past
        // rather than refused.
        let sequence =
          (await consignmentsRepo.count({
            where: { planId, recipientId: load.recipient.id },
          })) + 1;
        const numberFor = (n: number) =>
          `DN-${planId}-${String(load.recipient.serialNo).padStart(3, '0')}-${n}`;
        while (
          await consignmentsRepo.count({
            where: { consignmentNumber: numberFor(sequence) },
          })
        ) {
          sequence += 1;
        }
        const consignment = await consignmentsRepo.save(
          consignmentsRepo.create({
            consignmentNumber: numberFor(sequence),
            planId,
            recipientId: load.recipient.id,
            branchId,
            status: DistributionConsignmentStatus.DISPATCHED,
            vehiclePlate: dto.vehiclePlate?.trim() || null,
            driverName: dto.driverName?.trim() || null,
            driverPhone: dto.driverPhone?.trim() || null,
            note: dto.note?.trim() || null,
            dispatchedByUserId: actorUserId,
            dispatchedAt: now,
            items: load.items.map((item) => ({
              productId: item.productId,
              quantity: item.quantity,
              shortQuantity: 0,
              damagedQuantity: 0,
            })) as DistributionConsignmentItem[],
          }),
        );

        for (const item of load.items) {
          await this.ledger.recordMovement(
            {
              branchId,
              productId: item.productId,
              movementType: StockMovementType.TRANSFER,
              quantityDelta: -item.quantity,
              sourceType: DISTRIBUTION_MOVEMENT_SOURCE,
              sourceReferenceId: consignment.id,
              actorUserId,
              note: `${consignment.consignmentNumber} → ${load.recipient.name}`,
            },
            manager,
          );
        }
        created.push(consignment);
      }

      return {
        consignments: created.map((c) => ({
          id: c.id,
          consignmentNumber: c.consignmentNumber,
          recipientId: c.recipientId,
          copies: c.items.reduce((sum, i) => sum + i.quantity, 0),
        })),
        skipped,
      };
    });
  }

  // ── Receipt ───────────────────────────────────────────────────────────

  /**
   * Lock one consignment for the length of a transaction. Receipt and
   * cancellation both read the status and then act on it; without the lock a
   * double click, or a cancel racing a receipt, could put the books back on
   * the shelf AND mark them delivered.
   */
  private async lockConsignment(
    manager: EntityManager,
    branchId: number,
    consignmentId: number,
  ): Promise<DistributionConsignment> {
    const locked = await manager.query(
      `SELECT id FROM distribution_consignments
        WHERE id = $1 AND "branchId" = $2 FOR UPDATE`,
      [consignmentId, branchId],
    );
    if (!locked.length) throw new NotFoundException('Consignment not found');
    const consignment = await manager
      .getRepository(DistributionConsignment)
      .findOne({
        where: { id: consignmentId, branchId },
        relations: { items: true },
      });
    if (!consignment) throw new NotFoundException('Consignment not found');
    return consignment;
  }

  /**
   * The signed delivery note came back. Only the titles that came up short
   * or damaged are named; every other line arrived whole. No stock moves —
   * the books left the store at dispatch — but a short or damaged copy is
   * owed to the recipient again.
   *
   * With `amend`, a receipt already recorded is corrected: the figures given
   * replace the old ones outright. A correction that lowers a shortage is
   * refused once the top-up for that shortage has itself been sent, because
   * the recipient would then have been sent more than the plan.
   */
  async receive(
    branchId: number,
    consignmentId: number,
    dto: ReceiveConsignmentDto,
    actorUserId: number | null,
  ) {
    return this.dataSource.transaction(async (manager) => {
      const consignment = await this.lockConsignment(
        manager,
        branchId,
        consignmentId,
      );
      const amending =
        consignment.status === DistributionConsignmentStatus.RECEIVED;
      if (amending && !dto.amend) {
        throw new BadRequestException(
          'This consignment has already been received',
        );
      }
      if (
        !amending &&
        consignment.status !== DistributionConsignmentStatus.DISPATCHED
      ) {
        throw new BadRequestException(
          'Only a consignment still on the road can be received',
        );
      }

      const named = new Map<number, { short: number; damaged: number }>();
      for (const line of dto.items ?? []) {
        if (named.has(line.productId)) {
          throw new BadRequestException('The receipt names a title twice');
        }
        named.set(line.productId, {
          short: line.shortQuantity ?? 0,
          damaged: line.damagedQuantity ?? 0,
        });
      }

      const itemByProduct = new Map(
        consignment.items.map((i) => [i.productId, i]),
      );
      for (const productId of named.keys()) {
        if (!itemByProduct.has(productId)) {
          throw new BadRequestException(
            'A title named on the receipt was not on this consignment',
          );
        }
      }

      const lowered: number[] = [];
      for (const item of consignment.items) {
        const next = named.get(item.productId) ?? { short: 0, damaged: 0 };
        if (next.short + next.damaged > item.quantity) {
          throw new BadRequestException(
            `Short and damaged copies (${next.short + next.damaged}) exceed the ${item.quantity} loaded`,
          );
        }
        if (
          next.short + next.damaged <
          item.shortQuantity + item.damagedQuantity
        ) {
          lowered.push(item.productId);
        }
        item.shortQuantity = next.short;
        item.damagedQuantity = next.damaged;
      }

      consignment.status = DistributionConsignmentStatus.RECEIVED;
      if (amending) {
        consignment.receiptNote = [
          consignment.receiptNote,
          `Receipt corrected ${new Date().toISOString().slice(0, 10)}${
            dto.note?.trim() ? `: ${dto.note.trim()}` : ''
          }`,
        ]
          .filter(Boolean)
          .join('\n');
        if (dto.receivedByName?.trim()) {
          consignment.receivedByName = dto.receivedByName.trim();
        }
      } else {
        consignment.receivedAt = new Date();
        consignment.receivedByUserId = actorUserId;
        consignment.receivedByName = dto.receivedByName?.trim() || null;
        consignment.receiptNote = dto.note?.trim() || null;
      }
      const saved = await manager
        .getRepository(DistributionConsignment)
        .save(consignment);

      if (lowered.length) {
        const [lines, moved] = await Promise.all([
          manager.getRepository(DistributionPlanLine).find({
            where: {
              planId: consignment.planId,
              recipientId: consignment.recipientId,
            },
          }),
          this.movedBy(
            manager,
            consignment.planId,
            'productId',
            consignment.recipientId,
          ),
        ]);
        const planned = new Map(
          lines.map((l) => [l.productId, l.plannedQuantity]),
        );
        for (const productId of lowered) {
          const m = moved.get(productId) ?? NO_MOVEMENT;
          const usable = m.dispatched - m.short - m.damaged;
          if (usable > (planned.get(productId) ?? 0)) {
            // Thrown inside the transaction, so the correction is undone.
            throw new BadRequestException(
              'This shortage has already been made good by a later dispatch, so it cannot be lowered. Cancel that dispatch first if it has not been delivered.',
            );
          }
        }
      }
      return saved;
    });
  }

  /** The lorry turned back: the books go back on the shelf. */
  async cancel(
    branchId: number,
    consignmentId: number,
    note: string | undefined,
    actorUserId: number | null,
  ) {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(DistributionConsignment);
      const consignment = await this.lockConsignment(
        manager,
        branchId,
        consignmentId,
      );
      if (consignment.status !== DistributionConsignmentStatus.DISPATCHED) {
        throw new BadRequestException(
          'Only a consignment still on the road can be cancelled',
        );
      }

      for (const item of consignment.items) {
        await this.ledger.recordMovement(
          {
            branchId,
            productId: item.productId,
            movementType: StockMovementType.TRANSFER,
            quantityDelta: item.quantity,
            sourceType: DISTRIBUTION_MOVEMENT_SOURCE,
            sourceReferenceId: consignment.id,
            actorUserId,
            note: `${consignment.consignmentNumber} cancelled — returned to store`,
          },
          manager,
        );
      }

      consignment.status = DistributionConsignmentStatus.CANCELLED;
      consignment.cancelledAt = new Date();
      consignment.cancelledByUserId = actorUserId;
      if (note?.trim()) {
        consignment.note = [consignment.note, `Cancelled: ${note.trim()}`]
          .filter(Boolean)
          .join('\n');
      }
      return repo.save(consignment);
    });
  }

  // ── Loading a plan ────────────────────────────────────────────────────

  /**
   * Write a plan from a worked-out allocation. Re-running it with the same
   * name corrects the plan in place: recipients are matched by name, titles
   * and quantities by product. Nothing already dispatched is touched.
   */
  async importPlan(
    branchId: number,
    payload: DistributionPlanImport,
    actorUserId: number | null,
  ) {
    return this.dataSource.transaction(async (manager) => {
      const plans = manager.getRepository(DistributionPlan);
      let plan = await plans.findOne({
        where: { branchId, name: payload.name },
      });
      plan = await plans.save(
        plans.create({
          ...(plan ?? { branchId, createdByUserId: actorUserId }),
          name: payload.name,
          description: payload.description ?? null,
        }),
      );

      for (const title of payload.titles) {
        await manager.query(
          `INSERT INTO distribution_plan_titles
             ("planId", "productId", subject, grade, "sortOrder", "reserveQuantity")
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT ("planId", "productId") DO UPDATE
             SET subject = EXCLUDED.subject, grade = EXCLUDED.grade,
                 "sortOrder" = EXCLUDED."sortOrder",
                 "reserveQuantity" = EXCLUDED."reserveQuantity"`,
          [
            plan.id,
            title.productId,
            title.subject,
            title.grade,
            title.sortOrder,
            title.reserveQuantity ?? 0,
          ],
        );
      }

      const productIds = new Set(payload.titles.map((t) => t.productId));
      let lines = 0;
      for (const r of payload.recipients) {
        for (const [productId, quantity] of Object.entries(r.quantities)) {
          if (!productIds.has(Number(productId))) {
            throw new BadRequestException(
              `"${r.name}" is given a title that is not on the plan`,
            );
          }
          if (!Number.isInteger(Number(quantity)) || Number(quantity) < 0) {
            throw new BadRequestException(
              `"${r.name}" has a quantity that is not a whole number`,
            );
          }
        }
      }
      for (const r of payload.recipients) {
        const [row] = await manager.query(
          `INSERT INTO distribution_recipients
             ("planId", "serialNo", name, "groupName", zone, category, "schoolCount")
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT ("planId", name) DO UPDATE
             SET "serialNo" = EXCLUDED."serialNo", "groupName" = EXCLUDED."groupName",
                 zone = EXCLUDED.zone, category = EXCLUDED.category,
                 "schoolCount" = EXCLUDED."schoolCount", "updatedAt" = now()
           RETURNING id`,
          [
            plan.id,
            r.serialNo,
            r.name,
            r.groupName,
            r.zone,
            r.category ?? null,
            r.schoolCount ?? null,
          ],
        );
        for (const [productId, quantity] of Object.entries(r.quantities)) {
          await manager.query(
            `INSERT INTO distribution_plan_lines
               ("planId", "recipientId", "productId", "plannedQuantity")
             VALUES ($1, $2, $3, $4)
             ON CONFLICT ("recipientId", "productId") DO UPDATE
               SET "plannedQuantity" = EXCLUDED."plannedQuantity"`,
            [plan.id, row.id, Number(productId), Number(quantity) || 0],
          );
          lines += 1;
        }
      }

      // A corrected plan may not promise a recipient less than it has
      // already been sent: the books are gone and the record would lie.
      const overSent: Array<{ name: string; title: string }> =
        await manager.query(
          `SELECT r.name, p.name AS title
             FROM distribution_plan_lines l
             JOIN distribution_recipients r ON r.id = l."recipientId"
             JOIN product p ON p.id = l."productId"
             JOIN (
               SELECT c."recipientId", i."productId",
                      SUM(i.quantity - i."shortQuantity" - i."damagedQuantity") AS usable
                 FROM distribution_consignment_items i
                 JOIN distribution_consignments c ON c.id = i."consignmentId"
                WHERE c."planId" = $1 AND c.status <> 'CANCELLED'
                GROUP BY c."recipientId", i."productId"
             ) m ON m."recipientId" = l."recipientId" AND m."productId" = l."productId"
            WHERE l."planId" = $1 AND m.usable > l."plannedQuantity"
            LIMIT 5`,
          [plan.id],
        );
      if (overSent.length) {
        throw new BadRequestException(
          `The plan would give less than has already been sent — ${overSent
            .map((o) => `${o.name}: ${o.title}`)
            .join('; ')}`,
        );
      }

      return {
        planId: plan.id,
        titles: payload.titles.length,
        recipients: payload.recipients.length,
        lines,
      };
    });
  }
}
