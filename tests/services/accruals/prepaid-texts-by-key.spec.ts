/**
 * MNE-001-733 (#1369), src/services/accruals: the refusals, the warning and the
 * close review of the prepaid expenses are keys of the catalogue.
 *
 * Each site is driven here with synthetic ids. What it prints in Spanish is
 * compared with `tests/fixtures/accruals/prepaid-texts-es.json`, recorded by
 * this same spec on the code before the change, so the Spanish twin is what the
 * site printed, byte for byte.
 */
import Decimal from 'decimal.js';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
  currentTenant: vi.fn(() => undefined),
}));
vi.mock('../../../src/services/policy/policy-service.js', () => ({ getPolicy: vi.fn() }));
vi.mock('../../../src/services/reporting/report-service.js', () => ({
  queryAccountBalance: vi.fn(() => Promise.resolve(new Decimal('5000'))),
  queryAccumulatedBalances: vi.fn(),
  queryEntryMovementsOnAccount: vi.fn(),
  atEndOfPeriodSql: () => 'true',
  beforePeriodSql: () => 'true',
}));

import { judgeLanguage } from '../../../scripts/language/extract.js';
import { query, withTransaction } from '../../../src/database/connection.js';
import { calcularAmortizacion } from '../../../src/services/accruals/amortization-math.js';
import {
  criteriosDeAnticipo,
  cuentasDelAnticipo,
  inquilinoDeLaEntidad,
  registrarPagoAnticipado,
  revisionDeAmortizacionAlCierre,
  type AltaDeAnticipo,
} from '../../../src/services/accruals/prepaid-service.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import { AppError, textIn, type KeyedText } from '../../../src/utils/errors.js';

const ENTITY = 'ent-1';
const TENANT = 'ten-1';

/** What the database answers, by a fragment of the statement; anything else answers no row. */
type Answers = ReadonlyArray<readonly [fragment: string, rows: ReadonlyArray<Record<string, unknown>>]>;

const TENANT_ROW: Answers[number] = ['SELECT tenant_id FROM legal_entities', [{ tenant_id: TENANT }]];
const ROLES: Answers[number] = ['FROM account_roles', [
  { role: 'gasto_anticipado', account_id: 'a-1160' },
  { role: 'gasto', account_id: 'a-6100' },
]];
const ACCOUNT: Answers[number] = ['FROM accounts WHERE id', [{ id: 'a-1160' }]];

function database(...answers: Answers[number][]): void {
  const answer = (sql: string) => {
    const rows = answers.find(([fragment]) => sql.includes(fragment))?.[1] ?? [];
    return Promise.resolve({ rows, rowCount: rows.length });
  };
  (query as unknown as Mock).mockImplementation(answer);
  (withTransaction as unknown as Mock).mockImplementation((fn: (c: unknown) => unknown) => fn({ query: vi.fn(answer) }));
}

/** The panel: the convention and the threshold, with what a site needs changed. */
function panel(p: { convention?: string; threshold?: string; defined?: boolean; currency?: 'MXN' | 'USD' } = {}): void {
  (getPolicy as unknown as Mock).mockImplementation((_scope: unknown, key: string) =>
    Promise.resolve(
      key === 'umbral_anticipado_mxn'
        ? { value: p.threshold ?? '1000', defined: p.defined ?? false, currency: p.currency ?? 'MXN' }
        : { value: p.convention ?? 'proporcional_dias', defined: true }
    )
  );
}

/** A text in both languages: the English is what `message` and the machine formats carry. */
interface Said { en: string; es: string }
const said = (text: string | KeyedText): Said => ({ en: textIn(text, 'en'), es: textIn(text, 'es') });

async function refusal(act: () => unknown): Promise<Said> {
  const error = await Promise.resolve().then(act).then(() => undefined, (e: unknown) => e);
  if (!(error instanceof Error)) throw new Error(`expected a refusal, got ${String(error)}`);
  return { en: error.message, es: error instanceof AppError ? error.localized('es') : error.message };
}

const REGISTRATION: AltaDeAnticipo = {
  entityId: ENTITY, descripcion: 'Policy', importe: '12000', inicio: '2026-01-01', fin: '2026-12-31',
  origen: 'manual', createdBy: 'usr-1',
};
const register = (p: Partial<AltaDeAnticipo> = {}) => registrarPagoAnticipado({ ...REGISTRATION, ...p });
const schedule = (amount: string, end: string) =>
  refusal(() => calcularAmortizacion({
    importe: amount, inicio: new Date(2026, 0, 1), fin: new Date(`${end}T00:00:00`), convencion: 'proporcional_dias',
  }));

/** A registration that goes through, for the warning it leaves and the note it stores. */
async function forced(): Promise<{ warning: Said; stored: unknown }> {
  const insert = vi.fn();
  database(TENANT_ROW, ROLES, ACCOUNT);
  (withTransaction as unknown as Mock).mockImplementation((fn: (c: unknown) => unknown) =>
    fn({
      query: (sql: string, values: unknown[]) => {
        if (sql.includes('INSERT INTO prepaid_expenses')) insert(values);
        return Promise.resolve({ rows: [{ id: 'a-1160' }], rowCount: 1 });
      },
    })
  );
  const registered = await register({ importe: '900', forzarBajoUmbral: true, notas: 'asked by the partner' });
  return { warning: said(registered.avisos[0]), stored: (insert.mock.calls[0][0] as unknown[])[14] };
}

