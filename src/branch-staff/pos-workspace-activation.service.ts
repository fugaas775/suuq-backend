import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { isUnpaidSetupAccessEnabled } from '../retail/pos-unpaid-setup.policy';
import { isLivePosSelfServeTrial } from '../retail/pos-self-serve-trial.policy';
import {
  BranchStaffService,
  PosBranchSummary,
  PosWorkspaceActivationCandidate,
} from './branch-staff.service';

import { RetailEntitlementsService } from '../retail/retail-entitlements.service';
import {
  PaymentProof,
  SubscriptionPaymentClaimsService,
} from '../subscription-payments/subscription-payment-claims.service';
import { EmailService } from '../email/email.service';
import { EquityPartnerService } from '../retail/equity-partner.service';
import {
  BranchStaffAssignment,
  BranchStaffRole,
} from './entities/branch-staff-assignment.entity';
import { Branch } from '../branches/entities/branch.entity';
import { User } from '../users/entities/user.entity';
import {
  TenantBillingInterval,
  TenantSubscription,
  TenantSubscriptionStatus,
} from '../retail/entities/tenant-subscription.entity';
import {
  RetailModule,
  TenantModuleEntitlement,
} from '../retail/entities/tenant-module-entitlement.entity';
import {
  POS_BRANCH_SUBSCRIPTION_CURRENCY,
  BranchPricingProfile,
  isComplimentaryBranch,
  priceOptionForBranch,
  POS_BRANCH_SUBSCRIPTION_OPTIONS,
  PosBranchSubscriptionOption,
  PosBranchSubscriptionPeriod,
  PosBranchPaymentOption,
  PosBranchPaymentPeriod,
  findPosBranchPaymentOption,
  findPosBranchSubscriptionOption,
  isPosBranchStarterOption,
  monthsOfPaymentOption,
  requirePosBranchSubscriptionOption,
  resolvePaymentOptionEnd,
} from './pos-workspace-pricing';
import {
  POS_RENEWAL_OPEN_ATTEMPT_WINDOW_MS,
  canRenewEarly,
  collectAppliedActivationReferences,
  continuesFromTermEnd,
  getPosPaidGraceDays,
  isActivationReferenceApplied,
  parseActivationReferencePeriod,
  recordsSettledTerm,
  resolveNextTermStart,
  resolveStarterEligibility,
} from './pos-branch-renewal.policy';
import { addCalendarMonths } from '../retail/subscription-summary';
import { renderSubscriptionReceiptHtml } from '../billing/subscription-receipt';

/**
 * What `getPayableActivationCandidate` needs from either source: a closed
 * workspace awaiting activation, or an open branch on a convertible free trial.
 */
type PayableActivationTarget = Pick<
  PosWorkspaceActivationCandidate | PosBranchSummary,
  | 'branchId'
  | 'branchName'
  | 'serviceFormat'
  | 'retailTenantId'
  | 'isOwner'
  | 'role'
  | 'canPayNow'
> & { workspaceStatus: string };

const POS_WORKSPACE_REFERENCE_PREFIX = 'POSACT';
export { POS_WORKSPACE_REFERENCE_PREFIX };
const BRANCH_CREATE_REFERENCE_PREFIX = 'POSBRANCH';
const POS_WORKSPACE_CURRENCY = POS_BRANCH_SUBSCRIPTION_CURRENCY;
/**
 * Default subscription period when callers do not specify one. Defaults to the
 * monthly plan — the lowest-barrier entry option.
 */
const DEFAULT_POS_BRANCH_PERIOD: PosBranchSubscriptionPeriod = 'MONTHLY';
export const PRIMARY_RETAIL_CATEGORY_BLOCKER =
  'Choose a primary retail category.';
export const POS_FIT_CATEGORY_BLOCKER = 'Choose a POS fit category.';

@Injectable()
export class PosWorkspaceActivationService {
  private readonly logger = new Logger(PosWorkspaceActivationService.name);
  /** Completions in flight, by payment reference — see completeActivationPayment. */
  private readonly completionsInFlight = new Map<
    string,
    Promise<TenantSubscription | null>
  >();

  constructor(
    private readonly branchStaffService: BranchStaffService,
    private readonly retailEntitlementsService: RetailEntitlementsService,
    private readonly paymentClaims: SubscriptionPaymentClaimsService,
    @InjectRepository(TenantSubscription)
    private readonly tenantSubscriptionsRepository: Repository<TenantSubscription>,
    @InjectRepository(TenantModuleEntitlement)
    private readonly tenantModuleEntitlementsRepository: Repository<TenantModuleEntitlement>,
    @InjectRepository(Branch)
    private readonly branchesRepository: Repository<Branch>,
    @InjectRepository(BranchStaffAssignment)
    private readonly branchStaffAssignmentsRepository: Repository<BranchStaffAssignment>,
    @InjectRepository(User)
    private readonly usersRepository: Repository<User>,
    private readonly emailService: EmailService,
    private readonly equityPartnerService: EquityPartnerService,
  ) {}

  /**
   * Static catalog of branch subscription periods exposed to the gate /
   * billing UI so the frontend does not need to hardcode prices.
   */
  listSubscriptionOptions(): readonly PosBranchSubscriptionOption[] {
    return POS_BRANCH_SUBSCRIPTION_OPTIONS;
  }

