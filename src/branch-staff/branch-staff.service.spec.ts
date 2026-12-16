import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { AuditService } from '../audit/audit.service';
import { EmailService } from '../email/email.service';
import { User } from '../users/entities/user.entity';
import { Branch } from '../branches/entities/branch.entity';
import { RetailEntitlementsService } from '../retail/retail-entitlements.service';
import { RetailTenant } from '../retail/entities/retail-tenant.entity';
import { RetailModule } from '../retail/entities/tenant-module-entitlement.entity';
import {
  TenantBillingInterval,
  TenantSubscriptionStatus,
  TenantSubscription,
} from '../retail/entities/tenant-subscription.entity';
import { InviteBranchStaffDto } from './dto/invite-branch-staff.dto';
import { BranchStaffService } from './branch-staff.service';
import {
  BranchStaffAssignment,
  BranchStaffCapability,
  BranchStaffRole,
} from './entities/branch-staff-assignment.entity';
import { BranchStaffInvite } from './entities/branch-staff-invite.entity';
import { PosSessionRevocationService } from '../auth/pos-session-revocation.service';
import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

describe('BranchStaffService', () => {
  let service: BranchStaffService;
  let assignmentsRepository: {
    findOne: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    find: jest.Mock;
    update: jest.Mock;
  };
  let invitesRepository: {
    findOne: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    find: jest.Mock;
  };
  let branchesRepository: {
    findOne: jest.Mock;
    find: jest.Mock;
  };
  let usersRepository: { findOne: jest.Mock; update: jest.Mock };
  let retailTenantsRepository: { find: jest.Mock };
  let tenantSubscriptionsRepository: any;
  let emailService: { send: jest.Mock };
  let auditService: { log: jest.Mock };
  let retailEntitlementsService: {
    getActiveBranchRetailAccess: jest.Mock;
    getBranchWorkspaceStatus: jest.Mock;
    getBranchWorkspaceStatusMany: jest.Mock;
  };

  beforeEach(async () => {
    assignmentsRepository = {
      findOne: jest.fn(),
      create: jest.fn((value) => value),
      save: jest.fn(async (value) => value),
      find: jest.fn(),
      update: jest.fn(async () => ({ affected: 1 })),
    };
    invitesRepository = {
      findOne: jest.fn(),
      create: jest.fn((value) => value),
      save: jest.fn(async (value) => ({ id: 1, ...value })),
      find: jest.fn(),
    };
    branchesRepository = {
      findOne: jest.fn(),
      find: jest.fn(),
    };
    usersRepository = {
      findOne: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    retailTenantsRepository = {
      find: jest.fn().mockResolvedValue([]),
    };
    tenantSubscriptionsRepository = { findOne: jest.fn(), find: jest.fn() };
    emailService = {
      send: jest.fn(),
    };
    auditService = {
      log: jest.fn(),
    };
    retailEntitlementsService = {
      getActiveBranchRetailAccess: jest.fn(),
      getBranchWorkspaceStatus: jest.fn(),
      // The service batches its workspace lookups, but a test's intent is far
      // easier to read one branch at a time. Default the batch call to fanning
      // out over the per-branch mock — including its skip-on-NotFound rule —
      // so tests keep stubbing getBranchWorkspaceStatus. Tests that care about
      // batching specifically override this.
      getBranchWorkspaceStatusMany: jest.fn(async (branchIds: number[]) => {
        const byBranchId = new Map<number, unknown>();
        for (const branchId of branchIds ?? []) {
          try {
            byBranchId.set(
              branchId,
              await retailEntitlementsService.getBranchWorkspaceStatus(
                branchId,
              ),
            );
          } catch {
            // Absent from the map, exactly as the real batch loader leaves it.
          }
        }
        return byBranchId;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BranchStaffService,
        {
          provide: getRepositoryToken(BranchStaffAssignment),
          useValue: assignmentsRepository,
        },
        {
          provide: getRepositoryToken(BranchStaffInvite),
          useValue: invitesRepository,
        },

        {
          provide: getRepositoryToken(Branch),
          useValue: branchesRepository,
        },
        {
          provide: getRepositoryToken(User),
          useValue: usersRepository,
        },
        {
          provide: getRepositoryToken(RetailTenant),
          useValue: retailTenantsRepository,
        },

        {
          provide: getRepositoryToken(TenantSubscription),
          useValue: tenantSubscriptionsRepository,
        },
        { provide: EmailService, useValue: emailService },
        { provide: AuditService, useValue: auditService },
        {
          provide: RetailEntitlementsService,
          useValue: retailEntitlementsService,
        },
        { provide: PosSessionRevocationService, useValue: {} },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) =>
              key === 'POS_PIN_PEPPER' ? 'test-pepper' : undefined,
            ),
          },
        },
      ],
    }).compile();

    service = module.get(BranchStaffService);
  });

  it('allows a branch manager assignment to manage branch staff without a global role', async () => {
    branchesRepository.findOne.mockResolvedValueOnce(null);
    assignmentsRepository.findOne.mockResolvedValueOnce({
      id: 88,
      capabilities: [BranchStaffCapability.MANAGE_BRANCH_STAFF],
    });

    await expect(
      service.assertCanManageBranchStaff({ id: 51, roles: ['USER'] }, 7),
    ).resolves.toBeUndefined();

    expect(assignmentsRepository.findOne).toHaveBeenCalledWith({
      where: {
        branchId: 7,
        userId: 51,
        isActive: true,
        role: BranchStaffRole.MANAGER,
      },
      select: { id: true, capabilities: true },
    });
  });

  it('denies a manager assignment without the delegated staff-management capability', async () => {
    branchesRepository.findOne.mockResolvedValueOnce(null);
    assignmentsRepository.findOne.mockResolvedValueOnce({
      id: 88,
      capabilities: [],
    });

    await expect(
      service.assertCanManageBranchStaff({ id: 52, roles: ['USER'] }, 7),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('denies branch staff management when the user is not an owner, manager, or global admin', async () => {
    branchesRepository.findOne.mockResolvedValueOnce(null);
    assignmentsRepository.findOne.mockResolvedValueOnce(null);

    await expect(
      service.assertCanManageBranchStaff({ id: 52, roles: ['USER'] }, 7),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('denies branch staff management for a POS_MANAGER role without ownership or a manager assignment on the target branch', async () => {
    branchesRepository.findOne.mockResolvedValueOnce(null);
    assignmentsRepository.findOne.mockResolvedValueOnce(null);

    await expect(
      service.assertCanManageBranchStaff({ id: 52, roles: ['POS_MANAGER'] }, 7),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('upserts an existing branch assignment instead of creating a duplicate', async () => {
    assignmentsRepository.findOne.mockResolvedValue({
      id: 99,
      branchId: 7,
      userId: 51,
      role: BranchStaffRole.OPERATOR,
      permissions: ['OPEN_REGISTER'],
      isActive: false,
    });

    const result = await service.assign(7, {
      userId: 51,
      role: BranchStaffRole.MANAGER,
      permissions: ['OPEN_REGISTER', 'VIEW_REPORTS'],
    });

    expect(assignmentsRepository.save).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 99,
        branchId: 7,
        userId: 51,
        role: BranchStaffRole.MANAGER,
        permissions: ['OPEN_REGISTER', 'VIEW_REPORTS'],
        isActive: true,
      }),
    );
    expect(result).toEqual(
      expect.objectContaining({
        id: 99,
        role: BranchStaffRole.MANAGER,
        isActive: true,
      }),
    );
  });

  describe('linking an existing login to a sibling branch', () => {
    const owner = { id: 900, roles: [] as string[] };
    const hotelManagerRow = {
      id: 11,
      branchId: 7,
      userId: 51,
      role: BranchStaffRole.MANAGER,
      posExperienceProfileCode: null,
      isActive: true,
      user: {
        id: 51,
        displayName: 'Hotel Manager',
        posUsername: 'hotel.manager',
        email: 'pos.m.hotel.manager@sys.internal',
        authMode: 'MANUAL',
        isActive: true,
      },
      branch: { id: 7, name: 'Muntaha Hotel', isActive: true },
    };

    beforeEach(() => {
      // assertCanManageBranchStaff: the caller owns the cafeteria (#8).
      branchesRepository.findOne.mockImplementation(async ({ where }) =>
        where.id === 8 && (where.ownerId === undefined || where.ownerId === 900)
          ? { id: 8, ownerId: 900 }
          : null,
      );
      branchesRepository.find.mockResolvedValue([{ id: 7 }, { id: 8 }]);
      assignmentsRepository.find.mockImplementation(async ({ where }) => {
        if (where.userId === 900) return [];
        if (where.branchId === 8) return [];
        return [hotelManagerRow];
      });
    });

    it("offers staff of the owner's other branches, hiding the internal email", async () => {
      const result = await service.findLinkableStaff(8, owner);
      expect(result).toEqual([
        {
          userId: 51,
          displayName: 'Hotel Manager',
          username: 'hotel.manager',
          email: null,
          authMode: 'MANUAL',
          branches: [
            {
              branchId: 7,
              branchName: 'Muntaha Hotel',
              role: BranchStaffRole.MANAGER,
              posExperienceProfileCode: null,
            },
          ],
        },
      ]);
    });

    it('leaves out someone already active on this branch', async () => {
      assignmentsRepository.find.mockImplementation(async ({ where }) => {
        if (where.userId === 900) return [];
        if (where.branchId === 8) return [{ id: 12, userId: 51 }];
        return [hotelManagerRow];
      });
      await expect(service.findLinkableStaff(8, owner)).resolves.toEqual([]);
    });

    it("adds a second assignment for the same user with this branch's role and lane", async () => {
      assignmentsRepository.findOne.mockResolvedValue(null);
      await service.linkExistingStaff(
        8,
        {
          userId: 51,
          role: BranchStaffRole.OPERATOR,
          posExperienceProfileCode: 'QSR_CASHIER',
          permissions: ['OPEN_REGISTER'] as any,
        },
        owner,
      );
      expect(assignmentsRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          branchId: 8,
          userId: 51,
          role: BranchStaffRole.OPERATOR,
          posExperienceProfileCode: 'QSR_CASHIER',
          permissions: ['OPEN_REGISTER'],
          isActive: true,
        }),
      );
    });

    it("refuses an account that works at none of the owner's branches", async () => {
      await expect(
        service.linkExistingStaff(
          8,
          { userId: 4242, role: BranchStaffRole.OPERATOR },
          owner,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(assignmentsRepository.save).not.toHaveBeenCalled();
    });

    it('searches by name only, and returns nothing before two letters', async () => {
      await expect(service.searchLinkableStaff(8, owner, '')).resolves.toEqual(
        [],
      );
      await expect(service.searchLinkableStaff(8, owner, 'h')).resolves.toEqual(
        [],
      );
      const found = await service.searchLinkableStaff(8, owner, 'hotel man');
      expect(found.map((entry) => entry.userId)).toEqual([51]);
      const typedAt = await service.searchLinkableStaff(8, owner, '@hot');
      expect(typedAt.map((entry) => entry.userId)).toEqual([51]);
      await expect(
        service.searchLinkableStaff(8, owner, '@h'),
      ).resolves.toEqual([]);
      // From the start of a word only: "otel" is inside the name, not a word of it.
      await expect(
        service.searchLinkableStaff(8, owner, 'otel'),
      ).resolves.toEqual([]);
      const secondWord = await service.searchLinkableStaff(8, owner, 'man');
      expect(secondWord.map((entry) => entry.userId)).toEqual([51]);
      // A branch name is not a person's name.
      await expect(
        service.searchLinkableStaff(8, owner, 'muntaha'),
      ).resolves.toEqual([]);
    });

    describe('the bare assign route', () => {
      it("refuses a stranger to the owner's branches", async () => {
        assignmentsRepository.findOne.mockResolvedValue(null);
        await expect(
          service.assertCanAssignUserToBranch(owner, 8, 4242),
        ).rejects.toBeInstanceOf(BadRequestException);
      });

      it('allows someone from a sibling branch', async () => {
        assignmentsRepository.findOne.mockResolvedValue(null);
        await expect(
          service.assertCanAssignUserToBranch(owner, 8, 51),
        ).resolves.toBeUndefined();
      });

      it('allows someone already on this branch (re-activate, change role)', async () => {
        assignmentsRepository.findOne.mockResolvedValue({ id: 70 });
        await expect(
          service.assertCanAssignUserToBranch(owner, 8, 4242),
        ).resolves.toBeUndefined();
      });

      it('leaves a platform admin unrestricted', async () => {
        await expect(
          service.assertCanAssignUserToBranch(
            { id: 1, roles: ['SUPER_ADMIN'] },
            8,
            4242,
          ),
        ).resolves.toBeUndefined();
        expect(assignmentsRepository.findOne).not.toHaveBeenCalled();
      });
    });

    it("refuses a caller who cannot manage this branch's staff", async () => {
      await expect(
        service.findLinkableStaff(8, { id: 1, roles: [] }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  it('deactivates an active branch assignment when unassigning a POS user', async () => {
    assignmentsRepository.findOne.mockResolvedValue({
      id: 99,
      branchId: 7,
      userId: 51,
      role: BranchStaffRole.OPERATOR,
      permissions: ['OPEN_REGISTER'],
      isActive: true,
    });

    const result = await service.unassign(7, 51);

    expect(assignmentsRepository.findOne).toHaveBeenCalledWith({
      where: { branchId: 7, userId: 51, isActive: true },
      relations: { user: true },
    });
    expect(assignmentsRepository.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 99 }),
      expect.objectContaining({ isActive: false }),
    );
    expect(result).toEqual(expect.objectContaining({ isActive: false }));
  });

  it('lists only active branch staff assignments for a branch roster', async () => {
    assignmentsRepository.find.mockResolvedValue([
      { id: 11, branchId: 7, userId: 51, isActive: true },
    ]);

    const result = await service.findByBranch(7);

    expect(assignmentsRepository.find).toHaveBeenCalledWith({
      where: { branchId: 7, isActive: true },
      order: { createdAt: 'DESC' },
      relations: { user: true, branch: true },
    });
    expect(result).toEqual([
      { id: 11, branchId: 7, userId: 51, isActive: true },
    ]);
  });

  it('returns authoritative POS admin access context for a user', async () => {
    usersRepository.findOne.mockResolvedValue({
      id: 51,
      roles: ['POS_OPERATOR'],
    });
    branchesRepository.find.mockResolvedValue([]);
    assignmentsRepository.find.mockResolvedValue([]);

    const result = await service.getAdminPosAccessForUser(51);

    expect(usersRepository.findOne).toHaveBeenCalledWith({
      where: { id: 51 },
      select: { id: true, roles: true },
    });
    expect(result).toEqual({
      branchAssignments: [],
      workspaceActivationCandidates: [],
    });
  });

  it('returns portal diagnostics for an activation-blocked user email', async () => {
    usersRepository.findOne.mockResolvedValue({
      id: 2008,
      email: 'global.me23@gmail.com',
      roles: ['VENDOR'],
      displayName: 'Global Me',
    });
    jest.spyOn(service, 'getPosBranchSummariesForUser').mockResolvedValue([]);
    jest
      .spyOn(service, 'getPosWorkspaceActivationCandidatesForUser')
      .mockResolvedValue([
        {
          branchId: 41,
          branchName: 'Jigjiga',
          branchCode: null,
          serviceFormat: null,
          role: BranchStaffRole.MANAGER,
          isOwner: true,
          isTenantOwner: false,
          retailTenantId: 34,
          retailTenantName: 'Smart Tech',
          workspaceStatus: 'PAYMENT_REQUIRED',
          subscriptionStatus: null,
          planCode: null,
          canStartTrial: true,
          canStartActivation: true,
          canOpenNow: false,
          trialStartedAt: null,
          trialEndsAt: null,
          trialDaysRemaining: null,
          activationBlockers: [
            'Set a branch service format such as RETAIL before starting activation.',
          ],
          pricing: {
            amount: 1900,
            currency: 'ETB',
            billingInterval: TenantBillingInterval.MONTHLY,
            paymentMethod: 'TRANSFER',
            subscriptionOptions: [
              {
                period: 'MONTHLY',
                months: 1,
                amount: 1900,
                currency: 'ETB',
                label: '1 month',
                planCode: 'POS_BRANCH_1M',
              },
              {
                period: 'ONE_YEAR',
                months: 12,
                amount: 22800,
                currency: 'ETB',
                label: '1 year',
                planCode: 'POS_BRANCH_1Y',
              },
            ],
          },
        },
      ] as any);

    const result = await service.getPortalAccessDiagnosticsByEmail(
      'global.me23@gmail.com',
    );

    expect(result).toEqual(
      expect.objectContaining({
        searchedEmail: 'global.me23@gmail.com',
        user: expect.objectContaining({ id: 2008 }),
        branchAssignments: [],
        workspaceActivationCandidates: [
          expect.objectContaining({ branchId: 41 }),
        ],
        summary: expect.objectContaining({
          status: 'ACTIVATION_REQUIRED',
          likelyRootCause:
            'Set a branch service format such as RETAIL before starting activation.',
        }),
      }),
    );
  });

  it('returns portal diagnostics when the user email does not exist', async () => {
    usersRepository.findOne.mockResolvedValue(null);

    const result = await service.getPortalAccessDiagnosticsByEmail(
      'missing@example.com',
    );

    expect(result).toEqual(
      expect.objectContaining({
        searchedEmail: 'missing@example.com',
        user: null,
        branchAssignments: [],
        workspaceActivationCandidates: [],
        summary: expect.objectContaining({
          status: 'USER_NOT_FOUND',
        }),
      }),
    );
  });

  it('returns merged POS branch summaries only for branches with active POS_CORE access', async () => {
    branchesRepository.find.mockResolvedValue([
      {
        id: 5,
        name: 'HQ Branch',
        code: 'HQ-5',
        createdAt: new Date('2026-03-01T00:00:00.000Z'),
      },
      {
        id: 6,
        name: 'Inventory Only Branch',
        code: 'INV-6',
        createdAt: new Date('2026-03-01T00:00:00.000Z'),
      },
    ]);
    assignmentsRepository.find.mockResolvedValue([
      {
        branchId: 8,
        role: BranchStaffRole.OPERATOR,
        permissions: ['OPEN_REGISTER'],
        createdAt: new Date('2026-03-02T00:00:00.000Z'),
        branch: {
          id: 8,
          name: 'Airport Branch',
          code: 'AIR-8',
          isActive: true,
        },
      },
    ]);
    retailEntitlementsService.getBranchWorkspaceStatus
      .mockResolvedValueOnce({
        tenant: { id: 21, name: 'HQ Retail' },
        subscription: {
          status: TenantSubscriptionStatus.ACTIVE,
          planCode: 'POS_BRANCH',
        },
        entitlements: [{ module: RetailModule.POS_CORE }],
        hasPosModule: true,
        workspaceStatus: 'ACTIVE',
        trialStartedAt: null,
        trialEndsAt: null,
        trialDaysRemaining: null,
      })
      .mockResolvedValueOnce({
        tenant: { id: 23, name: 'Inventory Only Retail' },
        entitlements: [{ module: RetailModule.INVENTORY_CORE }],
        hasPosModule: false,
        workspaceStatus: 'ACTIVE',
        trialStartedAt: null,
        trialEndsAt: null,
        trialDaysRemaining: null,
      })
      .mockResolvedValueOnce({
        tenant: { id: 22, name: 'Airport Retail' },
        subscription: {
          status: TenantSubscriptionStatus.ACTIVE,
          planCode: 'POS_BRANCH',
        },
        entitlements: [
          { module: RetailModule.INVENTORY_CORE },
          { module: RetailModule.POS_CORE },
        ],
        hasPosModule: true,
        workspaceStatus: 'ACTIVE',
        trialStartedAt: null,
        trialEndsAt: null,
        trialDaysRemaining: null,
      });

    const result = await service.getPosBranchSummariesForUser({ id: 7 });

    expect(result).toEqual([
      expect.objectContaining({
        branchId: 5,
        branchName: 'HQ Branch',
        role: BranchStaffRole.MANAGER,
        isOwner: true,
        retailTenantId: 21,
        modules: [RetailModule.POS_CORE],
        capabilities: [],
      }),
      expect.objectContaining({
        branchId: 8,
        branchName: 'Airport Branch',
        role: BranchStaffRole.OPERATOR,
        permissions: ['OPEN_REGISTER'],
        isOwner: false,
        retailTenantId: 22,
        modules: [RetailModule.INVENTORY_CORE, RetailModule.POS_CORE],
        capabilities: [],
      }),
    ]);
    expect(result).toHaveLength(2);
    expect(result.map((entry) => entry.branchId)).toEqual([5, 8]);
  });

  it('persists delegated capabilities when updating a manager assignment', async () => {
    assignmentsRepository.findOne
      .mockResolvedValueOnce({
        id: 88,
        capabilities: [BranchStaffCapability.MANAGE_BRANCH_STAFF],
      })
      .mockResolvedValueOnce({
        id: 99,
        branchId: 7,
        userId: 51,
        role: BranchStaffRole.MANAGER,
        permissions: ['OPEN_REGISTER'],
        assignedSurfaces: ['reports'],
        capabilities: [],
        isActive: true,
        user: { id: 51, email: 'manager@example.com' },
      });

    await service.updateAssignment(
      7,
      51,
      {
        assignedSurfaces: ['reports', 'staff'],
        capabilities: [BranchStaffCapability.MANAGE_BRANCH_STAFF],
      },
      { id: 17, roles: ['USER'] },
    );

    expect(assignmentsRepository.update).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        assignedSurfaces: ['reports', 'staff'],
        capabilities: [BranchStaffCapability.MANAGE_BRANCH_STAFF],
      }),
    );
  });

  describe('renaming a staff login (SMAG 2026-11-14: the cashier login was "Cashier")', () => {
    const assignmentFor = (email: string, displayName = 'Cashier') => ({
      id: 324,
      branchId: 128,
      userId: 2381,
      role: BranchStaffRole.OPERATOR,
      permissions: [],
      assignedSurfaces: null,
      capabilities: [],
      isActive: true,
      user: { id: 2381, email, displayName },
    });
    const owner = { id: 1863, roles: ['VENDOR'] };
    const asOwnerFinding = (row: unknown) => {
      // assertCanManageBranchStaff reads the actor's own assignment first.
      assignmentsRepository.findOne
        .mockResolvedValueOnce({
          id: 314,
          capabilities: [BranchStaffCapability.MANAGE_BRANCH_STAFF],
        })
        .mockResolvedValueOnce(row);
    };

    it('renames a branch-made login, so its receipts carry the person’s name', async () => {
      asOwnerFinding(assignmentFor('pos.m.smag.cashier@sys.internal'));
      const saved = await service.updateAssignment(
        128,
        2381,
        { displayName: '  Naxwo ' },
        owner,
      );
      expect(usersRepository.update).toHaveBeenCalledWith(
        { id: 2381 },
        { displayName: 'Naxwo' },
      );
      expect(saved.user?.displayName).toBe('Naxwo');
    });

    it('never renames a person’s own account', async () => {
      asOwnerFinding(assignmentFor('someone@gmail.com', 'Someone'));
      await expect(
        service.updateAssignment(128, 2381, { displayName: 'Other' }, owner),
      ).rejects.toThrow(/created by the branch/);
      expect(usersRepository.update).not.toHaveBeenCalled();
      expect(assignmentsRepository.update).not.toHaveBeenCalled();
    });

    it('refuses a blank name, and writes nothing when the name is unchanged', async () => {
      asOwnerFinding(assignmentFor('pos.m.smag.cashier@sys.internal'));
      await expect(
        service.updateAssignment(128, 2381, { displayName: '   ' }, owner),
      ).rejects.toThrow(/needs a name/);
      asOwnerFinding(assignmentFor('pos.m.smag.cashier@sys.internal', 'Naxwo'));
      await service.updateAssignment(
        128,
        2381,
        { displayName: 'Naxwo' },
        owner,
      );
      expect(usersRepository.update).not.toHaveBeenCalled();
    });
  });

  it('returns activation candidates for branches that exist but are not yet activated for POS-S', async () => {
    branchesRepository.find.mockResolvedValue([
      {
        id: 5,
        name: 'HQ Branch',
        code: 'HQ-5',
        retailTenantId: 21,
        createdAt: new Date('2026-03-01T00:00:00.000Z'),
      },
    ]);
    assignmentsRepository.find.mockResolvedValue([]);
    retailEntitlementsService.getBranchWorkspaceStatus.mockResolvedValue({
      tenant: { id: 21, name: 'HQ Retail' },
      subscription: {
        status: TenantSubscriptionStatus.PAST_DUE,
        planCode: 'POS_BRANCH',
      },
      entitlements: [{ module: RetailModule.POS_CORE }],
      hasPosModule: true,
      workspaceStatus: 'PAST_DUE',
      trialStartedAt: null,
      trialEndsAt: null,
      trialDaysRemaining: null,
    });

    const result = await service.getPosWorkspaceActivationCandidatesForUser({
      id: 7,
    });

    expect(result).toEqual([
      expect.objectContaining({
        branchId: 5,
        branchName: 'HQ Branch',
        retailTenantId: 21,
        retailTenantName: 'HQ Retail',
        workspaceStatus: 'PAST_DUE',
        subscriptionStatus: TenantSubscriptionStatus.PAST_DUE,
        planCode: 'POS_BRANCH',
        canStartActivation: true,
        canOpenNow: false,
        pricing: {
          amount: 3900,
          currency: 'ETB',
          billingInterval: TenantBillingInterval.MONTHLY,
          paymentMethod: 'TRANSFER',
          subscriptionOptions: [
            {
              period: 'MONTHLY',
              months: 1,
              amount: 3900,
              currency: 'ETB',
              label: '1 month',
              planCode: 'POS_BRANCH_1M',
            },
            {
              period: 'ONE_YEAR',
              months: 12,
              amount: 42120,
              currency: 'ETB',
              label: '1 year',
              planCode: 'POS_BRANCH_1Y',
            },
          ],
        },
      }),
    ]);
  });
  describe('canPayNow (early trial conversion)', () => {
    function stubTrialBranch(
      workspaceOverrides: Record<string, any> = {},
      branchOverrides: Record<string, any> = {},
    ) {
      branchesRepository.find.mockResolvedValue([
        {
          id: 5,
          name: 'Bole Bites',
          code: 'BB-5',
          createdAt: new Date('2026-07-01T00:00:00.000Z'),
          ...branchOverrides,
        },
      ]);
      assignmentsRepository.find.mockResolvedValue([]);
      retailEntitlementsService.getBranchWorkspaceStatus.mockResolvedValue({
        tenant: { id: 21, name: 'Bole Retail' },
        subscription: {
          status: TenantSubscriptionStatus.TRIAL,
          planCode: 'POS_BRANCH_TRIAL_14D',
          endsAt: new Date(Date.now() + 9 * 86_400_000),
        },
        entitlements: [{ module: RetailModule.POS_CORE }],
        hasPosModule: true,
        workspaceStatus: 'ACTIVE',
        ...workspaceOverrides,
      });
    }

    it('lets the owner of a live trial branch pay early, without making it an activation candidate', async () => {
      stubTrialBranch();

      const [summary] = await service.getPosBranchSummariesForUser({ id: 7 });

      expect(summary).toMatchObject({
        branchId: 5,
        isTrialWorkspace: true,
        canPayNow: true,
        // The workspace is open, so it is NOT awaiting activation.
        canStartActivation: false,
        canOpenNow: true,
      });
    });

    it('does not offer early payment on a paid branch', async () => {
      stubTrialBranch({
        subscription: {
          status: TenantSubscriptionStatus.ACTIVE,
          planCode: 'POS_BRANCH_1M',
          endsAt: new Date(Date.now() + 20 * 86_400_000),
        },
      });

      const [summary] = await service.getPosBranchSummariesForUser({ id: 7 });

      expect(summary).toMatchObject({
        isTrialWorkspace: false,
        canPayNow: false,
      });
    });

    it('reads a cashier’s permissions through array-literal punctuation', async () => {
      /* `permissions` is a simple-array — ONE text column split on commas — so a
         row written as a Postgres array literal survives the write and then
         splits into rubbish at both ends. Three SMAG School (#128) cashier rows
         are stored exactly like this, and because OPEN_REGISTER happened to be
         first, their operator could not open a register session all week while
         the roster screen showed the permission plainly granted.

         Sanitising HERE is deliberate: this summary is the single source for
         both the token's permissions claim and the roster the register renders
         its buttons from. Cleaning either one alone would leave a till showing
         a button the server refuses — which is the whole shape of this bug. */
      branchesRepository.find.mockResolvedValue([]);
      assignmentsRepository.find.mockResolvedValue([
        {
          branchId: 5,
          role: BranchStaffRole.OPERATOR,
          permissions: [
            '{"OPEN_REGISTER,CLOSE_REGISTER,SETTLE_FEE_PAYMENT"',
            'VIEW_FOLIO',
            'VIEW_FOLIO_BOARD}',
          ],
          createdAt: new Date('2026-08-17T07:21:01.000Z'),
          branch: {
            id: 5,
            name: 'SMAG School',
            code: 'SMAG-5',
            isActive: true,
          },
        },
      ]);
      retailEntitlementsService.getBranchWorkspaceStatus.mockResolvedValue({
        tenant: { id: 21, name: 'SMAG Retail' },
        subscription: {
          status: TenantSubscriptionStatus.ACTIVE,
          planCode: 'POS_BRANCH_1M',
        },
        entitlements: [{ module: RetailModule.POS_CORE }],
        hasPosModule: true,
        workspaceStatus: 'ACTIVE',
      });

      const [summary] = await service.getPosBranchSummariesForUser({ id: 7 });

      // The whole first element is one code as far as the column is concerned —
      // it is quoted BECAUSE it contains commas, so the split cannot recover the
      // three codes inside it. What must not happen is the punctuation silently
      // eating the codes at the edges of the list.
      expect(summary.permissions).toContain('VIEW_FOLIO');
      expect(summary.permissions).toContain('VIEW_FOLIO_BOARD');
      expect(summary.permissions.some((code) => /[^A-Z0-9_]/.test(code))).toBe(
        false,
      );
    });

    describe('a branch that has never been paid for', () => {
      const neverPaid = {
        subscription: null,
        workspaceStatus: 'PAYMENT_REQUIRED',
        salesLocked: true,
      };

      it('is listed as an open branch — for setup, with its till shut — and takes its first payment', async () => {
        stubTrialBranch(neverPaid);

        const [summary] = await service.getPosBranchSummariesForUser({ id: 7 });

        expect(summary).toMatchObject({
          branchId: 5,
          workspaceStatus: 'PAYMENT_REQUIRED',
          salesLocked: true,
          canOpenNow: true,
          canPayNow: true,
          isTrialWorkspace: false,
        });
      });

      it('is not ALSO an activation candidate — Seller HQ would list it twice', async () => {
        stubTrialBranch(neverPaid);

        const candidates =
          await service.getPosWorkspaceActivationCandidatesForUser({ id: 7 });

        expect(candidates).toEqual([]);
      });

      it('stays closed, and stays a candidate, when setup access is off', async () => {
        // With POS_UNPAID_SETUP_ACCESS=off the status carries no salesLocked.
        stubTrialBranch({ ...neverPaid, salesLocked: false });

        expect(await service.getPosBranchSummariesForUser({ id: 7 })).toEqual(
          [],
        );
        expect(
          await service.getPosWorkspaceActivationCandidatesForUser({ id: 7 }),
        ).toEqual([
          expect.objectContaining({ branchId: 5, canOpenNow: false }),
        ]);
      });

      it('lists a LAPSED branch the same way, keeping its real status', async () => {
        stubTrialBranch({
          subscription: {
            status: TenantSubscriptionStatus.EXPIRED,
            planCode: 'POS_BRANCH_1M',
            endsAt: new Date(Date.now() - 20 * 86_400_000),
          },
          workspaceStatus: 'EXPIRED',
          salesLocked: true,
        });

        const [summary] = await service.getPosBranchSummariesForUser({ id: 7 });

        expect(summary).toMatchObject({
          workspaceStatus: 'EXPIRED',
          salesLocked: true,
          canOpenNow: true,
          canPayNow: true,
        });
        expect(
          await service.getPosWorkspaceActivationCandidatesForUser({ id: 7 }),
        ).toEqual([]);
      });

      it('marks a paid branch as not locked', async () => {
        stubTrialBranch({
          subscription: {
            status: TenantSubscriptionStatus.ACTIVE,
            planCode: 'POS_BRANCH_1M',
            endsAt: new Date(Date.now() + 20 * 86_400_000),
          },
        });

        const [summary] = await service.getPosBranchSummariesForUser({ id: 7 });

        expect(summary).toMatchObject({
          workspaceStatus: 'ACTIVE',
          salesLocked: false,
        });
      });
    });

    it('does not let an operator pay for the branch they work in', async () => {
      branchesRepository.find.mockResolvedValue([]);
      assignmentsRepository.find.mockResolvedValue([
        {
          branchId: 5,
          role: BranchStaffRole.OPERATOR,
          permissions: ['OPEN_REGISTER'],
          createdAt: new Date('2026-07-01T00:00:00.000Z'),
          branch: { id: 5, name: 'Bole Bites', code: 'BB-5', isActive: true },
        },
      ]);
      retailEntitlementsService.getBranchWorkspaceStatus.mockResolvedValue({
        tenant: { id: 21, name: 'Bole Retail' },
        subscription: {
          status: TenantSubscriptionStatus.TRIAL,
          planCode: 'POS_BRANCH_TRIAL_14D',
          endsAt: new Date(Date.now() + 9 * 86_400_000),
        },
        entitlements: [{ module: RetailModule.POS_CORE }],
        hasPosModule: true,
        workspaceStatus: 'ACTIVE',
      });

      const [summary] = await service.getPosBranchSummariesForUser({ id: 7 });

      expect(summary).toMatchObject({
        isTrialWorkspace: true,
        canPayNow: false,
      });
    });
  });

  describe('setUnlockPin', () => {
    const owner = { id: 7, roles: ['SUPER_ADMIN'] };
    const assignmentAt = (serviceFormat: string, lane: string) => ({
      id: 31,
      branchId: 115,
      userId: 2456,
      isActive: true,
      posExperienceProfileCode: lane,
      branch: { id: 115, serviceFormat },
    });

    beforeEach(() => {
      auditService.log.mockResolvedValue(undefined);
    });

    it('lets a teacher take a PIN another teacher already holds — no fingerprint stored', async () => {
      assignmentsRepository.findOne.mockResolvedValueOnce(
        assignmentAt('SCHOOL', 'SCHOOL_TEACHER'),
      );

      await expect(
        service.setUnlockPin(115, 2456, '1122', owner),
      ).resolves.toMatchObject({ userId: 2456, hasPin: true });

      // Only the assignment lookup: no collision search at a school.
      expect(assignmentsRepository.findOne).toHaveBeenCalledTimes(1);
      expect(assignmentsRepository.update).toHaveBeenCalledWith(
        { id: 31 },
        expect.objectContaining({
          unlockPinHash: expect.any(String),
          unlockPinFingerprint: null,
        }),
      );
    });

    it('still refuses a QSR waiter the digits another waiter holds', async () => {
      assignmentsRepository.findOne
        .mockResolvedValueOnce(assignmentAt('QSR', 'QSR_WAITER'))
        .mockResolvedValueOnce({ id: 32, userId: 2457 });

      await expect(
        service.setUnlockPin(115, 2456, '1122', owner),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'POS_PIN_IN_USE' }),
      });
      expect(assignmentsRepository.update).not.toHaveBeenCalled();
    });
  });
});
