import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { UserRole } from '../../auth/roles.enum';
import {
  TenantBillingInterval,
  TenantSubscriptionStatus,
} from '../../retail/entities/tenant-subscription.entity';
import { RetailModule } from '../../retail/entities/tenant-module-entitlement.entity';
import { PosUserFitCategory } from '../../categories/entities/category.entity';
import { BranchHomeConfig } from '../../branches/entities/branch-home-config.type';

export enum SellerPlanCode {
  STARTER = 'STARTER',
  GROWTH = 'GROWTH',
  SCALE = 'SCALE',
}

export enum SellerWorkspaceBillingStatusDto {
  NOT_STARTED = 'NOT_STARTED',
  PLAN_SELECTED = 'PLAN_SELECTED',
  ACTIVE = 'ACTIVE',
  PAST_DUE = 'PAST_DUE',
  CANCELLED = 'CANCELLED',
}

export enum SellerWorkspaceStatusDto {
  ACTIVE = 'ACTIVE',
  ARCHIVED = 'ARCHIVED',
}

export class SellerWorkspaceUserSummaryDto {
  @ApiProperty()
  id!: number;

  @ApiProperty()
  email!: string;

  @ApiProperty({ enum: UserRole, isArray: true })
  roles!: UserRole[];

  @ApiPropertyOptional({ nullable: true })
  displayName!: string | null;

  @ApiPropertyOptional({ nullable: true })
  avatarUrl!: string | null;

  @ApiPropertyOptional({ nullable: true })
  storeName!: string | null;
}

export class SellerWorkspaceStoreSummaryDto {
  @ApiProperty()
  vendorId!: number;

  @ApiProperty()
  storeName!: string;

  @ApiProperty({ isArray: true })
  permissions!: string[];

  @ApiPropertyOptional({ nullable: true })
  title!: string | null;

  @ApiProperty()
  joinedAt!: Date;
}

export class SellerWorkspaceBranchSummaryDto {
  @ApiProperty()
  branchId!: number;

  @ApiProperty()
  branchName!: string;

  @ApiPropertyOptional({ nullable: true })
  branchCode!: string | null;

  @ApiPropertyOptional({ nullable: true, example: 'RETAIL' })
  serviceFormat!: string | null;

  @ApiProperty()
  role!: string;

  @ApiProperty({ isArray: true })
  permissions!: string[];

  @ApiProperty()
  isOwner!: boolean;

  @ApiProperty()
  isTenantOwner!: boolean;

  @ApiPropertyOptional({ nullable: true })
  retailTenantId!: number | null;

  @ApiPropertyOptional({ nullable: true })
  retailTenantName!: string | null;

  @ApiProperty({ enum: RetailModule, isArray: true })
  modules!: RetailModule[];

  @ApiProperty()
  joinedAt!: Date;
}

export class SellerWorkspaceSubscriptionSummaryDto {
  @ApiProperty()
  tenantId!: number;

  @ApiProperty()
  tenantName!: string;

  @ApiProperty({ enum: TenantSubscriptionStatus })
  status!: TenantSubscriptionStatus;

  @ApiProperty()
  planCode!: string;

  @ApiProperty({ enum: TenantBillingInterval })
  billingInterval!: TenantBillingInterval;

  @ApiPropertyOptional({ nullable: true })
  amount!: number | null;

  @ApiPropertyOptional({ nullable: true })
  currency!: string | null;

  @ApiProperty()
  startsAt!: Date;

  @ApiPropertyOptional({ nullable: true })
  endsAt!: Date | null;

  @ApiProperty()
  autoRenew!: boolean;
}

export class SellerWorkspaceRetailOnboardingProfileDto {
  @ApiPropertyOptional({ nullable: true })
  categoryId!: number | null;

  @ApiPropertyOptional({ nullable: true })
  categorySlug!: string | null;

  @ApiPropertyOptional({ nullable: true })
  categoryName!: string | null;

  @ApiPropertyOptional({ enum: PosUserFitCategory, nullable: true })
  userFit!: PosUserFitCategory | null;