  /**
   * Record that the owner has paid for a branch term by transfer.
   *
   * Nothing is granted here. The claim — amount, channel, the transaction
   * number on their receipt, the receipt itself — goes to the admin queue, and
   * the term is created when an admin has checked it against the account
   * (SubscriptionPaymentReviewService → completeActivationPayment).
   */
  async startActivationPayment(
    user: { id: number; roles?: string[] },
    params: {
      branchId: number;
      subscriptionPeriod?: string | null;
      referralCode?: string | null;
    } & PaymentProof,
  ) {
    const candidate = await this.getPayableActivationCandidate(
      user,
      params.branchId,
    );
    // Priced for THIS branch: a school's rate, less any discount it has been
    // granted. The amount on the claim is the amount the admin will check.
    const pricingProfile = await this.loadPricingProfile(candidate.branchId);
    if (isComplimentaryBranch(pricingProfile)) {
      throw new ConflictException(
        'This branch is complimentary — there is nothing to pay. Its subscription is renewed by Suuq.',
      );
    }
    const option: PosBranchPaymentOption = priceOptionForBranch(
      findPosBranchPaymentOption(params.subscriptionPeriod) ??
        requirePosBranchSubscriptionOption(DEFAULT_POS_BRANCH_PERIOD),
      pricingProfile,
    );
    if (isPosBranchStarterOption(option)) {
      await this.assertStarterEligible(
        candidate.retailTenantId ?? null,
        candidate.branchId,
      );
    }
    // Refused before anything is written: an unknown channel, a transaction
    // number already used for another payment, or a claim for this branch that
    // is still waiting to be checked.
    await this.paymentClaims.assertProofAcceptable(params, {
      kind: 'POS_BRANCH',
      branchId: candidate.branchId,
    });
    // The period rides on the reference so completion can recover it even when
    // the branch has no subscription row to stash `pendingActivation` on.
    // parseBranchIdFromReference is anchored (/^POSACT-(\d+)-/), so the suffix
    // stays compatible with every reference already on the books.
    const referenceId = `${POS_WORKSPACE_REFERENCE_PREFIX}-${candidate.branchId}-${Date.now()}-${option.period}`;

    const normalizedReferralCode =
      typeof params.referralCode === 'string' && params.referralCode.trim()
        ? params.referralCode.trim().toUpperCase()
        : null;

    // Stash the chosen period and referral code so approval finds them.
    await this.recordPendingPeriodOnSubscription(
      candidate.branchId,
      option,
      referenceId,
      normalizedReferralCode,
    );

    const claim = await this.paymentClaims.submit({
      referenceId,
      kind: 'POS_BRANCH',
      userId: user.id,
      branchId: candidate.branchId,
      tenantId: candidate.retailTenantId ?? null,
      subjectName: candidate.branchName,
      period: option.period,
      periodMonths: monthsOfPaymentOption(option),
      amount: option.amount,
      currency: option.currency,
      channel: params.channel,
      payerReference: params.payerReference,
      payerName: params.payerName,
      receiptUrl: params.receiptUrl,
    });

    return {
      ...this.paymentClaims.describeForCustomer(claim),
      branchId: candidate.branchId,
      branchName: candidate.branchName,
      subscriptionPeriod: option.period,
      providerMessage: this.paymentClaims.describeForCustomer(claim).message,
    };
  }

  /** The two facts a branch's price depends on: its format and its discount. */
  private async loadPricingProfile(
    branchId: number,
  ): Promise<BranchPricingProfile | null> {
    const branch = await this.branchesRepository.findOne({
      where: { id: branchId },
      select: {
        id: true,
        serviceFormat: true,
        subscriptionDiscountPercent: true,
      },
    });
    return branch ?? null;
  }

  /** Throws with the reason when the paid trial is not on offer for this branch. */
  private async assertStarterEligible(
    tenantId: number | null,
    branchId: number | null,
  ): Promise<void> {
    if (!tenantId) return;
    const tenantRows =
      (await this.tenantSubscriptionsRepository.find({
        where: { tenantId },
      })) ?? [];
    const { eligible, reason } = resolveStarterEligibility(
      tenantRows,
      branchId,
    );
    if (!eligible) throw new ConflictException(reason);
  }

  private async recordPendingPeriodOnSubscription(
    branchId: number,
    option: PosBranchPaymentOption,
    referenceId: string,
    referralCode?: string | null,
  ): Promise<void> {
    const workspace =
      await this.retailEntitlementsService.getBranchWorkspaceStatus(branchId);
    if (!workspace.tenant) return;

    // Must use the SAME precedence as the reader in completeActivationPayment
    // (branch row, else the legacy tenant-wide row) — a plain `{ tenantId }`
    // lookup stamps the pending period onto a sibling branch's row, where the
    // reader never looks, and the payment silently completes as MONTHLY.
    const latest =
      (await this.tenantSubscriptionsRepository.findOne({
        where: { tenantId: workspace.tenant.id, branchId },
        order: { createdAt: 'DESC' },
      })) ??
      (await this.tenantSubscriptionsRepository.findOne({
        where: { tenantId: workspace.tenant.id, branchId: IsNull() },
        order: { createdAt: 'DESC' },
      }));
    if (!latest) return;

    latest.metadata = {
      ...(latest.metadata ?? {}),
      pendingActivation: {
        branchId,
        period: option.period,
        periodMonths: monthsOfPaymentOption(option),
        amountTotal: option.amount,
        currency: option.currency,
        referenceId,
        referralCode: referralCode ?? null,
      },
    };
    await this.tenantSubscriptionsRepository.save(latest);
  }

  /**
   * Turn a verified payment into the term it paid for — exactly once.
   *
   * Called when an admin approves the payment claim. Two approvals of the same
   * claim can arrive together (a double click, two admins), so a completion
   * already running for a reference is joined rather than started again, and a
   * reference that has already bought its term buys nothing more.
   */
  async completeActivationPayment(
    referenceId: string,
    explicitPeriod?: PosBranchPaymentPeriod,
    explicitReferralCode?: string | null,
  ): Promise<TenantSubscription | null> {
    const inFlight = this.completionsInFlight.get(referenceId);
    if (inFlight !== undefined) return inFlight;
    const run = this.applyActivationPayment(
      referenceId,
      explicitPeriod,
      explicitReferralCode,
    ).finally(() => this.completionsInFlight.delete(referenceId));
    this.completionsInFlight.set(referenceId, run);
    return run;
  }

