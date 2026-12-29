/**
 * MNE-001-733 part b (#1369), src/services/reporting: the refusals of the cash
 * flow statement and what `cashflow reconcile` says of its residue are keys of
 * the catalogue.
 */
import { beforeEach, vi, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), currentTenant: vi.fn(() => 'tenant-1') }));
vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));

import { query } from '../../../src/database/connection.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import * as ledger from '../../../src/services/reporting/cash-flow-reconcile.js';
import { getCashFlowStatement, resolverCuentasDeEfectivo } from '../../../src/services/reporting/cash-flow-service.js';
import { refusal, said, textsByKey, type Said, type Site } from '../../helpers/texts-by-key.js';

const mockQuery = query as unknown as Mock;
beforeEach(() => mockQuery.mockReset().mockResolvedValue({ rows: [] }));

const RANGE = { startDate: '2026-01-01', endDate: '2026-01-31' };
const CASH = [{ id: 'a-1110', code: '1110', name: 'Cash', via: 'rol' }];
const invalid = (act: () => unknown): Promise<Said> => refusal(act, 'VALIDATION_ERROR', 422);

/** The panel answers its default to everything but what the site names. */
function panel(answers: Record<string, string>): void {
  const defaults: Record<string, string> = {
    flujo_efectivo_metodo: 'indirecto', flujo_efectivo_cuentas_de_efectivo: 'rol',
    flujo_efectivo_descuadre: 'avisar', flujo_efectivo_sin_clasificar: 'avisar',
  };
  (getPolicy as unknown as Mock).mockImplementation(async (_ctx: unknown, key: string) => ({
    key, value: answers[key] ?? defaults[key], defined: true, question: '', rationale: null,
  }));
}

/** An account that moved and has no section of the statement. */
const unclassified = (code: string, debit: string, credit: string) => ({
  account_id: `a-${code}`, code, name: `Imported ${code}`, account_type: 'asset', account_subtype: null,
  fs_category: null, debit_total: debit, credit_total: credit,
});
const blocked = (...accounts: ReadonlyArray<ReturnType<typeof unclassified>>) => () => {
  panel({ flujo_efectivo_sin_clasificar: 'bloquear' });
  mockQuery.mockResolvedValueOnce({ rows: CASH }).mockResolvedValueOnce({ rows: accounts });
  return getCashFlowStatement('e-1', RANGE);
};

/** What the tie-out says when the statement declares `net` and cash moved 25,000 in the ledger. */
const notice = (policy: string, net: string, pending = 0) => async (): Promise<Said> => {
  panel({ flujo_efectivo_descuadre: policy });
  mockQuery.mockResolvedValueOnce({ rows: CASH }).mockResolvedValueOnce({ rows: [{ opening: '0', movement: '25000' }] });
  const zero = { total: '0' };
  const statement = {
    operating_activities: { total: net }, investing_activities: zero, financing_activities: zero, method: 'indirect',
    self_check: { all_classified: pending === 0, candidates: Array.from({ length: pending }, () => ({})) },
  } as unknown as ledger.OpcionesDeConciliacion['derivado'];
  return said((await ledger.conciliarFlujoDeEfectivo('e-1', { ...RANGE, derivado: statement })).aviso);
};

const SITES: readonly Site[] = [
  ['the cash accounts as a list', () => invalid(() => resolverCuentasDeEfectivo('e-1', 'lista'))],
  ['no account with a cash subtype', () => invalid(() => resolverCuentasDeEfectivo('e-1', 'subtipo'))],
  ['no account with a cash role', () => invalid(() => resolverCuentasDeEfectivo('e-1', 'rol'))],
  ['the direct method', () => {
    panel({ flujo_efectivo_metodo: 'directo' });
    return invalid(() => getCashFlowStatement('e-1', RANGE));
  }],
  ['an account with no section, and the net does not tie', () => invalid(blocked(unclassified('9999', '7000', '0')))],
  ['two accounts with no section that offset', () =>
    invalid(blocked(unclassified('9998', '5000', '0'), unclassified('9999', '0', '5000')))],
  ['the tie-out with no cash account by role', () =>
    invalid(() => ledger.movimientoRealDeEfectivo('e-1', { ...RANGE, criterio: 'rol' }))],
  ['the tie-out with no cash account by subtype', () =>
    invalid(() => ledger.movimientoRealDeEfectivo('e-1', { ...RANGE, criterio: 'subtipo' }))],
  ['a period that ends before it starts', () =>
    invalid(() => ledger.conciliarFlujoDeEfectivo('e-1', { startDate: '2026-02-01', endDate: '2026-01-01' } as never))],
  ['a date that is no day of the calendar', () =>
    invalid(() => getCashFlowStatement('e-1', { startDate: '2026-2-30', endDate: '2026-3-31' }))],
  ['a statement whose period ends before it starts', () =>
    invalid(() => getCashFlowStatement('e-1', { startDate: '2026-7-31', endDate: '2026-7-1' }))],
  ['a residue, named', notice('avisar', '28000')],
  ['a residue that blocks', notice('bloquear', '28000')],
  ['a residue the policy silences', notice('silencio', '28000')],
  ['no residue but accounts with no section', notice('avisar', '25000', 2)],
  ['a residue that blocks and accounts with no section', notice('bloquear', '28000', 2)],
];

textsByKey('MNE-001-733', '../../fixtures/reporting/cash-flow-texts-es.json', SITES);
