import { formatNotificationEmails } from '../branches/notification-emails';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, In, Repository } from 'typeorm';
import { User, SubscriptionTier } from '../users/entities/user.entity';
import { VendorStaffService } from '../vendor/vendor-staff.service';
import { BranchStaffService } from '../branch-staff/branch-staff.service';
import {
  BranchStaffAssignment,
  BranchStaffRole,
} from '../branch-staff/entities/branch-staff-assignment.entity';
import { Branch } from '../branches/entities/branch.entity';
import { linkBranchToVendorStore } from '../branches/branch-store-link';
import { BranchHomeConfig } from '../branches/entities/branch-home-config.type';
import { BranchInventory } from '../branches/entities/branch-inventory.entity';
import { Order, PaymentStatus } from '../orders/entities/order.entity';
import {
  PurchaseOrder,
  PurchaseOrderStatus,
} from '../purchase-orders/entities/purchase-order.entity';
import {
  PosCheckout,
  PosCheckoutStatus,
} from '../pos-sync/entities/pos-checkout.entity';
import { reconcileRentalRevenueCheckouts } from '../pos-sync/rental-revenue-reconciliation';
import {
  PosSyncJob,
  PosSyncStatus,
} from '../pos-sync/entities/pos-sync-job.entity';
import { RetailTenant } from '../retail/entities/retail-tenant.entity';
import {
  RetailModule,
  TenantModuleEntitlement,
} from '../retail/entities/tenant-module-entitlement.entity';
import {
  assertAllowedSelfServeServiceFormat,
  getPosCoreEntitlement,
  resolveAllowedSelfServeServiceFormats,
  resolveAllowedServiceFormatsForActor,
} from '../retail/self-serve-service-format.policy';
import {
  TenantBillingInterval,
  TenantSubscription,
  TenantSubscriptionStatus,
} from '../retail/entities/tenant-subscription.entity';
import { Product } from '../products/entities/product.entity';
import { PosRegisterSession } from '../pos-sync/entities/pos-register-session.entity';
import { UserRole } from '../auth/roles.enum';
import { BootstrapSellerWorkspaceDto } from './dto/bootstrap-seller-workspace.dto';
import { CreateSellerBranchWorkspaceDto } from './dto/create-seller-branch-workspace.dto';
import {
  SellerPlanCode,
  SellerWorkspaceBranchWorkspaceDto,
  SellerWorkspaceBranchSummaryDto,
  SellerWorkspaceBillingStatusDto,
  SellerWorkspaceChannelStatusDto,
  SellerWorkspaceOnboardingStepDto,
  SellerWorkspaceOverviewResponseDto,
  SellerWorkspacePlanDefinitionDto,
  SellerWorkspacePlansResponseDto,
  SellerWorkspaceProfileResponseDto,
  SellerWorkspacePricingDto,
  SellerWorkspaceRetailContextDto,
  SellerWorkspaceStoreSummaryDto,
  SellerWorkspaceBranchWorkspacesResponseDto,
  SellerWorkspaceSubscriptionSummaryDto,
  SellerWorkspaceStateResponseDto,
  SellerWorkspaceStatusDto,
  SellerWorkspaceUserSummaryDto,
} from './dto/seller-workspace-response.dto';
import { UpdateSellerWorkspaceChannelDto } from './dto/update-seller-workspace-channel.dto';
import { UpdateBranchServiceFormatDto } from './dto/update-branch-service-format.dto';
import { UpdateBranchWorkspaceDto } from './dto/update-branch-workspace.dto';
import { UpdateSellerWorkspaceOnboardingDto } from './dto/update-seller-workspace-onboarding.dto';
import { UpdateSellerWorkspacePlanDto } from './dto/update-seller-workspace-plan.dto';
import {
  SellerWorkspace,
  SellerWorkspaceBillingStatus,
  SellerWorkspaceProgressState,
  SellerWorkspaceStatus,
} from './entities/seller-workspace.entity';
import { EquityPartnerService } from '../retail/equity-partner.service';
import { EmailService } from '../email/email.service';
import { EquityPartnerStatus } from '../retail/entities/equity-partner.entity';
import { BranchCatalogProductLink } from '../retail/entities/branch-catalog-product-link.entity';
import { BranchCatalogVendorLink } from '../retail/entities/branch-catalog-vendor-link.entity';
import { VendorStore } from '../vendor/entities/vendor-store.entity';

const SELLER_PLAN_DEFINITIONS: Record<
  SellerPlanCode,
  Omit<SellerWorkspacePlanDefinitionDto, 'recommended' | 'current'>
> = {
  [SellerPlanCode.STARTER]: {
    code: SellerPlanCode.STARTER,
    label: 'Starter',
    fit: 'Small seller',
    summary:
      'One store or branch, fast onboarding, local checkout, and simple supplier coordination.',
    capabilities: [
      'Single branch POS lane',
      'Local-first checkout and sync outbox',
      'Catalog and stock visibility',
      'Supplier ordering entry point',
    ],
  },
  [SellerPlanCode.GROWTH]: {
    code: SellerPlanCode.GROWTH,
    label: 'Growth',
    fit: 'Medium seller',
    summary:
      'Multi-branch visibility, stronger replenishment control, and tighter consumer and supplier coordination.',
    capabilities: [
      'Multi-branch workspace switching',
      'Branch staff control',
      'Replenishment review and exception handling',
      'Consumer demand plus supplier coordination',
    ],
  },
  [SellerPlanCode.SCALE]: {
    code: SellerPlanCode.SCALE,
    label: 'Scale',
    fit: 'Large seller',
    summary:
      'Network-level execution for larger operators that depend on backend truth and cross-channel orchestration.',
    capabilities: [
      'Network-level operational visibility',
      'Cross-channel reconciliation against backend truth',
      'High-volume sync and checkout oversight',
      'Stronger operating model for multi-team retail',
    ],
  },
};

type SellerWorkspaceSnapshot = {
  user: User;
  workspace: SellerWorkspace;
  stores: SellerWorkspaceStoreSummaryDto[];
  branches: SellerWorkspaceBranchSummaryDto[];
  subscriptions: SellerWorkspaceSubscriptionSummaryDto[];
  primaryRetailContext: SellerWorkspaceRetailContextDto | null;
  channels: SellerWorkspaceChannelStatusDto[];
  onboarding: SellerWorkspaceOnboardingStepDto[];
  currentPlanCode: SellerPlanCode;
  recommendedPlanCode: SellerPlanCode;
  metrics: {
    windowHours: number;
    storeCount: number;
    branchCount: number;
    orderCount: number;
    grossSales: number;
    purchaseOrderCount: number;
    openPurchaseOrderCount: number;
    checkoutCount: number;
    failedCheckoutCount: number;
    syncJobCount: number;
    failedSyncJobCount: number;
    catalogProductCount: number;
    registerSessionCount: number;
  };
};

/**
 * Formats on which an active branch MANAGER holds the whole of Branch Settings,
 * not only the Tax card.
 *
 * HOTEL only, by design: the owner of a hotel is rarely at the desk and the
 * manager runs the property — the standard checkout time, the phone and logo
 * on every guest invoice, the register hours, who gets the close-of-day email.
 * Keeping those owner-only meant the person who needed to change them could
 * not. The service format itself, deletion and ownership transfer are on their
 * own owner-only endpoints and are untouched by this.
 *
 * Mirrored by `managerRunsBranchSettings` in the POS Seller HQ page, which
 * shows the Branch settings button on exactly these formats.
 */
const MANAGER_RUNS_BRANCH_SETTINGS_FORMATS: ReadonlySet<string> = new Set([
  'HOTEL',
]);

@Injectable()
export class SellerWorkspaceService {
  private readonly logger = new Logger(SellerWorkspaceService.name);

  constructor(
    @InjectRepository(User)
    private readonly usersRepository: Repository<User>,
    @InjectRepository(Order)
    private readonly ordersRepository: Repository<Order>,
    @InjectRepository(PurchaseOrder)
    private readonly purchaseOrdersRepository: Repository<PurchaseOrder>,
    @InjectRepository(PosCheckout)
    private readonly posCheckoutsRepository: Repository<PosCheckout>,
    @InjectRepository(PosSyncJob)
    private readonly posSyncJobsRepository: Repository<PosSyncJob>,
    @InjectRepository(RetailTenant)
    private readonly retailTenantsRepository: Repository<RetailTenant>,
    @InjectRepository(TenantModuleEntitlement)
    private readonly tenantModuleEntitlementsRepository: Repository<TenantModuleEntitlement>,
    @InjectRepository(TenantSubscription)
    private readonly tenantSubscriptionsRepository: Repository<TenantSubscription>,
    @InjectRepository(Product)
    private readonly productsRepository: Repository<Product>,
    @InjectRepository(BranchInventory)
    private readonly branchInventoryRepository: Repository<BranchInventory>,
    @InjectRepository(BranchCatalogProductLink)
    private readonly branchCatalogProductLinksRepository: Repository<BranchCatalogProductLink>,
    @InjectRepository(BranchCatalogVendorLink)
    private readonly branchCatalogVendorLinksRepository: Repository<BranchCatalogVendorLink>,
    @InjectRepository(PosRegisterSession)
    private readonly posRegisterSessionsRepository: Repository<PosRegisterSession>,
    @InjectRepository(SellerWorkspace)
    private readonly sellerWorkspacesRepository: Repository<SellerWorkspace>,
    private readonly vendorStaffService: VendorStaffService,
    private readonly branchStaffService: BranchStaffService,
    private readonly equityPartnerService: EquityPartnerService,
    private readonly emailService: EmailService,
    @InjectRepository(Branch)
    private readonly branchesRepository: Repository<Branch>,
    @InjectRepository(BranchStaffAssignment)
    private readonly branchStaffAssignmentsRepository: Repository<BranchStaffAssignment>,
    @InjectRepository(VendorStore)
    private readonly vendorStoresRepository: Repository<VendorStore>,
  ) {}

  /** Return ownerUserIds for all workspaces with the given billingStatus. */
  async findUserIdsByBillingStatus(billingStatus: string): Promise<number[]> {
    const rows = await this.sellerWorkspacesRepository.find({
      where: { billingStatus: billingStatus as any },
      select: ['ownerUserId'],
    });
    return rows.map((r) => r.ownerUserId);
  }

  async bootstrapWorkspace(
    userId: number,
    dto: BootstrapSellerWorkspaceDto,
  ): Promise<SellerWorkspaceStateResponseDto> {
    const access = await this.resolveAccess(userId);
    const workspace = await this.ensureWorkspaceForAccess(
      access.user,
      access,
      dto,
    );
    return this.serializeWorkspace(workspace);
  }

  async getProfile(
    userId: number,
    windowHours = 24,
  ): Promise<SellerWorkspaceProfileResponseDto> {
    const snapshot = await this.buildSnapshot(userId, windowHours);

    return {
      workspace: this.serializeWorkspace(snapshot.workspace),
      user: this.serializeUser(snapshot.user),
      stores: snapshot.stores,
      branches: snapshot.branches,
      subscriptions: snapshot.subscriptions,
      currentPlanCode: snapshot.currentPlanCode,
      recommendedPlanCode: snapshot.recommendedPlanCode,
      channels: snapshot.channels,
      onboarding: snapshot.onboarding,
      primaryRetailContext: snapshot.primaryRetailContext,
    };
  }

  async getOverview(
    userId: number,
    windowHours = 24,
  ): Promise<SellerWorkspaceOverviewResponseDto> {
    const snapshot = await this.buildSnapshot(userId, windowHours);

    return {
      workspace: this.serializeWorkspace(snapshot.workspace),
      ...snapshot.metrics,
      currentPlanCode: snapshot.currentPlanCode,
      recommendedPlanCode: snapshot.recommendedPlanCode,
      channels: snapshot.channels,
    };
  }

