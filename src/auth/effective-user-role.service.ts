import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In } from 'typeorm';
import { Branch } from '../branches/entities/branch.entity';
import {
  BranchStaffAssignment,
  BranchStaffRole,
} from '../branch-staff/entities/branch-staff-assignment.entity';
import { RetailModule } from '../retail/entities/tenant-module-entitlement.entity';
import { RetailTenantStatus } from '../retail/entities/retail-tenant.entity';
import { TenantModuleEntitlement } from '../retail/entities/tenant-module-entitlement.entity';
import {
  TenantSubscription,
  TenantSubscriptionStatus,
} from '../retail/entities/tenant-subscription.entity';
import {
  isLivePosSelfServeTrial,
  isPosSelfServeTrialPlan,
} from '../retail/pos-self-serve-trial.policy';
import {
  isLapsedReadAccessEnabled,
  isUnpaidSetupAccessEnabled,
} from '../retail/pos-unpaid-setup.policy';
import { UserRole } from './roles.enum';

@Injectable()
export class EffectiveUserRoleService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async resolveRoles(user: {
    id?: number | null;
    roles?: string[];
  }): Promise<UserRole[]> {
    const roles = Array.from(
      new Set((Array.isArray(user.roles) ? user.roles : []) as UserRole[]),
    );

    // A VENDOR runs its own shop's POS workspace, so it is a POS_MANAGER.
    // It is NEVER a platform ADMIN. It used to be (b5070bd, April 2026), with
    // no stated reason, and because any signed-in account can make itself a
    // vendor (POST /users/me/upgrade/vendor) that handed every account every
    // @Roles(ADMIN) route — platform bank details, withdrawal approval, wallet
    // top-ups, branch ownership transfer, user deletion — and skipped the
    // branch-membership check on every POS route, so a vendor could read any
    // school's roll and any branch's payroll. A real admin holds ADMIN STORED
    // on the user row, which this copies through above. Tokens minted before
    // this change are stripped by JwtStrategy until they expire.
    if (roles.includes(UserRole.VENDOR)) {
      roles.push(UserRole.POS_MANAGER);
    }

    if (!user?.id) {
      return roles;
    }

    const branchRepository = this.dataSource.getRepository(Branch);
    const assignmentRepository = this.dataSource.getRepository(
      BranchStaffAssignment,
    );
    const entitlementRepository = this.dataSource.getRepository(
      TenantModuleEntitlement,
    );
    const subscriptionRepository =
      this.dataSource.getRepository(TenantSubscription);

    const [ownedBranches, assignments] = await Promise.all([
      branchRepository.find({
        where: { ownerId: user.id, isActive: true },
        select: { id: true, retailTenantId: true },
      }),
      assignmentRepository.find({
        where: { userId: user.id, isActive: true },
        relations: { branch: true },
      }),
    ]);

    const branchAccess = new Map<
      number,
      {
        isOwner: boolean;
        role: BranchStaffRole;
        retailTenantId?: number | null;
      }
    >();

    for (const branch of ownedBranches) {
      branchAccess.set(branch.id, {
        isOwner: true,
        role: BranchStaffRole.MANAGER,
        retailTenantId: branch.retailTenantId ?? null,
      });
    }

    for (const assignment of assignments) {
      if (!assignment.branch?.isActive) {
        continue;
      }

      const existing = branchAccess.get(assignment.branchId);
      branchAccess.set(assignment.branchId, {
        isOwner: existing?.isOwner ?? false,
        role:
          existing?.isOwner || existing?.role === BranchStaffRole.MANAGER
            ? BranchStaffRole.MANAGER
            : (assignment.role ?? BranchStaffRole.OPERATOR),
        retailTenantId:
          existing?.retailTenantId ?? assignment.branch?.retailTenantId ?? null,
      });
    }

    const tenantIds = Array.from(
      new Set(
        Array.from(branchAccess.values())
          .map((entry) => entry.retailTenantId)
          .filter((tenantId): tenantId is number => Number.isInteger(tenantId)),
      ),
    );

    const now = Date.now();
    const activeTenantIds = new Set<number>();
    const posEnabledTenantIds = new Set<number>();

    if (tenantIds.length > 0) {
      const [activeSubscriptions, posEntitlements] = await Promise.all([
        subscriptionRepository.find({
          // Every status is read, not only the ones that open a workspace: a
          // tenant that has NEVER been paid for is open for setup, and telling
          // it from one whose subscription lapsed needs the lapsed rows too.
          // TRIAL rows also carry the auto-provisioned free period, which
          // `isLivePosSelfServeTrial` reads.
          where: { tenantId: In(tenantIds) },
          select: {
            tenantId: true,
            status: true,
            planCode: true,
            endsAt: true,
          },
        }),
        entitlementRepository
          .createQueryBuilder('entitlement')
          .innerJoin('entitlement.tenant', 'tenant')
          .select(['entitlement.tenantId AS "tenantId"'])
          .where('entitlement.tenantId IN (:...tenantIds)', { tenantIds })
          .andWhere('entitlement.module = :module', {
            module: RetailModule.POS_CORE,
          })
          .andWhere('entitlement.enabled = true')
          .andWhere('tenant.status = :tenantStatus', {
            tenantStatus: RetailTenantStatus.ACTIVE,
          })
          .andWhere(
            '(entitlement.startsAt IS NULL OR entitlement.startsAt <= :now)',
            {
              now: new Date(now),
            },
          )
          .andWhere(
            '(entitlement.expiresAt IS NULL OR entitlement.expiresAt >= :now)',
            {
              now: new Date(now),
            },
          )
          .getRawMany<{ tenantId: string | number }>(),
      ]);

      for (const subscription of activeSubscriptions) {
        // A live self-serve trial counts exactly as a paid subscription does.
        //
        // It did not, and the branch staff of every free workspace paid for it.
        // A brand-new signup is provisioned with `status: TRIAL` (see
        // `startPosSelfServeTrial`), so a tenant filtered on ACTIVE alone was
        // never reached by the loop below, and the roles a staff member is owed
        // BY THEIR ASSIGNMENT — POS_MANAGER, POS_OPERATOR — were never granted.
        //
        // The owner never noticed: onboarding stamps POS_MANAGER onto their
        // user row, and a VENDOR gets it unconditionally above. A cashier
        // created by `createManualAccount` starts with `roles: []` and has
        // nothing else to fall back on, so they signed in holding an empty
        // roles array — a session that works everywhere the POS lives under
        // `/pos/v1` (PosBranchAccessGuard reads the assignment, not the role)
        // and 403s on every `@Roles`-guarded `/retail/v1/ops` route. The one
        // that shows is `branch-products`: the till opened, the drawer worked,
        // the shift ran, and the product grid was empty with no way to refresh
        // it into existence.
        //
        // `isLivePosSelfServeTrial` is the same predicate
        // `getBranchWorkspaceStatus` already answers ACTIVE with, so staff
        // access and workspace access now agree on what an open branch is. A
        // LAPSED trial still grants nothing, which is the point of a deadline.
        if (
          subscription.status === TenantSubscriptionStatus.ACTIVE ||
          isLivePosSelfServeTrial(subscription, now)
        ) {
          activeTenantIds.add(subscription.tenantId);
        }
      }

      // A tenant nobody has ever paid for is open for setup, and one whose
      // subscription lapsed stays open to be read and renewed — trading alone
      // is locked on both (pos-unpaid-setup.policy.ts). Their staff are owed
      // their roles exactly as a paid tenant's are: without them a manager
      // adding products, or reading last month's reports, 403s on every
      // `@Roles`-guarded `/retail/v1/ops` route. "Never paid" is no
      // subscription row at all, or only TRIAL rows that are not the free
      // period; anything else that is not live has lapsed.
      const setupAccess = isUnpaidSetupAccessEnabled();
      const lapsedAccess = isLapsedReadAccessEnabled();
      if (setupAccess || lapsedAccess) {
        const tenantsWithHistory = new Set<number>();
        for (const subscription of activeSubscriptions) {
          const neverPaidRow =
            subscription.status === TenantSubscriptionStatus.TRIAL &&
            !isPosSelfServeTrialPlan(subscription);
          if (!neverPaidRow) {
            tenantsWithHistory.add(subscription.tenantId);
          }
        }
        for (const tenantId of tenantIds) {
          const hasHistory = tenantsWithHistory.has(tenantId);
          if (hasHistory ? lapsedAccess : setupAccess) {
            activeTenantIds.add(tenantId);
          }
        }
      }

      for (const entitlement of posEntitlements) {
        posEnabledTenantIds.add(Number(entitlement.tenantId));
      }
    }

    let hasManagerAccess = false;
    let hasOperatorAccess = false;

    for (const access of branchAccess.values()) {
      const tenantId = access.retailTenantId;
      if (
        !tenantId ||
        !activeTenantIds.has(tenantId) ||
        !posEnabledTenantIds.has(tenantId)
      ) {
        continue;
      }

      if (access.isOwner || access.role === BranchStaffRole.MANAGER) {
        hasManagerAccess = true;
        continue;
      }

      if (access.role === BranchStaffRole.OPERATOR) {
        hasOperatorAccess = true;
      }
    }

    if (hasManagerAccess) {
      roles.push(UserRole.POS_MANAGER);
    } else if (hasOperatorAccess) {
      roles.push(UserRole.POS_OPERATOR);
    }

    return Array.from(new Set(roles));
  }

  async applyEffectiveRoles<T extends { id?: number | null; roles?: string[] }>(
    user: T,
  ): Promise<T & { roles: UserRole[] }> {
    const roles = await this.resolveRoles(user);
    return {
      ...user,
      roles,
    };
  }
}