const SITES: ReadonlyArray<readonly [name: string, act: () => Promise<Said>]> = [
  ['an amount that is not positive', () => schedule('-5', '2026-12-31')],
  ['a coverage that ends before it starts', () => schedule('100', '2025-12-31')],
  ['an entity without a tenant', () => refusal(() => inquilinoDeLaEntidad(ENTITY))],
  ['no account with the prepaid role', () => refusal(() => cuentasDelAnticipo(ENTITY))],
  ['no account with the expense role', () => refusal(() => cuentasDelAnticipo(ENTITY, { prepaidAccountId: 'a-1160' }))],
  ['both roles on one account', () =>
    refusal(() => cuentasDelAnticipo(ENTITY, { prepaidAccountId: 'a-1160', expenseAccountId: 'a-1160' }))],
  ['a convention the panel does not offer', () => {
    panel({ convention: 'a_ojo' });
    return refusal(() => criteriosDeAnticipo(TENANT, ENTITY));
  }],
  ['a threshold that is not an amount', () => {
    panel({ threshold: 'mil' });
    return refusal(() => criteriosDeAnticipo(TENANT, ENTITY));
  }],
  ['a threshold below zero', () => {
    panel({ threshold: '-1' });
    return refusal(() => criteriosDeAnticipo(TENANT, ENTITY));
  }],
  ['a prepaid from a CFDI without its entry', () => refusal(() => register({ origen: 'cfdi' }))],
  ['below the threshold nobody answered', () => {
    database(TENANT_ROW);
    return refusal(() => register({ importe: '999.99' }));
  }],
  ['below the threshold of the firm', () => {
    panel({ defined: true });
    database(TENANT_ROW);
    return refusal(() => register({ importe: '999.99' }));
  }],
  ['forced below the threshold', async () => (await forced()).warning],
  ['a prepaid account of another entity', () => {
    database(TENANT_ROW, ROLES);
    return refusal(() => register());
  }],
  ['a schedule no posted balance backs', () => {
    database(TENANT_ROW, ROLES, ACCOUNT, ['AS adoptado', [{ adoptado: '1500' }]]);
    return refusal(() => register());
  }],
  ['an entity of another tenant', () => {
    database(TENANT_ROW, ROLES, ACCOUNT);
    return refusal(() => register({ importe: '4000' }));
  }],
  ['the close review of a period of another entity', () => {
    database(TENANT_ROW);
    return refusal(() => revisionDeAmortizacionAlCierre(ENTITY, 'p-9'));
  }],
  ['the close review with a schedule not run', async () => {
    database(
      TENANT_ROW,
      // First: this query names the periods too.
      ['FROM prepaid_expenses', [{ id: 'pe-1' }, { id: 'pe-2' }]],
      ['FROM fiscal_periods', [{ period_name: 'July 2026', start_date: new Date(2026, 6, 1), end_date: new Date(2026, 6, 31) }]]
    );
    return said((await revisionDeAmortizacionAlCierre(ENTITY, 'p-7')).mensaje!);
  }],
];

beforeEach(() => {
  database();
  panel();
});

describe('MNE-001-733 · the Spanish is what each site printed before', () => {
  it('matches the texts recorded on the base', async () => {
    const texts: Record<string, string> = {};
    for (const [name, act] of SITES) {
      database();
      panel();
      texts[name] = (await act()).es;
    }
    await expect(`${JSON.stringify(texts, null, 2)}\n`).toMatchFileSnapshot('../../fixtures/accruals/prepaid-texts-es.json');
  });

  it('the note stored with a forced registration keeps its text', async () => {
    expect((await forced()).stored).toBe(
      'asked by the partner · Alta forzada por debajo del umbral de 1000.00 MXN (`umbral_anticipado_mxn`).'
    );
  });
});

describe('MNE-001-1060 · the refusal cites the norm of the jurisdiction, or none', () => {
  const below = (currency: 'MXN' | 'USD') => {
    panel({ defined: true, currency });
    database(TENANT_ROW);
    return refusal(() => register({ importe: '600' }));
  };

  it('Mexico: NIF A-4, in both languages', async () => {
    const { en, es } = await below('MXN');
    expect(en).toContain('below the threshold of 1000.00 MXN set by the policy `umbral_anticipado_mxn`: by materiality (NIF A-4) this expense');
    expect(es).toContain('umbral de 1000.00 MXN que fija la política `umbral_anticipado_mxn`: por materialidad (NIF A-4) este gasto');
  });

  it('the United States: the threshold in dollars and no NIF', async () => {
    const { en, es } = await below('USD');
    expect(en).toContain('below the threshold of 1000.00 USD set by the policy `umbral_anticipado_mxn`: by materiality this expense');
    expect(es).toContain('umbral de 1000.00 USD que fija la política `umbral_anticipado_mxn`: por materialidad este gasto');
    expect(en + es).not.toMatch(/NIF|MXN/);
  });
});

describe('MNE-001-733 · the English comes from the catalogue', () => {
  it.each(SITES)('%s', async (_name, act) => {
    const { en, es } = await act();
    expect(en).not.toBe(es);
    // The names of policies, roles and conventions are typed as they are.
    expect(judgeLanguage(en.replace(/\w+_\w+/g, '').replace(/"gasto"/g, '')).spanish, en).toBe(false);
  });

  it('an amount or a coverage nobody can schedule is refused as a validation, not as a failure', () => {
    const attempt = () => calcularAmortizacion({ importe: '0', inicio: new Date(2026, 0, 1), fin: new Date(2026, 0, 31) });
    expect(attempt).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR', statusCode: 422 }) as Error);
  });
});