  async getPlans(
    userId: number,
    windowHours = 24,
  ): Promise<SellerWorkspacePlansResponseDto> {
    const snapshot = await this.buildSnapshot(userId, windowHours);

    return {
      workspace: this.serializeWorkspace(snapshot.workspace),
      currentPlanCode: snapshot.currentPlanCode,
      recommendedPlanCode: snapshot.recommendedPlanCode,
      plans: this.buildPlans(
        snapshot.currentPlanCode,
        snapshot.recommendedPlanCode,
      ),
      subscriptions: snapshot.subscriptions,
      onboarding: snapshot.onboarding,
      primaryRetailContext: snapshot.primaryRetailContext,
    };
  }

  async getBranchWorkspaces(
    userId: number,
  ): Promise<SellerWorkspaceBranchWorkspacesResponseDto> {
    const user = await this.usersRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    const [activeBranches, activationCandidates, callerEquityPartner] =
      await Promise.all([
        this.branchStaffService.getPosBranchSummariesForUser({
          id: user.id,
          roles: user.roles,
        }),
        this.branchStaffService.getPosWorkspaceActivationCandidatesForUser({
          id: user.id,
          roles: user.roles,
        }),
        this.equityPartnerService.getSellerProfile(userId),
      ]);

    const isCallerEquityPartner =
      callerEquityPartner?.status === EquityPartnerStatus.ACTIVE;

    if (!activeBranches.length && !activationCandidates.length) {
      throw new ForbiddenException({
        code: 'SELLER_WORKSPACE_ACCESS_DENIED',
        message:
          'This account is not linked to any seller store or POS workspace.',
      });
    }

    const pricing =
      this.branchStaffService.getPosWorkspacePricing() as SellerWorkspacePricingDto;
    const tenantIds = Array.from(
      new Set(
        [...activeBranches, ...activationCandidates]
          .map((branch) => branch.retailTenantId)
          .filter((tenantId): tenantId is number => Number.isInteger(tenantId)),
      ),
    );
    const allBranchIds = [...activeBranches, ...activationCandidates].map(
      (branch) => branch.branchId,
    );
    const [
      subscriptions,
      tenants,
      rosterSummaries,
      branchInventoryCounts,
      vendorStoresByBranchId,
    ] = await Promise.all([
      this.findRelevantSubscriptions(tenantIds),
      this.findTenantsByIds(tenantIds),
      this.branchStaffService.getBranchRosterSummaries(allBranchIds),
      this.sellerWorkspacesRepository.manager
        .getRepository(BranchInventory)
        .createQueryBuilder('inv')
        .select('inv.branchId', 'branchId')
        .addSelect('COUNT(*)', 'cnt')
        .where('inv.branchId IN (:...branchIds)', { branchIds: allBranchIds })
        .groupBy('inv.branchId')
        .getRawMany<{ branchId: number; cnt: string }>(),
      this.vendorStoresRepository
        .find({ where: { branchId: In(allBranchIds) } })
        .then((stores) => new Map(stores.map((s) => [s.branchId, s]))),
    ]);
    const latestSubscriptionByTenantId = new Map<number, TenantSubscription>();
    const tenantById = new Map(tenants.map((tenant) => [tenant.id, tenant]));
    const rosterByBranchId = new Map(
      rosterSummaries.map((summary) => [summary.branchId, summary]),
    );
    const productCountByBranchId = new Map(
      branchInventoryCounts.map(({ branchId, cnt }) => [
        branchId,
        parseInt(cnt, 10),
      ]),
    );
    // Per-branch first, with the legacy tenant-wide row (branchId null) as the
    // fallback — keying only by tenant let one branch's subscription describe
    // every other branch on the same tenant.
    const latestSubscriptionByBranchId = new Map<number, TenantSubscription>();
    for (const subscription of subscriptions) {
      if (subscription.branchId == null) {
        if (!latestSubscriptionByTenantId.has(subscription.tenantId)) {
          latestSubscriptionByTenantId.set(subscription.tenantId, subscription);
        }
        continue;
      }
      if (!latestSubscriptionByBranchId.has(subscription.branchId)) {
        latestSubscriptionByBranchId.set(subscription.branchId, subscription);
      }
    }
    const resolveSubscription = (
      branchId: number,
      retailTenantId: number | null,
    ) =>
      latestSubscriptionByBranchId.get(branchId) ||
      (retailTenantId
        ? latestSubscriptionByTenantId.get(retailTenantId) || null
        : null);

    const items: SellerWorkspaceBranchWorkspaceDto[] = [
      ...activeBranches.map((branch) => {
        const subscription = resolveSubscription(
          branch.branchId,
          branch.retailTenantId,
        );
        const roster = rosterByBranchId.get(branch.branchId);
        const tenant = branch.retailTenantId
          ? tenantById.get(branch.retailTenantId) || null
          : null;

        return {
          branchId: branch.branchId,
          branchName: branch.branchName,
          branchCode: branch.branchCode,
          serviceFormat: branch.serviceFormat ?? null,
          address: branch.address ?? null,
          city: branch.city ?? null,
          country: branch.country ?? null,
          timezone: branch.timezone ?? null,
          role: branch.role,
          isOwner: branch.isOwner,
          isTenantOwner: branch.isTenantOwner,
          isEquityPartner: isCallerEquityPartner,
          retailTenantId: branch.retailTenantId,
          retailTenantName: branch.retailTenantName,
          workspaceStatus: branch.workspaceStatus,
          // Open for setup, never paid for: the till is shut until it is.
          salesLocked: Boolean(branch.salesLocked),
          // A never-paid branch may have no subscription row at all — it must
          // not be reported ACTIVE by the fallback meant for paid branches.
          subscriptionStatus: branch.salesLocked
            ? (branch.subscriptionStatus ?? TenantSubscriptionStatus.TRIAL)
            : (branch.subscriptionStatus ??
              subscription?.status ??
              TenantSubscriptionStatus.ACTIVE),
          planCode: branch.planCode ?? subscription?.planCode ?? null,
          managerCount: roster?.managerCount ?? 0,
          operatorCount: roster?.operatorCount ?? 0,
          assignedManagers: (roster?.assignedManagers ?? []).map((manager) => ({
            userId: manager.userId,
            email: manager.email,
            displayName: manager.displayName,
            phone: null,
            status: manager.isOwner ? 'ACTIVE' : null,
            lastLoginAt: null,
          })),
          assignedOperators: (roster?.assignedOperators ?? []).map(
            (operator) => ({
              userId: operator.userId,
              email: operator.email,
              displayName: operator.displayName,
              phone: null,
              status: null,
              lastLoginAt: null,
            }),
          ),
          tenantDefaultUserFit: tenant?.onboardingProfile?.userFit ?? null,
          categoryOverrideUserFit: null,
          modules: branch.modules,
          pricing,
          canStartActivation: false,
          canPayNow: Boolean(branch.canPayNow),
          isTrialWorkspace: Boolean(branch.isTrialWorkspace),
          subscriptionEndsAt: branch.subscriptionEndsAt ?? null,
          canOpenNow: branch.canOpenNow,
          joinedAt: branch.joinedAt,
          productCount: productCountByBranchId.get(branch.branchId) ?? 0,
          phone: branch.phone ?? null,
          tinNumber: branch.tinNumber ?? null,
          defaultCategoryId: branch.defaultCategoryId ?? null,
          checkoutPolicyTime: branch.checkoutPolicyTime ?? null,
          registerOpensAt: branch.registerOpensAt ?? null,
          registerClosesAt: branch.registerClosesAt ?? null,
          logoUrl: branch.logoUrl ?? null,
          notificationEmail: branch.notificationEmail ?? null,
          taxEnabled: Boolean(branch.taxEnabled),
          taxRate: Number(branch.taxRate ?? 0.15),
          taxInclusive: Boolean(branch.taxInclusive),
          taxName: branch.taxName ?? null,
          homeConfig: branch.homeConfig ?? null,
          qsrCustomerCopyOnSend: Boolean(branch.qsrCustomerCopyOnSend),
          schoolFeeFree: Boolean(branch.schoolFeeFree),
          schoolMedium: branch.schoolMedium === 'en' ? 'en' : 'so',
          vendorStoreId:
            vendorStoresByBranchId.get(branch.branchId)?.id ?? null,
          consumerStoreName:
            vendorStoresByBranchId.get(branch.branchId)?.storeName ?? null,
          isConsumerVisible:
            vendorStoresByBranchId.get(branch.branchId)?.isConsumerVisible ??
            false,
        };
      }),
      ...activationCandidates.map((candidate) => {
        const roster = rosterByBranchId.get(candidate.branchId);
        const tenant = candidate.retailTenantId
          ? tenantById.get(candidate.retailTenantId) || null
          : null;

        return {
          branchId: candidate.branchId,
          branchName: candidate.branchName,
          branchCode: candidate.branchCode,
          serviceFormat: candidate.serviceFormat ?? null,
          address: candidate.address ?? null,
          city: candidate.city ?? null,
          country: candidate.country ?? null,
          timezone: candidate.timezone ?? null,
          role: candidate.role,
          isOwner: candidate.isOwner,
          isTenantOwner: candidate.isTenantOwner,
          isEquityPartner: isCallerEquityPartner,
          retailTenantId: candidate.retailTenantId,
          retailTenantName: candidate.retailTenantName,
          workspaceStatus: candidate.workspaceStatus,
          subscriptionStatus: candidate.subscriptionStatus,
          planCode: candidate.planCode,
          managerCount: roster?.managerCount ?? 0,
          operatorCount: roster?.operatorCount ?? 0,
          assignedManagers: (roster?.assignedManagers ?? []).map((manager) => ({
            userId: manager.userId,
            email: manager.email,
            displayName: manager.displayName,
            phone: null,
            status: manager.isOwner ? 'ACTIVE' : null,
            lastLoginAt: null,
          })),
          assignedOperators: (roster?.assignedOperators ?? []).map(
            (operator) => ({
              userId: operator.userId,
              email: operator.email,
              displayName: operator.displayName,
              phone: null,
              status: null,
              lastLoginAt: null,
            }),
          ),
          tenantDefaultUserFit: tenant?.onboardingProfile?.userFit ?? null,
          categoryOverrideUserFit: null,
          modules: [],
          pricing: candidate.pricing,
          canStartActivation: candidate.canStartActivation,
          canPayNow: Boolean(candidate.canPayNow),
          isTrialWorkspace: false,
          subscriptionEndsAt: null,
          canOpenNow: candidate.canOpenNow,
          joinedAt: new Date(0),
          productCount: productCountByBranchId.get(candidate.branchId) ?? 0,
          phone: candidate.phone ?? null,
          tinNumber: candidate.tinNumber ?? null,
          defaultCategoryId: candidate.defaultCategoryId ?? null,
          checkoutPolicyTime: candidate.checkoutPolicyTime ?? null,
          registerOpensAt: candidate.registerOpensAt ?? null,
          registerClosesAt: candidate.registerClosesAt ?? null,
          logoUrl: candidate.logoUrl ?? null,
          notificationEmail: candidate.notificationEmail ?? null,
          taxEnabled: Boolean(candidate.taxEnabled),
          taxRate: Number(candidate.taxRate ?? 0.15),
          taxInclusive: Boolean(candidate.taxInclusive),
          taxName: candidate.taxName ?? null,
          homeConfig: candidate.homeConfig ?? null,
          qsrCustomerCopyOnSend: Boolean(candidate.qsrCustomerCopyOnSend),
          schoolFeeFree: Boolean(candidate.schoolFeeFree),
          schoolMedium: candidate.schoolMedium === 'en' ? 'en' : 'so',
          vendorStoreId:
            vendorStoresByBranchId.get(candidate.branchId)?.id ?? null,
          consumerStoreName:
            vendorStoresByBranchId.get(candidate.branchId)?.storeName ?? null,
          isConsumerVisible:
            vendorStoresByBranchId.get(candidate.branchId)?.isConsumerVisible ??
            false,
        };
      }),
    ].sort((left, right) => {
      if (left.canOpenNow !== right.canOpenNow) {
        return left.canOpenNow ? -1 : 1;
      }

      if (left.workspaceStatus !== right.workspaceStatus) {
        return left.workspaceStatus.localeCompare(right.workspaceStatus);
      }

      return left.branchName.localeCompare(right.branchName);
    });

    return { items };
  }

