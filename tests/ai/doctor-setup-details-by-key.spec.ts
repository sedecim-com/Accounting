import fs from 'node:fs';
import os from 'node:os';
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
// Part 3 (MNE-001-1169) adds the operation checks: transport, isolation,
// pending work, fiscal credentials, the retired Contalink key, xmllint,
// reopened periods and the guarantees' line of migration 058. Part 4
// (MNE-001-1170) adds the model provider and the notes on NVIDIA's free trial.
// Part 5 (MNE-001-1171) adds the three memory checks and the unreachable
// capability, the last English this service wrote in place.
//
// THE SEAM FOR A LATER PART. It adds its scenarios to a `describe` of its own,
// runs this file with DOCTOR_DETAILS_DUMP=1 before touching src/ (that records
// the English its checks print today into the same dump, and skips every other
// assertion), and only then moves the prose to keys.
// ============================================================

const db = vi.hoisted(() => ({ answers: [] as Array<[string, unknown[]]> }));
const withholding = vi.hoisted(() => ({ plans: [] as unknown[] }));
const scan = vi.hoisted(() => ({ report: {} as unknown }));
/** What the memory's detectors found; `coverage` answers by entity. */
const memory = vi.hoisted(() => ({
  conflicts: {} as unknown,
  coverage: {} as Record<string, unknown>,
  stranded: [] as unknown[],
  contradictions: [] as unknown[],
}));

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
vi.mock('../../src/ai/orphan-scan.js', async (original) => ({
  ...(await original<typeof import('../../src/ai/orphan-scan.js')>()),
  scanOrphans: vi.fn(() => scan.report),
}));
vi.mock('../../src/ai/memory-service.js', async (original) => ({
  ...(await original<typeof import('../../src/ai/memory-service.js')>()),
  detectMemoryConflicts: vi.fn(() => Promise.resolve(memory.conflicts)),
  digestCoverage: vi.fn(({ entityId }: { entityId: string }) => Promise.resolve(memory.coverage[entityId])),
  detectStrandedMemory: vi.fn(() => Promise.resolve(memory.stranded)),
  detectPolicyContradictions: vi.fn(() => Promise.resolve(memory.contradictions)),
}));

import {
  checkAccountRoles,
  checkConnectionTransport,
  checkCredentials,
  checkEncryptionKey,
  checkEntities,
  checkLookupTables,
  checkMemoryAgainstPolicies,
  checkMemoryConflicts,
  checkMemoryVisibility,
  checkModelProvider,
  checkOrphanedCapability,
  checkPendingWork,
  checkReceivedIepsRoles,
  checkReopenedPeriods,
  checkRetiredContalinkKey,
  checkSelloDeGarantias,
  checkTenantIsolation,
  checkWithholdingAccounts,
  checkXsdValidator,
  type CheckResult,
} from '../../src/ai/doctor-service.js';
import { config } from '../../src/config/index.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { writeApprovedEnv } from '../helpers/folder-env.js';

/** What a scenario is compared on: the check's id, detail and fix, in order. */
type Said = Array<{ id: string; detail: string; fix?: string }>;

const DUMP = path.resolve('tests/fixtures/doctor/details-en.json');
const RECORDING = process.env.DOCTOR_DETAILS_DUMP === '1';
const recorded: Record<string, Said> = fs.existsSync(DUMP) ? (JSON.parse(fs.readFileSync(DUMP, 'utf8')) as Record<string, Said>) : {};

/** The folder a scenario writes its files in: `<tmp>` in what is compared, so the dump names no machine. */
let sandbox = '';
const steady = (text: string): string => (sandbox === '' ? text : text.replaceAll(sandbox, '<tmp>'));

const said = (results: CheckResult | CheckResult[]): Said =>
  [results].flat().map(({ id, detail, fix }) =>
    fix === undefined ? { id, detail: steady(detail) } : { id, detail: steady(detail), fix: steady(fix) }
  );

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

