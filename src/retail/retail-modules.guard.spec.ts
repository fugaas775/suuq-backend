import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RetailModule } from './entities/tenant-module-entitlement.entity';
import { RetailModulesGuard } from './retail-modules.guard';

describe('RetailModulesGuard', () => {
  let guard: RetailModulesGuard;
  let reflector: { getAllAndOverride: jest.Mock };
  let retailEntitlementsService: { assertBranchHasModules: jest.Mock };

  beforeEach(() => {
    reflector = {
      getAllAndOverride: jest.fn(),
    };
    retailEntitlementsService = {
      assertBranchHasModules: jest.fn().mockResolvedValue({
        tenant: { id: 5 },
        entitlements: [{ module: RetailModule.POS_CORE }],
      }),
    };
    guard = new RetailModulesGuard(
      reflector as unknown as Reflector,
      retailEntitlementsService as any,
    );
  });

  it('allows requests when no retail modules are required', async () => {
    reflector.getAllAndOverride.mockReturnValueOnce(undefined);

    const result = await guard.canActivate({
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({ getRequest: () => ({}) }),
    } as any);

    expect(result).toBe(true);
    expect(
      retailEntitlementsService.assertBranchHasModules,
    ).not.toHaveBeenCalled();
  });

  it('resolves branchId from body.branchId by default and loads tenant context', async () => {
    reflector.getAllAndOverride
      .mockReturnValueOnce([RetailModule.POS_CORE])
      .mockReturnValueOnce(undefined);

    const req: any = { body: { branchId: 8 } };
    const result = await guard.canActivate({
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({ getRequest: () => req }),
    } as any);

    expect(result).toBe(true);
    expect(
      retailEntitlementsService.assertBranchHasModules,
    ).toHaveBeenCalledWith(8, [RetailModule.POS_CORE]);
    expect(req.retailTenant.id).toBe(5);
  });

  it('supports an explicit retail branch context path', async () => {
    reflector.getAllAndOverride
      .mockReturnValueOnce([RetailModule.DESKTOP_BACKOFFICE])
      .mockReturnValueOnce('params.storeBranchId');

    await guard.canActivate({
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({
        getRequest: () => ({ params: { storeBranchId: '22' } }),
      }),
    } as any);

    expect(
      retailEntitlementsService.assertBranchHasModules,
    ).toHaveBeenCalledWith(22, [RetailModule.DESKTOP_BACKOFFICE]);
  });

  it('falls back to body.branchId when the configured path is empty', async () => {
    reflector.getAllAndOverride
      .mockReturnValueOnce([RetailModule.POS_CORE])
      .mockReturnValueOnce('query.branchId');

    await guard.canActivate({
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({
        getRequest: () => ({ query: {}, body: { branchId: 14 } }),
      }),
    } as any);

    expect(
      retailEntitlementsService.assertBranchHasModules,
    ).toHaveBeenCalledWith(14, [RetailModule.POS_CORE]);
  });

  it('fails when no branchId can be resolved', async () => {
    reflector.getAllAndOverride
      .mockReturnValueOnce([RetailModule.INVENTORY_CORE])
      .mockReturnValueOnce(undefined);

    await expect(
      guard.canActivate({
        getHandler: () => undefined,
        getClass: () => undefined,
        switchToHttp: () => ({ getRequest: () => ({}) }),
      } as any),
    ).rejects.toThrow(BadRequestException);
  });

  it('propagates entitlement failures', async () => {
    reflector.getAllAndOverride
      .mockReturnValueOnce([RetailModule.ACCOUNTING])
      .mockReturnValueOnce(undefined);
    retailEntitlementsService.assertBranchHasModules.mockRejectedValueOnce(
      new ForbiddenException('not entitled'),
    );

    await expect(
      guard.canActivate({
        getHandler: () => undefined,
        getClass: () => undefined,
        switchToHttp: () => ({ getRequest: () => ({ body: { branchId: 3 } }) }),
      } as any),
    ).rejects.toThrow(ForbiddenException);
  });

  describe('a branch that has never been paid for (open for setup, till shut)', () => {
    const contextFor = (req: any) =>
      ({
        getHandler: () => undefined,
        getClass: () => undefined,
        switchToHttp: () => ({ getRequest: () => req }),
      }) as any;

    beforeEach(() => {
      retailEntitlementsService.assertBranchHasModules.mockResolvedValue({
        tenant: { id: 5 },
        entitlements: [{ module: RetailModule.POS_CORE }],
        salesLocked: true,
      });
    });

    it('refuses a write to a till endpoint, with the code the web app reads', async () => {
      reflector.getAllAndOverride
        .mockReturnValueOnce([RetailModule.POS_CORE]) // required modules
        .mockReturnValueOnce(undefined) // branch context path
        .mockReturnValueOnce(true); // @PaidWorkspaceTill

      await expect(
        guard.canActivate(
          contextFor({ method: 'POST', body: { branchId: 8 } }),
        ),
      ).rejects.toMatchObject({
        response: { code: 'POS_TILL_PAYMENT_REQUIRED', branchId: 8 },
      });
    });

    it('lets a till endpoint be READ, so a dashboard shows an empty day', async () => {
      reflector.getAllAndOverride
        .mockReturnValueOnce([RetailModule.POS_CORE])
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(true);

      await expect(
        guard.canActivate(
          contextFor({ method: 'GET', query: { branchId: 8 } }),
        ),
      ).resolves.toBe(true);
    });

    it('lets every other write through — products, staff and settings are open', async () => {
      reflector.getAllAndOverride
        .mockReturnValueOnce([RetailModule.INVENTORY_CORE])
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(undefined);

      await expect(
        guard.canActivate(
          contextFor({ method: 'POST', body: { branchId: 8 } }),
        ),
      ).resolves.toBe(true);
    });

    it('does not touch a paid branch writing to the till', async () => {
      retailEntitlementsService.assertBranchHasModules.mockResolvedValue({
        tenant: { id: 5 },
        entitlements: [{ module: RetailModule.POS_CORE }],
        salesLocked: false,
      });
      reflector.getAllAndOverride
        .mockReturnValueOnce([RetailModule.POS_CORE])
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(true);

      await expect(
        guard.canActivate(
          contextFor({ method: 'POST', body: { branchId: 8 } }),
        ),
      ).resolves.toBe(true);
    });
  });
});