  async createBranchWorkspace(
    userId: number,
    dto: CreateSellerBranchWorkspaceDto,
  ): Promise<SellerWorkspaceBranchWorkspaceDto> {
    const user = await this.usersRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    const [activeBranches, activationCandidates, workspace] = await Promise.all(
      [
        this.branchStaffService.getPosBranchSummariesForUser({
          id: user.id,
          roles: user.roles,
        }),
        this.branchStaffService.getPosWorkspaceActivationCandidatesForUser({
          id: user.id,
          roles: user.roles,
        }),
        this.sellerWorkspacesRepository.findOne({
          where: { ownerUserId: user.id },
        }),
      ],
    );

    let accessItems = [...activeBranches, ...activationCandidates];

    // When all branches have been deleted the user still owns the RetailTenant.
    // Allow them to recreate a branch by synthesising a tenant-owner access entry
    // directly from their owned tenant record.
    if (!accessItems.length) {
      const ownedTenant = await this.retailTenantsRepository.findOne({
        where: { ownerUserId: user.id },
      });

      if (ownedTenant) {
        accessItems = [
          {
            branchId: -1,
            branchName: '',
            branchCode: null,
            serviceFormat: null,
            address: null,
            city: null,
            country: null,
            timezone: null,
            phone: null,
            tinNumber: null,
            role: 'MANAGER' as any,
            permissions: [],
            isOwner: false,
            isTenantOwner: true,
            retailTenantId: ownedTenant.id,
            retailTenantName: ownedTenant.name ?? null,
            modules: [],
            workspaceStatus: 'PAYMENT_REQUIRED' as any,
            subscriptionStatus: null,
            planCode: null,
            canStartActivation: false,
            canPayNow: false,
            isTrialWorkspace: false,
            subscriptionEndsAt: null,
            canOpenNow: false,
          } as any,
        ];
      }
    }

    if (!accessItems.length) {
      throw new ForbiddenException({
        code: 'SELLER_WORKSPACE_ACCESS_DENIED',
        message:
          'This account is not linked to any seller store or POS workspace.',
      });
    }

    const targetTenantId = this.resolveTargetTenantIdForBranchCreation(
      accessItems,
      workspace?.primaryRetailTenantId ?? null,
    );

    if (
      !this.canCreateBranchWorkspaceForTenant(user, accessItems, targetTenantId)
    ) {
      throw new ForbiddenException(
        'Only a tenant owner, branch owner, or approved admin can create another branch.',
      );
    }

    const normalizedBranchName = this.normalizeRequiredString(
      dto.branchName,
      'branchName is required',
    );
    const normalizedCurrency = this.normalizeRequiredString(
      dto.defaultCurrency,
      'defaultCurrency is required',
    ).toUpperCase();
    const posCoreEntitlement =
      await this.tenantModuleEntitlementsRepository.findOne({
        where: {
          tenantId: targetTenantId,
          module: RetailModule.POS_CORE,
        },
      });
    if (
      posCoreEntitlement?.metadata &&
      typeof posCoreEntitlement.metadata === 'object' &&
      typeof (posCoreEntitlement.metadata as any).includedBranches === 'number'
    ) {
      const includedBranches = (posCoreEntitlement.metadata as any)
        .includedBranches as number;
      const tenantBranches = await this.retailTenantsRepository.manager.query(
        `SELECT COUNT(id) FROM branches WHERE "retailTenantId" = $1`,
        [targetTenantId],
      );
      const currentCount = parseInt(tenantBranches[0].count, 10);
      if (currentCount >= includedBranches) {
        const additionalFee =
          (posCoreEntitlement.metadata as any).additionalBranchFee || '1,300';
        const additionalCurrency =
          (posCoreEntitlement.metadata as any).additionalBranchCurrency ||
          'ETB';
        throw new ForbiddenException(
          `Branch limit reached. Please upgrade your plan or pay the additional branch fee of ${additionalFee} ${additionalCurrency}/month to add more branches.`,
        );
      }
    }
    const normalizedServiceFormat = assertAllowedSelfServeServiceFormat(
      dto.serviceFormat,
      'Seller HQ branch creation',
      resolveAllowedSelfServeServiceFormats(
        getPosCoreEntitlement([posCoreEntitlement].filter(Boolean)),
      ),
    );
    const normalizedAddress = this.normalizeOptionalString(dto.address);
    const normalizedCity = this.normalizeOptionalString(dto.city);
    const normalizedCountry = this.normalizeOptionalString(dto.country);

    let createdBranchId: number | null = null;

    await this.sellerWorkspacesRepository.manager.transaction(
      async (manager) => {
        const branchesRepository = manager.getRepository(Branch);
        const assignmentsRepository = manager.getRepository(
          BranchStaffAssignment,
        );
        const tenantsRepository = manager.getRepository(RetailTenant);

        const tenant = await tenantsRepository.findOne({
          where: { id: targetTenantId },
        });
        if (!tenant) {
          throw new NotFoundException(
            `Retail tenant with ID ${targetTenantId} not found`,
          );
        }

        const existingBranches = await branchesRepository.find({
          where: { retailTenantId: targetTenantId },
        });

        if (
          existingBranches.some(
            (branch) =>
              String(branch.name || '')
                .trim()
                .toLowerCase() === normalizedBranchName.toLowerCase(),
          )
        ) {
          throw new ConflictException(
            'A branch with this name or generated code already exists in the tenant.',
          );
        }

        const branch = branchesRepository.create({
          name: normalizedBranchName,
          code: await this.generateUniqueBranchCode(
            branchesRepository,
            normalizedBranchName,
          ),
          serviceFormat: normalizedServiceFormat,
          ownerId: user.id,
          retailTenantId: tenant.id,
          address: normalizedAddress,
          city: normalizedCity,
          country: normalizedCountry,
          phone: dto.phone?.trim() || null,
          tinNumber: dto.tinNumber?.trim() || null,
          // Every new branch starts untaxed, in every format — a TIN typed at
          // signup no longer switches VAT on. The owner turns it on in Seller HQ.
          taxEnabled: false,
          isActive: true,
        });

        // If a different owner email is specified, resolve that user and assign ownership
        const normalizedOwnerEmail = dto.ownerEmail?.trim().toLowerCase();
        let ownerUserId = user.id;
        if (
          normalizedOwnerEmail &&
          normalizedOwnerEmail !== user.email?.toLowerCase()
        ) {
          const usersRepo = manager.getRepository(User);
          const targetOwner = await usersRepo.findOne({
            where: { email: normalizedOwnerEmail },
            select: ['id', 'email'],
          });
          if (!targetOwner) {
            throw new NotFoundException(
              `No user found with email "${normalizedOwnerEmail}" to assign as branch owner.`,
            );
          }
          ownerUserId = targetOwner.id;
          branch.ownerId = ownerUserId;
        }

        const savedBranch = await branchesRepository.save(branch);

        // Assign MANAGER role to the designated owner
        await assignmentsRepository.save(
          assignmentsRepository.create({
            branchId: savedBranch.id,
            userId: ownerUserId,
            role: BranchStaffRole.MANAGER,
            permissions: [],
            isActive: true,
          }),
        );

        // If creator is different from owner, also add them as MANAGER
        if (ownerUserId !== user.id) {
          await assignmentsRepository.save(
            assignmentsRepository.create({
              branchId: savedBranch.id,
              userId: user.id,
              role: BranchStaffRole.MANAGER,
              permissions: [],
              isActive: true,
            }),
          );
        }

        if (!tenant.defaultCurrency && normalizedCurrency) {
          tenant.defaultCurrency = normalizedCurrency;
          await tenantsRepository.save(tenant);
        }

        // Auto-provision a VendorStore linked to this branch so the branch
        // has a consumer-facing store profile from day one.
        const vendorStoresRepo = manager.getRepository(VendorStore);
        const vendorStore = vendorStoresRepo.create({
          ownerUserId: ownerUserId,
          branchId: savedBranch.id,
          storeName: normalizedBranchName,
          isConsumerVisible: true,
          serviceFormat: normalizedServiceFormat ?? null,
        });
        const savedVendorStore = await vendorStoresRepo.save(vendorStore);
        // Both halves of the branch↔store 1:1 go through one writer so the link
        // can never end up one-sided. See branch-store-link.ts.
        await linkBranchToVendorStore(
          manager,
          savedBranch.id,
          savedVendorStore.id,
        );
        savedBranch.vendorStoreId = savedVendorStore.id;

        createdBranchId = savedBranch.id;
      },
    );

    // Link equity partner if a referral code was supplied
    if (dto.referralCode && createdBranchId) {
      const partner =
        await this.equityPartnerService.findActivePartnerByReferralCode(
          dto.referralCode,
        );
      if (partner) {
        await this.equityPartnerService.createAssignment(
          partner.id,
          createdBranchId,
          targetTenantId,
        );
      }
    }

    const refreshed = await this.getBranchWorkspaces(userId);
    const createdWorkspace = refreshed.items.find(
      (item) => item.branchId === createdBranchId,
    );

    if (!createdWorkspace) {
      throw new NotFoundException(
        'Created branch workspace could not be resolved after creation.',
      );
    }

    return createdWorkspace;
  }

