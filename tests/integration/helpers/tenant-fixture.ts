import { v4 as uuidv4 } from 'uuid';
import { query, withTransaction, enterTenant, withTenant } from '../../../src/database/connection.js';
import { ensureEntityAccounting } from '../../../src/services/accounting/entity-accounting.js';
import { getPolicy, resolvePolicy, seedPolicies } from '../../../src/services/policy/policy-service.js';
import { reopenClosedPeriod, restorePeriodStatus } from '../../../src/services/accounting/fiscal-calendar-service.js';

/**
 * Inquilino desechable por archivo de prueba: tenant, organización, entidad,
 * usuario, ejercicio con doce periodos y la contabilidad sembrada (catálogo
 * base + account_roles).
 *
 * Sustituye a los UUID hardcodeados de scripts/e2e-*.ts: cada archivo trabaja
 * sobre su propio inquilino, así que las pruebas no se pisan ni dependen de
 * que alguien haya corrido `npm run seed` antes.
 */
export interface Fixture {
  tenantId: string;
  entityId: string;
  userId: string;
  fiscalYearId: string;
  /** Periodos por número de mes (1..12). */
  periodos: Record<number, string>;
  /** id de cuenta por código, ya sembrado. */
  cuentas: Record<string, string>;
  /** id de cuenta por rol semántico (cxc, cxp, banco…). */
  roles: Record<string, string>;
  /** Asked at birth; a sister entity of this fixture is born the same way. */
  runningYearOpen?: boolean;
}

/** País y norma de la entidad. Por omisión mexicana, que es el caso normal. */
export interface OpcionesInquilino {
  pais?: string;
  moneda?: string;
  norma?: 'mx_nif' | 'us_gaap' | 'ifrs';
  /** c_RegimenFiscal the entity declares; none by default. */
  taxRegime?: string;
  /**
   * Also opens every year after 2026 up to the one the test runs in, for a
   * spec whose commands date what they write today. The fixture's own year,
   * `fiscalYearId` and `periodos` stay 2026.
   */
  runningYearOpen?: boolean;
}

export async function crearInquilino(
  nombre = 'Prueba de integración',
  opciones: OpcionesInquilino = {}
): Promise<Fixture> {
  const pais = opciones.pais ?? 'MX';
  const moneda = opciones.moneda ?? (pais === 'US' ? 'USD' : 'MXN');
  const norma = opciones.norma ?? (pais === 'US' ? 'us_gaap' : 'mx_nif');
  const tenantId = uuidv4();
  const entityId = uuidv4();
  const userId = uuidv4();
  const fiscalYearId = uuidv4();
  const anio = 2026;

  // El alta corre ANTES de fijar el contexto: crea el propio inquilino.
  const sufijo = tenantId.replace(/-/g, '').slice(0, 12);
  await query(
    `INSERT INTO tenants (id, name, subdomain, schema_name, plan, is_active)
     VALUES ($1, $2, $3, $4, 'enterprise', true)`,
    [tenantId, nombre, `it-${sufijo}`, `it_${sufijo}`]
  );
  await query(
    `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name,
      roles, permissions, accessible_entities, is_active)
     VALUES ($1, $2, $3, 'x', 'Prueba', 'Integración',
      '["owner"]'::jsonb, '["*"]'::jsonb, $4::jsonb, true)`,
    [userId, tenantId, `it-${userId.slice(0, 8)}@example.test`, JSON.stringify([entityId])]
  );

  const orgId = uuidv4();
  await query(
    `INSERT INTO organizations (id, tenant_id, name, type)
     VALUES ($1, $2, $3, 'holding')`,
    [orgId, tenantId, nombre]
  );
  await query(
    `INSERT INTO legal_entities (id, tenant_id, organization_id, name, entity_type, tax_id, tax_id_type,
      incorporation_country, functional_currency, accounting_standard, fiscal_year_start_month, is_active, tax_regime)
     VALUES ($1, $2, $3, $4, 'corporation', $5, $6, $7, $8, $9, 1, true, $10)`,
    [entityId, tenantId, orgId, nombre, pais === 'US' ? '12-3456789' : 'XAXX010101000',
     pais === 'US' ? 'ein' : 'rfc', pais, moneda, norma, opciones.taxRegime ?? null]
  );

  enterTenant(tenantId);

  await query(
    `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
     VALUES ($1, $2, $3, $4, $5, true, 'open')`,
    [fiscalYearId, entityId, anio, `${anio}-01-01`, `${anio}-12-31`]
  );

  const periodos: Record<number, string> = {};
  for (let m = 1; m <= 12; m++) {
    const id = uuidv4();
    const fin = new Date(Date.UTC(anio, m, 0)).toISOString().slice(0, 10);
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name,
        start_date, end_date, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')`,
      [id, fiscalYearId, entityId, m, `Periodo ${m}/${anio}`,
       `${anio}-${String(m).padStart(2, '0')}-01`, fin]
    );
    periodos[m] = id;
  }

  if (opciones.runningYearOpen) await openYearsUpToToday(entityId);

  await withTransaction((client) =>
    ensureEntityAccounting(entityId, tenantId, userId, { client })
  );

  const cuentas = Object.fromEntries(
    (await query<{ code: string; id: string }>(
      'SELECT code, id FROM accounts WHERE entity_id = $1', [entityId]
    )).rows.map((r) => [r.code, r.id])
  );
  const roles = Object.fromEntries(
    (await query<{ role: string; account_id: string }>(
      'SELECT role, account_id FROM account_roles WHERE entity_id = $1 AND qualifier IS NULL',
      [entityId]
    )).rows.map((r) => [r.role, r.account_id])
  );

  return { tenantId, entityId, userId, fiscalYearId, periodos, cuentas, roles, runningYearOpen: opciones.runningYearOpen };
}

