import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ============================================================
// MNE-001-813 · doctor and init name each check by a key of its id (#153), part 1
//
// Every check label (those of CHECK_IDENTITIES, the three lookup tables and
// the seven init checks) is read from `doctor.check.<id with _>`, so the key
// is derived from the identity and never from the prose. The details that
// init's infrastructure step prints itself (the database and the migrations,
// both doctor's) come from the catalogue too. The English is the one these
// files printed before, byte for byte; the Spanish is written here by hand.
// ============================================================

const db = vi.hoisted(() => ({ answers: [] as Array<[string, unknown[] | Error]> }));

vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn((sql: string) => {
    const hit = db.answers.find(([fragment]) => sql.includes(fragment));
    if (hit?.[1] instanceof Error) return Promise.reject(hit[1]);
    return Promise.resolve({ rows: hit?.[1] ?? [] });
  }),
  withTenant: vi.fn(async (_t: string, fn: () => Promise<unknown>) => fn()),
  withTransaction: vi.fn(),
  enterTenant: vi.fn(),
  currentTenant: vi.fn(),
}));

import {
  CHECK_IDENTITIES,
  LOOKUP_TABLES,
  checkDatabase,
  checkMigrations,
  type CheckIdentity,
} from '../../src/ai/doctor-service.js';
import { renderDoctor } from '../../src/cli/doctor-command.js';
import { RLS_CONTEXT } from '../../src/cli/init/s0-infra.js';
import { FISCAL_YEAR } from '../../src/cli/init/s1-identity.js';
import { USERS } from '../../src/cli/init/s2-users.js';
import { HIGH_IMPACT_POLICIES, POLICY_CATALOG } from '../../src/cli/init/s4-policies.js';
import { ACCOUNTING_DATA, ONBOARDING_DRAFT } from '../../src/cli/init/s5-import.js';
import { EN } from '../../src/i18n/en.js';
import { resetLanguage, setLanguage, t, type TranslationKey } from '../../src/i18n/index.js';

/** id → [the English label printed before this task, its Spanish]. */
const NAMES: Record<string, [string, string]> = {
  'database-connection': ['Database', 'Base de datos'],
  'database-text-collation': ['Text order', 'Orden del texto'],
  'migrations-applied': ['Migrations', 'Migraciones'],
  'active-legal-entities': ['Legal entities', 'Entidades legales'],
  'account-roles-seeded': ['Account roles', 'Roles de cuenta'],
  'withholding-roles-follow-layout': ['Withholding accounts', 'Cuentas de retenciones'],
  'creditable-ieps-can-post': ['Received IEPS roles', 'Roles del IEPS recibido'],
  // MNE-001-1042: born after the change, so its English was never printed before.
  'risk-premium-of-next-pay-period': ['Work-risk premium', 'Prima de riesgo de trabajo'],
  // MNE-001-1325: born after it too.
  'bill-vat-has-its-document': ['Bill VAT with its document', 'IVA de gastos con su comprobante'],
  'cli-surface-baseline': ['CLI consistency', 'Coherencia del CLI'],
  'database-transport-security': ['Connection transport', 'Transporte de la conexión'],
  'rls-enforced-on-connection': ['Tenant isolation', 'Aislamiento por inquilino'],
  'work-awaiting-a-human': ['Pending work', 'Trabajo pendiente'],
  'fiscal-credential-expiry': ['Fiscal credentials', 'Credenciales fiscales'],
  'default-provider-usable': ['Model provider', 'Proveedor del modelo'],
  'encryption-key-strength': ['Encryption key', 'Llave de cifrado'],
  'vault-backend-usable': ['Vault of secrets', 'Bóveda de secretos'],
  'global-contalink-key-unread': ['Retired Contalink key', 'Llave de Contalink retirada'],
  'unreachable-capability': ['Orphaned capability', 'Capacidad huérfana'],
  'balances-match-posted-lines': ['Ledger integrity', 'Integridad del mayor'],
  'periods-left-open': ['Reopened periods', 'Periodos reabiertos'],
  'conflicting-permissions': ['Segregation of duties (user access)', 'Segregación de funciones (permisos)'],
  'bank-statement-lines-present': ['Bank statements complete', 'Extractos bancarios completos'],
  'guarantee-triggers-always-on': ['Guarantee triggers sealed', 'Disparadores de garantía sellados'],
  'auditor-role-privileges': ['Auditor role', 'Rol de auditor'],
  'contradicting-precedents': ['Memory conflicts', 'Conflictos en la memoria'],
  'precedents-outside-digest': ['Memory in the prompt', 'Memoria en el prompt'],
  'precedent-contradicts-policy': ['Memory vs policy panel', 'Memoria contra el panel de políticas'],
  'anexo24-xsd-validator-on-path': ['xmllint', 'Validador xmllint'],
  'sat-grouping-codes-loaded': ['SAT grouping codes', 'Códigos agrupadores del SAT'],
  'legal-parameters-in-force-today': ['Legal parameters', 'Parámetros legales'],
  'payroll-account-mapping': ['Payroll GL mapping', 'Mapeo contable de la nómina'],
  'sat-code-mappings': ['SAT product-code mapping', 'Mapeo de claves de producto del SAT'],
  'employer-tax-liabilities': ['Employer tax liabilities (USA)', 'Impuestos patronales (EE. UU.)'],
  'tenant-context-applied': ['RLS context', 'Contexto de RLS'],
  'open-fiscal-periods': ['Fiscal year', 'Ejercicio fiscal'],
  'active-users-and-owner': ['Users', 'Usuarios'],
  'policy-panel-seeded': ['Policy catalog', 'Catálogo de políticas'],
  'booking-policies-on-defaults': ['High-impact policies', 'Políticas de alto impacto'],
  'books-have-entries': ['Accounting data', 'Datos contables'],
  'opening-balance-unapproved': ['Onboarding draft', 'Borrador de arranque'],
};

