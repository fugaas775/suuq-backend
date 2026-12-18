import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Brackets,
  DataSource,
  EntityManager,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { InventoryLedgerService } from '../branches/inventory-ledger.service';
import { VariantInventoryService } from '../branches/variant-inventory.service';
import { ProductVariant } from '../products/entities/product-variant.entity';
import { Branch } from '../branches/entities/branch.entity';
import { BranchInventory } from '../branches/entities/branch-inventory.entity';
import { BranchInventoryVariant } from '../branches/entities/branch-inventory-variant.entity';
import { StockMovementType } from '../branches/entities/stock-movement.entity';
import { PartnerCredential } from '../partner-credentials/entities/partner-credential.entity';
import { ProductAliasesService } from '../product-aliases/product-aliases.service';
import { Product } from '../products/entities/product.entity';
import { EmailService } from '../email/email.service';
import {
  GeneralLedgerService,
  JournalLineInput,
} from '../accounting/general-ledger.service';
import { GlAccountCode } from '../accounting/gl-accounts.constant';
import { GlJournalSourceType } from '../accounting/entities/gl-journal-entry.entity';
import { splitTenders, extractBadDebt } from '../accounting/tender-split.util';
import { ProductCostService } from '../purchase-orders/product-cost.service';
import { IngredientsService } from '../ingredients/ingredients.service';
import {
  IngestPosCheckoutDto,
  PosCheckoutItemDto,
} from './dto/ingest-pos-checkout.dto';
import { normalizeReceiptVerificationCode } from './receipt-verification-code';
import { SettleReceivableDto } from './dto/settle-receivable.dto';
import { PosCheckoutQuoteResponseDto } from './dto/pos-checkout-quote-response.dto';
import { ListPosCheckoutsQueryDto } from './dto/list-pos-checkouts-query.dto';
import { FindReturnSourceQueryDto } from './dto/find-return-source-query.dto';
import { SearchPosCustomersQueryDto } from './dto/search-pos-customers-query.dto';
import { PosCustomerSearchResponseDto } from './dto/pos-customer-search-response.dto';
import {
  PosCheckoutPageResponseDto,
  PosCheckoutResponseDto,
} from './dto/pos-checkout-response.dto';
import { TaxSummaryQueryDto } from './dto/tax-summary-query.dto';
import {
  SalesSummaryQueryDto,
  SalesSummaryResponseDto,
} from './dto/sales-summary.dto';
import { FolioPaymentDaysQueryDto } from './dto/folio-payment-days.dto';
import {
  eatRange,
  folioPaymentsByDay,
  FolioPaymentRow,
  isReturn as isFolioReturn,
  sourceReceiptOf,
} from './folio-payment-days.policy';
import {
  TaxSummaryResponseDto,
  TaxSummaryRateBucketDto,
  TaxSummaryShiftDto,
} from './dto/tax-summary-response.dto';
import { StylistSummaryQueryDto } from './dto/stylist-summary-query.dto';
import { StylistSummaryResponseDto } from './dto/stylist-summary-response.dto';
import {
  QuotePosCheckoutDto,
  QuotePosCheckoutItemDto,
} from './dto/quote-pos-checkout.dto';
import { VoidPosCheckoutDto } from './dto/void-pos-checkout.dto';
import {
  PosRegisterSession,
  PosRegisterSessionStatus,
} from './entities/pos-register-session.entity';
import {
  PosCheckout,
  PosCheckoutStatus,
  PosCheckoutTransactionType,
} from './entities/pos-checkout.entity';
import {
  PosSuspendedCart,
  PosSuspendedCartStatus,
} from './entities/pos-suspended-cart.entity';

// Folio-scoped settlement dedupe window. HOTEL/hospitality folios accrue
// duplicate settlement checkouts when an operator re-taps "Confirm", a page
// reloads mid-settle, or a second device settles the same room — each mints a
// fresh checkout that the board sums, inflating the room's recorded revenue
// (prod: Room 405 settled the 14,000 balance 3x in 50s → ETB 45,500 for a
// 17,500 stay). The client idempotencyKey can't be trusted to stop it: it
// embeds a volatile amount and is only stamped on one code path, so the same
// logical payment arrives under three different keys. We instead anchor on the
// SERVER-SIDE invariant — at most one non-voided SALE settlement per
// (branch, backendFolioId, amount) inside this window. Distinct amounts (a
// 3,500 deposit vs a 14,000 balance) still post; two genuinely-separate equal
// instalments on one folio spaced further apart than this window still post.
const FOLIO_SETTLE_DEDUPE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

/** A folio's money as the settlement guards read it — see readFolioBooks. */
/**
 * What a folio settlement is deduped against: the folio row it names, or — for
 * a HOTEL check-in that could not open its folio — the stay itself.
 */
type FolioSettlementAnchor =
  | { key: 'backendFolioId' | 'folioId'; id: number }
  | {
      key: 'stay';
      id: number;
      roomNumber: string;
      guestName: string;
      checkInAt: string;
    };

/**
 * FNV-1a 32-bit of a stay key, folded into the positive int4 range the
 * advisory lock takes. A collision with a folio id only serialises two
 * unrelated settles for a moment; it never merges them.
 */
function stayLockId(key: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash & 0x7fffffff || 1;
}

type FolioBooks = {
  sales: PosCheckout[];
  returns: PosCheckout[];
  /** Σ total of the forward SALEs on the folio (non-void, non-failed). */
  collected: number;
  /** Σ total of the RETURNs that reverse them. */
  returned: number;
  /** collected − returned: what the school actually kept. */
  net: number;
  /** receipt number → how much of that sale has been handed back. */
  reversedBy: Map<string, number>;
};

const POS_PROMO_CODES = {
  SAVE5: {
    code: 'SAVE5',
    label: '5% basket discount',
    percentage: 0.05,
    minSubtotal: 0,
  },
  MARKET10: {
    code: 'MARKET10',
    label: '10% market basket discount',
    percentage: 0.1,
    minSubtotal: 1000,
  },
  FAMILY15: {
    code: 'FAMILY15',
    label: '15% family basket discount',
    percentage: 0.15,
    minSubtotal: 2000,
  },
} as const;

const POS_CUSTOMER_PRICING_RULES = {
  PUBLIC: {
    code: 'PUBLIC',
    label: 'Public guest',
    description:
      'Standard menu pricing for regular cafeteria or restaurant checkout.',
    discountRate: 0,
  },
  STAFF_MEAL: {
    code: 'STAFF_MEAL',
    label: 'Staff meal',
    description: 'Apply a 15% meal discount for internal staff orders.',
    discountRate: 0.15,
  },
  COMPANY_SUBSIDIZED: {
    code: 'COMPANY_SUBSIDIZED',
    label: 'Company subsidized',
    description: 'Apply a 30% subsidy for approved internal meal programs.',
    discountRate: 0.3,
  },
} as const;

type PosCustomerPricingRule =
  (typeof POS_CUSTOMER_PRICING_RULES)[keyof typeof POS_CUSTOMER_PRICING_RULES];

type QuoteLine = {
  lineId?: string | null;
  productId?: number | null;
  sku?: string | null;
  title?: string | null;
  category?: string | null;
  metadata?: Record<string, any> | null;
  currency: string;
  taxRate: number;
  unitPrice: number;
  quantity: number;
  grossSubtotal: number;
  customerTypeDiscount: number;
  automaticDiscount: number;
  promoCodeDiscount: number;
  taxableBase: number;
  taxAmount: number;
  total: number;
  promotionLabels: string[];
};

type ResolvedQuoteLineInput = {
  lineId?: string | null;
  productId?: number | null;
  sku?: string | null;
  title?: string | null;
  category?: string | null;
  metadata?: Record<string, any> | null;
  currency: string;
  taxRate: number;
  unitPrice: number;
  quantity: number;
};

const NORMALIZED_CHECKOUT_ITEM_METADATA_KEYS = [
  'serviceFormat',
  'serviceType',
  'tableArea',
  'tableStatus',
  'course',
  'courseServiceState',
] as const;

const NORMALIZED_CHECKOUT_ITEM_LABEL_KEYS = [
  'tableId',
  'tableLabel',
  'seatLabel',
  'billId',
  'billLabel',
  'serviceOwner',
  'courseOrderedAt',
  'courseFiredAt',
  'courseReadyAt',
  'courseServedAt',
  'stylistUserId',
  'stylistName',
] as const;