  private async applyActivationPayment(
    referenceId: string,
    explicitPeriod?: PosBranchPaymentPeriod,
    explicitReferralCode?: string | null,
  ): Promise<TenantSubscription | null> {
    const branchId = this.parseBranchIdFromReference(referenceId);
    if (!branchId) {
      this.logger.warn(
        `Ignoring unsupported POS activation reference: ${referenceId}`,
      );
      return null;
    }

    const workspace =
      await this.retailEntitlementsService.getBranchWorkspaceStatus(branchId);

    if (!workspace.tenant) {
      throw new NotFoundException(
        `Branch ${branchId} is not linked to a retail tenant for POS activation.`,
      );
    }

    this.assertTenantGovernanceReady(workspace, {
      serviceFormat: workspace.branch?.serviceFormat,
    });

    const hasPosCore = workspace.entitlements.some(
      (entitlement) => entitlement.module === RetailModule.POS_CORE,
    );

    if (!hasPosCore) {
      throw new ForbiddenException(
        `Branch ${branchId} is missing POS_CORE entitlement for activation.`,
      );
    }

    // Per-branch subscription lookup. Each branch gets its own row.
    const branchSubscription = await this.tenantSubscriptionsRepository.findOne(
      {
        where: { tenantId: workspace.tenant.id, branchId },
        order: { createdAt: 'DESC' },
      },
    );
    const tenantWideFallback = branchSubscription
      ? null
      : await this.tenantSubscriptionsRepository.findOne({
          // Legacy tenant-wide rows only — a sibling branch's row must never
          // stand in for this one.
          where: { tenantId: workspace.tenant.id, branchId: IsNull() },
          order: { createdAt: 'DESC' },
        });
    const reference = branchSubscription ?? tenantWideFallback;

    const now = new Date();
    const paymentClaim = await this.paymentClaims.findByReference(referenceId);
    // Has THIS payment already bought its term? Asked of the reference, not of
    // the branch: "the row says ACTIVE" used to stand in for "already done",
    // and that swallowed real money — a term that ran out in the afternoon is
    // still stored ACTIVE until the midnight pass, so an owner who paid in
    // between was charged and given nothing.
    const branchRows =
      (await this.tenantSubscriptionsRepository.find({
        where: { tenantId: workspace.tenant.id, branchId },
      })) ?? [];
    const knownRows = branchSubscription
      ? [branchSubscription, ...branchRows]
      : branchRows;
    if (isActivationReferenceApplied(referenceId, knownRows)) {
      return branchSubscription ?? null;
    }
    // An open-ended active row has no end to extend, and nothing could have
    // been charged against it.
    if (
      branchSubscription?.status === TenantSubscriptionStatus.ACTIVE &&
      !branchSubscription.endsAt
    ) {
      return branchSubscription;
    }

    // Resolve the subscription period: explicit caller > pendingActivation >
    // the period stamped on the reference id > default. The reference suffix is
    // the safety net for a branch with NO subscription row at all — there,
    // recordPendingPeriodOnSubscription has nothing to write to, and falling
    // back to MONTHLY grants a month for a year that was already charged.
    const pendingMeta = reference?.metadata?.pendingActivation as
      | { period?: string; referenceId?: string }
      | undefined;
    const resolvedPeriod: PosBranchPaymentPeriod =
      explicitPeriod ??
      (findPosBranchPaymentOption(pendingMeta?.period)?.period ||
        findPosBranchPaymentOption(parseActivationReferencePeriod(referenceId))
          ?.period ||
        DEFAULT_POS_BRANCH_PERIOD);
    // Priced for this branch (format, discount). Where a claim was verified,
    // the amount on it is what was actually paid and is what the term records
    // — a discount changed between paying and approval must not rewrite it.
    const pricedOption = priceOptionForBranch(
      findPosBranchPaymentOption(resolvedPeriod) ??
        requirePosBranchSubscriptionOption(DEFAULT_POS_BRANCH_PERIOD),
      workspace.branch ?? (await this.loadPricingProfile(branchId)),
    );
    const claimedAmount = Number(paymentClaim?.amount);
    const option: PosBranchPaymentOption = {
      ...pricedOption,
      amount:
        Number.isFinite(claimedAmount) && claimedAmount >= 0
          ? claimedAmount
          : pricedOption.amount,
    };
    const isStarter = isPosBranchStarterOption(option);
    const billingInterval = isStarter
      ? TenantBillingInterval.CUSTOM
      : option.period === 'ONE_YEAR'
        ? TenantBillingInterval.ONE_YEAR
        : TenantBillingInterval.MONTHLY;

    // A branch still on its free period keeps every free day it was given: the
    // term paid for now begins the moment the free period ends. It used to
    // begin at once and give the remaining free days up, which made sense when
    // months of free time were left — but it also meant nobody had any reason
    // to pay before the deadline, so every free branch would have hit the
    // paywall, and the admin's verification queue, on the same night.
    const convertedFromLiveTrial = isLivePosSelfServeTrial(
      branchSubscription,
      now.getTime(),
    );
    const trialWouldHaveEndedAt =
      convertedFromLiveTrial && branchSubscription?.endsAt
        ? new Date(branchSubscription.endsAt).toISOString()
        : null;
    // A paid term that is still running is renewed from its END, so paying a
    // week early costs the owner nothing. Anything else starts today.
    // A term in its grace days is renewed from its end too: grace keeps the
    // tills open, it is not free time.
    const graceDays = getPosPaidGraceDays();
    const renewsLiveTerm = continuesFromTermEnd(
      branchSubscription,
      now.getTime(),
      graceDays,
    );
    const termStartsAt =
      convertedFromLiveTrial && branchSubscription?.endsAt
        ? new Date(branchSubscription.endsAt)
        : resolveNextTermStart(branchSubscription, now, graceDays);
    // A row that already records a settled term is history — the next term gets
    // a row of its own, so every payment keeps the period it bought. So does a
    // free period that is still running: its row has to stay as it is until the
    // free days are used up. A lapsed free period or a never-paid row is
    // converted where it stands.
    const writesNewRow =
      recordsSettledTerm(branchSubscription) || convertedFromLiveTrial;
    const nextSubscription =
      branchSubscription && !writesNewRow
        ? branchSubscription
        : this.tenantSubscriptionsRepository.create({
            tenantId: workspace.tenant.id,
            branchId,
          });

    nextSubscription.tenantId = workspace.tenant.id;
    nextSubscription.branchId = branchId;
    nextSubscription.planCode = option.planCode;
    nextSubscription.status = TenantSubscriptionStatus.ACTIVE;
    nextSubscription.billingInterval = billingInterval;
    // The trial is priced in days, not months: no monthly rate, and CUSTOM with
    // no period length keeps it out of the run-rate figures.
    nextSubscription.amount = isPosBranchStarterOption(option)
      ? option.amount
      : Math.round((option.amount / option.months) * 100) / 100;
    nextSubscription.amountTotal = option.amount;
    nextSubscription.periodMonths = monthsOfPaymentOption(option);
    nextSubscription.currency = option.currency;
    nextSubscription.startsAt = termStartsAt;
    // Calendar months: a month bought on the 5th runs to the 5th, and a year is
    // a year — not 30-day blocks, which sold 360 days as "1 year".
    nextSubscription.endsAt = resolvePaymentOptionEnd(
      option,
      termStartsAt,
      addCalendarMonths,
    );
    // Every term is paid by hand, so nothing renews by itself. Saying
    // otherwise told owners they were covered when they were not.
    nextSubscription.autoRenew = false;
    nextSubscription.metadata = {
      ...(writesNewRow ? {} : branchSubscription?.metadata || {}),
      lastActivationReferenceId: referenceId,
      appliedActivationReferences: [
        ...collectAppliedActivationReferences(knownRows),
        referenceId,
      ].slice(-50),
      ...(writesNewRow
        ? {
            renewsSubscriptionId: branchSubscription?.id ?? null,
            previousEndsAt: branchSubscription?.endsAt
              ? new Date(branchSubscription.endsAt).toISOString()
              : null,
            chainsFromPreviousEnd: renewsLiveTerm || convertedFromLiveTrial,
          }
        : {}),
      lastActivationPaymentMethod: paymentClaim?.channel ?? 'TRANSFER',
      lastActivatedAt: now.toISOString(),
      posWorkspacePlanCode: option.planCode,
      subscriptionPeriod: option.period,
      periodMonths: monthsOfPaymentOption(option),
      amountTotal: option.amount,
      branchId,
      pendingActivation: undefined,
      // Conversion overwrites planCode, so the row itself stops answering "did
      // this start life on the free trial?". These two keep that answerable,
      // and record the free time the owner chose to end early.
      ...(convertedFromLiveTrial
        ? {
            convertedFromTrialAt: now.toISOString(),
            trialWouldHaveEndedAt,
          }
        : {}),
    };

    const saved =
      await this.tenantSubscriptionsRepository.save(nextSubscription);

    if (writesNewRow && branchSubscription?.metadata?.pendingActivation) {
      // The pending marker sat on the old row; it is spent.
      branchSubscription.metadata = {
        ...branchSubscription.metadata,
        pendingActivation: undefined,
      };
      await this.tenantSubscriptionsRepository.save(branchSubscription);
    }

    // The owner gets the receipt by email the moment the payment is confirmed.
    void this.emailSubscriptionReceipt({
      referenceId,
      subscription: saved,
      option,
      branchId,
      branchName: workspace.branch?.name || `Branch #${branchId}`,
      ownerUserId:
        workspace.branch?.ownerId ?? workspace.tenant.ownerUserId ?? null,
    });

    // Resolve the referral code: explicit caller > pendingActivation metadata.
    const pendingReferralCode =
      typeof (pendingMeta as any)?.referralCode === 'string'
        ? ((pendingMeta as any).referralCode as string)
        : null;
    const resolvedReferralCode =
      (typeof explicitReferralCode === 'string' && explicitReferralCode.trim()
        ? explicitReferralCode.trim().toUpperCase()
        : null) ||
      (pendingReferralCode ? pendingReferralCode.trim().toUpperCase() : null);

    if (resolvedReferralCode) {
      void (async () => {
        try {
          const partner =
            await this.equityPartnerService.findActivePartnerByReferralCode(
              resolvedReferralCode,
            );
          if (partner) {
            await this.equityPartnerService.recordReferralFromActivation(
              partner.id,
              branchId,
              workspace.tenant.id,
            );
          }
        } catch (err: any) {
          this.logger.warn(
            `Equity referral link failed for branch ${branchId}: ${err?.message}`,
          );
        }
      })();
    }

    // The trial fee is not shared: a referring partner earns on the first full
    // term, which is paid at the full price.
    if (isStarter) return saved;

    // Generate equity payouts proportional to the full subscription period.
    const periodStart = saved.startsAt ?? now;
    const periodEnd =
      saved.endsAt ?? addCalendarMonths(periodStart, option.months);
    void this.equityPartnerService
      .createMonthlyPayoutsForBranch(
        branchId,
        periodStart,
        periodEnd,
        option.amount,
        option.currency,
      )
      .catch((err: any) =>
        this.logger.warn(
          `Equity payout creation failed for branch ${branchId}: ${err?.message}`,
        ),
      );

    return saved;
  }

