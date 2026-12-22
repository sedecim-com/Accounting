import { describe, it, expect } from 'vitest';
import { assetRegisterTieBox, CLOSE_CHECK_CODES } from '../../../src/services/accounting/period-close.js';
import { REMEDIO_DE } from '../../../src/services/accounting/close-explain.js';
import type { RegisterTie, RegisterTieRow } from '../../../src/services/assets/asset-reconcile.js';

// ============================================================
// MNE-001-886 part 2 (#1069) · THE REGISTER'S CLOSE BOX, WITHOUT A DATABASE.
//
// The judgement only: when the box is green, with what weight, and what it
// says. It warns and never blocks (the plan: «su casilla del cierre, que
// avisa»). The figures come from `reconcileAssetRegister`, proven against
// Postgres in mne-001-886-asset-reconcile.int.spec.ts.
// ============================================================

const account = (code: string, over: Partial<RegisterTieRow> = {}): RegisterTieRow => ({
  account_id: `id-${code}`, code, name: code, role: 'cost', assets: 1,
  register: '100.00', ledger: '100.00', difference: '0.00', ...over,
});
const tie = (rows: RegisterTieRow[]): RegisterTie => ({
  as_of: '2026-01-31', rows, balanced: rows.every((r) => r.difference === '0.00'),
});

describe('assetRegisterTieBox', () => {
  it('is a registered close code with its remedy, asset reconcile at the period end', () => {
    expect(CLOSE_CHECK_CODES).toContain('asset-register-delta');
    expect(REMEDIO_DE['asset-register-delta']).toMatch(/^mnemosine asset reconcile --as-of <period end>/);
  });

  it('every account agreeing: green, a warning box, nothing to say', () => {
    const b = assetRegisterTieBox(tie([account('1260'), account('1290', { role: 'accumulated' })]));
    expect(b).toEqual({
      codigo: 'asset-register-delta',
      item: 'Fixed-asset register agrees with its control accounts',
      is_complete: true,
      severity: 'warning',
      details: undefined,
    });
  });

  it('an account apart: open, still a warning, naming the account, its role and the three figures', () => {
    const b = assetRegisterTieBox(tie([
      account('1260'),
      account('1290', { role: 'accumulated', register: '2000.00', ledger: '74000.00', difference: '72000.00' }),
    ]));
    expect(b.is_complete).toBe(false);
    expect(b.severity).toBe('warning');
    expect(b.details).toBe(
      '1290 (accumulated): register 2000.00, ledger 74000.00, difference 72000.00 ' +
        '(asset reconcile --as-of 2026-01-31 prints every account)'
    );
  });

  it('a negative difference counts too: the ledger short of the register is apart', () => {
    const b = assetRegisterTieBox(tie([account('1220', { register: '36000.00', ledger: '0.00', difference: '-36000.00' })]));
    expect(b.is_complete).toBe(false);
    expect(b.details).toContain('1220 (cost): register 36000.00, ledger 0.00, difference -36000.00');
  });

  it('names five accounts and counts the rest', () => {
    const apart = ['1210', '1220', '1230', '1240', '1260', '1270', '1290'].map((c) =>
      account(c, { ledger: '101.00', difference: '1.00' })
    );
    const b = assetRegisterTieBox(tie(apart));
    expect(b.details).toContain('1260 (cost)');
    expect(b.details).not.toContain('1270 (cost)');
    expect(b.details).toContain(' (+2) (asset reconcile');
  });

  it('no control account at all: nothing to tie, said in words rather than a silent green', () => {
    const b = assetRegisterTieBox(tie([]));
    expect(b.is_complete).toBe(true);
    expect(b.details).toBe('no fixed-asset control account (no asset and no class with accounts): nothing to tie');
  });
});
