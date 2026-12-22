import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ============================================================
// MNE-001-1168 · doctor's setup checks speak by key (#1367, part 2 of MNE-001-813)
//
// The details and fixes of the setup checks (legal entities, account roles,
// withholding accounts, the three lookup tables and the encryption key) come
// from the catalogue. Each scenario runs once in English and once in Spanish:
// the English must be the bytes recorded in `tests/fixtures/doctor/details-en.json`,
// a dump taken from develop BEFORE the change, and the Spanish is written here
// by hand.
//
// THE SEAM FOR PARTS 3 TO 5. A later part adds its scenarios to a `describe`
// of its own, runs this file with DOCTOR_DETAILS_DUMP=1 before touching
// src/ (that records the English its checks print today into the same dump,
// and skips every other assertion), and only then moves the prose to keys.
// ============================================================

const db = vi.hoisted(() => ({ answers: [] as Array<[string, unknown[]]> }));
const withholding = vi.hoisted(() => ({ plans: [] as unknown[] }));

vi.mock('../../src/database/connection.js', () => ({
  // The first answer whose fragment the SQL contains.
  query: vi.fn((sql: string) => Promise.resolve({ rows: db.answers.find(([fragment]) => sql.includes(fragment))?.[1] ?? [] })),
  withTenant: vi.fn(async (_t: string, fn: () => Promise<unknown>) => fn()),
  withTransaction: vi.fn(),
  enterTenant: vi.fn(),
  currentTenant: vi.fn(),
}));
vi.mock('../../src/services/accounting/withholding-accounts.js', async (original) => ({
  ...(await original<typeof import('../../src/services/accounting/withholding-accounts.js')>()),
  censusWithholdingLayout: vi.fn(() => Promise.resolve(withholding.plans)),
}));

import {
  checkAccountRoles,
  checkEncryptionKey,
  checkEntities,
  checkLookupTables,
  checkReceivedIepsRoles,
  checkWithholdingAccounts,
  type CheckResult,
} from '../../src/ai/doctor-service.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';

/** What a scenario is compared on: the check's id, detail and fix, in order. */
type Said = Array<{ id: string; detail: string; fix?: string }>;

const DUMP = path.resolve('tests/fixtures/doctor/details-en.json');
const RECORDING = process.env.DOCTOR_DETAILS_DUMP === '1';
const recorded: Record<string, Said> = fs.existsSync(DUMP) ? (JSON.parse(fs.readFileSync(DUMP, 'utf8')) as Record<string, Said>) : {};

const said = (results: CheckResult | CheckResult[]): Said =>
  [results].flat().map(({ id, detail, fix }) => (fix === undefined ? { id, detail } : { id, detail, fix }));

/**
 * Runs `check` in English and in Spanish. The English must equal the dump,
 * byte for byte; the Spanish must equal `spanish`, in the same order.
 */
async function scenario(
  name: string,
  check: () => CheckResult | CheckResult[] | Promise<CheckResult | CheckResult[]>,
  spanish: Array<[string, string?]>
): Promise<void> {
  const en = said(await check());
  if (RECORDING) {
    recorded[name] = en;
    return;
  }
  setLanguage('es');
  const es = said(await check());
  resetLanguage();
  expect(recorded[name], `${name} is in the dump`).toBeDefined();
  expect(en, name).toEqual(recorded[name]);
  expect(es.map((c) => c.id)).toEqual(en.map((c) => c.id));
  expect(es.map((c) => (c.fix === undefined ? [c.detail] : [c.detail, c.fix])), name).toEqual(spanish);
}

const answer = (...pairs: Array<[string, unknown[]]>): void => {
  db.answers = pairs;
};

