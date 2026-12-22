import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));

import { getPolicy } from '../../../src/services/policy/policy-service.js';
import {
  PTU_MONTHLY_POLICY, PTU_PROVISION_CAP_POLICY, ptuAdjustment, ptuBase, ptuForYear, ptuMonthlyAccrual, ptuToProvision,
  readPtuMonthly, readPtuProvisionCap, type PtuFigures,
} from '../../../src/services/accruals/ptu.js';

// ============================================================
// MNE-001-298 (#111) · THE PTU OF THE YEAR, BY HAND
//
// The case of the plan (#111, comment 7193210836), every figure worked on
// paper. A synthetic legal entity, year 2026:
//   ingresos acumulables 5,000,000; deducciones autorizadas 3,800,000 (already
//   net of the 94,000 below); PTU paid in 2026 90,000; tax losses pending
//   400,000; exempt pay 200,000, non-deductible at 0.47 (LISR art. 28
//   fr. XXX) = 94,000.
// ISR:  utilidad fiscal 5,000,000 − 3,800,000 − 90,000 = 1,110,000;
//       resultado fiscal 1,110,000 − 400,000 = 710,000.
// PTU:  5,000,000 − 3,800,000 − 94,000 = 1,106,000 (LISR art. 9, last two
//       paragraphs: no PTU paid, no losses, the fr. XXX part taken off);
//       10 % = 110,600.00.
// ============================================================

const YEAR_2026: PtuFigures = {
  accumulableIncome: '5000000.0000',
  authorizedDeductions: '3800000.0000',
  nonDeductibleExemptPay: '94000.0000',
  source: 'Annual computation 2026, working file v3',
};
const RATE = '0.1000';

describe('ptuBase · LISR art. 9 read with LFT art. 120', () => {
  it('is accumulable income less authorized deductions less the art. 28 fr. XXX part: 1,106,000', () => {
    expect(ptuBase(YEAR_2026).toFixed(4)).toBe('1106000.0000');
  });

  it('gives 110,600.00 of PTU, not the three wrong bases', () => {
    const ptu = ptuForYear(ptuBase(YEAR_2026), RATE).toFixed(2);
    expect(ptu).toBe('110600.00');
    // From the resultado fiscal (losses and PTU paid taken off): 71,000.
    // From the utilidad fiscal (PTU paid taken off): 111,000.
    // Ignoring fr. XXX: 120,000. The base takes none of those inputs.
    expect(['71000.00', '111000.00', '120000.00']).not.toContain(ptu);
  });

  it('a loss of the year gives no PTU, never a negative one', () => {
    const loss = { ...YEAR_2026, authorizedDeductions: '5100000.0000' };
    expect(ptuBase(loss).toFixed(4)).toBe('-194000.0000');
    expect(ptuForYear(ptuBase(loss), RATE).toFixed(2)).toBe('0.00');
  });

  it('rounds the share to the cent, half up: 10 % of 1,234.5650 is 123.46', () => {
    const odd = { ...YEAR_2026, accumulableIncome: '1234.5650', authorizedDeductions: '0', nonDeductibleExemptPay: '0' };
    expect(ptuForYear(ptuBase(odd), RATE).toFixed(2)).toBe('123.46');
  });
});

describe('ptuAdjustment · the PTU less what the year already provisioned', () => {
  it('with nothing provisioned the draft carries the whole 110,600.00', () => {
    expect(ptuAdjustment('110600.00', '0').toFixed(2)).toBe('110600.00');
  });

  it('after 96,000.00 provisioned by the months, the true-up is 14,600.00', () => {
    expect(ptuAdjustment('110600.00', '96000.0000').toFixed(2)).toBe('14600.00');
  });

  it('after 120,000.00 provisioned, it is −9,400.00: the excess is reversed', () => {
    expect(ptuAdjustment('110600.00', '120000.0000').toFixed(2)).toBe('-9400.00');
  });
});

// ============================================================
// MNE-001-889 (#1419) · THE CAPPED FIGURE OF LFT ART. 127 FR. VIII
//
// The case of the acceptance: the gross PTU is 110,600.00; the distribution
// with the per-worker caps gives 80,000.00, so a gross draft would carry
// 30,600.00 of liability that will never be paid. The capped figure is the
// accountant's (or, later, MNE-001-943's sheet), with its source; it can
// only lower the PTU, never raise it.
// ============================================================