  /** Non-fatal: a mail hiccup must never undo or delay a paid term. */
  private async emailSubscriptionReceipt(input: {
    referenceId: string;
    subscription: TenantSubscription;
    option: PosBranchPaymentOption;
    branchId: number;
    branchName: string;
    ownerUserId: number | null;
  }): Promise<void> {
    try {
      if (!input.ownerUserId) return;
      const [owner, claim] = await Promise.all([
        this.usersRepository.findOne({ where: { id: input.ownerUserId } }),
        this.paymentClaims.findByReference(input.referenceId),
      ]);
      if (!owner?.email || !claim) return;
      const receiptNumber = `RCT-M${String(claim.id).padStart(6, '0')}`;
      const html = renderSubscriptionReceiptHtml(
        { id: input.branchId, name: input.branchName },
        {
          id: claim.id,
          referenceId: input.referenceId,
          state: 'PAID',
          amount: Number(claim.amount ?? input.option.amount),
          currency: claim.currency || input.option.currency,
          periodMonths: monthsOfPaymentOption(input.option),
          planLabel: isPosBranchStarterOption(input.option)
            ? `POS branch — ${input.option.label}`
            : null,
          termStartsAt: input.subscription.startsAt,
          termEndsAt: input.subscription.endsAt ?? null,
          receiptNumber,
          method: claim.channel,
          payerAccount: claim.payerName || null,
          transactionId: claim.payerReference,
          issuerTransactionId: null,
          createdAt: claim.createdAt,
          paidAt: new Date(),
        },
      );
      await this.emailService.sendSubscriptionReceiptEmail({
        to: owner.email,
        branchName: input.branchName,
        receiptNumber,
        amount: Number(claim.amount ?? input.option.amount),
        currency: claim.currency || input.option.currency,
        coveredUntil: input.subscription.endsAt ?? null,
        html,
      });
    } catch (err: any) {
      this.logger.warn(
        `Subscription receipt email failed for ${input.referenceId}: ${err?.message}`,
      );
    }
  }

  isPosWorkspaceActivationReference(referenceId: string | null | undefined) {
    return String(referenceId || '').startsWith(
      `${POS_WORKSPACE_REFERENCE_PREFIX}-`,
    );
  }

  isBranchCreationPaymentReference(referenceId: string | null | undefined) {
    return String(referenceId || '').startsWith(
      `${BRANCH_CREATE_REFERENCE_PREFIX}-`,
    );
  }