const key = process.env.ENCRYPTION_KEY;
beforeEach(() => {
  db.answers = [];
  withholding.plans = [];
});
afterEach(() => {
  resetLanguage();
  if (key === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = key;
});
afterAll(() => {
  if (!RECORDING) return;
  const sorted = Object.fromEntries(Object.entries(recorded).sort(([a], [b]) => a.localeCompare(b, 'en')));
  fs.mkdirSync(path.dirname(DUMP), { recursive: true });
  fs.writeFileSync(DUMP, `${JSON.stringify(sorted, null, 2)}\n`);
});

describe('MNE-001-1168 · legal entities', () => {
  it('none active, with its fix', async () => {
    answer(['FROM legal_entities WHERE is_active', [{ n: '0' }]]);
    await scenario('entities.none', checkEntities, [
      ['ninguna entidad activa', 'mnemosine init  (o npm run seed para datos de demostración)'],
    ]);
  });

  it('the active count, with its plural', async () => {
    answer(['FROM legal_entities WHERE is_active', [{ n: '1' }]]);
    await scenario('entities.ok.one', checkEntities, [['1 activa']]);
    answer(['FROM legal_entities WHERE is_active', [{ n: '3' }]]);
    await scenario('entities.ok.many', checkEntities, [['3 activas']]);
  });
});

describe('MNE-001-1168 · account roles', () => {
  const entity = (name: string, mapped: string) => ({ entidad: name, nombre: name, mapeados: mapped, total: mapped });

  it('no active entity', async () => {
    answer(['count(ar.role)', []]);
    await scenario('account-roles.no-entities', checkAccountRoles, [['ninguna entidad activa que revisar']]);
  });

  it('entities without roles: one, and four of which three are named', async () => {
    answer(['count(ar.role)', [entity('Acme', '0')]]);
    await scenario('account-roles.unseeded.one', checkAccountRoles, [
      ['1 entidad sin roles de cuenta: Acme — no se pueden contabilizar sus facturas emitidas ni las recibidas', 'mnemosine init --section identity'],
    ]);
    answer(['count(ar.role)', ['Acme', 'Beta', 'Gama', 'Delta'].map((n) => entity(n, '0'))]);
    await scenario('account-roles.unseeded.many', checkAccountRoles, [
      ['4 entidades sin roles de cuenta: Acme, Beta, Gama — no se pueden contabilizar sus facturas emitidas ni las recibidas', 'mnemosine init --section identity'],
    ]);
  });

  it('Mexican entities missing IVA roles: one, and two', async () => {
    answer(['count(ar.role)', [entity('Acme', '4')]], ['AS faltantes', [{ nombre: 'Acme', faltantes: 'iva_trasladado_no_cobrado' }]]);
    await scenario('account-roles.iva-missing.one', checkAccountRoles, [
      [
        'a 1 entidad mexicana le faltan roles de IVA: Acme → iva_trasladado_no_cobrado — el IVA en flujo de efectivo no se puede contabilizar sin los cuatro',
        'mnemosine init --section identity  (vuelve a sembrar los roles sin duplicar ninguno)',
      ],
    ]);
    answer(
      ['count(ar.role)', [entity('Acme', '2'), entity('Beta', '3')]],
      ['AS faltantes', [
        { nombre: 'Acme', faltantes: 'iva_pendiente_acreditar, iva_trasladado' },
        { nombre: 'Beta', faltantes: 'iva_acreditable' },
      ]]
    );
    await scenario('account-roles.iva-missing.many', checkAccountRoles, [
      [
        'a 2 entidades mexicanas les faltan roles de IVA: Acme → iva_pendiente_acreditar, iva_trasladado; Beta → iva_acreditable — el IVA en flujo de efectivo no se puede contabilizar sin los cuatro',
        'mnemosine init --section identity  (vuelve a sembrar los roles sin duplicar ninguno)',
      ],
    ]);
  });

  it('the mapped count, with both plurals', async () => {
    answer(['count(ar.role)', [entity('Acme', '1')]], ['AS faltantes', [{ nombre: 'Acme', faltantes: null }]]);
    await scenario('account-roles.ok.one', checkAccountRoles, [['1 rol mapeado en 1 entidad']]);
    answer(['count(ar.role)', [entity('Acme', '30'), entity('Beta', '28')]], ['AS faltantes', []]);
    await scenario('account-roles.ok.many', checkAccountRoles, [['58 roles mapeados en 2 entidades']]);
  });
});

describe('MNE-001-496 · the roles of a received IEPS', () => {
  const lacking = (name: string, missing = 'ieps_pendiente_acreditar') => ({ id: name, tenant_id: 't', name, missing });
  const answered = (value: string) => ['FROM policy_decisions', [{ status: 'resolved', resolved_value: value, default_value: 'costo' }]] as [string, unknown[]];

  it('nobody lacks them, or whoever does has its IEPS as cost: silent', async () => {
    const quiet: Array<[string, string?]> = [['toda entidad con el IEPS acreditable (tratamiento_ieps) tiene las cuentas que necesita']];
    await scenario('received-ieps-roles.ok', checkReceivedIepsRoles, quiet);
    answer(['AS missing', [lacking('Acme')]], answered('costo'));
    await scenario('received-ieps-roles.ok', checkReceivedIepsRoles, quiet);
    // Unanswered, the panel's default is cost.
    answer(['AS missing', [lacking('Acme')]]);
    await scenario('received-ieps-roles.ok', checkReceivedIepsRoles, quiet);
  });

  it('entities whose IEPS is creditable: one, and four of which three are named', async () => {
    const fix =
      'mnemosine account role seed --entity <entity>; si el catálogo usa la 1166 para otra cosa, apunta el rol a una cuenta de activo de saldo deudor: ' +
      'mnemosine account role set ieps_pendiente_acreditar <account> --entity <entity>';
    answer(['AS missing', [lacking('Acme')]], answered('acreditable'));
    expect((await checkReceivedIepsRoles()).level).toBe('warn');
    await scenario('received-ieps-roles.missing.one', checkReceivedIepsRoles, [
      ['a 1 entidad con tratamiento_ieps = acreditable le faltan roles de IEPS: Acme → ieps_pendiente_acreditar. Sus compras con IEPS esperan sin contabilizarse', fix],
    ]);
    answer(['AS missing', ['Acme', 'Beta', 'Gama', 'Delta'].map((n) => lacking(n))], answered('acreditable'));
    await scenario('received-ieps-roles.missing.many', checkReceivedIepsRoles, [
      [
        'a 4 entidades con tratamiento_ieps = acreditable les faltan roles de IEPS: Acme → ieps_pendiente_acreditar; ' +
          'Beta → ieps_pendiente_acreditar; Gama → ieps_pendiente_acreditar. Sus compras con IEPS esperan sin contabilizarse',
        fix,
      ],
    ]);
  });
});

describe('MNE-001-1168 · withholding accounts', () => {
  const plan = (entityName: string) => ({
    entityId: entityName, entityName, tenantId: 't', layout: 'split', existing: 'sync',
    create: [], moves: [{ role: 'isr_retenido', qualifier: 'honorarios', fromCode: '2140', toCode: '2141' }],
    groupingCodes: [], kept: [], blocked: null,
  });

  it('every entity follows the layout', async () => {
    await scenario('withholding-accounts.ok', checkWithholdingAccounts, [
      ['los roles de retenciones siguen withholding_accounts_layout'],
    ]);
  });

  it('entities off the layout: one, and four of which three are named', async () => {
    const fix = 'mnemosine account role sync --entity <entity> --dry-run, y después sin --dry-run';
    withholding.plans = [plan('Acme')];
    await scenario('withholding-accounts.off.one', checkWithholdingAccounts, [
      ['1 entidad cuyos roles de retenciones no siguen withholding_accounts_layout: Acme (isr_retenido[honorarios]: 2140 → 2141)', fix],
    ]);
    withholding.plans = ['Acme', 'Beta', 'Gama', 'Delta'].map(plan);
    await scenario('withholding-accounts.off.many', checkWithholdingAccounts, [
      [
        '4 entidades cuyos roles de retenciones no siguen withholding_accounts_layout: ' +
          'Acme (isr_retenido[honorarios]: 2140 → 2141) · Beta (isr_retenido[honorarios]: 2140 → 2141) · Gama (isr_retenido[honorarios]: 2140 → 2141)',
        fix,
      ],
    ]);
  });
});

describe('MNE-001-1168 · the lookup tables', () => {
  const counts = (table: string, rows: Array<[string, string]>): [string, unknown[]] =>
    [`FROM ${table} t WHERE t.entity_id = e.id) AS n`, rows.map(([name, n]) => ({ nombre: name, n }))];

  const PAYROLL_BREAKS = 'una nómina no se puede contabilizar — postPayRunToGL falla en el primer bucket que no logra resolver';
  const SAT_BREAKS =
    'cada CFDI recibido cae en la conjetura por el patrón histórico, así que la cuenta se infiere peor de lo necesario ' +
    '(sigue funcionando: es calidad, no un bloqueo)';
  const SAT_FIX = 'mapea las ClaveProdServ que este cliente recibe de verdad';
  const EMPLOYER_BREAKS =
    'las formas 940 y 941 SUMAN esta tabla, así que sin filas declaran CERO impuesto patronal — ' +
    'una declaración presentada con una cifra falsa, no una función que falte';
  const EMPLOYER_FIX =
    'la nómina debe escribir la parte patronal de cada impuesto al contabilizarse; mientras no lo haga, no presentes las formas 940 ni 941';

  it('no entity uses any of them', async () => {
    await scenario('lookup-tables.unused', checkLookupTables, [
      ['ninguna entidad usa todavía esta capacidad'],
      ['ninguna entidad usa todavía esta capacidad'],
      ['ninguna entidad usa todavía esta capacidad'],
    ]);
  });

  it('a required key missing, empty tables and row counts, with their plurals', async () => {
    answer(
      ['AS faltantes', [{ nombre: 'Acme', faltantes: 'cash_payroll' }]],
      counts('payroll_account_mapping', [['Acme', '7']]),
      counts('sat_code_mappings', [['Acme', '0'], ['Beta', '5']]),
      counts('employer_tax_liabilities', [['Acme', '1']])
    );
    await scenario('lookup-tables.mixed.one', checkLookupTables, [
      [`a 1 entidad le faltan valores obligatorios de bucket: Acme → cash_payroll — ${PAYROLL_BREAKS}`, 'seedPayrollAccountMapping(entityId, tenantId, country, userId)'],
      [`1 de 2 entidades no tiene filas en sat_code_mappings (Acme) — ${SAT_BREAKS}`, SAT_FIX],
      ['1 fila en 1 entidad'],
    ]);
    answer(
      ['AS faltantes', [{ nombre: 'Acme', faltantes: 'cash_payroll, isr_payable' }, { nombre: 'Beta', faltantes: 'imss_payable' }]],
      counts('payroll_account_mapping', [['Acme', '7'], ['Beta', '7']]),
      counts('sat_code_mappings', [['Acme', '9'], ['Beta', '3']]),
      counts('employer_tax_liabilities', [['Acme', '0']])
    );
    await scenario('lookup-tables.mixed.many', checkLookupTables, [
      [
        `a 2 entidades les faltan valores obligatorios de bucket: Acme → cash_payroll, isr_payable; Beta → imss_payable — ${PAYROLL_BREAKS}`,
        'seedPayrollAccountMapping(entityId, tenantId, country, userId)',
      ],
      ['12 filas en 2 entidades'],
      [`1 de 1 entidad no tiene filas en employer_tax_liabilities (Acme) — ${EMPLOYER_BREAKS}`, EMPLOYER_FIX],
    ]);
    answer(
      ['AS faltantes', [{ nombre: 'Acme', faltantes: null }]],
      counts('payroll_account_mapping', [['Acme', '0'], ['Beta', '0'], ['Gama', '0'], ['Delta', '0']]),
      counts('sat_code_mappings', [['Acme', '0'], ['Beta', '0']]),
      counts('employer_tax_liabilities', [['Acme', '0']])
    );
    await scenario('lookup-tables.empty.many', checkLookupTables, [
      [
        `4 de 4 entidades no tienen filas en payroll_account_mapping (Acme, Beta, Gama) — ${PAYROLL_BREAKS}`,
        'seedPayrollAccountMapping(entityId, tenantId, country, userId)',
      ],
      [`2 de 2 entidades no tienen filas en sat_code_mappings (Acme, Beta) — ${SAT_BREAKS}`, SAT_FIX],
      [`1 de 1 entidad no tiene filas en employer_tax_liabilities (Acme) — ${EMPLOYER_BREAKS}`, EMPLOYER_FIX],
    ]);
  });
});

describe('MNE-001-1168 · the encryption key', () => {
  it('unset, the example key, a wrong length with its plural, and an own key', async () => {
    delete process.env.ENCRYPTION_KEY;
    await scenario('encryption-key.unset', checkEncryptionKey, [
      ['ENCRYPTION_KEY no está definida (se usa el valor por omisión del código)', 'openssl rand -hex 32  → ENCRYPTION_KEY en .env'],
    ]);
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    await scenario('encryption-key.example', checkEncryptionKey, [
      [
        'ENCRYPTION_KEY es la llave de EJEMPLO (ceros): los datos «cifrados» no están protegidos',
        'openssl rand -hex 32  → reemplaza ENCRYPTION_KEY en .env',
      ],
    ]);
    process.env.ENCRYPTION_KEY = 'a';
    await scenario('encryption-key.length.one', checkEncryptionKey, [
      ['ENCRYPTION_KEY mide 1 carácter; se esperan 64 hexadecimales', 'openssl rand -hex 32'],
    ]);
    process.env.ENCRYPTION_KEY = 'ab12';
    await scenario('encryption-key.length.many', checkEncryptionKey, [
      ['ENCRYPTION_KEY mide 4 caracteres; se esperan 64 hexadecimales', 'openssl rand -hex 32'],
    ]);
    process.env.ENCRYPTION_KEY = 'f'.repeat(64);
    await scenario('encryption-key.own', checkEncryptionKey, [['llave propia de 256 bits']]);
  });
});

describe('MNE-001-1168 · doctor --json', () => {
  it('keeps the shape: id and name, with detail and fix in the language of the run', async () => {
    answer(['FROM legal_entities WHERE is_active', [{ n: '0' }]]);
    setLanguage('es');
    expect(JSON.parse(JSON.stringify(await checkEntities()))).toEqual({
      id: 'active-legal-entities',
      name: 'Entidades legales',
      level: 'fail',
      detail: 'ninguna entidad activa',
      fix: 'mnemosine init  (o npm run seed para datos de demostración)',
    });
  });
});
