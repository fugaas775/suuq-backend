import {
  isReadOnlyHttpMethod,
  isUnpaidSetupAccessEnabled,
  isUnpaidSetupWorkspaceStatus,
} from './pos-unpaid-setup.policy';

describe('pos-unpaid-setup.policy', () => {
  const previous = process.env.POS_UNPAID_SETUP_ACCESS;
  afterEach(() => {
    if (previous === undefined) delete process.env.POS_UNPAID_SETUP_ACCESS;
    else process.env.POS_UNPAID_SETUP_ACCESS = previous;
  });

  it('is on unless it is switched off', () => {
    delete process.env.POS_UNPAID_SETUP_ACCESS;
    expect(isUnpaidSetupAccessEnabled()).toBe(true);
    process.env.POS_UNPAID_SETUP_ACCESS = 'on';
    expect(isUnpaidSetupAccessEnabled()).toBe(true);
    for (const off of ['off', 'OFF', 'false', '0', 'no']) {
      process.env.POS_UNPAID_SETUP_ACCESS = off;
      expect(isUnpaidSetupAccessEnabled()).toBe(false);
    }
  });

  it('opens only a branch that has never been paid for', () => {
    delete process.env.POS_UNPAID_SETUP_ACCESS;
    expect(isUnpaidSetupWorkspaceStatus('PAYMENT_REQUIRED')).toBe(true);
    // Lapsed, overdue and cancelled branches renew; they are not set up.
    for (const status of [
      'ACTIVE',
      'EXPIRED',
      'PAST_DUE',
      'CANCELLED',
      'TENANT_INACTIVE',
      'MODULE_SETUP_REQUIRED',
      null,
    ]) {
      expect(isUnpaidSetupWorkspaceStatus(status)).toBe(false);
    }
  });

  it('opens nothing when switched off', () => {
    process.env.POS_UNPAID_SETUP_ACCESS = 'off';
    expect(isUnpaidSetupWorkspaceStatus('PAYMENT_REQUIRED')).toBe(false);
  });

  it('treats GET, HEAD and OPTIONS as reads and everything else as a write', () => {
    expect(isReadOnlyHttpMethod('GET')).toBe(true);
    expect(isReadOnlyHttpMethod('head')).toBe(true);
    expect(isReadOnlyHttpMethod('OPTIONS')).toBe(true);
    expect(isReadOnlyHttpMethod('POST')).toBe(false);
    expect(isReadOnlyHttpMethod('PATCH')).toBe(false);
    expect(isReadOnlyHttpMethod(undefined)).toBe(false);
  });
});
