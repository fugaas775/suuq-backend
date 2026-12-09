import { owedQuantity, recipientStatus } from './distribution.service';

const moved = (over: Partial<Record<string, number>> = {}) => ({
  dispatched: 0,
  inTransit: 0,
  short: 0,
  damaged: 0,
  ...over,
});

describe('distribution arithmetic', () => {
  it('owes the whole plan before anything is sent', () => {
    expect(owedQuantity(840, moved())).toBe(840);
    expect(recipientStatus(840, moved())).toBe('NOT_STARTED');
  });

  it('owes nothing while a full load is on the road', () => {
    const m = moved({ dispatched: 840, inTransit: 840 });
    expect(owedQuantity(840, m)).toBe(0);
    expect(recipientStatus(840, m)).toBe('IN_TRANSIT');
  });

  it('owes short and damaged copies again', () => {
    const m = moved({ dispatched: 840, short: 12, damaged: 3 });
    expect(owedQuantity(840, m)).toBe(15);
    expect(recipientStatus(840, m)).toBe('PART_DELIVERED');
  });

  it('is delivered once the top-up arrives', () => {
    const m = moved({ dispatched: 855, short: 12, damaged: 3 });
    expect(owedQuantity(840, m)).toBe(0);
    expect(recipientStatus(840, m)).toBe('DELIVERED');
  });

  it('never owes a negative number when a plan is lowered', () => {
    expect(owedQuantity(100, moved({ dispatched: 140 }))).toBe(0);
  });

  it('says so when a recipient has nothing planned', () => {
    expect(recipientStatus(0, moved())).toBe('NOTHING_PLANNED');
  });
});