  async transferBranchOwnership(
    callerId: number,
    branchId: number,
    newOwnerEmail: string,
    roles: string[] = [],
  ): Promise<{ success: boolean }> {
    // Platform admins (SUPER_ADMIN/ADMIN) may transfer any branch as its owner.
    const isPlatformAdmin =
      Array.isArray(roles) &&
      (roles.includes(UserRole.SUPER_ADMIN) || roles.includes(UserRole.ADMIN));

    // Verify caller is an active equity partner (platform admins bypass).
    if (!isPlatformAdmin) {
      const callerPartner =
        await this.equityPartnerService.getSellerProfile(callerId);
      if (
        !callerPartner ||
        callerPartner.status !== EquityPartnerStatus.ACTIVE
      ) {
        throw new ForbiddenException(
          'Only active equity partners can transfer branch ownership.',
        );
      }
    }

    // Fetch the branch and verify caller owns it (platform admins bypass).
    const branch = await this.branchesRepository.findOne({
      where: { id: branchId },
      select: ['id', 'name', 'ownerId', 'retailTenantId', 'vendorStoreId'],
    });
    if (!branch) {
      throw new NotFoundException(`Branch #${branchId} not found.`);
    }
    if (!isPlatformAdmin && branch.ownerId !== callerId) {
      throw new ForbiddenException(
        'You can only transfer ownership of branches you own.',
      );
    }

    // Find the new owner
    const normalizedEmail = newOwnerEmail.trim().toLowerCase();
    const newOwner = await this.usersRepository.findOne({
      where: { email: normalizedEmail },
      select: ['id', 'email'],
    });
    if (!newOwner) {
      throw new NotFoundException(
        `No user found with email "${normalizedEmail}".`,
      );
    }
    if (newOwner.id === callerId) {
      throw new ForbiddenException('Cannot transfer ownership to yourself.');
    }

    // The branch's products belong to its current owner (branch.ownerId), which
    // can differ from the caller when a platform admin performs the transfer.
    const previousOwnerId = branch.ownerId ?? callerId;

    // Get previous owner email for notification
    const prevOwner = await this.usersRepository.findOne({
      where: { id: previousOwnerId },
      select: ['id', 'email'],
    });
    const prevOwnerEmail = prevOwner?.email ?? `User #${previousOwnerId}`;

    // Transfer ownership: update branch.ownerId
    await this.branchesRepository.update(
      { id: branchId },
      { ownerId: newOwner.id },
    );

    // Transfer the branch's products (and their catalog/inventory data) to the
    // new owner. Products link to a branch through its vendor store, through
    // per-product inventory/catalog links, or through a vendor-catalog link —
    // reassign every such product and PRESERVE the links so the new owner
    // inherits the full catalog (PROPERTY units, HOTEL rooms, RETAIL SKUs)
    // instead of an empty branch.
    await this.transferBranchOwnedProducts(
      branch,
      previousOwnerId,
      newOwner.id,
    );

    // Revoke previous owner's staff assignment on this branch
    const prevOwnerAssignment =
      await this.branchStaffAssignmentsRepository.findOne({
        where: { branchId, userId: previousOwnerId },
      });
    if (prevOwnerAssignment) {
      prevOwnerAssignment.isActive = false;
      await this.branchStaffAssignmentsRepository.save(prevOwnerAssignment);
    }

    // Ensure new owner has a MANAGER assignment
    const existingAssignment =
      await this.branchStaffAssignmentsRepository.findOne({
        where: { branchId, userId: newOwner.id },
      });
    if (existingAssignment) {
      existingAssignment.isActive = true;
      existingAssignment.role = BranchStaffRole.MANAGER;
      await this.branchStaffAssignmentsRepository.save(existingAssignment);
    } else {
      await this.branchStaffAssignmentsRepository.save(
        this.branchStaffAssignmentsRepository.create({
          branchId,
          userId: newOwner.id,
          role: BranchStaffRole.MANAGER,
          permissions: [],
          isActive: true,
        }),
      );
    }

    // Guarantee the branch arrives with consistent financials. A branch onboarded
    // by inserting its tenancies directly as paid suspended carts (no backing
    // checkouts) would show full Tenancies data but ETB 0 revenue, because every
    // financial report reads `pos_checkouts`. Reconciliation backfills the missing
    // accrual rent checkouts. No-op unless this is a PROPERTY_RENTAL branch with
    // paid leases and zero rent checkouts; idempotent; never fatal to the transfer.
    try {
      const reconciled = await reconcileRentalRevenueCheckouts(
        (sql, params) => this.posCheckoutsRepository.query(sql, params),
        branchId,
      );
      if (reconciled.checkoutsCreated > 0) {
        console.log(
          `[transferBranchOwnership] Backfilled ${reconciled.checkoutsCreated} rental-revenue checkout(s) for branch #${branchId}.`,
        );
      }
    } catch (error) {
      console.error(
        `[transferBranchOwnership] Rental-revenue reconciliation failed for branch #${branchId} (non-fatal):`,
        error,
      );
    }

    // Send email notifications (non-fatal)
    const notifyParams = {
      branchName: branch.name,
      branchId: branch.id,
      previousOwnerEmail: prevOwnerEmail,
      newOwnerEmail: normalizedEmail,
      transferredBy: prevOwnerEmail,
    };
    void this.emailService
      .sendBranchOwnershipTransferEmail({
        ...notifyParams,
        to: prevOwnerEmail,
        role: 'previous',
      })
      .catch(() => {});
    void this.emailService
      .sendBranchOwnershipTransferEmail({
        ...notifyParams,
        to: normalizedEmail,
        role: 'new',
      })
      .catch(() => {});
    void this.emailService
      .sendBranchOwnershipTransferEmail({
        ...notifyParams,
        to: 'admin@suuqsapp.com',
        role: 'previous',
      })
      .catch(() => {});

    return { success: true };
  }

  /**
   * Reassign every product the branch owns to the new owner while keeping the
   * branch's catalog/inventory links intact. A transferred branch must arrive
   * with its full catalog (PROPERTY units, HOTEL rooms, RETAIL SKUs) and data —
   * we never detach products, or the new owner inherits an empty branch.
   */
  private async transferBranchOwnedProducts(
    branch: Pick<Branch, 'id' | 'vendorStoreId'>,
    previousOwnerId: number,
    newOwnerId: number,
  ): Promise<void> {
    const branchId = branch.id;

    // The branch's own consumer store (if any) moves to the new owner; every
    // product scoped to it belongs to the branch.
    if (branch.vendorStoreId) {
      await this.vendorStoresRepository.update(
        { id: branch.vendorStoreId },
        { ownerUserId: newOwnerId },
      );
    }

    // Collect every product that belongs to this branch: products scoped to the
    // branch's vendor store, plus the previous owner's products linked to this
    // branch through inventory or per-product catalog links.
    const rows = await this.productsRepository
      .createQueryBuilder('product')
      .select('product.id', 'id')
      .leftJoin(
        BranchInventory,
        'inventory',
        'inventory.productId = product.id AND inventory.branchId = :branchId',
        { branchId },
      )
      .leftJoin(
        BranchCatalogProductLink,
        'catalogLink',
        'catalogLink.productId = product.id AND catalogLink.branchId = :branchId',
        { branchId },
      )
      .where('product.deletedAt IS NULL')
      .andWhere(
        new Brackets((qb) => {
          qb.where(
            new Brackets((owned) => {
              owned
                .where('product.vendorId = :previousOwnerId', {
                  previousOwnerId,
                })
                .andWhere(
                  new Brackets((linked) => {
                    linked
                      .where('inventory.id IS NOT NULL')
                      .orWhere('catalogLink.id IS NOT NULL');
                  }),
                );
            }),
          );
          if (branch.vendorStoreId) {
            qb.orWhere('product.vendor_store_id = :vendorStoreId', {
              vendorStoreId: branch.vendorStoreId,
            });
          }
        }),
      )
      .getRawMany<{ id: number }>();

    const productIds = rows
      .map((row) => Number(row.id))
      .filter((id) => Number.isFinite(id) && id > 0);

    if (productIds.length > 0) {
      // `vendorId` is an auto-generated relation FK (no standalone @Column), so
      // it must be set via raw SQL rather than the typed repository update.
      await this.productsRepository.query(
        `UPDATE product SET "vendorId" = $1 WHERE id = ANY($2::int[])`,
        [newOwnerId, productIds],
      );
    }

    // Re-point any vendor-catalog link from the previous owner to the new owner
    // so the branch keeps surfacing those products after their vendorId changed,
    // honouring the (branchId, vendorId) unique constraint.
    if (previousOwnerId !== newOwnerId) {
      const newOwnerLinkExists =
        await this.branchCatalogVendorLinksRepository.findOne({
          where: { branchId, vendorId: newOwnerId },
        });
      if (newOwnerLinkExists) {
        await this.branchCatalogVendorLinksRepository.delete({
          branchId,
          vendorId: previousOwnerId,
        });
      } else {
        await this.branchCatalogVendorLinksRepository.update(
          { branchId, vendorId: previousOwnerId },
          { vendorId: newOwnerId },
        );
      }
    }
  }

  async updatePlanSelection(
    userId: number,
    dto: UpdateSellerWorkspacePlanDto,
  ): Promise<SellerWorkspaceStateResponseDto> {
    const access = await this.resolveAccess(userId);
    const workspace = await this.ensureWorkspaceForAccess(access.user, access);
    const normalizedPlanCode = this.normalizePlanCode(dto.planCode);

    if (dto.primaryRetailTenantId != null) {
      this.assertTenantAccess(access.branches, dto.primaryRetailTenantId);
      workspace.primaryRetailTenantId = dto.primaryRetailTenantId;
    }

    workspace.selectedPlanCode = normalizedPlanCode;
    workspace.planSelectedAt = new Date();
    workspace.billingStatus = this.resolvePersistedBillingStatus(
      access.subscriptions,
      true,
    );
    workspace.metadata = dto.metadata
      ? { ...(workspace.metadata || {}), ...dto.metadata }
      : workspace.metadata || null;

    return this.serializeWorkspace(
      await this.sellerWorkspacesRepository.save(workspace),
    );
  }

  async updateOnboardingStep(
    userId: number,
    dto: UpdateSellerWorkspaceOnboardingDto,
  ): Promise<SellerWorkspaceStateResponseDto> {
    const access = await this.resolveAccess(userId);
    const workspace = await this.ensureWorkspaceForAccess(access.user, access);
    workspace.onboardingState = this.upsertProgressStateEntry(
      workspace.onboardingState,
      dto.stepKey,
      {
        completed: dto.completed,
        detail: dto.detail?.trim() || null,
      },
    );

    return this.serializeWorkspace(
      await this.sellerWorkspacesRepository.save(workspace),
    );
  }

  async updateChannelState(
    userId: number,
    channelKey: string,
    dto: UpdateSellerWorkspaceChannelDto,
  ): Promise<SellerWorkspaceStateResponseDto> {
    const normalizedChannelKey = String(channelKey || '')
      .trim()
      .toUpperCase();
    if (!normalizedChannelKey) {
      throw new BadRequestException('A channel key is required');
    }

    const access = await this.resolveAccess(userId);
    const workspace = await this.ensureWorkspaceForAccess(access.user, access);
    workspace.channelState = this.upsertProgressStateEntry(
      workspace.channelState,
      normalizedChannelKey,
      {
        connected: dto.connected,
        requested: dto.requested,
        detail: dto.detail?.trim() || null,
      },
    );

    return this.serializeWorkspace(
      await this.sellerWorkspacesRepository.save(workspace),
    );
  }

  private async buildSnapshot(
    userId: number,
    windowHours: number,
  ): Promise<SellerWorkspaceSnapshot> {
    const access = await this.resolveAccess(userId);
    const { user, stores, branches } = access;
    const vendorIds = access.vendorIds;
    const branchIds = access.branchIds;
    const tenantIds = access.tenantIds;
    const since = new Date(
      Date.now() - Math.max(windowHours, 1) * 60 * 60 * 1000,
    );

    const [
      workspace,
      orders,
      purchaseOrders,
      checkouts,
      syncJobs,
      subscriptions,
      catalogProductCount,
      registerSessionCount,
      tenants,
    ] = await Promise.all([
      this.ensureWorkspaceForAccess(user, access),
      this.findRelevantOrders(since, vendorIds, branchIds),
      this.findRelevantPurchaseOrders(since, branchIds),
      this.findRelevantCheckouts(since, branchIds),
      this.findRelevantSyncJobs(since, branchIds),
      this.findRelevantSubscriptions(tenantIds),
      this.countCatalogProducts(vendorIds),
      this.countRegisterSessions(branchIds),
      this.findTenantsByIds(tenantIds),
    ]);

    const grossSales = orders.reduce(
      (sum, order) => sum + Number(order.total || 0),
      0,
    );
    const openPurchaseOrderCount = purchaseOrders.filter((order) => {
      return ![
        PurchaseOrderStatus.RECEIVED,
        PurchaseOrderStatus.RECONCILED,
        PurchaseOrderStatus.CANCELLED,
      ].includes(order.status);
    }).length;
    const failedCheckoutCount = checkouts.filter(
      (checkout) => checkout.status === PosCheckoutStatus.FAILED,
    ).length;
    const failedSyncJobCount = syncJobs.filter(
      (job) => job.status === PosSyncStatus.FAILED,
    ).length;

    const metrics = {
      windowHours,
      storeCount: stores.length,
      branchCount: branches.length,
      orderCount: orders.length,
      grossSales,
      purchaseOrderCount: purchaseOrders.length,
      openPurchaseOrderCount,
      checkoutCount: checkouts.length,
      failedCheckoutCount,
      syncJobCount: syncJobs.length,
      failedSyncJobCount,
      catalogProductCount,
      registerSessionCount,
    };

    const tenantById = new Map(tenants.map((tenant) => [tenant.id, tenant]));
    const governanceByTenantId = await this.buildTenantGovernanceMap(
      tenants,
      subscriptions,
    );
    const currentPlanCode = this.resolveCurrentPlanCode(
      user,
      subscriptions,
      workspace,
    );
    const recommendedPlanCode = this.recommendPlanCode(metrics);
    const channels = this.buildChannels(metrics, workspace.channelState);
    const sellerSubscriptions = subscriptions.map((subscription) => ({
      tenantId: subscription.tenantId,
      tenantName:
        tenantById.get(subscription.tenantId)?.name ??
        `Tenant #${subscription.tenantId}`,
      status: subscription.status,
      planCode: subscription.planCode,
      billingInterval: subscription.billingInterval,
      amount: subscription.amount == null ? null : Number(subscription.amount),
      currency: subscription.currency ?? null,
      startsAt: subscription.startsAt,
      endsAt: subscription.endsAt ?? null,
      autoRenew: subscription.autoRenew,
    }));
    const onboarding = this.buildOnboarding(
      metrics,
      stores,
      branches,
      subscriptions,
      workspace.onboardingState,
    );
    const primaryRetailContext = this.buildPrimaryRetailContext(
      workspace,
      branches,
      tenantById,
      governanceByTenantId,
    );

    return {
      user,
      workspace: this.applyDerivedWorkspaceState(workspace, subscriptions),
      stores: stores.map((store) => ({
        vendorId: store.vendorId,
        storeName: store.storeName,
        permissions: [...store.permissions],
        title: store.title ?? null,
        joinedAt: store.joinedAt,
      })),
      branches: branches.map((branch) => ({
        branchId: branch.branchId,
        branchName: branch.branchName,
        branchCode: branch.branchCode,
        serviceFormat: branch.serviceFormat ?? null,
        role: branch.role,
        permissions: [...branch.permissions],
        isOwner: branch.isOwner,
        isTenantOwner: branch.isTenantOwner,
        retailTenantId: branch.retailTenantId,
        retailTenantName: branch.retailTenantName,
        modules: [...branch.modules],
        joinedAt: branch.joinedAt,
      })),
      subscriptions: sellerSubscriptions,
      primaryRetailContext,
      channels,
      onboarding,
      currentPlanCode,
      recommendedPlanCode,
      metrics,
    };
  }