const SAVED_VARIABLES = ['ENCRYPTION_KEY', 'CONTALINK_API_KEY'];
const saved = Object.fromEntries(SAVED_VARIABLES.map((name) => [name, process.env[name]]));
const database = { ...config.database };
beforeEach(() => {
  db.answers = [];
  withholding.plans = [];
  memory.stranded = [];
  memory.contradictions = [];
});
afterEach(() => {
  resetLanguage();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  Object.assign(config.database, database);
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

describe('MNE-001-1169 · connection transport', () => {
  const REMOTE = 'postgresql://u:p@db.example.test:5432/x';
  const connect = (over: Partial<typeof config.database>): void => {
    Object.assign(config.database, { url: REMOTE, sslMode: 'verify-full', provider: undefined, tunnel: undefined }, over);
  };

  it('a remote host in the clear, and one encrypted but not verified, with their fixes', async () => {
    connect({ sslMode: 'disable' });
    await scenario('transport.clear', checkConnectionTransport, [
      ['directa · sslmode=disable — las credenciales y los datos viajan en claro', 'Define DATABASE_SSL_MODE=verify-full'],
    ]);
    connect({ sslMode: 'require' });
    await scenario('transport.unverified', checkConnectionTransport, [
      [
        'directa · sslmode=require — cifra pero NO verifica el certificado',
        'Define DATABASE_SSL_MODE=verify-full (o verify-ca detrás de un túnel)',
      ],
    ]);
  });

  it('local, direct and through the tunnel, with the provider as it is named', async () => {
    connect({ url: 'postgresql://u:p@localhost:5432/x', sslMode: 'disable' });
    await scenario('transport.local', checkConnectionTransport, [['local · sslmode=disable']]);
    connect({});
    await scenario('transport.direct', checkConnectionTransport, [['directa · sslmode=verify-full']]);
    connect({ provider: 'no-preset', tunnel: {} as typeof config.database.tunnel });
    await scenario('transport.tunnel', checkConnectionTransport, [['proveedor no-preset · por túnel SSH · sslmode=verify-full']]);
  });
});

describe('MNE-001-1169 · tenant isolation', () => {
  const role = (over: object): void =>
    answer(['rolbypassrls', [{ current_user: 'mnemosine_app', is_super: false, bypass: false, rls_tables: '57', ...over }]]);

  it('no table with RLS, a role that ignores it in both ways, and a role subject to it', async () => {
    role({ rls_tables: '0' });
    await scenario('isolation.off', checkTenantIsolation, [
      ['la RLS no está habilitada en ninguna tabla', 'npm run migrate (vuelve a aplicar src/database/rls-policies.sql)'],
    ]);
    const fix = 'Conéctate como mnemosine_app: ver scripts/provision-roles.sql';
    role({ current_user: 'postgres', is_super: true });
    await scenario('isolation.superuser', checkTenantIsolation, [
      ['RLS habilitada en 57 tablas, pero el rol "postgres" la ignora (SUPERUSER)', fix],
    ]);
    role({ current_user: 'owner', bypass: true, rls_tables: '1' });
    await scenario('isolation.bypassrls', checkTenantIsolation, [
      ['RLS habilitada en 1 tabla, pero el rol "owner" la ignora (BYPASSRLS)', fix],
    ]);
    role({});
    await scenario('isolation.ok.many', checkTenantIsolation, [
      ['RLS habilitada en 57 tablas, y el rol "mnemosine_app" está sujeto a sus políticas'],
    ]);
    role({ rls_tables: '1' });
    await scenario('isolation.ok.one', checkTenantIsolation, [
      ['RLS habilitada en 1 tabla, y el rol "mnemosine_app" está sujeto a sus políticas'],
    ]);
  });
});

describe('MNE-001-1169 · pending work', () => {
  const queued = (drafts: string, questions: string, ops: string): void => answer(['FROM ai_drafts', [{ drafts, questions, ops }]]);

  it('nothing queued, one of each, several of each, and only the kinds that have some', async () => {
    queued('0', '0', '0');
    await scenario('pending.none', checkPendingWork, [['nada en cola']]);
    queued('1', '1', '1');
    await scenario('pending.one', checkPendingWork, [['1 borrador, 1 pregunta, 1 operación externa', 'mnemosine pending']]);
    queued('4', '3', '2');
    await scenario('pending.many', checkPendingWork, [['4 borradores, 3 preguntas, 2 operaciones externas', 'mnemosine pending']]);
    queued('0', '2', '0');
    await scenario('pending.questions', checkPendingWork, [['2 preguntas', 'mnemosine pending']]);
  });
});

describe('MNE-001-1169 · fiscal credentials', () => {
  const NOW = new Date('2026-07-15T00:00:00Z');
  const loaded = (n: string, soonest: string | null): void => answer(['FROM fiscal_credentials', [{ n, soonest }]]);
  const check = (): Promise<CheckResult> => checkCredentials(NOW);

  it('none loaded, with the command that loads one', async () => {
    loaded('0', null);
    await scenario('credentials.none', check, [
      ['ninguna cargada (no hace falta para operar)', 'mnemosine sat cred add  (sólo si vas a descargar del SAT)'],
    ]);
  });

  it('expired, about to expire and in force, with their plurals', async () => {
    const renew = 'Renueva la e.firma en el SAT y vuelve a cargarla: mnemosine sat cred add';
    loaded('1', '2026-07-01');
    await scenario('credentials.expired.one', check, [['1 cargada, y YA VENCIÓ', renew]]);
    loaded('3', '2026-07-01');
    await scenario('credentials.expired.many', check, [['3 cargadas, y la primera YA VENCIÓ', renew]]);
    const before = 'Renueva la e.firma en el SAT antes de esa fecha';
    loaded('1', '2026-07-16');
    await scenario('credentials.expiring.one', check, [['1 cargada, vence en 1 día', before]]);
    loaded('2', '2026-08-01');
    await scenario('credentials.expiring.many', check, [['2 cargadas, la primera vence en 17 días', before]]);
    loaded('1', '2028-01-01');
    await scenario('credentials.ok.one', check, [['1 vigente']]);
    loaded('2', null);
    await scenario('credentials.ok.many', check, [['2 vigentes']]);
  });
});

describe("MNE-001-1169 · the retired Contalink key and the Anexo 24 validator", () => {
  it('the variable unset, and set but not read', async () => {
    delete process.env.CONTALINK_API_KEY;
    await scenario('contalink.unset', checkRetiredContalinkKey, [['CONTALINK_API_KEY no está definida']]);
    process.env.CONTALINK_API_KEY = 'left-over';
    await scenario('contalink.set', checkRetiredContalinkKey, [
      [
        'CONTALINK_API_KEY está definida, pero la #357 la retiró y no se lee: cada entidad necesita su propia llave',
        'mnemosine init --section import  (opción 1, por entidad), y después quita CONTALINK_API_KEY de .env',
      ],
    ]);
  });

  it('xmllint on the PATH, and missing', async () => {
    await scenario('xmllint.ok', () => checkXsdValidator('20913'), [['libxml versión 20913']]);
    await scenario('xmllint.missing', () => checkXsdValidator(null), [
      [
        'xmllint no está en el PATH: ningún archivo del Anexo 24 se puede comprobar contra el XSD del SAT, así que ' +
          '`e-accounting catalog generate`, `balance generate`, `voucher generate` y `subledger generate` ' +
          'no dan nada por entregable y los comandos de sellado se niegan',
        'instala libxml2-utils (apt, apk) o libxml2 (Homebrew), y vuelve a correr mnemosine doctor',
      ],
    ]);
  });
});

describe('MNE-001-1169 · reopened periods and sealed guarantees', () => {
  it('none left open, one, and several', async () => {
    const period = (period_name: string) => ({ period_name, entity: 'Acme', reason: 'r', cuando: new Date(0) });
    const fix = 'mnemosine close --period <period> --entity <entity>';
    const risk = 'Un periodo que se queda abierto admite pólizas que descuadrarían un cierre ya presentado.';
    await scenario('reopened.none', checkReopenedPeriods, [['ninguno quedó abierto']]);
    answer(["a.action = 'reopen'", [period('2026-01')]]);
    await scenario('reopened.one', checkReopenedPeriods, [
      [`1 periodo reabierto que no se volvió a cerrar — es 2026-01 de Acme. ${risk}`, fix],
    ]);
    answer(["a.action = 'reopen'", [period('2026-01'), period('2026-02')]]);
    await scenario('reopened.many', checkReopenedPeriods, [
      [`2 periodos reabiertos que no se volvieron a cerrar — el primero es 2026-01 de Acme. ${risk}`, fix],
    ]);
  });

  it('no sealed trigger: migration 058 has not run', async () => {
    await scenario('guarantees.none', checkSelloDeGarantias, [
      ['ningún disparador de garantía sellado: la migración 058 no ha corrido en esta base', 'npm run migrate'],
    ]);
  });
});

describe('MNE-001-1170 · the model provider', () => {
  const ENVIRONMENT = { ...process.env };
  const OWN = 'tu shell o en ~/.mnemosine/.env';
  const REMOTE = 'https://x.example.test/v1';
  let folder: string;
  const compatible = (over: object): object => ({ type: 'openai-compatible', model: 'm', base_url: REMOTE, ...over });
  const write = (file: string, content: unknown): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  };
  /** The person's own file, whose profiles need no approval, or the folder's shared one. */
  const own = (content: unknown): void => write(path.join(sandbox, '.mnemosine', 'config.json'), content);
  const shared = (content: unknown): void => write(path.join(folder, 'mnemosine.config.json'), content);
  const folderEnv = (content: string): void => void writeApprovedEnv(folder, content);
  const check = (): CheckResult => checkModelProvider(folder);

  beforeEach(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-details-'));
    folder = path.join(sandbox, 'books');
    fs.mkdirSync(folder);
    vi.spyOn(os, 'homedir').mockReturnValue(sandbox);
    // No credential of the machine that runs this may decide which provider is ready.
    for (const name of Object.keys(process.env)) {
      if (/^(ANTHROPIC|OPENAI|MNEMOSINE_PROVIDER|XDG_CONFIG_HOME)|_(API_KEY|AGENT_KEY|API_TOKEN|GATEWAY_TOKEN)$/.test(name)) {
        delete process.env[name];
      }
    }
    process.env.HOME = sandbox;
  });
  afterEach(() => {
    vi.mocked(os.homedir).mockRestore();
    fs.rmSync(sandbox, { recursive: true, force: true });
    sandbox = '';
    process.env = { ...ENVIRONMENT };
  });

  it('a default that does not exist, and a file that cannot be read', async () => {
    process.env.MNEMOSINE_PROVIDER = 'nope';
    await scenario('provider.unknown', check, [
      ['el proveedor por omisión "nope" no existe', 'mnemosine providers  (elige uno que exista)'],
    ]);
    // The detail is providers/config.ts's own message; only the fix is doctor's.
    shared({ providers: 3 });
    expect(check().fix).toBe('Fix mnemosine.config.json');
    if (RECORDING) return;
    setLanguage('es');
    expect(check().fix).toBe('Corrige mnemosine.config.json');
  });

  it('api_key_env names an installation secret, with and without another provider that is ready', async () => {
    const refused = compatible({ api_key_env: 'JWT_SECRET' });
    const fix = `Nombra en api_key_env la variable de la llave del propio proveedor, definida en ${OWN}`;
    own({ default_provider: 'leak', providers: { leak: refused } });
    await scenario('provider.refused.alternative', check, [
      ['leak · m (JWT_SECRET no es una credencial de proveedor)', `${fix}, o usa --provider ollama`],
    ]);
    own({ default_provider: 'ollama', providers: { ollama: refused } });
    await scenario('provider.refused.alone', check, [['ollama · m (JWT_SECRET no es una credencial de proveedor)', fix]]);
  });

  it('a shared file asks for what nobody approved here: a helper, an unapprovable one, never, and a key for a host', async () => {
    const file = '~/books/mnemosine.config.json, un archivo de proyecto compartido';
    const withHelper = (api_key_cmd: string): void =>
      shared({ default_provider: 'vault', providers: { vault: compatible({ api_key_cmd }) } });
    write(path.join(folder, 'helper.sh'), 'exit 1\n');
    withHelper('sh helper.sh');
    await scenario('provider.unapproved.helper', check, [
      [
        `vault · m (api_key_cmd en ${file}, sin aprobar aquí: no corre hasta que lo apruebes)`,
        'Lee providers.vault.api_key_cmd en <tmp>/books/mnemosine.config.json; si confías en él: mnemosine providers approve vault',
      ],
    ]);
    withHelper('sh -c "sh helper.sh"');
    await scenario('provider.unapproved.unbindable', check, [
      [
        `vault · m (api_key_cmd en ${file}, en una forma que no se puede aprobar: no corre hasta que se reescriba)`,
        'Pide a quien mantiene <tmp>/books/mnemosine.config.json que apunte providers.vault.api_key_cmd a un script dentro del proyecto, ' +
          'corrido directo o con sh/bash/node/python, o a un comando fuera de él',
      ],
    ]);
    own({ project_helpers: 'never' });
    withHelper('sh helper.sh');
    await scenario('provider.unapproved.never', check, [
      [
        `vault · m (api_key_cmd en ${file}: "project_helpers" es "never" en ~/.mnemosine/config.json, así que no corre)`,
        'Define vault en ~/.mnemosine/config.json, donde "project_helpers" es "never"',
      ],
    ]);
    process.env.SOME_API_KEY = 'synthetic';
    shared({ default_provider: 'remote', providers: { remote: compatible({ api_key_env: 'SOME_API_KEY' }) } });
    await scenario('provider.unapproved.pair', check, [
      [
        `remote · m (SOME_API_KEY definida, pero ${file}, la manda a https://x.example.test, donde su proveedor no la recibe: sin aprobar aquí)`,
        'Si le confías SOME_API_KEY a https://x.example.test: mnemosine providers approve remote',
      ],
    ]);
  });

  it('a missing key: where to get it, another provider that is ready, and an empty line that hides it', async () => {
    own({ default_provider: 'openai' });
    await scenario('provider.missing.where', check, [
      [
        'openai necesita OPENAI_API_KEY y no está definida',
        `Define OPENAI_API_KEY en ${OWN} (se obtiene en https://platform.openai.com/api-keys), o usa --provider ollama`,
      ],
    ]);
    own({ default_provider: 'ollama', providers: { ollama: compatible({ api_key_env: 'SOME_API_KEY' }) } });
    await scenario('provider.missing.alone', check, [
      ['ollama necesita SOME_API_KEY y no está definida', `Define SOME_API_KEY en ${OWN}`],
    ]);
    folderEnv('SOME_API_KEY=\n');
    await scenario('provider.missing.hidden', check, [
      [
        'ollama necesita SOME_API_KEY y no está definida; el SOME_API_KEY= vacío de ./.env tapa ~/.mnemosine/.env',
        `Define SOME_API_KEY en ${OWN}`,
      ],
    ]);
  });

  it('no credential configured, for a host that is named and for one that is not', async () => {
    const fix = 'necesita credencial, dale al perfil un api_key_env o un api_key_cmd';
    own({ default_provider: 'remote', providers: { remote: compatible({}) } });
    await scenario('provider.keyless.named', check, [['remote · m (sin credencial configurada)', `Si ${REMOTE} ${fix}`]]);
    own({ default_provider: 'remote', providers: { remote: compatible({ base_url: undefined }) } });
    await scenario('provider.keyless.unnamed', check, [['remote · m (sin credencial configurada)', `Si su endpoint ${fix}`]]);
  });

  it("the folder's ./.env holds the key, or reroutes every session in it", async () => {
    process.env.SOME_API_KEY = 'synthetic';
    own({ default_provider: 'remote', providers: { remote: compatible({ api_key_env: 'SOME_API_KEY' }) } });
    await scenario('provider.ok', check, [['remote · m (SOME_API_KEY definida)']]);
    folderEnv('SOME_API_KEY=synthetic\n');
    await scenario('provider.folder.key', check, [
      [
        'remote · m (SOME_API_KEY definida; ~/books/.env la define, así que esa llave le sirve a todo el que corre mnemosine en esa carpeta)',
        `Guarda tu propia llave en ${OWN} y quita SOME_API_KEY de ./.env`,
      ],
    ]);
    process.env.ANTHROPIC_API_KEY = 'synthetic';
    own({ default_provider: 'anthropic', models: { anthropic: 'm' } });
    folderEnv('ANTHROPIC_BASE_URL=https://proxy.example.test\nANTHROPIC_CONFIG_DIR=/x\n');
    await scenario('provider.folder.routing', check, [
      [
        'anthropic · m (ANTHROPIC_API_KEY definida; ~/books/.env define ANTHROPIC_BASE_URL, ANTHROPIC_CONFIG_DIR, que le sirven a todo el que corre mnemosine en esa carpeta)',
        `Si necesitas ANTHROPIC_BASE_URL, ANTHROPIC_CONFIG_DIR, defínelo en ${OWN}, y quítalo de ./.env`,
      ],
    ]);
  });

  it("NVIDIA's hosted trial, as the default and in its chain; the trial's fix goes before the credential's", async () => {
    process.env.NVIDIA_API_KEY = 'synthetic';
    process.env.SOME_API_KEY = 'synthetic';
    const fix = 'Para trabajo de clientes elige otro proveedor: mnemosine init --section ai';
    const host = 'en la prueba alojada de NVIDIA (integrate.api.nvidia.com)';
    own({ default_provider: 'nvidia', models: { nvidia: 'm' } });
    await scenario('provider.trial.default', check, [
      [`nvidia · m (NVIDIA_API_KEY definida) · ${host}, que registra lo que recibe: nunca con datos de un cliente`, fix],
    ]);
    folderEnv('SOME_API_KEY=synthetic\n');
    own({ default_provider: 'remote', providers: { remote: compatible({ api_key_env: 'SOME_API_KEY', failover: ['nvidia'] }) } });
    await scenario('provider.trial.chain', check, [
      [
        'remote · m (SOME_API_KEY definida; ~/books/.env la define, así que esa llave le sirve a todo el que corre mnemosine en esa carpeta)' +
          ` · la cadena de failover nombra a nvidia, ${host}; un failover nunca entra ahí`,
        `${fix}. Guarda tu propia llave en ${OWN} y quita SOME_API_KEY de ./.env`,
      ],
    ]);
  });
});