  @ApiPropertyOptional({ enum: PosUserFitCategory, nullable: true })
  suggestedUserFit!: PosUserFitCategory | null;

  @ApiPropertyOptional({ nullable: true })
  notes!: string | null;
}

export class SellerWorkspaceRetailOwnerDto {
  @ApiPropertyOptional({ nullable: true })
  userId!: number | null;

  @ApiPropertyOptional({ nullable: true })
  email!: string | null;

  @ApiPropertyOptional({ nullable: true })
  displayName!: string | null;

  @ApiPropertyOptional({ nullable: true })
  phone!: string | null;

  @ApiPropertyOptional({ nullable: true, example: 'ACTIVE' })
  status!: string | null;

  @ApiPropertyOptional({ nullable: true })
  lastLoginAt!: string | null;
}

export class SellerWorkspaceRetailActivationReadinessDto {
  @ApiProperty()
  canActivate!: boolean;

  @ApiProperty({ example: 'READY' })
  status!: 'READY' | 'BLOCKED';

  @ApiProperty({ isArray: true })
  blockers!: string[];

  @ApiProperty()
  branchCount!: number;

  @ApiProperty()
  managersAssignedCount!: number;

  @ApiProperty()
  operatorsAssignedCount!: number;

  @ApiProperty({ example: 'NOT_STARTED' })
  subscriptionState!: string;
}

export class SellerWorkspaceRetailContextDto {
  @ApiPropertyOptional({ nullable: true })
  tenantId!: number | null;

  @ApiPropertyOptional({ nullable: true })
  tenantName!: string | null;

  @ApiPropertyOptional({
    type: SellerWorkspaceRetailOnboardingProfileDto,
    nullable: true,
  })
  onboardingProfile!: SellerWorkspaceRetailOnboardingProfileDto | null;

  @ApiPropertyOptional({
    type: SellerWorkspaceRetailOwnerDto,
    nullable: true,
  })
  owner!: SellerWorkspaceRetailOwnerDto | null;

  @ApiPropertyOptional({
    type: SellerWorkspaceRetailActivationReadinessDto,
    nullable: true,
  })
  activationReadiness!: SellerWorkspaceRetailActivationReadinessDto | null;
}

export class SellerWorkspacePricingDto {
  @ApiProperty({ example: 3900 })
  amount!: number;

  @ApiProperty({ example: 'ETB' })
  currency!: string;

  @ApiProperty({ enum: TenantBillingInterval })
  billingInterval!: TenantBillingInterval;

  @ApiProperty({ example: 'EBIRR' })
  paymentMethod!: string;
}

export class SellerWorkspaceBranchWorkspaceDto {
  @ApiProperty()
  branchId!: number;

  @ApiProperty()
  branchName!: string;

  @ApiPropertyOptional({ nullable: true })
  branchCode!: string | null;

  @ApiPropertyOptional({ nullable: true, example: 'RETAIL' })
  serviceFormat!: string | null;

  @ApiPropertyOptional({ nullable: true })
  address!: string | null;

  @ApiPropertyOptional({ nullable: true })
  city!: string | null;

  @ApiPropertyOptional({ nullable: true })
  country!: string | null;

  @ApiPropertyOptional({ nullable: true })
  timezone!: string | null;

  @ApiProperty()
  role!: string;

  @ApiProperty()
  isOwner!: boolean;

  @ApiProperty()
  isTenantOwner!: boolean;

  @ApiProperty()
  isEquityPartner!: boolean;

  @ApiPropertyOptional({ nullable: true })
  retailTenantId!: number | null;

  @ApiPropertyOptional({ nullable: true })
  retailTenantName!: string | null;

  @ApiProperty({ example: 'ACTIVE' })
  workspaceStatus!: string;

  @ApiPropertyOptional({ enum: TenantSubscriptionStatus, nullable: true })
  subscriptionStatus!: TenantSubscriptionStatus | null;

  @ApiPropertyOptional({ nullable: true })
  planCode!: string | null;

  @ApiProperty()
  managerCount!: number;

