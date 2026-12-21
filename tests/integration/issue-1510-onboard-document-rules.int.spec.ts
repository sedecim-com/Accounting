import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

vi.mock('../../src/services/integrations/accounting/registry.js', () => ({ getExternalAdapter: vi.fn() }));

import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { getExternalAdapter } from '../../src/services/integrations/accounting/registry.js';
import type { ExternalTrialBalanceRow } from '../../src/services/integrations/accounting/accounting-adapter.interface.js';
import { importSatChart } from '../../src/services/accounting/sat-chart-import.js';
import { importOpeningBalance } from '../../src/services/accounting/opening-balance.js';
import { planOnboarding, executeOnboarding } from '../../src/ai/onboarding-service.js';
import { getEntityStatus } from '../../src/ai/tools/status-tools.js';
import { AppError } from '../../src/utils/errors.js';
import type { AgentContext } from '../../src/ai/context.js';

// ============================================================
// #1510 · THE CONTALINK AND MANUAL OPENINGS SKIP THE DOCUMENT-LEVEL RULES
//
// The remote books, by hand, at the cutoff 2026-07-31:
//
//   102   Bancos                         100 000 D
//   105   Clientes                       116 000 D   ← one open invoice, 100 000 + IVA 16 %
//   2125  IVA trasladado no cobrado       16 000 A   ← the IVA of that invoice, not caused yet
//   301   Capital social                 200 000 A
//
// An aggregate line of 116 000 on 105 has no invoice behind it: collecting it
// later moves nothing from 2125 to 2120 (LIVA art. 1o.-B), and `ar reconcile`
// never ties. So `onboard` refuses it and names the path that carries the
// documents, `opening-balance import --subledger`; a remote balance with no
// control account still onboards, dated the day after the cutoff.
//
// And an Anexo 24 opening (`source_type = 'opening_balance'`, no
// 'onboarding:' reference) is an opening for `get_entity_status`.
// ============================================================

const mockAdapter = getExternalAdapter as unknown as ReturnType<typeof vi.fn>;

const row = (account_code: string, account_name: string, ending_balance: number): ExternalTrialBalanceRow =>
  ({ account_code, account_name, period_debits: 0, period_credits: 0, ending_balance });

const REMOTE_WITH_CUSTOMERS = [
  row('102', 'Bancos', 100000),
  row('105', 'Clientes', 116000),
  row('2125', 'IVA trasladado no cobrado', -16000),
  row('301', 'Capital social', -200000),
];

let f: Fixture;
let ctx: AgentContext;

const remote = (rows: ExternalTrialBalanceRow[]) =>
  mockAdapter.mockResolvedValue({ getTrialBalance: vi.fn(async () => rows) });

