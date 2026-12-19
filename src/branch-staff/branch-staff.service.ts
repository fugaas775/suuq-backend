import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { AuditService } from '../audit/audit.service';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { AssignBranchStaffDto } from './dto/assign-branch-staff.dto';
import { CreateBranchStaffManualAccountDto } from './dto/create-branch-staff-manual-account.dto';
import { LinkExistingBranchStaffDto } from './dto/link-existing-branch-staff.dto';
import { InviteBranchStaffDto } from './dto/invite-branch-staff.dto';
import {
  BranchStaffAssignment,
  BranchStaffCapability,
  BranchStaffRole,
} from './entities/branch-staff-assignment.entity';
import { BranchStaffInvite } from './entities/branch-staff-invite.entity';
import { Branch } from '../branches/entities/branch.entity';
import { BranchHomeConfig } from '../branches/entities/branch-home-config.type';
import { EmailService } from '../email/email.service';
import {
  isBranchWorkspaceOpen,
  RetailEntitlementsService,
} from '../retail/retail-entitlements.service';
import { RetailTenant } from '../retail/entities/retail-tenant.entity';
import { RetailModule } from '../retail/entities/tenant-module-entitlement.entity';
import {
  TenantBillingInterval,
  TenantSubscription,
  TenantSubscriptionStatus,
} from '../retail/entities/tenant-subscription.entity';
import { isPosSelfServeTrialSubscription } from '../retail/pos-self-serve-trial.policy';
import { PosSessionRevocationService } from '../auth/pos-session-revocation.service';
import { User } from '../users/entities/user.entity';
import {
  BranchPricingProfile,
  monthlyRateForBranch,
  subscriptionOptionsForBranch,
} from './pos-workspace-pricing';
import {
  buildUnlockPinFingerprint,
  isPinEligibleLane,
  isUnlockPinUniquePerBranch,
  OPERATOR_UNLOCK_PIN_NOT_ELIGIBLE_MESSAGE,
  isWeakUnlockPin,
  normalizeUnlockPin,
  OPERATOR_UNLOCK_PIN_LENGTH,
  OPERATOR_UNLOCK_PIN_PEPPER_ENV,
} from './pos-operator-pin.util';

export interface PosBranchSummary {
  branchId: number;
  branchName: string;
  branchCode: string | null;
  serviceFormat: string | null;
  address: string | null;
  city: string | null;
  country: string | null;
  timezone: string | null;
  role: BranchStaffRole;
  permissions: string[];
  assignedSurfaces: string[] | null;
  capabilities: string[];
  isOwner: boolean;
  isTenantOwner: boolean;
  retailTenantId: number | null;
  retailTenantName: string | null;
  modules: RetailModule[];
  /**
   * ACTIVE, or PAYMENT_REQUIRED for a branch that has never been paid for and
   * is open for setup with its till shut — see `salesLocked`.
   */
  workspaceStatus:
    | 'ACTIVE'
    | 'PAYMENT_REQUIRED'
    | 'EXPIRED'
    | 'PAST_DUE'
    | 'CANCELLED';
  /**
   * The branch opens, but nothing can be registered in Suuq POS until it is
   * paid for (pos-unpaid-setup.policy.ts). The web app hides the till on it.
   */
  salesLocked: boolean;
  subscriptionStatus: TenantSubscriptionStatus | null;
  planCode: string | null;
  /** End of the current subscription period; drives the free-trial countdown. */
  subscriptionEndsAt: Date | null;
  /** True while this branch is open on the auto-provisioned free trial. */
  isTrialWorkspace: boolean;
  canStartActivation: boolean;
  /**
   * The platform will accept a payment for this branch right now. True wherever
   * canStartActivation is (the workspace is closed until paid), PLUS a live free
   * trial — which is open, so it is NOT an activation candidate, but its owner
   * may still convert early instead of waiting to be locked out.
   */
  canPayNow: boolean;
  canOpenNow: boolean;
  joinedAt: Date;
  phone: string | null;
  tinNumber: string | null;
  defaultCategoryId: number | null;
  checkoutPolicyTime: string | null;
  registerOpensAt: string | null;
  registerClosesAt: string | null;
  logoUrl: string | null;
  notificationEmail: string | null;
  taxEnabled: boolean;
  taxRate: number;
  taxInclusive: boolean;
  taxName: string | null;
  homeConfig: BranchHomeConfig | null;
  qsrCustomerCopyOnSend: boolean;
  schoolFeeFree: boolean;
  schoolMedium: string;
  posExperienceProfileCode: string | null;
}

export interface PosWorkspaceActivationCandidate {
  branchId: number;
  branchName: string;
  branchCode: string | null;
  serviceFormat: string | null;
  address: string | null;
  city: string | null;
  country: string | null;
  timezone: string | null;
  phone: string | null;
  tinNumber: string | null;
  defaultCategoryId: number | null;
  checkoutPolicyTime: string | null;
  registerOpensAt: string | null;
  registerClosesAt: string | null;
  logoUrl: string | null;
  notificationEmail: string | null;
  taxEnabled: boolean;
  taxRate: number;
  taxInclusive: boolean;
  taxName: string | null;
  homeConfig: BranchHomeConfig | null;
  qsrCustomerCopyOnSend: boolean;
  schoolFeeFree: boolean;
  schoolMedium: string;
  role: BranchStaffRole;
  permissions: string[];
  assignedSurfaces: string[] | null;
  capabilities: string[];
  isOwner: boolean;
  isTenantOwner: boolean;
  retailTenantId: number | null;
  retailTenantName: string | null;
  workspaceStatus:
    | 'TENANT_SETUP_REQUIRED'
    | 'TENANT_INACTIVE'
    | 'MODULE_SETUP_REQUIRED'
    | 'PAYMENT_REQUIRED'
    | 'PAST_DUE'
    | 'EXPIRED'
    | 'CANCELLED';
  subscriptionStatus: TenantSubscriptionStatus | null;
  planCode: string | null;
  canStartActivation: boolean;
  /** Mirrors canStartActivation here — a candidate is closed until it is paid. */
  canPayNow: boolean;
  canOpenNow: boolean;
  activationBlockers: string[];
  pricing: {
    amount: number;
    currency: string;
    billingInterval: TenantBillingInterval;
    paymentMethod: string;
    subscriptionOptions: Array<{
      period: 'MONTHLY' | 'ONE_YEAR';
      months: number;
      amount: number;
      currency: string;
      label: string;
      planCode: string;
    }>;
  };
}

export interface PosBranchRosterPersonSummary {
  userId: number | null;
  email: string | null;
  displayName: string | null;
  isOwner: boolean;
}

export interface PosBranchRosterSummary {
  branchId: number;
  managerCount: number;
  operatorCount: number;
  assignedManagers: PosBranchRosterPersonSummary[];
  assignedOperators: PosBranchRosterPersonSummary[];
}

export interface PosPortalSupportDiagnostic {
  searchedEmail: string;
  user: {
    id: number;
    email: string;
    roles: string[];
    displayName: string | null;
  } | null;
  branchAssignments: PosBranchSummary[];
  workspaceActivationCandidates: PosWorkspaceActivationCandidate[];
  summary: {
    status:
      | 'USER_NOT_FOUND'
      | 'ACTIVE_BRANCH_ACCESS'
      | 'ACTIVATION_REQUIRED'
      | 'NO_BRANCH_ACCESS';
    branchAssignmentCount: number;
    activationCandidateCount: number;
    canOpenNow: boolean;
    likelyRootCause: string | null;
    recommendedActions: string[];
  };
}

const POS_WORKSPACE_MONTHLY_PRICE = 3900;
const POS_WORKSPACE_CURRENCY = 'ETB';
// Paid by a transfer the owner makes (Ebirr or CBE) and an admin verifies.
const POS_WORKSPACE_PAYMENT_METHOD = 'TRANSFER';

/**
 * Clean a staff row's permission codes before anything is decided on them.
 *
 * `permissions` is a `simple-array` — one TEXT column split on commas — and a
 * value written as a Postgres array literal survives the write intact and then
 * splits into rubbish: `{"OPEN_REGISTER,…,SETTLE_FEE_PAYMENT",VIEW_FOLIO,
 * VIEW_FOLIO_BOARD}` becomes `{"OPEN_REGISTER`, the middle codes, and
 * `VIEW_FOLIO_BOARD}`. The first and last codes in the list are silently lost:
 * they no longer equal-match anything the guard requires. Three SMAG School
 * (#128) cashier rows are stored that way — their operator could not open a
 * register session all week, because OPEN_REGISTER happened to be first.
 *
 * This is deliberately the single place both halves of the decision read
 * through: the token's `permissions` claim and the roster the register renders
 * its buttons from are built from this same summary. Sanitising anywhere else
 * would fix one and leave the other, which is the exact failure this class of
 * bug is made of — a till showing a button the server will refuse.
 *
 * Codes are `A-Z0-9_` by construction (see PosRegisterPermission), so anything
 * outside that is damage rather than a permission we do not know about yet.
 */
function sanitizePermissionCodes(codes: Iterable<string>): string[] {
  const cleaned = new Set<string>();
  for (const raw of codes) {
    const code = String(raw ?? '')
      .replace(/[^A-Za-z0-9_]/g, '')
      .trim()
      .toUpperCase();
    if (code) {
      cleaned.add(code);
    }
  }
  return Array.from(cleaned).sort();
}
@Injectable()
export class BranchStaffService {
  private readonly logger = new Logger(BranchStaffService.name);

  constructor(
    @InjectRepository(BranchStaffAssignment)
    private readonly assignmentsRepository: Repository<BranchStaffAssignment>,
    @InjectRepository(BranchStaffInvite)
    private readonly invitesRepository: Repository<BranchStaffInvite>,
    @InjectRepository(Branch)
    private readonly branchesRepository: Repository<Branch>,
    @InjectRepository(RetailTenant)
    private readonly retailTenantsRepository: Repository<RetailTenant>,
    @InjectRepository(User)
    private readonly usersRepository: Repository<User>,
    @InjectRepository(TenantSubscription)
    private readonly tenantSubscriptionsRepository: Repository<TenantSubscription>,
    private readonly emailService: EmailService,
    private readonly retailEntitlementsService: RetailEntitlementsService,
    private readonly auditService: AuditService,
    private readonly revocationService: PosSessionRevocationService,
    private readonly configService: ConfigService,
  ) {}

