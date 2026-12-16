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

/** Open for setup, trading shut: the status a never-paid branch reports. */
export function isUnpaidSetupWorkspaceStatus(
  workspaceStatus: string | null | undefined,
): boolean {
  return isUnpaidSetupAccessEnabled() && workspaceStatus === 'PAYMENT_REQUIRED';
}

/**
 * A branch whose subscription or free period has run out is treated the same
 * way: its people can still sign in, see their records and pay from Branch
 * billing — what stops is trading. It used to be turned away at the sign-in
 * screen, where the only thing it could do was fill in a payment form it had
 * no context for, and where its own history was out of reach.
 *
 * POS_LAPSED_READ_ACCESS=off shuts a lapsed branch out at the door again.
 */
export function isLapsedReadAccessEnabled(): boolean {
  const configured = String(process.env.POS_LAPSED_READ_ACCESS || '')
    .trim()
    .toLowerCase();
  return !['off', 'false', '0', 'no'].includes(configured);
}

const LAPSED_WORKSPACE_STATUSES = ['EXPIRED', 'PAST_DUE', 'CANCELLED'];

export function isLapsedWorkspaceStatus(
  workspaceStatus: string | null | undefined,
): boolean {
  return LAPSED_WORKSPACE_STATUSES.includes(String(workspaceStatus || ''));
}

/**
 * The one question the rest of the code asks: does this branch open with its
 * trading locked? True for a never-paid branch and for a lapsed one.
 */
export function isOpenWithTradingLocked(
  workspaceStatus: string | null | undefined,
): boolean {
  if (isUnpaidSetupWorkspaceStatus(workspaceStatus)) return true;
  return (
    isLapsedReadAccessEnabled() && isLapsedWorkspaceStatus(workspaceStatus)
  );
}

/** The code the web app reads to show "pay to open" instead of an error. */
export const POS_TILL_PAYMENT_REQUIRED_CODE = 'POS_TILL_PAYMENT_REQUIRED';

/**
 * What is locked is TRADING, not only the till: registering sales and services
 * in Suuq POS, and the records of a working day — attendance, marks, messages
 * to parents, lesson plans, payroll runs, purchase runs, kitchen tickets.
 * Without the second half a school could run every term on an unpaid branch,
 * because none of that passes through the till. Setting up — products, classes,
 * rooms, timetables, staff, settings — stays open.
 */
export const POS_TILL_PAYMENT_REQUIRED_MESSAGE =
  'This branch has not been paid for yet. Setting up is open — to register sales in Suuq POS and keep daily records, start the 14-day trial or a subscription from Branch billing.';

export const POS_TILL_RENEWAL_REQUIRED_MESSAGE =
  'This branch’s subscription has ended. Your records are still here — renew from Branch billing to register sales in Suuq POS and keep daily records again.';

export function describeTradingLock(
  workspaceStatus: string | null | undefined,
): string {
  return isLapsedWorkspaceStatus(workspaceStatus)
    ? POS_TILL_RENEWAL_REQUIRED_MESSAGE
    : POS_TILL_PAYMENT_REQUIRED_MESSAGE;
}

/** HTTP methods that only read. A locked endpoint stays readable. */
export function isReadOnlyHttpMethod(method: string | null | undefined) {
  const normalized = String(method || '').toUpperCase();
  return (
    normalized === 'GET' || normalized === 'HEAD' || normalized === 'OPTIONS'
  );
}