  private serializeUser(user: User): SellerWorkspaceUserSummaryDto {
    return {
      id: user.id,
      email: user.email,
      roles: user.roles,
      displayName: user.displayName ?? null,
      avatarUrl: user.avatarUrl ?? null,
      storeName: user.storeName ?? null,
    };
  }

  private async findRelevantOrders(
    since: Date,
    vendorIds: number[],
    branchIds: number[],
  ): Promise<Order[]> {
    if (!vendorIds.length && !branchIds.length) {
      return [];
    }

    const qb = this.ordersRepository
      .createQueryBuilder('order')
      .distinct(true)
      .leftJoinAndSelect('order.items', 'item')
      .leftJoinAndSelect('item.product', 'product')
      .leftJoinAndSelect('product.vendor', 'vendor')
      .where('order.createdAt >= :since', { since });

    if (vendorIds.length && branchIds.length) {
      qb.andWhere(
        '(vendor.id IN (:...vendorIds) OR order.fulfillmentBranchId IN (:...branchIds))',
        { vendorIds, branchIds },
      );
    } else if (vendorIds.length) {
      qb.andWhere('vendor.id IN (:...vendorIds)', { vendorIds });
    } else {
      qb.andWhere('order.fulfillmentBranchId IN (:...branchIds)', {
        branchIds,
      });
    }

    return qb.getMany();
  }

  private async findRelevantPurchaseOrders(
    since: Date,
    branchIds: number[],
  ): Promise<PurchaseOrder[]> {
    if (!branchIds.length) {
      return [];
    }

    return this.purchaseOrdersRepository
      .find({
        where: {
          branchId: In(branchIds),
        },
        relations: { items: true },
      })
      .then((orders) => orders.filter((order) => order.createdAt >= since));
  }

  private async findRelevantCheckouts(
    since: Date,
    branchIds: number[],
  ): Promise<PosCheckout[]> {
    if (!branchIds.length) {
      return [];
    }

    return this.posCheckoutsRepository
      .createQueryBuilder('checkout')
      .where('checkout.branchId IN (:...branchIds)', { branchIds })
      .andWhere('checkout.occurredAt >= :since', { since })
      .getMany();
  }

  private async findRelevantSyncJobs(
    since: Date,
    branchIds: number[],
  ): Promise<PosSyncJob[]> {
    if (!branchIds.length) {
      return [];
    }

    return this.posSyncJobsRepository
      .createQueryBuilder('job')
      .where('job.branchId IN (:...branchIds)', { branchIds })
      .andWhere('job.createdAt >= :since', { since })
      .getMany();
  }

  private async findRelevantSubscriptions(
    tenantIds: number[],
  ): Promise<TenantSubscription[]> {
    if (!tenantIds.length) {
      return [];
    }

    return this.tenantSubscriptionsRepository.find({
      where: { tenantId: In(tenantIds) },
      order: { updatedAt: 'DESC', createdAt: 'DESC' },
    });
  }

  private async countCatalogProducts(vendorIds: number[]): Promise<number> {
    if (!vendorIds.length) {
      return 0;
    }

    const row = await this.productsRepository
      .createQueryBuilder('product')
      .select('COUNT(DISTINCT product.id)', 'count')
      .where('product.vendorId IN (:...vendorIds)', { vendorIds })
      .andWhere("COALESCE(product.status, 'publish') != 'rejected'")
      .getRawOne<{ count?: string }>();

    return Number(row?.count || 0);
  }

  private async countRegisterSessions(branchIds: number[]): Promise<number> {
    if (!branchIds.length) {
      return 0;
    }

    return this.posRegisterSessionsRepository.count({
      where: { branchId: In(branchIds) },
    });
  }

  private async findTenantsByIds(tenantIds: number[]): Promise<RetailTenant[]> {
    if (!tenantIds.length) {
      return [];
    }

    return this.retailTenantsRepository.find({
      where: { id: In(tenantIds) },
      relations: { owner: true, branches: true, entitlements: true },
    });
  }

  private buildPrimaryRetailContext(
    workspace: SellerWorkspace,
    branches: SellerWorkspaceBranchSummaryDto[],
    tenantById: Map<number, RetailTenant>,
    governanceByTenantId: Map<
      number,
      {
        owner: {
          userId: number | null;
          email: string | null;
          displayName: string | null;
          phone: string | null;
          status: string | null;
          lastLoginAt: string | null;
        };
        activationReadiness: {
          canActivate: boolean;
          status: 'READY' | 'BLOCKED';
          blockers: string[];
          branchCount: number;
          managersAssignedCount: number;
          operatorsAssignedCount: number;
          subscriptionState: string;
        };
      }
    >,
  ): SellerWorkspaceRetailContextDto | null {
    const primaryTenantId =
      workspace.primaryRetailTenantId ??
      branches.find((branch) => Number.isInteger(branch.retailTenantId))
        ?.retailTenantId ??
      null;

    if (!primaryTenantId) {
      return null;
    }

    const tenant = tenantById.get(primaryTenantId);
    const governance = governanceByTenantId.get(primaryTenantId) || null;
    if (!tenant) {
      return {
        tenantId: primaryTenantId,
        tenantName: null,
        onboardingProfile: null,
        owner: governance?.owner ?? null,
        activationReadiness: governance?.activationReadiness ?? null,
      };
    }

    return {
      tenantId: tenant.id,
      tenantName: tenant.name,
      onboardingProfile: tenant.onboardingProfile
        ? {
            categoryId: tenant.onboardingProfile.categoryId ?? null,
            categorySlug: tenant.onboardingProfile.categorySlug ?? null,
            categoryName: tenant.onboardingProfile.categoryName ?? null,
            userFit: tenant.onboardingProfile.userFit ?? null,
            suggestedUserFit: tenant.onboardingProfile.suggestedUserFit ?? null,
            notes: tenant.onboardingProfile.notes ?? null,
          }
        : null,
      owner: governance?.owner ?? this.buildOwnerSummary(tenant.owner ?? null),
      activationReadiness: governance?.activationReadiness ?? null,
    };
  }

  private buildOwnerSummary(owner: User | null) {
    if (!owner) {
      return null;
    }

    return {
      userId: owner.id,
      email: owner.email ?? null,
      displayName: owner.displayName ?? owner.contactName ?? null,
      phone:
        [owner.phoneCountryCode, owner.phoneNumber]
          .filter((value) => typeof value === 'string' && value.trim())
          .join(' ')
          .trim() ||
        owner.vendorPhoneNumber ||
        null,
      status: owner.isActive ? 'ACTIVE' : 'SUSPENDED',
      lastLoginAt: owner.lastLoginAt?.toISOString() ?? null,
    };
  }

  private async buildTenantGovernanceMap(
    tenants: RetailTenant[],
    subscriptions: TenantSubscription[],
  ) {
    const latestSubscriptionByTenantId = new Map<number, TenantSubscription>();

    for (const subscription of subscriptions) {
      if (!latestSubscriptionByTenantId.has(subscription.tenantId)) {
        latestSubscriptionByTenantId.set(subscription.tenantId, subscription);
      }
    }

    const rosterSummaries =
      await this.branchStaffService.getBranchRosterSummaries(
        tenants.flatMap(
          (tenant) => tenant.branches?.map((branch) => branch.id) || [],
        ),
      );
    const rosterByBranchId = new Map(
      rosterSummaries.map((summary) => [summary.branchId, summary]),
    );

    return new Map(
      tenants.map((tenant) => {
        const owner = this.buildOwnerSummary(tenant.owner ?? null);
        const activeBranches = (tenant.branches ?? []).filter(
          (branch) => branch.isActive !== false,
        );
        const hasPosCore = (tenant.entitlements ?? []).some((entitlement) => {
          if (entitlement.module !== 'POS_CORE' || !entitlement.enabled) {
            return false;
          }

          const now = Date.now();
          if (entitlement.startsAt && entitlement.startsAt.getTime() > now) {
            return false;
          }

          if (entitlement.expiresAt && entitlement.expiresAt.getTime() < now) {
            return false;
          }

          return true;
        });
        const managersAssignedCount = activeBranches.reduce((total, branch) => {
          return total + (rosterByBranchId.get(branch.id)?.managerCount ?? 0);
        }, 0);
        const operatorsAssignedCount = activeBranches.reduce(
          (total, branch) => {
            return (
              total + (rosterByBranchId.get(branch.id)?.operatorCount ?? 0)
            );
          },
          0,
        );
        const blockers: string[] = [];

        if (tenant.status !== 'ACTIVE') {
          blockers.push('Activate the retail tenant before POS activation.');
        }

        if (!owner?.userId) {
          blockers.push('Assign a tenant owner account.');
        }

        if (!hasPosCore) {
          blockers.push('Enable POS_CORE entitlement.');
        }

        if (!activeBranches.length) {
          blockers.push('Assign at least one active branch to this tenant.');
        }

        if (
          activeBranches.length &&
          activeBranches.some(
            (branch) =>
              (rosterByBranchId.get(branch.id)?.managerCount ?? 0) === 0,
          )
        ) {
          blockers.push(
            'Assign a branch manager or owner for every active branch.',
          );
        }

        const readinessStatus: 'READY' | 'BLOCKED' =
          blockers.length === 0 ? 'READY' : 'BLOCKED';

        return [
          tenant.id,
          {
            owner,
            activationReadiness: {
              canActivate: blockers.length === 0,
              status: readinessStatus,
              blockers,
              branchCount: activeBranches.length,
              managersAssignedCount,
              operatorsAssignedCount,
              subscriptionState:
                latestSubscriptionByTenantId.get(tenant.id)?.status ||
                'NOT_STARTED',
            },
          },
        ];
      }),
    );
  }

  private resolveCurrentPlanCode(
    user: User,
    subscriptions: TenantSubscription[],
    workspace?: SellerWorkspace | null,
  ): SellerPlanCode {
    const rankedSubscriptions = [...subscriptions].sort((left, right) => {
      return (
        this.subscriptionPriority(right.status) -
        this.subscriptionPriority(left.status)
      );
    });
    const current = rankedSubscriptions[0];
    const currentSource = [
      workspace?.selectedPlanCode,
      current?.metadata?.sellerPlanCode,
      current?.planCode,
      user.subscriptionTier,
    ]
      .filter(
        (value): value is string =>
          typeof value === 'string' && value.trim().length > 0,
      )
      .map((value) => value.trim().toUpperCase());

    if (currentSource.some((value) => value.includes('SCALE'))) {
      return SellerPlanCode.SCALE;
    }
    if (
      currentSource.some(
        (value) =>
          value.includes('GROWTH') ||
          value === SubscriptionTier.PRO.toUpperCase(),
      )
    ) {
      return SellerPlanCode.GROWTH;
    }

    return SellerPlanCode.STARTER;
  }