/**
 * MNE-001-661 (#602). The firm of this fixture declares that it seals a
 * fiscal year over periods that are not hard-closed
 * (`year_seal_with_unsealed_months` = 'accept_unsealed').
 *
 * For a spec that seals the year's last period over months it never closed:
 * it tests the sweep or what follows it, not the order of the closes, and
 * under the default that seal is refused. The answer is the entity's own row
 * and the tenant rows stay pending, so an answer the spec gives at either
 * scope, before or after, is not shadowed. Safe to call twice.
 */
export async function acceptSealOverUnsealedMonths(f: Pick<Fixture, 'tenantId' | 'entityId' | 'userId'>): Promise<void> {
  const ctx = { tenantId: f.tenantId, entityId: f.entityId };
  if ((await getPolicy(ctx, 'year_seal_with_unsealed_months')).value === 'accept_unsealed') return;
  await seedPolicies({ tenantId: f.tenantId });
  await resolvePolicy(ctx, 'year_seal_with_unsealed_months', 'accept_unsealed', f.userId);
}

/**
 * MNE-001-869 (#1068). The firm of this fixture declares that it seals a
 * fiscal year without its going concern, subsequent events and inflationary
 * environment attestations (`year_seal_attestations` = 'warn').
 *
 * For a spec that seals a year while it tests the sweep, the carry or what
 * follows them: under the default that seal waits for three signatures. Same
 * scope rule as above. Safe to call twice.
 */
export async function sealYearWithoutAttestations(f: Pick<Fixture, 'tenantId' | 'entityId' | 'userId'>): Promise<void> {
  const ctx = { tenantId: f.tenantId, entityId: f.entityId };
  if ((await getPolicy(ctx, 'year_seal_attestations')).value === 'warn') return;
  await seedPolicies({ tenantId: f.tenantId });
  await resolvePolicy(ctx, 'year_seal_attestations', 'warn', f.userId);
}

