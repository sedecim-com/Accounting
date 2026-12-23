/**
 * MNE-001-1226 (#1373, part 3): the refusals and findings of
 * src/services/accounting that were Spanish prose are catalogue keys.
 *
 * Each site is driven here with synthetic ids. What it prints in Spanish is
 * compared with `tests/fixtures/accounting/refusals-and-findings-es.json`,
 * recorded by this same spec on the code before the change, so the Spanish twin
 * is what the site printed, byte for byte. Two texts were English for everyone
 * and gained their Spanish here: they are not in the fixture.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
  currentTenant: vi.fn(() => undefined),
}));
vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));
vi.mock('../../../src/services/audit/audit-log.js', () => ({
  registrarAuditoria: vi.fn(),
  tenantDe: vi.fn(() => Promise.resolve('ten-1')),
}));
vi.mock('../../../src/services/accounting/fiscal-calendar-service.js', () => ({
  resolvePeriod: vi.fn(),
  reopenClosedPeriod: vi.fn(() => Promise.resolve({ previousStatus: 'soft_close' })),
  restorePeriodStatus: vi.fn(() => Promise.reject(new Error('lock timeout'))),
}));

import { judgeLanguage } from '../../../scripts/language/extract.js';
import { query, withTransaction } from '../../../src/database/connection.js';
import { t } from '../../../src/i18n/index.js';
import { addMissingRoles, rellenarRoles, repointRolesToLeaves } from '../../../src/services/accounting/account-roles-backfill.js';
import { assertRolConocido, setAccountRole } from '../../../src/services/accounting/account-roles-service.js';
import {
  createAccount,
  deactivateAccount,
  getAccountBalanceByPeriod,
  resolverEsquema,
  setAccountGovernance,
} from '../../../src/services/accounting/account-service.js';
import { explainCloseCheck, REMEDIO_DE } from '../../../src/services/accounting/close-explain.js';
import { reclasificarIvaPpd } from '../../../src/services/accounting/iva-ppd-reclass.js';
import { previewEntryPosting, updateDraftEntry } from '../../../src/services/accounting/journal-entry-service.js';
import { runLedgerChecks, type LedgerFinding } from '../../../src/services/accounting/ledger-checks.js';
import { exigirAgrupadorValido, validarCodigoAgrupador } from '../../../src/services/accounting/sat-agrupadores.js';
import { periodoDeLaCorrida as provisionsPeriod } from '../../../src/services/accounting/periodo-de-corrida.js';
import { periodoDeLaCorrida as prepaidPeriod } from '../../../src/services/accruals/amortization-run.js';
import { periodoDeLaEntidad as depreciationPeriod } from '../../../src/services/assets/depreciation.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import { AppError, textIn, type KeyedText } from '../../../src/utils/errors.js';

const ENTITY = 'ent-1';
const TENANT = 'ten-1';
const USER = 'usr-1';

/** What the database answers, by a fragment of the statement; anything else answers no row. */
type Answers = ReadonlyArray<readonly [fragment: string, rows: ReadonlyArray<Record<string, unknown>>]>;

function database(answers: Answers): void {
  const answer = (sql: string) => {
    const rows = answers.find(([fragment]) => sql.includes(fragment))?.[1] ?? [];
    return Promise.resolve({ rows, rowCount: rows.length });
  };
  (query as unknown as Mock).mockImplementation(answer);
  (withTransaction as unknown as Mock).mockImplementation((fn: (c: unknown) => unknown) => fn({ query: vi.fn(answer) }));
}

/** A text in both languages: the English is what `message` and the machine formats carry. */
interface Said { en: string; es: string }
const said = (text: string | KeyedText): Said => ({ en: textIn(text, 'en'), es: textIn(text, 'es') });