describe('ptuToProvision · the gross PTU, or the capped figure captured with its source', () => {
  const GROSS = '110600.00';
  const SHEET = { amount: '80000.00', source: 'PTU distribution sheet 2026, v2' };

  it('without a capped figure it is the gross PTU, as before', () => {
    expect(ptuToProvision(GROSS).toFixed(2)).toBe('110600.00');
  });

  it('with the sheet\'s 80,000.00 it is 80,000.00: 30,600.00 less liability than the gross', () => {
    const capped = ptuToProvision(GROSS, SHEET);
    expect(capped.toFixed(2)).toBe('80000.00');
    expect(ptuAdjustment(GROSS, '0').minus(ptuAdjustment(capped, '0')).toFixed(2)).toBe('30600.00');
  });

  it('after 96,000.00 provisioned by the months, the capped close reverses 16,000.00', () => {
    expect(ptuAdjustment(ptuToProvision(GROSS, SHEET), '96000.0000').toFixed(2)).toBe('-16000.00');
  });

  it('a capped figure equal to the gross is taken; one cent above it is refused by key', () => {
    expect(ptuToProvision(GROSS, { ...SHEET, amount: '110600.00' }).toFixed(2)).toBe('110600.00');
    let err: unknown;
    try { ptuToProvision(GROSS, { ...SHEET, amount: '110600.01' }); } catch (e) { err = e; }
    expect((err as { messageKey?: unknown }).messageKey).toEqual({
      key: 'error.VALIDATION_ERROR.ptu.cap_above_gross', params: { capped: '110600.01', gross: '110600.00' },
    });
  });

  it('a year with no PTU takes no capped figure above zero', () => {
    expect(() => ptuToProvision('0.00', SHEET)).toThrow();
    expect(ptuToProvision('0.00', { ...SHEET, amount: '0.00' }).toFixed(2)).toBe('0.00');
  });
});

describe('readPtuProvisionCap · the panel key ptu_provision_cap, closed on what it does not know', () => {
  const read = vi.mocked(getPolicy);
  beforeEach(() => read.mockReset());

  it.each(['gross', 'capped_amount_required'])('reads %s as it is', async (value) => {
    read.mockResolvedValue({ key: PTU_PROVISION_CAP_POLICY, value } as never);
    expect(await readPtuProvisionCap({ tenantId: 't', entityId: 'e' })).toBe(value);
    expect(read).toHaveBeenCalledWith({ tenantId: 't', entityId: 'e' }, 'ptu_provision_cap', undefined);
  });

  it('refuses any other value by key, naming the two it knows', async () => {
    read.mockResolvedValue({ key: PTU_PROVISION_CAP_POLICY, value: 'net' } as never);
    const err = await readPtuProvisionCap({ tenantId: 't', entityId: 'e' }).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'POLICY_VALUE_UNKNOWN',
      messageKey: { key: 'error.POLICY_VALUE_UNKNOWN', params: { policy: 'ptu_provision_cap', value: 'net', known: 'gross | capped_amount_required' } },
    });
  });
});

// ============================================================
// MNE-001-849 (#111, point 5 of the plan) · THE MONTHLY PTU, BY HAND
//
// With `provision_ptu_mensual` = `si` the firm estimates the year's PTU and
// each month drafts a twelfth of it. The case of the plan: an estimate of
// 96,000.00 gives 8,000.00 a month; January to December book 96,000.00, and
// the close books the true-up 110,600.00 − 96,000.00 = 14,600.00.
// ============================================================

describe('ptuMonthlyAccrual · 1/12 of the firm\'s estimate, to the cent', () => {
  it('an estimate of 96,000.00 gives 8,000.00 a month, and the close trues up 14,600.00', () => {
    const month = ptuMonthlyAccrual('96000.00');
    expect(month.toFixed(2)).toBe('8000.00');
    expect(ptuAdjustment('110600.00', month.times(12)).toFixed(2)).toBe('14600.00');
  });

  it('rounds half up; the twelve months may miss the estimate by cents, and the close takes them', () => {
    expect(ptuMonthlyAccrual('100000.00').toFixed(2)).toBe('8333.33');
    expect(ptuMonthlyAccrual('100.06').toFixed(2)).toBe('8.34');
    expect(ptuAdjustment('100000.00', ptuMonthlyAccrual('100000.00').times(12)).toFixed(2)).toBe('0.04');
  });

  it('a zero estimate accrues nothing', () => {
    expect(ptuMonthlyAccrual('0').toFixed(2)).toBe('0.00');
  });
});

describe('readPtuMonthly · the panel key provision_ptu_mensual, closed on what it does not know', () => {
  const read = vi.mocked(getPolicy);
  beforeEach(() => read.mockReset());

  it.each(['no', 'si'])('reads %s as it is', async (value) => {
    read.mockResolvedValue({ key: PTU_MONTHLY_POLICY, value } as never);
    expect(await readPtuMonthly({ tenantId: 't', entityId: 'e' })).toBe(value);
    expect(read).toHaveBeenCalledWith({ tenantId: 't', entityId: 'e' }, 'provision_ptu_mensual', undefined);
  });

  it('refuses any other value by key, naming the two it knows', async () => {
    read.mockResolvedValue({ key: PTU_MONTHLY_POLICY, value: 'mensual' } as never);
    const err = await readPtuMonthly({ tenantId: 't', entityId: 'e' }).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'POLICY_VALUE_UNKNOWN',
      messageKey: { key: 'error.POLICY_VALUE_UNKNOWN', params: { policy: 'provision_ptu_mensual', value: 'mensual', known: 'no | si' } },
    });
  });
});