/**
 * MNE-001-868 (#1068). The firm of this fixture declares that a soft-closed
 * period takes every entry, with a warning (`soft_close_posting` =
 * 'anything_with_warning'), which is how soft close behaved before the key.
 *
 * For a spec that posts a standard entry into a soft-closed period while it
 * tests something else (a late posting, a reversal, a document's entry): under
 * the default only adjusting and closing entries and the engines' entries
 * post there. Same scope rule as above. Safe to call twice.
 */
export async function postAnythingIntoSoftClosedPeriods(f: Pick<Fixture, 'tenantId' | 'entityId' | 'userId'>): Promise<void> {
  const ctx = { tenantId: f.tenantId, entityId: f.entityId };
  if ((await getPolicy(ctx, 'soft_close_posting')).value === 'anything_with_warning') return;
  await seedPolicies({ tenantId: f.tenantId });
  await resolvePolicy(ctx, 'soft_close_posting', 'anything_with_warning', f.userId);
}

/**
 * MNE-001-950 (#1068). The firm of this fixture declares that it closes a
 * period while an earlier one is still open (`previous_period_open_at_close`
 * = 'warn'): the box warns instead of blocking.
 *
 * This fixture creates the twelve months of its year open. For a spec that
 * closes a later month without closing the ones before it, because it tests
 * the close itself, the sweep or what follows them and not the order of the
 * closes. Same scope rule as above. Safe to call twice.
 */
export async function closeOverEarlierOpenPeriods(f: Pick<Fixture, 'tenantId' | 'entityId' | 'userId'>): Promise<void> {
  const ctx = { tenantId: f.tenantId, entityId: f.entityId };
  if ((await getPolicy(ctx, 'previous_period_open_at_close')).value === 'warn') return;
  await seedPolicies({ tenantId: f.tenantId });
  await resolvePolicy(ctx, 'previous_period_open_at_close', 'warn', f.userId);
}

/**
 * MNE-001-950 (#1068). The firm of this fixture declares that it closes a
 * period whose bank accounts have no reconciliation session covering it
 * (`bank_reconciliation_missing_at_close` = 'warn'). For a spec that registers
 * a bank account and closes the month while it tests something else. Same
 * scope rule as above. Safe to call twice.
 */
export async function closeWithoutBankReconciliation(f: Pick<Fixture, 'tenantId' | 'entityId' | 'userId'>): Promise<void> {
  const ctx = { tenantId: f.tenantId, entityId: f.entityId };
  if ((await getPolicy(ctx, 'bank_reconciliation_missing_at_close')).value === 'warn') return;
  await seedPolicies({ tenantId: f.tenantId });
  await resolvePolicy(ctx, 'bank_reconciliation_missing_at_close', 'warn', f.userId);
}

/**
 * Decision review #1506. A bank account kept in `currency` (USD by default)
 * whose ledger account is the `banco` role's, so a foreign-currency payment
 * can name it and post exactly the lines it posted when it named none. A
 * foreign payment that names no bank account is refused unless the `banco`
 * role account declares its currency. Safe to call twice: one row per
 * currency.
 */