beforeAll(async () => {
  f = await crearInquilino('Issue 1510 · onboarding document rules');
  ctx = {
    entityId: f.entityId, entityName: 'Issue 1510', tenantId: f.tenantId,
    currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
});

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

describe('onboard refuses a balance on a receivable or payable control account', () => {
  it('105 = 116,000.00 and 2125 = 16,000.00: refused, naming opening-balance import --subledger', async () => {
    remote(REMOTE_WITH_CUSTOMERS);
    const refusal = await planOnboarding(ctx, 'contalink', '2026-01-01', '2026-07-31').then(
      () => null,
      (err: unknown) => err
    );
    expect(refusal).toBeInstanceOf(AppError);
    const err = refusal as AppError;
    expect(err.messageKey?.key).toBe('onboarding.control_balance_refused');
    expect(err.message).toContain('opening-balance import');
    expect(err.message).toContain('--subledger');
    expect(err.message).toContain('105 116000.00');
    expect(err.localized('es')).toContain('opening-balance import');
    // Nothing was drafted: the refusal comes before any write.
    const drafts = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ai_drafts WHERE entity_id = $1`, [f.entityId]
    );
    expect(drafts.rows[0].n).toBe('0');
  });

  it('the account the cxc role points at is a control account whatever its code (1120 of the base chart)', async () => {
    remote([row('1120', 'Clientes', 116000), row('301', 'Capital social', -116000)]);
    await expect(planOnboarding(ctx, 'contalink', '2026-01-01', '2026-07-31')).rejects.toThrow(/1120 116000\.00/);
  });

  it('a payable control account (201 Proveedores) is refused the same way', async () => {
    remote([row('102', 'Bancos', 58000), row('201-01', 'Proveedores nacionales', -58000)]);
    await expect(planOnboarding(ctx, 'contalink', '2026-01-01', '2026-07-31')).rejects.toThrow(/201-01 58000\.00/);
  });
});

describe('onboard without control balances dates its entry the day after the cutoff', () => {
  it('cutoff 2026-07-31 → the opening entry is dated 2026-08-01', async () => {
    remote([row('102', 'Bancos', 100000), row('301', 'Capital social', -100000)]);
    const plan = await planOnboarding(ctx, 'contalink', '2026-01-01', '2026-07-31');
    expect(plan.entryDate).toBe('2026-08-01');
    const result = await executeOnboarding(ctx, plan, { userId: f.userId, email: 'it@example.test' }, { postNow: true });
    const entry = await query<{ entry_date: string }>(
      `SELECT entry_date::text FROM journal_entries WHERE entity_id = $1 AND entry_number = $2`,
      [f.entityId, result.entryNumber]
    );
    expect(entry.rows[0].entry_date).toBe('2026-08-01');
  });
});

describe('get_entity_status recognises an Anexo 24 opening', () => {
  const RFC = 'XAXX010101000';
  const NS = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3';
  const CHART: readonly (readonly [string, string, string | null, string, number, 'D' | 'A', string])[] = [
    ['100', 'Activo', null, '100', 1, 'D', '50000.00'],
    ['102', 'Bancos', '100', '102', 2, 'D', '50000.00'],
    ['102-001', 'Banco del Bajio', '102', '102.01', 3, 'D', '50000.00'],
    ['300', 'Capital contable', null, '300', 1, 'A', '50000.00'],
    ['301', 'Capital social', '300', '301', 2, 'A', '50000.00'],
  ];
  const CHART_XML =
    `<?xml version="1.0" encoding="UTF-8"?><catalogocuentas:Catalogo xmlns:catalogocuentas="${NS}/CatalogoCuentas" ` +
    `Version="1.3" RFC="${RFC}" Mes="12" Anio="2025">` +
    CHART.map(([num, desc, parent, group, level, nature]) =>
      `<catalogocuentas:Ctas CodAgrup="${group}" NumCta="${num}" Desc="${desc}"` +
      `${parent === null ? '' : ` SubCtaDe="${parent}"`} Nivel="${level}" Natur="${nature}"/>`).join('') +
    '</catalogocuentas:Catalogo>';
  const TRIAL_BALANCE_XML =
    `<?xml version="1.0" encoding="UTF-8"?><BCE:Balanza xmlns:BCE="${NS}/BalanzaComprobacion" ` +
    `Version="1.3" RFC="${RFC}" Mes="12" Anio="2025" TipoEnvio="N">` +
    CHART.map(([num, , , , , , s]) => `<BCE:Ctas NumCta="${num}" SaldoIni="${s}" Debe="0.00" Haber="0.00" SaldoFin="${s}"/>`).join('') +
    '</BCE:Balanza>';

  it('has_opening_balance is true after opening-balance import, with no onboarding: reference', async () => {
    const own = await crearInquilino('Issue 1510 · Anexo 24 opening');
    enterTenant(own.tenantId);
    const ownCtx: AgentContext = { ...ctx, entityId: own.entityId, tenantId: own.tenantId };
    expect((await getEntityStatus(ownCtx)).has_opening_balance).toBe(false);

    await importSatChart({ tenantId: own.tenantId, entityId: own.entityId }, { entityId: own.entityId, xml: CHART_XML, userId: own.userId });
    const report = await importOpeningBalance(
      { tenantId: own.tenantId, entityId: own.entityId },
      { entityId: own.entityId, xml: TRIAL_BALANCE_XML, userId: own.userId }
    );
    expect(report.puedeCargarse).toBe(true);

    const status = await getEntityStatus(ownCtx);
    expect(status.has_opening_balance).toBe(true);
    expect(status.stage).toBe('operating');
  });
});
