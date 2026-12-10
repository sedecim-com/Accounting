import { describe, it, expect } from 'vitest';
import { heldIepsLeft, iepsBackOf, iepsTakeOf, takeFromAdvance } from '../../../src/services/payments/customer-advance.js';

// MNE-001-422 (#623) · what one allocation takes from a receipt's advance, by hand.
const advance = { total: '1160.00', iva: '160.00', consumed: '0', cancelled: '0', plain: '0' };

describe('takeFromAdvance', () => {
  it('in full: the base and the whole IVA', () => {
    expect(takeFromAdvance({ ...advance, applied: '1160.00' })).toEqual({ plain: '0.0000', base: '1000.0000', iva: '160.0000' });
  });

  // MNE-001-862 part 2e · cents: the targets are 160 × 386.67 / 1,160 = 53.3338 → 53.33, 160 × 773.34 / 1,160 =
  // 106.6676 → 106.67, and 160.00, so the parts are 53.33, 53.34 and 53.33 (they were 53.3338, 53.3338, 53.3324).
  it('in three parts the cumulative target leaves no cent: 53.33, 53.34 and 53.33', () => {
    const first = takeFromAdvance({ ...advance, applied: '386.67' });
    const second = takeFromAdvance({ ...advance, consumed: '386.67', cancelled: first.iva, applied: '386.67' });
    const third = takeFromAdvance({ ...advance, consumed: '773.34', cancelled: '106.67', applied: '386.66' });
    expect([first.iva, second.iva, third.iva]).toEqual(['53.3300', '53.3400', '53.3300']);
    expect([first.base, second.base, third.base]).toEqual(['333.3400', '333.3300', '333.3300']);
  });

  it('an advance whose earlier parts cancelled a fraction of a cent takes the cents that are left: 106.66 of 106.6662', () => {
    // Posted before MNE-001-862: 53.3338 cancelled. The last part would take 160 − 53.3338 = 106.6662; it takes
    // 106.66 and 0.0062 stays on the account for MNE-001-863.
    expect(takeFromAdvance({ ...advance, consumed: '386.67', cancelled: '53.3338', applied: '773.33' }))
      .toEqual({ plain: '0.0000', base: '666.6700', iva: '106.6600' });
  });

  it('takes the cash that carries no advance IVA first, and the advance after it', () => {
    // 1,160.00 of plain cash on account beside an advance of 1,160.00.
    expect(takeFromAdvance({ ...advance, plain: '1160.00', applied: '1160.00' }))
      .toEqual({ plain: '1160.0000', base: '0.0000', iva: '0.0000' });
    expect(takeFromAdvance({ ...advance, plain: '1000.00', applied: '1160.00' }))
      // 160 × 160 / 1,160 = 22.0690 → 22.07
      .toEqual({ plain: '1000.0000', base: '137.9300', iva: '22.0700' });
  });

  it('an exempt advance takes its base and cancels nothing', () => {
    expect(takeFromAdvance({ ...advance, iva: '0', applied: '500.00' })).toEqual({ plain: '0.0000', base: '500.0000', iva: '0.0000' });
  });
});

// MNE-001-590 (#792) · the IEPS one allocation takes from the cash on account, by hand.
describe('iepsTakeOf', () => {
  it('at the pool\'s own ratio, half up to the cent: 80 × 1,160 / 1,252.80 = 74.0741 → 74.07, and 80 × 626.40 / 1,252.80 = 40.00', () => {
    expect(iepsTakeOf({ left: '80.0000', cashLeft: '1252.80', fromAdvance: '1160.00' })).toBe('74.0700');
    expect(iepsTakeOf({ left: '80.0000', cashLeft: '1252.80', fromAdvance: '626.40' })).toBe('40.0000');
  });

  it('the take that empties the pool gets the exact remainder: 80.00 − 74.07 = 5.93 on the last 92.80', () => {
    expect(iepsTakeOf({ left: '5.9300', cashLeft: '92.80', fromAdvance: '92.80' })).toBe('5.9300');
    // A pool that holds a fraction posted before gives its cents: 5.92 of 5.9259, and 0.0059 stays for MNE-001-863.
    expect(iepsTakeOf({ left: '5.9259', cashLeft: '92.80', fromAdvance: '92.80' })).toBe('5.9200');
    expect(iepsTakeOf({ left: '40.0000', cashLeft: '626.40', fromAdvance: '700.00' })).toBe('40.0000');
  });

  it('nothing when the cash takes nothing from the pool or the pool carries no IEPS, and the rest when no cash is left', () => {
    expect(iepsTakeOf({ left: '80.0000', cashLeft: '1252.80', fromAdvance: '0' })).toBe('0.0000');
    expect(iepsTakeOf({ left: '0', cashLeft: '1252.80', fromAdvance: '500.00' })).toBe('0.0000');
    expect(iepsTakeOf({ left: '-1.0000', cashLeft: '1252.80', fromAdvance: '500.00' })).toBe('0.0000');
    expect(iepsTakeOf({ left: '3.0000', cashLeft: '0', fromAdvance: '0.01' })).toBe('3.0000');
  });
});