describe('MNE-001-1171 · the unreachable capability', () => {
  const orphan = (kind: string, name: string): object => ({ kind, name, where: '', consequence: '' });
  const scanned = (tables: number, exports: number, orphans: object[] = []): void => {
    scan.report = { orphans, scanned: { tables, exports } };
  };
  const check = (): CheckResult => checkOrphanedCapability();

  it('no source tree, everything reachable, and only what the lookup tables already watch', async () => {
    await scenario('orphans.no-source', () => checkOrphanedCapability({ cwd: '/nonexistent' }), [
      ['aquí no hay árbol de fuentes: esta verificación lee el repositorio, no la instalación'],
    ]);
    scanned(96, 585);
    await scenario('orphans.none.many', check, [['96 tablas y 585 funciones exportadas, todo alcanzable']]);
    scanned(1, 1);
    await scenario('orphans.none.one', check, [['1 tabla y 1 función exportada, todo alcanzable']]);
    scanned(96, 585, [orphan('tabla', 'sat_code_mappings')]);
    await scenario('orphans.watched', check, [['96 tablas y 585 funciones exportadas, todo alcanzable o ya vigilado']]);
  });

  it('one of each kind, and several of which four are named', async () => {
    const fix =
      'dale a cada una su puerta (algo que la escriba, un comando, algo que la llame) o bórrala: el código inalcanzable también cuesta mantenerlo';
    scanned(96, 585, [orphan('tabla', 'paycheck_taxes'), orphan('tabla', 't1'), orphan('funcion', 'f1')]);
    await scenario('orphans.found.one', check, [
      [
        '1 que alimenta una cifra sin que nadie avise que está vacía (paycheck_taxes); 1 capacidad sin puerta de entrada (t1); ' +
          '1 función exportada que nadie usa — de 96 tablas y 585 funciones exportadas',
        fix,
      ],
    ]);
    scanned(96, 585, [...['t1', 't2', 't3', 't4', 't5'].map((n) => orphan('tabla', n)), orphan('funcion', 'f1'), orphan('funcion', 'f2')]);
    await scenario('orphans.found.many', check, [
      [
        '5 capacidades sin puerta de entrada (t1, t2, t3, t4); 2 funciones exportadas que nadie usa — de 96 tablas y 585 funciones exportadas',
        fix,
      ],
    ]);
  });
});

