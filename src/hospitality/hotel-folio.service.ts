import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  GeneralLedgerService,
  JournalLineInput,
} from '../accounting/general-ledger.service';
import { GlAccountCode } from '../accounting/gl-accounts.constant';
import { GlJournalSourceType } from '../accounting/entities/gl-journal-entry.entity';
import { splitTenders, extractBadDebt } from '../accounting/tender-split.util';
import {
  resolveBranchTaxRate,
  splitGrossTax,
} from '../accounting/tax-split.util';
import { Branch } from '../branches/entities/branch.entity';
import {
  HotelFolio,
  HotelFolioPaymentRecord,
  HotelFolioStatus,
} from './entities/hotel-folio.entity';
import { HotelFolioCharge } from './entities/hotel-folio-charge.entity';
import { HotelRoom, HotelRoomStatus } from './entities/hotel-room.entity';
import {
  ListHotelFoliosQueryDto,
  OpenFolioDto,
  PostFolioChargeDto,
  RecordFolioPaymentDto,
  SettleFolioDto,
  TransferFolioRoomDto,
  VoidFolioDto,
} from './dto/hotel-folio.dto';

type ActorSummary = { id?: number | null; email?: string | null };

@Injectable()
export class HotelFolioService {
  private readonly logger = new Logger(HotelFolioService.name);

  constructor(
    @InjectRepository(HotelFolio)
    private readonly folioRepo: Repository<HotelFolio>,
    @InjectRepository(HotelFolioCharge)
    private readonly chargeRepo: Repository<HotelFolioCharge>,
    @InjectRepository(HotelRoom)
    private readonly roomRepo: Repository<HotelRoom>,
    @InjectRepository(Branch)
    private readonly branchRepo: Repository<Branch>,
    private readonly generalLedger: GeneralLedgerService,
  ) {}

  /**
   * The branch's tax rate, read live at settlement.
   *
   * A folio, unlike a lease, hits the ledger exactly once — cash in and revenue
   * out in the same entry — so there is no second posting for a later rate
   * change to contradict. The live rate is also the one the register grossed the
   * folio up with, which is what the guest was charged. Falls back to 0 rather
   * than guessing, so an unreadable branch posts as it always did.
   */
  private async resolveSettlementTaxRate(branchId: number): Promise<number> {
    try {
      const branch = await this.branchRepo.findOne({
        where: { id: branchId },
        select: { id: true, taxEnabled: true, taxRate: true },
      });
      return resolveBranchTaxRate(branch);
    } catch (error) {
      this.logger.warn(
        `Could not read tax settings for branch ${branchId}; settling folio untaxed: ${
          error instanceof Error ? error.message : error
        }`,
      );
      return 0;
    }
  }

  private toFolioResponse(folio: HotelFolio, charges: HotelFolioCharge[] = []) {
    return {
      id: folio.id,
      branchId: folio.branchId,
      localRef: folio.localRef,
      status: folio.status,
      roomNumber: folio.roomNumber,
      guestName: folio.guestName,
      guestPhone: folio.guestPhone ?? null,
      guestNationality: folio.guestNationality ?? null,
      guestIdType: folio.guestIdType ?? null,
      guestIdNumber: folio.guestIdNumber ?? null,
      rateId: folio.rateId ?? null,
      reservationId: folio.reservationId ?? null,
      checkInAt: folio.checkInAt,
      checkOutAt: folio.checkOutAt,
      currency: folio.currency,
      chargesTotal: Number(folio.chargesTotal) || 0,
      settledCheckoutId: folio.settledCheckoutId,
      paidAmount: folio.paidAmount !== null ? Number(folio.paidAmount) : null,
      voidReason: folio.voidReason,
      transferredToRoom: folio.transferredToRoom,
      createdAt: folio.createdAt.toISOString(),
      updatedAt: folio.updatedAt.toISOString(),
      settledAt: folio.settledAt?.toISOString() ?? null,
      voidedAt: folio.voidedAt?.toISOString() ?? null,
      charges: charges.map((c) => ({
        id: c.id,
        chargeGroupCode: c.chargeGroupCode,
        chargeName: c.chargeName,
        amount: Number(c.amount),
        currency: c.currency,
        quantity: Number(c.quantity) || 1,
        createdAt: c.createdAt.toISOString(),
      })),
    };
  }