  @ApiProperty()
  operatorCount!: number;

  @ApiProperty({ type: SellerWorkspaceRetailOwnerDto, isArray: true })
  assignedManagers!: SellerWorkspaceRetailOwnerDto[];

  @ApiProperty({ type: SellerWorkspaceRetailOwnerDto, isArray: true })
  assignedOperators!: SellerWorkspaceRetailOwnerDto[];

  @ApiPropertyOptional({ enum: PosUserFitCategory, nullable: true })
  tenantDefaultUserFit!: PosUserFitCategory | null;

  @ApiPropertyOptional({ enum: PosUserFitCategory, nullable: true })
  categoryOverrideUserFit!: PosUserFitCategory | null;

  @ApiProperty({ enum: RetailModule, isArray: true })
  modules!: RetailModule[];

  @ApiProperty({ type: SellerWorkspacePricingDto })
  pricing!: SellerWorkspacePricingDto;

  @ApiProperty()
  canStartActivation!: boolean;

  @ApiProperty({
    description:
      'The platform will accept a payment for this branch now — true for a closed workspace awaiting activation, and for an open branch on a live free trial.',
  })
  canPayNow!: boolean;

  @ApiProperty({ description: 'Open on the auto-provisioned free trial.' })
  isTrialWorkspace!: boolean;

  @ApiPropertyOptional({
    description:
      'Open for setup only: the branch has never been paid for, so nothing can be registered in Suuq POS until it is.',
  })
  salesLocked?: boolean;

  @ApiPropertyOptional({ nullable: true, type: Date })
  subscriptionEndsAt!: Date | null;

  @ApiProperty()
  canOpenNow!: boolean;

  @ApiProperty()
  joinedAt!: Date;

  @ApiProperty()
  productCount!: number;

  @ApiPropertyOptional({ nullable: true })
  phone!: string | null;

  @ApiPropertyOptional({ nullable: true })
  tinNumber!: string | null;

  @ApiPropertyOptional({
    nullable: true,
    description:
      'Default RETAIL marketplace category id pre-selected when adding products at this branch.',
  })
  defaultCategoryId?: number | null;

  @ApiPropertyOptional({
    nullable: true,
    description:
      'HOTEL standard checkout time as "HH:MM" 24h (e.g. "11:00", "11:30"). ' +
      'Seeds the folio default time and the early/late fee boundary. Null = 11:00 default.',
  })
  checkoutPolicyTime?: string | null;

  @ApiPropertyOptional({
    nullable: true,
    description: 'Register opening time "HH:MM" 24h EAT. Null = none.',
  })
  registerOpensAt?: string | null;

  @ApiPropertyOptional({
    nullable: true,
    description:
      'Register closing time "HH:MM" 24h EAT; open sessions close automatically. Null = none.',
  })
  registerClosesAt?: string | null;

  @ApiPropertyOptional({
    nullable: true,
    description:
      'Brand logo URL for this branch, shown in the register and on receipts.',
  })
  logoUrl?: string | null;

  @ApiPropertyOptional({
    nullable: true,
    description:
      "Where this branch's own operational email goes — enrolment applications " +
      'today. Null means the owner’s account address is used. Never published.',
  })
  notificationEmail?: string | null;

  @ApiPropertyOptional({
    description: 'Whether this branch charges tax (VAT) on sales.',
  })
  taxEnabled?: boolean;

  @ApiPropertyOptional({
    description:
      'Tax (VAT) rate as a FRACTION — 0.15 is 15%. Ignored while taxEnabled is false.',
  })
  taxRate?: number;

  @ApiPropertyOptional({
    description:
      'Whether catalog prices already contain the tax (inclusive) rather than ' +
      'having it added at checkout (exclusive, the default).',
  })
  taxInclusive?: boolean;

  @ApiPropertyOptional({
    description:
      'What this branch calls its tax on a receipt — VAT, TOT, Sales Tax. ' +
      'Null means VAT.',
    nullable: true,
  })
  taxName?: string | null;

