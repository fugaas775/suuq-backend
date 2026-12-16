import { resolveDefaultBranchSelection } from './pos-portal-auth.controller';

describe('resolveDefaultBranchSelection', () => {
  it('walks an owner straight into their one paid branch, whatever else is locked', () => {
    // One working branch, one never paid for, one lapsed: this used to be a
    // single-branch sign-in and must stay one.
    expect(
      resolveDefaultBranchSelection([
        { branchId: 5, salesLocked: true },
        { branchId: 8, salesLocked: false },
        { branchId: 9, salesLocked: true },
      ]),
    ).toEqual({ defaultBranchId: 8, requiresBranchSelection: false });
  });

  it('asks which branch when more than one is paid', () => {
    expect(
      resolveDefaultBranchSelection([
        { branchId: 5, salesLocked: false },
        { branchId: 8, salesLocked: false },
        { branchId: 9, salesLocked: true },
      ]),
    ).toEqual({ defaultBranchId: null, requiresBranchSelection: true });
  });

  it('opens the only branch of an account that has paid for nothing yet', () => {
    expect(
      resolveDefaultBranchSelection([{ branchId: 5, salesLocked: true }]),
    ).toEqual({ defaultBranchId: 5, requiresBranchSelection: false });
  });

  it('asks when nothing is paid and there are several', () => {
    expect(
      resolveDefaultBranchSelection([
        { branchId: 5, salesLocked: true },
        { branchId: 9, salesLocked: true },
      ]),
    ).toEqual({ defaultBranchId: null, requiresBranchSelection: true });
  });

  it('has nothing to choose for a branchless account', () => {
    expect(resolveDefaultBranchSelection([])).toEqual({
      defaultBranchId: null,
      requiresBranchSelection: false,
    });
  });
});