// MNE-001-608 (#792) · what a held cheque's cashing causes of the IEPS its cash back on account carries, once the
// cash live rows took from that pool under `defer_to_cashing` is out. Figures by hand.
describe('heldIepsLeft', () => {
  it('nothing taken: the whole 80.00 (H1)', () => {
    expect(heldIepsLeft(['80.0000'], { cash: '1252.8000', consumed: '0' })).toEqual(['80.0000']);
  });

  it('626.40 of 1,252.80 taken: 80.00 − 40.00 = 40.00 (H4)', () => {
    expect(heldIepsLeft(['80.0000'], { cash: '1252.8000', consumed: '626.4000' })).toEqual(['40.0000']);
  });

  it('all of it taken, or more: none (H3)', () => {
    expect(heldIepsLeft(['80.0000'], { cash: '1252.8000', consumed: '1252.8000' })).toEqual(['0.0000']);
    expect(heldIepsLeft(['80.0000'], { cash: '1252.8000', consumed: '1300.0000' })).toEqual(['0.0000']);
  });

  it('two invoices: 100.00 left of 30.00 + 120.00, split 20.00 / 80.00, the last taking the remainder', () => {
    // take = 150 × 500 / 1,500 = 50, so 100 is left; 30 × 100 / 150 = 20 and 100 − 20 = 80.
    expect(heldIepsLeft(['30.0000', '120.0000'], { cash: '1500.0000', consumed: '500.0000' })).toEqual(['20.0000', '80.0000']);
  });

  it('an odd third: 10.00 less 10 × 1 / 3 = 3.33 leaves 6.67', () => {
    expect(heldIepsLeft(['10.0000'], { cash: '3.0000', consumed: '1.0000' })).toEqual(['6.6700']);
  });
});

// MNE-001-604 (#792) · what an unapply gives back to the cash on account beyond the invoice's own share, by hand.
describe('iepsBackOf', () => {
  it('a row all from the pool gives its take back, net of its own release: 74.0741 − 0 (U1) and 77.0370 − 40 (U2)', () => {
    expect(iepsBackOf([{ amount: '1160.00', plain: '0.0000', read: { released: '0.0000', taken: '74.0741' } }])).toBe('74.0741');
    expect(iepsBackOf([{ amount: '1206.40', plain: '0.0000', read: { released: '40.0000', taken: '77.0370' } }])).toBe('37.0370');
    expect(iepsBackOf([{ amount: '1252.80', plain: '0.0000', read: { released: '80.0000', taken: '80.0000' } }])).toBe('0.0000');
  });

  it('a mixed row keeps its plain share as before: 1,000.00 with 400.00 plain, r 60 keeps 24, so e 50 gives back 50 − 36 = 14', () => {
    expect(iepsBackOf([{ amount: '1000.00', plain: '400.00', read: { released: '60.0000', taken: '50.0000' } }])).toBe('14.0000');
    expect(iepsBackOf([{ amount: '1000.00', plain: '400.00', read: { released: '60.0000', taken: '36.0000' } }])).toBe('0.0000');
  });

  it('negative when the pool carried less than was released on it, and the plain share rounds half up', () => {
    expect(iepsBackOf([{ amount: '1000.00', plain: '0.0000', read: { released: '80.0000', taken: '0.0000' } }])).toBe('-80.0000');
    // kept = 10 × 1 / 3 = 3.33, so the pool's part is 6.67 and e 7 gives back 0.33.
    expect(iepsBackOf([{ amount: '3.00', plain: '1.00', read: { released: '10.0000', taken: '7.0000' } }])).toBe('0.3300');
  });

  it('a plain row, or a row written before this task (no reading), gives back nothing; rows add up', () => {
    expect(iepsBackOf([{ amount: '500.00', plain: '500.00', read: { released: '40.0000', taken: '0.0000' } }])).toBe('0.0000');
    expect(iepsBackOf([{ amount: '1160.00', plain: '0.0000' }])).toBe('0.0000');
    expect(iepsBackOf([
      { amount: '1160.00', plain: '0.0000', read: { released: '0.0000', taken: '74.0741' } },
      { amount: '92.80', plain: '0.0000' },
      { amount: '1206.40', plain: '0.0000', read: { released: '40.0000', taken: '77.0370' } },
    ])).toBe('111.1111');
  });
});