const INIT: CheckIdentity[] = [
  RLS_CONTEXT, FISCAL_YEAR, USERS, POLICY_CATALOG, HIGH_IMPACT_POLICIES, ACCOUNTING_DATA, ONBOARDING_DRAFT,
];
/** Every identity, read now: in the language active at the call. */
const identities = (): CheckIdentity[] => [
  ...Object.values(CHECK_IDENTITIES).map((c) => ({ id: c.id, name: c.name })),
  ...LOOKUP_TABLES.map((s) => ({ id: s.id, name: s.label })),
  ...INIT.map((c) => ({ id: c.id, name: c.name })),
];
const keyOf = (id: string): TranslationKey => `doctor.check.${id.replace(/-/g, '_')}` as TranslationKey;

/** Runs `check` once in English and once in Spanish. */
async function both<T>(check: () => T | Promise<T>): Promise<{ en: T; es: T }> {
  const en = await check();
  setLanguage('es');
  const es = await check();
  resetLanguage();
  return { en, es };
}

beforeEach(() => {
  db.answers = [];
});
afterEach(() => resetLanguage());

describe('MNE-001-813 · every check is named by a key of its id', () => {
  it('the census: every identity of doctor and init is here, and nothing else', () => {
    expect(identities().map((c) => c.id).sort()).toEqual(Object.keys(NAMES).sort());
  });

  it('each key is doctor.check.<id>, and it exists in the catalogue', () => {
    for (const id of Object.keys(NAMES)) expect(Object.keys(EN), id).toContain(keyOf(id));
  });

  it('under en the label is the English printed before, byte for byte, and under es the Spanish', async () => {
    const { en, es } = await both(identities);
    for (const c of en) {
      expect(c.name, c.id).toBe(NAMES[c.id][0]);
      expect(t(keyOf(c.id), {}, 'en'), c.id).toBe(NAMES[c.id][0]);
    }
    for (const c of es) {
      expect(c.name, c.id).toBe(NAMES[c.id][1]);
      expect(t(keyOf(c.id), {}, 'es'), c.id).toBe(NAMES[c.id][1]);
    }
  });

  it('doctor prints the Spanish names under es, padded to the Spanish width, and --json keeps id and name', async () => {
    const report = () => ({
      worst: 'ok' as const,
      checks: [
        { ...CHECK_IDENTITIES.database, level: 'ok' as const, detail: 'PostgreSQL 16.4' },
        { ...CHECK_IDENTITIES.memoryVsPolicies, level: 'ok' as const, detail: 'x' },
      ],
    });
    const plain = { dim: (s: string) => s, bold: (s: string) => s, red: (s: string) => s };
    const { en, es } = await both(() => renderDoctor(report(), plain));
    expect(en.slice(3, 5)).toEqual([
      `  ✔ ${'Database'.padEnd(22)}  PostgreSQL 16.4`,
      '  ✔ Memory vs policy panel  x',
    ]);
    expect(es.slice(3, 5)).toEqual([
      `  ✔ ${'Base de datos'.padEnd(36)}  PostgreSQL 16.4`,
      '  ✔ Memoria contra el panel de políticas  x',
    ]);
    setLanguage('es');
    expect(JSON.parse(JSON.stringify(report().checks[0]))).toEqual({
      id: 'database-connection', name: 'Base de datos', level: 'ok', detail: 'PostgreSQL 16.4',
    });
  });
});

