import {
  eatDay,
  eatRange,
  folioPaymentsByDay,
} from './folio-payment-days.policy';

const fee = (total: number, at: string, extra: Record<string, any> = {}) => ({
  receiptNumber: `R-${at}-${total}`,
  transactionType: 'SALE',
  total,
  occurredAt: at,
  processedAt: at,
  metadata: { folioId: 5 },
  tenders: [{ method: 'CASH', amount: total }],
  ...extra,
});

describe('folio payments by day (the school Dashboard’s year of fees)', () => {
  const window = { from: '2026-12-10', to: '2026-12-18' };

  it('sums a day’s fee payments and leaves counter sales out', () => {
    const out = folioPaymentsByDay(
      [
        fee(2000, '2026-12-17T06:00:00Z'),
        fee(500, '2026-12-17T09:00:00Z'),
        fee(1500, '2026-12-18T06:00:00Z'),
        // A counter sale: no folio behind it.
        fee(75, '2026-12-18T07:00:00Z', { metadata: null }),
      ],
      window,
    );
    expect(out.days).toEqual([
      {
        day: '2026-12-17',
        collected: 2500,
        refunded: 0,
        net: 2500,
        payments: 2,
        refunds: 0,
      },
      {
        day: '2026-12-18',
        collected: 1500,
        refunded: 0,
        net: 1500,
        payments: 1,
        refunds: 0,
      },
    ]);
    expect(out).toMatchObject({ collected: 4000, refunded: 0, net: 4000 });
  });

  it('takes a refund off, finding its pupil through the sale it reverses', () => {
    const sale = fee(2000, '2026-12-01T06:00:00Z', { receiptNumber: 'S-1' });
    const out = folioPaymentsByDay(
      [
        fee(2000, '2026-12-17T06:00:00Z'),
        {
          transactionType: 'RETURN',
          total: -800,
          occurredAt: '2026-12-17T08:00:00Z',
          metadata: { returnContext: { sourceReceiptNumber: 'S-1' } },
        },
        // A refund of a counter sale is not a fee refund.
        {
          transactionType: 'RETURN',
          total: 50,
          occurredAt: '2026-12-17T08:30:00Z',
          metadata: { sourceReceiptNumber: 'C-9' },
        },
      ],
      window,
      new Map([['S-1', sale]]),
    );
    expect(out.days).toEqual([
      {
        day: '2026-12-17',
        collected: 2000,
        refunded: 800,
        net: 1200,
        payments: 1,
        refunds: 1,
      },
    ]);
  });

  it('dates a receipt by East Africa’s day, and by the earlier of its two times', () => {
    // 22:30 UTC on the 16th is 01:30 on the 17th in East Africa.
    expect(eatDay(new Date('2026-12-16T22:30:00Z'))).toBe('2026-12-17');
    const out = folioPaymentsByDay(
      [
        fee(100, '2026-12-16T22:30:00Z'),
        // Rung offline on the 17th, synced after midnight on the 18th.
        fee(300, '2026-12-17T22:00:00Z', {
          processedAt: '2026-12-17T14:00:00Z',
        }),
        // Outside the window altogether.
        fee(900, '2026-12-09T20:59:00Z'),
      ],
      window,
    );
    expect(out.days.map((d) => [d.day, d.net])).toEqual([['2026-12-17', 400]]);
    expect(eatRange('2026-12-10', '2026-12-10').fromAt.toISOString()).toBe(
      '2026-12-09T21:00:00.000Z',
    );
  });

  it('does not count money that was only written off, or a voided nothing', () => {
    const out = folioPaymentsByDay(
      [
        fee(1200, '2026-12-17T06:00:00Z', {
          tenders: [{ method: 'BAD_DEBT', amount: 1200 }],
        }),
        fee(0, '2026-12-17T06:10:00Z'),
        // Part cash, part written off: no split on the row, so it counts.
        fee(600, '2026-12-17T06:20:00Z', {
          tenders: [
            { method: 'CASH', amount: 400 },
            { method: 'BAD_DEBT', amount: 200 },
          ],
        }),
      ],
      window,
    );
    expect(out.net).toBe(600);
    expect(folioPaymentsByDay([], window)).toEqual({
      days: [],
      collected: 0,
      refunded: 0,
      net: 0,
    });
  });
});