@Injectable()
export class PosCheckoutService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(PosCheckout)
    private readonly posCheckoutsRepository: Repository<PosCheckout>,
    @InjectRepository(Branch)
    private readonly branchesRepository: Repository<Branch>,
    @InjectRepository(PartnerCredential)
    private readonly partnerCredentialsRepository: Repository<PartnerCredential>,
    @InjectRepository(Product)
    private readonly productsRepository: Repository<Product>,
    @InjectRepository(PosRegisterSession)
    private readonly registerSessionsRepository: Repository<PosRegisterSession>,
    @InjectRepository(PosSuspendedCart)
    private readonly suspendedCartsRepository: Repository<PosSuspendedCart>,
    private readonly inventoryLedgerService: InventoryLedgerService,
    private readonly variantInventoryService: VariantInventoryService,
    private readonly productAliasesService: ProductAliasesService,
    private readonly emailService: EmailService,
    private readonly generalLedger: GeneralLedgerService,
    private readonly productCost: ProductCostService,
    private readonly ingredients: IngredientsService,
  ) {}

  private readonly logger = new Logger(PosCheckoutService.name);

  /**
   * Resolve the authoritative occurredAt for a checkout — independent of the POS
   * device clock.
   *
   * The daily reports bucket sales by occurredAt (EAT calendar day), so a device
   * with a fast/mis-set clock could otherwise misfile a sale into the wrong day.
   * We therefore trust the client-captured time in all cases, but apply strict
   * clamping to prevent future-dated entries:
   *
   *  - Any capture: use the client-supplied occurredAt as the authoritative time
   *    (it reflects when the operator actually rang up the sale).
   *  - Future timestamps (> 2 min ahead of server): clamp to server "now" to
   *    guard against device clocks that are running fast.
   *
   * Why we no longer use server receive-time for ONLINE_CAPTURED:
   * The previous approach stamped server "now" at sync time, not capture time.
   * Any brief network blip that queued a receipt in the outbox (even for < 1 s)
   * could delay the sync across an EAT midnight boundary and file the sale into
   * the wrong report day — exactly the scenario we must prevent.  An NTP-synced
   * online device's capture timestamp is just as authoritative as the server's
   * and avoids the race entirely.
   */
  private resolveOccurredAt(
    rawOccurredAt: string,
    captureState?: string | null,
  ): Date {
    const serverNow = new Date();

    // Trust the real capture time, but never accept a timestamp in the future.
    const FUTURE_GRACE_MS = 2 * 60_000; // tolerate ~2 min of skew + network latency
    const parsed = new Date(rawOccurredAt);
    if (Number.isNaN(parsed.getTime())) {
      return serverNow;
    }
    if (parsed.getTime() > serverNow.getTime() + FUTURE_GRACE_MS) {
      this.logger.warn(
        `POS checkout occurredAt ${parsed.toISOString()} is ahead of server time ` +
          `${serverNow.toISOString()} — clamping to server time (device clock skew).`,
      );
      return serverNow;
    }
    return parsed;
  }

  async quote(dto: QuotePosCheckoutDto): Promise<PosCheckoutQuoteResponseDto> {
    if (!dto.items.length) {
      throw new BadRequestException(
        'POS checkout quote requires at least one item',
      );
    }

    const branch = await this.assertScope(dto.branchId, undefined);
    const branchTaxRate = this.resolveBranchTaxRate(branch);
    const resolvedLines = await Promise.all(
      dto.items.map((item) =>
        this.resolveQuoteLine(dto.branchId, item, branchTaxRate),
      ),
    );

    const branchTaxInclusive =
      branchTaxRate > 0 && Boolean(branch?.taxInclusive);

    return {
      ...this.buildQuoteResponse(dto, resolvedLines, branchTaxInclusive),
      branchTaxEnabled: branchTaxRate > 0,
      branchTaxRate,
      branchTaxInclusive,
    };
  }

  async findAll(
    query: ListPosCheckoutsQueryDto,
  ): Promise<PosCheckoutPageResponseDto> {
    const page = Math.max(query.page ?? 1, 1);
    const perPage = Math.min(Math.max(query.limit ?? 20, 1), 200);

    const qb = this.posCheckoutsRepository
      .createQueryBuilder('checkout')
      .where('checkout.branchId = :branchId', { branchId: query.branchId })
      // Never surface VOIDED records in normal list/report queries.
      // Callers can still fetch a specific voided checkout by id.
      .andWhere('checkout.status != :voided', {
        voided: PosCheckoutStatus.VOIDED,
      })
      .orderBy('checkout.occurredAt', 'DESC')
      .addOrderBy('checkout.id', 'DESC')
      .skip((page - 1) * perPage)
      .take(perPage);

    if (query.status) {
      qb.andWhere('checkout.status = :status', { status: query.status });
    }

    if (query.transactionType) {
      qb.andWhere('checkout.transactionType = :transactionType', {
        transactionType: query.transactionType,
      });
    }

    if (query.registerId) {
      qb.andWhere('checkout.registerId = :registerId', {
        registerId: query.registerId,
      });
    }

    if (query.registerSessionId) {
      qb.andWhere('checkout.registerSessionId = :registerSessionId', {
        registerSessionId: query.registerSessionId,
      });
    }

    if (query.fromAt) {
      const fromAt = new Date(query.fromAt);
      if (!Number.isNaN(fromAt.getTime())) {
        qb.andWhere('checkout.occurredAt >= :fromAt', { fromAt });
      }
    }

    if (query.toAt) {
      const toAt = new Date(query.toAt);
      if (!Number.isNaN(toAt.getTime())) {
        qb.andWhere('checkout.occurredAt <= :toAt', { toAt });
      }
    }

    // Receipt lookup by number or by name. The name lives in metadata: the
    // folio formats stamp their occupant (hotel guest, SCHOOL pupil) as
    // `guestName`, an attached customer as `customerName` and
    // `customerProfile.name`. `#` is stripped so "#R-104" finds "R-104".
    const term = String(query.q || '')
      .replace(/^#+/, '')
      .trim();
    if (term) {
      const like = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const clauses = [
        'checkout.receiptNumber ILIKE :qLike',
        "checkout.metadata->>'guestName' ILIKE :qLike",
        "checkout.metadata->>'customerName' ILIKE :qLike",
        "checkout.metadata->'customerProfile'->>'name' ILIKE :qLike",
        'checkout.cashierName ILIKE :qLike',
      ];
      const params: Record<string, unknown> = { qLike: like };
      if (/^\d{1,9}$/.test(term)) {
        clauses.push('checkout.id = :qId');
        params.qId = Number(term);
      }
      qb.andWhere(`(${clauses.join(' OR ')})`, params);
    }

    const [items, total] = await qb.getManyAndCount();

    return {
      items: items.map((item) => this.toListItem(item)),
      total,
      page,
      perPage,
      totalPages: Math.ceil(total / perPage),
    };
  }

  async findOne(id: number, branchId: number): Promise<PosCheckoutResponseDto> {
    const checkout = await this.findOneById(id);

    if (checkout.branchId !== branchId) {
      throw new BadRequestException(
        `POS checkout ${id} does not belong to branch ${branchId}`,
      );
    }

    return this.toResponse(checkout);
  }

  /**
   * Customer directory lookup for the register. There is no dedicated customer
   * table — distinct customers are derived from the `customerProfile` metadata
   * stamped onto prior (non-voided) checkouts in the branch. Matches the free
   * text against the customer name (substring, case-insensitive) and the phone
   * digits, returning the most-recently-seen customers first.
   */
  async searchCustomers(
    query: SearchPosCustomersQueryDto,
  ): Promise<PosCustomerSearchResponseDto> {
    const term = String(query.q || '').trim();
    if (!term) {
      return { items: [] };
    }
    const limit = Math.min(Math.max(query.limit ?? 12, 1), 50);
    const digits = term.replace(/\D+/g, '');

    const nameExpr = "checkout.metadata->'customerProfile'->>'name'";
    const phoneExpr = "checkout.metadata->'customerProfile'->>'phoneNumber'";
    const refExpr = "checkout.metadata->'customerProfile'->>'reference'";
    const phoneDigitsExpr = `regexp_replace(COALESCE(${phoneExpr}, ''), '\\D', '', 'g')`;

    const qb = this.posCheckoutsRepository
      .createQueryBuilder('checkout')
      .select(nameExpr, 'name')
      .addSelect(phoneExpr, 'phoneNumber')
      .addSelect(`MAX(${refExpr})`, 'reference')
      .addSelect('MAX(checkout.occurredAt)', 'lastSeenAt')
      .where('checkout.branchId = :branchId', { branchId: query.branchId })
      .andWhere('checkout.status != :voided', {
        voided: PosCheckoutStatus.VOIDED,
      })
      .andWhere(
        `(COALESCE(${nameExpr}, '') <> '' OR COALESCE(${phoneExpr}, '') <> '')`,
      )
      .andWhere(
        new Brackets((w) => {
          w.where(`${nameExpr} ILIKE :like`, { like: `%${term}%` });
          if (digits) {
            w.orWhere(`${phoneDigitsExpr} LIKE :digits`, {
              digits: `%${digits}%`,
            });
          }
        }),
      )
      .groupBy(nameExpr)
      .addGroupBy(phoneExpr)
      .orderBy('MAX(checkout.occurredAt)', 'DESC')
      .limit(limit);

    const rows = await qb.getRawMany<{
      name: string | null;
      phoneNumber: string | null;
      reference: string | null;
      lastSeenAt: Date | string | null;
    }>();

    return {
      items: rows.map((row) => ({
        name: row.name ?? null,
        phoneNumber: row.phoneNumber ?? null,
        reference: row.reference ?? null,
        lastSeenAt:
          row.lastSeenAt instanceof Date
            ? row.lastSeenAt.toISOString()
            : (row.lastSeenAt ?? null),
      })),
    };
  }

  async ingest(
    dto: IngestPosCheckoutDto,
    actor: {
      id?: number | null;
      email?: string | null;
      roles?: string[];
    } = {},
  ): Promise<PosCheckoutResponseDto> {
    if (!dto.items.length) {
      throw new BadRequestException(
        'POS checkout ingestion requires at least one item',
      );
    }

    if (
      dto.transactionType === PosCheckoutTransactionType.RETURN &&
      !this.normalizeOptionalString(dto.sourceReceiptNumber)
    ) {
      throw new BadRequestException(
        'POS return ingestion requires sourceReceiptNumber',
      );
    }

    this.assertPricingSummary(dto.pricingSummary, dto);

    let existing = await this.findExistingForIdempotency(dto);
    // An idempotency key names a REQUEST, so a second request under the same
    // key is a replay — unless it is a different receipt. The till used to key
    // every HOTEL full settlement as `hotel-fullsettle-<branch>-<folio>|<amount>|F`,
    // which is the same string every night for a guest paying the same rate on
    // one folio: Muntaha Room 411 paid 3,000 four nights running and the server
    // answered nights two to four with night one's receipt. The device filed
    // each as synced, so the till read 26,000 for a session the owner's report
    // put at 23,000, and the books were short three nights of a real guest.
    //
    // A collision from another receipt therefore falls through to the folio
    // guards below — the same-amount window and the fully-paid cap — which are
    // the rules that actually know a duplicate from a repeat, under a key made
    // unique by the receipt's own identity so the row can still be written.
    let effectiveIdempotencyKey = this.normalizeOptionalString(
      dto.idempotencyKey,
    );
    if (existing && !this.isSameReceipt(existing, dto)) {
      const receiptIdentity =
        this.normalizeOptionalString(dto.externalCheckoutId) ??
        this.normalizeOptionalString(dto.receiptNumber);
      if (effectiveIdempotencyKey && receiptIdentity) {
        effectiveIdempotencyKey = `${effectiveIdempotencyKey}#${receiptIdentity}`;
        this.logger.warn(
          `Idempotency key ${dto.idempotencyKey} on branch ${dto.branchId} was already used by checkout ${existing.id} (${existing.receiptNumber ?? existing.externalCheckoutId ?? 'no receipt'}); ingesting ${receiptIdentity} under ${effectiveIdempotencyKey}`,
        );
        existing = await this.posCheckoutsRepository.findOne({
          where: {
            branchId: dto.branchId,
            idempotencyKey: effectiveIdempotencyKey,
          },
        });
      }
    }
    if (existing && existing.status !== PosCheckoutStatus.FAILED) {
      return this.toResponse(existing);
    }
    // A FAILED row is a captured sale the device still holds and keeps retrying.
    // Echoing the old failure straight back made every retry a no-op: the row
    // stayed dead on the server (excluded from revenue, since reports read
    // PROCESSED only) while the device's "not yet synced" banner never cleared —
    // it re-posted, got FAILED back, and showed the warning again, forever.
    // Re-run processing on the SAME row instead. Safe against double-counting:
    // all stock/ledger work happens inside the processing transaction below, so a
    // row that reached FAILED committed no movements to repeat, and reusing its
    // id updates that row rather than minting a second revenue record.
    const retryOf = existing ?? null;

    const branch = await this.assertScope(
      dto.branchId,
      dto.partnerCredentialId,
    );
    // RETAIL stock semantics differ from every other format (see the stock loop
    // below): a branch inventory row — not the global product.manageStock flag —
    // is what says "this branch counts units of this SKU", and a sale must never
    // be destroyed by an oversell. Resolved once, here, so the loop stays cheap.
    const isRetailBranch = this.isRetailServiceFormat(branch);

    // Tax is deliberately NOT enforced here. assertPricingSummary already checks
    // the client's own summary against its own totals, which is the right guard;
    // asserting taxAmount against the CURRENT branch rate would permanently
    // strand every offline receipt captured before the owner flipped the VAT
    // toggle and synced after it — real money stuck in the outbox with no way
    // through. Warn so a genuine client/server drift is visible in the logs, and
    // revisit enforcement only once the rate carries an effective-from date.
    this.warnOnTaxDrift(branch, dto);

    // Authoritative sale time — independent of the device clock (server time for
    // online captures; clamped device time for offline captures).
    const occurredAt = this.resolveOccurredAt(dto.occurredAt, dto.captureState);

    const checkoutDraft = this.posCheckoutsRepository.create({
      branchId: dto.branchId,
      partnerCredentialId: dto.partnerCredentialId ?? null,
      externalCheckoutId: this.normalizeOptionalString(dto.externalCheckoutId),
      idempotencyKey: effectiveIdempotencyKey,
      registerId: this.normalizeOptionalString(dto.registerId),
      registerSessionId: dto.registerSessionId ?? null,
      suspendedCartId: dto.suspendedCartId ?? null,
      receiptNumber: this.normalizeOptionalString(dto.receiptNumber),
      verificationCode: this.normalizeVerificationCode(dto.verificationCode),
      transactionType: dto.transactionType,
      status: PosCheckoutStatus.RECEIVED,
      currency: dto.currency.trim().toUpperCase(),
      subtotal: dto.subtotal,
      discountAmount: dto.discountAmount ?? 0,
      taxAmount: dto.taxAmount ?? 0,
      total: dto.total,
      paidAmount: dto.paidAmount ?? 0,
      changeDue: dto.changeDue ?? 0,
      tipAmount: dto.tipAmount ?? 0,
      itemCount: dto.items.length,
      occurredAt,
      cashierUserId: dto.cashierUserId ?? actor.id ?? null,
      cashierName: this.normalizeOptionalString(dto.cashierName),
      note: this.normalizeOptionalString(dto.note),
      failureReason: null,
      metadata: this.buildCheckoutMetadata(dto),
      tenders: dto.tenders ?? [],
      items: dto.items.map((item) => ({
        ...item,
        aliasValue: this.normalizeOptionalString(item.aliasValue),
        sku: this.normalizeOptionalString(item.sku),
        title: this.normalizeOptionalString(item.title),
        note: this.normalizeOptionalString(item.note),
        reasonCode: this.normalizeOptionalString(item.reasonCode),
        discountAmount: item.discountAmount ?? 0,
        taxRate: item.taxRate ?? null,
        taxableBase: item.taxableBase ?? null,
        taxAmount: item.taxAmount ?? 0,
        metadata: this.normalizeCheckoutItemMetadata(item.metadata),
      })),
    });

    // On a retry, carry the dead row's identity so the save below UPDATES it
    // instead of inserting a second row for the same sale.
    if (retryOf) {
      checkoutDraft.id = retryOf.id;
      checkoutDraft.createdAt = retryOf.createdAt;
    }

    // Folio-scoped settlement dedupe (see FOLIO_SETTLE_DEDUPE_WINDOW_MS). When
    // this checkout settles a hospitality folio, serialise concurrent taps on
    // the same folio with a transaction-scoped advisory lock, re-check for a
    // recent non-voided settlement of the same amount, and collapse a duplicate
    // to the original instead of minting a second revenue row.
    const folioLockId = this.resolveFolioSettlementLockId(dto);
    let checkout: PosCheckout;
    if (folioLockId != null) {
      const result = await this.dataSource.transaction(async (manager) => {
        await manager.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [
          dto.branchId,
          folioLockId,
        ]);
        const books = await this.readFolioBooks(dto, manager);
        const duplicate =
          (await this.findExistingFolioSettlement(dto, manager, books)) ??
          this.findFullyPaidFolioDuplicate(dto, books);
        if (duplicate) {
          return { duplicate, folioCollected: books?.net ?? null };
        }
        const saved = await manager
          .getRepository(PosCheckout)
          .save(checkoutDraft);
        return { saved };
      });
      if (result.duplicate) {
        this.logger.warn(
          `Collapsed duplicate folio settlement for branch ${dto.branchId} ${this.describeFolioAnchor(dto)} (amount ${dto.total}) onto checkout ${result.duplicate.id}`,
        );
        // Say so, rather than handing back the original as though it were the
        // row just posted. The till cannot tell the two apart otherwise — it
        // marks its own receipt reconciled and goes on to credit the folio for
        // money that was never banked a second time, which is the same
        // over-credit the collapse exists to prevent, arriving from the other
        // side. The client keys on `duplicateOfReceiptNumber` being present.
        return {
          ...this.toResponse(result.duplicate),
          collapsedDuplicate: true,
          // What the books hold for this folio net of refunds — the figure the
          // till puts the roll on, rather than only unwinding its own write.
          folioCollected: result.folioCollected ?? null,
          duplicateOfReceiptNumber: result.duplicate.receiptNumber ?? null,
          submittedReceiptNumber:
            this.normalizeOptionalString(dto.receiptNumber) ?? null,
        };
      }
      checkout = result.saved!;
    } else {
      checkout = await this.posCheckoutsRepository.save(checkoutDraft);
    }

    // Lines that carried no catalogue product, collected as the stock loop runs
    // and stamped onto the checkout so an unmapped barcode stays traceable.
    const nonInventoryLines: ReturnType<
      PosCheckoutService['describeNonInventoryLine']
    >[] = [];
    // RETAIL lines that asked for more units than the branch had on hand. The
    // sale still completes (see the clamp in the stock loop); the shortfall is
    // recorded here so an oversell is visible rather than silently swallowed.
    const oversoldLines: ReturnType<
      PosCheckoutService['describeOversoldLine']
    >[] = [];
    // Lines that named a variant which does not exist on the product. Recorded
    // rather than thrown: the sale is still real money.
    const unresolvedVariantLines: ReturnType<
      PosCheckoutService['describeNonInventoryLine']
    >[] = [];

    try {
      await this.dataSource.transaction(async (manager) => {
        nonInventoryLines.length = 0;
        oversoldLines.length = 0;
        unresolvedVariantLines.length = 0;
        const registerSession = await this.assertRegisterSession(dto, manager);
        const suspendedCart = await this.assertSuspendedCart(
          dto,
          registerSession,
          manager,
        );

        await this.assertReturnSourceSaleProcessed(
          dto,
          manager,
          isRetailBranch,
        );

        if (registerSession && !checkout.registerId) {
          checkout.registerId = registerSession.registerId;
        }
        if (registerSession && checkout.registerSessionId == null) {
          checkout.registerSessionId = registerSession.id;
        }
        if (suspendedCart && checkout.suspendedCartId == null) {
          checkout.suspendedCartId = suspendedCart.id;
        }

        for (const item of dto.items) {
          const productId = await this.resolveProductId(
            dto.branchId,
            dto.partnerCredentialId,
            item,
          );
          // No product behind this line — it is an ad-hoc charge, not stock.
          // Packaging charges, manager discounts, late fees, printing presets and
          // typed custom quote lines all post with productId null, and a line
          // that isn't in the catalogue has no inventory to move. Rejecting the
          // whole sale over one of them lost the money for every OTHER line on
          // the receipt too (prod: a 295k rent collection, packaging-charge cafe
          // sales, printing jobs). Record the line, skip the movement, keep the
          // sale. Non-catalogue lines are listed on the checkout metadata so a
          // genuinely mis-mapped barcode is still traceable rather than silent.
          if (productId == null) {
            nonInventoryLines.push(this.describeNonInventoryLine(item));
            continue;
          }
          const quantity = Math.abs(item.quantity);
          const movementType =
            dto.transactionType === PosCheckoutTransactionType.SALE
              ? StockMovementType.SALE
              : StockMovementType.ADJUSTMENT;
          const quantityDelta =
            dto.transactionType === PosCheckoutTransactionType.SALE
              ? -quantity
              : quantity;

          // RETAIL variant line: decrement the specific variant's stock, which
          // cascades to the product-level rollup. Runs BEFORE the manageStock
          // gate because variant products are stock-tracked at the variant level
          // even when the product-level manageStock flag is false.
          const { variantId, requested: variantRequested } =
            await this.resolveCheckoutVariantId(productId, item, manager);
          if (variantRequested && !variantId) {
            // The line named a variant that does not exist on this product.
            // Falling through to the product path would decrement the wrong
            // thing (or, on manageStock=false, nothing) without a word.
            unresolvedVariantLines.push(this.describeNonInventoryLine(item));
          }
          if (variantId) {
            const variantDelta = isRetailBranch
              ? await this.clampRetailSaleDelta(
                  quantityDelta,
                  () =>
                    this.readVariantOnHand(dto.branchId, variantId, manager),
                  item,
                  oversoldLines,
                )
              : quantityDelta;
            if (variantDelta !== 0) {
              await this.variantInventoryService.recordVariantMovement(
                {
                  branchId: dto.branchId,
                  productId,
                  variantId,
                  quantityDelta: variantDelta,
                  movementType,
                  sourceType: 'POS_CHECKOUT',
                  sourceReferenceId: checkout.id,
                  actorUserId: actor.id ?? null,
                  note: this.buildMovementNote(dto, item),
                  occurredAt,
                },
                manager,
              );
            }
            continue;
          }

          // Only deduct inventory for products that explicitly opt in to stock
          // management. Products with manageStock = false (the default) are
          // treated as always-available (e.g. made-to-order food items) and
          // must not be deducted — doing so would immediately fail because they
          // have no inventory record (onHand starts at 0).
          //
          // RETAIL is the exception, and deliberately so: manageStock is a
          // GLOBAL product flag, but whether a branch counts units of a SKU is a
          // PER-BRANCH fact, and the branch inventory row is exactly that fact.
          // Every RETAIL branch in production carries inventory rows on products
          // whose manageStock is false (they are created by PO receipts, counts
          // and adjustments, none of which set the flag), so the flag alone left
          // on-hand rising forever and never falling on a sale. Gated on RETAIL
          // so QSR/CAFETERIA keep "made-to-order, always available" — those
          // formats hold inventory rows for ingredients and must not decrement.
          const product = await manager.getRepository(Product).findOne({
            where: { id: productId },
            select: ['id', 'manageStock'],
          });

          let shouldDecrement = Boolean(product?.manageStock);
          if (!shouldDecrement && isRetailBranch) {
            shouldDecrement = await manager
              .getRepository(BranchInventory)
              .exists({ where: { branchId: dto.branchId, productId } });
          }

          if (!shouldDecrement) {
            continue;
          }

          // Clamp instead of throwing. recordMovement rejects a movement that
          // would drive on-hand negative, and that rejection aborts the whole
          // checkout transaction — the sale lands FAILED and drops out of every
          // report (production already holds such rows). Losing the revenue is
          // strictly worse than an imprecise stock count, so an oversold line
          // records what it could and reports the shortfall on the checkout
          // instead of failing the sale.
          //
          // Every decremented line is clamped, not only RETAIL's: the only
          // other way here is a product that opted in with manageStock — a QSR
          // store product, a bottled drink counted from the fridge — and a
          // till that rang up the last Coke twice, or one that never had an
          // opening count entered, must not lose the whole order over it.
          const appliedDelta = await this.clampRetailSaleDelta(
            quantityDelta,
            () => this.readProductOnHand(dto.branchId, productId, manager),
            item,
            oversoldLines,
          );

          if (appliedDelta === 0) {
            continue;
          }

          await this.inventoryLedgerService.recordMovement(
            {
              branchId: dto.branchId,
              productId,
              movementType,
              quantityDelta: appliedDelta,
              sourceType: 'POS_CHECKOUT',
              sourceReferenceId: checkout.id,
              actorUserId: actor.id ?? null,
              note: this.buildMovementNote(dto, item),
              occurredAt,
            },
            manager,
          );
        }

        checkout.status = PosCheckoutStatus.PROCESSED;
        checkout.processedAt = new Date();
        checkout.failureReason = null;
        checkout.metadata = {
          ...(checkout.metadata ?? {}),
          nonInventoryLines: nonInventoryLines.length
            ? nonInventoryLines
            : null,
          oversoldLines: oversoldLines.length ? oversoldLines : null,
          unresolvedVariantLines: unresolvedVariantLines.length
            ? unresolvedVariantLines
            : null,
        };

        if (suspendedCart) {
          suspendedCart.status = PosSuspendedCartStatus.RESUMED;
          suspendedCart.resumedAt = new Date();
          suspendedCart.resumedByUserId = actor.id ?? null;
          suspendedCart.resumedByName = actor.email ?? null;
          suspendedCart.metadata = {
            ...(suspendedCart.metadata ?? {}),
            consumedByCheckoutId: checkout.id,
          };
          await manager.getRepository(PosSuspendedCart).save(suspendedCart);
        }

        await manager.getRepository(PosCheckout).save(checkout);
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unknown POS checkout error';

      await this.posCheckoutsRepository.save({
        ...checkout,
        status: PosCheckoutStatus.FAILED,
        processedAt: new Date(),
        failureReason: message,
      });

      if (
        error instanceof BadRequestException ||
        error instanceof NotFoundException
      ) {
        return this.toResponse(await this.findOneById(checkout.id));
      }

      throw error;
    }

    const processed = await this.findOneById(checkout.id);

    // Post the sale to the general ledger (best-effort — the checkout is the
    // source of truth; a ledger hiccup must never fail a sale, and the
    // reconciliation harness in a later phase detects any gaps).
    await this.postCheckoutToLedger(processed).catch((error) => {
      this.logger.warn(
        `GL posting failed for checkout ${checkout.id}: ${
          error instanceof Error ? error.message : error
        }`,
      );
    });

    // Draw the recipes down off the kitchen's shelf (QSR). Best-effort and
    // after the commit for the same reason as the ledger: the sale is the
    // truth and the shelf is bookkeeping about it. The movement key is
    // deterministic, so a re-synced checkout writes nothing twice.
    await this.ingredients
      .consumeForCheckout(processed, branch)
      .catch((error) => {
        this.logger.warn(
          `Ingredient consumption failed for checkout ${checkout.id}: ${
            error instanceof Error ? error.message : error
          }`,
        );
      });

    // Fire receipt email to customer if email is available
    const customerEmail =
      (checkout.metadata as any)?.customerProfile?.email ||
      (checkout.metadata as any)?.customer?.email;
    if (customerEmail) {
      void (async () => {
        try {
          const branch = await this.branchesRepository.findOne({
            where: { id: checkout.branchId },
          });
          const items = (checkout.items ?? []).map((item) => ({
            name: item.title || `Product #${item.productId ?? '?'}`,
            qty: item.quantity,
            price: item.unitPrice,
            total: item.lineTotal,
          }));
          const tenders = (checkout.tenders ?? []).map((t) => ({
            method: t.method,
            amount: t.amount,
          }));
          await this.emailService.sendPosReceiptEmail(customerEmail, {
            receiptNumber: checkout.receiptNumber || String(checkout.id),
            branchName: branch?.name || 'SUUQ POS',
            branchAddress: branch?.address ?? null,
            branchPhone: (branch as any)?.phone ?? null,
            items,
            subtotal: checkout.subtotal,
            total: checkout.total,
            currency: checkout.currency,
            date: checkout.processedAt ?? new Date(),
            tenders,
          });
        } catch (err: any) {
          // Non-fatal — log and continue
          console.warn(
            `[PosCheckout] Receipt email failed for checkout ${checkout.id}: ${err?.message}`,
          );
        }
      })();
    }

    return this.toResponse(processed);
  }

  /**
   * Resolve a sale line's product variant from its metadata (variantId or
   * variantKey), scoped to the line's product. Returns null for non-variant
   * lines so checkout falls through to the product-level decrement.
   */
  /**
   * The variant a checkout line moves stock for.
   *
   * Reads the top-level `variantId`/`variantKey` first and falls back to the
   * same keys inside `metadata` — the only channel that existed before the DTO
   * carried them, and still the only one an offline outbox record captured on an
   * older client will have. The fallback is permanent, not transitional.
   *
   * Returns `{ variantId, requested }`: `requested` says the line NAMED a
   * variant, so a null id means the reference did not resolve. That case used to
   * fall through to the product-level path in silence, where a manageStock=false
   * product then decremented nothing at all — a typo'd key lost the movement
   * with no trace. The caller records it on the checkout instead.
   */
  private async resolveCheckoutVariantId(
    productId: number,
    item: PosCheckoutItemDto,
    manager: EntityManager,
  ): Promise<{ variantId: number | null; requested: boolean }> {
    const metadata =
      item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
    const rawId = Number(item.variantId ?? metadata.variantId);
    const rawKeySource = item.variantKey ?? metadata.variantKey;
    const variantKey =
      typeof rawKeySource === 'string' ? rawKeySource.trim() : '';
    const requested = (Number.isFinite(rawId) && rawId > 0) || !!variantKey;

    if (!requested) {
      return { variantId: null, requested: false };
    }

    const repo = manager.getRepository(ProductVariant);
    if (Number.isFinite(rawId) && rawId > 0) {
      const byId = await repo.findOne({ where: { id: rawId, productId } });
      if (byId) {
        return { variantId: byId.id, requested: true };
      }
    }
    if (variantKey) {
      const byKey = await repo.findOne({ where: { productId, variantKey } });
      if (byKey) {
        return { variantId: byKey.id, requested: true };
      }
    }
    return { variantId: null, requested: true };
  }

  /**
   * The catalogue product a checkout line moves stock for, or `null` when the
   * line has none.
   *
   * This used to throw — and because the throw happened inside the processing
   * transaction, one non-catalogue line failed the ENTIRE checkout: the row was
   * saved FAILED, excluded from every report (they read PROCESSED only), and the
   * capturing device retried it forever behind a "not yet synced" warning.
   *
   * A sale that already happened cannot be un-happened by refusing to record it,
   * so a missing product now costs only its stock movement, never the receipt.
   * Callers record what was skipped (see describeNonInventoryLine).
   */
  private async resolveProductId(
    branchId: number,
    partnerCredentialId: number | undefined,
    item: PosCheckoutItemDto,
  ): Promise<number | null> {
    if (item.productId != null) {
      return item.productId;
    }

    if (!item.aliasType || !item.aliasValue?.trim()) {
      return null;
    }

    return this.productAliasesService.resolveProductIdForBranch(
      branchId,
      partnerCredentialId,
      item.aliasType,
      item.aliasValue,
    );
  }

  /** Audit descriptor for a line that carried no catalogue product. */
  private describeNonInventoryLine(item: PosCheckoutItemDto): {
    lineId: string | null;
    sku: string | null;
    title: string | null;
    alias: string | null;
    quantity: number;
  } {
    return {
      lineId: this.normalizeOptionalString(item.lineId),
      sku: this.normalizeOptionalString(item.sku),
      title: this.normalizeOptionalString(item.title),
      alias:
        item.aliasType && item.aliasValue?.trim()
          ? `${item.aliasType}:${item.aliasValue.trim()}`
          : null,
      quantity: Number(item.quantity ?? 0),
    };
  }

  /** True only for the RETAIL service format (see the stock loop in ingest). */
  private isRetailServiceFormat(branch: Branch | null | undefined): boolean {
    return (
      String(branch?.serviceFormat ?? '')
        .trim()
        .toUpperCase() === 'RETAIL'
    );
  }

  private describeOversoldLine(
    item: PosCheckoutItemDto,
    requested: number,
    applied: number,
  ): {
    lineId: string | null;
    sku: string | null;
    title: string | null;
    requested: number;
    applied: number;
    shortfall: number;
  } {
    return {
      lineId: this.normalizeOptionalString(item.lineId),
      sku: this.normalizeOptionalString(item.sku),
      title: this.normalizeOptionalString(item.title),
      requested,
      applied,
      shortfall: this.roundMoney(requested - applied),
    };
  }

  private async readProductOnHand(
    branchId: number,
    productId: number,
    manager: EntityManager,
  ): Promise<number> {
    const row = await manager.getRepository(BranchInventory).findOne({
      where: { branchId, productId },
      select: ['id', 'quantityOnHand'],
    });
    return Number(row?.quantityOnHand ?? 0);
  }

  private async readVariantOnHand(
    branchId: number,
    variantId: number,
    manager: EntityManager,
  ): Promise<number> {
    const row = await manager.getRepository(BranchInventoryVariant).findOne({
      where: { branchId, variantId },
      select: ['id', 'quantityOnHand'],
    });
    return Number(row?.quantityOnHand ?? 0);
  }

  /**
   * Clamp a sale movement to the units the branch actually holds.
   *
   * Named for the RETAIL case it was written for; every decremented line goes
   * through it now (see the ingest stock loop), because a QSR store product
   * can be oversold the same way and losing the sale is the same wrong answer.
   *
   * Returning 0 means "record no movement" — the caller skips the ledger write
   * entirely. Anything clamped (including to 0) is appended to `oversoldLines`
   * so the shortfall reaches the checkout metadata. Returns positive deltas
   * (returns/refunds) untouched: those add stock back and can never go negative.
   */
  private async clampRetailSaleDelta(
    quantityDelta: number,
    readOnHand: () => Promise<number>,
    item: PosCheckoutItemDto,
    oversoldLines: ReturnType<PosCheckoutService['describeOversoldLine']>[],
  ): Promise<number> {
    if (quantityDelta >= 0) {
      return quantityDelta;
    }

    const requested = Math.abs(quantityDelta);
    const onHand = await readOnHand();
    const applied = Math.min(requested, Math.max(0, onHand));

    if (applied < requested) {
      oversoldLines.push(this.describeOversoldLine(item, requested, applied));
    }

    return -applied;
  }

  /**
   * The branch's tax (VAT) rate as a fraction, or 0 when the branch does not
   * charge tax. Owners set both from Seller HQ; every service format honours
   * it. Kept as a fraction end to end — the percent form exists only in the
   * Seller HQ input.
   */
  private resolveBranchTaxRate(branch: Branch | undefined | null): number {
    if (!branch?.taxEnabled) {
      return 0;
    }
    const rate = Number(branch.taxRate ?? 0);
    return Number.isFinite(rate) && rate > 0 ? rate : 0;
  }

  /**
   * Splits a discounted line amount into its ex-tax base and its tax.
   *
   * Exclusive: the amount IS the base and the tax sits on top.
   * Inclusive: the amount is the gross the customer pays and the tax comes out
   * of it.
   *
   * Either way the caller's `base + tax` is what the line is worth, so every
   * downstream total, ledger split and receipt row is written once.
   */
  private splitLineTax(
    discounted: number,
    rate: number,
    inclusive: boolean,
  ): { taxableBase: number; taxAmount: number } {
    const r = Number(rate) || 0;
    if (r <= 0) {
      return { taxableBase: discounted, taxAmount: 0 };
    }
    if (!inclusive) {
      return {
        taxableBase: discounted,
        taxAmount: this.roundMoney(discounted * r),
      };
    }
    const taxableBase = this.roundMoney(discounted / (1 + r));
    return {
      taxableBase,
      taxAmount: this.roundMoney(discounted - taxableBase),
    };
  }

  private async resolveQuoteLine(
    branchId: number,
    item: QuotePosCheckoutItemDto,
    branchTaxRate = 0,
  ): Promise<ResolvedQuoteLineInput> {
    let resolvedProductId = item.productId ?? null;

    if (
      resolvedProductId == null &&
      item.aliasType &&
      this.normalizeOptionalString(item.aliasValue)
    ) {
      resolvedProductId =
        await this.productAliasesService.resolveProductIdForBranch(
          branchId,
          undefined,
          item.aliasType,
          item.aliasValue,
        );
    }

    const product = resolvedProductId
      ? await this.productsRepository.findOne({
          where: { id: resolvedProductId },
          relations: { category: true },
        })
      : null;

    if (resolvedProductId != null && !product) {
      throw new NotFoundException(
        `Product with ID ${resolvedProductId} not found`,
      );
    }

    const unitPrice = this.roundMoney(
      Number(product?.salePrice ?? product?.price ?? item.unitPrice ?? 0),
    );

    return {
      lineId: this.normalizeOptionalString(item.lineId),
      productId: resolvedProductId,
      sku: this.normalizeOptionalString(item.sku ?? product?.sku) ?? null,
      title: this.normalizeOptionalString(item.title ?? product?.name) ?? null,
      category:
        this.normalizeOptionalString(
          item.category ?? product?.category?.name,
        ) ?? null,
      currency:
        this.normalizeOptionalString(item.currency ?? product?.currency) ??
        'ETB',
      metadata: this.normalizeCheckoutItemMetadata(item.metadata),
      // Branch VAT policy is the ONLY answer, in both directions. A branch that
      // charges no tax quotes no tax — this used to fall through to whatever
      // rate the caller sent, which let any client put a tax line on the bill of
      // a branch that is not registered to charge one, and price it itself.
      //
      // Deliberately not `item.taxRate ?? branchTaxRate`: the register stamps an
      // explicit chargeRate: 0 on every product line, so a nullish fallback
      // would never fire. Not `Math.max` either — that would let a client
      // inflate the tax. Per-product rates are not honoured here; see
      // product.taxRate, which nothing reads.
      taxRate: branchTaxRate,
      unitPrice,
      quantity: Math.max(0.000001, Number(item.quantity || 0)),
    };
  }

  private async assertScope(
    branchId: number,
    partnerCredentialId?: number,
  ): Promise<Branch> {
    const branch = await this.branchesRepository.findOne({
      where: { id: branchId },
    });
    if (!branch) {
      throw new NotFoundException(`Branch with ID ${branchId} not found`);
    }

    if (partnerCredentialId == null) {
      return branch;
    }

    const partnerCredential = await this.partnerCredentialsRepository.findOne({
      where: { id: partnerCredentialId },
    });
    if (!partnerCredential) {
      throw new NotFoundException(
        `Partner credential with ID ${partnerCredentialId} not found`,
      );
    }

    if (
      partnerCredential.branchId != null &&
      partnerCredential.branchId !== branchId
    ) {
      throw new BadRequestException(
        `Partner credential ${partnerCredentialId} is not bound to branch ${branchId}`,
      );
    }
  }

  private buildQuoteResponse(
    dto: QuotePosCheckoutDto,
    resolvedLines: ResolvedQuoteLineInput[],
    taxInclusive = false,
  ): PosCheckoutQuoteResponseDto {
    const customerPricingRule = this.getCustomerPricingRule(
      dto.customerProfile?.customerType,
    );
    const baseLines = resolvedLines.map((line) => ({
      ...line,
      grossSubtotal: this.roundMoney(line.unitPrice * line.quantity),
      customerTypeDiscount:
        customerPricingRule.discountRate > 0 &&
        this.isFoodServiceQuoteLine(line)
          ? this.roundMoney(
              this.roundMoney(line.unitPrice * line.quantity) *
                customerPricingRule.discountRate,
            )
          : 0,
      automaticDiscount: 0,
      promoCodeDiscount: 0,
      taxableBase: 0,
      taxAmount: 0,
      total: 0,
      promotionLabels: [] as string[],
    }));

    const customerTypeDiscount = this.roundMoney(
      baseLines.reduce((sum, line) => sum + line.customerTypeDiscount, 0),
    );

    const automaticPromotions = this.buildAutomaticPromotions(baseLines);
    const automaticDiscount = this.roundMoney(
      automaticPromotions.reduce((sum, promotion) => sum + promotion.amount, 0),
    );

    const linesAfterAutomatic = baseLines.map((line) => {
      const matchingPromotions = automaticPromotions.filter(
        (promotion) => promotion.lineId === line.lineId,
      );
      const lineAutomaticDiscount = this.roundMoney(
        matchingPromotions.reduce(
          (sum, promotion) => sum + promotion.amount,
          0,
        ),
      );

      return {
        ...line,
        automaticDiscount: lineAutomaticDiscount,
        promotionLabels: matchingPromotions.map((promotion) => promotion.label),
      };
    });

    const subtotal = this.roundMoney(
      baseLines.reduce((sum, line) => sum + line.grossSubtotal, 0),
    );
    const subtotalAfterAutomatic = this.roundMoney(
      subtotal - customerTypeDiscount - automaticDiscount,
    );
    const { promoCode, promoCodeError } = this.resolvePromoCode(
      dto.promoCode,
      subtotalAfterAutomatic,
    );
    const promoCodeDiscountTotal = promoCode
      ? this.roundMoney(subtotalAfterAutomatic * promoCode.percentage)
      : 0;
    const safeSubtotalAfterAutomatic =
      subtotalAfterAutomatic > 0 ? subtotalAfterAutomatic : 1;

    const lines = linesAfterAutomatic.map((line, index) => {
      let promoCodeDiscount = 0;

      if (promoCodeDiscountTotal > 0) {
        if (index === linesAfterAutomatic.length - 1) {
          const allocatedSoFar = linesAfterAutomatic
            .slice(0, index)
            .reduce(
              (sum, candidate) =>
                sum +
                this.roundMoney(
                  ((candidate.grossSubtotal -
                    candidate.customerTypeDiscount -
                    candidate.automaticDiscount) /
                    safeSubtotalAfterAutomatic) *
                    promoCodeDiscountTotal,
                ),
              0,
            );
          promoCodeDiscount = this.roundMoney(
            promoCodeDiscountTotal - allocatedSoFar,
          );
        } else {
          promoCodeDiscount = this.roundMoney(
            ((line.grossSubtotal -
              line.customerTypeDiscount -
              line.automaticDiscount) /
              safeSubtotalAfterAutomatic) *
              promoCodeDiscountTotal,
          );
        }
      }

      const discounted = this.roundMoney(
        line.grossSubtotal -
          line.customerTypeDiscount -
          line.automaticDiscount -
          promoCodeDiscount,
      );
      const { taxableBase, taxAmount } = this.splitLineTax(
        discounted,
        line.taxRate,
        taxInclusive,
      );

      return {
        ...line,
        promoCodeDiscount,
        taxableBase,
        taxAmount,
        // Holds in BOTH modes: exclusive adds the tax to the base, inclusive
        // splits the same discounted amount into base + tax.
        total: this.roundMoney(taxableBase + taxAmount),
      };
    });

    const discountTotal = this.roundMoney(
      customerTypeDiscount + automaticDiscount + promoCodeDiscountTotal,
    );
    const taxTotal = this.roundMoney(
      lines.reduce((sum, line) => sum + line.taxAmount, 0),
    );
    // netSubtotal is always the EX-TAX figure, so `grandTotal = netSubtotal +
    // taxTotal` holds in both modes. Exclusive: the discounted subtotal is
    // already ex-tax and the grand total rises by the tax. Inclusive: the
    // discounted subtotal is the gross the customer pays, so the tax comes out
    // of it and the grand total is unchanged by enabling tax at all.
    const netSubtotal = taxInclusive
      ? this.roundMoney(subtotal - discountTotal - taxTotal)
      : this.roundMoney(subtotal - discountTotal);
    const grandTotal = this.roundMoney(netSubtotal + taxTotal);

    return {
      branchId: dto.branchId,
      transactionType: dto.transactionType,
      currency: lines[0]?.currency || 'ETB',
      lines,
      subtotal,
      customerTypeDiscount,
      automaticDiscount,
      promoCodeDiscount: promoCodeDiscountTotal,
      discountTotal,
      netSubtotal,
      taxTotal,
      grandTotal,
      totalItems: lines.reduce((sum, line) => sum + line.quantity, 0),
      promoCode,
      customerPricingRule,
      promoCodeError,
      pricingSource: 'BACKEND_QUOTE',
    };
  }

  private buildAutomaticPromotions(lines: Array<QuoteLine>) {
    return lines.reduce<
      Array<{ lineId?: string | null; amount: number; label: string }>
    >((promotions, line) => {
      let discount = 0;
      let label = '';
      const promotionBaseSubtotal = this.roundMoney(
        line.grossSubtotal - line.customerTypeDiscount,
      );
      const promotionUnitPrice =
        line.quantity > 0
          ? this.roundMoney(promotionBaseSubtotal / line.quantity)
          : line.unitPrice;

      if (line.category === 'SNACK' && line.quantity >= 3) {
        discount += promotionBaseSubtotal * 0.1;
        label = '10% snack volume discount';
      }

      if (line.sku === 'WATER-600' && line.quantity >= 4) {
        discount += promotionUnitPrice;
        label = label ? `${label} + water basket bonus` : 'Water basket bonus';
      }

      if (discount <= 0) {
        return promotions;
      }

      promotions.push({
        lineId: line.lineId,
        amount: this.roundMoney(discount),
        label,
      });
      return promotions;
    }, []);
  }

  private getCustomerPricingRule(
    customerType?: string | null,
  ): PosCustomerPricingRule {
    const normalizedCustomerType = String(customerType || '')
      .trim()
      .toUpperCase();

    return (
      POS_CUSTOMER_PRICING_RULES[
        normalizedCustomerType as keyof typeof POS_CUSTOMER_PRICING_RULES
      ] ?? POS_CUSTOMER_PRICING_RULES.PUBLIC
    );
  }

  private isFoodServiceQuoteLine(line: ResolvedQuoteLineInput): boolean {
    const serviceFormat = String(line.metadata?.serviceFormat || '')
      .trim()
      .toUpperCase();
    const category = String(line.category || '')
      .trim()
      .toUpperCase();

    return category === 'FOOD_SERVICE' || serviceFormat === 'HOTEL';
  }

  private resolvePromoCode(code?: string | null, subtotal = 0) {
    const normalizedCode = String(code || '')
      .trim()
      .toUpperCase();

    if (!normalizedCode) {
      return { promoCode: null, promoCodeError: '' };
    }

    const promoCode =
      POS_PROMO_CODES[normalizedCode as keyof typeof POS_PROMO_CODES] ?? null;
    if (!promoCode) {
      return {
        promoCode: null,
        promoCodeError: 'Promo code is not recognized.',
      };
    }

    if (subtotal < promoCode.minSubtotal) {
      return {
        promoCode: null,
        promoCodeError: `${promoCode.code} requires a subtotal of ${promoCode.minSubtotal.toFixed(0)} or more.`,
      };
    }

    return { promoCode, promoCodeError: '' };
  }

  private async assertRegisterSession(
    dto: IngestPosCheckoutDto,
    manager: DataSource['manager'],
  ): Promise<PosRegisterSession | null> {
    if (dto.registerSessionId == null) {
      return null;
    }

    const session = await manager.getRepository(PosRegisterSession).findOne({
      where: { id: dto.registerSessionId },
    });
    if (!session) {
      throw new NotFoundException(
        `Register session ${dto.registerSessionId} not found`,
      );
    }
    if (session.branchId !== dto.branchId) {
      throw new BadRequestException(
        `Register session ${dto.registerSessionId} does not belong to branch ${dto.branchId}`,
      );
    }
    if (session.status !== PosRegisterSessionStatus.OPEN) {
      if (!this.occurredWhileSessionWasOpen(dto, session)) {
        throw new BadRequestException(
          `Register session ${dto.registerSessionId} is not open`,
        );
      }
      // Say so in the log: this is the path a receipt lost to the old shared
      // key takes home, and the one the owner will ask about.
      this.logger.log(
        `Late sale ${this.normalizeOptionalString(dto.receiptNumber) ?? this.normalizeOptionalString(dto.externalCheckoutId) ?? '(no receipt)'} accepted into closed register session ${session.id} (branch ${dto.branchId}, occurred ${dto.occurredAt})`,
      );
    }
    if (dto.registerId && session.registerId !== dto.registerId.trim()) {
      throw new BadRequestException(
        `Register session ${dto.registerSessionId} is not bound to register ${dto.registerId}`,
      );
    }

    return session;
  }

  private async assertSuspendedCart(
    dto: IngestPosCheckoutDto,
    registerSession: PosRegisterSession | null,
    manager: DataSource['manager'],
  ): Promise<PosSuspendedCart | null> {
    if (dto.suspendedCartId == null) {
      return null;
    }

    if (dto.transactionType !== PosCheckoutTransactionType.SALE) {
      throw new BadRequestException(
        'Suspended carts can only be consumed by sale checkouts',
      );
    }

    const cart = await manager.getRepository(PosSuspendedCart).findOne({
      where: { id: dto.suspendedCartId },
    });
    if (!cart) {
      throw new NotFoundException(
        `Suspended cart ${dto.suspendedCartId} not found`,
      );
    }
    if (cart.branchId !== dto.branchId) {
      throw new BadRequestException(
        `Suspended cart ${dto.suspendedCartId} does not belong to branch ${dto.branchId}`,
      );
    }
    if (cart.status !== PosSuspendedCartStatus.SUSPENDED) {
      throw new BadRequestException(
        `Suspended cart ${dto.suspendedCartId} is not available for checkout`,
      );
    }
    if (
      registerSession &&
      cart.registerSessionId != null &&
      cart.registerSessionId !== registerSession.id
    ) {
      throw new BadRequestException(
        `Suspended cart ${dto.suspendedCartId} is not linked to register session ${registerSession.id}`,
      );
    }
    if (
      dto.registerId &&
      cart.registerId != null &&
      cart.registerId !== dto.registerId.trim()
    ) {
      throw new BadRequestException(
        `Suspended cart ${dto.suspendedCartId} is not linked to register ${dto.registerId}`,
      );
    }

    return cart;
  }

  /**
   * A sale captured while a session was open belongs to that session however
   * late it reaches the server — the device outbox exists for exactly that lag,
   * and a receipt held back for days (offline, or filed as synced under a key
   * another receipt had used) must land in the shift that took the money, not
   * be refused because the shift has since been closed. The owner reads
   * sessions, so a refusal here is a payment that vanishes from their books
   * while the till still shows it. Ten minutes of grace on either side covers a
   * device clock a little off the server's.
   */
  private static readonly CLOSED_SESSION_GRACE_MS = 10 * 60_000;

  private occurredWhileSessionWasOpen(
    dto: IngestPosCheckoutDto,
    session: PosRegisterSession,
  ): boolean {
    if (session.status !== PosRegisterSessionStatus.CLOSED) {
      return false;
    }
    const occurred = Date.parse(String(dto.occurredAt ?? ''));
    const opened = session.openedAt
      ? new Date(session.openedAt).getTime()
      : NaN;
    const closed = session.closedAt
      ? new Date(session.closedAt).getTime()
      : NaN;
    if (![occurred, opened, closed].every(Number.isFinite)) {
      return false;
    }
    const grace = PosCheckoutService.CLOSED_SESSION_GRACE_MS;
    return occurred >= opened - grace && occurred <= closed + grace;
  }

  /**
   * Whether a checkout found under the incoming idempotency key is the SAME
   * receipt being replayed, or a different receipt that happened to reuse the
   * key. Compared on the receipt's own identity — externalCheckoutId first (the
   * device's receipt id), then receiptNumber. When neither side carries one
   * there is nothing to tell them apart by, and the row is read as the replay
   * it has always been read as.
   */
  private isSameReceipt(
    existing: PosCheckout,
    dto: IngestPosCheckoutDto,
  ): boolean {
    const externalId = this.normalizeOptionalString(dto.externalCheckoutId);
    if (externalId && existing.externalCheckoutId) {
      return existing.externalCheckoutId === externalId;
    }
    const receiptNumber = this.normalizeOptionalString(dto.receiptNumber);
    if (receiptNumber && existing.receiptNumber) {
      return existing.receiptNumber === receiptNumber;
    }
    return true;
  }

  private async findExistingForIdempotency(
    dto: IngestPosCheckoutDto,
  ): Promise<PosCheckout | null> {
    const idempotencyKey = this.normalizeOptionalString(dto.idempotencyKey);
    if (idempotencyKey) {
      const byKey = await this.posCheckoutsRepository.findOne({
        where: {
          branchId: dto.branchId,
          idempotencyKey,
        },
      });
      if (byKey) {
        return byKey;
      }
    }

    // The receipt's own id is the surer identity, and it is checked whether or
    // not a key came with it. A device re-offering a receipt it holds may key it
    // differently from the first time — the till's re-send sweep builds a fresh
    // record from the receipt, and the old shared hotel-fullsettle key is not
    // on the receipt — but it is the same receipt, and it must come back as the
    // row already written, not be inserted a second time (the unique index on
    // externalCheckoutId would refuse it as a 500 rather than as a duplicate).
    const externalCheckoutId = this.normalizeOptionalString(
      dto.externalCheckoutId,
    );
    if (externalCheckoutId) {
      const byExternalId = await this.posCheckoutsRepository.findOne({
        where: {
          branchId: dto.branchId,
          externalCheckoutId,
        },
      });
      if (byExternalId) {
        return byExternalId;
      }
    }

    // Last, the receipt NUMBER — the one identity printed on the paper and
    // stamped on the folio (paidReceiptNumber), so the one a row written on
    // the server's side of a lost sale carries when the device's own receipt
    // id is not known. Muntaha Room 411's fourth night was written that way
    // into session #28; when the front-desk PC finally re-offers the real
    // receipt, this is what makes it the same sale and not a second one.
    // Unique per branch by construction (POS-<branch>-<ms>).
    const receiptNumber = this.normalizeOptionalString(dto.receiptNumber);
    if (receiptNumber) {
      return this.posCheckoutsRepository.findOne({
        where: {
          branchId: dto.branchId,
          receiptNumber,
        },
      });
    }

    return null;
  }

  /**
   * Which folio this settlement belongs to, and under which metadata key.
   *
   * `backendFolioId` is a row in `pos_hotel_folios` and **only HOTEL mints
   * one**. Every other folio format — SCHOOL above all, where the folio IS the
   * pupil's record — carries `folioId`, the suspended-cart id, and nothing
   * else. Anchoring the dedupe on `backendFolioId` alone therefore meant no
   * school settle had ever been inside it: SMAG School charged one pupil ETB
   * 500 twice, three minutes and forty seconds apart, and both rows were
   * written. So the id falls back to `folioId`, and the KEY travels with it —
   * the queries below must filter on the same field the id came from, or a
   * school settle would be compared against hotel folios.
   *
   * Returns null when the folio-scoped dedupe does not apply (no folio link,
   * not a forward SALE, or an id outside int4 range for the advisory lock).
   */
  private resolveFolioSettlementAnchor(
    dto: IngestPosCheckoutDto,
  ): FolioSettlementAnchor | null {
    if (dto.transactionType !== PosCheckoutTransactionType.SALE) {
      return null;
    }
    const key =
      dto.metadata?.backendFolioId != null
        ? ('backendFolioId' as const)
        : dto.metadata?.folioId != null
          ? ('folioId' as const)
          : null;
    if (!key) {
      return this.resolveStaySettlementAnchor(dto);
    }
    const id = Number(dto.metadata?.[key]);
    // pg_advisory_xact_lock(int, int) needs an int4; folio ids are well within
    // that range. Skip the lock (and the dedupe) for anything that isn't.
    if (!Number.isInteger(id) || id <= 0 || id > 2147483647) {
      return null;
    }
    return { key, id };
  }

  /**
   * The int4 advisory-lock key for a folio settlement.
   *
   * NEGATED for a suspended-cart anchor so the two id spaces cannot alias: a
   * hotel folio 17185 and a suspended cart 17185 in one branch would otherwise
   * take the same lock. Harmless if they did (it only serialises), but the sign
   * costs nothing and keeps the lock meaning one thing.
   */
  private resolveFolioSettlementLockId(
    dto: IngestPosCheckoutDto,
  ): number | null {
    const anchor = this.resolveFolioSettlementAnchor(dto);
    if (!anchor) {
      return null;
    }
    return anchor.key === 'folioId' ? -anchor.id : anchor.id;
  }

  /**
   * The stay as the anchor, for a HOTEL check-in settled without a folio id.
   *
   * A fresh check-in paid at step 2 opens its pos_hotel_folios row first and
   * stamps the id on the receipt — unless that open is refused. Offline, or
   * with every call answering 403 while the branch's term had lapsed, the
   * receipt goes to the outbox with no folio id at all, and the folio guards
   * never see it. Muntaha Room 204, 2026-11-01: the clerk tapped twice seven
   * seconds apart, both receipts queued, both posted the moment the branch was
   * renewed — 11,000 collected on a 5,500 stay. The stay still names the
   * payment: room + check-in + guest, the same key suspendCart supersedes a
   * folio-less row on. HOTEL only, and only when all three are present — a
   * stay that cannot be named is left to the per-receipt key, as before.
   */
  private resolveStaySettlementAnchor(
    dto: IngestPosCheckoutDto,
  ): FolioSettlementAnchor | null {
    const md = dto.metadata ?? {};
    if (String(md.serviceFormat ?? '').toUpperCase() !== 'HOTEL') {
      return null;
    }
    const roomNumber = this.normalizeOptionalString(md.roomNumber);
    const guestName = this.normalizeOptionalString(md.guestName)?.toLowerCase();
    const checkInAt = this.normalizeOptionalString(md.checkInAt);
    if (!roomNumber || !guestName || !checkInAt) {
      return null;
    }
    return {
      key: 'stay',
      id: stayLockId(`${roomNumber}|${checkInAt}|${guestName}`),
      roomNumber,
      guestName,
      checkInAt,
    };
  }

  /** The WHERE fragment that scopes a checkout query to the anchor. */
  private folioAnchorWhere(anchor: FolioSettlementAnchor): {
    clause: string;
    params: Record<string, unknown>;
  } {
    if (anchor.key === 'stay') {
      return {
        clause:
          "((c.metadata->>'serviceFormat') = 'HOTEL' AND (c.metadata->>'roomNumber') = :stayRoom AND lower(c.metadata->>'guestName') = :stayGuest AND (c.metadata->>'checkInAt') = :stayCheckIn)",
        params: {
          stayRoom: anchor.roomNumber,
          stayGuest: anchor.guestName,
          stayCheckIn: anchor.checkInAt,
        },
      };
    }
    return {
      clause: `(c.metadata->>'${anchor.key}') = :folioId`,
      params: { folioId: String(anchor.id) },
    };
  }

  /** For the log line: which folio, or which stay, a duplicate collapsed onto. */
  private describeFolioAnchor(dto: IngestPosCheckoutDto): string {
    const anchor = this.resolveFolioSettlementAnchor(dto);
    if (!anchor) return 'folio ?';
    return anchor.key === 'stay'
      ? `stay ${anchor.roomNumber}/${anchor.guestName}/${anchor.checkInAt}`
      : `folio ${anchor.id}`;
  }

  /**
   * The folio's books, read under the advisory lock: its forward SALEs and the
   * RETURNs that reverse them, so the guards below reason about money the
   * school actually KEPT rather than money that once crossed the counter.
   *
   * Both guards used to sum sales alone. SMAQ School took ETB 600 + 1,400 from
   * one family on 2026-08-27 and refunded both fourteen minutes later; from
   * then on the cap read folio 16863 as fully collected and collapsed every
   * payment the family tried to make — the cashier three times, the owner
   * twice — while the roll correctly showed them owing the whole bill, and the
   * till unwound its own credit each time. A refund is a RETURN row: stamped
   * with the folio key since 2026-08-26, and pointing at the receipt it
   * reverses (`metadata.returnContext.sourceReceiptNumber`) since the
   * beginning, which is how the back-history is netted as well.
   *
   * Returns null when the folio-scoped dedupe does not apply.
   */
  private async readFolioBooks(
    dto: IngestPosCheckoutDto,
    manager: EntityManager,
  ): Promise<FolioBooks | null> {
    const anchor = this.resolveFolioSettlementAnchor(dto);
    if (!anchor) {
      return null;
    }
    const excluded = [PosCheckoutStatus.VOIDED, PosCheckoutStatus.FAILED];
    const scope = this.folioAnchorWhere(anchor);
    const sales = await manager
      .getRepository(PosCheckout)
      .createQueryBuilder('c')
      .where('c.branchId = :branchId', { branchId: dto.branchId })
      .andWhere(scope.clause, scope.params)
      .andWhere('c.transactionType = :tt', {
        tt: PosCheckoutTransactionType.SALE,
      })
      .andWhere('c.status NOT IN (:...excluded)', { excluded })
      .orderBy('c.id', 'ASC')
      .getMany();
    const receipts = sales
      .map((sale) => this.normalizeOptionalString(sale.receiptNumber))
      .filter((receipt): receipt is string => Boolean(receipt));
    const returnsQb = manager
      .getRepository(PosCheckout)
      .createQueryBuilder('c')
      .where('c.branchId = :branchId', { branchId: dto.branchId })
      .andWhere('c.transactionType = :rt', {
        rt: PosCheckoutTransactionType.RETURN,
      })
      .andWhere('c.status NOT IN (:...excluded)', { excluded });
    if (receipts.length) {
      returnsQb.andWhere(
        `(${scope.clause} OR (c.metadata->'returnContext'->>'sourceReceiptNumber') IN (:...receipts))`,
        { ...scope.params, receipts },
      );
    } else {
      returnsQb.andWhere(scope.clause, scope.params);
    }
    const returns = await returnsQb.getMany();
    const reversedBy = new Map<string, number>();
    for (const row of returns) {
      const source = this.normalizeOptionalString(
        row.metadata?.returnContext?.sourceReceiptNumber,
      );
      if (!source) continue;
      reversedBy.set(
        source,
        (reversedBy.get(source) ?? 0) + Number(row.total || 0),
      );
    }
    const collected = sales.reduce((sum, c) => sum + Number(c.total || 0), 0);
    const returned = returns.reduce((sum, c) => sum + Number(c.total || 0), 0);
    return {
      sales,
      returns,
      collected,
      returned,
      net: Math.round((collected - returned) * 100) / 100,
      reversedBy,
    };
  }

  /** Does this sale still stand — not handed back in full? */
  private saleStands(sale: PosCheckout, books: FolioBooks): boolean {
    const receipt = this.normalizeOptionalString(sale.receiptNumber);
    const reversed = receipt ? (books.reversedBy.get(receipt) ?? 0) : 0;
    return reversed < Number(sale.total || 0) - 0.005;
  }

  /**
   * Finds a recent non-voided, non-failed SALE settlement for the same folio and
   * the same amount inside the dedupe window — i.e. a duplicate of the incoming
   * settlement. Must run inside the advisory-locked transaction so concurrent
   * taps on one folio are serialised. Anchors on metadata.backendFolioId (which
   * the client stamps reliably), never on the fragile client idempotencyKey.
   *
   * A sale the school has since handed back is NOT a payment being taken
   * twice: the family owes it again, and the re-take is theirs to make.
   */
  private async findExistingFolioSettlement(
    dto: IngestPosCheckoutDto,
    manager: EntityManager,
    books: FolioBooks | null,
  ): Promise<PosCheckout | null> {
    const anchor = this.resolveFolioSettlementAnchor(dto);
    if (!anchor) {
      return null;
    }
    const amountCents = Math.round(Number(dto.total || 0) * 100);
    const windowStart = new Date(Date.now() - FOLIO_SETTLE_DEDUPE_WINDOW_MS);
    const scope = this.folioAnchorWhere(anchor);
    const candidate = await manager
      .getRepository(PosCheckout)
      .createQueryBuilder('c')
      .where('c.branchId = :branchId', { branchId: dto.branchId })
      .andWhere(scope.clause, scope.params)
      .andWhere('c.transactionType = :tt', {
        tt: PosCheckoutTransactionType.SALE,
      })
      .andWhere('c.status NOT IN (:...excluded)', {
        excluded: [PosCheckoutStatus.VOIDED, PosCheckoutStatus.FAILED],
      })
      .andWhere('ROUND(c.total * 100) = :amountCents', { amountCents })
      .andWhere('c.createdAt >= :windowStart', { windowStart })
      .orderBy('c.id', 'ASC')
      .getOne();
    if (!candidate) {
      return null;
    }
    if (books && !this.saleStands(candidate, books)) {
      return null;
    }
    return candidate;
  }

  /**
   * Guards against re-collecting a hospitality folio that is ALREADY fully paid.
   * The same-amount/10-minute window in findExistingFolioSettlement only catches
   * rapid identical re-taps; it cannot catch a second, DIFFERENT-amount collection
   * landing minutes-to-hours later because a stale board showed the room "unpaid"
   * (prod: Blue Hotel folios collected well past their stay total). The client
   * stamps `metadata.folioGrandTotal` — the folio's full billed total at settle
   * time — so once the folio's cumulative collection NET OF REFUNDS meets that
   * total, an incoming settlement is a duplicate and is collapsed onto the
   * earliest sale that still stands.
   *
   * Additive and safe:
   *  - Skipped when the client omits folioGrandTotal (legacy bundles) — behaviour
   *    is then exactly as before.
   *  - Legitimate instalments accrue toward the total and are allowed while the
   *    folio still owes; ONLY collection beyond the full total is collapsed.
   *  - Money handed back is owed again, so a refunded folio is open to
   *    collection — the trap SMAQ's folio 16863 sat in for a week.
   *  - Never drops revenue without a target: collapses only when a prior
   *    settlement still stands to fold the duplicate onto.
   * Reads `readFolioBooks`, taken under the same advisory lock; the books sum
   * `total` — the amount APPLIED to the folio — not `paidAmount`, which
   * includes the change handed back (a 500 fee paid with a 1,000 note would
   * otherwise reach the cap at half the money).
   */
  private findFullyPaidFolioDuplicate(
    dto: IngestPosCheckoutDto,
    books: FolioBooks | null,
  ): PosCheckout | null {
    if (!books) {
      return null;
    }
    const declaredTotal = Number(dto.metadata?.folioGrandTotal);
    if (!Number.isFinite(declaredTotal) || declaredTotal <= 0) {
      return null;
    }
    // 1-unit tolerance for rounding. Still owes → legitimate instalment, allow it.
    if (books.net < declaredTotal - 1) {
      return null;
    }
    return books.sales.find((sale) => this.saleStands(sale, books)) ?? null;
  }

  private async findOneById(id: number): Promise<PosCheckout> {
    const checkout = await this.posCheckoutsRepository.findOne({
      where: { id },
    });

    if (!checkout) {
      throw new NotFoundException(`POS checkout with ID ${id} not found`);
    }

    return checkout;
  }

  private round2(value: number): number {
    return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
  }

  /** Deterministic GL idempotency key for a checkout (stable across retries). */
  private ledgerKeyForCheckout(checkout: PosCheckout): string {
    return checkout.idempotencyKey
      ? `pos-checkout-${checkout.idempotencyKey}`
      : `pos-checkout-${checkout.id}`;
  }

  private resolveRevenueAccount(account?: string): GlAccountCode {
    if (account === 'RENTAL_REVENUE') return GlAccountCode.RENTAL_REVENUE;
    if (account === 'TUITION_REVENUE') return GlAccountCode.TUITION_REVENUE;
    return GlAccountCode.SERVICE_REVENUE;
  }

  /**
   * Post a cash-basis POS sale/return to the general ledger from the
   * `financialClassification` block pos-s attaches to the checkout.
   *
   * Scope (this phase): cash-basis formats only. ACCRUAL formats
   * (HOTEL/PROPERTY_RENTAL) and COGS/inventory postings are intentionally
   * deferred to the hospitality + inventory sub-ledger phase, so we don't
   * double-count folio/booking revenue or post inventory relief without the
   * matching purchase-order receipts.
   *
   * The entry balances by construction: debits (cash + tender clearing +
   * receivable) sum to `total`, and credits (revenue net of tax + tax payable)
   * also sum to `total`. A RETURN posts the mirror of a SALE.
   */
  private async postCheckoutToLedger(checkout: PosCheckout): Promise<void> {
    const fc = (checkout.metadata as any)?.financialClassification;
    if (!fc) {
      return; // additive: only post when pos-s sent the classification block
    }
    const isAccrual =
      String(fc.recognitionBasis || '').toUpperCase() === 'ACCRUAL';
    if (isAccrual) {
      return; // deferred to the hospitality phase to avoid double-counting
    }

    const isReturn =
      checkout.transactionType === PosCheckoutTransactionType.RETURN;
    const total = this.round2(Number(checkout.total || 0));
    const paid = this.round2(Number(checkout.paidAmount || 0));
    const tax = this.round2(Number(checkout.taxAmount || 0));
    // Net revenue = total minus tax; computed here (not trusted from the block)
    // so the entry always balances against total.
    const revenue = this.round2(total - tax);
    // Cash actually retained excludes any change handed back, so debits reconcile
    // to `total` even when the tender exceeds the bill (offline/legacy receipts,
    // non-RETAIL formats, or API clients may still carry a changeDue).
    const netCash = Math.max(
      0,
      this.round2(paid - this.round2(Number(checkout.changeDue || 0))),
    );
    const receivable = Math.max(0, this.round2(total - netCash));
    if (total <= 0) {
      return;
    }

    // A BAD_DEBT tender is a manager-approved write-off, not money received: it
    // must NOT inflate cash or tender-clearing. Pull it out (capped at netCash so
    // the split target never goes negative), split only the collectable tenders
    // against the reduced target, and post the write-off to BAD_DEBT_EXPENSE
    // below. Debits stay reconciled to `total`: cash + clearing now sum to
    // (netCash − badDebt), and the badDebt + receivable legs restore the rest.
    const { badDebt: rawBadDebt, collected } = extractBadDebt(
      Array.isArray(checkout.tenders) ? checkout.tenders : [],
    );
    const badDebt = Math.min(rawBadDebt, netCash);
    const { cash, clearing } = splitTenders(
      collected,
      this.round2(netCash - badDebt),
    );

    const debits: JournalLineInput[] = [];
    const credits: JournalLineInput[] = [];
    if (cash > 0) debits.push({ accountCode: GlAccountCode.CASH, debit: cash });
    if (clearing > 0)
      debits.push({
        accountCode: GlAccountCode.TENDER_CLEARING,
        debit: clearing,
      });
    if (badDebt > 0)
      debits.push({
        accountCode: GlAccountCode.BAD_DEBT_EXPENSE,
        debit: badDebt,
      });
    if (receivable > 0)
      debits.push({
        accountCode: GlAccountCode.ACCOUNTS_RECEIVABLE,
        debit: receivable,
      });
    if (revenue > 0)
      credits.push({
        accountCode: this.resolveRevenueAccount(fc.revenue?.account),
        credit: revenue,
      });
    if (tax > 0)
      credits.push({ accountCode: GlAccountCode.TAX_PAYABLE, credit: tax });

    let lines: JournalLineInput[] = [...debits, ...credits];
    if (isReturn) {
      // A return reverses the sale: swap every debit and credit.
      lines = lines.map((line) => ({
        accountCode: line.accountCode,
        debit: line.credit ?? 0,
        credit: line.debit ?? 0,
      }));
    }
    if (lines.length < 2) {
      return;
    }

    await this.generalLedger.post({
      branchId: checkout.branchId,
      occurredAt: checkout.occurredAt,
      sourceType: isReturn
        ? GlJournalSourceType.POS_RETURN
        : GlJournalSourceType.POS_CHECKOUT,
      sourceId: checkout.receiptNumber || String(checkout.id),
      idempotencyKey: this.ledgerKeyForCheckout(checkout),
      currency: checkout.currency,
      memo: `${isReturn ? 'POS return' : 'POS sale'} ${
        checkout.receiptNumber ?? checkout.id
      }`,
      createdByUserId: checkout.cashierUserId ?? null,
      lines,
    });

    // Relieve inventory at weighted-average cost for inventory-backed formats.
    if (String(fc.cogsSource || '').toUpperCase() === 'INVENTORY') {
      await this.postCheckoutCogs(checkout, isReturn);
    }
  }

  /**
   * Post the cost-of-goods-sold relief for an inventory sale:
   * SALE → Dr COGS / Cr Inventory; RETURN → Dr Inventory / Cr COGS. Costed at
   * the per-product weighted-average from purchase history. Best-effort and
   * idempotent; skipped when no costed quantity is present.
   */
  private async postCheckoutCogs(
    checkout: PosCheckout,
    isReturn: boolean,
  ): Promise<void> {
    const items = Array.isArray(checkout.items) ? checkout.items : [];
    const productIds = items
      .map((item) => Number((item as any)?.productId))
      .filter((id) => Number.isFinite(id));
    if (!productIds.length) return;

    const costs = await this.productCost.weightedAverageCosts(
      checkout.branchId,
      productIds,
    );
    let totalCost = 0;
    for (const item of items) {
      const productId = Number((item as any)?.productId);
      const unitCost = costs.get(productId);
      if (!unitCost) continue;
      totalCost += unitCost * Math.abs(Number((item as any)?.quantity || 0));
    }
    totalCost = this.round2(totalCost);
    if (totalCost <= 0) return;

    // SALE relieves inventory into COGS; a RETURN puts the goods back.
    const lines: JournalLineInput[] = isReturn
      ? [
          { accountCode: GlAccountCode.INVENTORY, debit: totalCost },
          { accountCode: GlAccountCode.COGS, credit: totalCost },
        ]
      : [
          { accountCode: GlAccountCode.COGS, debit: totalCost },
          { accountCode: GlAccountCode.INVENTORY, credit: totalCost },
        ];

    await this.generalLedger.post({
      branchId: checkout.branchId,
      occurredAt: checkout.occurredAt,
      sourceType: isReturn
        ? GlJournalSourceType.POS_RETURN
        : GlJournalSourceType.POS_CHECKOUT,
      sourceId: checkout.receiptNumber || String(checkout.id),
      idempotencyKey: `pos-cogs-${this.ledgerKeyForCheckout(checkout)}`,
      currency: checkout.currency,
      memo: `COGS — ${checkout.receiptNumber ?? checkout.id}`,
      lines,
    });
  }

  /**
   * Record a customer paying down an OPEN accounts-receivable balance after the
   * original sale. Posts `Dr Cash/Tender clearing / Cr Accounts receivable`.
   * Idempotent on the client-supplied key, so a retried pay-down is a no-op.
   */
  async settleReceivable(
    dto: SettleReceivableDto,
    actor: { id?: number | null } = {},
  ): Promise<{ posted: boolean; entryId: number; idempotencyKey: string }> {
    const settled = this.round2(Number(dto.settledAmount || 0));
    if (settled <= 0) {
      throw new BadRequestException('settledAmount must be greater than zero.');
    }

    const tenders = Array.isArray(dto.tenders) ? dto.tenders : [];
    let cash = 0;
    let clearing = 0;
    for (const tender of tenders) {
      const amount = Number(tender?.amount || 0);
      if (String(tender?.method || '').toUpperCase() === 'CASH') {
        cash += amount;
      } else {
        clearing += amount;
      }
    }
    if (this.round2(cash + clearing) <= 0) {
      cash = settled; // no tender detail — treat the whole pay-down as cash
    }
    const tenderSum = this.round2(cash + clearing);
    if (tenderSum !== settled) {
      const scale = settled / tenderSum;
      cash = this.round2(cash * scale);
      clearing = this.round2(settled - cash);
    }

    const debits: JournalLineInput[] = [];
    if (cash > 0) debits.push({ accountCode: GlAccountCode.CASH, debit: cash });
    if (clearing > 0)
      debits.push({
        accountCode: GlAccountCode.TENDER_CLEARING,
        debit: clearing,
      });

    const occurredAt = dto.settledAt ? new Date(dto.settledAt) : new Date();
    const entry = await this.generalLedger.post({
      branchId: dto.branchId,
      occurredAt,
      sourceType: GlJournalSourceType.AR_SETTLEMENT,
      sourceId: dto.originalReceiptNumber || null,
      idempotencyKey: dto.idempotencyKey,
      currency: (dto.currency || 'ETB').trim().toUpperCase(),
      memo: `Receivable settlement for ${dto.originalReceiptNumber ?? ''}`.trim(),
      createdByUserId: actor.id ?? null,
      lines: [
        ...debits,
        { accountCode: GlAccountCode.ACCOUNTS_RECEIVABLE, credit: settled },
      ],
    });

    return {
      posted: true,
      entryId: entry.id,
      idempotencyKey: dto.idempotencyKey,
    };
  }

  private buildCheckoutMetadata(
    dto: IngestPosCheckoutDto,
  ): Record<string, any> | null {
    const baseMetadata = { ...(dto.metadata ?? {}) };
    const sourceReceiptId = this.normalizeOptionalString(dto.sourceReceiptId);
    const sourceReceiptNumber = this.normalizeOptionalString(
      dto.sourceReceiptNumber,
    );
    const refundMethod = this.normalizeOptionalString(dto.refundMethod);

    if (sourceReceiptId || sourceReceiptNumber || refundMethod) {
      baseMetadata.returnContext = {
        ...(baseMetadata.returnContext ?? {}),
        sourceReceiptId,
        sourceReceiptNumber,
        refundMethod,
      };
    }

    if (dto.pricingSummary && Object.keys(dto.pricingSummary).length > 0) {
      baseMetadata.pricingSummary = dto.pricingSummary;
    }

    if (dto.customerProfile && Object.keys(dto.customerProfile).length > 0) {
      baseMetadata.customerProfile = dto.customerProfile;
    }

    if (dto.loyaltySummary && Object.keys(dto.loyaltySummary).length > 0) {
      baseMetadata.loyaltySummary = dto.loyaltySummary;
    }

    if (
      dto.financialClassification &&
      Object.keys(dto.financialClassification).length > 0
    ) {
      baseMetadata.financialClassification = dto.financialClassification;
    }

    return Object.keys(baseMetadata).length ? baseMetadata : null;
  }

  private async assertReturnSourceSaleProcessed(
    dto: IngestPosCheckoutDto,
    manager: EntityManager,
    isRetailBranch = false,
  ): Promise<void> {
    if (dto.transactionType !== PosCheckoutTransactionType.RETURN) {
      return;
    }

    const sourceReceiptNumber = this.normalizeOptionalString(
      dto.sourceReceiptNumber,
    );

    if (!sourceReceiptNumber) {
      return;
    }

    const checkoutRepository = manager.getRepository(PosCheckout);

    const processedSourceSale = await checkoutRepository.findOne({
      where: {
        branchId: dto.branchId,
        receiptNumber: sourceReceiptNumber,
        transactionType: PosCheckoutTransactionType.SALE,
        status: PosCheckoutStatus.PROCESSED,
      },
    });

    if (processedSourceSale) {
      // Server-side over-return guard. Previously the only protection against
      // returning more than was sold (or returning an item twice) was client-side,
      // computed from the device's LOCAL return history — so a receipt fetched from
      // the server on a device with no local history could be over-refunded. Reject
      // any return whose per-line quantity, plus everything already returned against
      // this source, exceeds what was sold. Additive: only lines that exist on the
      // source sale (have a lineId and a sold qty) are checked, so it can never
      // block a return that worked before.
      await this.assertReturnQuantitiesWithinRemaining(
        dto,
        processedSourceSale,
        checkoutRepository,
        isRetailBranch,
      );
      return;
    }

    const sourceSale = await checkoutRepository.findOne({
      where: {
        branchId: dto.branchId,
        receiptNumber: sourceReceiptNumber,
        transactionType: PosCheckoutTransactionType.SALE,
      },
    });

    if (!sourceSale) {
      throw new BadRequestException(
        `Return source sale ${sourceReceiptNumber} was not found in checkout history`,
      );
    }

    throw new BadRequestException(
      `Return source sale ${sourceReceiptNumber} is ${sourceSale.status} and cannot be returned until it is PROCESSED`,
    );
  }

  // Sum already-returned quantity per source line, across every PROCESSED RETURN
  // that references this source receipt number. Returns are linked via
  // metadata.returnContext.sourceReceiptNumber and carry the source line's lineId.
  private async sumReturnedByLineId(
    repo: Repository<PosCheckout>,
    branchId: number,
    sourceReceiptNumber: string,
    allowFallbackKey = false,
  ): Promise<Map<string, { quantity: number; amount: number }>> {
    const priorReturns = await repo
      .createQueryBuilder('c')
      .where('c.branchId = :branchId', { branchId })
      .andWhere('c.transactionType = :t', {
        t: PosCheckoutTransactionType.RETURN,
      })
      .andWhere('c.status = :s', { s: PosCheckoutStatus.PROCESSED })
      .andWhere(
        "c.metadata -> 'returnContext' ->> 'sourceReceiptNumber' = :rn",
        { rn: sourceReceiptNumber },
      )
      .getMany();

    const returnedByLineId = new Map<
      string,
      { quantity: number; amount: number }
    >();
    for (const ret of priorReturns) {
      for (const item of ret.items ?? []) {
        const key = this.resolveReturnLineKey(item, allowFallbackKey);
        if (!key) continue;
        const current = returnedByLineId.get(key) ?? { quantity: 0, amount: 0 };
        returnedByLineId.set(key, {
          quantity: current.quantity + Number(item.quantity || 0),
          amount: current.amount + Number(item.lineTotal || 0),
        });
      }
    }
    return returnedByLineId;
  }

  /**
   * Key a return line against the sale line it came from.
   *
   * `lineId` is the anchor when present. RETAIL additionally falls back to
   * (productId, sku): three separate holes in this guard all came from lines
   * with no lineId — a legacy sale disabled the check entirely, and individual
   * unanchored lines were skipped — which is exactly the shape of receipt a
   * refund gets run against twice.
   */
  private resolveReturnLineKey(
    item: { lineId?: string; productId?: number; sku?: string },
    allowFallback: boolean,
  ): string | null {
    const lineId = this.normalizeOptionalString(item.lineId);
    if (lineId) {
      return lineId;
    }
    if (!allowFallback) {
      return null;
    }
    const productId = Number(item.productId);
    const sku = this.normalizeOptionalString(item.sku);
    if (Number.isFinite(productId) && productId > 0) {
      return `p:${productId}`;
    }
    return sku ? `s:${sku.toUpperCase()}` : null;
  }

  private async assertReturnQuantitiesWithinRemaining(
    dto: IngestPosCheckoutDto,
    sourceSale: PosCheckout,
    repo: Repository<PosCheckout>,
    isRetailBranch = false,
  ): Promise<void> {
    const soldByLineId = new Map<string, number>();
    const soldAmountByLineId = new Map<string, number>();
    for (const item of sourceSale.items ?? []) {
      const key = this.resolveReturnLineKey(item, isRetailBranch);
      if (!key) continue;
      soldByLineId.set(
        key,
        (soldByLineId.get(key) ?? 0) + Number(item.quantity || 0),
      );
      soldAmountByLineId.set(
        key,
        (soldAmountByLineId.get(key) ?? 0) + Number(item.lineTotal || 0),
      );
    }
    if (soldByLineId.size === 0) {
      return; // legacy sale with nothing to anchor the check on
    }

    const returnedByLineId = await this.sumReturnedByLineId(
      repo,
      sourceSale.branchId,
      sourceSale.receiptNumber,
      isRetailBranch,
    );

    for (const item of dto.items ?? []) {
      const key = this.resolveReturnLineKey(item, isRetailBranch);
      const requested = Number(item.quantity || 0);
      if (requested <= 0) continue;

      if (!key) {
        if (!isRetailBranch) continue;
        throw new BadRequestException(
          `Return line "${item.title ?? item.sku ?? 'unknown'}" cannot be matched to the original sale.`,
        );
      }

      const sold = soldByLineId.get(key) ?? 0;
      if (sold <= 0) {
        // A line that is not on the source sale is not returnable. Skipping it
        // (the old behaviour) let a refund be issued for goods this receipt
        // never sold.
        if (!isRetailBranch) continue;
        throw new BadRequestException(
          `Return for "${item.title ?? key}" does not appear on sale ${sourceSale.receiptNumber}.`,
        );
      }

      const already = returnedByLineId.get(key)?.quantity ?? 0;
      if (already + requested > sold + 1e-6) {
        const remaining = Math.max(0, sold - already);
        throw new BadRequestException(
          `Return for "${item.title ?? key}" exceeds the remaining returnable quantity ` +
            `(sold ${sold}, already returned ${already}, only ${remaining} left).`,
        );
      }

      // Quantities alone let a discounted unit be refunded at full price. Cap
      // the money too. RETAIL-only so no other format's returns start failing.
      if (isRetailBranch) {
        const soldAmount = soldAmountByLineId.get(key) ?? 0;
        const alreadyAmount = returnedByLineId.get(key)?.amount ?? 0;
        const requestedAmount = Number(item.lineTotal || 0);
        if (
          soldAmount > 0 &&
          alreadyAmount + requestedAmount > soldAmount + 0.01
        ) {
          const remainingAmount = Math.max(0, soldAmount - alreadyAmount);
          throw new BadRequestException(
            `Refund for "${item.title ?? key}" exceeds what was paid for it ` +
              `(sold ${soldAmount}, already refunded ${alreadyAmount}, only ${remainingAmount} left).`,
          );
        }
      }
    }
  }

  // Look up a PROCESSED source SALE by receipt number for the returns workflow,
  // together with how much of each line has already been returned — so a cashier
  // can pull up and return a sale that is no longer in the device's local cache
  // (older than the recent window, or rung up on another device).
  async findReturnSource(query: FindReturnSourceQueryDto): Promise<{
    found: boolean;
    sale: ReturnType<PosCheckoutService['toListItem']> | null;
    returnedByLineId: Record<string, number>;
  }> {
    const receiptNumber = this.normalizeOptionalString(query.receiptNumber);
    if (!receiptNumber) {
      throw new BadRequestException('receiptNumber is required');
    }

    const sale = await this.posCheckoutsRepository.findOne({
      where: {
        branchId: query.branchId,
        receiptNumber,
        transactionType: PosCheckoutTransactionType.SALE,
        status: PosCheckoutStatus.PROCESSED,
      },
      order: { id: 'DESC' },
    });

    if (!sale) {
      return { found: false, sale: null, returnedByLineId: {} };
    }

    const returnedMap = await this.sumReturnedByLineId(
      this.posCheckoutsRepository,
      query.branchId,
      receiptNumber,
    );

    return {
      found: true,
      sale: this.toListItem(sale),
      // The wire contract stays lineId -> quantity; the amount tally is used
      // server-side only (the refund-value cap in the over-return guard).
      returnedByLineId: Object.fromEntries(
        Array.from(returnedMap.entries()).map(([key, value]) => [
          key,
          value.quantity,
        ]),
      ),
    };
  }

  private normalizeCheckoutItemMetadata(
    metadata?: Record<string, any> | null,
  ): Record<string, any> | null {
    if (!metadata || typeof metadata !== 'object') {
      return null;
    }

    const normalized: Record<string, any> = { ...metadata };

    for (const key of NORMALIZED_CHECKOUT_ITEM_METADATA_KEYS) {
      const value = this.normalizeOptionalString(metadata[key]);
      normalized[key] = value ? value.toUpperCase() : null;
    }

    for (const key of NORMALIZED_CHECKOUT_ITEM_LABEL_KEYS) {
      normalized[key] = this.normalizeOptionalString(metadata[key]);
    }

    if (metadata.guestCount != null) {
      const guestCount = Number(metadata.guestCount);
      normalized.guestCount =
        Number.isFinite(guestCount) && guestCount > 0 ? guestCount : null;
    }

    return Object.keys(normalized).some((key) => normalized[key] != null)
      ? normalized
      : null;
  }

  /**
   * Logs when an ingested checkout's taxAmount does not look like the branch's
   * current VAT rate. Never throws — see the call site for why enforcement here
   * would strand offline receipts. Tax is exclusive, so for a taxed sale
   * `total = net × (1 + rate)` and the VAT is `total − total / (1 + rate)`.
   */
  private warnOnTaxDrift(
    branch: Branch | undefined | null,
    dto: IngestPosCheckoutDto,
  ): void {
    const rate = this.resolveBranchTaxRate(branch);
    if (rate <= 0) {
      return;
    }
    const total = Number(dto.total);
    if (!Number.isFinite(total) || total === 0) {
      return;
    }
    const expected = this.roundMoney(total - total / (1 + rate));
    const actual = this.roundMoney(Number(dto.taxAmount ?? 0));
    if (Math.abs(expected - actual) > 0.5) {
      this.logger.warn(
        `Branch ${dto.branchId} charges VAT at ${rate} but checkout ` +
          `${dto.externalCheckoutId ?? dto.idempotencyKey ?? '(no ref)'} ` +
          `reported taxAmount ${actual} on total ${total} (expected ~${expected}). ` +
          `Accepted as sent — the device is authoritative for captured money.`,
      );
    }
  }

  private assertPricingSummary(
    pricingSummary: Record<string, any> | undefined,
    dto: IngestPosCheckoutDto,
  ): void {
    if (!pricingSummary) {
      return;
    }

    const quotedGrandTotal = Number(pricingSummary.grandTotal);
    const quotedTaxTotal = Number(pricingSummary.taxTotal);
    const quotedDiscountTotal = Number(pricingSummary.discountTotal);

    if (
      Number.isFinite(quotedGrandTotal) &&
      Math.abs(this.roundMoney(quotedGrandTotal) - this.roundMoney(dto.total)) >
        0.01
    ) {
      throw new BadRequestException(
        'Checkout total does not match the supplied pricing summary',
      );
    }

    if (
      Number.isFinite(quotedTaxTotal) &&
      Math.abs(
        this.roundMoney(quotedTaxTotal) - this.roundMoney(dto.taxAmount ?? 0),
      ) > 0.01
    ) {
      throw new BadRequestException(
        'Checkout tax amount does not match the supplied pricing summary',
      );
    }

    if (
      Number.isFinite(quotedDiscountTotal) &&
      Math.abs(
        this.roundMoney(quotedDiscountTotal) -
          this.roundMoney(dto.discountAmount ?? 0),
      ) > 0.01
    ) {
      throw new BadRequestException(
        'Checkout discount amount does not match the supplied pricing summary',
      );
    }
  }

  private buildMovementNote(
    dto: IngestPosCheckoutDto,
    item: PosCheckoutItemDto,
  ): string {
    const receiptNumber = this.normalizeOptionalString(dto.receiptNumber);
    const itemNote = this.normalizeOptionalString(item.note);
    const prefix =
      dto.transactionType === PosCheckoutTransactionType.SALE
        ? 'POS checkout sale'
        : 'POS checkout return';

    if (receiptNumber && itemNote) {
      return `${prefix} ${receiptNumber} | ${itemNote}`;
    }
    if (receiptNumber) {
      return `${prefix} ${receiptNumber}`;
    }
    if (itemNote) {
      return `${prefix} | ${itemNote}`;
    }
    return prefix;
  }

  private normalizeOptionalString(value?: string | null): string | null {
    if (typeof value !== 'string') {
      return null;
    }

    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }

  // A malformed token is dropped rather than rejected: the sale is the thing
  // that matters, and a receipt that simply can't be verified beats a checkout
  // that 400s at the counter over its QR.
  private normalizeVerificationCode(value?: string | null): string | null {
    return normalizeReceiptVerificationCode(value);
  }

  private roundMoney(value: number): number {
    return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
  }

  private extractReturnContext(checkout: PosCheckout) {
    return checkout.metadata?.returnContext ?? null;
  }

  private extractPricingSummary(checkout: PosCheckout) {
    return checkout.metadata?.pricingSummary ?? null;
  }

  private extractCustomerProfile(checkout: PosCheckout) {
    return checkout.metadata?.customerProfile ?? null;
  }

  private extractLoyaltySummary(checkout: PosCheckout) {
    return checkout.metadata?.loyaltySummary ?? null;
  }

  /**
   * One checkout → its taxable base and tax, split per rate, for the VAT return.
   *
   * The CHECKOUT HEADER is the authority for how much tax was charged, and
   * `items[]` only decides how that figure is split across rates. That order
   * matters: the register carries a RETAIL manual discount as a negative cart
   * line, and `buildCheckoutSyncPayload` strips that line from `items[]`
   * (the ingest DTO rejects `unitPrice < 0`) while keeping the discount in the
   * header's `discountAmount`/`taxAmount`/`total`. Summing the lines therefore
   * counts the tax on money the customer never paid — a 1,000 basket with a 100
   * discount at 15% reports 150 tax on a 1,000 base instead of 135 on 900, so
   * the return over-declares by `rate × discount` on every discounted sale.
   *
   * Any gap between the lines and the header is pushed back onto the rate
   * buckets in proportion to their base, so the bucket totals always add up to
   * the header exactly. With a single rate — every branch today, since the rate
   * is one branch-level scalar — the whole residual lands on that rate and the
   * split is exact, not approximate.
   *
   * A checkout with no line detail at all (legacy ingests) derives a single
   * bucket from the header. Untaxed turnover still contributes its base at rate
   * 0, so `taxableBase + zeroRatedBase` is the period's net turnover whether or
   * not the branch charges tax.
   */
  private splitCheckoutForTaxSummary(checkout: PosCheckout): Array<{
    rate: number;
    taxableBase: number;
    taxAmount: number;
    lineCount: number;
  }> {
    const headerTax = this.roundMoney(Number(checkout.taxAmount ?? 0) || 0);
    const headerTotal = this.roundMoney(Number(checkout.total ?? 0) || 0);
    const headerBase = this.roundMoney(headerTotal - headerTax);

    const lines = Array.isArray(checkout.items) ? checkout.items : [];
    const byRate = new Map<
      number,
      {
        rate: number;
        taxableBase: number;
        taxAmount: number;
        lineCount: number;
      }
    >();
    let lineTax = 0;
    let lineBase = 0;

    for (const line of lines) {
      const lineTaxAmount = Number(line.taxAmount ?? 0) || 0;
      const lineTaxableBase =
        Number(
          line.taxableBase ?? Number(line.lineTotal ?? 0) - lineTaxAmount,
        ) || 0;
      // `taxRate` is stored as null when the client did not stamp one, and
      // `Number(null)` is 0 — a finite value that would silently bucket a taxed
      // legacy line as zero-rated. Only an explicitly numeric rate is trusted.
      const rawRate =
        line.taxRate === null || line.taxRate === undefined
          ? Number.NaN
          : Number(line.taxRate);
      const rate = Number.isFinite(rawRate)
        ? rawRate
        : lineTaxableBase > 0
          ? lineTaxAmount / lineTaxableBase
          : 0;
      const rateKey = Math.round(rate * 10000) / 10000;

      if (!byRate.has(rateKey)) {
        byRate.set(rateKey, {
          rate: rateKey,
          taxableBase: 0,
          taxAmount: 0,
          lineCount: 0,
        });
      }
      const bucket = byRate.get(rateKey);
      bucket.taxableBase = this.roundMoney(
        bucket.taxableBase + lineTaxableBase,
      );
      bucket.taxAmount = this.roundMoney(bucket.taxAmount + lineTaxAmount);
      bucket.lineCount += 1;
      lineBase = this.roundMoney(lineBase + lineTaxableBase);
      lineTax = this.roundMoney(lineTax + lineTaxAmount);
    }

    const contributions = Array.from(byRate.values());
    if (!contributions.length) {
      if (headerTax === 0 && headerBase === 0) {
        return [];
      }
      const derived = headerBase > 0 ? headerTax / headerBase : 0;
      return [
        {
          rate: Math.round(derived * 10000) / 10000,
          taxableBase: headerBase,
          taxAmount: headerTax,
          lineCount: 1,
        },
      ];
    }

    this.reconcileTaxContributions(
      contributions,
      this.roundMoney(headerBase - lineBase),
      this.roundMoney(headerTax - lineTax),
    );
    return contributions;
  }

  /**
   * Spreads a base/tax residual across rate buckets in proportion to their
   * base, so the buckets sum to the checkout header to the cent. Charges it to
   * the taxed buckets when there are any — a discount that was taxed came off a
   * taxed line, never off a zero-rated one — and the last bucket absorbs the
   * rounding remainder so nothing is lost or invented.
   */
  private reconcileTaxContributions(
    contributions: Array<{
      rate: number;
      taxableBase: number;
      taxAmount: number;
    }>,
    baseResidual: number,
    taxResidual: number,
  ): void {
    if (Math.abs(baseResidual) < 0.005 && Math.abs(taxResidual) < 0.005) {
      return;
    }
    const taxed = contributions.filter((bucket) => bucket.rate > 0);
    const targets = taxed.length ? taxed : contributions;
    const totalWeight = targets.reduce(
      (sum, bucket) => sum + Math.abs(bucket.taxableBase),
      0,
    );

    if (totalWeight <= 0) {
      targets[0].taxableBase = this.roundMoney(
        targets[0].taxableBase + baseResidual,
      );
      targets[0].taxAmount = this.roundMoney(
        targets[0].taxAmount + taxResidual,
      );
      return;
    }

    let allocatedBase = 0;
    let allocatedTax = 0;
    targets.forEach((bucket, index) => {
      const last = index === targets.length - 1;
      const weight = Math.abs(bucket.taxableBase) / totalWeight;
      const baseShare = last
        ? this.roundMoney(baseResidual - allocatedBase)
        : this.roundMoney(baseResidual * weight);
      const taxShare = last
        ? this.roundMoney(taxResidual - allocatedTax)
        : this.roundMoney(taxResidual * weight);
      bucket.taxableBase = this.roundMoney(bucket.taxableBase + baseShare);
      bucket.taxAmount = this.roundMoney(bucket.taxAmount + taxShare);
      allocatedBase = this.roundMoney(allocatedBase + baseShare);
      allocatedTax = this.roundMoney(allocatedTax + taxShare);
    });
  }

  /**
   * The window's takings, over every checkout in it.
   *
   * The reports hub derives these same figures on the device, from the rows it
   * managed to page in — and it stops at fifty pages of a hundred. Past five
   * thousand checkouts in a window, every total it printed was short by however
   * much came after page fifty, and all it could do was warn that it had
   * stopped counting. This is the same arithmetic with no cap.
   *
   * It deliberately mirrors the client's definitions rather than picking its own,
   * because the two are shown side by side and a summary that quietly answered a
   * slightly different question would be worse than the cap it replaces:
   *
   *  - Settled means PROCESSED or RECEIVED. A VOIDED or FAILED checkout is not a
   *    sale and is not netted off one either.
   *  - The instant a checkout counts at is the EARLIER of processedAt and
   *    occurredAt. An offline batch syncs with processedAt set to sync time,
   *    hours after the sale it records; taking the later of the two would move a
   *    Tuesday's takings onto Wednesday.
   *  - The operator credited is the one who OWNS the sale, which on a QSR is the
   *    waiter who took the order and on a chair format the person who opened the
   *    chair — not the cashier who tapped Settle. Mirrors
   *    getCheckoutPrimaryActorLabel on the client.
   */
  /**
   * Folio payments — a school's fees — summed by East Africa day over a
   * window, with no page cap. The school Dashboard charts a whole school year
   * from this in one request; paging a year of receipts to the device to add
   * them up there is what it replaces. The reading itself is
   * `folioPaymentsByDay` (folio-payment-days.policy.ts).
   */
  async getFolioPaymentDays(query: FolioPaymentDaysQueryDto) {
    const { from, to } = query;
    if (from > to)
      throw new BadRequestException('"from" must not be after "to".');
    const { fromAt, toAt } = eatRange(from, to);
    if (toAt.getTime() - fromAt.getTime() > 400 * 86_400_000)
      throw new BadRequestException('Ask for 400 days at most.');
    /* Widened by the EAT offset, then re-read on the effective instant by the
       policy — the same two-step getSalesSummary takes, and for its reason. */
    const WIDEN_MS = 3 * 60 * 60 * 1000;
    const columns = [
      'checkout.id',
      'checkout.receiptNumber',
      'checkout.transactionType',
      'checkout.total',
      'checkout.currency',
      'checkout.occurredAt',
      'checkout.processedAt',
      'checkout.metadata',
      'checkout.tenders',
    ];
    const statuses = [PosCheckoutStatus.PROCESSED, PosCheckoutStatus.RECEIVED];
    const rows = await this.posCheckoutsRepository
      .createQueryBuilder('checkout')
      .select(columns)
      .where('checkout.branchId = :branchId', { branchId: query.branchId })
      .andWhere('checkout.status IN (:...statuses)', { statuses })
      .andWhere('checkout.occurredAt >= :fromAt', {
        fromAt: new Date(fromAt.getTime() - WIDEN_MS),
      })
      .andWhere('checkout.occurredAt <= :toAt', {
        toAt: new Date(toAt.getTime() + WIDEN_MS),
      })
      .getMany();

    // A refund that carries no folio stamp names the sale it reverses; that
    // sale may be from before the window, so it is looked up by its number.
    const sources = new Map<string, FolioPaymentRow>();
    for (const row of rows)
      if (row.receiptNumber) sources.set(row.receiptNumber, row);
    const missing = [
      ...new Set(
        rows
          .filter((r) => isFolioReturn(r))
          .map((r) => sourceReceiptOf(r))
          .filter((no) => no && !sources.has(no)),
      ),
    ];
    for (let i = 0; i < missing.length; i += 500) {
      const found = await this.posCheckoutsRepository
        .createQueryBuilder('checkout')
        .select(columns)
        .where('checkout.branchId = :branchId', { branchId: query.branchId })
        .andWhere('checkout.receiptNumber IN (:...numbers)', {
          numbers: missing.slice(i, i + 500),
        })
        .getMany();
      for (const row of found)
        if (row.receiptNumber) sources.set(row.receiptNumber, row);
    }

    return {
      branchId: query.branchId,
      from,
      to,
      currency: rows.find((r) => r.currency)?.currency || 'ETB',
      ...folioPaymentsByDay(rows, { from, to }, sources),
    };
  }

  async getSalesSummary(
    query: SalesSummaryQueryDto,
  ): Promise<SalesSummaryResponseDto> {
    const qb = this.posCheckoutsRepository
      .createQueryBuilder('checkout')
      .where('checkout.branchId = :branchId', { branchId: query.branchId })
      .andWhere('checkout.status IN (:...statuses)', {
        statuses: [PosCheckoutStatus.PROCESSED, PosCheckoutStatus.RECEIVED],
      });

    /* Widened by the EAT offset on the fetch, then re-filtered below on the
       effective instant — the same two-step the client does. A receipt whose
       processedAt overshot the boundary is still retrieved; one that genuinely
       belongs to the next day is then dropped. */
    const fromAt = query.fromAt ? new Date(query.fromAt) : null;
    const toAt = query.toAt ? new Date(query.toAt) : null;
    const WIDEN_MS = 3 * 60 * 60 * 1000;
    if (fromAt && !Number.isNaN(fromAt.getTime())) {
      qb.andWhere('checkout.occurredAt >= :fromAt', {
        fromAt: new Date(fromAt.getTime() - WIDEN_MS),
      });
    }
    if (toAt && !Number.isNaN(toAt.getTime())) {
      qb.andWhere('checkout.occurredAt <= :toAt', {
        toAt: new Date(toAt.getTime() + WIDEN_MS),
      });
    }

    const checkouts = await qb.getMany();

    type OperatorBucket = {
      operator: string;
      salesCount: number;
      salesGross: number;
      returnsCount: number;
      returnsGross: number;
    };

    const tenderTotals = new Map<string, number>();
    const operatorTotals = new Map<string, OperatorBucket>();
    let currency = 'ETB';
    let salesGross = 0;
    let salesCount = 0;
    let salesTax = 0;
    let returnsGross = 0;
    let returnsCount = 0;
    let returnsTax = 0;
    let firstAt: string | null = null;
    let lastAt: string | null = null;
    let checkoutCount = 0;

    for (const checkout of checkouts) {
      const effective = this.checkoutEffectiveInstant(checkout);
      if (!effective) continue;
      if (fromAt && !Number.isNaN(fromAt.getTime()) && effective < fromAt) {
        continue;
      }
      if (toAt && !Number.isNaN(toAt.getTime()) && effective > toAt) continue;

      checkoutCount += 1;
      currency = checkout.currency || currency;
      const total = Number(checkout.total) || 0;
      const taxAmount = Number(checkout.taxAmount) || 0;
      const isReturn =
        checkout.transactionType === PosCheckoutTransactionType.RETURN;

      const iso = effective.toISOString();
      if (!firstAt || iso < firstAt) firstAt = iso;
      if (!lastAt || iso > lastAt) lastAt = iso;

      if (isReturn) {
        returnsGross += Math.abs(total);
        returnsTax += Math.abs(taxAmount);
        returnsCount += 1;
      } else {
        salesGross += total;
        salesTax += taxAmount;
        salesCount += 1;
      }

      const operator = this.checkoutPrimaryActorLabel(checkout);
      if (operator) {
        const bucket = operatorTotals.get(operator) ?? {
          operator,
          salesCount: 0,
          salesGross: 0,
          returnsCount: 0,
          returnsGross: 0,
        };
        if (isReturn) {
          bucket.returnsGross += Math.abs(total);
          bucket.returnsCount += 1;
        } else {
          bucket.salesGross += total;
          bucket.salesCount += 1;
        }
        operatorTotals.set(operator, bucket);
      }

      for (const tender of checkout.tenders || []) {
        const method = String(tender?.method || 'UNKNOWN').toUpperCase();
        const amount = Number(tender?.amount) || 0;
        // A return's tenders are already stored negative on some paths and
        // positive on others; the sign that matters is the transaction's.
        const signed = isReturn ? -Math.abs(amount) : amount;
        tenderTotals.set(method, (tenderTotals.get(method) || 0) + signed);
      }
    }

    const round2 = (value: number) => Math.round(value * 100) / 100;
    const taxTotal = round2(salesTax - returnsTax);
    const netSales = salesGross - returnsGross;

    return {
      currency,
      salesGross: round2(salesGross),
      salesCount,
      salesTax: round2(salesTax),
      returnsGross: round2(returnsGross),
      returnsCount,
      returnsTax: round2(returnsTax),
      taxTotal,
      netSales: round2(netSales),
      netSalesExTax: round2(netSales - taxTotal),
      averageBasket: salesCount > 0 ? round2(salesGross / salesCount) : 0,
      tenderBreakdown: Array.from(tenderTotals.entries())
        .map(([method, amount]) => ({ method, amount: round2(amount) }))
        .sort((left, right) => Math.abs(right.amount) - Math.abs(left.amount)),
      operatorBreakdown: Array.from(operatorTotals.values())
        .map((bucket) => ({
          ...bucket,
          salesGross: round2(bucket.salesGross),
          returnsGross: round2(bucket.returnsGross),
          netSales: round2(bucket.salesGross - bucket.returnsGross),
          avgBasket:
            bucket.salesCount > 0
              ? round2(bucket.salesGross / bucket.salesCount)
              : 0,
          returnRate:
            bucket.salesGross > 0 ? bucket.returnsGross / bucket.salesGross : 0,
        }))
        .sort((left, right) => right.netSales - left.netSales),
      firstAt,
      lastAt,
      checkoutCount,
    };
  }

  /**
   * When a checkout counts. The EARLIER of processedAt and occurredAt — see
   * getSalesSummary; mirrors checkoutEffectiveTs on the client.
   */
  private checkoutEffectiveInstant(checkout: PosCheckout): Date | null {
    const processed = checkout.processedAt ?? null;
    const occurred = checkout.occurredAt ?? null;
    if (!processed) return occurred;
    if (!occurred) return processed;
    return processed < occurred ? processed : occurred;
  }

  /** Who owns the sale. Mirrors getCheckoutPrimaryActorLabel on the client. */
  private checkoutPrimaryActorLabel(checkout: PosCheckout): string | null {
    const metadata = checkout.metadata || {};
    const format = String(metadata.serviceFormat || '').toUpperCase();
    // A QSR waiter owns the order; a barber or salon attendant owns the chair.
    // Both are written to tableOwnerName when the ticket is suspended.
    if (format === 'QSR' || format === 'BARBER' || format === 'SALON_SPA') {
      const owner = String(metadata.tableOwnerName || '').trim();
      if (owner) return owner;
    }
    const cashier =
      (checkout as any).cashierName ||
      (checkout as any).operatorName ||
      metadata.operatorName ||
      null;
    const label = String(cashier || '').trim();
    return label || null;
  }

  async getTaxSummary(
    query: TaxSummaryQueryDto,
  ): Promise<TaxSummaryResponseDto> {
    const qb = this.posCheckoutsRepository
      .createQueryBuilder('checkout')
      .where('checkout.branchId = :branchId', { branchId: query.branchId })
      .andWhere('checkout.status = :status', {
        status: PosCheckoutStatus.PROCESSED,
      });

    if (query.fromAt) {
      const fromAt = new Date(query.fromAt);
      if (!Number.isNaN(fromAt.getTime())) {
        qb.andWhere('checkout.occurredAt >= :fromAt', { fromAt });
      }
    }
    if (query.toAt) {
      const toAt = new Date(query.toAt);
      if (!Number.isNaN(toAt.getTime())) {
        qb.andWhere('checkout.occurredAt <= :toAt', { toAt });
      }
    }
    if (query.registerSessionId) {
      qb.andWhere('checkout.registerSessionId = :registerSessionId', {
        registerSessionId: query.registerSessionId,
      });
    }

    const checkouts = await qb.getMany();

    type RateBucket = {
      rate: number;
      taxableBase: number;
      taxAmount: number;
      lineCount: number;
    };
    type ShiftBucket = {
      registerSessionId: number | null;
      registerId: string | null;
      taxableBase: number;
      zeroRatedBase: number;
      taxAmount: number;
    };

    const rateMap = new Map<number, RateBucket>();
    const shiftMap = new Map<string, ShiftBucket>();
    let currency = 'ETB';
    let taxableBase = 0;
    let zeroRatedBase = 0;
    let taxAmount = 0;
    let settledCount = 0;
    let returnCount = 0;

    for (const checkout of checkouts) {
      currency = checkout.currency || currency;
      const sign =
        checkout.transactionType === PosCheckoutTransactionType.RETURN ? -1 : 1;

      if (checkout.transactionType === PosCheckoutTransactionType.RETURN) {
        returnCount += 1;
      } else {
        settledCount += 1;
      }

      const shiftKey =
        checkout.registerSessionId !== null &&
        checkout.registerSessionId !== undefined
          ? `session-${checkout.registerSessionId}`
          : checkout.registerId
            ? `register-${checkout.registerId}`
            : 'unassigned';

      if (!shiftMap.has(shiftKey)) {
        shiftMap.set(shiftKey, {
          registerSessionId: checkout.registerSessionId ?? null,
          registerId: checkout.registerId ?? null,
          taxableBase: 0,
          zeroRatedBase: 0,
          taxAmount: 0,
        });
      }
      const shift = shiftMap.get(shiftKey);

      for (const part of this.splitCheckoutForTaxSummary(checkout)) {
        const rateKey = part.rate;
        if (!rateMap.has(rateKey)) {
          rateMap.set(rateKey, {
            rate: rateKey,
            taxableBase: 0,
            taxAmount: 0,
            lineCount: 0,
          });
        }
        const bucket = rateMap.get(rateKey);
        bucket.taxableBase += sign * part.taxableBase;
        bucket.taxAmount += sign * part.taxAmount;
        bucket.lineCount += part.lineCount;

        taxAmount += sign * part.taxAmount;
        if (rateKey === 0) {
          zeroRatedBase += sign * part.taxableBase;
          shift.zeroRatedBase += sign * part.taxableBase;
        } else {
          taxableBase += sign * part.taxableBase;
          shift.taxableBase += sign * part.taxableBase;
        }
        shift.taxAmount += sign * part.taxAmount;
      }
    }

    const round2 = (value: number) => Math.round(value * 100) / 100;
    const breakdown: TaxSummaryRateBucketDto[] = Array.from(rateMap.values())
      .map((bucket) => {
        const label =
          bucket.rate === 0
            ? 'Zero-rated'
            : `${(bucket.rate * 100).toFixed(2).replace(/\.?0+$/, '')}%`;
        return {
          rate: bucket.rate,
          label,
          taxableBase: round2(bucket.taxableBase),
          taxAmount: round2(bucket.taxAmount),
          lineCount: bucket.lineCount,
        };
      })
      .sort((left, right) => right.rate - left.rate);

    const shifts: TaxSummaryShiftDto[] = Array.from(shiftMap.values())
      .map((shift) => ({
        registerSessionId: shift.registerSessionId,
        registerId: shift.registerId,
        taxableBase: round2(shift.taxableBase),
        zeroRatedBase: round2(shift.zeroRatedBase),
        taxAmount: round2(shift.taxAmount),
        effectiveRate:
          shift.taxableBase > 0 ? shift.taxAmount / shift.taxableBase : 0,
      }))
      .sort((left, right) => right.taxAmount - left.taxAmount);

    return {
      branchId: query.branchId,
      currency,
      fromAt: query.fromAt ?? null,
      toAt: query.toAt ?? null,
      taxableBase: round2(taxableBase),
      zeroRatedBase: round2(zeroRatedBase),
      taxAmount: round2(taxAmount),
      effectiveRate: taxableBase > 0 ? taxAmount / taxableBase : 0,
      settledCount,
      returnCount,
      breakdown,
      shifts,
    };
  }

  private toListItem(checkout: PosCheckout) {
    const returnContext = this.extractReturnContext(checkout);
    return {
      id: checkout.id,
      branchId: checkout.branchId,
      partnerCredentialId: checkout.partnerCredentialId ?? null,
      externalCheckoutId: checkout.externalCheckoutId ?? null,
      idempotencyKey: checkout.idempotencyKey ?? null,
      registerId: checkout.registerId ?? null,
      registerSessionId: checkout.registerSessionId ?? null,
      suspendedCartId: checkout.suspendedCartId ?? null,
      receiptNumber: checkout.receiptNumber ?? null,
      verificationCode: checkout.verificationCode ?? null,
      transactionType: checkout.transactionType,
      status: checkout.status,
      currency: checkout.currency,
      subtotal: checkout.subtotal,
      discountAmount: checkout.discountAmount,
      taxAmount: checkout.taxAmount,
      total: checkout.total,
      paidAmount: checkout.paidAmount,
      changeDue: checkout.changeDue,
      tipAmount: checkout.tipAmount ?? 0,
      itemCount: checkout.itemCount,
      occurredAt: checkout.occurredAt,
      processedAt: checkout.processedAt ?? null,
      cashierUserId: checkout.cashierUserId ?? null,
      cashierName: checkout.cashierName ?? null,
      note: checkout.note ?? null,
      failureReason: checkout.failureReason ?? null,
      sourceReceiptId: returnContext?.sourceReceiptId ?? null,
      sourceReceiptNumber: returnContext?.sourceReceiptNumber ?? null,
      refundMethod: returnContext?.refundMethod ?? null,
      metadata: checkout.metadata ?? null,
      pricingSummary: this.extractPricingSummary(checkout),
      customerProfile: this.extractCustomerProfile(checkout),
      loyaltySummary: this.extractLoyaltySummary(checkout),
      createdAt: checkout.createdAt,
      updatedAt: checkout.updatedAt,
      tenders: (checkout.tenders ?? []).map((tender) => ({
        method: tender.method,
        amount: tender.amount,
        reference: tender.reference ?? null,
        note: tender.note ?? null,
        metadata: tender.metadata ?? null,
      })),
      items: (checkout.items ?? []).map((item) => ({
        lineId: item.lineId ?? null,
        productId: item.productId ?? null,
        aliasType: item.aliasType ?? null,
        aliasValue: item.aliasValue ?? null,
        sku: item.sku ?? null,
        title: item.title ?? null,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        discountAmount: item.discountAmount ?? 0,
        taxRate: item.taxRate ?? null,
        taxableBase: item.taxableBase ?? null,
        taxAmount: item.taxAmount ?? 0,
        lineTotal: item.lineTotal,
        note: item.note ?? null,
        reasonCode: item.reasonCode ?? null,
        metadata: item.metadata ?? null,
      })),
    };
  }

  async getStylistSummary(
    query: StylistSummaryQueryDto,
  ): Promise<StylistSummaryResponseDto> {
    const qb = this.posCheckoutsRepository
      .createQueryBuilder('checkout')
      .where('checkout.branchId = :branchId', { branchId: query.branchId })
      .andWhere('checkout.status = :status', {
        status: PosCheckoutStatus.PROCESSED,
      });

    if (query.fromAt) {
      const fromAt = new Date(query.fromAt);
      if (!Number.isNaN(fromAt.getTime())) {
        qb.andWhere('checkout.occurredAt >= :fromAt', { fromAt });
      }
    }
    if (query.toAt) {
      const toAt = new Date(query.toAt);
      if (!Number.isNaN(toAt.getTime())) {
        qb.andWhere('checkout.occurredAt <= :toAt', { toAt });
      }
    }

    const checkouts = await qb.getMany();

    type StylistBucket = {
      stylistName: string;
      receiptsCount: number;
      servicesCount: number;
      revenue: number;
    };

    const stylistMap = new Map<string, StylistBucket>();
    let currency = 'ETB';
    let totalTips = 0;
    let tippedReceiptsCount = 0;

    for (const checkout of checkouts) {
      if (checkout.transactionType !== PosCheckoutTransactionType.SALE) {
        continue;
      }
      currency = checkout.currency || currency;

      const tip = Number(checkout.tipAmount ?? 0);
      totalTips += tip;
      if (tip > 0) tippedReceiptsCount += 1;

      const receiptStylists = new Set<string>();
      for (const item of checkout.items ?? []) {
        const name = String(item.metadata?.stylistName ?? '').trim();
        if (!name) continue;

        receiptStylists.add(name);
        const bucket = stylistMap.get(name) ?? {
          stylistName: name,
          receiptsCount: 0,
          servicesCount: 0,
          revenue: 0,
        };
        bucket.servicesCount += Number(item.quantity ?? 1);
        bucket.revenue += Number(
          item.lineTotal ??
            Number(item.unitPrice ?? 0) * Number(item.quantity ?? 1),
        );
        stylistMap.set(name, bucket);
      }

      for (const name of receiptStylists) {
        if (stylistMap.has(name)) {
          stylistMap.get(name).receiptsCount += 1;
        }
      }
    }

    const stylists = [...stylistMap.values()].sort(
      (a, b) => b.revenue - a.revenue,
    );

    return {
      branchId: query.branchId,
      currency,
      fromAt: query.fromAt ?? null,
      toAt: query.toAt ?? null,
      totalTips,
      tippedReceiptsCount,
      stylists,
    };
  }

  async voidCheckout(
    checkoutId: number,
    dto: VoidPosCheckoutDto,
    actorId: number,
    actorBranchId?: number,
  ): Promise<{
    id: number;
    status: string;
    voidedAt: string;
    voidedByUserId: number;
  }> {
    const checkout = await this.posCheckoutsRepository.findOne({
      where: { id: checkoutId },
    });

    if (!checkout) {
      throw new NotFoundException(`Checkout #${checkoutId} not found`);
    }

    // Branch-scope guard: non-global callers must match the checkout's branch.
    if (
      actorBranchId !== undefined &&
      actorBranchId !== null &&
      checkout.branchId !== actorBranchId
    ) {
      throw new ForbiddenException(
        'You do not have permission to void checkouts on this branch',
      );
    }

    if (checkout.status === PosCheckoutStatus.VOIDED) {
      throw new BadRequestException('Checkout is already voided');
    }

    const voidableStatuses: string[] = [
      PosCheckoutStatus.PROCESSED,
      PosCheckoutStatus.RECEIVED,
      // FAILED checkouts (ingest errors) are also voidable: they are orphaned
      // records that never committed inventory side-effects, so voiding them
      // is safe and provides a clean audit trail for data-correction purposes.
      PosCheckoutStatus.FAILED,
    ];
    if (!voidableStatuses.includes(checkout.status)) {
      throw new BadRequestException(
        `Only settled checkouts can be voided (current status: ${checkout.status})`,
      );
    }

    const voidedAt = new Date();
    const voidedByUserId = dto.authorisedByUserId ?? actorId;

    await this.posCheckoutsRepository.update(checkoutId, {
      status: PosCheckoutStatus.VOIDED,
      voidedAt,
      voidedByUserId,
      voidReason: dto.reason ?? null,
    });

    // Best-effort: reverse the checkout's ledger entry so a void backs revenue,
    // tax and receivable out of the books. No-op if the sale was never posted
    // (e.g. accrual formats, or pre-ledger checkouts).
    try {
      const ledgerKey = this.ledgerKeyForCheckout(checkout);
      const entry = await this.generalLedger.findEntryByIdempotencyKey(
        checkout.branchId,
        ledgerKey,
      );
      if (entry) {
        await this.generalLedger.reverse(entry.id, {
          sourceType: GlJournalSourceType.POS_VOID_REVERSAL,
          idempotencyKey: `void-${ledgerKey}`,
          occurredAt: voidedAt,
          memo: `Void of checkout ${checkout.receiptNumber ?? checkout.id}`,
          createdByUserId: voidedByUserId,
        });
      }
    } catch (error) {
      this.logger.warn(
        `GL reversal failed for void of checkout ${checkoutId}: ${
          error instanceof Error ? error.message : error
        }`,
      );
    }

    // Voiding backed the money out of the books but left the stock gone: the
    // units were decremented at sale time and nothing ever put them back, so a
    // voided sale permanently understated on-hand. Reverse the movements too.
    // Best-effort, and scoped to what the sale actually moved: every RETAIL
    // line with an inventory row, and elsewhere only a product that opted in
    // with manageStock (a QSR store product) — no format decrements for a
    // manageStock=false product, so those have nothing to give back.
    if (checkout.status === PosCheckoutStatus.PROCESSED) {
      try {
        await this.restoreVoidedCheckoutStock(
          checkout,
          voidedByUserId,
          voidedAt,
        );
      } catch (error) {
        this.logger.warn(
          `Stock restore failed for void of checkout ${checkoutId}: ${
            error instanceof Error ? error.message : error
          }`,
        );
      }
      // And the kitchen's shelf: whatever the sale's recipes drew down goes
      // back, at the cost it left with. Not SALE-only — a voided return's
      // put-back is undone the same way.
      try {
        await this.ingredients.reverseForCheckout(
          checkout,
          voidedByUserId,
          voidedAt,
        );
      } catch (error) {
        this.logger.warn(
          `Ingredient reversal failed for void of checkout ${checkoutId}: ${
            error instanceof Error ? error.message : error
          }`,
        );
      }
    }

    return {
      id: checkoutId,
      status: 'VOIDED',
      voidedAt: voidedAt.toISOString(),
      voidedByUserId,
    };
  }

  /**
   * Put back the units a now-voided sale took off the shelf.
   *
   * Mirrors the ingest stock loop: variant lines go back through the variant
   * ledger, product lines through the product ledger, and a line the sale never
   * moved (no product, or a product the branch does not stock) is skipped. A
   * RETURN is not reversed — its movement added stock, and voiding a refund is
   * out of scope here.
   *
   * Which lines the sale moved follows the ingest gate exactly: on a RETAIL
   * branch every line with an inventory row; on any other format only a
   * product that opted in with manageStock — a QSR store product. A
   * CAFETERIA's ingredient rows sit on manageStock=false products that no sale
   * ever decremented, and restoring "their" units would invent stock.
   */
  private async restoreVoidedCheckoutStock(
    checkout: PosCheckout,
    actorUserId: number,
    occurredAt: Date,
  ): Promise<void> {
    if (checkout.transactionType !== PosCheckoutTransactionType.SALE) {
      return;
    }

    const branch = await this.branchesRepository.findOne({
      where: { id: checkout.branchId },
    });
    const isRetailBranch = this.isRetailServiceFormat(branch);

    const items = Array.isArray(checkout.items) ? checkout.items : [];
    if (!items.length) {
      return;
    }

    await this.dataSource.transaction(async (manager) => {
      for (const item of items as PosCheckoutItemDto[]) {
        const productId = Number(item.productId);
        if (!Number.isFinite(productId) || productId <= 0) {
          continue;
        }
        const quantity = Math.abs(Number(item.quantity ?? 0));
        if (!quantity) {
          continue;
        }

        if (!isRetailBranch) {
          const product = await manager.getRepository(Product).findOne({
            where: { id: productId },
            select: ['id', 'manageStock'],
          });
          if (!product?.manageStock) {
            continue;
          }
        }

        const { variantId } = await this.resolveCheckoutVariantId(
          productId,
          item,
          manager,
        );
        if (variantId) {
          await this.variantInventoryService.recordVariantMovement(
            {
              branchId: checkout.branchId,
              productId,
              variantId,
              quantityDelta: quantity,
              movementType: StockMovementType.ADJUSTMENT,
              sourceType: 'POS_CHECKOUT_VOID',
              sourceReferenceId: checkout.id,
              actorUserId,
              note: `Void of checkout ${checkout.receiptNumber ?? checkout.id}`,
              occurredAt,
            },
            manager,
          );
          continue;
        }

        const hasInventoryRow = await manager
          .getRepository(BranchInventory)
          .exists({ where: { branchId: checkout.branchId, productId } });
        if (!hasInventoryRow) {
          continue;
        }

        await this.inventoryLedgerService.recordMovement(
          {
            branchId: checkout.branchId,
            productId,
            movementType: StockMovementType.ADJUSTMENT,
            quantityDelta: quantity,
            sourceType: 'POS_CHECKOUT_VOID',
            sourceReferenceId: checkout.id,
            actorUserId,
            note: `Void of checkout ${checkout.receiptNumber ?? checkout.id}`,
            occurredAt,
          },
          manager,
        );
      }
    });
  }

  private toResponse(checkout: PosCheckout): PosCheckoutResponseDto {
    return {
      ...this.toListItem(checkout),
      metadata: checkout.metadata ?? null,
    };
  }
}
