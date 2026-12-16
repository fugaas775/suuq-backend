/**
 * A branch that has never been paid for is open for SETUP, with its till shut.
 *
 * Until 16 December 2026 a new account met a payment form before it had seen a
 * single screen: name the business, then pay 500 ETB for the 14-day trial and
 * wait for the receipt to be verified. Owners were being asked to buy something
 * they had not been shown.
 *
 * Now the door is open and the till is the only thing behind the payment. An
 * unpaid new branch can sign in, add its products and services, its staff and
 * its settings; what it cannot do is REGISTER A SALE in Suuq POS — open a
 * register session, ring up a basket, post a folio charge. Paying (the trial or
 * a full term) opens the till, exactly as it opened the whole branch before.
 *
 * "Never paid" is the workspace status PAYMENT_REQUIRED and nothing else: no
 * subscription row, or a TRIAL row that is not a live free period. A branch
 * whose subscription has EXPIRED, is PAST_DUE or was CANCELLED is a different
 * conversation — it has traded, and it is renewed, not set up — so it keeps the
 * paywall it always had.
 */

/**
 * POS_UNPAID_SETUP_ACCESS=off puts the payment back at the door without a
 * deploy. Anything else, including unset, leaves setup access on.
 */
export function isUnpaidSetupAccessEnabled(): boolean {
  const configured = String(process.env.POS_UNPAID_SETUP_ACCESS || '')
    .trim()
    .toLowerCase();
  return !['off', 'false', '0', 'no'].includes(configured);
}

/** Open for setup, till shut: the status a never-paid branch reports. */
export function isUnpaidSetupWorkspaceStatus(
  workspaceStatus: string | null | undefined,
): boolean {
  return isUnpaidSetupAccessEnabled() && workspaceStatus === 'PAYMENT_REQUIRED';
}

/** The code the web app reads to show "pay to open the till" instead of an error. */
export const POS_TILL_PAYMENT_REQUIRED_CODE = 'POS_TILL_PAYMENT_REQUIRED';

export const POS_TILL_PAYMENT_REQUIRED_MESSAGE =
  'This branch has not been paid for yet. Everything else is open — start the 14-day trial or a subscription to register sales in Suuq POS.';

/** HTTP methods that only read. A till endpoint stays readable while unpaid. */
export function isReadOnlyHttpMethod(method: string | null | undefined) {
  const normalized = String(method || '').toUpperCase();
  return (
    normalized === 'GET' || normalized === 'HEAD' || normalized === 'OPTIONS'
  );
}