export async function bankAccountIn(
  f: Pick<Fixture, 'entityId' | 'roles'>,
  currency = 'USD'
): Promise<string> {
  const name = `Cuenta en ${currency} (rol banco)`;
  const found = await query<{ id: string }>(
    'SELECT id FROM bank_accounts WHERE entity_id = $1 AND account_name = $2', [f.entityId, name]
  );
  if (found.rows[0]) return found.rows[0].id;
  const id = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, is_active)
     VALUES ($1, $2, $3, 'Banco de pruebas', $4, $5, true)`,
    [id, f.entityId, name, f.roles['banco'], currency]
  );
  return id;
}

/**
 * UNA SEGUNDA ENTIDAD LEGAL DENTRO DEL MISMO INQUILINO.
 *
 * `crearInquilino` crea un inquilino nuevo cada vez, así que dos fixtures son
 * dos inquilinos: cruzar de uno a otro cruza la frontera que RLS SÍ defiende,
 * y una prueba escrita así puede pasar por el motivo equivocado.
 *
 * El eje que defiende TEN-1 es el otro: dos entidades legales del MISMO
 * inquilino —una holding con varias sociedades, que es el caso normal en
 * México—. Ahí RLS no acota nada, porque su predicado es el inquilino. Una
 * prueba de frontera de entidad tiene que correr sobre este par o no demuestra
 * lo que dice demostrar.
 */
export async function crearEntidadHermana(
  padre: Fixture,
  nombre = 'Entidad hermana'
): Promise<Fixture> {
  const entityId = uuidv4();
  const userId = uuidv4();
  const fiscalYearId = uuidv4();
  const anio = 2026;

  await query(
    `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name,
      roles, permissions, accessible_entities, is_active)
     VALUES ($1, $2, $3, 'x', 'Prueba', 'Hermana',
      '["owner"]'::jsonb, '["*"]'::jsonb, $4::jsonb, true)`,
    [userId, padre.tenantId, `it-${userId.slice(0, 8)}@example.test`, JSON.stringify([entityId])]
  );

  const orgId = uuidv4();
  await query(
    `INSERT INTO organizations (id, tenant_id, name, type)
     VALUES ($1, $2, $3, 'holding')`,
    [orgId, padre.tenantId, nombre]
  );
  await query(
    `INSERT INTO legal_entities (id, tenant_id, organization_id, name, entity_type, tax_id, tax_id_type,
      incorporation_country, functional_currency, accounting_standard, fiscal_year_start_month, is_active, tax_regime)
     VALUES ($1, $2, $3, $4, 'corporation', $5, 'rfc', 'MX', 'MXN', 'mx_nif', 1, true,
      (SELECT tax_regime FROM legal_entities WHERE id = $6))`,
    [entityId, padre.tenantId, orgId, nombre, 'XAXX010101000', padre.entityId]
  );

  enterTenant(padre.tenantId);

  await query(
    `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
     VALUES ($1, $2, $3, $4, $5, true, 'open')`,
    [fiscalYearId, entityId, anio, `${anio}-01-01`, `${anio}-12-31`]
  );

  const periodos: Record<number, string> = {};
  for (let m = 1; m <= 12; m++) {
    const id = uuidv4();
    const fin = new Date(Date.UTC(anio, m, 0)).toISOString().slice(0, 10);
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name,
        start_date, end_date, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')`,
      [id, fiscalYearId, entityId, m, `Periodo ${m}/${anio}`,
       `${anio}-${String(m).padStart(2, '0')}-01`, fin]
    );
    periodos[m] = id;
  }

  if (padre.runningYearOpen) await openYearsUpToToday(entityId);

  await withTransaction((client) =>
    ensureEntityAccounting(entityId, padre.tenantId, userId, { client })
  );

  const cuentas = Object.fromEntries(
    (await query<{ code: string; id: string }>(
      'SELECT code, id FROM accounts WHERE entity_id = $1', [entityId]
    )).rows.map((r) => [r.code, r.id])
  );
  const roles = Object.fromEntries(
    (await query<{ role: string; account_id: string }>(
      'SELECT role, account_id FROM account_roles WHERE entity_id = $1 AND qualifier IS NULL',
      [entityId]
    )).rows.map((r) => [r.role, r.account_id])
  );

  return {
    tenantId: padre.tenantId, entityId, userId, fiscalYearId, periodos, cuentas, roles,
    runningYearOpen: padre.runningYearOpen,
  };
}

/**
 * MNE-001-1216: reopens December 2025, the sealed month a migrated opening
 * dated 2025-12-31 closes, as a reload of that opening asks. Returns its id.
 */
export async function reopenOpeningMonth(f: Pick<Fixture, 'entityId' | 'userId'>): Promise<string> {
  const r = await query<{ id: string }>(
    `SELECT fp.id FROM fiscal_periods fp JOIN fiscal_years fy ON fy.id = fp.fiscal_year_id
      WHERE fp.entity_id = $1 AND fy.end_date = '2025-12-31' AND fp.period_number = 12`,
    [f.entityId]
  );
  await reopenClosedPeriod(f.entityId, r.rows[0].id, f.userId, 'MNE-001-1216: load the opening again');
  reopenedOpeningMonths.push({ entityId: f.entityId, periodId: r.rows[0].id, userId: f.userId });
  return r.rows[0].id;
}