  async startAdditionalBranchCreationPayment(
    user: { id: number; roles?: string[]; email?: string | null },
    dto: {
      branchName: string;
      serviceFormat: string;
      city?: string;
      country?: string;
      address?: string;
      defaultCurrency?: string;
      phone?: string;
      tinNumber?: string;
      referralCode?: string;
      ownerEmail?: string;
      subscriptionPeriod?: string;
    } & PaymentProof,
  ) {
    // Resolve the user's tenant via their branch assignments
    const assignments = await this.branchStaffAssignmentsRepository.find({
      where: { userId: user.id, isActive: true },
    });
    if (!assignments.length) {
      throw new ForbiddenException(
        'No active branch assignments found. Create a first branch before adding more.',
      );
    }
    const branchIds = assignments.map((a) => a.branchId);
    const existingBranches = await this.branchesRepository.find({
      where: { id: In(branchIds) },
      select: ['id', 'retailTenantId'],
    });
    const tenantId = existingBranches.find(
      (b) => b.retailTenantId,
    )?.retailTenantId;
    if (!tenantId) {
      throw new ForbiddenException(
        'No retail tenant found. Create a first branch before adding more.',
      );
    }

    // Verify the tenant has an active or trial subscription.
    // Deliberately TENANT-WIDE, unlike the per-branch lookups elsewhere: the
    // question here is "does this tenant pay for anything yet", not "what
    // governs branch X". Do not branch-scope this.
    const subscription = await this.tenantSubscriptionsRepository.findOne({
      where: { tenantId },
      order: { createdAt: 'DESC' },
    });
    const activeStatuses = new Set([
      TenantSubscriptionStatus.ACTIVE,
      TenantSubscriptionStatus.TRIAL,
    ]);
    if (!subscription || !activeStatuses.has(subscription.status)) {
      throw new ForbiddenException(
        'An active or trial subscription is required before adding another branch. Activate your first branch first.',
      );
    }

    // The pending branch is held in ONE slot on the tenant's subscription, so a
    // second request while the first is still being verified would overwrite
    // it. Refused here, before anything is written.
    await this.paymentClaims.assertProofAcceptable(dto, {
      kind: 'POS_BRANCH_CREATE',
      tenantId,
      userId: user.id,
    });

    const branchName = dto.branchName.trim();
    const referenceId = `${BRANCH_CREATE_REFERENCE_PREFIX}-${tenantId}-${user.id}-${Date.now()}`;

    // Resolve the billing period the caller chose (Monthly or 1-year −10%),
    // defaulting to the monthly plan when omitted. The period is persisted in
    // the pending metadata so completion charges/pays out the matching amount.
    // A branch that does not exist yet has no discount; its format sets the rate.
    const additionalBranchOption: PosBranchPaymentOption = priceOptionForBranch(
      findPosBranchPaymentOption(dto.subscriptionPeriod) ??
        requirePosBranchSubscriptionOption(DEFAULT_POS_BRANCH_PERIOD),
      { serviceFormat: dto.serviceFormat },
    );
    if (isPosBranchStarterOption(additionalBranchOption)) {
      // A branch that does not exist yet: only the workspace rule applies.
      await this.assertStarterEligible(tenantId, null);
    }

    // Store pending creation params in subscription metadata
    subscription.metadata = {
      ...(subscription.metadata ?? {}),
      pendingBranchCreation: {
        referenceId,
        branchName,
        serviceFormat: dto.serviceFormat,
        city: dto.city ?? null,
        country: dto.country ?? null,
        address: dto.address ?? null,
        defaultCurrency: dto.defaultCurrency ?? 'ETB',
        phone: dto.phone?.trim() ?? null,
        tinNumber: dto.tinNumber?.trim() ?? null,
        referralCode: dto.referralCode?.trim().toUpperCase() ?? null,
        userEmail: user.email?.trim() ?? null,
        ownerEmail: dto.ownerEmail?.trim().toLowerCase() ?? null,
        period: additionalBranchOption.period,
        createdBranchId: null,
      },
    };
    await this.tenantSubscriptionsRepository.save(subscription);

    const claim = await this.paymentClaims.submit({
      referenceId,
      kind: 'POS_BRANCH_CREATE',
      userId: user.id,
      tenantId,
      subjectName: branchName,
      period: additionalBranchOption.period,
      periodMonths: monthsOfPaymentOption(additionalBranchOption),
      amount: additionalBranchOption.amount,
      currency: additionalBranchOption.currency,
      channel: dto.channel,
      payerReference: dto.payerReference,
      payerName: dto.payerName,
      receiptUrl: dto.receiptUrl,
    });
    const submitted = this.paymentClaims.describeForCustomer(claim);

    return {
      ...submitted,
      // `status` stays PENDING for the screens that poll it; the branch is
      // created when an admin has verified the payment.
      status: 'PENDING' as const,
      branchId: null,
      checkoutUrl: null,
      receiveCode: null,
      providerMessage: `Payment submitted. "${branchName}" will be created as soon as the payment is verified — you will be notified.`,
    };
  }