  async assertCanManageBranchStaff(
    user: {
      id?: number | null;
      roles?: string[];
    },
    branchId: number,
  ) {
    const normalizedRoles = Array.isArray(user?.roles)
      ? user.roles.map((role) => String(role || '').toUpperCase())
      : [];

    if (
      normalizedRoles.includes('SUPER_ADMIN') ||
      normalizedRoles.includes('ADMIN')
    ) {
      return;
    }

    if (!user?.id) {
      throw new ForbiddenException(
        'Branch staff management access was denied.',
      );
    }

    const [ownedBranch, managerAssignment] = await Promise.all([
      this.branchesRepository.findOne({
        where: { id: branchId, ownerId: user.id, isActive: true },
        select: { id: true },
      }),
      this.assignmentsRepository.findOne({
        where: {
          branchId,
          userId: user.id,
          isActive: true,
          role: BranchStaffRole.MANAGER,
        },
        select: { id: true, capabilities: true },
      }),
    ]);

    const managerCapabilities = Array.isArray(managerAssignment?.capabilities)
      ? managerAssignment.capabilities
      : [];

    if (
      ownedBranch ||
      managerCapabilities.includes(BranchStaffCapability.MANAGE_BRANCH_STAFF)
    ) {
      return;
    }

    throw new ForbiddenException('Branch staff management access was denied.');
  }

  async assign(
    branchId: number,
    dto: AssignBranchStaffDto,
    actor?: { id?: number | null; email?: string | null },
  ) {
    const result = await this.upsertAssignment(
      branchId,
      dto.userId,
      dto.role,
      dto.permissions ?? [],
      dto.assignedSurfaces ?? null,
      dto.capabilities ?? [],
    );

    await this.logManagerChangeIfNeeded({
      branchId,
      actor,
      userId: dto.userId,
      previousRole: result.previousRole,
      nextRole: result.assignment.role,
      changeType:
        result.previousRole === BranchStaffRole.MANAGER
          ? 'UPDATED'
          : 'ASSIGNED',
    });

    return result.assignment;
  }

  async findByBranch(branchId: number) {
    return this.assignmentsRepository.find({
      where: { branchId, isActive: true },
      order: { createdAt: 'DESC' },
      relations: { user: true, branch: true },
    });
  }

  /**
   * Lightweight roster of stylists/operators visible to any active branch
   * member. Used by the POS register to populate the stylist attribution
   * dropdown without requiring staff-management permissions.
   */
  async findStylistRoster(
    branchId: number,
    laneCodes: string[],
  ): Promise<{ userId: number; displayName: string; hasPin: boolean }[]> {
    const normalizedCodes = laneCodes.map((c) => c.trim().toUpperCase());
    const assignments = await this.assignmentsRepository.find({
      where: { branchId, isActive: true },
      relations: { user: true },
      select: {
        id: true,
        userId: true,
        posExperienceProfileCode: true,
        unlockPinHash: true,
        user: { id: true, displayName: true, posUsername: true },
      },
    });
    /* The name on a tile is the STAFF record's, where the login is joined to
       one. The lock screen showed the login's own name, and the two drift:
       at SMAQ the login "Teacher X" belongs to the teacher the staff list
       calls Khaalid, who was told to tap a name that is not his (owner
       2026-12-13: "not aligned with the staff"). A login whose every staff
       row is marked as left gets no tile — they no longer work here. A login
       joined to nobody keeps its own name, as before. Read raw and guarded:
       a roster that cannot read the staff list still lists the logins. */
    const staffByUser = new Map<number, { name: string; left: boolean }>();
    // A school's teachers only: a salon's stylists and a café's waiters are
    // listed by this same read, under the names their tickets already carry.
    const forSchool = normalizedCodes.includes('SCHOOL_TEACHER');
    try {
      if (!forSchool) throw new Error('not a school roster');
      const rows: Array<{
        userId: number;
        fullName: string | null;
        status: string | null;
      }> = await this.assignmentsRepository.manager.query(
        `SELECT "userId", "fullName", status FROM pos_branch_employees WHERE "branchId" = $1 AND "userId" IS NOT NULL`,
        [branchId],
      );
      for (const row of rows) {
        const id = Number(row.userId);
        const active = String(row.status || '').toUpperCase() !== 'INACTIVE';
        const seen = staffByUser.get(id);
        // An active row wins over a row for the same person marked as left.
        if (!seen || (seen.left && active)) {
          staffByUser.set(id, {
            name: String(row.fullName || '').trim(),
            left: !active,
          });
        }
      }
    } catch {
      staffByUser.clear();
    }
    return assignments
      .filter((a) =>
        normalizedCodes.includes(
          String(a.posExperienceProfileCode || '').toUpperCase(),
        ),
      )
      .filter((a) => !staffByUser.get(Number(a.userId))?.left)
      .map((a) => ({
        userId: a.userId,
        displayName:
          staffByUser.get(Number(a.userId))?.name ||
          a.user?.displayName?.trim() ||
          a.user?.posUsername?.trim() ||
          '',
        username: a.user?.posUsername?.trim() || '',
        // Lets the register lock screen show a waiter who has not been given a
        // PIN yet as a disabled tile, rather than hiding them and leaving the
        // manager wondering who is still unset. Never exposes the PIN itself.
        hasPin: Boolean(a.unlockPinHash),
      }))
      .filter((s) => s.displayName);
  }

  async assertIsBranchMember(
    user: { id?: number | null; roles?: string[] },
    branchId: number,
  ) {
    const normalizedRoles = Array.isArray(user?.roles)
      ? user.roles.map((r) => String(r || '').toUpperCase())
      : [];
    if (
      normalizedRoles.includes('SUPER_ADMIN') ||
      normalizedRoles.includes('ADMIN')
    ) {
      return;
    }
    if (!user?.id) {
      throw new ForbiddenException('Branch access denied.');
    }
    const assignment = await this.assignmentsRepository.findOne({
      where: { branchId, userId: user.id, isActive: true },
      select: { id: true },
    });
    if (assignment) return;
    /* The branch's owner is a member whether or not a roster row says so —
       the same rule RetailEntitlementsService.isUserActiveBranchMember reads.
       A vendor owner used to pass above on the ADMIN derived from VENDOR;
       that derivation is gone, and an owner with no staff row must not lose
       their own roster. */
    const branch = await this.branchesRepository.findOne({
      where: { id: branchId },
      select: { id: true, ownerId: true },
    });
    if (branch?.ownerId != null && Number(branch.ownerId) === Number(user.id)) {
      return;
    }
    throw new ForbiddenException('Branch access denied.');
  }

  async invite(
    branchId: number,
    dto: InviteBranchStaffDto,
    actor?: { id?: number | null; email?: string | null },
  ) {
    const branch = await this.branchesRepository.findOne({
      where: { id: branchId, isActive: true },
      select: { id: true, name: true },
    });

    if (!branch) {
      throw new NotFoundException('Branch not found.');
    }

    const normalizedEmail = this.normalizeEmail(dto.email);
    const normalizedPermissions = this.normalizePermissions(dto.permissions);
    const existingUser = await this.usersRepository.findOne({
      where: { email: normalizedEmail },
      select: { id: true, email: true },
    });
    const existingInvite = await this.invitesRepository.findOne({
      where: { branchId, email: normalizedEmail },
    });

    if (existingUser) {
      const result = await this.upsertAssignment(
        branchId,
        existingUser.id,
        dto.role,
        normalizedPermissions,
      );

      const linkedInvite = this.invitesRepository.create({
        ...(existingInvite ?? {}),
        branchId,
        email: normalizedEmail,
        role: dto.role,
        permissions: normalizedPermissions,
        invitedByUserId: actor?.id ?? null,
        acceptedByUserId: existingUser.id,
        acceptedAt: new Date(),
        isActive: false,
      });
      const savedInvite = await this.invitesRepository.save(linkedInvite);

      await this.sendInvitationEmail({
        email: normalizedEmail,
        branchName: branch.name,
        isExistingUser: true,
      });

      await this.logManagerChangeIfNeeded({
        branchId,
        actor,
        userId: existingUser.id,
        email: normalizedEmail,
        previousRole: result.previousRole,
        nextRole: result.assignment.role,
        changeType:
          result.previousRole === BranchStaffRole.MANAGER
            ? 'UPDATED'
            : 'INVITED',
      });

      return {
        status: 'LINKED_EXISTING_USER' as const,
        invite: savedInvite,
        assignment: result.assignment,
      };
    }

    const invite = this.invitesRepository.create({
      ...(existingInvite ?? {}),
      branchId,
      email: normalizedEmail,
      role: dto.role,
      permissions: normalizedPermissions,
      invitedByUserId: actor?.id ?? null,
      acceptedByUserId: null,
      acceptedAt: null,
      isActive: true,
    });
    const savedInvite = await this.invitesRepository.save(invite);

    await this.sendInvitationEmail({
      email: normalizedEmail,
      branchName: branch.name,
      isExistingUser: false,
    });

    await this.logManagerChangeIfNeeded({
      branchId,
      actor,
      email: normalizedEmail,
      previousRole: null,
      nextRole: dto.role,
      changeType: 'INVITED',
    });

    return {
      status: 'PENDING_SIGNUP' as const,
      invite: savedInvite,
      assignment: null,
    };
  }

  async findInvitesByBranch(branchId: number) {
    return this.invitesRepository.find({
      where: { branchId, isActive: true },
      order: { createdAt: 'DESC' },
    });
  }