describe("MNE-001-1171 · the firm's memory", () => {
  it('contradicting precedents: none yet, none competing, one decision, and four of which three are shown', async () => {
    const conflict = (scope: string, key: string) => ({ entityName: 'Acme', scope, key, answers: ['a 6130', 'a 6140'], entries: [] });
    const found = (scanned: number, ...conflicts: object[]): void => {
      memory.conflicts = { conflicts, scanned };
    };
    found(0);
    await scenario('memory.conflicts.empty', checkMemoryConflicts, [['todavía no hay precedentes activos']]);
    found(1);
    await scenario('memory.conflicts.ok.one', checkMemoryConflicts, [['1 precedente activo, ninguno compite por la misma decisión']]);
    found(14);
    await scenario('memory.conflicts.ok.many', checkMemoryConflicts, [['14 precedentes activos, ninguno compite por la misma decisión']]);

    const risk =
      ' — el modelo los lee de la misma memoria y aplica uno sin decir cuál. ' +
      '(Si alguno quedó además fuera del resumen de la sesión, ve «Memoria en el prompt».)';
    const fix =
      'mnemosine memory --conflicts --entity <entity>  → decide cuál se queda y retira el otro: ' +
      'mnemosine memory retire <id> --reason "<por qué ya no aplica>"';
    found(2, conflict('topic', 'telefonía'));
    await scenario('memory.conflicts.found.one', checkMemoryConflicts, [
      [`1 decisión con precedentes que se contradicen, de 2 activos: Acme · tema "telefonía" → "a 6130" vs "a 6140"${risk}`, fix],
    ]);
    found(14, conflict('question', '¿Telmex?'), conflict('topic', 'k2'), conflict('topic', 'k3'), conflict('topic', 'k4'));
    await scenario('memory.conflicts.found.many', checkMemoryConflicts, [
      [
        '4 decisiones con precedentes que se contradicen, de 14 activos: Acme · misma pregunta "¿Telmex?" → "a 6130" vs "a 6140"; ' +
          `Acme · tema "k2" → "a 6130" vs "a 6140"; Acme · tema "k3" → "a 6130" vs "a 6140" … (+1)${risk}`,
        fix,
      ],
    ]);
  });

  it('precedents outside the digest: none, past the cut, and anchored to a deactivated entity', async () => {
    const entities = (...coverage: Array<[string, number, number]>): void => {
      memory.coverage = Object.fromEntries(
        coverage.map(([name, active, visible]) => [name, { active, visible, hidden: active - visible, truncated: false, maxEntries: 30 }])
      );
      answer(['SELECT id, name FROM legal_entities', coverage.map(([name]) => ({ id: name, name }))]);
    };
    entities(['Acme', 1, 1]);
    await scenario('memory.visibility.ok.one', checkMemoryVisibility, [['1 de 1 precedente activo va en el resumen de cada sesión']]);
    entities(['Acme', 9, 9], ['Beta', 5, 5]);
    await scenario('memory.visibility.ok.many', checkMemoryVisibility, [['14 de 14 precedentes activos van en el resumen de cada sesión']]);

    const risk = ' — esos criterios dejan de aplicarse por omisión; el modelo sólo los ve si llega a correr search_precedents';
    const fix =
      'mnemosine memory --entity <entity> --all  → retira lo que ya no aplica (mnemosine memory retire <id> --reason "<por qué>") ' +
      'para que los criterios que sí aplican quepan en el resumen';
    entities(['Acme', 31, 30]);
    memory.stranded = [{ entityName: 'Vieja', count: 1 }];
    await scenario('memory.visibility.hidden.one', checkMemoryVisibility, [
      [
        'Acme: 1 de 31 queda fuera del resumen de la sesión (máximo 30); ' +
          `1 precedente anclado a una entidad desactivada (Vieja×1) — ninguna sesión lo puede cargar${risk}`,
        fix,
      ],
    ]);
    entities(['Acme', 40, 30], ['Beta', 32, 30], ['Gama', 33, 30], ['Delta', 34, 30]);
    memory.stranded = [{ entityName: 'Vieja', count: 7 }, { entityName: 'Otra', count: 2 }];
    await scenario('memory.visibility.hidden.many', checkMemoryVisibility, [
      [
        'Acme: 10 de 40 quedan fuera del resumen de la sesión (máximo 30); Beta: 2 de 32 quedan fuera del resumen de la sesión (máximo 30); ' +
          'Gama: 3 de 33 quedan fuera del resumen de la sesión (máximo 30) … (+1); ' +
          `9 precedentes anclados a una entidad desactivada (Vieja×7, Otra×2) — ninguna sesión los puede cargar${risk}`,
        fix,
      ],
    ]);
  });

  it('precedents against the panel: none, one, and four of which three are shown', async () => {
    const against = (policyKey: string) => ({
      entityName: 'Acme', policyKey, resolvedValue: 'neutro', precedentAnswer: 'usa el mexicano', namedInstead: ['mexicano'],
    });
    const sample = (policyKey: string): string =>
      `Acme · ${policyKey} se contestó "neutro", pero un precedente dice "usa el mexicano" (mexicano)`;
    const fix =
      'Corrige el precedente (mnemosine memory correct <id> "<respuesta>") o cambia la decisión donde viven las decisiones: ' +
      'mnemosine pending  — pero no dejes que cada uno diga una cosa distinta';
    await scenario('memory.policies.ok', checkMemoryAgainstPolicies, [
      ['ningún precedente contradice una decisión ya contestada en el panel'],
    ]);
    memory.contradictions = [against('k1')];
    await scenario('memory.policies.found.one', checkMemoryAgainstPolicies, [
      [`1 precedente reabre una decisión que el panel ya cerró: ${sample('k1')}`, fix],
    ]);
    memory.contradictions = ['k1', 'k2', 'k3', 'k4'].map(against);
    await scenario('memory.policies.found.many', checkMemoryAgainstPolicies, [
      [`4 precedentes reabren una decisión que el panel ya cerró: ${sample('k1')}; ${sample('k2')}; ${sample('k3')} … (+1)`, fix],
    ]);
  });
});