  /**
   * Add a branch without paying for it first.
   *
   * The paid route above creates nothing until an admin has verified a
   * transfer, so an owner could not so much as name a second branch without
   * buying it. This creates the branch at once, with no subscription row: it
   * reports PAYMENT_REQUIRED, which opens it for setup with its trading locked
   * (pos-unpaid-setup.policy.ts), and it is paid for from Branch billing like
   * a first branch — 14-day trial included, since it has never subscribed.
   *
   * Three refusals, each closing a way this could give a branch away:
   *  - setup access switched off: there would be no way into the branch;
   *  - a tenant still on a legacy WORKSPACE-WIDE subscription row: a branch
   *    with no row of its own rides that row, so it would open fully paid;
   *  - a branch already waiting on its first payment: one at a time, or an
   *    owner could collect unpaid branches without end.
   */
  async createAdditionalBranchForSetup(
    user: { id: number; roles?: string[] },
    dto: {
      branchName: string;
      serviceFormat: string;
      city?: string;
      country?: string;
      address?: string;
      phone?: string;
      tinNumber?: string;
    },
  ) {
    if (!isUnpaidSetupAccessEnabled()) {
      throw new ForbiddenException(
        'A new branch is created once its payment has been verified.',
      );
    }

    const assignments = await this.branchStaffAssignmentsRepository.find({
      where: { userId: user.id, isActive: true },
    });
    const managed = assignments.filter(
      (assignment) => assignment.role === BranchStaffRole.MANAGER,
    );
    if (!managed.length) {
      throw new ForbiddenException(
        'Only a branch owner or manager can add a branch to this workspace.',
      );
    }
    const existingBranches = await this.branchesRepository.find({
      where: { id: In(managed.map((assignment) => assignment.branchId)) },
      select: ['id', 'retailTenantId'],
    });
    const tenantId = existingBranches.find(
      (branch) => branch.retailTenantId,
    )?.retailTenantId;
    if (!tenantId) {
      throw new ForbiddenException(
        'No retail tenant found. Create a first branch before adding more.',
      );
    }

    const legacyTenantWideRow =
      await this.tenantSubscriptionsRepository.findOne({
        where: { tenantId, branchId: IsNull() },
      });
    if (legacyTenantWideRow) {
      throw new ConflictException(
        'This workspace adds a branch by paying for it first. Choose a period and submit the payment.',
      );
    }

    const tenantBranches = await this.branchesRepository.find({
      where: { retailTenantId: tenantId },
      select: ['id', 'name'],
    });
    const statusByBranchId =
      await this.retailEntitlementsService.getBranchWorkspaceStatusMany(
        tenantBranches.map((branch) => branch.id),
      );
    const waiting = tenantBranches.find(
      (branch) =>
        statusByBranchId.get(branch.id)?.workspaceStatus === 'PAYMENT_REQUIRED',
    );
    if (waiting) {
      throw new ConflictException(
        `"${waiting.name}" is still waiting for its first payment. Pay for it from Branch billing before adding another branch.`,
      );
    }

    const branchName = dto.branchName.trim();
    const code = await this.generateBranchCode(
      this.branchesRepository,
      branchName,
    );
    const savedBranch = await this.branchesRepository.save(
      this.branchesRepository.create({
        name: branchName,
        code,
        serviceFormat: dto.serviceFormat ?? 'RETAIL',
        ownerId: user.id,
        retailTenantId: tenantId,
        address: dto.address?.trim() || null,
        city: dto.city?.trim() || null,
        country: dto.country?.trim() || null,
        phone: dto.phone?.trim() || null,
        tinNumber: dto.tinNumber?.trim() || null,
        // Every new branch starts untaxed; the owner turns it on in Seller HQ.
        taxEnabled: false,
        isActive: true,
      }),
    );

    await this.branchStaffAssignmentsRepository.save(
      this.branchStaffAssignmentsRepository.create({
        branchId: savedBranch.id,
        userId: user.id,
        role: BranchStaffRole.MANAGER,
        permissions: [],
        isActive: true,
      }),
    );

    this.logger.log(
      `Branch ${savedBranch.id} "${savedBranch.name}" created for setup (unpaid) by user ${user.id}`,
    );

    return {
      status: 'CREATED' as const,
      branchId: savedBranch.id,
      branchName: savedBranch.name,
      branchCode: savedBranch.code ?? null,
      workspaceStatus: 'PAYMENT_REQUIRED' as const,
      salesLocked: true,
      providerMessage: `"${savedBranch.name}" is created. Set it up now — pay from Branch billing when it is ready to sell.`,
    };
  }

  /**
   * Where a new-branch payment stands, for the screen that submitted it. Reads
   * only: a branch is created by an admin approving the claim, never by the
   * customer asking whether it has been.
   */
  async getBranchCreationPaymentStatus(
    user: { id: number },
    referenceId: string,
  ): Promise<{
    status: 'PENDING' | 'CREATED' | 'REJECTED';
    branchId: number | null;
    reason?: string | null;
  }> {
    const claim = await this.paymentClaims.findByReference(
      String(referenceId || '').trim(),
    );
    if (!claim || claim.userId !== user.id) {
      throw new NotFoundException('Payment not found.');
    }
    if (claim.status === 'REJECTED') {
      return { status: 'REJECTED', branchId: null, reason: claim.reviewNote };
    }
    if (claim.status !== 'APPROVED') {
      return { status: 'PENDING', branchId: null };
    }
    const created = await this.completeBranchCreationPayment(claim.referenceId);
    return created.branchId
      ? { status: 'CREATED', branchId: created.branchId }
      : { status: 'PENDING', branchId: null };
  }