const reopenedOpeningMonths: Array<{ entityId: string; periodId: string; userId: string }> = [];

/**
 * Closes again every month reopenOpeningMonth left open in this file, so the
 * next spec file in the same database does not inherit it: doctor's
 * reopened-periods check reads every entity (aud3-silencios asserts it says
 * «none left open»). Soft close, under the entity's own tenant (MNE-001-1175);
 * a month a test already closed again is skipped. Call it in afterAll.
 */
export async function closeReopenedOpeningMonths(): Promise<void> {
  for (const m of reopenedOpeningMonths.splice(0)) {
    const t = await query<{ tenant_id: string; status: string }>(
      `SELECT le.tenant_id, fp.status FROM fiscal_periods fp JOIN legal_entities le ON le.id = fp.entity_id
        WHERE fp.id = $1`,
      [m.periodId]
    );
    if (t.rows[0]?.status !== 'open') continue;
    await withTenant(t.rows[0].tenant_id, () =>
      restorePeriodStatus(m.entityId, m.periodId, 'soft_close', m.userId, 'MNE-001-1216: spec cleanup')
    );
  }
}

/** A synthetic calendar year with its twelve months open; nothing if the entity already has it. */
export async function ensureOpenYear(entityId: string, year: number): Promise<void> {
  const yearId = uuidv4();
  const born = await query(
    `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
     VALUES ($1, $2, $3, $4, $5, true, 'open') ON CONFLICT (entity_id, year_number) DO NOTHING`,
    [yearId, entityId, year, `${year}-01-01`, `${year}-12-31`]
  );
  if (born.rowCount !== 1) return;
  for (let m = 1; m <= 12; m++) {
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name,
        start_date, end_date, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')`,
      [uuidv4(), yearId, entityId, m, `Periodo ${m}/${year}`,
       `${year}-${String(m).padStart(2, '0')}-01`, new Date(Date.UTC(year, m, 0)).toISOString().slice(0, 10)]
    );
  }
}

async function openYearsUpToToday(entityId: string): Promise<void> {
  for (let year = 2027; year <= new Date().getUTCFullYear(); year++) await ensureOpenYear(entityId, year);
}

/** Fecha dentro de un periodo abierto del ejercicio del fixture. */
export function fechaEnPeriodo(mes = 8, dia = 15): Date {
  return new Date(Date.UTC(2026, mes - 1, dia));
}

/** Saldo acumulado de una cuenta en un periodo (debe − haber). */
export async function saldoDe(cuentaId: string, periodoId: string): Promise<number> {
  const { rows } = await query<{ s: string }>(
    `SELECT COALESCE(debit_total - credit_total, 0)::text AS s
     FROM account_balances WHERE account_id = $1 AND fiscal_period_id = $2`,
    [cuentaId, periodoId]
  );
  return Number(rows[0]?.s ?? 0);
}

/**
 * MNE-001-1276 (#1520). An answer as a version before the check stored it, on
 * the entity's own row: any text at all. `resolvePolicy` refuses it today, so
 * the row is born with the value in force and the text is written over it.
 */
export async function storeUncheckedAnswer(
  f: Pick<Fixture, 'tenantId' | 'entityId' | 'userId'>, key: string, value: string
): Promise<void> {
  const ctx = { tenantId: f.tenantId, entityId: f.entityId };
  await resolvePolicy(ctx, key, (await getPolicy(ctx, key)).value, f.userId);
  await query(
    'UPDATE policy_decisions SET resolved_value = $4 WHERE tenant_id = $1 AND entity_id = $2 AND key = $3 AND jurisdiction IS NULL',
    [f.tenantId, f.entityId, key, value]
  );
}
