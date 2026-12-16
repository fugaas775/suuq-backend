import { SetMetadata } from '@nestjs/common';

export const PAID_WORKSPACE_TILL_KEY = 'retail-paid-workspace-till';

/**
 * Marks a controller (or one handler) as TRADING: registering a sale or a
 * service in Suuq POS, or keeping the records of a working day (attendance,
 * marks, parent messages, payroll and purchase runs, kitchen tickets).
 *
 * A branch that has never been paid for, or whose subscription has lapsed,
 * still opens — but RetailModulesGuard refuses every WRITE here until a payment
 * has been verified (see pos-unpaid-setup.policy.ts). Reads are left alone, so
 * its people can see what they have. Setup endpoints are simply not marked.
 */
export const PaidWorkspaceTill = () =>
  SetMetadata(PAID_WORKSPACE_TILL_KEY, true);