  async completeBranchCreationPayment(
    referenceId: string,
  ): Promise<{ branchId: number; created: boolean }> {
    const parsed = this.parseBranchCreationReference(referenceId);
    if (!parsed) {
      this.logger.warn(
        `Cannot parse branch creation reference: ${referenceId}`,
      );
      return { branchId: 0, created: false };
    }
    const { tenantId, userId } = parsed;

    // Deliberately TENANT-WIDE: `pendingBranchCreation` is a tenant-level
    // handshake (the branch does not exist yet, so it cannot be branch-scoped),
    // and its writer uses the same tenant-latest row. Do not branch-scope this.
    const subscription = await this.tenantSubscriptionsRepository.findOne({
      where: { tenantId },
      order: { createdAt: 'DESC' },
    });
    const pending = subscription?.metadata?.pendingBranchCreation as
      | {
          referenceId?: string;
          branchName: string;
          serviceFormat: string;
          city?: string | null;
          country?: string | null;
          address?: string | null;
          userEmail?: string | null;
          ownerEmail?: string | null;
          period?: string | null;
          createdBranchId?: number | null;
        }
      | undefined;

    // The pending slot must be THIS payment's. Without the check, completing
    // any reference for the tenant created whatever branch happened to be
    // pending.
    if (pending?.referenceId && pending.referenceId !== referenceId) {
      this.logger.warn(
        `Branch creation reference ${referenceId} does not match the pending one (${pending.referenceId}).`,
      );
      return { branchId: 0, created: false };
    }

    if (!pending?.branchName) {
      this.logger.warn(
        `No pending branch creation data for reference ${referenceId}`,
      );
      return { branchId: 0, created: false };
    }

    // Idempotency: already created
    if (pending.createdBranchId) {
      return { branchId: pending.createdBranchId, created: false };
    }

    // Resolve the billing period chosen at initiation (persisted in metadata)
    // so the equity-partner payout amount / description match what was charged.
    const additionalBranchOption: PosBranchPaymentOption = priceOptionForBranch(
      findPosBranchPaymentOption(pending.period) ??
        requirePosBranchSubscriptionOption(DEFAULT_POS_BRANCH_PERIOD),
      { serviceFormat: pending.serviceFormat },
    );

    const code = await this.generateBranchCode(
      this.branchesRepository,
      pending.branchName,
    );

    // Resolve actual branch owner (may differ from the payment initiator)
    let ownerUserId = userId;
    const pendingOwnerEmail = pending.ownerEmail?.trim().toLowerCase();
    if (
      pendingOwnerEmail &&
      pendingOwnerEmail !== pending.userEmail?.trim().toLowerCase()
    ) {
      const targetOwner = await this.usersRepository.findOne({
        where: { email: pendingOwnerEmail },
        select: ['id'],
      });
      if (targetOwner) {
        ownerUserId = targetOwner.id;
      }
    }

    const branch = this.branchesRepository.create({
      name: pending.branchName,
      code,
      serviceFormat: pending.serviceFormat ?? 'RETAIL',
      ownerId: ownerUserId,
      retailTenantId: tenantId,
      address: pending.address ?? null,
      city: pending.city ?? null,
      country: pending.country ?? null,
      phone: (pending as any).phone ?? null,
      tinNumber: (pending as any).tinNumber ?? null,
      // Every new branch starts untaxed, in every format; a TIN does not
      // switch VAT on. The owner turns it on in Seller HQ.
      taxEnabled: false,
      isActive: true,
    });
    const savedBranch = await this.branchesRepository.save(branch);

    await this.branchStaffAssignmentsRepository.save(
      this.branchStaffAssignmentsRepository.create({
        branchId: savedBranch.id,
        userId: ownerUserId,
        role: BranchStaffRole.MANAGER,
        permissions: [],
        isActive: true,
      }),
    );

    // If creator differs from owner, also keep creator as MANAGER
    if (ownerUserId !== userId) {
      await this.branchStaffAssignmentsRepository.save(
        this.branchStaffAssignmentsRepository.create({
          branchId: savedBranch.id,
          userId,
          role: BranchStaffRole.MANAGER,
          permissions: [],
          isActive: true,
        }),
      );
    }

    // The term that was paid for belongs to THIS branch. It used to be written
    // nowhere: the new branch was left to whatever tenant-wide row existed — or,
    // for a workspace with only per-branch rows, to nothing at all, so a branch
    // paid for in full opened asking to be paid for again.
    const termStartsAt = new Date();
    const startsOnTrial = isPosBranchStarterOption(additionalBranchOption);
    await this.tenantSubscriptionsRepository.save(
      this.tenantSubscriptionsRepository.create({
        tenantId,
        branchId: savedBranch.id,
        planCode: additionalBranchOption.planCode,
        status: TenantSubscriptionStatus.ACTIVE,
        billingInterval: startsOnTrial
          ? TenantBillingInterval.CUSTOM
          : additionalBranchOption.period === 'ONE_YEAR'
            ? TenantBillingInterval.ONE_YEAR
            : TenantBillingInterval.MONTHLY,
        amount: isPosBranchStarterOption(additionalBranchOption)
          ? additionalBranchOption.amount
          : Math.round(
              (additionalBranchOption.amount / additionalBranchOption.months) *
                100,
            ) / 100,
        amountTotal: additionalBranchOption.amount,
        periodMonths: monthsOfPaymentOption(additionalBranchOption),
        currency: additionalBranchOption.currency,
        startsAt: termStartsAt,
        endsAt: resolvePaymentOptionEnd(
          additionalBranchOption,
          termStartsAt,
          addCalendarMonths,
        ),
        autoRenew: false,
        metadata: {
          lastActivationReferenceId: referenceId,
          appliedActivationReferences: [referenceId],
          lastActivatedAt: termStartsAt.toISOString(),
          posWorkspacePlanCode: additionalBranchOption.planCode,
          subscriptionPeriod: additionalBranchOption.period,
          branchId: savedBranch.id,
          createdWithBranch: true,
        },
      }),
    );

    // Record the created branch ID for idempotency
    if (subscription) {
      subscription.metadata = {
        ...(subscription.metadata ?? {}),
        pendingBranchCreation: {
          ...pending,
          createdBranchId: savedBranch.id,
          createdAt: new Date().toISOString(),
        },
      };
      await this.tenantSubscriptionsRepository.save(subscription);
    }

    this.logger.log(
      `Branch ${savedBranch.id} "${savedBranch.name}" created via verified payment ref ${referenceId}`,
    );

    // Link equity partner and generate first-month payout if a referral code was used
    const referralCode = (pending as any).referralCode as
      | string
      | null
      | undefined;
    if (referralCode) {
      void (async () => {
        try {
          const partner =
            await this.equityPartnerService.findActivePartnerByReferralCode(
              referralCode,
            );
          if (partner) {
            await this.equityPartnerService.createAssignment(
              partner.id,
              savedBranch.id,
              tenantId,
            );
            // The trial fee is not shared; the partner earns on the first full term.
            if (startsOnTrial) return;
            const now = termStartsAt;
            const periodEnd = resolvePaymentOptionEnd(
              additionalBranchOption,
              termStartsAt,
              addCalendarMonths,
            );
            await this.equityPartnerService.createMonthlyPayoutsForBranch(
              savedBranch.id,
              now,
              periodEnd,
              additionalBranchOption.amount,
              POS_WORKSPACE_CURRENCY,
            );
          }
        } catch (err: any) {
          this.logger.warn(
            `Equity partner link failed for branch ${savedBranch.id}: ${err?.message}`,
          );
        }
      })();
    }

    // Send payment confirmation emails — non-fatal
    const tenantEmail = pending.userEmail ?? null;
    const branchOwnerEmail = pendingOwnerEmail ?? tenantEmail;
    const paidAt = new Date();
    const notifyParams = {
      tenantEmail: tenantEmail ?? `Tenant #${tenantId}`,
      branchName: savedBranch.name,
      amount: additionalBranchOption.amount,
      currency: POS_WORKSPACE_CURRENCY,
      referenceId,
      branchId: savedBranch.id,
      paidAt,
    };
    if (tenantEmail) {
      void this.emailService
        .sendPosBranchCreatedEmail({
          ...notifyParams,
          to: tenantEmail,
          isAdmin: false,
        })
        .catch((err: any) =>
          this.logger.warn(
            `Branch created email to tenant failed: ${err?.message}`,
          ),
        );
    }
    // If the branch owner is different from the payment initiator, notify them too
    if (branchOwnerEmail && branchOwnerEmail !== tenantEmail) {
      void this.emailService
        .sendBranchActivationPaymentEmail({
          to: branchOwnerEmail,
          ownerEmail: branchOwnerEmail,
          branchName: savedBranch.name,
          branchId: savedBranch.id,
          amount: additionalBranchOption.amount,
          currency: POS_WORKSPACE_CURRENCY,
          referenceId,
          paidAt,
        })
        .catch((err: any) =>
          this.logger.warn(
            `Branch activation email to owner failed: ${err?.message}`,
          ),
        );
    }
    void this.emailService
      .sendPosBranchCreatedEmail({
        ...notifyParams,
        to: 'admin@suuqsapp.com',
        isAdmin: true,
      })
      .catch((err: any) =>
        this.logger.warn(
          `Branch created email to admin failed: ${err?.message}`,
        ),
      );

    return { branchId: savedBranch.id, created: true };
  }

