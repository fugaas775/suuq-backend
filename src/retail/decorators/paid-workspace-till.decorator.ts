import { SetMetadata } from '@nestjs/common';

export const PAID_WORKSPACE_TILL_KEY = 'retail-paid-workspace-till';

/**
 * Marks a controller (or one handler) as THE TILL: the endpoints that register
 * a sale or a service in Suuq POS. A branch that has never been paid for is
 * open for setup everywhere else, but RetailModulesGuard refuses every write
 * here until a payment has been verified (see pos-unpaid-setup.policy.ts).
 *
 * Reads are left alone, so a dashboard that lists today's sessions shows an
 * empty day rather than an error.
 */
export const PaidWorkspaceTill = () =>
  SetMetadata(PAID_WORKSPACE_TILL_KEY, true);