  async resendInvite(
    branchId: number,
    inviteId: number,
    actor?: { id?: number | null; email?: string | null },
  ) {
    const invite = await this.invitesRepository.findOne({
      where: { id: inviteId, branchId, isActive: true },
      relations: { branch: true },
    });

    if (!invite) {
      throw new NotFoundException('Active branch invite not found.');
    }

    invite.invitedByUserId = actor?.id ?? invite.invitedByUserId ?? null;
    const savedInvite = await this.invitesRepository.save(invite);

    await this.sendInvitationEmail({
      email: invite.email,
      branchName: invite.branch?.name || `Branch ${branchId}`,
      isExistingUser: false,
    });

    return {
      status: 'RESENT' as const,
      invite: savedInvite,
    };
  }

  async revokeInvite(branchId: number, inviteId: number) {
    const invite = await this.invitesRepository.findOne({
      where: { id: inviteId, branchId, isActive: true },
    });

    if (!invite) {
      throw new NotFoundException('Active branch invite not found.');
    }

    invite.isActive = false;
    const savedInvite = await this.invitesRepository.save(invite);

    return {
      status: 'REVOKED' as const,
      invite: savedInvite,
    };
  }

  async unassign(
    branchId: number,
    userId: number,
    actor?: { id?: number | null; email?: string | null },
  ) {
    const assignment = await this.assignmentsRepository.findOne({
      where: { branchId, userId, isActive: true },
      relations: { user: true },
    });

    if (!assignment) {
      throw new NotFoundException('Active branch staff assignment not found.');
    }

    // Use update() instead of save() to avoid TypeORM nulling the userId FK
    // column when saving an entity that was loaded with a joined relation.
    await this.assignmentsRepository.update(
      { id: assignment.id },
      { isActive: false },
    );
    assignment.isActive = false;

    await this.logManagerChangeIfNeeded({
      branchId,
      actor,
      userId,
      email: assignment.user?.email ?? null,
      previousRole: assignment.role,
      nextRole: null,
      changeType: 'REMOVED',
    });

    return assignment;
  }

  async getPosBranchSummariesForUser(user: {
    id: number;
    roles?: string[];
  }): Promise<PosBranchSummary[]> {
    const byBranchId = await this.collectPosBranchAccessForUser(user);

    // Batched deliberately. This used to call getBranchWorkspaceStatus (four
    // queries) once per branch inside an unbounded Promise.all — at 57 live
    // branches that drained the worker's ten-connection pg pool and timed out
    // whatever else it was serving. A branch missing from the map is one the
    // per-branch version would have thrown NotFoundException for, which this
    // path has always treated as "skip".
    const workspaceByBranchId =
      await this.retailEntitlementsService.getBranchWorkspaceStatusMany(
        Array.from(byBranchId.keys()),
      );

    const scopedBranches = Array.from(byBranchId.values()).map((summary) => {
      const workspace = workspaceByBranchId.get(summary.branchId);

      if (!workspace || !isBranchWorkspaceOpen(workspace)) {
        return null;
      }

      const salesLocked = workspace.salesLocked === true;
      const canManageWorkspace =
        summary.isOwner ||
        summary.isTenantOwner ||
        summary.role === BranchStaffRole.MANAGER;

      const modules = workspace.entitlements
        .map((entry) => entry.module)
        .sort((left, right) => left.localeCompare(right));

      if (!modules.includes(RetailModule.POS_CORE)) {
        return null;
      }

      return {
        ...summary,
        retailTenantId: workspace.tenant?.id ?? summary.retailTenantId,
        retailTenantName: workspace.tenant?.name ?? summary.retailTenantName,
        modules,
        // The truth about the money is kept: PAYMENT_REQUIRED for a branch
        // never paid for, EXPIRED / PAST_DUE / CANCELLED for a lapsed one.
        workspaceStatus: (salesLocked
          ? workspace.workspaceStatus
          : 'ACTIVE') as PosBranchSummary['workspaceStatus'],
        salesLocked,
        subscriptionStatus: workspace.subscription?.status ?? null,
        planCode: workspace.subscription?.planCode ?? null,
        // Lets POS-S count down a free trial (see pos-self-serve-trial.policy)
        // instead of the branch silently locking out when it lapses.
        subscriptionEndsAt: workspace.subscription?.endsAt ?? null,
        isTrialWorkspace: isPosSelfServeTrialSubscription(
          workspace.subscription,
        ),
        canStartActivation: false,
        // Only ACTIVE workspaces reach here, and a self-serve trial reports
        // ACTIVE only while it is still live — so a trial row here is by
        // construction a convertible one. Owners and managers may pay for it
        // early; operators may not.
        //
        // A never-paid branch is the other open-but-unpaid case: it is here
        // (open for setup) rather than among the activation candidates, so its
        // first payment rides the same flag.
        canPayNow:
          (salesLocked ||
            isPosSelfServeTrialSubscription(workspace.subscription)) &&
          canManageWorkspace,
        canOpenNow: true,
      };
    });

    return scopedBranches.filter((summary): summary is PosBranchSummary => {
      return summary != null;
    });
  }

  async getPosWorkspaceActivationCandidatesForUser(user: {
    id: number;
    roles?: string[];
  }): Promise<PosWorkspaceActivationCandidate[]> {
    const byBranchId = await this.collectPosBranchAccessForUser(user);
    // Batched for the same reason as getPosBranchSummariesForUser — the two ran
    // back to back on every Seller HQ load, so this was the second half of the
    // ~450-query fan-out that starved the pool. A branch absent from the map
    // had no resolvable branch or tenant row; skipping it beats failing the
    // whole list, which is what the per-branch NotFoundException used to do.
    const workspaceByBranchId =
      await this.retailEntitlementsService.getBranchWorkspaceStatusMany(
        Array.from(byBranchId.keys()),
      );
    const activationCandidates = Array.from(byBranchId.values()).map(
      (summary) => {
        const workspace = workspaceByBranchId.get(summary.branchId);
        if (!workspace) {
          return null;
        }
        const canManageWorkspace =
          summary.isOwner ||
          summary.isTenantOwner ||
          summary.role === BranchStaffRole.MANAGER;
        const canStartActivation =
          canManageWorkspace &&
          ['PAYMENT_REQUIRED', 'PAST_DUE', 'EXPIRED', 'CANCELLED'].includes(
            workspace.workspaceStatus,
          );

        // An ACTIVE workspace is NOT an activation candidate, and this drop must
        // stay even though a live trial is ACTIVE-but-unpaid. Seller HQ builds
        // its branch list as [...activeBranches, ...activationCandidates], so a
        // branch appearing in both returns two DTO rows for one branchId.
        // Early payment for a trial rides `canPayNow` on the branch summary
        // instead — see getPayableActivationCandidate.
        //
        // A never-paid branch open for setup is dropped for the same reason: it
        // is listed among the open branches, and pays through `canPayNow` there.
        if (isBranchWorkspaceOpen(workspace)) {
          return null;
        }

        return {
          branchId: summary.branchId,
          branchName: summary.branchName,
          branchCode: summary.branchCode,
          serviceFormat: summary.serviceFormat,
          address: summary.address ?? null,
          city: summary.city ?? null,
          country: summary.country ?? null,
          timezone: summary.timezone ?? null,
          phone: summary.phone ?? null,
          tinNumber: summary.tinNumber ?? null,
          defaultCategoryId: summary.defaultCategoryId ?? null,
          checkoutPolicyTime: summary.checkoutPolicyTime ?? null,
          registerOpensAt: summary.registerOpensAt ?? null,
          registerClosesAt: summary.registerClosesAt ?? null,
          logoUrl: summary.logoUrl ?? null,
          notificationEmail: summary.notificationEmail ?? null,
          taxEnabled: Boolean(summary.taxEnabled),
          taxRate: Number(summary.taxRate ?? 0.15),
          taxInclusive: Boolean(summary.taxInclusive),
          taxName: summary.taxName ?? null,
          homeConfig: summary.homeConfig ?? null,
          qsrCustomerCopyOnSend: Boolean(summary.qsrCustomerCopyOnSend),
          schoolFeeFree: Boolean(summary.schoolFeeFree),
          schoolMedium: summary.schoolMedium === 'en' ? 'en' : 'so',
          role: summary.role,
          isOwner: summary.isOwner,
          isTenantOwner: summary.isTenantOwner,
          retailTenantId: workspace.tenant?.id ?? summary.retailTenantId,
          retailTenantName: workspace.tenant?.name ?? summary.retailTenantName,
          workspaceStatus: workspace.workspaceStatus,
          subscriptionStatus: workspace.subscription?.status ?? null,
          planCode: workspace.subscription?.planCode ?? null,
          canStartActivation,
          canPayNow: canStartActivation,
          canOpenNow: false,
          activationBlockers: this.describeActivationBlockers(workspace),
          pricing: this.getPosWorkspacePricing(workspace.branch),
        };
      },
    );

    return activationCandidates.filter(
      (candidate): candidate is PosWorkspaceActivationCandidate =>
        candidate != null,
    );
  }