  @ApiPropertyOptional({
    nullable: true,
    description:
      'Per-branch layout for the customizable Home page (widgets, order, ' +
      'quick-links, welcome note, branding). Null = per-format default.',
  })
  homeConfig?: BranchHomeConfig | null;

  @ApiPropertyOptional({
    description:
      'QSR: also print the customer copy every time an order is sent to the kitchen.',
  })
  qsrCustomerCopyOnSend?: boolean;

  @ApiPropertyOptional({
    description:
      'SCHOOL: a public school that collects no fees from its pupils.',
  })
  schoolFeeFree?: boolean;

  @ApiPropertyOptional({
    description: "SCHOOL: medium of instruction, 'so' or 'en'.",
  })
  schoolMedium?: string;

  @ApiPropertyOptional({
    nullable: true,
    description: 'Consumer store ID linked to this branch, if any.',
  })
  vendorStoreId!: number | null;

  @ApiPropertyOptional({
    nullable: true,
    description: 'Consumer store display name.',
  })
  consumerStoreName!: string | null;

  @ApiPropertyOptional({
    description:
      'Whether the linked consumer store is visible on the consumer app.',
  })
  isConsumerVisible!: boolean;
}

export class SellerWorkspaceBranchWorkspacesResponseDto {
  @ApiProperty({ type: SellerWorkspaceBranchWorkspaceDto, isArray: true })
  items!: SellerWorkspaceBranchWorkspaceDto[];
}

export class SellerWorkspaceChannelStatusDto {
  @ApiProperty()
  key!: string;

  @ApiProperty()
  label!: string;

  @ApiProperty()
  connected!: boolean;

  @ApiPropertyOptional({ nullable: true })
  detail!: string | null;
}

export class SellerWorkspaceOnboardingStepDto {
  @ApiProperty()
  key!: string;

  @ApiProperty()
  label!: string;

  @ApiProperty()
  completed!: boolean;

  @ApiPropertyOptional({ nullable: true })
  detail!: string | null;
}

export class SellerWorkspacePlanDefinitionDto {
  @ApiProperty({ enum: SellerPlanCode })
  code!: SellerPlanCode;

  @ApiProperty()
  label!: string;

  @ApiProperty()
  fit!: string;

  @ApiProperty()
  summary!: string;

  @ApiProperty({ isArray: true })
  capabilities!: string[];

  @ApiProperty()
  recommended!: boolean;

  @ApiProperty()
  current!: boolean;
}

export class SellerWorkspaceStateResponseDto {
  @ApiProperty()
  id!: number;

  @ApiProperty()
  ownerUserId!: number;

  @ApiPropertyOptional({ nullable: true })
  primaryVendorId!: number | null;

  @ApiPropertyOptional({ nullable: true })
  primaryRetailTenantId!: number | null;

  @ApiPropertyOptional({ enum: SellerPlanCode, nullable: true })
  selectedPlanCode!: SellerPlanCode | null;

  @ApiProperty({ enum: SellerWorkspaceBillingStatusDto })
  billingStatus!: SellerWorkspaceBillingStatusDto;

  @ApiProperty({ enum: SellerWorkspaceStatusDto })
  status!: SellerWorkspaceStatusDto;

  @ApiPropertyOptional({ nullable: true })
  planSelectedAt!: Date | null;

  @ApiPropertyOptional({ type: Object, nullable: true })
  onboardingState!: Record<string, any> | null;

  @ApiPropertyOptional({ type: Object, nullable: true })
  channelState!: Record<string, any> | null;

  @ApiPropertyOptional({ type: Object, nullable: true })
  metadata!: Record<string, any> | null;

  @ApiProperty()
  createdAt!: Date;

  @ApiProperty()
  updatedAt!: Date;
}

export class SellerWorkspaceProfileResponseDto {
  @ApiProperty({ type: SellerWorkspaceStateResponseDto })
  workspace!: SellerWorkspaceStateResponseDto;

  @ApiProperty({ type: SellerWorkspaceUserSummaryDto })
  user!: SellerWorkspaceUserSummaryDto;