async function refusal(act: () => unknown): Promise<Said> {
  const error = await Promise.resolve().then(act).then(() => undefined, (e: unknown) => e);
  if (!(error instanceof AppError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return { en: error.message, es: error.localized('es') };
}

async function finding(check: string, answers: Answers): Promise<Said> {
  database(answers);
  const [found] = await runLedgerChecks(ENTITY, [check]) as [LedgerFinding];
  return { en: found.detalle, es: found.detail_key ? t(found.detail_key, found.detail_params, 'es') : found.detalle };
}

const VAT = {
  entity_id: ENTITY, tenant_id: TENANT, entity_name: 'Sintetica SA', entry_id: 'je-1', entry_number: 'PD-4',
  entry_date: new Date(2026, 6, 31), entry_month: '2026-07', bill_number: 'F-7', cfdi_uuid: 'uuid-1', metodo_pago: 'PPD',
  period_id: 'p-1', period_name: 'July 2026', period_status: 'open', importe: '160.0000', saldo_documento: '1160.0000',
  total_documento: '1160.0000', cuenta_acreditable_id: 'a-1130', cuenta_pendiente_id: 'a-1135',
};
type VatRow = Parameters<typeof reclasificarIvaPpd>[0][number];

async function vatReclass(row: Partial<Omit<typeof VAT, 'cuenta_pendiente_id'>> & { cuenta_pendiente_id?: string | null }, reopen = false) {
  database([["source_type = $1 AND source_id = $2 AND status = 'posted'", [{ uno: 1 }]]]);
  return reclasificarIvaPpd([{ ...VAT, ...row } as unknown as VatRow], USER, { reabrirCerrados: reopen });
}
const omitted = async (...args: Parameters<typeof vatReclass>): Promise<Said> =>
  said([...(await vatReclass(...args)).motivosOmision.values()][0]);

async function preview(period: string, debit: string, credit: string): Promise<Said> {
  const line = { account_id: 'a-1', account_code: '6100', account_name: 'Gasto', debit_amount: null, credit_amount: null };
  database([
    ['FROM journal_entry_lines', [{ ...line, debit_amount: debit }, { ...line, credit_amount: credit }]],
    ['FROM fiscal_periods fp JOIN legal_entities', [{ period_name: 'July 2026', status: period, tenant_id: TENANT }]],
    ['FROM journal_entries', [{ id: 'je-1', entry_number: 'PD-4', status: 'draft', entity_id: ENTITY, fiscal_period_id: 'p-1' }]],
  ]);
  return said((await previewEntryPosting(ENTITY, 'PD-4')).advertencias[0]);
}

const ROLE_ROW = { tenantId: TENANT, entityId: ENTITY, entityName: 'Sintetica SA', role: 'banco', code: '1111', accountId: 'a-1' };
const MOVE = { ...ROLE_ROW, roleId: 'r-1', fromAccountId: 'a-0', fromCode: '1110', toAccountId: 'a-1', toCode: '1111' };
const SIGNED = new Map([[TENANT, USER]]);
type LateRole = Parameters<typeof addMissingRoles>[0][number];
type ParentRole = Parameters<typeof repointRolesToLeaves>[0][number];

const CATALOGUE = { politica: 'rechazar', hayCatalogo: true, fecha: '2026-07-31' };
const warningOf = async (ctx: typeof CATALOGUE): Promise<Said> => said((await validarCodigoAgrupador(ctx, '999.99')).aviso!);
const governance = (row: Record<string, unknown>, flags: Parameters<typeof setAccountGovernance>[1]) =>
  refusal(() => {
    database([['SELECT * FROM accounts', [{ id: 'a-1', code: '6100', ...row }]]]);
    return setAccountGovernance('a-1', flags, USER);
  });

/** A period of the entity, and one row whatever the check lists. */
const ONE_OFFENDER: Answers = [['SELECT 1 AS ok', [{ ok: 1 }]], ['', [{ total_ofensores: '1' }]]];

const SITES: ReadonlyArray<readonly [name: string, act: () => Promise<Said>]> = [
  ['account archive with a balance', () => {
    database([['SELECT 1 AS uno', [{ uno: 1 }]], ['COUNT(*)', [{ count: '7' }]], ['FROM account_balances', [{ balance: '150.0000' }]]]);
    return refusal(() => deactivateAccount(ENTITY, 'a-1', USER, { allowWithHistory: true, enforceZeroBalance: true }));
  }],
  ['account set without a flag', () => governance({}, {})],
  ['account set with an unreadable currency', () => governance({}, { currency_code: 'pesos' })],
  ['account set header with manual entries', () => governance({ is_header: false, allow_manual_entries: true }, { is_header: true })],
  ['account balance with an unreadable date', () => refusal(() => getAccountBalanceByPeriod(ENTITY, 'a-1', { asOf: '31/07/2026' }))],
  ['account map, a scheme without a column', () => refusal(() => resolverEsquema('fs-line'))],
  ['account map, an unknown scheme', () => refusal(() => resolverEsquema('martian'))],
  ['account create apart from its parent', () => {
    database([['SELECT code, fs_category FROM accounts', [{ code: '2000', fs_category: 'current_liabilities' }]]]);
    return refusal(() => createAccount({
      entity_id: ENTITY, code: '2100', name: 'X', account_type: 'asset', normal_balance: 'debit',
      fs_category: 'current_assets', parent_id: 'a-0', created_by: USER,
    } as unknown as Parameters<typeof createAccount>[0]));
  }],
  ['account role, unknown', () => refusal(() => assertRolConocido('caja_fuerte'))],
  ['account role, archived account', () => {
    database([['SELECT code, is_active', [{ code: '1111', is_active: false }]]]);
    return refusal(() => setAccountRole(ENTITY, TENANT, 'banco', 'a-1', { userId: USER }));
  }],
  ['grouping code, catalogue not seeded', () => warningOf({ ...CATALOGUE, hayCatalogo: false })],
  ['grouping code, not in the catalogue', () => warningOf({ ...CATALOGUE, politica: 'avisar' })],
  ['grouping code, refused', () => refusal(() => exigirAgrupadorValido(CATALOGUE, '999.99'))],
  ['entry preview, period closed', () => preview('hard_close', '10', '10')],
  ['entry preview, unbalanced', () => preview('open', '10', '9.5')],
  ['entry edit without a change', () => refusal(() => updateDraftEntry(ENTITY, 'PD-4', {}, USER))],
  ['ledger check, balance against lines', () =>
    finding('balance', [['AS ab_d', [{ code: '6100', period_name: 'July 2026', ab_d: '10.0000', ab_c: '0', l_d: '9.0000', l_c: '1' }]]])],
  ['ledger check, ending balance', () =>
    finding('balance', [['AS esperado', [{ code: '6100', period_name: 'July 2026', e: '9', b: '1', d: '5', c: '2', esperado: '4' }]]])],
  ['ledger check, carry-forward', () =>
    finding('balance', [['AS sig_name', [{ code: '6100', period_name: 'December 2025', e: '9', sig_name: 'January 2026', b: '8' }]]])],
  ['ledger check, audit trail, dated', () =>
    finding('audit-trail', [['audit_log', [{ entry_number: 'PD-4', posted_date: '2026-07-31 10:00:00+00' }]]])],
  ['ledger check, audit trail, no date', () => finding('audit-trail', [['audit_log', [{ entry_number: 'PD-4', posted_date: null }]]])],
  ['ledger check, continuity', () => finding('continuity', [['AS esperados', [{ serie: 'JE-2026', n: '1200', esperados: '1203' }]]])],
  ['ledger check, unknown', () => refusal(() => runLedgerChecks(ENTITY, ['totals', 'saldo']))],
  ['closing explain, unknown check', () => refusal(() => explainCloseCheck(ENTITY, 'p-1', 'everything'))],
  ['closing explain, limit', () => refusal(() => explainCloseCheck(ENTITY, 'p-1', 'entries-posted', { limit: 0 }))],
  ['VAT reclass, no pending account', () => omitted({ cuenta_pendiente_id: null })],
  ['VAT reclass, period locked', () => omitted({ period_status: 'locked' })],
  ['VAT reclass, period not reopened', () => omitted({ period_status: 'soft_close' })],
  ['VAT reclass, already paid', () => omitted({ saldo_documento: '0.0000' })],
  ['VAT reclass, another run got there first', () => omitted({})],
  ['VAT reclass, period left open', async () => said((await vatReclass({ period_status: 'soft_close' }, true)).fallos[0])],
  ['role backfill, nobody to sign the seed', async () => said((await rellenarRoles(
    [{ entity_id: ENTITY, entity_name: 'Sintetica SA', tenant_id: TENANT, roles_actuales: 0, cuentas_actuales: 0 }], new Map()
  )).fallos[0])],
  ['role backfill, nobody to sign a late role', async () => said((await addMissingRoles([ROLE_ROW as LateRole], new Map())).failures[0])],
  ['role backfill, already mapped', async () => said((await addMissingRoles([ROLE_ROW as LateRole], SIGNED)).failures[0])],
  ['role backfill, nobody to sign a move', async () => said((await repointRolesToLeaves([MOVE as ParentRole], new Map())).failures[0])],
  ['role backfill, changed since the census', async () => said((await repointRolesToLeaves([MOVE as ParentRole], SIGNED)).failures[0])],
  ['run period, depreciation', () => refusal(() => depreciationPeriod(ENTITY, 'p-9'))],
  ['run period, prepaid', () => refusal(() => prepaidPeriod(ENTITY, 'p-9'))],
  ['run period, benefits', () => refusal(() => provisionsPeriod(ENTITY, 'p-9', 'benefit_accruals'))],
];

beforeEach(() => {
  database([]);
  (getPolicy as unknown as Mock).mockResolvedValue({ value: 'exigir_misma_seccion' });
});

describe('MNE-001-1226 · the Spanish is what each site printed before', () => {
  it('matches the texts recorded on the base', async () => {
    const texts: Record<string, string> = {};
    for (const [name, act] of SITES) {
      database([]);
      texts[name] = (await act()).es;
    }
    await expect(`${JSON.stringify(texts, null, 2)}\n`).toMatchFileSnapshot(
      '../../fixtures/accounting/refusals-and-findings-es.json'
    );
  });
});

describe('MNE-001-1226 · the English comes from the catalogue', () => {
  it.each(SITES)('%s is not Spanish', async (_name, act) => {
    const { en, es } = await act();
    expect(en).not.toBe(es);
    // The names of policies, roles and schemes are typed as they are.
    const prose = en.replace(/\w+_\w+/g, '').replace(/Valid: .*/, '');
    expect(judgeLanguage(prose).spanish, en).toBe(false);
  });
});

describe('MNE-001-1226 · what a surface needs beside the text', () => {
  it.each([
    ['previous-period-closed', 'mnemosine close  (sin --period cierra siempre el más viejo)'],
    ['entries-posted', 'mnemosine entry post <entry_number>  (o mnemosine review para los pendientes de aprobación)'],
  ] as const)('the remedy of %s travels with its key', async (code, spanish) => {
    database(ONE_OFFENDER);
    const explained = await explainCloseCheck(ENTITY, 'p-1', code);
    expect(explained.remedio).toBe(REMEDIO_DE[code]);
    expect(judgeLanguage(explained.remedio).spanish).toBe(false);
    expect(t(explained.remedy_key!, {}, 'es')).toBe(spanish);
  });

  it('a remedy that is only a command carries no key', async () => {
    database(ONE_OFFENDER);
    expect(await explainCloseCheck(ENTITY, 'p-1', 'rep-parked')).not.toHaveProperty('remedy_key');
  });

  it('two texts that were English for everyone have their Spanish', async () => {
    (getPolicy as unknown as Mock).mockResolvedValue({ value: 'nothing' });
    const softClosed = await preview('soft_close', '10', '10');
    expect(softClosed.en).toBe('the period is soft_close and `soft_close_posting` does not take this entry: posting will fail');
    expect(softClosed.es).toBe('el periodo está en soft_close y `soft_close_posting` no admite esta póliza: aplicar fallará');
    const deferred = await refusal(() => provisionsPeriod(ENTITY, 'p-9', 'deferred_revenue'));
    expect(deferred.es).toContain('La corrida de reconocimiento de ingresos diferidos no cruza entidades.');
  });
});
