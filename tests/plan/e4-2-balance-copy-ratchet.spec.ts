import { describe, it, expect } from 'vitest';
import { CRITERIOS, conFuenteMutada, crudoDe } from '../../src/plan/criterios.js';
import { BALANCE_COPY_BASELINE, judgeBalanceCopies } from '../../src/plan/criteria/e4-2.js';

// MNE-001-1194 (#1313). E4.2's single-query-layer criterion is red while any
// copy of the balance SQL lives outside report-service, so it cannot sit in
// CI's --exigir list, and nothing stopped the copies from growing (6 files on
// 2 Dec, 11 on 12 Dec). The ratchet freezes today's files: a file outside the
// baseline that sums ledger lines on its own turns it red, naming the file.
const criterion = CRITERIOS.find((c) => c.id === 'balance-sql-copies-do-not-grow');
const OWN_SUM =
  'export const ownSum = `SELECT SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)) FROM journal_entry_lines l`;';

describe('judgeBalanceCopies on an injected file list', () => {
  it('is green on exactly the baseline', () => {
    const r = judgeBalanceCopies([...BALANCE_COPY_BASELINE]);
    expect(r.estado).toBe('ok');
  });

  it('is red on a new service file and names it, and only it', () => {
    const fresh = 'src/services/inventory/stock-valuation.ts';
    const r = judgeBalanceCopies([...BALANCE_COPY_BASELINE, fresh]);
    expect(r.estado).toBe('falla');
    expect(r.detalle).toContain(fresh);
    for (const old of BALANCE_COPY_BASELINE) expect(r.detalle).not.toContain(old);
  });

  it('stays green when a baseline file loses its copy, and says to drop it from the baseline', () => {
    const [moved, ...rest] = BALANCE_COPY_BASELINE;
    const r = judgeBalanceCopies(rest);
    expect(r.estado).toBe('ok');
    expect(r.detalle).toContain(moved);
    expect(r.detalle).toMatch(/remove it from BALANCE_COPY_BASELINE|remove them from BALANCE_COPY_BASELINE/);
  });
});

describe('E4.2 balance-sql-copies-do-not-grow against the tree', () => {
  it('is green on the tree as it is', async () => {
    expect(criterion).toBeDefined();
    const r = await criterion!.evaluar();
    expect(r.estado, r.detalle).toBe('ok');
  });

  it('turns red naming a service file outside the baseline that sums ledger lines', async () => {
    const file = 'src/services/ar/ar-controls.ts';
    expect(BALANCE_COPY_BASELINE).not.toContain(file);
    const r = await conFuenteMutada({ [file]: `${crudoDe(file)}\n${OWN_SUM}\n` }, () => criterion!.evaluar());
    expect(r.estado).toBe('falla');
    expect(r.detalle).toContain(file);
  });

  it('does not count a sum that only appears in a comment', async () => {
    const file = 'src/services/ar/ar-controls.ts';
    const r = await conFuenteMutada({ [file]: `${crudoDe(file)}\n// ${OWN_SUM}\n` }, () => criterion!.evaluar());
    expect(r.estado).toBe('ok');
  });

  it('is red, not vacuously green, when the detector cannot even find report-service summing', async () => {
    const r = await conFuenteMutada({ 'src/services/reporting/report-service.ts': '' }, () => criterion!.evaluar());
    expect(r.estado).toBe('falla');
    expect(r.detalle).toContain('measuring nothing');
  });

  it('leaves report-service out: the one layer may sum the ledger', async () => {
    const file = 'src/services/reporting/report-service.ts';
    const r = await conFuenteMutada({ [file]: `${crudoDe(file)}\n${OWN_SUM}\n` }, () => criterion!.evaluar());
    expect(r.estado).toBe('ok');
  });
});