describe('MNE-001-813 · the details init prints in its infrastructure step', () => {
  it('database: no connection, with its fix', async () => {
    answer(['SELECT version()', new Error('connect ECONNREFUSED 127.0.0.1:5432')]);
    const { en, es } = await both(checkDatabase);
    expect([en.detail, en.fix]).toEqual([
      'no connection: connect ECONNREFUSED 127.0.0.1:5432',
      'Check DATABASE_URL in .env and that PostgreSQL is running (docker compose up -d postgres)',
    ]);
    expect([es.detail, es.fix]).toEqual([
      'sin conexión: connect ECONNREFUSED 127.0.0.1:5432',
      'Revisa DATABASE_URL en .env y que PostgreSQL esté corriendo (docker compose up -d postgres)',
    ]);
  });

  it('migrations: a folder with none it can read, unapplied files, and the applied count with its plural', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-813-'));
    try {
      const missing = path.join(dir, 'missing');
      const unreadable = await both(() => checkMigrations({ migrationsDir: missing }));
      // MNE-001-1391: a copy without migrations is a broken copy, never one with nothing to apply.
      expect(unreadable.en).toMatchObject({ level: 'fail', detail: expect.stringContaining(`no migrations it can read in ${missing}`) as string });
      expect(unreadable.es).toMatchObject({ level: 'fail', detail: expect.stringContaining(`migraciones que pueda leer en ${missing}`) as string });
      expect((await both(() => checkMigrations({ migrationsDir: dir }))).en).toMatchObject({ level: 'fail', detail: expect.stringContaining(dir) as string });

      for (const f of ['001_a.sql', '002_b.sql', '003_c.sql', '004_d.sql']) fs.writeFileSync(path.join(dir, f), '');
      answer(['FROM public.migrations', []]);
      const four = await both(() => checkMigrations({ migrationsDir: dir }));
      expect(four.en.detail).toBe('4 unapplied: 001_a.sql, 002_b.sql, 003_c.sql…');
      expect(four.es.detail).toBe('4 sin aplicar: 001_a.sql, 002_b.sql, 003_c.sql…');
      expect(four.es.fix).toBe('npm run migrate');

      // MNE-001-1223: a database that was never migrated has no such table.
      answer(['FROM public.migrations', Object.assign(new Error('no such table'), { code: '42P01' })]);
      const never = await both(() => checkMigrations({ migrationsDir: dir }));
      expect(never.en).toMatchObject({ level: 'fail', detail: four.en.detail });
      // MNE-001-1391: a role that cannot read it is told so. Any other error is still thrown.
      answer(['FROM public.migrations', Object.assign(new Error('no permission'), { code: '42501' })]);
      const blind = await both(() => checkMigrations({ migrationsDir: dir }));
      expect(blind.en).toMatchObject({ level: 'fail', fix: 'npm run migrate' });
      expect([blind.en.detail, blind.es.detail]).toEqual([
        'this role cannot read public.migrations, so nothing says whether a newer version migrated the database',
        'este rol no puede leer public.migrations, así que nada dice si una versión más nueva migró la base',
      ]);
      answer(['FROM public.migrations', Object.assign(new Error('the server went away'), { code: '57P01' })]);
      await expect(checkMigrations({ migrationsDir: dir })).rejects.toThrow('the server went away');

      answer(['FROM public.migrations', ['001_a.sql', '002_b.sql', '003_c.sql'].map((filename) => ({ filename }))]);
      const one = await both(() => checkMigrations({ migrationsDir: dir }));
      expect(one.en.detail).toBe('1 unapplied: 004_d.sql');
      expect(one.es.detail).toBe('1 sin aplicar: 004_d.sql');

      answer(['FROM public.migrations', ['001_a.sql'].map((filename) => ({ filename }))]);
      fs.rmSync(path.join(dir, '002_b.sql'));
      fs.rmSync(path.join(dir, '003_c.sql'));
      fs.rmSync(path.join(dir, '004_d.sql'));
      const applied = await both(() => checkMigrations({ migrationsDir: dir }));
      expect([applied.en.detail, applied.es.detail]).toEqual(['1 applied', '1 aplicada']);
      answer(['FROM public.migrations', ['001_a.sql', '000_z.sql'].map((filename) => ({ filename }))]);
      const two = await both(() => checkMigrations({ migrationsDir: dir }));
      expect([two.en.detail, two.es.detail]).toEqual(['2 applied', '2 aplicadas']);

      // MNE-001-1391: only a number above the last one of this copy is a newer version. Not its own
      // number under another name, nor a name without three digits.
      answer(['FROM public.migrations', ['001_a.sql', '001_z.sql', '2_z.sql', 'z.sql'].map((filename) => ({ filename }))]);
      expect((await both(() => checkMigrations({ migrationsDir: dir }))).en).toMatchObject({ level: 'ok', detail: '4 applied' });
      answer(['FROM public.migrations', ['003_c.sql', '002_b.sql', 'z.sql'].map((filename) => ({ filename }))]);
      const newer = await both(() => checkMigrations({ migrationsDir: dir }));
      expect([newer.en.detail, newer.es.detail]).toEqual([
        '1 unapplied: 001_a.sql · 2 of a newer version, the last 003_c.sql; the other checks of the database did not run',
        '1 sin aplicar: 001_a.sql · 2 de una versión más nueva, la última 003_c.sql; las demás revisiones de la base no corrieron',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function answer(...pairs: Array<[string, unknown[] | Error]>): void {
  db.answers = pairs;
}