  private recommendPlanCode(
    metrics: SellerWorkspaceSnapshot['metrics'],
  ): SellerPlanCode {
    if (
      metrics.branchCount >= 6 ||
      metrics.orderCount >= 1200 ||
      metrics.grossSales >= 1_500_000 ||
      metrics.purchaseOrderCount >= 40
    ) {
      return SellerPlanCode.SCALE;
    }

    if (
      metrics.branchCount >= 2 ||
      metrics.orderCount >= 250 ||
      metrics.grossSales >= 250_000 ||
      metrics.purchaseOrderCount >= 10
    ) {
      return SellerPlanCode.GROWTH;
    }

    return SellerPlanCode.STARTER;
  }

  private buildChannels(
    metrics: SellerWorkspaceSnapshot['metrics'],
    persistedState?: SellerWorkspaceProgressState | null,
  ): SellerWorkspaceChannelStatusDto[] {
    return [
      {
        key: 'POS_S',
        label: 'POS-S',
        connected: persistedState?.POS_S?.connected ?? metrics.branchCount > 0,
        detail:
          persistedState?.POS_S?.detail ??
          (metrics.branchCount > 0
            ? `${metrics.branchCount} branch workspace(s) connected`
            : 'No retail branch workspace is linked yet'),
      },
      {
        key: 'SUUQ_S',
        label: 'Suuq S',
        connected:
          persistedState?.SUUQ_S?.connected ??
          (metrics.storeCount > 0 || metrics.orderCount > 0),
        detail:
          persistedState?.SUUQ_S?.detail ??
          (metrics.orderCount > 0
            ? `${metrics.orderCount} consumer-facing order(s) in the current window`
            : 'No consumer demand signal is visible yet'),
      },
      {
        key: 'B2B',
        label: 'B2B',
        connected:
          persistedState?.B2B?.connected ?? metrics.purchaseOrderCount > 0,
        detail:
          persistedState?.B2B?.detail ??
          (metrics.purchaseOrderCount > 0
            ? `${metrics.purchaseOrderCount} supplier order(s) linked`
            : 'Supplier ordering has not started yet'),
      },
      {
        key: 'BACKEND',
        label: 'Backend',
        connected: persistedState?.BACKEND?.connected ?? true,
        detail:
          persistedState?.BACKEND?.detail ??
          'Shared backend remains the source of truth across every surface.',
      },
    ];
  }

  private buildOnboarding(
    metrics: SellerWorkspaceSnapshot['metrics'],
    stores: SellerWorkspaceStoreSummaryDto[],
    branches: SellerWorkspaceBranchSummaryDto[],
    subscriptions: TenantSubscription[],
    persistedState?: SellerWorkspaceProgressState | null,
  ): SellerWorkspaceOnboardingStepDto[] {
    const hasActiveSubscription = subscriptions.some(
      (subscription) => subscription.status === TenantSubscriptionStatus.ACTIVE,
    );

    return [
      {
        key: 'seller-store',
        label: 'Create or link a seller store',
        completed:
          persistedState?.['seller-store']?.completed ?? stores.length > 0,
        detail:
          persistedState?.['seller-store']?.detail ??
          (stores.length > 0
            ? `${stores.length} seller store workspace(s) linked`
            : 'No seller store workspace is linked yet'),
      },
      {
        key: 'plan',
        label: 'Choose an active seller plan',
        completed: persistedState?.plan?.completed ?? hasActiveSubscription,
        detail:
          persistedState?.plan?.detail ??
          (hasActiveSubscription
            ? 'At least one active retail subscription is present'
            : 'No active retail subscription is attached to the linked POS tenant yet'),
      },
      {
        key: 'branch',
        label: 'Connect a POS branch workspace',
        completed: persistedState?.branch?.completed ?? branches.length > 0,
        detail:
          persistedState?.branch?.detail ??
          (branches.length > 0
            ? `${branches.length} POS branch workspace(s) connected`
            : 'No POS branch workspace is connected yet'),
      },
      {
        key: 'catalog',
        label: 'Publish catalog to the seller workspace',
        completed:
          persistedState?.catalog?.completed ?? metrics.catalogProductCount > 0,
        detail:
          persistedState?.catalog?.detail ??
          (metrics.catalogProductCount > 0
            ? `${metrics.catalogProductCount} product(s) are visible`
            : 'No catalog products are currently visible'),
      },
      {
        key: 'register',
        label: 'Open the first register session',
        completed:
          persistedState?.register?.completed ??
          metrics.registerSessionCount > 0,
        detail:
          persistedState?.register?.detail ??
          (metrics.registerSessionCount > 0
            ? `${metrics.registerSessionCount} register session(s) recorded`
            : 'No register session has been recorded yet'),
      },
      {
        key: 'supplier',
        label: 'Link supplier purchasing flow',
        completed:
          persistedState?.supplier?.completed ?? metrics.purchaseOrderCount > 0,
        detail:
          persistedState?.supplier?.detail ??
          (metrics.purchaseOrderCount > 0
            ? `${metrics.purchaseOrderCount} purchase order(s) already linked`
            : 'No supplier purchase orders are linked yet'),
      },
    ];
  }

  private buildPlans(
    currentPlanCode: SellerPlanCode,
    recommendedPlanCode: SellerPlanCode,
  ): SellerWorkspacePlanDefinitionDto[] {
    return Object.values(SellerPlanCode).map((planCode) => ({
      ...SELLER_PLAN_DEFINITIONS[planCode],
      recommended: recommendedPlanCode === planCode,
      current: currentPlanCode === planCode,
    }));
  }

  private subscriptionPriority(status: TenantSubscriptionStatus): number {
    switch (status) {
      case TenantSubscriptionStatus.ACTIVE:
        return 5;
      case TenantSubscriptionStatus.PAST_DUE:
        return 3;
      case TenantSubscriptionStatus.EXPIRED:
        return 2;
      case TenantSubscriptionStatus.CANCELLED:
        return 1;
      default:
        return 0;
    }
  }

  private async resolveAccess(userId: number) {
    const user = await this.usersRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    const [stores, branches] = await Promise.all([
      this.vendorStaffService.getStoreSummariesForUser({
        id: user.id,
        roles: user.roles,
      }),
      this.branchStaffService.getPosBranchSummariesForUser({
        id: user.id,
        roles: user.roles,
      }),
    ]);

    if (!stores.length && !branches.length) {
      throw new ForbiddenException({
        code: 'SELLER_WORKSPACE_ACCESS_DENIED',
        message:
          'This account is not linked to any seller store or POS workspace.',
      });
    }

    const vendorIds = Array.from(
      new Set(stores.map((store) => store.vendorId)),
    );
    const branchIds = Array.from(
      new Set(branches.map((branch) => branch.branchId)),
    );
    const tenantIds = Array.from(
      new Set(
        branches
          .map((branch) => branch.retailTenantId)
          .filter((tenantId): tenantId is number => Number.isInteger(tenantId)),
      ),
    );
    const subscriptions = await this.findRelevantSubscriptions(tenantIds);

    return {
      user,
      stores,
      branches,
      vendorIds,
      branchIds,
      tenantIds,
      subscriptions,
    };
  }

  private async ensureWorkspaceForAccess(
    user: User,
    access: Awaited<ReturnType<SellerWorkspaceService['resolveAccess']>>,
    bootstrap?: BootstrapSellerWorkspaceDto,
  ): Promise<SellerWorkspace> {
    const existing = await this.sellerWorkspacesRepository.findOne({
      where: { ownerUserId: user.id },
    });

    // Requested and remembered are passed SEPARATELY, not coalesced: only the
    // caller's explicit choice may 403. See resolvePrimaryVendorId.
    const primaryVendorId = this.resolvePrimaryVendorId(
      access.stores,
      bootstrap?.primaryVendorId,
      existing?.primaryVendorId,
    );
    const primaryRetailTenantId = this.resolvePrimaryRetailTenantId(
      access.branches,
      bootstrap?.primaryRetailTenantId,
      existing?.primaryRetailTenantId,
    );

    const workspace = this.sellerWorkspacesRepository.create({
      ...(existing ?? {}),
      ownerUserId: user.id,
      primaryVendorId,
      primaryRetailTenantId,
      selectedPlanCode:
        this.normalizeOptionalPlanCode(
          bootstrap?.selectedPlanCode ?? existing?.selectedPlanCode,
        ) ?? null,
      billingStatus: this.resolvePersistedBillingStatus(
        access.subscriptions,
        Boolean(
          bootstrap?.selectedPlanCode ||
            existing?.selectedPlanCode ||
            existing?.planSelectedAt,
        ),
      ),
      status: existing?.status ?? SellerWorkspaceStatus.ACTIVE,
      planSelectedAt:
        bootstrap?.selectedPlanCode &&
        bootstrap.selectedPlanCode !== existing?.selectedPlanCode
          ? new Date()
          : (existing?.planSelectedAt ?? null),
      onboardingState: existing?.onboardingState ?? null,
      channelState: existing?.channelState ?? null,
      metadata: bootstrap?.metadata
        ? { ...(existing?.metadata || {}), ...bootstrap.metadata }
        : (existing?.metadata ?? null),
    });

    return this.sellerWorkspacesRepository.save(workspace);
  }

  /**
   * A REQUESTED primary (the caller naming one in the bootstrap DTO) must be one
   * they can reach — asking for someone else's is a 403.
   *
   * A REMEMBERED primary (the value already persisted on the workspace row) is
   * different: access legitimately changes underneath it. A branch is
   * transferred, deleted, or its tenant is emptied, and the stored id quietly
   * stops being reachable. Treating that as a 403 bricked the workspace — every
   * read threw, so Seller HQ rendered permanent skeletons, and the page that
   * could have corrected the stored value was itself the page failing. Prod hit
   * exactly this: a workspace pinned to a tenant with zero branches left, which
   * could never validate again.
   *
   * So a stale remembered value falls back to something available and is saved
   * over by the caller, healing the row on the next read.
   */
  private resolvePrimaryVendorId(
    stores: SellerWorkspaceStoreSummaryDto[],
    requestedVendorId?: number | null,
    rememberedVendorId?: number | null,
  ): number | null {
    if (requestedVendorId != null) {
      const match = stores.find(
        (store) => store.vendorId === requestedVendorId,
      );
      if (!match) {
        throw new ForbiddenException(
          `Seller workspace cannot select vendor ${requestedVendorId} without access`,
        );
      }
      return match.vendorId;
    }

    if (
      rememberedVendorId != null &&
      stores.some((store) => store.vendorId === rememberedVendorId)
    ) {
      return rememberedVendorId;
    }

    return stores[0]?.vendorId ?? null;
  }

  private resolvePrimaryRetailTenantId(
    branches: SellerWorkspaceBranchSummaryDto[],
    requestedTenantId?: number | null,
    rememberedTenantId?: number | null,
  ): number | null {
    const availableTenantIds = Array.from(
      new Set(
        branches
          .map((branch) => branch.retailTenantId)
          .filter((tenantId): tenantId is number => Number.isInteger(tenantId)),
      ),
    );

    if (requestedTenantId != null) {
      if (!availableTenantIds.includes(requestedTenantId)) {
        throw new ForbiddenException(
          `Seller workspace cannot select tenant ${requestedTenantId} without access`,
        );
      }
      return requestedTenantId;
    }

    if (
      rememberedTenantId != null &&
      availableTenantIds.includes(rememberedTenantId)
    ) {
      return rememberedTenantId;
    }

    return availableTenantIds[0] ?? null;
  }