  async listFolios(query: ListHotelFoliosQueryDto) {
    const where: Partial<HotelFolio> = { branchId: query.branchId };

    if (query.status) {
      const normalized = String(query.status).trim().toUpperCase();
      if (
        Object.values(HotelFolioStatus).includes(normalized as HotelFolioStatus)
      ) {
        where.status = normalized as HotelFolioStatus;
      }
    }

    const folios = await this.folioRepo.find({
      where,
      order: { createdAt: 'DESC' },
      take: 100,
    });

    return {
      items: folios.map((f) => this.toFolioResponse(f)),
    };
  }

  async openFolio(dto: OpenFolioDto, actor?: ActorSummary) {
    const idempotencyKey = String(dto.idempotencyKey || '').trim();

    if (idempotencyKey) {
      const existing = await this.folioRepo.findOne({
        where: { idempotencyKey },
      });
      if (existing) {
        return this.toFolioResponse(existing);
      }
    }

    // Don't check a guest into a room that's out of service. The board already
    // blocks this, but guard it here so no offline-sync/non-board path can.
    const roomNumber = String(dto.roomNumber || '').trim();
    if (roomNumber) {
      const room = await this.roomRepo.findOne({
        where: { branchId: dto.branchId, roomNumber },
      });
      if (room?.status === HotelRoomStatus.MAINTENANCE) {
        throw new BadRequestException(
          `Room ${roomNumber} is out of service (maintenance).`,
        );
      }
    }

    const guestName = dto.guestName ? String(dto.guestName).trim() : null;
    const checkInAt = dto.checkInAt ?? null;

    // One stay, one folio. The idempotency key alone cannot promise that: tills
    // minted it from Date.now() per call, so a double tap on Hold sent two
    // different keys 36 ms apart and got two OPEN folios (Muntaha Room 107,
    // folios 5067/5068). The cancellation then voided one copy and the other
    // kept accruing nights on the board. So the same branch + room + guest +
    // check-in date resolves to the stay's existing OPEN folio, and opens for
    // one room are serialised so two racing requests cannot both miss it.
    return this.folioRepo.manager.transaction(async (em) => {
      await em.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [
        `hotel-folio-open:${dto.branchId}:${roomNumber.toLowerCase()}`,
      ]);
      const repo = em.getRepository(HotelFolio);

      if (idempotencyKey) {
        const existing = await repo.findOne({ where: { idempotencyKey } });
        if (existing) return this.toFolioResponse(existing);
      }

      const sameStay = await repo
        .createQueryBuilder('f')
        .where('f.branchId = :branchId', { branchId: dto.branchId })
        .andWhere('LOWER(f.roomNumber) = :room', {
          room: roomNumber.toLowerCase(),
        })
        .andWhere('f.status = :status', { status: HotelFolioStatus.OPEN })
        .andWhere("LOWER(COALESCE(f.guestName, '')) = :guest", {
          guest: (guestName ?? '').toLowerCase(),
        })
        .andWhere(
          checkInAt == null
            ? 'f.checkInAt IS NULL'
            : 'f.checkInAt = :checkInAt',
          { checkInAt },
        )
        .orderBy('f.id', 'ASC')
        .getOne();
      if (sameStay) {
        this.logger.warn(
          `Folio open for branch ${dto.branchId} room ${roomNumber} (${guestName ?? 'no name'}, ${checkInAt ?? 'no date'}) reused OPEN folio ${sameStay.id} instead of opening a duplicate`,
        );
        return this.toFolioResponse(sameStay);
      }

      return this.toFolioResponse(
        await repo.save(this.buildFolio(dto, idempotencyKey, actor)),
      );
    });
  }

  private buildFolio(
    dto: OpenFolioDto,
    idempotencyKey: string,
    actor?: ActorSummary,
  ): HotelFolio {
    const key = idempotencyKey || `folio-open-${dto.branchId}-${Date.now()}`;
    return this.folioRepo.create({
      branchId: dto.branchId,
      localRef: dto.localRef ?? null,
      status: HotelFolioStatus.OPEN,
      roomNumber: String(dto.roomNumber || '').trim(),
      guestName: dto.guestName ? String(dto.guestName).trim() : null,
      guestPhone: dto.guestPhone ? String(dto.guestPhone).trim() : null,
      guestNationality: dto.guestNationality
        ? String(dto.guestNationality).trim()
        : null,
      guestIdType: dto.guestIdType ? String(dto.guestIdType).trim() : null,
      guestIdNumber: dto.guestIdNumber
        ? String(dto.guestIdNumber).trim()
        : null,
      rateId: dto.rateId ?? null,
      reservationId: dto.reservationId ?? null,
      checkInAt: dto.checkInAt ?? null,
      checkOutAt: dto.checkOutAt ?? null,
      currency: dto.currency
        ? String(dto.currency).trim().toUpperCase()
        : 'ETB',
      chargesTotal: 0,
      idempotencyKey: key,
      openedByUserId: actor?.id ?? null,
    });
  }

  async postCharge(folioId: number, dto: PostFolioChargeDto) {
    const folio = await this.folioRepo.findOne({ where: { id: folioId } });

    if (!folio) {
      throw new NotFoundException(`Hotel folio ${folioId} not found.`);
    }

    if (folio.status !== HotelFolioStatus.OPEN) {
      throw new BadRequestException(
        `Folio ${folioId} is not open — cannot post charges.`,
      );
    }

    const idempotencyKey = String(dto.idempotencyKey || '').trim() || null;

    if (idempotencyKey) {
      const existing = await this.chargeRepo.findOne({
        where: { folioId, idempotencyKey },
      });
      if (existing) {
        return {
          id: existing.id,
          folioId,
          chargeGroupCode: existing.chargeGroupCode,
          chargeName: existing.chargeName,
          amount: Number(existing.amount),
          currency: existing.currency,
          quantity: Number(existing.quantity) || 1,
          createdAt: existing.createdAt.toISOString(),
        };
      }
    }

    const amount =
      Math.round((Number(dto.amount || 0) + Number.EPSILON) * 100) / 100;
    const quantity = Math.max(1, Math.round(Number(dto.quantity || 1)));

    const charge = this.chargeRepo.create({
      folioId,
      branchId: folio.branchId,
      chargeGroupCode: dto.chargeGroupCode
        ? String(dto.chargeGroupCode).trim()
        : null,
      chargeName: String(dto.chargeName).trim(),
      amount,
      currency: dto.currency
        ? String(dto.currency).trim().toUpperCase()
        : folio.currency,
      quantity,
      idempotencyKey,
    });

    const saved = await this.chargeRepo.save(charge);

    // Update running total on the folio
    await this.folioRepo.increment(
      { id: folioId },
      'chargesTotal',
      amount * quantity,
    );

    return {
      id: saved.id,
      folioId,
      chargeGroupCode: saved.chargeGroupCode,
      chargeName: saved.chargeName,
      amount: Number(saved.amount),
      currency: saved.currency,
      quantity: Number(saved.quantity) || 1,
      createdAt: saved.createdAt.toISOString(),
    };
  }

  private normalizeFolioPaymentRows(
    rows: {
      method?: string;
      amount?: number;
      currency?: string;
      reference?: string;
    }[],
    fallbackCurrency: string,
    meta: {
      checkoutId?: string | null;
      idempotencyKey?: string | null;
      paidAt: string;
    },
  ): { records: HotelFolioPaymentRecord[]; total: number } {
    const records: HotelFolioPaymentRecord[] = (rows || [])
      .filter((p) => Number(p.amount || 0) > 0)
      .map((p) => ({
        amount:
          Math.round((Number(p.amount || 0) + Number.EPSILON) * 100) / 100,
        method: String(p.method || 'CASH')
          .trim()
          .toUpperCase(),
        currency: p.currency
          ? String(p.currency).trim().toUpperCase()
          : fallbackCurrency,
        reference: p.reference ? String(p.reference).trim() : null,
        checkoutId: meta.checkoutId ?? null,
        idempotencyKey: meta.idempotencyKey ?? null,
        paidAt: meta.paidAt,
      }));
    const total =
      Math.round(
        (records.reduce((s, p) => s + p.amount, 0) + Number.EPSILON) * 100,
      ) / 100;
    return { records, total };
  }

  /**
   * Records a partial (instalment) payment against an OPEN folio.
   *
   * Appends to the `payments` ledger and ACCRUES `paidAmount`; the folio stays
   * OPEN until check-out. This exists because settleFolio is terminal — it flips
   * the folio to SETTLED unconditionally, so the POS could never call it for an
   * instalment (the Muntaha Room 210 incident) and simply skipped the backend
   * entirely. The result was a folio.paidAmount that only ever reflected the LAST
   * payment.
   *
   * Deliberately posts NO general-ledger entry. A HOTEL instalment's cash is
   * already recognised through the POS checkout ingestion path, and settleFolio
   * separately credits SERVICE_REVENUE for the folio's charges — a third posting
   * here would double-book. (This is where it differs from the property-rental
   * analogue, whose rent is deferred and does post on payment.)
   */
  async recordPayment(folioId: number, dto: RecordFolioPaymentDto) {
    const folio = await this.folioRepo.findOne({ where: { id: folioId } });
    if (!folio) {
      throw new NotFoundException(`Hotel folio ${folioId} not found.`);
    }
    if (folio.status !== HotelFolioStatus.OPEN) {
      throw new BadRequestException(
        `Folio ${folioId} cannot take a payment from status ${folio.status}.`,
      );
    }

    const idempotencyKey = String(dto.idempotencyKey || '').trim() || null;
    const ledger: HotelFolioPaymentRecord[] = Array.isArray(folio.payments)
      ? folio.payments
      : [];
    if (
      idempotencyKey &&
      ledger.some((p) => p.idempotencyKey === idempotencyKey)
    ) {
      // Idempotent retry — this instalment is already on the ledger. Returning
      // the folio unchanged matters: the mirror call retries on failure, and a
      // retry that lands after a slow success must not double the paidAmount.
      return this.toFolioResponse(folio);
    }

    const rows =
      dto.payments && dto.payments.length > 0
        ? dto.payments
        : dto.amount !== undefined
          ? [
              {
                method: dto.paymentMethod,
                amount: dto.amount,
                currency: dto.currency,
              },
            ]
          : [];
    const paidAt = dto.paidAt
      ? new Date(dto.paidAt).toISOString()
      : new Date().toISOString();
    const { records, total } = this.normalizeFolioPaymentRows(
      rows,
      folio.currency,
      { checkoutId: dto.checkoutId ?? null, idempotencyKey, paidAt },
    );
    if (total <= 0) {
      throw new BadRequestException(
        'Payment amount must be greater than zero.',
      );
    }

    folio.payments = [...ledger, ...records];
    folio.paidAmount =
      Math.round(
        ((Number(folio.paidAmount) || 0) + total + Number.EPSILON) * 100,
      ) / 100;
    const saved = await this.folioRepo.save(folio);
    return this.toFolioResponse(saved);
  }

  async settleFolio(folioId: number, dto: SettleFolioDto) {
    const folio = await this.folioRepo.findOne({ where: { id: folioId } });

    if (!folio) {
      throw new NotFoundException(`Hotel folio ${folioId} not found.`);
    }

    if (folio.status === HotelFolioStatus.SETTLED) {
      // Idempotent — return current state
      return this.toFolioResponse(folio);
    }

    if (folio.status !== HotelFolioStatus.OPEN) {
      throw new BadRequestException(
        `Folio ${folioId} cannot be settled from status ${folio.status}.`,
      );
    }

    folio.status = HotelFolioStatus.SETTLED;
    folio.settledCheckoutId = dto.checkoutId ?? null;
    // If multi-payment array is provided, sum it; otherwise fall back to legacy flat field.
    const settleTender =
      dto.payments && dto.payments.length > 0
        ? dto.payments.reduce((sum, p) => sum + Number(p.amount || 0), 0)
        : dto.paidAmount !== undefined
          ? dto.paidAmount
          : null;
    // ADD the closing tender to what recordPayment already accrued. This used to
    // OVERWRITE, so a folio paid 7,500 + 10,000 settled reading 10,000 — and
    // because the GL below books `receivable = recognised - paid`, every
    // instalment-settled folio posted phantom accounts receivable equal to the
    // earlier instalments.
    const priorPaid = Number(folio.paidAmount) || 0;
    folio.paidAmount =
      settleTender === null && priorPaid === 0
        ? null
        : Math.round(
            (priorPaid + Number(settleTender || 0) + Number.EPSILON) * 100,
          ) / 100;
    folio.settledAt = dto.settledAt ? new Date(dto.settledAt) : new Date();

    const saved = await this.folioRepo.save(folio);

    // Recognize hospitality revenue at settlement (the stay is complete).
    // Revenue is the folio's earned charges; any unpaid remainder becomes an
    // account receivable so a partially-paid folio isn't under-recognized.
    // Best-effort — the folio is the source of truth.
    const round2 = (v: number) =>
      Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;
    const paid = round2(Number(saved.paidAmount || 0));
    const charges = round2(Number(saved.chargesTotal || 0));
    const recognised = charges > 0 ? charges : paid;
    if (recognised > 0) {
      // Cap the tender debit at recognised so an overpaid folio still balances
      // (any excess stays on the folio, the source of truth); the shortfall on a
      // partially-paid folio becomes a receivable.
      const settledCash = Math.min(paid, recognised);
      // A BAD_DEBT payment is a manager-approved write-off, not cash collected:
      // carve it out (capped at settledCash) and post it to BAD_DEBT_EXPENSE so
      // the room revenue is still recognized while the loss offsets it, instead
      // of parking the write-off in tender-clearing as a collectable asset.
      const { badDebt: rawBadDebt, collected } = extractBadDebt(dto.payments);
      const badDebt = Math.min(rawBadDebt, settledCash);
      const { cash, clearing } = splitTenders(
        collected,
        round2(settledCash - badDebt),
      );
      const receivable = Math.max(0, round2(recognised - paid));
      const lines: JournalLineInput[] = [];
      if (cash > 0)
        lines.push({ accountCode: GlAccountCode.CASH, debit: cash });
      if (clearing > 0)
        lines.push({
          accountCode: GlAccountCode.TENDER_CLEARING,
          debit: clearing,
        });
      if (badDebt > 0)
        lines.push({
          accountCode: GlAccountCode.BAD_DEBT_EXPENSE,
          debit: badDebt,
        });
      if (receivable > 0)
        lines.push({
          accountCode: GlAccountCode.ACCOUNTS_RECEIVABLE,
          debit: receivable,
        });
      // The folio total is gross — the register grossed it up (or the price
      // already contained the tax) before it was ever stored. Splitting it here
      // is the only point at which a hotel's VAT reaches the ledger: the POS
      // checkout path skips accrual formats entirely to avoid double-counting
      // this very entry, so without this leg a hotel shows zero tax owed no
      // matter how much it collected.
      const { net, tax } = splitGrossTax(
        recognised,
        await this.resolveSettlementTaxRate(saved.branchId),
      );
      if (tax > 0)
        lines.push({ accountCode: GlAccountCode.TAX_PAYABLE, credit: tax });
      lines.push({
        accountCode: GlAccountCode.SERVICE_REVENUE,
        credit: net,
      });
      await this.generalLedger
        .post({
          branchId: saved.branchId,
          occurredAt: saved.settledAt ?? new Date(),
          sourceType: GlJournalSourceType.HOSPITALITY_SETTLEMENT,
          sourceId: String(saved.id),
          idempotencyKey: `hotel-folio-settle-${saved.id}`,
          currency: saved.currency,
          memo: `Hotel folio settlement — folio ${saved.id}`,
          lines,
        })
        .catch((error) =>
          this.logger.warn(
            `GL settlement failed for folio ${saved.id}: ${
              error instanceof Error ? error.message : error
            }`,
          ),
        );
    }

    return this.toFolioResponse(saved);
  }

  async voidFolio(folioId: number, dto: VoidFolioDto) {
    const folio = await this.folioRepo.findOne({ where: { id: folioId } });

    if (!folio) {
      throw new NotFoundException(`Hotel folio ${folioId} not found.`);
    }

    if (folio.status === HotelFolioStatus.VOIDED) {
      return this.toFolioResponse(folio);
    }

    if (folio.status === HotelFolioStatus.SETTLED) {
      throw new ConflictException(
        `Folio ${folioId} is already settled and cannot be voided.`,
      );
    }

    folio.status = HotelFolioStatus.VOIDED;
    folio.voidReason = dto.reason ? String(dto.reason).trim() : null;
    folio.voidedAt = new Date();

    const saved = await this.folioRepo.save(folio);
    return this.toFolioResponse(saved);
  }

  async transferFolioRoom(folioId: number, dto: TransferFolioRoomDto) {
    const folio = await this.folioRepo.findOne({ where: { id: folioId } });

    if (!folio) {
      throw new NotFoundException(`Hotel folio ${folioId} not found.`);
    }

    if (folio.status !== HotelFolioStatus.OPEN) {
      throw new BadRequestException(
        `Folio ${folioId} is not open — cannot transfer room.`,
      );
    }

    folio.transferredToRoom = folio.roomNumber;
    folio.roomNumber = String(dto.newRoomNumber).trim();

    if (dto.newGuestName) {
      folio.guestName = String(dto.newGuestName).trim();
    }

    const saved = await this.folioRepo.save(folio);
    return this.toFolioResponse(saved);
  }
}
