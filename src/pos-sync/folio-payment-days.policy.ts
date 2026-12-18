/**
 * Money taken against folios — a school's fee payments, a hotel's room
 * payments — summed by the day it came in. Pure; the service reads the rows.
 *
 * This is the server's copy of a reading the app already makes on the device
 * (pos-s `summarizeSettledFees`), kept to the same four rules so a month on
 * the Dashboard and the same month in Reports cannot disagree:
 *
 *  - A receipt is a folio payment when it is stamped with the folio
 *    (`metadata.folioId` / `backendFolioId`). A counter sale carries no stamp
 *    and is not a fee.
 *  - A refund counts against the folio of the sale it reverses: its own stamp,
 *    or — when it carries none — the stamp on the sale its
 *    `sourceReceiptNumber` names.
 *  - A payment tendered ONLY as bad debt banked nothing, and is left out.
 *  - A receipt belongs to the day of the EARLIER of `processedAt` and
 *    `occurredAt`, read in East Africa Time: a sale rung offline at 17:00 and
 *    synced after midnight is that afternoon's money.
 */
export type FolioPaymentRow = {
  receiptNumber?: string | null;
  transactionType?: string | null;
  total?: number | string | null;
  occurredAt?: Date | string | null;
  processedAt?: Date | string | null;
  metadata?: Record<string, any> | null;
  tenders?: Array<{
    method?: string | null;
    amount?: number | string | null;
  }> | null;
};

export type FolioPaymentDay = {
  day: string;
  collected: number;
  refunded: number;
  net: number;
  payments: number;
  refunds: number;
};

const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;
const text = (v: unknown) => String(v ?? '').trim();
const round = (n: number) => Math.round(n * 100) / 100;

const stamped = (m?: Record<string, any> | null) =>
  m != null && (m.folioId != null || m.backendFolioId != null);

export const isReturn = (row: FolioPaymentRow) =>
  text(row.transactionType).toUpperCase().includes('RETURN');

/** The receipt number of the sale a refund reverses, when it names one. */
export function sourceReceiptOf(row: FolioPaymentRow): string {
  return text(
    row.metadata?.sourceReceiptNumber ??
      row.metadata?.returnContext?.sourceReceiptNumber,
  );
}

/** The instant a receipt is dated by: the earlier of its two timestamps. */
export function effectiveAt(row: FolioPaymentRow): Date | null {
  const times = [row.processedAt, row.occurredAt]
    .map((v) => (v == null ? NaN : new Date(v).getTime()))
    .filter((n) => !Number.isNaN(n));
  return times.length ? new Date(Math.min(...times)) : null;
}

/** The East Africa calendar day an instant falls on, 'YYYY-MM-DD'. */
export const eatDay = (at: Date) =>
  new Date(at.getTime() + EAT_OFFSET_MS).toISOString().slice(0, 10);

/** The instants an EAT day range covers. */
export function eatRange(from: string, to: string) {
  return {
    fromAt: new Date(`${from}T00:00:00+03:00`),
    toAt: new Date(`${to}T23:59:59.999+03:00`),
  };
}

const onlyBadDebt = (row: FolioPaymentRow) => {
  const methods = (row.tenders ?? [])
    .filter((t) => Math.abs(Number(t?.amount) || 0) > 0)
    .map((t) => text(t?.method).toUpperCase())
    .filter(Boolean);
  return methods.length > 0 && methods.every((m) => m === 'BAD_DEBT');
};

/**
 * @param rows     settled receipts (PROCESSED / RECEIVED) around the window
 * @param sources  the sales that refunds in `rows` reverse, by receipt number
 *                 — may include sales from before the window
 */
export function folioPaymentsByDay(
  rows: FolioPaymentRow[],
  { from, to }: { from: string; to: string },
  sources: Map<string, FolioPaymentRow> = new Map(),
): {
  days: FolioPaymentDay[];
  collected: number;
  refunded: number;
  net: number;
} {
  const byDay = new Map<string, FolioPaymentDay>();
  for (const row of rows) {
    const at = effectiveAt(row);
    if (!at) continue;
    const day = eatDay(at);
    if (day < from || day > to) continue;
    const gross = Math.abs(Number(row.total) || 0);
    if (!(gross > 0)) continue;
    const refund = isReturn(row);
    const isFolio =
      stamped(row.metadata) ||
      (refund && stamped(sources.get(sourceReceiptOf(row))?.metadata));
    if (!isFolio) continue;
    if (!refund && onlyBadDebt(row)) continue;
    const bucket = byDay.get(day) ?? {
      day,
      collected: 0,
      refunded: 0,
      net: 0,
      payments: 0,
      refunds: 0,
    };
    if (refund) {
      bucket.refunded = round(bucket.refunded + gross);
      bucket.refunds += 1;
    } else {
      bucket.collected = round(bucket.collected + gross);
      bucket.payments += 1;
    }
    bucket.net = round(bucket.collected - bucket.refunded);
    byDay.set(day, bucket);
  }
  const days = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
  const collected = round(days.reduce((n, d) => n + d.collected, 0));
  const refunded = round(days.reduce((n, d) => n + d.refunded, 0));
  return { days, collected, refunded, net: round(collected - refunded) };
}