  private assertTenantAccess(
    branches: SellerWorkspaceBranchSummaryDto[],
    tenantId: number,
  ): void {
    const tenantIds = new Set(
      branches
        .map((branch) => branch.retailTenantId)
        .filter((value): value is number => Number.isInteger(value)),
    );

    if (!tenantIds.has(tenantId)) {
      throw new ForbiddenException(
        `Seller workspace cannot target tenant ${tenantId} without access`,
      );
    }
  }

  private resolveTargetTenantIdForBranchCreation(
    branches: Array<{
      retailTenantId: number | null;
      isOwner: boolean;
      isTenantOwner: boolean;
    }>,
    requestedTenantId?: number | null,
  ): number {
    const tenantIds = Array.from(
      new Set(
        branches
          .map((branch) => branch.retailTenantId)
          .filter((tenantId): tenantId is number => Number.isInteger(tenantId)),
      ),
    );

    if (!tenantIds.length) {
      throw new ForbiddenException(
        'This account is not linked to a retail tenant that can host another branch.',
      );
    }

    if (requestedTenantId != null) {
      if (tenantIds.includes(requestedTenantId)) {
        return requestedTenantId;
      }

      throw new ForbiddenException(
        `Seller workspace cannot target tenant ${requestedTenantId} without access`,
      );
    }

    if (tenantIds.length === 1) {
      return tenantIds[0];
    }

    const ownedTenantIds = Array.from(
      new Set(
        branches
          .filter((branch) => branch.isOwner || branch.isTenantOwner)
          .map((branch) => branch.retailTenantId)
          .filter((tenantId): tenantId is number => Number.isInteger(tenantId)),
      ),
    );

    if (ownedTenantIds.length === 1) {
      return ownedTenantIds[0];
    }

    throw new BadRequestException(
      'Branch creation is ambiguous across multiple retail tenants. Set a primary retail tenant in Seller HQ first.',
    );
  }

  private canCreateBranchWorkspaceForTenant(
    user: Pick<User, 'roles'>,
    branches: Array<{
      retailTenantId: number | null;
      isOwner: boolean;
      isTenantOwner: boolean;
    }>,
    tenantId: number,
  ): boolean {
    const normalizedRoles = new Set(
      (user.roles ?? []).map((role) =>
        String(role || '')
          .trim()
          .toUpperCase(),
      ),
    );

    if (
      normalizedRoles.has(UserRole.ADMIN) ||
      normalizedRoles.has(UserRole.SUPER_ADMIN)
    ) {
      return true;
    }

    return branches.some(
      (branch) =>
        branch.retailTenantId === tenantId &&
        (branch.isOwner || branch.isTenantOwner),
    );
  }

  private normalizeRequiredString(
    value: string | null | undefined,
    message: string,
  ) {
    const normalized = String(value || '').trim();
    if (!normalized) {
      throw new BadRequestException(message);
    }

    return normalized;
  }

  private normalizeOptionalString(value?: string | null): string | null {
    const normalized = String(value || '').trim();
    return normalized || null;
  }

  private async generateUniqueBranchCode(
    branchesRepository: Repository<Branch>,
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
      const existing = await branchesRepository.findOne({ where: { code } });
      if (!existing) {
        return code;
      }
    }