  private parseBranchIdFromReference(referenceId: string): number | null {
    const match = String(referenceId || '').match(/^POSACT-(\d+)-/u);
    if (!match?.[1]) {
      return null;
    }

    const branchId = Number.parseInt(match[1], 10);
    return Number.isInteger(branchId) && branchId > 0 ? branchId : null;
  }

  private async getPayableActivationCandidate(
    user: { id: number; roles?: string[] },
    branchId: number,
  ) {
    const candidates =
      await this.branchStaffService.getPosWorkspaceActivationCandidatesForUser(
        user,
      );
    let candidate: PayableActivationTarget | null =
      candidates.find((entry) => entry.branchId === branchId) ?? null;

    if (!candidate) {
      // A branch on a live free trial is OPEN, so it is not an activation
      // candidate — but its owner may convert early rather than wait to be
      // locked out. `canPayNow` on the branch summary is the signal.
      const summaries =
        await this.branchStaffService.getPosBranchSummariesForUser(user);
      const convertibleTrial = summaries.find(
        (entry) => entry.branchId === branchId && entry.canPayNow,
      );
      if (convertibleTrial) {
        candidate = convertibleTrial;
      }

      // A paid branch nearing the end of its term: the owner or a manager may
      // pay for the next one now, and it is added after the days already paid.
      // Without this the only moment a branch could be renewed was AFTER it had
      // locked its tills.
      const renewable = !candidate
        ? summaries.find(
            (entry) =>
              entry.branchId === branchId &&
              (entry.isOwner ||
                entry.isTenantOwner ||
                entry.role === BranchStaffRole.MANAGER) &&
              canRenewEarly(
                {
                  planCode: entry.planCode,
                  status: entry.subscriptionStatus,
                  endsAt: entry.subscriptionEndsAt,
                },
                Date.now(),
                getPosPaidGraceDays(),
              ),
          )
        : null;
      if (renewable) {
        candidate = { ...renewable, canPayNow: true };
      }
    }

    if (!candidate) {
      throw new NotFoundException(
        `Branch ${branchId} is not available for POS activation for this account.`,
      );
    }

    if (
      !candidate.isOwner &&
      !(candidate as { isTenantOwner?: boolean }).isTenantOwner &&
      candidate.role !== BranchStaffRole.MANAGER
    ) {
      throw new ForbiddenException(
        'Only a branch owner or manager can activate POS billing for this workspace.',
      );
    }

    if (!candidate.canPayNow) {
      throw new ForbiddenException(
        `Branch ${branchId} cannot start payment while workspace status is ${candidate.workspaceStatus}.`,
      );
    }

    if (!candidate.retailTenantId) {
      throw new ForbiddenException(
        `Branch ${branchId} is not linked to a retail tenant for POS activation.`,
      );
    }

    const workspace =
      await this.retailEntitlementsService.getBranchWorkspaceStatus(branchId);

    this.assertTenantGovernanceReady(workspace, {
      serviceFormat: candidate.serviceFormat || workspace.branch?.serviceFormat,
    });

    const posEntitlement =
      await this.tenantModuleEntitlementsRepository.findOne({
        where: {
          tenantId: candidate.retailTenantId,
          module: RetailModule.POS_CORE,
        },
      });

    if (!posEntitlement?.enabled) {
      throw new ForbiddenException(
        'POS_CORE entitlement must be enabled before payment can be collected for this branch workspace.',
      );
    }

    return candidate;
  }

  private normalizeServiceFormat(value?: string | null) {
    const normalized = String(value || '')
      .trim()
      .toUpperCase();

    if (!normalized) {
      return null;
    }

    if (
      ![
        'RETAIL',
        'HOTEL',
        'PHARMACY',
        'GROCERY',
        'BAKERY',
        'LAUNDRY',
        'BUTCHERY',
        'GAS_STATION',
        'ELECTRONICS',
        'QSR',
        'CAFETERIA',
        'PROPERTY_RENTAL',
        'BARBER',
        'PRINTING_PRESS',
        'SCHOOL',
        'VEHICLE_REGISTRY',
      ].includes(normalized)
    ) {
      return null;
    }

    return normalized;
  }

  private assertTenantGovernanceReady(
    workspace: {
      branch?: { serviceFormat?: string | null };
      governance?: {
        activationReadiness?: { canActivate?: boolean; blockers?: string[] };
      } | null;
    },
    options: { serviceFormat?: string | null } = {},
  ) {
    if (workspace.governance?.activationReadiness?.canActivate) {
      return;
    }

    const hasServiceFormat = Boolean(
      this.normalizeServiceFormat(
        options.serviceFormat || workspace.branch?.serviceFormat || null,
      ),
    );
    const blockers = (
      workspace.governance?.activationReadiness?.blockers || []
    ).filter(
      (blocker) =>
        !(
          hasServiceFormat &&
          (blocker === PRIMARY_RETAIL_CATEGORY_BLOCKER ||
            blocker === POS_FIT_CATEGORY_BLOCKER)
        ),
    );

    if (blockers.length === 0) {
      return;
    }

    const blockerMessage =
      blockers[0] ||
      'Tenant governance setup is incomplete for POS activation.';

    throw new ForbiddenException(blockerMessage);
  }

  private parseBranchCreationReference(
    referenceId: string,
  ): { tenantId: number; userId: number } | null {
    const match = String(referenceId || '').match(/^POSBRANCH-(\d+)-(\d+)-/u);
    if (!match?.[1] || !match?.[2]) return null;
    const tenantId = Number.parseInt(match[1], 10);
    const userId = Number.parseInt(match[2], 10);
    return Number.isInteger(tenantId) &&
      tenantId > 0 &&
      Number.isInteger(userId) &&
      userId > 0
      ? { tenantId, userId }
      : null;
  }

  private async generateBranchCode(
    repo: Repository<Branch>,
    branchName: string,
  ): Promise<string> {
    const base =
      branchName
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 3)
        .map((token) => token.slice(0, 3))
        .join('')
        .slice(0, 9) || 'BRANCH';
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const suffix = `${Date.now()}`.slice(-6);
      const code = `${base}-${suffix}${attempt ? `-${attempt}` : ''}`.slice(
        0,
        64,
      );
      const existing = await repo.findOne({ where: { code } });
      if (!existing) return code;
    }
    throw new Error('Could not generate a unique branch code.');
  }

  private formatDisplayDate(value: Date) {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(value);
  }
}
