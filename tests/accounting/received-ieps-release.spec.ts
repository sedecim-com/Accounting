import { describe, it, expect, beforeEach } from 'vitest';
import type pg from 'pg';
import {
  iepsReleaseLines, iepsReparkLines, receivedIepsRelease, storeIepsReleased, RECEIVED_IEPS_PENDING_ROLE,
} from '../../src/services/accounting/received-ieps-release.js';

// ============================================================
// MNE-001-495 · #694 part 2 — the arithmetic of a received IEPS release.
//
// The bill is the issue's: Total 1,252.80 with IEPS 80.00 in its CFDI. The
// fake client answers by the shape of the SQL: what the bill parked on the
// pending role, what its live applications stored, its CFDI's transfers, the
// role accounts and the guarded store. Postgres runs the same paths in
// tests/integration/mne-001-495-received-ieps-release.int.spec.ts.
// ============================================================

interface Fake { parked: string; stored: string; ieps: string | null; roles: string[]; storeRows: number }
let state: Fake;
let reads: string[];

function fakeClient(): pg.PoolClient {
  const query = async (text: string): Promise<{ rows: unknown[]; rowCount?: number }> => {
    const sql = String(text).replace(/\s+/g, ' ');
    reads.push(sql);
    if (sql.startsWith('UPDATE payment_applications')) return { rows: [], rowCount: state.storeRows };
    if (sql.includes('AS ieps_parked')) return { rows: [{ ieps_parked: state.parked }] };
    if (sql.includes('AS ieps_stored')) return { rows: [{ ieps_stored: state.stored }] };
    if (sql.includes('FROM pre_registrations')) {
      return { rows: [{ tax_breakdown: state.ieps === null ? null : { traslados: [{ impuesto: '003', importe: state.ieps }, { impuesto: '002', importe: '172.80' }] } }] };
    }
    if (sql.includes('FROM account_roles')) return { rows: state.roles.map((role) => ({ role, account_id: `acct:${role}` })) };
    return { rows: [] };
  };
  return { query } as unknown as pg.PoolClient;
}

const bill = { billId: 'b1', billNumber: 'BILL-1', totalAmount: '1252.80' };

beforeEach(() => {
  state = { parked: '80.0000', stored: '0', ieps: '80.00', roles: [RECEIVED_IEPS_PENDING_ROLE, 'ieps_acreditable'], storeRows: 1 };
  reads = [];
});

describe('receivedIepsRelease', () => {
  it('two halves release 40.00 each, the second as the remainder of the cumulative target', async () => {
    const c = fakeClient();
    expect((await receivedIepsRelease(c, 'e', { ...bill, priorApplied: '0', appliedNow: '626.40' })).amount).toBe('40.0000');
    state.stored = '40.0000';
    expect((await receivedIepsRelease(c, 'e', { ...bill, priorApplied: '626.40', appliedNow: '626.40' })).amount).toBe('40.0000');
  });

  it('never more than is still parked: parked less what the live applications stored', async () => {
    state.parked = '80.0000';
    state.stored = '50.0000';
    expect((await receivedIepsRelease(fakeClient(), 'e', { ...bill, priorApplied: '0', appliedNow: '1252.80' })).amount).toBe('30.0000');
  });

  it('a short payment: 73.61 released and 6.39 written off, at the cent (MNE-001-862)', async () => {
    const r = await receivedIepsRelease(fakeClient(), 'e', { ...bill, priorApplied: '0', appliedNow: '1152.80', writeOff: '100.00' });
    expect(r).toEqual({ billId: 'b1', billNumber: 'BILL-1', amount: '73.6100', writtenOff: '6.3900' });
  });

  it('a cheque not cashed releases nothing, and its written-off share still leaves', async () => {
    const r = await receivedIepsRelease(fakeClient(), 'e', { ...bill, priorApplied: '0', appliedNow: '1152.80', writeOff: '100.00', hold: true });
    expect([r.amount, r.writtenOff]).toEqual(['0.0000', '6.3900']);
  });

  it('a bill in another currency converts each cumulative target at its rate', async () => {
    state.parked = '1400.0000';
    const r = await receivedIepsRelease(fakeClient(), 'e', { ...bill, priorApplied: '0', appliedNow: '626.40', rate: '17.50' });
    expect(r.amount).toBe('700.0000');
  });

  it('nothing parked (any bill until part 3): zero, and the CFDI is not read', async () => {
    state.parked = '0';
    const r = await receivedIepsRelease(fakeClient(), 'e', { ...bill, priorApplied: '0', appliedNow: '1252.80' });
    expect(r.amount).toBe('0.0000');
    expect(reads.some((s) => s.includes('pre_registrations'))).toBe(false);
  });

  it('a CFDI with no IEPS, or no CFDI, releases nothing', async () => {
    state.ieps = null;
    expect((await receivedIepsRelease(fakeClient(), 'e', { ...bill, priorApplied: '0', appliedNow: '1252.80' })).amount).toBe('0.0000');
  });
});

describe('the lines', () => {
  it('a release is DR 1165 · CR pending, and a written-off share a lone CR on pending', async () => {
    const lines = await iepsReleaseLines(fakeClient(), 'e', [{ billId: 'b1', billNumber: 'BILL-1', amount: '73.6100', writtenOff: '6.3900' }], 'payment');
    expect(lines.map((l) => [l.account_id, l.debit_amount, l.credit_amount])).toEqual([
      ['acct:ieps_acreditable', '73.6100', null],
      [`acct:${RECEIVED_IEPS_PENDING_ROLE}`, null, '73.6100'],
      [`acct:${RECEIVED_IEPS_PENDING_ROLE}`, null, '6.3900'],
    ]);
  });

  it('nothing to move posts nothing and asks for no role', async () => {
    expect(await iepsReleaseLines(fakeClient(), 'e', [{ billId: 'b1', billNumber: 'BILL-1', amount: '0.0000', writtenOff: '0.0000' }], 'payment')).toEqual([]);
    expect(await iepsReparkLines(fakeClient(), 'e', '0', 'BILL-1')).toEqual([]);
    expect(reads).toEqual([]);
  });

  it('an unapply re-parks: DR pending · CR 1165', async () => {
    const lines = await iepsReparkLines(fakeClient(), 'e', '80.0000', 'BILL-1');
    expect(lines.map((l) => [l.account_id, l.debit_amount, l.credit_amount])).toEqual([
      [`acct:${RECEIVED_IEPS_PENDING_ROLE}`, '80.0000', null],
      ['acct:ieps_acreditable', null, '80.0000'],
    ]);
  });

  it('a role with no account is named, by key', async () => {
    state.roles = [RECEIVED_IEPS_PENDING_ROLE];
    await expect(iepsReparkLines(fakeClient(), 'e', '80.0000', 'BILL-1')).rejects.toMatchObject({ code: 'MISSING_ROLE_ACCOUNT' });
  });
});

describe('storeIepsReleased', () => {
  it('a row that is not live and waiting is a loud miss (invariant 3)', async () => {
    state.storeRows = 0;
    await expect(storeIepsReleased(fakeClient(), 'e', {
      paymentId: 'p', paymentNumber: 'VPMT-1', applicationId: 'a', billNumber: 'BILL-1', amount: '80.0000',
    })).rejects.toMatchObject({ code: 'PAYMENT_ALLOCATION_NOT_FOUND' });
  });
});