    throw new ConflictException(
      'A branch with this name or generated code already exists in the tenant.',
    );
  }
  private resolvePersistedBillingStatus(
    subscriptions: TenantSubscription[],
    hasSelectedPlan: boolean,
  ): SellerWorkspaceBillingStatus {
    const rankedSubscriptions = [...subscriptions].sort((left, right) => {
      return (
        this.subscriptionPriority(right.status) -
        this.subscriptionPriority(left.status)
      );
    });
    const current = rankedSubscriptions[0];

    switch (current?.status) {
      case TenantSubscriptionStatus.ACTIVE:
        return SellerWorkspaceBillingStatus.ACTIVE;
      case TenantSubscriptionStatus.PAST_DUE:
        return SellerWorkspaceBillingStatus.PAST_DUE;
      case TenantSubscriptionStatus.CANCELLED:
        return SellerWorkspaceBillingStatus.CANCELLED;
      default:
        return hasSelectedPlan
          ? SellerWorkspaceBillingStatus.PLAN_SELECTED
          : SellerWorkspaceBillingStatus.NOT_STARTED;
    }
  }

  private upsertProgressStateEntry(
    state: SellerWorkspaceProgressState | null | undefined,
    key: string,
    value: {
      completed?: boolean;
      connected?: boolean;
      requested?: boolean;
      detail?: string | null;
    },
  ): SellerWorkspaceProgressState {
    const normalizedKey = String(key || '').trim();
    if (!normalizedKey) {
      throw new BadRequestException('A valid state key is required');
    }

    return {
      ...(state || {}),
      [normalizedKey]: {
        ...((state || {})[normalizedKey] || {}),
        ...value,
        updatedAt: new Date().toISOString(),
      },
    };
  }

  private applyDerivedWorkspaceState(
    workspace: SellerWorkspace,
    subscriptions: TenantSubscription[],
  ): SellerWorkspace {
    return {
      ...workspace,
      billingStatus: this.resolvePersistedBillingStatus(
        subscriptions,
        Boolean(workspace.selectedPlanCode || workspace.planSelectedAt),
      ),
    };
  }

  private normalizePlanCode(planCode: string): SellerPlanCode {
    const normalized = String(planCode || '')
      .trim()
      .toUpperCase();
    if (!Object.values(SellerPlanCode).includes(normalized as SellerPlanCode)) {
      throw new BadRequestException(
        `Unsupported seller plan code: ${planCode}`,
      );
    }

    return normalized as SellerPlanCode;
  }

  private normalizeOptionalPlanCode(
    planCode?: string | null,
  ): SellerPlanCode | null {
    if (planCode == null || String(planCode).trim() === '') {
      return null;
    }
    return this.normalizePlanCode(planCode);
  }

  private serializeWorkspace(
    workspace: SellerWorkspace | null | undefined,
  ): SellerWorkspaceStateResponseDto {
    if (!workspace) {
      throw new NotFoundException('Seller workspace was not initialized');
    }

    return {
      id: workspace.id,
      ownerUserId: workspace.ownerUserId,
      primaryVendorId: workspace.primaryVendorId ?? null,
      primaryRetailTenantId: workspace.primaryRetailTenantId ?? null,
      selectedPlanCode:
        this.normalizeOptionalPlanCode(workspace.selectedPlanCode) ?? null,
      billingStatus:
        workspace.billingStatus as unknown as SellerWorkspaceBillingStatusDto,
      status: workspace.status as unknown as SellerWorkspaceStatusDto,
      planSelectedAt: workspace.planSelectedAt ?? null,
      onboardingState: workspace.onboardingState ?? null,
      channelState: workspace.channelState ?? null,
      metadata: workspace.metadata ?? null,
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    };
  }

  /**
   * True when a branch patch touches the tax settings and NOTHING else — the
   * only shape of this request a branch manager is allowed to send.
   *
   * An empty patch is not tax-only: it writes nothing, so there is no reason to
   * widen who may send it.
   */
  private isTaxOnlyBranchWorkspacePatch(
    dto: UpdateBranchWorkspaceDto,
  ): boolean {
    const taxFields = ['taxEnabled', 'taxRate', 'taxInclusive', 'taxName'];
    const touched = Object.keys(dto).filter(
      (field) => (dto as Record<string, unknown>)[field] !== undefined,
    );
    return (
      touched.length > 0 && touched.every((field) => taxFields.includes(field))
    );
  }

  /** Whether a branch's format hands its managers Branch Settings outright. */
  private managerRunsBranchSettings(
    branch: Pick<Branch, 'serviceFormat'>,
  ): boolean {
    return MANAGER_RUNS_BRANCH_SETTINGS_FORMATS.has(
      String(branch.serviceFormat || '')
        .trim()
        .toUpperCase(),
    );
  }

  /** An active MANAGER assignment on this branch — not an operator, not stale. */
  private async isActiveBranchManager(
    branchId: number,
    userId: number,
  ): Promise<boolean> {
    const assignment = await this.branchStaffAssignmentsRepository.findOne({
      where: {
        branchId,
        userId,
        role: BranchStaffRole.MANAGER,
        isActive: true,
      },
    });
    return Boolean(assignment);
  }

  async updateBranchWorkspace(
    userId: number,
    branchId: number,
    dto: UpdateBranchWorkspaceDto,
    roles: string[] = [],
  ): Promise<SellerWorkspaceBranchWorkspaceDto> {
    const branchRepo =
      this.sellerWorkspacesRepository.manager.getRepository(Branch);
    const branch = await branchRepo.findOne({
      where: { id: branchId },
      relations: ['retailTenant', 'retailTenant.owner'],
    });
    if (!branch) {
      throw new NotFoundException(
        `Branch workspace with ID ${branchId} not found.`,
      );
    }
    // Platform admins (SUPER_ADMIN/ADMIN) may edit any branch's details — they
    // act as the owner from the admin bar but keep their own user id, so the
    // ownership check below would otherwise reject them.
    const isPlatformAdmin =
      Array.isArray(roles) &&
      (roles.includes(UserRole.SUPER_ADMIN) || roles.includes(UserRole.ADMIN));
    const isOwner =
      branch.ownerId === userId || branch.retailTenant?.owner?.id === userId;
    if (!isOwner && !isPlatformAdmin) {
      // Tax is a trading setting, not part of the branch's identity — the
      // manager running the floor is the one there on the day the branch
      // registers for VAT, and Seller HQ now shows them the Tax card. This
      // mirrors `assertBranchAccountingAccess`, which already grants
      // owner-OR-manager authority over the branch's own books.
      //
      // Everything else this endpoint writes — name, address, tax ID, logo,
      // default category, Home layout — stays owner-only, so a manager's patch
      // must touch tax and nothing else. Otherwise "let managers set the rate"
      // would quietly hand them the branch's whole identity.
      //
      // Except on the formats in MANAGER_RUNS_BRANCH_SETTINGS_FORMATS (HOTEL),
      // where the manager runs the property and Branch Settings is theirs.
      const isTaxOnlyPatch = this.isTaxOnlyBranchWorkspacePatch(dto);
      const isBranchManager =
        (isTaxOnlyPatch || this.managerRunsBranchSettings(branch)) &&
        (await this.isActiveBranchManager(branchId, userId));
      if (!isBranchManager) {
        throw new ForbiddenException(
          isTaxOnlyPatch
            ? 'Only the branch owner, the tenant owner or a branch manager can update tax settings.'
            : 'Only the branch or tenant owner can update branch details.',
        );
      }
    }
    const updates: Partial<Branch> = {};
    if (dto.name !== undefined) updates.name = dto.name;
    if (dto.address !== undefined) updates.address = dto.address;
    if (dto.city !== undefined) updates.city = dto.city;
    if (dto.country !== undefined) updates.country = dto.country;
    if (dto.timezone !== undefined) updates.timezone = dto.timezone;
    if (dto.phone !== undefined) updates.phone = dto.phone;
    if (dto.tinNumber !== undefined) updates.tinNumber = dto.tinNumber;
    if (dto.defaultCategoryId !== undefined)
      updates.defaultCategoryId = dto.defaultCategoryId;
    if (dto.checkoutPolicyTime !== undefined)
      updates.checkoutPolicyTime = dto.checkoutPolicyTime;
    if (dto.registerOpensAt !== undefined)
      updates.registerOpensAt = dto.registerOpensAt;
    if (dto.registerClosesAt !== undefined)
      updates.registerClosesAt = dto.registerClosesAt;
    if (dto.logoUrl !== undefined) updates.logoUrl = dto.logoUrl;
    // Empty string clears it back to "email the owner's account" rather than
    // storing an address nothing can deliver to.
    if (dto.notificationEmail !== undefined) {
      // Stored tidy — "a@x.com, b@y.com" — whatever separators were typed.
      updates.notificationEmail = formatNotificationEmails(
        dto.notificationEmail,
      );
    }
    if (dto.taxEnabled !== undefined) updates.taxEnabled = dto.taxEnabled;
    if (dto.taxRate !== undefined) updates.taxRate = dto.taxRate;
    if (dto.taxInclusive !== undefined) updates.taxInclusive = dto.taxInclusive;
    // Empty string clears it back to the default label rather than printing a
    // blank tax row.
    if (dto.taxName !== undefined)
      updates.taxName = dto.taxName ? dto.taxName.trim() || null : null;
    if (dto.qsrCustomerCopyOnSend !== undefined)
      updates.qsrCustomerCopyOnSend = dto.qsrCustomerCopyOnSend;
    if (dto.schoolFeeFree !== undefined)
      updates.schoolFeeFree = dto.schoolFeeFree;
    if (dto.schoolMedium !== undefined)
      updates.schoolMedium = dto.schoolMedium === 'en' ? 'en' : 'so';
    if (dto.homeConfig !== undefined) {
      // firstRun is server-owned, and the client's Home normalizer only carries
      // the layout — so a layout save must not erase the milestones.
      updates.homeConfig = dto.homeConfig
        ? {
            ...dto.homeConfig,
            firstRun:
              branch.homeConfig?.firstRun ?? dto.homeConfig.firstRun ?? null,
          }
        : dto.homeConfig;
    }
    if (Object.keys(updates).length > 0) {
      await branchRepo.update(branchId, updates);
      // Sync storeName to VendorStore whenever the branch name changes.
      if (dto.name !== undefined) {
        await this.syncVendorStoreFromBranch(branchId, { storeName: dto.name });
      }
    }
    const refreshed = await this.getBranchWorkspaces(userId);
    let updatedWorkspace = refreshed.items.find(
      (item) => item.branchId === branchId,
    );
    if (!updatedWorkspace) {
      // A platform admin can update a branch that is NOT in their own workspace list
      // (getBranchWorkspaces is keyed to the caller's account), so the reload above
      // won't contain it — the update already persisted, but we'd 404 building the
      // response. Resolve the updated branch via its OWNER's workspaces instead so the
      // full enriched DTO comes back.
      const ownerId = branch.ownerId ?? branch.retailTenant?.owner?.id ?? null;
      if (ownerId && ownerId !== userId) {
        const ownerRefreshed = await this.getBranchWorkspaces(ownerId);
        updatedWorkspace = ownerRefreshed.items.find(
          (item) => item.branchId === branchId,
        );
      }
    }
    if (!updatedWorkspace) {
      throw new NotFoundException(
        'Updated branch workspace could not be resolved.',
      );
    }
    return updatedWorkspace;
  }

  /**
   * Push branch fields the consumer storefront mirrors onto its VendorStore.
   * Keep in step with BranchesService.syncVendorStore — that service is not
   * available in SellerWorkspaceModule, so the two intentionally duplicate.
   */
  private async syncVendorStoreFromBranch(
    branchId: number,
    updates: { storeName?: string; serviceFormat?: string },
  ): Promise<void> {
    if (!Object.keys(updates).length) {
      return;
    }
    await this.vendorStoresRepository.update({ branchId }, updates);
  }

  /**
   * Re-tag every product this branch sells with the branch's service format.
   *
   * A product's format lives in `attributes.serviceFormat`, stamped from the
   * branch's format AT SAVE TIME (pos-s `applyBranchServiceFormatToProductPayload`).
   * The register then hides any product whose tag names a different format
   * (`productMatchesBranchServiceFormat`) — products with NO tag are always
   * shown, so this only ever concerns products that carry a stale one.
   *
   * Nothing used to revisit that tag when the format changed, so switching a
   * branch's format silently orphaned its ENTIRE catalog from its own register:
   * the tiles vanished, the search found nothing, and the branch looked empty
   * while every row was still in the database. Signups are auto-provisioned as
   * QSR and confirm their real format afterwards, so this hit every branch that
   * built a catalog before switching — SMAG School (128) reached us that way.
   *
   * The branch's products are the same three link tables `getBranchProducts`
   * reads (inventory rows, explicit catalog links, and this branch's own vendor
   * store), so a product shared with another branch through some other link is
   * left alone.
   *
   * Deliberately only `serviceFormat`. `browseCategory` is also format-shaped,
   * but a wrong category merely files a product under the wrong chip — it is
   * still sellable from the "All" rail, and guessing a new one could scatter a
   * catalog somebody organised by hand. Invisibility is the bug; filing is not.
   */
  private async retagBranchProductsToServiceFormat(
    branchId: number,
    serviceFormat: string,
    vendorStoreId: number | null,
  ): Promise<number> {
    // RETURNING, not rowCount: TypeORM's postgres driver hands back `result.rows`
    // from query(), so a bare UPDATE would report zero however many it wrote.
    const result: unknown = await this.sellerWorkspacesRepository.manager.query(
      `
        UPDATE product p
        SET attributes = jsonb_set(
              COALESCE(p.attributes, '{}'::jsonb),
              '{serviceFormat}',
              to_jsonb($2::text),
              true
            )
        WHERE p.deleted_at IS NULL
          AND COALESCE(p.attributes->>'serviceFormat', '') <> $2
          AND (
            EXISTS (
              SELECT 1 FROM branch_inventory bi
              WHERE bi."productId" = p.id AND bi."branchId" = $1
            )
            OR EXISTS (
              SELECT 1 FROM branch_catalog_product_links bcl
              WHERE bcl."productId" = p.id AND bcl."branchId" = $1
            )
            OR EXISTS (
              SELECT 1 FROM branch_catalog_vendor_links bcv
              WHERE bcv."vendorId" = p."vendorId"
                AND bcv."branchId" = $1
                AND $3::int IS NOT NULL
                AND p.vendor_store_id = $3::int
            )
          )
        RETURNING p.id
        `,
      [branchId, serviceFormat, vendorStoreId],
    );

    return Array.isArray(result) ? result.length : 0;
  }

  async updateBranchWorkspaceServiceFormat(
    userId: number,
    branchId: number,
    dto: UpdateBranchServiceFormatDto,
    roles: string[] = [],
  ): Promise<SellerWorkspaceBranchWorkspaceDto> {
    const branch = await this.sellerWorkspacesRepository.manager
      .getRepository(Branch)
      .findOne({
        where: { id: branchId },
        relations: ['retailTenant', 'retailTenant.owner'],
      });
    if (!branch) {
      throw new NotFoundException(
        `Branch workspace with ID ${branchId} not found.`,
      );
    }
    // Same ownership rule as updateBranchWorkspace: the service format decides
    // the whole POS lane, so it must never be rewritable by a caller who merely
    // knows the branch id. This has to run BEFORE the writes below — the update
    // persists even when the response builder later fails to resolve the DTO.
    const isPlatformAdmin =
      Array.isArray(roles) &&
      (roles.includes(UserRole.SUPER_ADMIN) || roles.includes(UserRole.ADMIN));
    const isOwner =
      branch.ownerId === userId || branch.retailTenant?.owner?.id === userId;
    if (!isOwner && !isPlatformAdmin) {
      throw new ForbiddenException(
        'Only the branch or tenant owner can change the branch service format.',
      );
    }
    const tenantId = branch.retailTenantId;
    const posCoreEntitlement =
      await this.tenantModuleEntitlementsRepository.findOne({
        where: {
          tenantId,
          module: RetailModule.POS_CORE,
        },
      });
    const previousServiceFormat = branch.serviceFormat ?? null;
    const normalizedServiceFormat = assertAllowedSelfServeServiceFormat(
      dto.serviceFormat,
      'Branch service format update',
      // The branch's CURRENT format is always allowed: re-submitting what a
      // branch already runs on must never fail, even if the rollout that
      // enabled it has since been narrowed.
      //
      // `...ForActor` rather than the tenant list alone because a handful of
      // formats are admin-provisioned and reachable nowhere else — a vehicle
      // registry office is one, and until this call knew who was asking, the
      // ownership check above passed for a SUPER_ADMIN and the format check
      // three lines later refused them anyway. The only registry branch in
      // production had to be written straight into the database.
      [
        ...resolveAllowedServiceFormatsForActor(
          getPosCoreEntitlement([posCoreEntitlement].filter(Boolean)),
          { isPlatformAdmin },
        ),
        ...(previousServiceFormat ? [previousServiceFormat] : []),
      ],
    );
    const formatChanged = previousServiceFormat !== normalizedServiceFormat;
    // Reaching this endpoint IS the owner confirming what the branch sells —
    // including when they keep the format they were auto-provisioned with, which
    // is why the client calls it even for a no-op. Durable and cross-device,
    // unlike the localStorage flag it replaces.
    const firstRun = {
      ...(branch.homeConfig?.firstRun ?? {}),
      businessTypeConfirmedAt: new Date().toISOString(),
    };
    await this.sellerWorkspacesRepository.manager
      .getRepository(Branch)
      .update(branchId, {
        serviceFormat: normalizedServiceFormat,
        // The saved Home layout is per-format; keeping a QSR layout on a branch
        // that just became a hotel leaves widgets that no longer apply. Reset the
        // layout but carry the milestones over.
        // A config carrying firstRun but NO `widgets` key still means "this branch
        // has never chosen a layout" — the client falls back to the per-format
        // default. That is what lets the milestone live here without pinning an
        // empty Home on a branch that never customized one.
        homeConfig: formatChanged
          ? { firstRun }
          : { ...(branch.homeConfig ?? {}), firstRun },
      });
    branch.serviceFormat = normalizedServiceFormat;
    await this.syncVendorStoreFromBranch(branchId, {
      serviceFormat: normalizedServiceFormat,
    });
    // Carry the catalog across with the branch. Only on a real change — a
    // no-op confirmation of the current format must not rewrite every product
    // row — and the statement is a no-op again for products already tagged
    // correctly, so a branch whose catalog is in order writes nothing.
    if (formatChanged) {
      const retagged = await this.retagBranchProductsToServiceFormat(
        branchId,
        normalizedServiceFormat,
        branch.vendorStoreId ?? null,
      );
      if (retagged > 0) {
        this.logger.log(
          `Branch ${branchId} switched ${previousServiceFormat ?? 'NONE'} → ${normalizedServiceFormat}; re-tagged ${retagged} product(s) so they stay visible on the register.`,
        );
      }
    }
    const refreshed = await this.getBranchWorkspaces(userId);
    let updatedWorkspace = refreshed.items.find(
      (item) => item.branchId === branchId,
    );
    if (!updatedWorkspace) {
      // A platform admin's own workspace list won't contain this branch, and the
      // write has already persisted — resolve the DTO via the owner instead of
      // 404ing on a successful update (mirrors updateBranchWorkspace).
      const ownerId = branch.ownerId ?? branch.retailTenant?.owner?.id ?? null;
      if (ownerId && ownerId !== userId) {
        const ownerRefreshed = await this.getBranchWorkspaces(ownerId);
        updatedWorkspace = ownerRefreshed.items.find(
          (item) => item.branchId === branchId,
        );
      }
    }
    if (!updatedWorkspace) {
      throw new NotFoundException(
        'Updated branch workspace could not be resolved.',
      );
    }
    return updatedWorkspace;
  }

  async deleteBranchWorkspace(
    userId: number,
    branchId: number,
  ): Promise<{ deleted: true; branchId: number }> {
    const branchRepo =
      this.sellerWorkspacesRepository.manager.getRepository(Branch);
    const branch = await branchRepo.findOne({
      where: { id: branchId },
      relations: ['retailTenant', 'retailTenant.owner'],
    });
    if (!branch) {
      throw new NotFoundException(
        `Branch workspace with ID ${branchId} not found.`,
      );
    }
    const isOwner =
      branch.ownerId === userId || branch.retailTenant?.owner?.id === userId;
    if (!isOwner) {
      throw new ForbiddenException(
        'Only the branch or tenant owner can delete a branch workspace.',
      );
    }
    await branchRepo.delete(branchId);
    return { deleted: true, branchId };
  }
}