  async getAdminPosAccessForUser(userId: number) {
    const user = await this.usersRepository.findOne({
      where: { id: userId },
      select: { id: true, roles: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const [branchAssignments, workspaceActivationCandidates] =
      await Promise.all([
        this.getPosBranchSummariesForUser(user),
        this.getPosWorkspaceActivationCandidatesForUser(user),
      ]);

    return {
      branchAssignments,
      workspaceActivationCandidates,
    };
  }

  async getPortalAccessDiagnosticsByEmail(
    email: string,
  ): Promise<PosPortalSupportDiagnostic> {
    const normalizedEmail = this.normalizeEmail(email);
    const user = await this.usersRepository.findOne({
      where: { email: normalizedEmail },
      select: {
        id: true,
        email: true,
        roles: true,
        displayName: true,
      },
    });

    if (!user) {
      return {
        searchedEmail: normalizedEmail,
        user: null,
        branchAssignments: [],
        workspaceActivationCandidates: [],
        summary: {
          status: 'USER_NOT_FOUND',
          branchAssignmentCount: 0,
          activationCandidateCount: 0,
          canOpenNow: false,
          likelyRootCause: 'No user record matches this email address.',
          recommendedActions: [
            'Confirm the operator signed in with the exact invited or owner email address.',
            'If the account should exist, ask the user to retry sign-in or create the account first.',
          ],
        },
      };
    }

    const [branchAssignments, workspaceActivationCandidates] =
      await Promise.all([
        this.getPosBranchSummariesForUser({ id: user.id, roles: user.roles }),
        this.getPosWorkspaceActivationCandidatesForUser({
          id: user.id,
          roles: user.roles,
        }),
      ]);

    const hasActiveBranchAccess = branchAssignments.length > 0;
    const hasActivationCandidates = workspaceActivationCandidates.length > 0;
    const primaryCandidate = workspaceActivationCandidates[0] || null;

    return {
      searchedEmail: normalizedEmail,
      user: {
        id: user.id,
        email: user.email,
        roles: Array.isArray(user.roles) ? user.roles : [],
        displayName: user.displayName ?? null,
      },
      branchAssignments,
      workspaceActivationCandidates,
      summary: {
        status: hasActiveBranchAccess
          ? 'ACTIVE_BRANCH_ACCESS'
          : hasActivationCandidates
            ? 'ACTIVATION_REQUIRED'
            : 'NO_BRANCH_ACCESS',
        branchAssignmentCount: branchAssignments.length,
        activationCandidateCount: workspaceActivationCandidates.length,
        canOpenNow: hasActiveBranchAccess,
        likelyRootCause: hasActiveBranchAccess
          ? 'The user already has at least one active POS branch workspace.'
          : primaryCandidate?.activationBlockers?.[0] ||
            (hasActivationCandidates
              ? 'The user is linked to a branch, but activation is still incomplete.'
              : 'The user has no active branch assignment or openable POS workspace.'),
        recommendedActions: this.buildPortalDiagnosticActions({
          hasActiveBranchAccess,
          hasActivationCandidates,
          primaryCandidate,
        }),
      },
    };
  }

  async getBranchRosterSummaries(
    branchIds: number[],
  ): Promise<PosBranchRosterSummary[]> {
    const resolvedBranchIds = Array.from(
      new Set(
        (branchIds ?? []).filter((branchId): branchId is number =>
          Number.isInteger(branchId),
        ),
      ),
    );

    if (!resolvedBranchIds.length) {
      return [];
    }

    const [branches, assignments] = await Promise.all([
      this.branchesRepository.find({
        where: { id: In(resolvedBranchIds) },
        relations: { owner: true },
      }),
      this.assignmentsRepository.find({
        where: { branchId: In(resolvedBranchIds), isActive: true },
        relations: { user: true },
      }),
    ]);

    const rosterByBranchId = new Map<number, PosBranchRosterSummary>();

    for (const branch of branches) {
      const assignedManagers: PosBranchRosterPersonSummary[] = [];

      if (branch.owner) {
        assignedManagers.push({
          userId: branch.owner.id,
          email: branch.owner.email ?? null,
          displayName:
            branch.owner.displayName ?? branch.owner.contactName ?? null,
          isOwner: true,
        });
      }

      rosterByBranchId.set(branch.id, {
        branchId: branch.id,
        managerCount: assignedManagers.length,
        operatorCount: 0,
        assignedManagers,
        assignedOperators: [],
      });
    }

    for (const assignment of assignments) {
      const current = rosterByBranchId.get(assignment.branchId) || {
        branchId: assignment.branchId,
        managerCount: 0,
        operatorCount: 0,
        assignedManagers: [],
        assignedOperators: [],
      };
      const person = {
        userId: assignment.user?.id ?? assignment.userId ?? null,
        email: assignment.user?.email ?? null,
        displayName:
          assignment.user?.displayName ?? assignment.user?.contactName ?? null,
        isOwner: false,
      };

      if (assignment.role === BranchStaffRole.MANAGER) {
        if (
          !current.assignedManagers.some(
            (entry) =>
              entry.userId === person.userId && entry.email === person.email,
          )
        ) {
          current.assignedManagers.push(person);
        }
      } else if (
        !current.assignedOperators.some(
          (entry) =>
            entry.userId === person.userId && entry.email === person.email,
        )
      ) {
        current.assignedOperators.push(person);
      }

      current.managerCount = current.assignedManagers.length;
      current.operatorCount = current.assignedOperators.length;
      rosterByBranchId.set(assignment.branchId, current);
    }

    return resolvedBranchIds.map((branchId) => {
      return (
        rosterByBranchId.get(branchId) || {
          branchId,
          managerCount: 0,
          operatorCount: 0,
          assignedManagers: [],
          assignedOperators: [],
        }
      );
    });
  }

  getPosWorkspacePricing(
    branch?: BranchPricingProfile | null,
  ): PosWorkspaceActivationCandidate['pricing'] {
    // Effective monthly price is 3,900 ETB; derived metrics such as
    // equity-partner payouts (1/2 = 1,950 ETB) scale with it. The activation
    // surface should additionally show the per-period totals from
    // `subscriptionOptions` and let the user pick 6 months or 1 year.
    return {
      // With a branch, its own price: a school's rate, less any discount.
      amount: branch
        ? monthlyRateForBranch(branch)
        : POS_WORKSPACE_MONTHLY_PRICE,
      currency: POS_WORKSPACE_CURRENCY,
      billingInterval: TenantBillingInterval.MONTHLY,
      paymentMethod: POS_WORKSPACE_PAYMENT_METHOD,
      subscriptionOptions: subscriptionOptionsForBranch(branch).map(
        (option) => ({
          period: option.period,
          months: option.months,
          amount: option.amount,
          currency: option.currency,
          label: option.label,
          planCode: option.planCode,
        }),
      ),
    };
  }

  private describeActivationBlockers(workspace: {
    workspaceStatus:
      | 'ACTIVE'
      | 'TENANT_SETUP_REQUIRED'
      | 'TENANT_INACTIVE'
      | 'MODULE_SETUP_REQUIRED'
      | 'PAYMENT_REQUIRED'
      | 'PAST_DUE'
      | 'EXPIRED'
      | 'CANCELLED';
    subscription: { status?: TenantSubscriptionStatus | null } | null;
    branch?: { serviceFormat?: string | null };
    governance?: { activationReadiness?: { blockers?: string[] } } | null;
  }) {
    const blockers: string[] = [];

    if (
      workspace.workspaceStatus === 'PAYMENT_REQUIRED' &&
      !workspace.subscription
    ) {
      blockers.push(
        'Complete the first monthly billing activation for this branch workspace.',
      );
    }

    if (workspace.workspaceStatus === 'PAST_DUE') {
      blockers.push(
        'This branch workspace has a past-due monthly billing balance.',
      );
    }

    if (workspace.workspaceStatus === 'EXPIRED') {
      blockers.push(
        'This branch workspace subscription expired and must be reactivated.',
      );
    }

    if (workspace.workspaceStatus === 'CANCELLED') {
      blockers.push(
        'This branch workspace subscription was cancelled and must be reactivated.',
      );
    }

    if (workspace.workspaceStatus === 'MODULE_SETUP_REQUIRED') {
      blockers.push(
        'POS_CORE entitlement must be enabled before this branch can open in POS-S.',
      );
    }

    if (workspace.workspaceStatus === 'TENANT_SETUP_REQUIRED') {
      blockers.push('This branch is not linked to a retail tenant yet.');
    }

    if (workspace.workspaceStatus === 'TENANT_INACTIVE') {
      blockers.push('The linked retail tenant is inactive.');
    }

    if (!String(workspace.branch?.serviceFormat || '').trim()) {
      blockers.push(
        'Set a branch service format such as RETAIL before starting activation.',
      );
    }

    const govBlockers =
      workspace.governance?.activationReadiness?.blockers || [];
    const hasServiceFormat = Boolean(workspace.branch?.serviceFormat);
    blockers.push(
      ...govBlockers.filter(
        (b) =>
          !(
            hasServiceFormat &&
            (b === 'Choose a primary retail category.' ||
              b === 'Choose a POS fit category.')
          ),
      ),
    );

    return Array.from(new Set(blockers.filter(Boolean)));
  }

  private buildPortalDiagnosticActions(params: {
    hasActiveBranchAccess: boolean;
    hasActivationCandidates: boolean;
    primaryCandidate: PosWorkspaceActivationCandidate | null;
  }) {
    if (params.hasActiveBranchAccess) {
      return [
        'Ask the user to retry sign-in or refresh the POS frontend if they still cannot enter POS-S.',
        'If sign-in still fails, inspect the browser network response for /api/pos-portal/auth/google or /login.',
      ];
    }

    if (params.hasActivationCandidates) {
      return Array.from(
        new Set([
          ...(params.primaryCandidate?.activationBlockers || []),
          'Finish billing activation for the selected branch workspace.',
          'If this is a legacy self-serve branch, backfill the missing serviceFormat before retrying activation.',
        ]),
      );
    }

    return [
      'Confirm the user was invited or assigned to the correct branch workspace.',
      'If this should be the tenant owner, create the first self-serve POS workspace before retrying sign-in.',
    ];
  }

  private async collectPosBranchAccessForUser(user: {
    id: number;
    roles?: string[];
  }): Promise<Map<number, PosBranchSummary>> {
    const [ownedBranches, tenantOwnedTenants, assignments] = await Promise.all([
      this.branchesRepository.find({
        where: { ownerId: user.id, isActive: true },
        order: { createdAt: 'ASC' },
      }),
      this.retailTenantsRepository.find({
        where: { ownerUserId: user.id },
        relations: { branches: true },
        order: { createdAt: 'ASC' },
      }),
      this.assignmentsRepository.find({
        where: { userId: user.id, isActive: true },
        relations: { branch: true },
        order: { createdAt: 'ASC' },
      }),
    ]);

    const byBranchId = new Map<number, PosBranchSummary>();

    for (const branch of ownedBranches) {
      // A supplier's backing cash & carry outlet is owned by the supplier user
      // but is NOT a normal POS branch — it is surfaced via the supplier context
      // (outletBranchId), so keep it out of the branch list / switcher.
      if (branch.supplierOutletProfileId) {
        continue;
      }
      byBranchId.set(branch.id, {
        branchId: branch.id,
        branchName: branch.name,
        branchCode: branch.code ?? null,
        serviceFormat: branch.serviceFormat ?? null,
        address: branch.address ?? null,
        city: branch.city ?? null,
        country: branch.country ?? null,
        timezone: branch.timezone ?? null,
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
        role: BranchStaffRole.MANAGER,
        permissions: [],
        assignedSurfaces: null,
        capabilities: [],
        isOwner: true,
        isTenantOwner: false,
        retailTenantId: branch.retailTenantId ?? null,
        retailTenantName: null,
        modules: [],
        workspaceStatus: 'ACTIVE',
        salesLocked: false,
        subscriptionStatus: null,
        planCode: null,
        subscriptionEndsAt: null,
        isTrialWorkspace: false,
        canStartActivation: false,
        canPayNow: false,
        canOpenNow: false,
        joinedAt: branch.createdAt,
        posExperienceProfileCode: null,
      });
    }

    for (const tenant of tenantOwnedTenants) {
      for (const branch of tenant.branches ?? []) {
        if (!branch?.isActive || byBranchId.has(branch.id)) {
          continue;
        }
        // Supplier outlet branches never surface in the normal branch list.
        if (branch.supplierOutletProfileId) {
          continue;
        }
        // Skip branches explicitly transferred to another owner.
        // If ownerId is set and doesn't match the tenant owner, the branch
        // has been transferred and should no longer appear via tenant access.
        if (branch.ownerId != null && branch.ownerId !== user.id) {
          continue;
        }

        byBranchId.set(branch.id, {
          branchId: branch.id,
          branchName: branch.name,
          branchCode: branch.code ?? null,
          serviceFormat: branch.serviceFormat ?? null,
          address: branch.address ?? null,
          city: branch.city ?? null,
          country: branch.country ?? null,
          timezone: branch.timezone ?? null,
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
          role: BranchStaffRole.MANAGER,
          permissions: [],
          assignedSurfaces: null,
          capabilities: [],
          isOwner: false,
          isTenantOwner: true,
          retailTenantId: branch.retailTenantId ?? tenant.id,
          retailTenantName: tenant.name,
          modules: [],
          workspaceStatus: 'ACTIVE',
          salesLocked: false,
          subscriptionStatus: null,
          planCode: null,
          subscriptionEndsAt: null,
          isTrialWorkspace: false,
          canStartActivation: false,
          canPayNow: false,
          canOpenNow: false,
          joinedAt: branch.createdAt,
          posExperienceProfileCode: null,
        });
      }
    }

    for (const assignment of assignments) {
      if (!assignment.branch?.isActive) {
        continue;
      }
      // Supplier outlet branches never surface in the normal branch list.
      if (assignment.branch.supplierOutletProfileId) {
        continue;
      }

      const existing = byBranchId.get(assignment.branchId);
      const mergedPermissions = sanitizePermissionCodes([
        ...(existing?.permissions ?? []),
        ...(assignment.permissions ?? []),
      ]);

      byBranchId.set(assignment.branchId, {
        branchId: assignment.branchId,
        branchName: assignment.branch.name,
        branchCode: assignment.branch.code ?? null,
        serviceFormat:
          existing?.serviceFormat ?? assignment.branch.serviceFormat ?? null,
        address: existing?.address ?? assignment.branch.address ?? null,
        city: existing?.city ?? assignment.branch.city ?? null,
        country: existing?.country ?? assignment.branch.country ?? null,
        timezone: existing?.timezone ?? assignment.branch.timezone ?? null,
        phone: existing?.phone ?? assignment.branch.phone ?? null,
        tinNumber: existing?.tinNumber ?? assignment.branch.tinNumber ?? null,
        defaultCategoryId:
          existing?.defaultCategoryId ??
          assignment.branch.defaultCategoryId ??
          null,
        checkoutPolicyTime:
          existing?.checkoutPolicyTime ??
          assignment.branch.checkoutPolicyTime ??
          null,
        registerOpensAt:
          existing?.registerOpensAt ??
          assignment.branch.registerOpensAt ??
          null,
        registerClosesAt:
          existing?.registerClosesAt ??
          assignment.branch.registerClosesAt ??
          null,
        logoUrl: existing?.logoUrl ?? assignment.branch.logoUrl ?? null,
        notificationEmail:
          existing?.notificationEmail ??
          assignment.branch.notificationEmail ??
          null,
        taxEnabled: Boolean(
          existing?.taxEnabled ?? assignment.branch.taxEnabled ?? false,
        ),
        taxRate: Number(existing?.taxRate ?? assignment.branch.taxRate ?? 0.15),
        taxInclusive: Boolean(
          existing?.taxInclusive ?? assignment.branch.taxInclusive ?? false,
        ),
        taxName: existing?.taxName ?? assignment.branch.taxName ?? null,
        homeConfig:
          existing?.homeConfig ?? assignment.branch.homeConfig ?? null,
        qsrCustomerCopyOnSend: Boolean(
          existing?.qsrCustomerCopyOnSend ??
            assignment.branch.qsrCustomerCopyOnSend ??
            false,
        ),
        schoolFeeFree: Boolean(
          existing?.schoolFeeFree ?? assignment.branch.schoolFeeFree ?? false,
        ),
        schoolMedium:
          (existing?.schoolMedium ?? assignment.branch.schoolMedium) === 'en'
            ? 'en'
            : 'so',
        role: assignment.role ?? existing?.role ?? BranchStaffRole.OPERATOR,
        permissions: mergedPermissions,
        assignedSurfaces:
          assignment.assignedSurfaces && assignment.assignedSurfaces.length > 0
            ? assignment.assignedSurfaces
            : (existing?.assignedSurfaces ?? null),
        capabilities: Array.from(
          new Set([
            ...(existing?.capabilities ?? []),
            ...(assignment.capabilities ?? []),
          ]),
        ).sort(),
        isOwner: existing?.isOwner ?? false,
        isTenantOwner: existing?.isTenantOwner ?? false,
        retailTenantId:
          existing?.retailTenantId ?? assignment.branch.retailTenantId ?? null,
        retailTenantName: existing?.retailTenantName ?? null,
        modules: existing?.modules ?? [],
        workspaceStatus: existing?.workspaceStatus ?? 'ACTIVE',
        salesLocked: existing?.salesLocked ?? false,
        subscriptionStatus: existing?.subscriptionStatus ?? null,
        planCode: existing?.planCode ?? null,
        subscriptionEndsAt: existing?.subscriptionEndsAt ?? null,
        isTrialWorkspace: existing?.isTrialWorkspace ?? false,
        canStartActivation: existing?.canStartActivation ?? false,
        canPayNow: existing?.canPayNow ?? false,
        canOpenNow: existing?.canOpenNow ?? false,
        joinedAt: existing?.joinedAt ?? assignment.createdAt,
        posExperienceProfileCode:
          assignment.posExperienceProfileCode ??
          existing?.posExperienceProfileCode ??
          null,
      });
    }

    return byBranchId;
  }

  private normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  private normalizePermissions(permissions?: string[]): string[] {
    return Array.from(new Set((permissions ?? []).filter(Boolean))).sort();
  }

  private normalizeCapabilities(
    capabilities?: string[],
    role?: BranchStaffRole,
  ): string[] {
    const normalized = new Set((capabilities ?? []).filter(Boolean));

    if (role === BranchStaffRole.MANAGER) {
      normalized.add(BranchStaffCapability.MANAGE_BRANCH_STAFF);
    }

    return Array.from(normalized).sort();
  }

  private async upsertAssignment(
    branchId: number,
    userId: number,
    role: BranchStaffRole,
    permissions: string[],
    assignedSurfaces: string[] | null = null,
    capabilities: string[] = [],
  ): Promise<{
    assignment: BranchStaffAssignment;
    previousRole: BranchStaffRole | null;
  }> {
    const existing = await this.assignmentsRepository.findOne({
      where: { branchId, userId },
    });

    const assignment = this.assignmentsRepository.create({
      ...(existing ?? {}),
      branchId,
      userId,
      role,
      permissions,
      assignedSurfaces:
        assignedSurfaces && assignedSurfaces.length > 0
          ? assignedSurfaces
          : null,
      capabilities: this.normalizeCapabilities(capabilities, role),
      isActive: true,
    });

    return {
      assignment: await this.assignmentsRepository.save(assignment),
      previousRole: existing?.role ?? null,
    };
  }

  private async logManagerChangeIfNeeded(params: {
    branchId: number;
    actor?: { id?: number | null; email?: string | null };
    userId?: number | null;
    email?: string | null;
    previousRole: BranchStaffRole | null;
    nextRole: BranchStaffRole | null;
    changeType: 'ASSIGNED' | 'UPDATED' | 'REMOVED' | 'INVITED';
  }) {
    const involvesManagerRole =
      params.previousRole === BranchStaffRole.MANAGER ||
      params.nextRole === BranchStaffRole.MANAGER;

    if (!involvesManagerRole) {
      return;
    }

    await this.logBranchManagerChange(params);
  }

  private async logBranchManagerChange(params: {
    branchId: number;
    actor?: { id?: number | null; email?: string | null };
    userId?: number | null;
    email?: string | null;
    previousRole: BranchStaffRole | null;
    nextRole: BranchStaffRole | null;
    changeType: 'ASSIGNED' | 'UPDATED' | 'REMOVED' | 'INVITED';
  }) {
    const branch = await this.branchesRepository.findOne({
      where: { id: params.branchId },
    });

    if (!branch) {
      return;
    }

    await this.auditService.log({
      action: 'tenant.branchManager.change',
      targetType: branch.retailTenantId ? 'RETAIL_TENANT' : 'BRANCH',
      targetId: branch.retailTenantId ?? branch.id,
      actorId: params.actor?.id ?? null,
      actorEmail: params.actor?.email ?? null,
      meta: {
        branchId: branch.id,
        branchName: branch.name,
        retailTenantId: branch.retailTenantId ?? null,
        userId: params.userId ?? null,
        email: params.email ?? null,
        previousRole: params.previousRole ?? null,
        nextRole: params.nextRole ?? null,
        changeType: params.changeType,
      },
    });
  }

  private async sendInvitationEmail(params: {
    email: string;
    branchName: string;
    isExistingUser: boolean;
  }) {
    const portalUrl = process.env.POS_PORTAL_URL || 'https://pos.suuq-s.com';
    const subject = params.isExistingUser
      ? `POS access granted for ${params.branchName}`
      : `You've been invited to ${params.branchName} on POS`;
    const actionText = params.isExistingUser
      ? 'Sign in to the POS portal using this email address to access your branch workspace.'
      : 'Complete your account signup with this email address, then sign in to the POS portal to claim your branch workspace.';

    try {
      await this.emailService.send({
        to: params.email,
        subject,
        text: `${actionText}\n\nPOS portal: ${portalUrl}`,
        html: `<p>${actionText}</p><p><a href="${portalUrl}">Open POS portal</a></p>`,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Failed to queue POS branch invite email for ${params.email}: ${message}`,
      );
    }
  }

  /**
   * The accounts that could be given access to this branch without minting a
   * new login: people already active at one of the same owner's other
   * branches, or at a branch the caller runs. Muntaha Hotel's manager shows
   * up on Muntaha Cafeteria's list; nobody from another business ever does.
   * Anyone already active here is left out — they need an edit, not a link.
   */
  async findLinkableStaff(
    branchId: number,
    actor: { id?: number | null; roles?: string[] },
  ) {
    await this.assertCanManageBranchStaff(actor, branchId);

    const target = await this.branchesRepository.findOne({
      where: { id: branchId, isActive: true },
      select: { id: true, ownerId: true },
    });
    if (!target) {
      throw new NotFoundException('Branch not found.');
    }

    const sourceBranchIds = new Set<number>();
    const actorId = Number(actor?.id) || null;
    const [siblingBranches, actorOwnedBranches, actorManagerRows] =
      await Promise.all([
        target.ownerId != null
          ? this.branchesRepository.find({
              where: { ownerId: target.ownerId, isActive: true },
              select: { id: true },
            })
          : Promise.resolve([] as Branch[]),
        actorId
          ? this.branchesRepository.find({
              where: { ownerId: actorId, isActive: true },
              select: { id: true },
            })
          : Promise.resolve([] as Branch[]),
        actorId
          ? this.assignmentsRepository.find({
              where: {
                userId: actorId,
                isActive: true,
                role: BranchStaffRole.MANAGER,
              },
              select: { id: true, branchId: true, capabilities: true },
            })
          : Promise.resolve([] as BranchStaffAssignment[]),
      ]);
    for (const b of [...siblingBranches, ...actorOwnedBranches]) {
      sourceBranchIds.add(Number(b.id));
    }
    for (const row of actorManagerRows) {
      if (
        Array.isArray(row.capabilities) &&
        row.capabilities.includes(BranchStaffCapability.MANAGE_BRANCH_STAFF)
      ) {
        sourceBranchIds.add(Number(row.branchId));
      }
    }
    sourceBranchIds.delete(branchId);
    if (sourceBranchIds.size === 0) {
      return [];
    }

    const [sourceRows, hereRows] = await Promise.all([
      this.assignmentsRepository.find({
        where: { branchId: In([...sourceBranchIds]), isActive: true },
        relations: { user: true, branch: true },
        order: { createdAt: 'ASC' },
      }),
      this.assignmentsRepository.find({
        where: { branchId, isActive: true },
        select: { id: true, userId: true },
      }),
    ]);
    const alreadyHere = new Set(hereRows.map((row) => Number(row.userId)));

    const byUser = new Map<
      number,
      {
        userId: number;
        displayName: string | null;
        username: string | null;
        email: string | null;
        authMode: string | null;
        branches: {
          branchId: number;
          branchName: string;
          role: BranchStaffRole;
          posExperienceProfileCode: string | null;
        }[];
      }
    >();
    for (const row of sourceRows) {
      const userId = Number(row.userId);
      if (alreadyHere.has(userId)) continue;
      if (!row.user || row.user.isActive === false) continue;
      if (row.branch && row.branch.isActive === false) continue;
      let entry = byUser.get(userId);
      if (!entry) {
        const isInternalEmail = /@sys\.internal$/i.test(row.user.email || '');
        entry = {
          userId,
          displayName: row.user.displayName?.trim() || null,
          username: row.user.posUsername?.trim() || null,
          // The synthetic pos.m.*@sys.internal address is plumbing, not
          // something the owner should read as this person's email.
          email: isInternalEmail ? null : row.user.email || null,
          authMode: row.user.authMode ?? null,
          branches: [],
        };
        byUser.set(userId, entry);
      }
      entry.branches.push({
        branchId: Number(row.branchId),
        branchName: row.branch?.name || `Branch #${row.branchId}`,
        role: row.role,
        posExperienceProfileCode: row.posExperienceProfileCode ?? null,
      });
    }

    const label = (e: {
      displayName: string | null;
      username: string | null;
      email: string | null;
    }) => (e.displayName || e.username || e.email || '').toLowerCase();
    return [...byUser.values()].sort((a, b) =>
      label(a).localeCompare(label(b)),
    );
  }

  /**
   * Gives an existing login access to this branch: one more assignment row
   * for the same user, so they sign in with the username and password they
   * already have and pick the branch from the switcher. Only an account
   * findLinkableStaff offers can be linked — the bare assign route takes any
   * userId, this one never does.
   */
  /**
   * What the Create Login form's "Existing account" search reads. Searched by
   * NAME and never listed: nothing comes back until two letters are typed,
   * at most ten matches, and no total — the roster of the owner's other
   * branches is not something to browse. Matches the display name, or the
   * username for an account that has no display name.
   */
  async searchLinkableStaff(
    branchId: number,
    actor: { id?: number | null; roles?: string[] },
    query: string,
  ) {
    // The results show "@username", so people type the "@" back — it is
    // never part of a name.
    const needle = String(query || '')
      .trim()
      .replace(/^@+/, '')
      .trim()
      .toLowerCase();
    if (needle.length < 2) {
      await this.assertCanManageBranchStaff(actor, branchId);
      return [];
    }
    const linkable = await this.findLinkableStaff(branchId, actor);
    // From the start of a word of the name: "ub" finds Ubax, not Mubashir.
    const words = (name: string) =>
      ' ' +
      name
        .toLowerCase()
        .replace(/[._-]+/g, ' ')
        .replace(/\s+/g, ' ');
    const wanted = ' ' + needle.replace(/[._-]+/g, ' ').replace(/\s+/g, ' ');
    return linkable
      .filter((entry) =>
        words(entry.displayName || entry.username || '').includes(wanted),
      )
      .slice(0, 10);
  }

  /**
   * The bare assign route takes a userId and nothing else, so on its own it
   * would let anyone who runs a branch attach ANY account in the system —
   * another business's cashier, a shopper — to it. A platform admin may; a
   * branch owner or manager may only touch someone already on this branch
   * (re-activating, changing their role) or someone findLinkableStaff offers.
   * Every refusal reads the same, so the route cannot tell a caller which
   * user ids exist.
   */
  async assertCanAssignUserToBranch(
    actor: { id?: number | null; roles?: string[] },
    branchId: number,
    userId: number,
  ) {
    await this.assertCanManageBranchStaff(actor, branchId);
    const roles = Array.isArray(actor?.roles)
      ? actor.roles.map((role) => String(role || '').toUpperCase())
      : [];
    if (roles.includes('SUPER_ADMIN') || roles.includes('ADMIN')) {
      return;
    }
    const onThisBranch = await this.assignmentsRepository.findOne({
      where: { branchId, userId },
      select: { id: true },
    });
    if (onThisBranch) {
      return;
    }
    const linkable = await this.findLinkableStaff(branchId, actor);
    if (linkable.some((entry) => entry.userId === Number(userId))) {
      return;
    }
    throw this.notLinkableError();
  }

  private notLinkableError() {
    return new BadRequestException({
      error: {
        code: 'POS_BRANCH_STAFF_NOT_LINKABLE',
        message:
          'This account cannot be added here. It may already be on this branch, or it does not work at any of your other branches.',
        details: { field: 'userId' },
      },
    });
  }

  async linkExistingStaff(
    branchId: number,
    dto: LinkExistingBranchStaffDto,
    actor: { id?: number | null; email?: string | null; roles?: string[] },
  ) {
    const linkable = await this.findLinkableStaff(branchId, actor);
    const userId = Number(dto.userId);
    const candidate = linkable.find((entry) => entry.userId === userId);
    if (!candidate) {
      throw this.notLinkableError();
    }

    const laneCode = dto.posExperienceProfileCode?.trim().toUpperCase() || null;
    const existing = await this.assignmentsRepository.findOne({
      where: { branchId, userId },
    });

    const assignment = this.assignmentsRepository.create({
      ...(existing ?? {}),
      branchId,
      userId,
      role: dto.role,
      posExperienceProfileCode: laneCode,
      permissions: this.normalizePermissions(dto.permissions),
      assignedSurfaces:
        dto.role === BranchStaffRole.MANAGER &&
        dto.assignedSurfaces &&
        dto.assignedSurfaces.length > 0
          ? dto.assignedSurfaces
          : null,
      capabilities: this.normalizeCapabilities(dto.capabilities, dto.role),
      isActive: true,
    });
    // A quick-unlock PIN belongs to the lane it was set on (see
    // updateAssignment). An old row coming back on a different lane must not
    // carry its PIN with it.
    if (
      existing?.unlockPinHash &&
      (existing.posExperienceProfileCode ?? null) !== laneCode
    ) {
      assignment.unlockPinHash = null;
      assignment.unlockPinFingerprint = null;
      assignment.unlockPinSetAt = null;
    }
    const saved = await this.assignmentsRepository.save(assignment);

    await this.logManagerChangeIfNeeded({
      branchId,
      actor,
      userId,
      previousRole: existing?.isActive ? existing.role : null,
      nextRole: saved.role,
      changeType: 'ASSIGNED',
    });

    return (
      (await this.assignmentsRepository.findOne({
        where: { id: saved.id },
        relations: { user: true },
      })) ?? saved
    );
  }

  async createManualAccount(
    branchId: number,
    dto: CreateBranchStaffManualAccountDto,
    actor: { id?: number | null; roles?: string[] },
  ) {
    await this.assertCanManageBranchStaff(actor, branchId);

    const branch = await this.branchesRepository.findOne({
      where: { id: branchId, isActive: true },
      select: { id: true, name: true },
    });
    if (!branch) {
      throw new NotFoundException('Branch not found.');
    }

    const normalizedUsername = String(dto.username || '')
      .trim()
      .toLowerCase();

    const hashedPassword = await bcrypt.hash(dto.password, 10);
    const internalEmail = `pos.m.${normalizedUsername}@sys.internal`;

    // Purge any inactive MANUAL user that still holds this username or this
    // internal email (legacy rows from before hard-delete was introduced).
    const staleByUsername = await this.usersRepository.findOne({
      where: { posUsername: normalizedUsername },
    });
    if (staleByUsername) {
      if (staleByUsername.authMode === 'MANUAL' && !staleByUsername.isActive) {
        await this.assignmentsRepository.delete({ userId: staleByUsername.id });
        await this.usersRepository.remove(staleByUsername);
      } else {
        throw new ConflictException({
          error: {
            code: 'POS_BRANCH_STAFF_USERNAME_CONFLICT',
            message: 'This username is already in use.',
            details: { field: 'username' },
          },
        });
      }
    }

    const staleByEmail = await this.usersRepository.findOne({
      where: { email: internalEmail },
    });
    if (staleByEmail) {
      await this.assignmentsRepository.delete({ userId: staleByEmail.id });
      await this.usersRepository.remove(staleByEmail);
    }

    const user = this.usersRepository.create({
      email: internalEmail,
      posUsername: normalizedUsername,
      authMode: 'MANUAL',
      displayName: dto.displayName?.trim() || null,
      password: hashedPassword,
      roles: [],
      isActive: true,
    });
    const savedUser = await this.usersRepository.save(user);

    const assignment = this.assignmentsRepository.create({
      branchId: branch.id,
      userId: savedUser.id,
      role: dto.role,
      posExperienceProfileCode:
        dto.posExperienceProfileCode?.trim().toUpperCase() ?? null,
      permissions: dto.permissions ?? [],
      assignedSurfaces:
        dto.assignedSurfaces && dto.assignedSurfaces.length > 0
          ? dto.assignedSurfaces
          : null,
      capabilities: this.normalizeCapabilities(dto.capabilities, dto.role),
      isActive: true,
    });
    await this.assignmentsRepository.save(assignment);

    return {
      status: 'CREATED',
      branchId: branch.id,
      username: normalizedUsername,
      user: {
        id: savedUser.id,
        username: normalizedUsername,
        email: null,
        displayName: savedUser.displayName ?? null,
        authMode: 'MANUAL',
      },
      assignment: {
        id: assignment.id,
        branchId: assignment.branchId,
        userId: assignment.userId,
        role: assignment.role,
        permissions: assignment.permissions,
        assignedSurfaces: assignment.assignedSurfaces ?? null,
        capabilities: assignment.capabilities ?? [],
        createdAt: assignment.createdAt,
        username: normalizedUsername,
        authMode: 'MANUAL',
      },
    };
  }

  async updateAssignment(
    branchId: number,
    userId: number,
    dto: {
      role?: BranchStaffRole;
      permissions?: string[];
      assignedSurfaces?: string[] | null;
      capabilities?: string[];
      posExperienceProfileCode?: string | null;
      serviceSharePct?: number | null;
      isActive?: boolean;
      displayName?: string;
    },
    actor: { id?: number | null; email?: string | null; roles?: string[] },
  ) {
    await this.assertCanManageBranchStaff(actor, branchId);

    // When toggling isActive we must look up without the isActive filter
    const assignment = await this.assignmentsRepository.findOne({
      where: { branchId, userId },
      relations: { user: true },
    });
    if (!assignment) {
      throw new NotFoundException('Branch staff assignment not found.');
    }

    const previousRole = assignment.role;
    const previousLaneCode = assignment.posExperienceProfileCode;

    if (dto.role) {
      assignment.role = dto.role;
    }
    if (Array.isArray(dto.permissions)) {
      assignment.permissions = dto.permissions;
    }
    if (dto.assignedSurfaces !== undefined) {
      assignment.assignedSurfaces =
        dto.assignedSurfaces && dto.assignedSurfaces.length > 0
          ? dto.assignedSurfaces
          : null;
    }
    if (dto.capabilities !== undefined) {
      assignment.capabilities = this.normalizeCapabilities(
        dto.capabilities,
        assignment.role,
      );
    }
    if (dto.posExperienceProfileCode !== undefined) {
      assignment.posExperienceProfileCode = dto.posExperienceProfileCode
        ? dto.posExperienceProfileCode.trim().toUpperCase()
        : null;
    }
    if (dto.serviceSharePct !== undefined) {
      assignment.serviceSharePct =
        dto.serviceSharePct !== null && Number.isInteger(dto.serviceSharePct)
          ? Math.min(100, Math.max(0, dto.serviceSharePct))
          : null;
    }
    if (dto.isActive !== undefined) {
      assignment.isActive = dto.isActive;
    }

    // The login's NAME — branch-made accounts only. Checked before anything is
    // written, so a refused rename leaves the rest of the edit unapplied too.
    let nextDisplayName: string | null = null;
    if (dto.displayName !== undefined) {
      const name = String(dto.displayName || '').trim();
      if (!name) {
        throw new BadRequestException('A staff login needs a name.');
      }
      const email = String(assignment.user?.email || '').toLowerCase();
      if (!email.endsWith('@sys.internal')) {
        throw new ForbiddenException(
          'Only a staff login created by the branch can be renamed here.',
        );
      }
      if (name !== String(assignment.user?.displayName || '')) {
        nextDisplayName = name;
      }
    }

    // A quick-unlock PIN belongs to the waiter lane, not to the person. Moving
    // someone off QSR_WAITER — or deactivating them — must drop the PIN with
    // them, so a demotion can never leave fast register access behind.
    const laneChangedAwayFromWaiter =
      dto.posExperienceProfileCode !== undefined &&
      assignment.posExperienceProfileCode !== previousLaneCode;
    if (
      assignment.unlockPinHash &&
      (laneChangedAwayFromWaiter || !assignment.isActive)
    ) {
      assignment.unlockPinHash = null;
      assignment.unlockPinFingerprint = null;
      assignment.unlockPinSetAt = null;
    }

    // Use update() instead of save() to avoid TypeORM nulling the userId FK
    // column when saving an entity that was loaded with a joined relation.
    await this.assignmentsRepository.update(
      { id: assignment.id },
      {
        role: assignment.role,
        permissions: assignment.permissions,
        assignedSurfaces: assignment.assignedSurfaces,
        capabilities: assignment.capabilities,
        posExperienceProfileCode: assignment.posExperienceProfileCode,
        serviceSharePct: assignment.serviceSharePct,
        isActive: assignment.isActive,
        unlockPinHash: assignment.unlockPinHash,
        unlockPinFingerprint: assignment.unlockPinFingerprint,
        unlockPinSetAt: assignment.unlockPinSetAt,
      },
    );
    if (nextDisplayName !== null) {
      await this.usersRepository.update(
        { id: userId },
        { displayName: nextDisplayName },
      );
      if (assignment.user) assignment.user.displayName = nextDisplayName;
    }
    const saved = assignment;

    if (dto.role && dto.role !== previousRole) {
      await this.logManagerChangeIfNeeded({
        branchId,
        actor,
        userId,
        previousRole,
        nextRole: saved.role,
        changeType: 'UPDATED',
      });
    }

    return saved;
  }

  // --- Register quick-unlock PIN (QSR waiters, SCHOOL teachers) ------------

  private resolveUnlockPinPepper(): string {
    const pepper = String(
      this.configService.get<string>(OPERATOR_UNLOCK_PIN_PEPPER_ENV) || '',
    ).trim();
    if (!pepper) {
      // Fail closed. Without the pepper we cannot enforce branch-wide PIN
      // uniqueness, and a PIN that two waiters can share is worse than none.
      throw new ForbiddenException({
        code: 'POS_PIN_NOT_CONFIGURED',
        // Names the missing setting rather than saying "contact support" — the
        // person hitting this owns the server, and the vaguer wording sent one
        // operator to the lock screen expecting a PIN that was never written.
        message:
          `Quick unlock is not set up on this server: ${OPERATOR_UNLOCK_PIN_PEPPER_ENV} ` +
          'is missing from the API environment. Add it and reload the API, then set the PIN again.',
      });
    }
    return pepper;
  }

  /**
   * Loads the assignment and confirms its lane may hold a PIN at this
   * branch's format (see OPERATOR_UNLOCK_PIN_LANES). Shared by set and clear.
   */
  private async loadPinEligibleAssignment(branchId: number, userId: number) {
    const assignment = await this.assignmentsRepository.findOne({
      where: { branchId, userId, isActive: true },
      relations: { branch: true },
    });
    if (!assignment) {
      throw new NotFoundException('Branch staff assignment not found.');
    }

    if (
      !isPinEligibleLane(
        assignment.branch?.serviceFormat,
        assignment.posExperienceProfileCode,
      )
    ) {
      throw new ForbiddenException({
        code: 'POS_PIN_NOT_ELIGIBLE',
        message: OPERATOR_UNLOCK_PIN_NOT_ELIGIBLE_MESSAGE,
      });
    }

    return assignment;
  }

  async setUnlockPin(
    branchId: number,
    userId: number,
    rawPin: unknown,
    actor: { id?: number | null; email?: string | null; roles?: string[] },
  ) {
    await this.assertCanManageBranchStaff(actor, branchId);
    const pepper = this.resolveUnlockPinPepper();
    const assignment = await this.loadPinEligibleAssignment(branchId, userId);

    const pin = normalizeUnlockPin(rawPin);
    if (!pin) {
      throw new BadRequestException({
        code: 'POS_PIN_INVALID',
        message: `The PIN must be exactly ${OPERATOR_UNLOCK_PIN_LENGTH} digits.`,
      });
    }
    if (isWeakUnlockPin(pin)) {
      throw new BadRequestException({
        code: 'POS_PIN_WEAK',
        message:
          'Choose a less predictable PIN — repeated digits and runs like 1234 are not allowed.',
      });
    }

    // A school's teachers may share one PIN (see
    // OPERATOR_UNLOCK_PIN_UNIQUE_FORMATS): no fingerprint is stored for them,
    // so the unique index never sees one.
    const fingerprint = isUnlockPinUniquePerBranch(
      assignment.branch?.serviceFormat,
    )
      ? buildUnlockPinFingerprint(pepper, branchId, pin)
      : null;
    const collision = fingerprint
      ? await this.assignmentsRepository.findOne({
          where: { branchId, unlockPinFingerprint: fingerprint },
          select: { id: true, userId: true },
        })
      : null;
    if (collision && collision.userId !== userId) {
      // Deliberately does not say who holds it. In QSR the operator identity
      // stamps waiterUserId onto every order, so two waiters sharing digits
      // would silently misattribute sales — but the manager does not need to
      // learn another waiter's PIN to fix it.
      throw new ConflictException({
        code: 'POS_PIN_IN_USE',
        message:
          'That PIN is already used by another waiter at this branch. Pick different digits.',
      });
    }

    const setAt = new Date();
    await this.assignmentsRepository.update(
      { id: assignment.id },
      {
        unlockPinHash: await bcrypt.hash(pin, 10),
        unlockPinFingerprint: fingerprint,
        unlockPinSetAt: setAt,
      },
    );

    await this.auditService
      .log({
        action: 'pos.branch_staff.unlock_pin.set',
        targetType: 'BRANCH',
        targetId: branchId,
        actorId: actor?.id ?? null,
        actorEmail: actor?.email ?? null,
        meta: { branchId, userId },
      })
      .catch(() => undefined);

    return { userId, hasPin: true, unlockPinSetAt: setAt.toISOString() };
  }

  async clearUnlockPin(
    branchId: number,
    userId: number,
    actor: { id?: number | null; email?: string | null; roles?: string[] },
  ) {
    await this.assertCanManageBranchStaff(actor, branchId);

    // Clearing intentionally skips the eligibility check — a PIN left behind by
    // a lane change must always be removable.
    const assignment = await this.assignmentsRepository.findOne({
      where: { branchId, userId },
      select: { id: true },
    });
    if (!assignment) {
      throw new NotFoundException('Branch staff assignment not found.');
    }

    await this.assignmentsRepository.update(
      { id: assignment.id },
      {
        unlockPinHash: null,
        unlockPinFingerprint: null,
        unlockPinSetAt: null,
      },
    );

    await this.auditService
      .log({
        action: 'pos.branch_staff.unlock_pin.cleared',
        targetType: 'BRANCH',
        targetId: branchId,
        actorId: actor?.id ?? null,
        actorEmail: actor?.email ?? null,
        meta: { branchId, userId },
      })
      .catch(() => undefined);

    return { userId, hasPin: false, unlockPinSetAt: null };
  }

  /**
   * Verifies a PIN against one named staff member and returns the assignment
   * (with its user) on success, or null on any failure.
   *
   * Eligibility is re-checked here, not just at set time, so that changing a
   * waiter's lane or flipping the branch off QSR disables every stored PIN
   * immediately without a data migration.
   */
  async verifyUnlockPin(
    branchId: number,
    userId: number,
    rawPin: unknown,
  ): Promise<BranchStaffAssignment | null> {
    const pin = normalizeUnlockPin(rawPin);
    if (!pin) {
      return null;
    }

    const assignment = await this.assignmentsRepository.findOne({
      where: { branchId, userId, isActive: true },
      relations: { branch: true, user: true },
    });
    if (!assignment?.unlockPinHash) {
      return null;
    }

    if (
      !isPinEligibleLane(
        assignment.branch?.serviceFormat,
        assignment.posExperienceProfileCode,
      )
    ) {
      return null;
    }

    const matches = await bcrypt.compare(pin, assignment.unlockPinHash);
    return matches ? assignment : null;
  }

  async deleteStaffAccount(
    branchId: number,
    userId: number,
    actor: { id?: number | null; email?: string | null; roles?: string[] },
  ) {
    await this.assertCanManageBranchStaff(actor, branchId);

    const assignment = await this.assignmentsRepository.findOne({
      where: { branchId, userId },
      relations: { user: true },
    });
    if (!assignment) {
      throw new NotFoundException('Branch staff assignment not found.');
    }

    const targetUser = assignment.user;
    if (targetUser && targetUser.authMode !== 'MANUAL') {
      throw new ForbiddenException({
        error: {
          code: 'POS_BRANCH_STAFF_DELETE_NOT_ALLOWED',
          message:
            'Only manually-created POS staff accounts can be deleted from this surface.',
        },
      });
    }

    const previousRole = assignment.role;

    // MANUAL accounts are throwaway POS credentials — hard-delete both the
    // assignment and the user record so the username can be reused immediately.
    await this.assignmentsRepository.remove(assignment);
    if (targetUser) {
      await this.usersRepository.remove(targetUser);
    }

    await this.logManagerChangeIfNeeded({
      branchId,
      actor,
      userId,
      email: targetUser?.email ?? null,
      previousRole,
      nextRole: null,
      changeType: 'REMOVED',
    });

    return {
      status: 'DELETED',
      branchId,
      userId,
      assignment: {
        id: assignment.id,
        branchId: assignment.branchId,
        userId: assignment.userId,
        role: assignment.role,
        isActive: assignment.isActive,
      },
    };
  }

  async changeStaffPassword(
    branchId: number,
    userId: number,
    newPassword: string,
    actor: { id?: number | null; email?: string | null; roles?: string[] },
  ) {
    await this.assertCanManageBranchStaff(actor, branchId);

    const assignment = await this.assignmentsRepository.findOne({
      where: { branchId, userId },
      relations: { user: true },
    });
    if (!assignment) {
      throw new NotFoundException('Branch staff assignment not found.');
    }

    const targetUser = assignment.user;
    if (!targetUser || targetUser.authMode !== 'MANUAL') {
      throw new ForbiddenException({
        error: {
          code: 'POS_BRANCH_STAFF_PASSWORD_CHANGE_NOT_ALLOWED',
          message:
            'Passwords can only be changed for manually-created POS staff accounts.',
        },
      });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    targetUser.password = hashedPassword;
    await this.usersRepository.save(targetUser);

    return { status: 'PASSWORD_CHANGED', branchId, userId };
  }

  async linkGoogleAccount(
    actor: { id?: number | null },
    googleUid: string,
    googleEmail: string,
  ) {
    if (!actor?.id) {
      throw new ForbiddenException('Authentication required.');
    }
    if (!googleUid || !googleEmail) {
      throw new ConflictException({
        error: {
          code: 'POS_PORTAL_GOOGLE_LINK_INVALID',
          message: 'Google account details are missing.',
        },
      });
    }

    const user = await this.usersRepository.findOne({
      where: { id: actor.id },
    });
    if (!user) {
      throw new NotFoundException('User not found.');
    }

    if (
      user.email &&
      user.email.toLowerCase() !== googleEmail.toLowerCase() &&
      !user.email.endsWith('@sys.internal')
    ) {
      throw new ConflictException({
        error: {
          code: 'POS_PORTAL_GOOGLE_LINK_EMAIL_MISMATCH',
          message:
            'The Google account email must match the email on file for this user.',
        },
      });
    }

    const existing = await this.usersRepository.findOne({
      where: { firebaseUid: googleUid },
    });
    if (existing && existing.id !== user.id) {
      throw new ConflictException({
        error: {
          code: 'POS_PORTAL_GOOGLE_LINK_ALREADY_LINKED',
          message: 'This Google account is already linked to a different user.',
        },
      });
    }

    user.firebaseUid = googleUid;
    if (!user.email || user.email.endsWith('@sys.internal')) {
      user.email = googleEmail;
    }
    await this.usersRepository.save(user);

    return {
      status: 'LINKED',
      userId: user.id,
      email: user.email,
      googleLinked: true,
    };
  }

  /**
   * Revokes all active operator sessions branch-wide by delegating to
   * PosSessionRevocationService, which stamps operatorSessionsRevokedAt = NOW().
   * Any pos_operator token issued before that timestamp will be rejected by
   * PosBranchAccessGuard on the next API call, forcing re-authentication.
   */
  async revokeAllOperatorSessions(
    branchId: number,
    actor: { id?: number | null; email?: string | null },
  ): Promise<{ status: string; revokedAt: string }> {
    await this.assertCanManageBranchStaff(actor, branchId);
    await this.revocationService.revokeAllOperatorSessions(branchId);

    const revokedAt = new Date().toISOString();
    this.logger.log(
      `Operator sessions revoked for branch ${branchId} by user ${actor.id ?? 'unknown'}`,
    );
    return { status: 'REVOKED', revokedAt };
  }

  /**
   * Revokes the session for a specific user (manager) on this branch.
   * Uses BranchStaffAssignment.sessionRevokedAt so the guard can check
   * per-user revocation for pos_manager_approval tokens.
   */
  async revokeManagerSession(
    branchId: number,
    userId: number,
    actor: { id?: number | null; email?: string | null },
  ): Promise<{ status: string; userId: number; revokedAt: string }> {
    await this.assertCanManageBranchStaff(actor, branchId);

    const assignment = await this.assignmentsRepository.findOne({
      where: { branchId, userId },
    });
    if (!assignment) {
      throw new NotFoundException(
        `No active assignment found for user ${userId} on branch ${branchId}.`,
      );
    }

    assignment.sessionRevokedAt = new Date();
    await this.assignmentsRepository.save(assignment);

    const revokedAt = assignment.sessionRevokedAt.toISOString();
    this.logger.log(
      `Session revoked for user ${userId} on branch ${branchId} by user ${actor.id ?? 'unknown'}`,
    );
    return { status: 'REVOKED', userId, revokedAt };
  }
}