  @ApiProperty({ type: SellerWorkspaceStoreSummaryDto, isArray: true })
  stores!: SellerWorkspaceStoreSummaryDto[];

  @ApiProperty({ type: SellerWorkspaceBranchSummaryDto, isArray: true })
  branches!: SellerWorkspaceBranchSummaryDto[];

  @ApiProperty({ type: SellerWorkspaceSubscriptionSummaryDto, isArray: true })
  subscriptions!: SellerWorkspaceSubscriptionSummaryDto[];

  @ApiProperty({ enum: SellerPlanCode })
  currentPlanCode!: SellerPlanCode;

  @ApiProperty({ enum: SellerPlanCode })
  recommendedPlanCode!: SellerPlanCode;

  @ApiProperty({ type: SellerWorkspaceChannelStatusDto, isArray: true })
  channels!: SellerWorkspaceChannelStatusDto[];

  @ApiProperty({ type: SellerWorkspaceOnboardingStepDto, isArray: true })
  onboarding!: SellerWorkspaceOnboardingStepDto[];

  @ApiPropertyOptional({
    type: SellerWorkspaceRetailContextDto,
    nullable: true,
  })
  primaryRetailContext!: SellerWorkspaceRetailContextDto | null;
}

export class SellerWorkspaceOverviewResponseDto {
  @ApiProperty({ type: SellerWorkspaceStateResponseDto })
  workspace!: SellerWorkspaceStateResponseDto;

  @ApiProperty()
  windowHours!: number;

  @ApiProperty()
  storeCount!: number;

  @ApiProperty()
  branchCount!: number;

  @ApiProperty()
  orderCount!: number;

  @ApiProperty()
  grossSales!: number;

  @ApiProperty()
  purchaseOrderCount!: number;

  @ApiProperty()
  openPurchaseOrderCount!: number;

  @ApiProperty()
  checkoutCount!: number;

  @ApiProperty()
  failedCheckoutCount!: number;

  @ApiProperty()
  syncJobCount!: number;

  @ApiProperty()
  failedSyncJobCount!: number;

  @ApiProperty()
  catalogProductCount!: number;

  @ApiProperty()
  registerSessionCount!: number;

  @ApiProperty({ enum: SellerPlanCode })
  currentPlanCode!: SellerPlanCode;

  @ApiProperty({ enum: SellerPlanCode })
  recommendedPlanCode!: SellerPlanCode;

  @ApiProperty({ type: SellerWorkspaceChannelStatusDto, isArray: true })
  channels!: SellerWorkspaceChannelStatusDto[];
}

export class SellerWorkspacePlansResponseDto {
  @ApiProperty({ type: SellerWorkspaceStateResponseDto })
  workspace!: SellerWorkspaceStateResponseDto;

  @ApiProperty({ enum: SellerPlanCode })
  currentPlanCode!: SellerPlanCode;

  @ApiProperty({ enum: SellerPlanCode })
  recommendedPlanCode!: SellerPlanCode;

  @ApiProperty({ type: SellerWorkspacePlanDefinitionDto, isArray: true })
  plans!: SellerWorkspacePlanDefinitionDto[];

  @ApiProperty({ type: SellerWorkspaceSubscriptionSummaryDto, isArray: true })
  subscriptions!: SellerWorkspaceSubscriptionSummaryDto[];

  @ApiProperty({ type: SellerWorkspaceOnboardingStepDto, isArray: true })
  onboarding!: SellerWorkspaceOnboardingStepDto[];

  @ApiPropertyOptional({
    type: SellerWorkspaceRetailContextDto,
    nullable: true,
  })
  primaryRetailContext!: SellerWorkspaceRetailContextDto | null;
}

export class SellerWorkspaceAccessDeniedResponseDto {
  @ApiProperty({ example: 403 })
  statusCode!: number;

  @ApiProperty({ example: 'SELLER_WORKSPACE_ACCESS_DENIED' })
  code!: string;

  @ApiProperty({
    example: 'This account is not linked to any seller store or POS workspace.',
  })
  message!: string;

  @ApiProperty({ example: 'Forbidden' })
  error!: string;
}
