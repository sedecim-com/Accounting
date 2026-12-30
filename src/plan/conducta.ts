import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import Decimal from 'decimal.js';
import { collationNotice, createDatabaseSortingAsCi, type DatabaseCollation } from '../database/ci-collation.js';
import type { Mutante, Resultado } from './criterios.js';

// ============================================================
// S4a · LOS CRITERIOS QUE EJECUTAN
//
// EL DEFECTO QUE ESTE ARCHIVO EXISTE PARA CERRAR
//
// Los ~118 criterios del tablero son, sin excepción, expresiones regulares
// sobre el fuente. Esta semana esa forma costó tres veces:
//
//   · E0.1 «el maker-checker vive en UN candado» estaba EN VERDE mientras dos
//     puertas posteaban al mayor sin control de cuatro ojos: anclaba el
//     candado escrito dentro de UNA puerta y no sabía de las otras.
//   · Invertir el signo de la resta del saldo sobrevivía a 3 500 pruebas,
//     porque la única prueba del módulo FABRICA el saldo recomponiendo la
//     misma resta que la consulta declara.
//   · El trinquete de cobertura CUENTA LLAVES —`(c.match(/'src\/…\.ts':/g)).length >= 3`—
//     así que poner los tres umbrales en CERO lo deja verde.
//
// Un criterio que mide su propio texto informa de su propio texto. Aquí un
// criterio SIEMBRA un escenario, corre el camino REAL y juzga la CIFRA.
//
// ------------------------------------------------------------
// POR QUÉ UN PROCESO HIJO, Y NO UNA BASE MÁS EN ESTE PROCESO
//
// La decisión incómoda del tramo, y conviene defenderla entera porque la
// alternativa parece más simple y no lo es.
//
// `src/config/index.ts` congela `config.database.url` EN EL MOMENTO DE
// IMPORTARSE. Y ya está importado cuando se evalúan estos criterios: el
// criterio del sello de periodo (E0.1) usa `query` de la app, lo que arrastra
// `config`, que a su vez corre `dotenv.config()` y publica la URL de
// DESARROLLO en `process.env`. Es decir: cuando el primer criterio de conducta
// pide una base, el pool de la aplicación YA está apuntando a la base del
// despacho que corre el comando.
//
// Cambiar `process.env.DATABASE_URL` a esas alturas no mueve el pool: mueve
// sólo lo que lea el entorno DESPUÉS. El resultado sería un criterio que cree
// escribir en una base desechable y escribe en el mayor de alguien. Un
// instrumento que puede escribir en lo que mide no es un instrumento.
//
// El proceso hijo hace imposible esa confusión POR CONSTRUCCIÓN, no por
// disciplina: arranca con la URL efímera puesta antes de que exista un
// `config`, y muere con su base. El padre nunca abre una conexión a ella y el
// hijo nunca ve la del plan. Se paga un `spawn` (~4 s con la migración
// incluida) UNA vez para todas las pruebas de conducta, y se compra que este
// archivo no pueda tocar datos reales ni por error ni por orden de evaluación.
//
// ------------------------------------------------------------
// QUÉ PASA EN UNA MÁQUINA SIN POSTGRES
//
// Se dice. `necesita: 'base-efimera'` viaja en el criterio, el runner lo honra
// (status.ts · bloqueadoPorEntorno) y la salida imprime el motivo exacto —«no
// hay URL de administración», «el rol no puede CREATE DATABASE», «la migración
// falló»—. Un criterio de conducta que no pudo correr sale `no-evaluable`,
// NUNCA `ok`: el paquete deja de estar cerrado y la línea de cierre del
// tablero dice cuántos se quedaron sin ejecutar. Un verde que se salta en
// silencio es la clase de mentira que este tramo vino a retirar.
//
// La otra mitad de esa regla, y es la que cuesta: si el escenario SÍ pudo
// montarse y el camino real revienta, eso es `falla`, no `no-evaluable`. Un
// mutante suele matar por excepción antes que por cifra —un asiento que ya no
// cuadra, un predicado que ya no liga su parámetro— y clasificar esa
// excepción como «aquí no había instrumento» la excusaría de `--exigir`, que
// es precisamente el agujero por el que se escapa un mutante vivo.
// ============================================================

/** Los módulos reales de la aplicación, ya apuntando a la base efímera. */
export interface App {
  conexion: typeof import('../database/connection.js');
  posting: typeof import('../services/accounting/posting.js');
  cierre: typeof import('../services/accounting/period-close.js');
  informes: typeof import('../services/reporting/report-service.js');
  contabilidad: typeof import('../services/accounting/entity-accounting.js');
  /** El camino real de `account archive`, con su guardián de saldo. */
  cuentas: typeof import('../services/accounting/account-service.js');
  alcance: typeof import('../database/scope.js');
  tipos: typeof import('../types/index.js');
  /** O1 · las dos puertas del XML del SAT y la balanza que se le contesta. */
  catalogoSat: typeof import('../services/accounting/sat-chart-import.js');
  apertura: typeof import('../services/accounting/opening-balance.js');
  balanza: typeof import('../services/sat/anexo24/balanza-service.js');
  /** W1 · the firm portfolio, the one cross-entity read of the API. */
  portfolio: typeof import('../services/portfolio/portfolio-service.js');
  /** W1 · the CLI pending board, the reference the portfolio counts must match. */
  pendingBoard: typeof import('../ai/pending-service.js');
  /** E1.2 · the draft queue and its human approval. */
  drafts: typeof import('../ai/draft-service.js');
  /** E1.2 · the CFDI upload and the REP linkage behind processToAccounting. */
  preRegistrations: typeof import('../services/xml-ingestion/pre-registration-service.js');
  policies: typeof import('../services/policy/policy-service.js');
  /** O1c · the payables reconciliation and the real vendor-payment path. */
  payables: typeof import('../services/ap/ap-controls.js');
  payments: typeof import('../services/payments/payment-service.js');
  /** E2.1 · the API exactly as it is served: `bootstrap()` builds it without listening. */
  server: typeof import('../index.js');
  /** E2.1 · the /v1 mount table, so every prefix is asked and none is copied by hand. */
  mounts: typeof import('../api/rest/montajes.js');
  settings: typeof import('../config/index.js');
  /** E3.2 · the e.firma vault, the credential that signs, and the Descarga Masiva engine. */
  vault: typeof import('../services/vault/index.js');
  fiscalCredentials: typeof import('../services/fiscal-credentials/service.js');
  satDownload: typeof import('../services/sat-download/descarga-masiva.js');
  /** E4.2 · the command that ties the statements to each other, as a person runs it. */
  tieOut: typeof import('../cli/tie-out-command.js');
  palette: typeof import('../cli/palette.js');
}

/**
 * Una prueba de conducta: el escenario, el camino y la cifra.
 *
 * `id` es lo que viaja entre padre e hijo, así que es estable y corto; el
 * `enunciado` es lo que lee quien mira el tablero.
 */
export interface PruebaDeConducta {
  id: string;
  paquete: string;
  enunciado: string;
  correr: (app: App) => Promise<Resultado>;
  /**
   * Espejos aplicados SOBRE EL ARCHIVO REAL, no sobre el seam de lectura.
   *
   * Un criterio de conducta no puede mutarse en memoria: lo que corre no es lo
   * que el criterio lee. `conFuenteMutada` sustituye el texto que un regex
   * inspecciona; aquí hay que cambiar el código que Postgres acaba ejecutando.
   * Por eso estos mutantes se escriben en disco y se re-corren en un hijo
   * nuevo —módulos frescos—, y se restauran en un `finally`. Vive en
   * tests/integration/plan-conducta-mutacion.int.spec.ts, que corre en serie.
   */
  mutantes: Mutante[];
  /**
   * Refactors that MUST keep the test green — the other half of a mirror.
   *
   * A mutant proves the test bites; this proves it does not bite the repair.
   * A criterion that punishes a legitimate move of the code it guards (the
   * `/tenantContext/` regex that went red if the /v1 mount left src/index.ts,
   * #215) is replaced rather than obeyed. Each refactor is a list of edits,
   * applied in order and possibly across files, because a move touches both
   * ends. The same serial harness applies them and demands `ok`.
   */
  legitimateRefactors?: LegitimateRefactor[];
}

export interface LegitimateRefactor {
  why: string;
  edits: Array<{ file: string; from: string; to: string }>;
}

const ok = (detalle: string): Resultado => ({ estado: 'ok', detalle });
const falla = (detalle: string): Resultado => ({ estado: 'falla', detalle });

const RAIZ = path.resolve(__dirname, '..', '..');

// ------------------------------------------------------------
// EL ESCENARIO: UN INQUILINO DESECHABLE
//
// Es un gemelo reducido de tests/integration/helpers/tenant-fixture.ts, y la
// duplicación es deliberada: `tsconfig.json` excluye tests/, así que un
// archivo de src que importara de allí rompería `npm run typecheck`. Se copia
// lo mínimo —alta, ejercicio, catálogo— y no se copia nada de lo que el
// fixture ofrece para OTRAS pruebas.
// ------------------------------------------------------------

export interface Inquilino {
  tenantId: string;
  entityId: string;
  userId: string;
  fiscalYearId: string;
  /** Periodos por número de mes (1..12). */
  periodos: Record<number, string>;
  /** id de cuenta por código del catálogo. */
  cuentas: Record<string, string>;
  /** id de cuenta por rol semántico (banco, cxc…). */
  roles: Record<string, string>;
}

const ANIO = 2026;

/** Fecha dentro de un periodo abierto del ejercicio sembrado. */
export const fechaEnPeriodo = (mes: number, dia = 10): Date =>
  new Date(Date.UTC(ANIO, mes - 1, dia));

export async function crearInquilino(app: App, nombre: string): Promise<Inquilino> {
  const { query, withTransaction, enterTenant } = app.conexion;
  const tenantId = crypto.randomUUID();
  const entityId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const orgId = crypto.randomUUID();
  const fiscalYearId = crypto.randomUUID();
  const sufijo = tenantId.replace(/-/g, '').slice(0, 12);

  // El alta corre ANTES de fijar el contexto: crea al propio inquilino.
  await query(
    `INSERT INTO tenants (id, name, subdomain, schema_name, plan, is_active)
     VALUES ($1, $2, $3, $4, 'enterprise', true)`,
    [tenantId, nombre, `plan-${sufijo}`, `plan_${sufijo}`]
  );
  await query(
    `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name,
       roles, permissions, accessible_entities, is_active)
     VALUES ($1, $2, $3, 'x', 'Plan', 'Conducta',
       '["owner"]'::jsonb, '["*"]'::jsonb, $4::jsonb, true)`,
    [userId, tenantId, `plan-${userId.slice(0, 8)}@example.test`, JSON.stringify([entityId])]
  );
  await query(
    `INSERT INTO organizations (id, tenant_id, name, type) VALUES ($1, $2, $3, 'holding')`,
    [orgId, tenantId, nombre]
  );
  await query(
    `INSERT INTO legal_entities (id, tenant_id, organization_id, name, entity_type, tax_id,
       tax_id_type, incorporation_country, functional_currency, accounting_standard,
       fiscal_year_start_month, is_active)
     VALUES ($1, $2, $3, $4, 'corporation', 'XAXX010101000', 'rfc', 'MX', 'MXN', 'mx_nif', 1, true)`,
    [entityId, tenantId, orgId, nombre]
  );

  enterTenant(tenantId);

  await query(
    `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date,
       is_calendar_year, status)
     VALUES ($1, $2, $3, $4, $5, true, 'open')`,
    [fiscalYearId, entityId, ANIO, `${ANIO}-01-01`, `${ANIO}-12-31`]
  );

  const periodos: Record<number, string> = {};
  for (let m = 1; m <= 12; m++) {
    const id = crypto.randomUUID();
    const fin = new Date(Date.UTC(ANIO, m, 0)).toISOString().slice(0, 10);
    await query(
      `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name,
         start_date, end_date, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')`,
      [id, fiscalYearId, entityId, m, `Periodo ${m}/${ANIO}`,
        `${ANIO}-${String(m).padStart(2, '0')}-01`, fin]
    );
    periodos[m] = id;
  }

  await withTransaction((client) =>
    app.contabilidad.ensureEntityAccounting(entityId, tenantId, userId, { client })
  );

  const cuentas = Object.fromEntries(
    (await query<{ code: string; id: string }>(
      'SELECT code, id FROM accounts WHERE entity_id = $1',
      [entityId]
    )).rows.map((r) => [r.code, r.id])
  );
  const roles = Object.fromEntries(
    (await query<{ role: string; account_id: string }>(
      'SELECT role, account_id FROM account_roles WHERE entity_id = $1 AND qualifier IS NULL',
      [entityId]
    )).rows.map((r) => [r.role, r.account_id])
  );

  return { tenantId, entityId, userId, fiscalYearId, periodos, cuentas, roles };
}

/**
 * MNE-001-661 (#602). The firm of the scenario declares that it seals a
 * fiscal year over periods that are not hard-closed. For a scenario that
 * seals December over the eleven months it never closed: it measures the
 * sweep, not the order of the closes, and under the default of
 * `year_seal_with_unsealed_months` that seal is refused.
 */
async function acceptSealOverUnsealedMonths(app: App, tenant: Inquilino): Promise<void> {
  const ctx = { tenantId: tenant.tenantId, entityId: tenant.entityId };
  await app.policies.seedPolicies(ctx);
  await app.policies.resolvePolicy(ctx, 'year_seal_with_unsealed_months', 'accept_unsealed', tenant.userId);
}

/**
 * MNE-001-950 (#1068). The firm of the scenario declares that it closes a
 * period while an earlier one is still open (`previous_period_open_at_close`
 * = 'warn'). Same scenarios as above: they close December over the eleven
 * months they never closed, and under the default that close is refused.
 */
async function closeOverEarlierOpenPeriods(app: App, tenant: Inquilino): Promise<void> {
  const ctx = { tenantId: tenant.tenantId, entityId: tenant.entityId };
  await app.policies.seedPolicies(ctx);
  await app.policies.resolvePolicy(ctx, 'previous_period_open_at_close', 'warn', tenant.userId);
}

/**
 * MNE-001-869 (#1068). The firm of the scenario declares that it seals a
 * fiscal year without its three signed attestations
 * (`year_seal_attestations` = 'warn'). Same scenarios: they measure the sweep,
 * and under the default the seal waits for those signatures.
 */
async function sealYearWithoutAttestations(app: App, tenant: Inquilino): Promise<void> {
  const ctx = { tenantId: tenant.tenantId, entityId: tenant.entityId };
  await app.policies.seedPolicies(ctx);
  await app.policies.resolvePolicy(ctx, 'year_seal_attestations', 'warn', tenant.userId);
}

/** A second legal entity inside an existing tenant, and what was seeded for it. */
export interface SiblingEntity {
  entityId: string;
  name: string;
  /** The open period that ended yesterday by the database's clock. */
  periodId: string;
  /** The open period that starts today by the database's clock. */
  currentPeriodId: string;
}

/**
 * A second legal entity of the SAME tenant: a holding with two companies.
 *
 * `crearInquilino` always creates a new tenant, and crossing between two of
 * those crosses the boundary RLS does defend. The entity boundary is the other
 * one, between siblings of one tenant, where RLS narrows nothing. It seeds a
 * fiscal year and two open periods:
 *
 *   · one that ended yesterday, so an overdue period of the sibling exists for
 *     a count that leaks across entities to pick up;
 *   · one that starts today, the latest start a period can have and still have
 *     started, so a "latest started period" that stops correlating on the
 *     entity picks this one up. It wins outright only against entities with
 *     no period starting today; a tie is resolved by row order, not by date.
 *
 * Dates come from the database's CURRENT_DATE, the same clock the portfolio
 * and the pending board read.
 */
export async function createSiblingEntity(app: App, tenant: Inquilino, name: string): Promise<SiblingEntity> {
  const { query } = app.conexion;
  const entityId = crypto.randomUUID();
  const orgId = crypto.randomUUID();
  const fiscalYearId = crypto.randomUUID();
  const periodId = crypto.randomUUID();
  const currentPeriodId = crypto.randomUUID();

  await query(
    `INSERT INTO organizations (id, tenant_id, name, type) VALUES ($1, $2, $3, 'holding')`,
    [orgId, tenant.tenantId, name]
  );
  await query(
    `INSERT INTO legal_entities (id, tenant_id, organization_id, name, entity_type, tax_id,
       tax_id_type, incorporation_country, functional_currency, accounting_standard,
       fiscal_year_start_month, is_active)
     VALUES ($1, $2, $3, $4, 'corporation', 'XAXX010101000', 'rfc', 'MX', 'MXN', 'mx_nif', 1, true)`,
    [entityId, tenant.tenantId, orgId, name]
  );
  await query(
    `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
     VALUES ($1, $2, date_part('year', CURRENT_DATE - 1)::int, date_trunc('year', CURRENT_DATE - 1)::date,
             (date_trunc('year', CURRENT_DATE - 1) + INTERVAL '1 year - 1 day')::date, true, 'open')`,
    [fiscalYearId, entityId]
  );
  await query(
    `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name,
       start_date, end_date, status)
     VALUES ($1, $2, $3, 1, 'Sibling overdue period', date_trunc('month', CURRENT_DATE - 1)::date,
             CURRENT_DATE - 1, 'open')`,
    [periodId, fiscalYearId, entityId]
  );
  await query(
    `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name,
       start_date, end_date, status)
     VALUES ($1, $2, $3, 2, 'Sibling current period', CURRENT_DATE,
             (date_trunc('month', CURRENT_DATE) + INTERVAL '1 month - 1 day')::date, 'open')`,
    [currentPeriodId, fiscalYearId, entityId]
  );

  return { entityId, name, periodId, currentPeriodId };
}

/** Un asiento de dos líneas, posteado por el camino real. */
async function asiento(
  app: App,
  inq: Inquilino,
  mes: number,
  descripcion: string,
  cargo: string,
  abono: string,
  monto: string
): Promise<void> {
  await app.posting.createJournalEntry(
    inq.entityId,
    fechaEnPeriodo(mes),
    app.tipos.JournalEntryType.STANDARD,
    descripcion,
    [
      { account_id: cargo, debit_amount: monto, credit_amount: null, description: descripcion },
      { account_id: abono, debit_amount: null, credit_amount: monto, description: descripcion },
    ],
    inq.userId,
    { autoPost: true }
  );
}

/** Saldo de una cuenta acumulado sobre TODO el ejercicio, deudor positivo. */
async function saldoDelEjercicio(app: App, inq: Inquilino, cuentaId: string): Promise<Decimal> {
  const { rows } = await app.conexion.query<{ s: string }>(
    `SELECT COALESCE(SUM(ab.debit_total - ab.credit_total), 0)::text AS s
       FROM account_balances ab
       JOIN fiscal_periods fp ON fp.id = ab.fiscal_period_id
      WHERE ab.account_id = $1 AND ab.entity_id = $2 AND fp.fiscal_year_id = $3`,
    [cuentaId, inq.entityId, inq.fiscalYearId]
  );
  return new Decimal(rows[0]?.s ?? 0);
}

// ============================================================
// LAS PRUEBAS SEMBRADAS
//
// No son ejemplos: cada una es un defecto que YA OCURRIÓ en este repositorio y
// que la forma anterior del tablero no podía ver.
// ============================================================

// ------------------------------------------------------------
// O1 · EL DESPACHO QUE MIGRA, EN DIECISIETE CUENTAS
//
// Una migración pequeña y COMPLETA: bancos, clientes con dos facturas
// abiertas, activo fijo con su depreciación acumulada colgando del MISMO
// padre —que es la trampa del signo—, proveedores con dos facturas,
// impuestos, capital y el resultado ya llevado a ejercicios anteriores.
//
//   ACTIVO   102-001 Banco          50 000 D
//            105-001 Clientes       12 000 D   (A-123 4 000 + A-456 8 000)
//            153-001 Torno         200 000 D
//            171     Depreciación   30 000 A
//            → 100 Activo          232 000 D
//   PASIVO   201-001 Proveedores    14 000 A   (F-77 9 000 + F-88 5 000)
//            213     Impuestos       3 000 A
//            → 200 Pasivo           17 000 A
//   CAPITAL  301     Capital social 100 000 A
//            304     Resultado ant. 115 000 A
//            → 300 Capital         215 000 A
//
// 232 000 = 17 000 + 215 000: el asiento cuadra SOLO, sin cuenta puente. Las
// de resultado vienen en ceros porque el ejercicio se cerró en el origen, que
// es lo que la carga exige para no estrenar el año con las cifras del pasado.
//
// El corte es diciembre de 2025 a propósito: el día siguiente es el 1 de enero
// de 2026, que es el `start_date` del ejercicio que siembra `crearInquilino`.
// ------------------------------------------------------------

interface CuentaDeApertura {
  num: string;
  desc: string;
  padre?: string;
  agrup: string;
  nivel: number;
  natur: 'D' | 'A';
  /** SaldoFin al corte, POSITIVO en la naturaleza de la cuenta. */
  saldo: string;
}

const CATALOGO_DE_APERTURA: readonly CuentaDeApertura[] = [
  { num: '100', desc: 'Activo', agrup: '100', nivel: 1, natur: 'D', saldo: '232000.00' },
  { num: '102', desc: 'Bancos', padre: '100', agrup: '102', nivel: 2, natur: 'D', saldo: '50000.00' },
  { num: '102-001', desc: 'Banco del Bajio', padre: '102', agrup: '102.01', nivel: 3, natur: 'D', saldo: '50000.00' },
  { num: '105', desc: 'Clientes', padre: '100', agrup: '105', nivel: 2, natur: 'D', saldo: '12000.00' },
  { num: '105-001', desc: 'Clientes nacionales', padre: '105', agrup: '105.01', nivel: 3, natur: 'D', saldo: '12000.00' },
  { num: '153', desc: 'Maquinaria y equipo', padre: '100', agrup: '153', nivel: 2, natur: 'D', saldo: '200000.00' },
  { num: '153-001', desc: 'Torno CNC', padre: '153', agrup: '153.01', nivel: 3, natur: 'D', saldo: '200000.00' },
  { num: '171', desc: 'Depreciacion acumulada', padre: '100', agrup: '171', nivel: 2, natur: 'A', saldo: '30000.00' },
  { num: '200', desc: 'Pasivo', agrup: '200', nivel: 1, natur: 'A', saldo: '17000.00' },
  { num: '201', desc: 'Proveedores', padre: '200', agrup: '201', nivel: 2, natur: 'A', saldo: '14000.00' },
  { num: '201-001', desc: 'Proveedores nacionales', padre: '201', agrup: '201.01', nivel: 3, natur: 'A', saldo: '14000.00' },
  { num: '213', desc: 'Impuestos por pagar', padre: '200', agrup: '213', nivel: 2, natur: 'A', saldo: '3000.00' },
  { num: '300', desc: 'Capital contable', agrup: '300', nivel: 1, natur: 'A', saldo: '215000.00' },
  { num: '301', desc: 'Capital social', padre: '300', agrup: '301', nivel: 2, natur: 'A', saldo: '100000.00' },
  { num: '304', desc: 'Resultado de ejercicios anteriores', padre: '300', agrup: '304', nivel: 2, natur: 'A', saldo: '115000.00' },
  { num: '400', desc: 'Ingresos', agrup: '400', nivel: 1, natur: 'A', saldo: '0.00' },
  { num: '401', desc: 'Ventas', padre: '400', agrup: '401', nivel: 2, natur: 'A', saldo: '0.00' },
];

/** El auxiliar abierto de las dos cuentas de control, documento a documento. */
const AUXILIAR_DE_APERTURA = [
  { cuenta: '105-001', documento: 'A-123', contraparte: 'Aceros del Norte SA', fecha: '2025-11-02', vencimiento: '2025-12-02', importe: '4000.00', ivaRate: '0' },
  { cuenta: '105-001', documento: 'A-456', contraparte: 'Bravo Servicios SC', fecha: '2025-11-20', vencimiento: '2026-01-19', importe: '8000.00', ivaRate: '0' },
  { cuenta: '201-001', documento: 'F-77', contraparte: 'Papelera del Centro', fecha: '2025-12-01', vencimiento: '2026-01-15', importe: '9000.00', ivaRate: '0' },
  { cuenta: '201-001', documento: 'F-88', contraparte: 'Tornillos Industriales', fecha: '2025-12-10', vencimiento: '2026-01-24', importe: '5000.00', ivaRate: '0' },
] as const;

const RFC_DEL_ESCENARIO = 'XAXX010101000';
const NS_CATALOGO = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3/CatalogoCuentas';
const NS_BALANZA = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3/BalanzaComprobacion';

function xmlDelCatalogo(): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<catalogocuentas:Catalogo xmlns:catalogocuentas="${NS_CATALOGO}" Version="1.3" ` +
    `RFC="${RFC_DEL_ESCENARIO}" Mes="12" Anio="2025">` +
    CATALOGO_DE_APERTURA.map(
      (c) =>
        `<catalogocuentas:Ctas CodAgrup="${c.agrup}" NumCta="${c.num}" Desc="${c.desc}"` +
        `${c.padre === undefined ? '' : ` SubCtaDe="${c.padre}"`} Nivel="${c.nivel}" Natur="${c.natur}"/>`
    ).join('') +
    `</catalogocuentas:Catalogo>`
  );
}

/**
 * La balanza del sistema viejo al 31 de diciembre. SaldoIni = SaldoFin y sin
 * movimiento: lo que la apertura consume es el SaldoFin, y así el recálculo
 * del lector cuadra sin inventar un ejercicio entero de asientos.
 */
function xmlDeLaBalanza(): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<BCE:Balanza xmlns:BCE="${NS_BALANZA}" Version="1.3" RFC="${RFC_DEL_ESCENARIO}" ` +
    `Mes="12" Anio="2025" TipoEnvio="N">` +
    CATALOGO_DE_APERTURA.map(
      (c) =>
        `<BCE:Ctas NumCta="${c.num}" SaldoIni="${c.saldo}" Debe="0.00" Haber="0.00" SaldoFin="${c.saldo}"/>`
    ).join('') +
    `</BCE:Balanza>`
  );
}

/**
 * MNE-001-022/023: the seeded `cxc` and `cxp` roles point at the seeded
 * chart; a migration points them at the imported control accounts first, or
 * the load stops (APE-CXC-OTRA-CUENTA, APE-CXP-OTRA-CUENTA) instead of
 * writing its invoices and bills. Returns why it could not, or null.
 */
async function pointControlRoles(app: App, entityId: string): Promise<string | null> {
  for (const [role, code] of [['cxc', '105-001'], ['cxp', '201-001']] as const) {
    const r = await app.conexion.query(
      `UPDATE account_roles
          SET account_id = (SELECT id FROM accounts WHERE entity_id = $1 AND code = $2)
        WHERE entity_id = $1 AND role = $3 AND qualifier IS NULL`,
      [entityId, code, role]
    );
    if (r.rowCount !== 1) return `the scenario has no default ${role} role to point at ${code}`;
  }
  return null;
}

/** Deudor positivo. Es el único eje en el que un árbol contable se suma. */
const ejeDelMayor = (natur: 'D' | 'A'): number => (natur === 'D' ? 1 : -1);

/**
 * Lo que NUESTRA balanza publica, sacado del XML con un regex.
 *
 * A propósito no se usa `readBalanzaComprobacion`: es código de este mismo
 * tramo, y un juez que comparte piezas con el juzgado no es un juez.
 */
function importesPublicados(
  xml: string,
  columna: 'SaldoIni' | 'Debe' | 'Haber' | 'SaldoFin'
): Map<string, Decimal> {
  const encontrados = new Map<string, Decimal>();
  const patron = new RegExp(`NumCta="([^"]+)"[^>]*?${columna}="([^"]+)"`, 'g');
  for (const m of xml.matchAll(patron)) {
    const num = m[1];
    const importe = m[2];
    if (num !== undefined && importe !== undefined) encontrados.set(num, new Decimal(importe));
  }
  return encontrados;
}

/**
 * The published figure of ONE account, in the ledger axis. No subtree sum:
 * since #323 `generarBalanza` declares each ledger account with its
 * subaccounts inside, as the Anexo 24 does, so the source file and ours are
 * compared figure to figure. «171 Depreciación» (credit) under «100 Activo»
 * (debit) must come out netted — 232 000, not 292 000 — and that is now the
 * roll-up's job, judged here from the outside.
 */
function publicadoEnElEje(
  num: string,
  natur: 'D' | 'A',
  publicado: ReadonlyMap<string, Decimal>
): Decimal {
  return (publicado.get(num) ?? new Decimal(0)).times(ejeDelMayor(natur));
}

// ------------------------------------------------------------
// E1.2 · THE RECEIVED PPD CIRCUIT (ING-1 · #318, MNE-001-117)
//
// The CFDI is the repository's synthetic fixture: a PPD invoice from the
// vendor below to XAXX010101000, subtotal 8000, VAT 1280, total 9280. It is
// read from disk rather than imported: tsconfig excludes tests/, and the file
// is data.
// ------------------------------------------------------------

const PPD_FIXTURE = path.join(RAIZ, 'tests', 'fixtures', 'cfdi', 'factura-consultoria-2001.xml');
const PPD_FIXTURE_UUID = 'F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80';
const PPD_VENDOR_RFC = 'SIN060101AB1';

/**
 * The vendor's REP (a type P CFDI, payments complement 2.0) paying `cfdiUuid` in full: a twin
 * of tests/integration/helpers/rep-xml.ts, kept here for the same tsconfig
 * reason as the tenant fixture.
 */
function vendorRepXml(cfdiUuid: string, repUuid: string, paidOn: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4"
  xmlns:pago20="http://www.sat.gob.mx/Pagos20" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital"
  Version="4.0" TipoDeComprobante="P" Moneda="XXX" Total="0" SubTotal="0"
  Fecha="${paidOn}" LugarExpedicion="64000" Exportacion="01">
  <cfdi:Emisor Rfc="${PPD_VENDOR_RFC}" Nombre="Servicios Integrales SA" RegimenFiscal="601"/>
  <cfdi:Receptor Rfc="${RFC_DEL_ESCENARIO}" Nombre="Cliente" UsoCFDI="CP01"
    DomicilioFiscalReceptor="64000" RegimenFiscalReceptor="601"/>
  <cfdi:Conceptos>
    <cfdi:Concepto ClaveProdServ="84111506" Cantidad="1" ClaveUnidad="ACT"
      Descripcion="Pago" ValorUnitario="0" Importe="0" ObjetoImp="01"/>
  </cfdi:Conceptos>
  <cfdi:Complemento>
    <pago20:Pagos Version="2.0">
      <pago20:Pago FechaPago="${paidOn}" FormaDePagoP="03" MonedaP="MXN" Monto="9280.00" NumOperacion="OP-1">
        <pago20:DoctoRelacionado IdDocumento="${cfdiUuid}" MonedaDR="MXN" NumParcialidad="1"
          ImpSaldoAnt="9280.00" ImpPagado="9280.00" ImpSaldoInsoluto="0" ObjetoImpDR="02">
          <pago20:ImpuestosDR><pago20:TrasladosDR>
            <pago20:TrasladoDR BaseDR="8000.00" ImpuestoDR="002"
              TipoFactorDR="Tasa" TasaOCuotaDR="0.160000" ImporteDR="1280.00"/>
          </pago20:TrasladosDR></pago20:ImpuestosDR>
        </pago20:DoctoRelacionado>
      </pago20:Pago>
    </pago20:Pagos>
    <tfd:TimbreFiscalDigital Version="1.1" UUID="${repUuid}"
      FechaTimbrado="${paidOn}" SelloCFD="x" NoCertificadoSAT="1" SelloSAT="y"/>
  </cfdi:Complemento>
</cfdi:Comprobante>`;
}

/** Every account of the entity with a non-zero balance over the year, by code, debit positive. */
async function ledgerByCode(app: App, tenant: Inquilino): Promise<Record<string, string>> {
  const { rows } = await app.conexion.query<{ code: string; s: string }>(
    `SELECT a.code, SUM(ab.debit_total - ab.credit_total)::numeric(18,2)::text AS s
       FROM account_balances ab
       JOIN accounts a ON a.id = ab.account_id AND a.entity_id = ab.entity_id
      WHERE ab.entity_id = $1
      GROUP BY a.code
     HAVING SUM(ab.debit_total - ab.credit_total) <> 0
      ORDER BY a.code`,
    [tenant.entityId]
  );
  return Object.fromEntries(rows.map((r) => [r.code, r.s]));
}

const showLedger = (l: Record<string, string>): string =>
  Object.keys(l).length === 0
    ? '(vacío)'
    : Object.keys(l).sort().map((c) => `${c} ${l[c]}`).join(', ');

// ------------------------------------------------------------
// E2.1 · WHAT REACHES POSTGRES DURING ONE REQUEST (#215)
//
// The two E2.1 startup criteria used to look for a WORD in src/index.ts. The
// tenant one went red if the /v1 mount moved to another file with the defence
// intact, and stayed green if the word survived in an import with the mount
// gone. What matters is what a request does to the database, so that is what
// is recorded: every statement any pg client sends, and the tenant Postgres
// itself reports for that connection at that moment.
//
// The tenant is asked of Postgres (`current_setting`) on the same client, in
// the same synchronous call that queues the statement: the probe goes into
// the client's queue and the statement right behind it, and pg runs its queue
// in order, so nothing can run between the two and the caller's own order is
// untouched. Submittables (cursors, streams) are probed the same way. An
// instrument that trusted connection.ts's own bookkeeping would inherit its
// bugs. Transaction control and the set_config that opens the context are not
// data access and are not recorded.
//
// Only statements issued from inside a request count. The scenario process
// has other work in flight — an earlier test's asynchronous SAT validation
// updated xml_documents in the middle of the first measurement — so each
// request is served inside its own AsyncLocalStorage, which follows it through
// every middleware, handler and `finish` listener and through nothing else.
// A request is over when the pool has no client checked out, not after a
// fixed sleep; a statement a request still sends after that lands in
// `lateStatements`, which the criterion reads, so it is never silently lost.
// ------------------------------------------------------------

interface ObservedStatement {
  text: string;
  /** The tenant the connection carried, or null when it carried none (or the probe failed). */
  tenant: string | null;
}

interface Recorder {
  statements: ObservedStatement[];
  probes: Array<Promise<void>>;
  closed: boolean;
}

const insideRequest = new AsyncLocalStorage<Recorder>();
const lateStatements: ObservedStatement[] = [];
let recorderInstalled = false;

const TENANT_PROBE = "SELECT current_setting('app.current_tenant', true) AS tenant";
const CONTROL_STATEMENT = /^\s*(BEGIN|COMMIT|ROLLBACK|SELECT set_config\()/i;

/** Wraps pg.Client#query once; outside a request it only passes through. */
async function installRecorder(): Promise<void> {
  if (recorderInstalled) return;
  const { default: pg } = await import('pg');
  type Query = (this: unknown, ...args: unknown[]) => unknown;
  const proto = pg.Client.prototype as unknown as { query: Query };
  const original = proto.query;
  proto.query = function (this: unknown, ...args: unknown[]): unknown {
    const recorder = insideRequest.getStore();
    const first = args[0] as string | { text?: unknown } | undefined;
    const text = typeof first === 'string' ? first : typeof first?.text === 'string' ? first.text : undefined;
    if (recorder === undefined || text === undefined || text === TENANT_PROBE || CONTROL_STATEMENT.test(text)) {
      return original.apply(this, args);
    }
    const shown = text.replace(/\s+/g, ' ').trim().slice(0, 80);
    const sink = recorder.closed ? lateStatements : recorder.statements;
    const probe = (original.call(this, TENANT_PROBE) as Promise<{ rows: Array<{ tenant: string | null }> }>).then(
      (r) => r.rows[0]?.tenant || null,
      () => null
    );
    recorder.probes.push(probe.then((tenant) => void sink.push({ text: shown, tenant })));
    return original.apply(this, args);
  };
  recorderInstalled = true;
}

/** Waits until every probe settled and the pool has had no client out for two polls in a row. */
async function settle(recorder: Recorder, pool: import('pg').Pool, deadlineMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  let quiet = 0;
  while (Date.now() < deadline) {
    const seen = recorder.probes.length;
    await Promise.all(recorder.probes);
    const idle = pool.totalCount === pool.idleCount && pool.waitingCount === 0;
    quiet = idle && seen === recorder.probes.length ? quiet + 1 : 0;
    if (quiet >= 2) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

/** A /v1 request against the API that bootstrap() built, over a real socket. */
async function requestV1(
  built: import('express').Express,
  pool: import('pg').Pool,
  route: string,
  token: string
): Promise<{ value: number; statements: ObservedStatement[]; settled: boolean }> {
  await installRecorder();
  const recorder: Recorder = { statements: [], probes: [], closed: false };
  const server = http.createServer((req, res) => {
    insideRequest.run(recorder, () => {
      built(req, res);
    });
  });
  server.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    await res.text();
    const settled = await settle(recorder, pool);
    recorder.closed = true;
    return { value: res.status, statements: recorder.statements, settled };
  } finally {
    recorder.closed = true;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** Runs src/index.ts as the entry point, the way production starts it. */
async function runEntryPoint(
  env: NodeJS.ProcessEnv,
  timeoutMs = 60_000
): Promise<{ code: number | null; output: string; started: boolean; timedOut: boolean }> {
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(RAIZ, 'src', 'index.ts')], {
    cwd: RAIZ,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let started = false;
  let timedOut = false;
  const onData = (chunk: Buffer): void => {
    output += chunk.toString('utf-8');
    // Started: stop it the way an orchestrator does, and demand a clean exit.
    if (!started && output.includes('"message":"server_started"')) {
      started = true;
      child.kill('SIGTERM');
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, timeoutMs);
  const code = await new Promise<number | null>((resolve) => child.once('close', (c) => resolve(c)));
  clearTimeout(timer);
  return { code, output, started, timedOut };
}

/** `tie-out check --scope statements`, in process: its exit code and its rows by tie. */
async function runStatementTies(
  app: App,
  tenant: Inquilino,
  since: string,
  until: string
): Promise<{ code: number; ties: Record<string, Record<string, string>> }> {
  const program = new Command('mnemosine');
  let code = -1;
  let out = '';
  app.tieOut.registerTieOutCommand(program, {
    palette: app.palette.palette(process.stderr),
    shutdown: (c) => {
      code = c;
    },
    reportError: () => undefined,
  });
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk: unknown) => {
    out += String(chunk);
    return true;
  };
  try {
    await program.parseAsync(
      ['tie-out', 'check', '--scope', 'statements', '--since', since, '--until', until,
        '--tenant', tenant.tenantId, '--entity', tenant.entityId, '--json'],
      { from: 'user' }
    );
  } finally {
    process.stdout.write = write;
  }
  const { rows } = JSON.parse(out || '{"rows":[]}') as { rows: Array<Record<string, string>> };
  return { code, ties: Object.fromEntries(rows.map((row) => [row.tie, row])) };
}

export const PRUEBAS_DE_CONDUCTA: PruebaDeConducta[] = [
  // ----------------------------------------------------------
  // E1b · Y LA COLUMNA NO PUEDE MENTIR
  //
  // `tenant_id` en una hija es un HECHO DERIVADO. Si una fila pudiera nacer
  // sin él, la política directa la escondería de su propio dueño para
  // siempre; si pudiera cambiarlo, la frontera de aislamiento se movería sin
  // que nada lo notara. Las dos mitades se prueban aquí.
  // ----------------------------------------------------------
  {
    id: 'child-tenant-is-derived-not-declared',
    paquete: 'E0.1',
    enunciado: 'Una línea nace con el inquilino de su asiento aunque nadie se lo diga, y no puede cambiarlo',
    mutantes: [
      {
        archivo: 'src/database/migrations/077_la_hija_que_pregunta_por_su_madre.sql',
        de: '  NEW.tenant_id := derivado;',
        a: '  NEW.tenant_id := NULL;',
        porque:
          'la hija deja de heredar el inquilino de su padre: nace sin él, y una fila sin inquilino queda ' +
          'invisible para su propio dueño en cuanto la política lo mire',
      },
    ],
    correr: async (app) => {
      const inq = await crearInquilino(app, 'E1b · derivada');
      const banco = inq.roles.banco;
      const ventas = inq.cuentas['4100'];
      if (!banco || !ventas) return falla('el catálogo base no se sembró');
      await asiento(app, inq, 8, 'E1b derivada', banco, ventas, '250.0000');

      const { rows } = await app.conexion.query<{ n: string; ajenas: string }>(
        `SELECT count(*)::text AS n,
                count(*) FILTER (WHERE l.tenant_id IS DISTINCT FROM $1)::text AS ajenas
           FROM journal_entry_lines l
           JOIN journal_entries e ON e.id = l.journal_entry_id
          WHERE e.entity_id = $2`,
        [inq.tenantId, inq.entityId]
      );
      const n = Number(rows[0]?.n ?? 0);
      const ajenas = Number(rows[0]?.ajenas ?? 0);
      if (n === 0) return falla('el asiento no dejó líneas: el escenario no probó nada');
      if (ajenas > 0) {
        return falla(`${ajenas} de ${n} líneas no heredaron el inquilino de su asiento`);
      }

      // Y LA SEGUNDA MITAD: LA COLUMNA NO SE PUEDE MOVER — NI EN UN BORRADOR.
      //
      // La versión anterior de esta comprobación intentaba moverla en una
      // línea cualquiera y se conformaba con que LANZARA. Pasaba, pero por el
      // guardián equivocado: el de la 041 rechaza los UPDATE de una línea cuyo
      // asiento está POSTEADO, así que la prueba medía ESE candado y no la
      // derivación. Sobre un BORRADOR —que no pasa por la 041— la columna se
      // movía sin que nada lo notara. Lo encontró WIT-02.
      //
      // Ahora se prueba donde duele: un asiento en borrador, se intenta
      // moverlo, y se comprueba el VALOR resultante. No basta con que no
      // lance: el disparador impone el derivado en silencio, así que lo que
      // hay que afirmar es que la fila SIGUE siendo de su inquilino.
      const otro = crypto.randomUUID();
      const borrador = await app.posting.createJournalEntry(
        inq.entityId,
        fechaEnPeriodo(8),
        app.tipos.JournalEntryType.STANDARD,
        'E1b · borrador para el ataque',
        [
          { account_id: banco, debit_amount: '10.0000', credit_amount: null, description: 'b' },
          { account_id: ventas, debit_amount: null, credit_amount: '10.0000', description: 'b' },
        ],
        inq.userId,
        { autoPost: false }
      );

      await app.conexion.query(
        `UPDATE journal_entry_lines SET tenant_id = $1 WHERE journal_entry_id = $2`,
        [otro, borrador.id]
      );

      const { rows: tras } = await app.conexion.query<{ ajenas: string }>(
        `SELECT count(*) FILTER (WHERE tenant_id IS DISTINCT FROM $1)::text AS ajenas
           FROM journal_entry_lines WHERE journal_entry_id = $2`,
        [inq.tenantId, borrador.id]
      );
      if (Number(tras[0]?.ajenas ?? 0) > 0) {
        return falla(
          'una línea de BORRADOR cambió de inquilino con un UPDATE: la columna derivada diverge de su ' +
            'asiento justo donde el guardián de la 041 no llega'
        );
      }

      return ok(
        `${n} líneas heredaron su inquilino, y una de borrador resistió el intento de moverla`
      );
    },
  },

  // ----------------------------------------------------------
  // 1 · EL SIGNO DEL SALDO
  //
  // Invertir la resta de `ending_balance` en report-service sobrevivía a las
  // 3 500 unitarias: el banco de pruebas del módulo mockea `query` y una de
  // sus filas RECOMPONE la resta que la consulta declara, así que el mock
  // devolvía el número invertido y la aserción lo confirmaba. Aquí no hay
  // mock: se postea y se le pregunta a la balanza qué número publica.
  // ----------------------------------------------------------
  {
    id: 'trial-balance-sign-convention',
    paquete: 'E0.1',
    enunciado: 'La balanza publica el saldo con el signo del mayor, posteando y preguntando',
    mutantes: [
      {
        archivo: 'src/services/reporting/report-service.ts',
        de: 'COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)), 0) AS ending_balance',
        a: 'COALESCE(SUM(COALESCE(jel.credit_amount, 0) - COALESCE(jel.debit_amount, 0)), 0) AS ending_balance',
        porque:
          'la resta invertida: el mismo número con el signo cambiado. Una prueba que recompone ' +
          'la resta sobre un mock no lo ve; la balanza de un ejercicio real, sí',
      },
    ],
    correr: async (app) => {
      const inq = await crearInquilino(app, 'S4a · signo del saldo');
      const banco = inq.roles.banco;
      const ventas = inq.cuentas['4100'];
      const costo = inq.cuentas['5100'];
      if (!banco || !ventas || !costo) {
        return falla('el catálogo base no trajo banco / 4100 / 5100: el escenario no se pudo sembrar');
      }

      await asiento(app, inq, 8, 'Venta', banco, ventas, '10000.0000');
      await asiento(app, inq, 8, 'Costo de ventas', costo, banco, '4000.0000');
      await app.posting.drainAttestations(3000);

      // EL CAMINO REAL, el mismo que publican REST, la terminal y el agente.
      const balanza = await app.informes.getTrialBalance(inq.entityId);
      const porId = new Map(balanza.rows.map((r) => [r.account_id, r]));
      const saldo = (id: string): Decimal => new Decimal(porId.get(id)?.ending_balance ?? 'NaN');

      // Convención del mayor: DEUDOR POSITIVO. El ingreso es acreedor, o sea
      // negativo; el gasto y el banco, deudores. Un signo al revés aquí es
      // una utilidad publicada como pérdida.
      const esperado: [string, string, string][] = [
        ['banco', banco, '6000.0000'],
        ['4100 ingresos', ventas, '-10000.0000'],
        ['5100 gastos', costo, '4000.0000'],
      ];
      const desviados = esperado.filter(([, id, v]) => !saldo(id).equals(new Decimal(v)));
      if (desviados.length > 0) {
        return falla(
          'la balanza publica el saldo con otro signo o cifra que el mayor: ' +
            desviados
              .map(([n, id, v]) => `${n} da ${porId.get(id)?.ending_balance ?? '(ausente)'} y debe dar ${v}`)
              .join('; ') +
            '. Deudor POSITIVO es la convención de las tres superficies que publican esta cifra.'
        );
      }

      // Y la balanza tiene que cuadrar por sus dos columnas, no sólo por el neto.
      if (!balanza.totals.is_balanced ||
          !new Decimal(balanza.totals.total_debits).equals(new Decimal('14000.0000'))) {
        return falla(
          `la balanza no cuadra o no suma lo posteado: debe ${balanza.totals.total_debits}, ` +
            `haber ${balanza.totals.total_credits}, esperado 14000.0000 en ambas`
        );
      }
      return ok(
        'posteados 14 000 de movimiento, la balanza publica 4100 en -10000.0000 (acreedor), ' +
          '5100 en 4000.0000 y banco en 6000.0000, y cuadra por las dos columnas'
      );
    },
  },

  // ----------------------------------------------------------
  // 2 · EL BARRIDO DEL CIERRE
  //
  // Con abs() las dos contra-naturales quedaban al DOBLE en vez de en cero y
  // una utilidad de 3 000 se publicaba como pérdida de 2 000. El asiento
  // cuadraba —la línea puente cancelaba el exceso—, así que ninguna
  // verificación de cuadre lo veía. Sólo lo ve el residuo del ejercicio.
  // ----------------------------------------------------------
  {
    id: 'closed-year-nets-exactly-zero',
    paquete: 'E0.1',
    enunciado: 'Un ejercicio con contra-naturales queda EXACTAMENTE en cero tras cerrar, cerrándolo',
    mutantes: [
      {
        archivo: 'src/services/accounting/period-close.ts',
        de: 'const saldoResumen = new Decimal(barridoIngresos.total).plus(barridoGastos.total);',
        a: 'const saldoResumen = new Decimal(barridoIngresos.total).minus(barridoGastos.total);',
        porque:
          'el neto del ejercicio con el signo del gasto invertido. Es el mutante SILENCIOSO: ' +
          'ingresos y gastos igual quedan en cero, el asiento cuadra, y lo que cambia es la ' +
          'utilidad publicada y el residuo que queda en la 3900 — que verificarQueElEjercicioBarrio ' +
          'no mira porque sólo revisa revenue/expense',
      },
    ],
    correr: async (app) => {
      const inq = await crearInquilino(app, 'S4a · barrido del cierre');
      const necesarias = ['4100', '4400', '5100', '5200', '3900', '3300'];
      const faltan = necesarias.filter((c) => !inq.cuentas[c]);
      if (faltan.length > 0) {
        return falla(`el catálogo base no trae ${faltan.join(', ')}: sin contra-naturales no hay nada que medir`);
      }
      const banco = inq.roles.banco;
      if (!banco) return falla('el catálogo base no trajo la cuenta de banco');

      // Ventas 10 000, devolución sobre ventas 2 000 (4400: revenue de saldo
      // DEUDOR), costo 6 000, devolución sobre compras 1 000 (5200: expense de
      // saldo ACREEDOR). Utilidad real: (10 000 − 2 000) − (6 000 − 1 000) = 3 000.
      await asiento(app, inq, 12, 'Ventas', banco, inq.cuentas['4100'], '10000.0000');
      await asiento(app, inq, 12, 'Devolución sobre ventas', inq.cuentas['4400'], banco, '2000.0000');
      await asiento(app, inq, 12, 'Costo de ventas', inq.cuentas['5100'], banco, '6000.0000');
      await asiento(app, inq, 12, 'Devolución sobre compras', banco, inq.cuentas['5200'], '1000.0000');
      await app.posting.drainAttestations(3000);

      const diciembre = inq.periodos[12];
      try {
        await acceptSealOverUnsealedMonths(app, inq);
        await closeOverEarlierOpenPeriods(app, inq);
        await sealYearWithoutAttestations(app, inq);
        await app.cierre.softClosePeriod(diciembre, inq.entityId, inq.userId);
        await app.cierre.hardClosePeriod(diciembre, inq.entityId, inq.userId, 'cierre del ejercicio');
      } catch (e) {
        // Un cierre que se NIEGA es rojo, no «no se pudo medir»: el escenario
        // se montó, el camino corrió y no dejó el ejercicio cerrado.
        return falla(`el cierre duro se negó o reventó: ${(e as Error).message.slice(0, 220)}`);
      }
      await app.posting.drainAttestations(3000);

      const residuos: string[] = [];
      for (const codigo of ['4100', '4400', '5100', '5200', '3900']) {
        const s = await saldoDelEjercicio(app, inq, inq.cuentas[codigo]);
        if (!s.isZero()) residuos.push(`${codigo} conserva ${s.toFixed(4)}`);
      }
      if (residuos.length > 0) {
        return falla(
          `el barrido no dejó el ejercicio en cero: ${residuos.join('; ')}. ` +
            'Con abs() las contra-naturales quedaban AL DOBLE, que es este mismo síntoma.'
        );
      }

      // La cifra, no sólo el cero: 3 000 de utilidad es saldo ACREEDOR.
      const resultado = await saldoDelEjercicio(app, inq, inq.cuentas['3300']);
      if (!resultado.equals(new Decimal('-3000.0000'))) {
        return falla(
          `las cuentas de resultados barrieron pero la 3300 publica ${resultado.toFixed(4)} ` +
            'y el ejercicio ganó 3 000 (saldo acreedor: -3000.0000). Éste es el defecto que ' +
            'publicaba una utilidad de 3 000 como pérdida de 2 000.'
        );
      }
      return ok(
        'con dos contra-naturales (4400 deudora y 5200 acreedora) el cierre deja 4100/4400/5100/5200/3900 ' +
          'en cero exacto y la 3300 en -3000.0000, la utilidad real del ejercicio'
      );
    },
  },

  // ----------------------------------------------------------
  // 3 · LA FRONTERA DEL INQUILINO
  //
  // Corre como SUPERUSUARIO, con RLS inerte a propósito: lo que se demuestra
  // es la frontera del CÓDIGO. Si aguanta aquí, aguanta también con RLS
  // activa; al revés no. Es la misma decisión que tomó
  // tests/integration/frontera-entidad.int.spec.ts, y por la misma razón: RLS
  // acota por inquilino y sólo si el rol no la ignora, así que apoyarse en
  // ella deja sin probar el único filtro que siempre está.
  //
  // Se tocan LOS TRES brazos de predicadoDe —tabla por tenant_id, tabla por
  // entity_id bajo alcance de entidad, y la misma bajo alcance de inquilino—
  // porque un criterio que sólo ejercita uno bendice al mutante que abre los
  // otros dos. Es la lección del conteo, aplicada a una frontera.
  // ----------------------------------------------------------
  {
    id: 'cross-tenant-query-returns-nothing',
    paquete: 'E0.1',
    enunciado: 'Una consulta acotada al inquilino A no devuelve ni una fila de B, con dos inquilinos vivos',
    mutantes: [
      {
        archivo: 'src/database/scope.ts',
        de: "return { predicado: 'tenant_id = $2', valor: scope.tenantId };",
        a: "return { predicado: '$2::text IS NOT NULL', valor: scope.tenantId };",
        porque: 'el brazo por tenant_id: el filtro que liga el parámetro y no acota nada',
      },
      {
        archivo: 'src/database/scope.ts',
        de: "return { predicado: 'entity_id = $2', valor: scope.entityId };",
        a: "return { predicado: '$2::text IS NOT NULL', valor: scope.entityId };",
        porque: 'el brazo por entity_id bajo alcance de entidad, el que ya dejó anular una factura ajena',
      },
      {
        archivo: 'src/database/scope.ts',
        de: "predicado: 'entity_id IN (SELECT id FROM legal_entities WHERE tenant_id = $2)',",
        a: "predicado: 'entity_id IN (SELECT id FROM legal_entities WHERE $2::text IS NOT NULL)',",
        porque: 'el brazo de inquilino sobre tabla por entidad: la subconsulta que devuelve TODAS las entidades',
      },
    ],
    correr: async (app) => {
      const { findByIdInScope, entityScope, tenantScope, olvidarAlcances } = app.alcance;
      olvidarAlcances();
      const a = await crearInquilino(app, 'S4a · frontera A');
      const b = await crearInquilino(app, 'S4a · frontera B');

      const bancoB = b.roles.banco;
      const ventasB = b.cuentas['4100'];
      if (!bancoB || !ventasB) return falla('el catálogo base de B no se sembró');
      await asiento(app, b, 8, 'Venta de B', bancoB, ventasB, '7777.0000');
      await app.posting.drainAttestations(3000);

      const { rows: asientosDeB } = await app.conexion.query<{ id: string }>(
        'SELECT id FROM journal_entries WHERE entity_id = $1 ORDER BY created_at LIMIT 1',
        [b.entityId]
      );
      const asientoDeB = asientosDeB[0]?.id;
      if (!asientoDeB) return falla('B no dejó asiento que intentar alcanzar desde A');

      // Desde aquí, TODO se pregunta bajo el contexto de A.
      app.conexion.enterTenant(a.tenantId);

      const fugas: string[] = [];
      // Brazo 1: tabla acotada por tenant_id (users), alcance de inquilino.
      if (await findByIdInScope('users', b.userId, tenantScope(a.tenantId))) {
        fugas.push('users: A alcanza al usuario de B por alcance de inquilino');
      }
      // Brazo 2: tabla por entity_id, alcance de ENTIDAD.
      if (await findByIdInScope('journal_entries', asientoDeB, entityScope(a.tenantId, a.entityId))) {
        fugas.push('journal_entries: A alcanza el asiento de B por alcance de entidad');
      }
      // Brazo 3: la misma tabla, alcance de INQUILINO (subconsulta a legal_entities).
      if (await findByIdInScope('journal_entries', asientoDeB, tenantScope(a.tenantId))) {
        fugas.push('journal_entries: A alcanza el asiento de B por alcance de inquilino');
      }
      // Y el informe: la balanza de A no puede traer una cuenta de B.
      const balanzaDeA = await app.informes.getTrialBalance(a.entityId);
      const cuentasDeB = new Set(Object.values(b.cuentas));
      const intrusas = balanzaDeA.rows.filter((r) => cuentasDeB.has(r.account_id));
      if (intrusas.length > 0) {
        fugas.push(`la balanza de A trae ${intrusas.length} cuenta(s) de B`);
      }
      const movimiento = balanzaDeA.rows.some(
        (r) => !new Decimal(r.debit_total).isZero() || !new Decimal(r.credit_total).isZero()
      );
      if (movimiento) fugas.push('la balanza de A trae movimiento, y A no posteó nada');

      if (fugas.length > 0) {
        return falla(
          `${fugas.length} fuga(s) de inquilino: ${fugas.join('; ')}. ` +
            'Corre como superusuario, con RLS inerte: lo que falla aquí es el filtro del CÓDIGO, ' +
            'que es el único que está siempre.'
        );
      }
      return ok(
        'con dos inquilinos vivos y 7 777.00 posteados sólo en B, los tres brazos de alcance ' +
          '(tenant_id, entity_id por entidad y por inquilino) y la balanza de A devuelven cero filas de B'
      );
    },
  },

  // ----------------------------------------------------------
  // 4 · EL INFORME FIRMADO QUE CAMBIA AL ARCHIVAR UNA CUENTA (T13)
  //
  // La balanza y el estado de resultados filtraban `a.is_active = true`; el
  // balance general no. Y archivar sólo exige saldo de por vida cero, que es
  // EXACTAMENTE lo que tiene una cuenta de resultados barrida por el cierre:
  // `account archive 4100` pasaba sin `--force` y el estado de resultados de
  // un ejercicio ya cerrado y FIRMADO pasaba de Revenue 10 000 a 0.0000 —de
  // 6 000 de utilidad a 4 000 de pérdida— mientras el balance general al
  // 31-dic seguía cuadrando. Ningún control avisaba.
  //
  // Ninguna prueba unitaria podía verlo: las dos que tocaban `is_active`
  // MOCKEABAN `query` y afirmaban el texto del SQL —una exigía el filtro y la
  // otra exigía su ausencia—, así que la asimetría estaba en verde por
  // partida doble. Aquí se postea, se cierra, se archiva por el camino real y
  // se comparan las DOS cifras.
  // ----------------------------------------------------------
  {
    id: 'informe-firmado-al-archivar',
    paquete: 'E0.1',
    enunciado:
      'El estado de resultados de un ejercicio cerrado no cambia porque se archive la cuenta después, archivándola',
    mutantes: [
      {
        archivo: 'src/services/reporting/report-service.ts',
        de: "WHERE a.entity_id = $1\n      AND a.account_type IN ('revenue', 'expense')",
        a: "WHERE a.entity_id = $1 AND a.is_active = true\n      AND a.account_type IN ('revenue', 'expense')",
        porque:
          'el defecto original, tal cual: el filtro por is_active en el estado de resultados. Su ' +
          'HAVING ya deja fuera la cuenta sin actividad, así que este filtro sólo puede borrar ' +
          'una que SÍ se movió — y borra el ingreso de un ejercicio ya firmado',
      },
      {
        archivo: 'src/services/reporting/criterio-archivadas.ts',
        de: ' OR EXISTS (SELECT 1 FROM journal_entry_lines arch_jel',
        a: ' AND EXISTS (SELECT 1 FROM journal_entry_lines arch_jel',
        porque:
          'el rescate convertido en filtro. Mata las DOS propiedades de la balanza a la vez: la ' +
          'cuenta archivada con movimiento desaparece (is_active=false anula el AND) y la cuenta ' +
          'activa sin movimiento también (no hay EXISTS que la respalde)',
      },
    ],
    correr: async (app) => {
      const inq = await crearInquilino(app, 'T13 · informe firmado');
      const banco = inq.roles.banco;
      const ventas = inq.cuentas['4100'];
      const costo = inq.cuentas['5100'];
      const ocioso = inq.cuentas['1120'];
      if (!banco || !ventas || !costo || !ocioso) {
        return falla('el catálogo base no trajo banco / 4100 / 5100 / 1120: el escenario no se pudo sembrar');
      }

      await asiento(app, inq, 8, 'Venta del ejercicio', banco, ventas, '10000.0000');
      await asiento(app, inq, 8, 'Costo de ventas', costo, banco, '4000.0000');
      await app.posting.drainAttestations(3000);

      const RANGO = { startDate: '2026-01-01', endDate: '2026-12-31' };
      try {
        await acceptSealOverUnsealedMonths(app, inq);
        await closeOverEarlierOpenPeriods(app, inq);
        await sealYearWithoutAttestations(app, inq);
        await app.cierre.softClosePeriod(inq.periodos[12], inq.entityId, inq.userId);
        await app.cierre.hardClosePeriod(inq.periodos[12], inq.entityId, inq.userId, 'cierre del ejercicio');
      } catch (e) {
        return falla(`el cierre duro se negó o reventó: ${(e as Error).message.slice(0, 220)}`);
      }
      await app.posting.drainAttestations(3000);

      // EL PAPEL FIRMADO. Se guarda antes de tocar el catálogo.
      const antes = await app.informes.getIncomeStatement(inq.entityId, RANGO);
      if (antes.revenue.total !== '10000.0000' || antes.net_income !== '6000.0000') {
        return falla(
          `el escenario no llegó a producir el estado firmado: Revenue ${antes.revenue.total} ` +
            `y Net income ${antes.net_income}, esperados 10000.0000 y 6000.0000`
        );
      }

      // EL ACTO RUTINARIO DE CATÁLOGO, por el camino real y SIN --force: una
      // cuenta de resultados barrida por el cierre tiene saldo de por vida
      // cero, así que el guardián la deja pasar. Es correcto que la deje: lo
      // que no puede es que eso reescriba un informe ya emitido.
      try {
        await app.cuentas.deactivateAccount(inq.entityId, ventas, inq.userId, {
          allowWithHistory: true,
          enforceZeroBalance: true,
          reason: 'se retira la línea del catálogo al cierre del ejercicio',
        });
      } catch (e) {
        return falla(
          `archivar la 4100 se negó: ${(e as Error).message.slice(0, 200)}. El escenario mide qué ` +
            'pasa DESPUÉS de archivar; si archivar deja de ser posible, esto hay que reescribirlo.'
        );
      }

      const despues = await app.informes.getIncomeStatement(inq.entityId, RANGO);
      if (despues.revenue.total !== antes.revenue.total || despues.net_income !== antes.net_income) {
        return falla(
          'archivar la 4100 reescribió un estado de resultados ya emitido: Revenue ' +
            `${antes.revenue.total} → ${despues.revenue.total} y Net income ${antes.net_income} → ` +
            `${despues.net_income}. Un papel firmado no cambia porque alguien ordene el catálogo.`
        );
      }

      // Y LA BALANZA DEL MISMO EJERCICIO, que es donde se ve la otra mitad:
      // la archivada CON movimiento sigue, y la activa SIN movimiento también.
      const balanza = await app.informes.getTrialBalance(inq.entityId, {
        sinceDate: RANGO.startDate,
        untilDate: RANGO.endDate,
      });
      const codigos = new Set(balanza.rows.map((r) => r.account_code));
      if (!codigos.has('4100')) {
        return falla(
          'la 4100 desapareció de la balanza del ejercicio en el que se movió: archivar dejó de ' +
            'ser un acto de catálogo y pasó a borrar 10 000 del debe y del haber'
        );
      }
      if (!codigos.has('1120')) {
        return falla(
          'la balanza dejó de conservar las cuentas ACTIVAS sin movimiento (1120): esconde ' +
            'justamente las cuentas que alguien olvidó usar'
        );
      }
      if (!balanza.totals.is_balanced) {
        return falla(
          `la balanza del ejercicio dejó de cuadrar: debe ${balanza.totals.total_debits}, ` +
            `haber ${balanza.totals.total_credits}`
        );
      }

      return ok(
        'con el ejercicio cerrado y la 4100 archivada después, el estado de resultados sigue en ' +
          'Revenue 10000.0000 / Net income 6000.0000, la balanza conserva la 4100 (archivada, con ' +
          'movimiento) y la 1120 (activa, sin movimiento), y cuadra'
      );
    },
  },
  // ----------------------------------------------------------
  // 4 · LA BALANZA VIEJA Y LA NUESTRA, IGUALES AL PESO
  //
  // Es el criterio de aceptación de O1 (#114) escrito como ejecución, y el
  // JUEZ ES INDEPENDIENTE a propósito: el importe esperado sale de la tabla
  // de aquí abajo, el árbol sale de la misma tabla, y lo que publicamos se
  // saca del XML con un regex. Ni una pieza del tramo participa en el
  // veredicto —ni `readBalanzaComprobacion`, ni `compareToSource`—, así que
  // el cotejo del tramo no puede declararse a sí mismo en paz.
  //
  // Las 172 unitarias de O1 mockean `query`, así que no ven lo que sólo
  // decide la base: el CHECK de cuadre, el disparador de `account_level`, el
  // periodo fiscal y, sobre todo, QUÉ NÚMERO PUBLICA `generarBalanza` sobre
  // el mayor que quedó escrito. Aquí se postea y se le pregunta.
  //
  // Y se pregunta DOS VECES. El SaldoFin de enero dice que la apertura entró;
  // el SaldoIni de febrero dice que se convirtió en saldo y no se quedó en
  // movimiento de un mes. Una migración que sólo cumple la primera pasa el
  // corte del primer mes y miente en todos los demás.
  // ----------------------------------------------------------
  {
    id: 'opening-balance-matches-source',
    // El paquete es el de la arquitectura, no el del tramo: la conducta vive
    // toda en E0.1 (la red de pruebas). El tramo que la paga —O1, issue
    // #114— se nombra en la cabecera de arriba, igual que J0.1 se nombra en
    // el suyo dentro de E1.1.
    paquete: 'E0.1',
    enunciado:
      'La balanza del sistema viejo y la nuestra, iguales al peso: se carga el XML del SAT y se le pregunta al mayor',
    mutantes: [
      {
        archivo: 'src/services/accounting/opening-balance.ts',
        de: 'const residuo = saldoDelMayor(f.saldoFin, natur).minus(declaradoPorLasHijas ?? new Decimal(0));',
        a: 'const residuo = saldoDelMayor(f.saldoFin, natur);',
        porque:
          'el dinero contado dos veces: el Anexo 24 declara el mayor INCLUYENDO sus subcuentas, así ' +
          'que postear lo declarado en vez del residuo duplica cada nivel del árbol. Suma bien las ' +
          'hojas y miente en los padres, que es exactamente lo que un cotejo por totales no ve',
      },
      {
        archivo: 'src/services/accounting/opening-balance.ts',
        de: 'const siguiente = m === 12 ? { a: a + 1, m: 1 } : { a, m: m + 1 };',
        a: 'const siguiente = { a, m };',
        porque:
          'the cutoff read one month early: the load looks for a fiscal year that starts on the ' +
          'first day of the cutoff month, finds none, and nothing is posted (MNE-001-1216 dates the ' +
          'opening on the cutoff day itself, in the previous year it seals)',
      },
      {
        archivo: 'src/services/accounting/opening-balance.ts',
        de: `    debit: positivo ? enElMayor.toFixed(4) : null,
    credit: positivo ? null : enElMayor.negated().toFixed(4),`,
        a: `    debit: positivo ? null : enElMayor.negated().toFixed(4),
    credit: positivo ? enElMayor.toFixed(4) : null,`,
        porque:
          'cargo y abono intercambiados. El asiento sigue cuadrando —todo se invierte a la vez— y ' +
          'el mayor lo acepta: sólo la balanza publicada delata que el activo quedó de abono',
      },
      {
        archivo: 'src/services/accounting/sat-chart-import.ts',
        de: "const normalBalance: NormalBalance = r.natur === 'D' ? 'debit' : 'credit';",
        a: "const normalBalance: NormalBalance = r.natur === 'A' ? 'debit' : 'credit';",
        porque:
          'la naturaleza que el archivo declara, leída al revés. La capa 1 es la que le dice al ' +
          'mayor de qué signo es cada cuenta, y con ella invertida la balanza que publicamos sale ' +
          'con el signo cambiado en las diecisiete',
      },
      {
        archivo: 'src/services/reporting/report-service.ts',
        de: 'if (acc) own.forEach((v, i) => (acc[i] = acc[i].plus(v)));',
        a: 'if (acc) own.forEach(() => undefined);',
        porque:
          'the roll-up stops adding the subaccounts: «100 Activo» goes back to its own zero while ' +
          'the source file declares 232 000 for it (#323)',
      },
    ],
    correr: async (app) => {
      const inq = await crearInquilino(app, 'O1 · apertura al peso');
      // El inquilino AMBIENTAL se fija aquí y no dentro de `crearInquilino`:
      // `enterTenant` es `AsyncLocalStorage.enterWith`, que manda en el
      // contexto donde se llama y en sus descendientes, NO en el de quien
      // esperó la promesa. Sin esta línea, `generarBalanza` —que acota por
      // `currentTenant()`— pregunta con el inquilino que dejó la prueba
      // anterior y no encuentra la entidad. Falla ruidosamente, que es lo
      // correcto, pero el rojo hablaría del arnés y no de la apertura.
      app.conexion.enterTenant(inq.tenantId);
      const ctx = { tenantId: inq.tenantId, entityId: inq.entityId };
      const razon = 'plan · conducta O1';

      // ── LA CAPA 1: el catálogo del despacho, con SUS códigos ──────────
      const catalogo = await app.catalogoSat.importSatChart(ctx, {
        entityId: inq.entityId,
        xml: xmlDelCatalogo(),
        userId: inq.userId,
        reason: razon,
      });
      if (!catalogo.escrito) {
        return falla(
          `el catálogo del despacho no entró, así que no hay dónde posar la apertura: ` +
            catalogo.omitidas.map((o) => `${o.code} (${o.motivo}): ${o.detalle}`).join('; ')
        );
      }
      if (catalogo.creadas.length !== CATALOGO_DE_APERTURA.length) {
        return falla(
          `entraron ${catalogo.creadas.length} cuentas de las ${CATALOGO_DE_APERTURA.length} que ` +
            `declara el archivo: la apertura se posaría sobre un catálogo con huecos`
        );
      }

      const roles = await pointControlRoles(app, inq.entityId);
      if (roles !== null) return falla(roles);

      // ── LA CAPA 2: la balanza al corte, con su auxiliar abierto ───────
      const carga = await app.apertura.importOpeningBalance(ctx, {
        entityId: inq.entityId,
        xml: xmlDeLaBalanza(),
        userId: inq.userId,
        documentos: AUXILIAR_DE_APERTURA,
        reason: razon,
      });
      if (!carga.escrito) {
        return falla(
          `la apertura no se escribió: ` +
            carga.findings.map((h) => `[${h.regla}] ${h.mensaje}`).slice(0, 4).join('; ')
        );
      }
      await app.posting.drainAttestations(3000);

      // ── EL COTEJO, calculado aquí y no pedido al tramo ────────────────
      const diferencias: string[] = [];
      for (const [mes, columna] of [
        [1, 'SaldoIni'],
        [1, 'SaldoFin'],
        [2, 'SaldoIni'],
      ] as const) {
        const periodo = inq.periodos[mes];
        if (periodo === undefined) return falla(`el escenario no sembró el periodo ${mes}`);
        const nuestra = await app.balanza.generarBalanza(inq.entityId, { periodo });
        const publicado = importesPublicados(nuestra.xml, columna);
        for (const c of CATALOGO_DE_APERTURA) {
          const esperado = new Decimal(c.saldo).times(ejeDelMayor(c.natur));
          const obtenido = publicadoEnElEje(c.num, c.natur, publicado);
          if (!obtenido.equals(esperado)) {
            diferencias.push(
              `${columna} de ${c.num} "${c.desc}": el archivo dice ${esperado.toFixed(2)} y ` +
                `publicamos ${obtenido.toFixed(2)} (${obtenido.minus(esperado).toFixed(2)})`
            );
          }
        }
      }

      // ── AND ON WHICH SIDE EACH PESO WENT IN ───────────────────────────
      // Since MNE-001-1216 the opening is the closing balance of a sealed
      // previous year: January declares it as SaldoIni and moves nothing, so
      // January's Debe and Haber must be zero. The side is asked of the
      // opening entry itself, straight from the ledger, per subtree.
      // `Debe − Haber` has no nature to invert: it IS the ledger axis, so a
      // global inversion of Natur that cancels out in the balances shows here.
      const primero = inq.periodos[1];
      if (primero === undefined) return falla('el escenario no sembró el primer periodo');
      const enero = await app.balanza.generarBalanza(inq.entityId, { periodo: primero });
      const debe = importesPublicados(enero.xml, 'Debe');
      const haber = importesPublicados(enero.xml, 'Haber');
      const { rows: moved } = await app.conexion.query<{ code: string; net: string }>(
        `WITH RECURSIVE up AS (
           SELECT a.id AS account_id, a.id AS ancestor_id
             FROM accounts a
            WHERE a.entity_id = $1
           UNION
           SELECT up.account_id, p.parent_id
             FROM up JOIN accounts p ON p.id = up.ancestor_id AND p.entity_id = $1
            WHERE p.parent_id IS NOT NULL
         )
         SELECT anc.code,
                SUM(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0))::text AS net
           FROM journal_entries e
           JOIN journal_entry_lines l ON l.journal_entry_id = e.id
           JOIN up ON up.account_id = l.account_id
           JOIN accounts anc ON anc.id = up.ancestor_id
          WHERE e.entity_id = $1 AND e.source_type = 'opening_balance' AND e.status = 'posted'
          GROUP BY anc.code`,
        [inq.entityId]
      );
      const net = new Map(moved.map((r) => [r.code, new Decimal(r.net)]));
      for (const c of CATALOGO_DE_APERTURA) {
        const esperado = new Decimal(c.saldo).times(ejeDelMayor(c.natur));
        const obtenido = net.get(c.num) ?? new Decimal(0);
        if (!obtenido.equals(esperado)) {
          diferencias.push(
            `Debe−Haber de ${c.num} "${c.desc}": el archivo declara ${esperado.toFixed(2)} y la ` +
              `apertura movió ${obtenido.toFixed(2)}`
          );
        }
        const januaryMoves = (debe.get(c.num) ?? new Decimal(0)).plus(haber.get(c.num) ?? new Decimal(0));
        if (!januaryMoves.isZero()) {
          diferencias.push(
            `${c.num} "${c.desc}": January moved ${januaryMoves.toFixed(2)}, and the opening is ` +
              `its SaldoIni, not a movement (MNE-001-1216)`
          );
        }
      }

      if (diferencias.length > 0) {
        return falla(
          `${diferencias.length} cuenta(s) no cuadran al peso contra el archivo de origen: ` +
            `${diferencias.slice(0, 6).join('; ')}. Las cifras están en el eje del mayor (deudor ` +
            `positivo) y el acumulado incluye el subárbol, porque el Anexo 24 declara el mayor ` +
            `con sus subcuentas dentro.`
        );
      }
      return ok(
        `${CATALOGO_DE_APERTURA.length} cuentas cargadas desde el XML del SAT y publicadas de ` +
          `vuelta: SaldoIni y SaldoFin del primer periodo, SaldoIni del segundo y el Debe−Haber de ` +
          `la propia apertura en el mayor, iguales AL PESO contra el archivo de origen, en los tres niveles ` +
          `del árbol y con la depreciación acumulada (acreedora) colgando de un padre deudor`
      );
    },
  },

  // ----------------------------------------------------------
  // O1c · THE OPEN PAYABLES OF A MIGRATION (MNE-001-023, #310)
  //
  // Layer 3 of O1 for the payable side, run end to end: the SAME migration as
  // the scenario above, and then the questions a firm asks on day one. Does
  // `ap reconcile` tie at 0 with nothing to explain? Does paying a migrated
  // bill move the ledger and the subledger like a native one? And does a
  // subledger that does not tie with the trial balance STOP the load, name
  // the account and what is missing, and post nothing?
  //
  // The judge is `apReconcile` and the tables, not the opening's own plan.
  // ----------------------------------------------------------
  {
    id: 'opening-payables-tie-and-stop',
    paquete: 'E0.1',
    enunciado:
      'Las facturas de proveedores abiertas entran con la apertura: ap reconcile en 0, un pago las salda como a una nativa, y un auxiliar que no cuadra detiene la carga sin postear',
    mutantes: [
      {
        archivo: 'src/services/accounting/opening-balance.ts',
        de: '    await writeOpeningBills(client, opts.entityId, opts.userId, entry.id, apBillPlan);\n',
        a: '',
        porque:
          'the gap of #310 as it was: the opening carries the 14 000 of vendors line by line and no ' +
          'bill stands behind them, so ap reconcile reports the whole balance as a difference',
      },
      {
        archivo: 'src/services/ap/opening-bills.ts',
        de: "'approved', $13, NOW()",
        a: "'draft', $13, NOW()",
        porque:
          'the bill is born outside the open statuses: the subledger leaves it out and a payment ' +
          'refuses it, while its liability is already in the ledger',
      },
      {
        archivo: 'src/services/ap/ap-controls.ts',
        de: "AND je.source_type = 'opening_balance'\n",
        a: "AND je.source_type = 'opening_balance_'\n",
        porque:
          'the opening is listed again as a manual entry on the control account: ap reconcile ties ' +
          'at 0 and still prints a manual entry and a residue of 14 000',
      },
      {
        archivo: 'src/services/accounting/opening-balance.ts',
        de: "direction: diferencia.isNegative() ? 'short' : 'over',\n            gap: diferencia.abs().toFixed(2),",
        a: "direction: 'over',\n            gap: diferencia.toFixed(2),",
        porque: 'the stop names a short payable subledger as «sobran -1000.00»: a surplus of a negative amount',
      },
    ],
    correr: async (app) => {
      const reason = 'plan · conducta O1c';
      /** A fresh tenant with the migrated chart and its control roles pointed. */
      const migrate = async (name: string) => {
        const tenant = await crearInquilino(app, name);
        app.conexion.enterTenant(tenant.tenantId);
        const ctx = { tenantId: tenant.tenantId, entityId: tenant.entityId };
        const chart = await app.catalogoSat.importSatChart(ctx, {
          entityId: tenant.entityId, xml: xmlDelCatalogo(), userId: tenant.userId, reason,
        });
        const roles = chart.escrito ? await pointControlRoles(app, tenant.entityId) : 'the migrated chart did not load';
        return { tenant, ctx, roles };
      };
      const countRows = async (sql: string, entityId: string) =>
        (await app.conexion.query<{ n: string }>(sql, [entityId])).rows[0]?.n;

      // ── IT TIES: the whole file, as the trial balance declares it ──────
      const a = await migrate('O1c · CxP abierta');
      if (a.roles !== null) return falla(a.roles);
      const load = await app.apertura.importOpeningBalance(a.ctx, {
        entityId: a.tenant.entityId, xml: xmlDeLaBalanza(), userId: a.tenant.userId,
        documentos: AUXILIAR_DE_APERTURA, reason,
      });
      if (!load.escrito) {
        return falla(`the opening did not load: ${load.findings.map((h) => `[${h.regla}] ${h.mensaje}`).slice(0, 3).join('; ')}`);
      }
      await app.posting.drainAttestations(3000);
      const afterLoad = await app.payables.apReconcile(a.tenant.entityId);
      if (afterLoad.mayor !== '14000.00' || afterLoad.diferencia !== '0.00' || afterLoad.partidas.length > 0) {
        return falla(
          `after the load ap reconcile reads ledger ${afterLoad.mayor}, subledger ${afterLoad.subdiario}, difference ` +
            `${afterLoad.diferencia} and ${afterLoad.partidas.length} item(s) to explain ` +
            `(${afterLoad.partidas.map((x) => `${x.tipo} ${x.importe}`).join(', ')}); expected 14000.00, 0.00 and none`
        );
      }

      // ── PAYING A MIGRATED BILL, by the real vendor-payment path ───────
      const { rows: bills } = await app.conexion.query<{ id: string; vendor_id: string }>(
        `SELECT id, vendor_id FROM bills
          WHERE entity_id = $1 AND vendor_invoice_number = 'F-77' AND journal_entry_id = $2`,
        [a.tenant.entityId, load.asiento?.id]
      );
      const f77 = bills[0];
      if (f77 === undefined) return falla('F-77 is not a bill hanging from the opening entry');
      const payment = await app.payments.recordVendorPayment(
        {
          entityId: a.tenant.entityId, counterpartyId: f77.vendor_id, paymentAmount: '9000.00',
          paymentDate: '2026-01-15', paymentMethod: 'spei',
          applications: [{ documentId: f77.id, amountApplied: '9000.00' }],
        },
        a.tenant.userId
      );
      const settled = payment.documentos[0];
      const afterPayment = await app.payables.apReconcile(a.tenant.entityId);
      if (settled?.estado !== 'paid' || afterPayment.mayor !== '5000.00' || afterPayment.diferencia !== '0.00') {
        return falla(
          `paying F-77 in full left it "${settled?.estado}", the ledger at ${afterPayment.mayor} and a ` +
            `difference of ${afterPayment.diferencia}; expected paid, 5000.00 and 0.00`
        );
      }

      // ── IT DOES NOT TIE: F-88 comes 1 000 short ─────────────────────────
      const b = await migrate('O1c · CxP que no cuadra');
      if (b.roles !== null) return falla(b.roles);
      const short = await app.apertura.importOpeningBalance(b.ctx, {
        entityId: b.tenant.entityId, xml: xmlDeLaBalanza(), userId: b.tenant.userId, reason,
        documentos: AUXILIAR_DE_APERTURA.map((d) => (d.documento === 'F-88' ? { ...d, importe: '4000.00' } : d)),
      });
      const stop = short.findings.find((h) => h.regla === 'APE-DETALLE-NO-CUADRA' && h.numCta === '201-001');
      // By key (#1373): the direction and the gap are parameters of the finding.
      const said = stop?.messageKey?.params;
      if (short.escrito || said?.direction !== 'short' || said.gap !== '1000.00') {
        return falla(
          `a payable subledger 1 000 short ${short.escrito ? 'WAS LOADED' : 'stopped'} and said: ` +
            `${stop?.mensaje ?? 'nothing about 201-001'}; expected a stop naming 201-001, short by 1000.00`
        );
      }
      const written = [
        await countRows('SELECT COUNT(*)::text AS n FROM journal_entries WHERE entity_id = $1', b.tenant.entityId),
        await countRows('SELECT COUNT(*)::text AS n FROM bills WHERE entity_id = $1', b.tenant.entityId),
      ];
      if (written.some((n) => n !== '0')) {
        return falla(`the stopped load still wrote ${written[0]} entrie(s) and ${written[1]} bill(s): no adjustment may be posted`);
      }
      return ok(
        'the two vendor documents came in as bills of the opening: ap reconcile 14000.00 against ' +
          '14000.00 with nothing to explain, F-77 paid in full leaves 5000.00 still tied at 0, and a ' +
          'subledger 1 000 short stopped the load naming 201-001 with nothing written'
      );
    },
  },

  // ----------------------------------------------------------
  // W1 · THE FIRM PORTFOLIO READS ONLY THE TOKEN'S ENTITIES (issue #117)
  //
  // GET /v1/portfolio is the only read of the API that spans entities, so it
  // is where the TEN leak would come back: a sibling company of the same
  // holding, or an entity of another tenant that a token can still name
  // (accessible_entities has no foreign key). Both are seeded here, with
  // drafts, questions and periods of their own (the sibling has an overdue one
  // and one that starts today), so a predicate that stops binding shows up as
  // a row, as a count or as somebody else's current period.
  //
  // It runs as superuser, with RLS inert on purpose, like
  // cross-tenant-query-returns-nothing above: the tenant arm is what RLS would
  // cover, and only the predicate inside the statement is always there.
  //
  // The scope derivation runs too. portfolioCallerOf receives a request that
  // carries `entityId`, an x-entity-id header and, on a second call, a query
  // selector, all naming the sibling; none may change the set. The route
  // itself is one line over these two functions, and its wiring is pinned by
  // tests/api/routes/portfolio.spec.ts and the openapi --check.
  //
  // The counts are judged against the CLI pending board, not against a copy
  // of the portfolio's own SQL: a judge that shares pieces with what it judges
  // is not a judge.
  //
  // The two date predicates need a period on the far side of the clock. A's
  // seeded periods sit in a fixed year, so once that year is over every one
  // of them has started and ended, and dropping either predicate changes
  // nothing. A therefore also gets an open, regular period dated against the
  // database clock, starting tomorrow: counting it as ended, or showing it as
  // current, is red on any date.
  // ----------------------------------------------------------
  {
    id: 'portfolio-rows-are-token-entities-within-tenant',
    paquete: 'E2.1',
    enunciado:
      'La cartera devuelve sólo las entidades del token dentro de su inquilino, y ninguna cabecera ni cadena de consulta la amplía',
    mutantes: [
      {
        archivo: 'src/services/portfolio/portfolio-service.ts',
        de: 'LEFT JOIN legal_entities e ON e.id = ANY($1::uuid[]) AND e.tenant_id = $2',
        a: 'LEFT JOIN legal_entities e ON e.id = ANY($1::uuid[]) AND $2::uuid IS NOT NULL',
        porque:
          'accessible_entities has no foreign key, so a token id from another tenant becomes a row wherever RLS is inert',
      },
      {
        archivo: 'src/services/portfolio/portfolio-service.ts',
        de: 'LEFT JOIN legal_entities e ON e.id = ANY($1::uuid[]) AND e.tenant_id = $2',
        a: 'LEFT JOIN legal_entities e ON $1::uuid[] IS NOT NULL AND e.tenant_id = $2',
        porque: 'the token set is dropped and every sibling in the holding appears (the TEN leak)',
      },
      {
        archivo: 'src/services/portfolio/portfolio-service.ts',
        de: "WHERE d.entity_id = e.id AND d.tenant_id = e.tenant_id AND d.status = 'pending_review'",
        a: "WHERE d.tenant_id = e.tenant_id AND d.status = 'pending_review'",
        porque: "each row would count its siblings' drafts",
      },
      {
        archivo: 'src/services/portfolio/portfolio-service.ts',
        de: "WHERE fp.entity_id = e.id AND fp.status = 'open'",
        a: "WHERE fp.entity_id IS NOT NULL AND fp.status = 'open'",
        porque: 'overdue periods of every entity in the database would inflate the row',
      },
      {
        archivo: 'src/services/portfolio/portfolio-service.ts',
        de: "WHERE p.entity_id = e.id AND p.period_type = 'regular'",
        a: "WHERE p.entity_id IS NOT NULL AND p.period_type = 'regular'",
        porque:
          "another entity's period, possibly of another tenant, would be shown as the row's current period",
      },
      {
        archivo: 'src/services/portfolio/portfolio-service.ts',
        de: 'AND fp.end_date < t.as_of',
        a: '',
        porque: 'a period that has not ended yet would be counted as an ended period still open',
      },
      {
        archivo: 'src/services/portfolio/portfolio-service.ts',
        de: 'AND p.start_date <= t.as_of',
        a: '',
        porque: 'a period that starts tomorrow would be shown as the current one',
      },
      {
        archivo: 'src/services/portfolio/portfolio-service.ts',
        de: '  const requested = request.user.entities;',
        a: '  const requested = request.entityId ? [...request.user.entities, request.entityId] : request.user.entities;',
        porque: 'a header written by the client would widen the portfolio',
      },
      {
        archivo: 'src/services/portfolio/portfolio-service.ts',
        de: '  if (Object.keys(request.query ?? {}).length > 0) {',
        a: '  if (false) {',
        porque:
          'a query-string selector would be silently accepted, the first step toward letting it choose the set',
      },
    ],
    correr: async (app) => {
      const { query, enterTenant } = app.conexion;
      const a = await crearInquilino(app, 'W1 · portfolio A');
      const b = await crearInquilino(app, 'W1 · portfolio B');

      const seedDrafts = async (tenantId: string, entityId: string, count: number): Promise<void> => {
        for (let i = 0; i < count; i++) {
          await query(
            `INSERT INTO ai_drafts (id, tenant_id, entity_id, draft_type, status, payload,
               ai_confidence, ai_reasoning, ai_model)
             VALUES ($1, $2, $3, 'journal_entry', 'pending_review', '{"lines":[]}'::jsonb,
               0.90, 'W1 portfolio scenario', 'plan-conduct')`,
            [crypto.randomUUID(), tenantId, entityId]
          );
        }
      };
      const seedQuestions = async (tenantId: string, entityId: string, count: number): Promise<void> => {
        for (let i = 0; i < count; i++) {
          await query(
            `INSERT INTO ai_questions (id, tenant_id, entity_id, status, question)
             VALUES ($1, $2, $3, 'pending', 'W1 portfolio scenario question')`,
            [crypto.randomUUID(), tenantId, entityId]
          );
        }
      };
      // Each tenant's rows are written under that tenant's context, so the
      // scenario would also seed with RLS enforced. `enterTenant` is
      // AsyncLocalStorage.enterWith: the call inside `crearInquilino` does not
      // reach this frame, hence the explicit calls.
      enterTenant(b.tenantId);
      await seedDrafts(b.tenantId, b.entityId, 4);
      await seedQuestions(b.tenantId, b.entityId, 2);

      enterTenant(a.tenantId);
      const sibling = await createSiblingEntity(app, a, 'W1 · portfolio sibling');
      await seedDrafts(a.tenantId, a.entityId, 1);
      await seedQuestions(a.tenantId, a.entityId, 1);
      await seedDrafts(a.tenantId, sibling.entityId, 3);
      await seedQuestions(a.tenantId, sibling.entityId, 2);

      // An overdue period of A that is soft_close, not open: the board does not
      // count it, and neither may ended_open_periods.
      const oldYear = crypto.randomUUID();
      await query(
        `INSERT INTO fiscal_years (id, entity_id, year_number, start_date, end_date, is_calendar_year, status)
         VALUES ($1, $2, 2020, '2020-01-01', '2020-12-31', true, 'open')`,
        [oldYear, a.entityId]
      );
      await query(
        `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name,
           start_date, end_date, status)
         VALUES ($1, $2, $3, 1, 'Periodo 1/2020', '2020-01-01', '2020-01-31', 'soft_close')`,
        [crypto.randomUUID(), oldYear, a.entityId]
      );

      // A's current period must start strictly before the sibling's, which
      // starts today: a period lookup that stops correlating on the entity
      // then hands A the sibling's period (or another period starting today)
      // by date, never A's own by tie order. A's seeded periods begin on the
      // first of each month of a fixed year, so on such a day one of them
      // starts today; it is moved to tomorrow, where it has not started yet.
      // On every other day this touches no row.
      await query(
        `UPDATE fiscal_periods SET start_date = start_date + 1
          WHERE entity_id = $1 AND start_date = CURRENT_DATE`,
        [a.entityId]
      );

      // A period of A that has neither started nor ended on any date the
      // scenario runs: open, regular, CURRENT_DATE + 1 to CURRENT_DATE + 30
      // (the way createSiblingEntity dates the sibling's). The fixed-year
      // periods above stop exercising both date predicates once their year is
      // over; this one keeps both honest. Number 13 of A's seeded year, so the
      // year's UNIQUE(fiscal_year_id, period_number) holds; its dates need not
      // fall inside that year for anything this scenario reads.
      await query(
        `INSERT INTO fiscal_periods (id, fiscal_year_id, entity_id, period_number, period_name,
           start_date, end_date, status, period_type)
         VALUES ($1, $2, $3, 13, 'W1 portfolio A next period', CURRENT_DATE + 1, CURRENT_DATE + 30,
                 'open', 'regular')`,
        [crypto.randomUUID(), a.fiscalYearId, a.entityId]
      );

      // The judge of current_period: A's own rows, read raw and picked in
      // TypeScript, so it shares no lookup with the portfolio's statement.
      const { rows: clock } = await query<{ today: string }>(
        `SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS today`
      );
      const today = clock[0]?.today ?? '';
      const { rows: periodsOfA } = await query<{
        id: string;
        name: string;
        status: string;
        period_type: string;
        start_date: string;
        end_date: string;
      }>(
        `SELECT id, period_name AS name, status, period_type,
                to_char(start_date, 'YYYY-MM-DD') AS start_date, to_char(end_date, 'YYYY-MM-DD') AS end_date
           FROM fiscal_periods WHERE entity_id = $1`,
        [a.entityId]
      );
      const expectedPeriod =
        periodsOfA
          .filter((p) => p.period_type === 'regular' && p.start_date <= today)
          .sort((x, y) => (x.start_date < y.start_date ? 1 : x.start_date > y.start_date ? -1 : 0))
          .map(({ id, name, status, start_date, end_date }) => ({ id, name, status, start_date, end_date }))[0] ??
        null;

      // Everything below is still asked under A's tenant context.
      const tables = ['policy_decisions', 'ai_drafts', 'ai_questions', 'fiscal_periods'] as const;
      const rowCounts = async (): Promise<number[]> => {
        const counts: number[] = [];
        for (const t of tables) {
          const { rows } = await query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`);
          counts.push(rows[0]?.n ?? -1);
        }
        return counts;
      };

      // A request shaped like Express's, with every client-written channel
      // naming the sibling. Built as a variable so the extra fields are not an
      // excess-property error: the point is that they are there and ignored.
      const request = {
        user: { tenant_id: a.tenantId, entities: [a.entityId, b.entityId, 'not-a-uuid'] },
        entityId: sibling.entityId,
        headers: { 'x-entity-id': sibling.entityId },
        params: { entity_id: sibling.entityId },
        body: { entity_id: sibling.entityId },
        query: {},
      };

      const before = await rowCounts();
      const caller = app.portfolio.portfolioCallerOf(request);
      const result = await app.portfolio.listPortfolio(caller);
      const after = await rowCounts();

      const findings: string[] = [];
      const ids = result.rows.map((r) => r.entity_id);
      if (result.rows.length !== 1 || ids[0] !== a.entityId) {
        findings.push(
          `la cartera devolvió ${result.rows.length} fila(s) (${ids.join(', ') || 'ninguna'}) y debía ` +
            `devolver sólo la entidad A`
        );
      }
      const raw = JSON.stringify(result);
      for (const [label, needle] of [
        ['el id de la hermana', sibling.entityId],
        ['el nombre de la hermana', sibling.name],
        ['el periodo vencido de la hermana', sibling.periodId],
        ['el periodo en curso de la hermana', sibling.currentPeriodId],
        ['el id de la entidad de B', b.entityId],
        ['el nombre de B', 'W1 · portfolio B'],
        ...Object.values(b.periodos).map((id) => ['un periodo de B', id] as const),
      ] as const) {
        if (raw.includes(needle)) findings.push(`la respuesta contiene ${label} (${needle})`);
      }

      const row = result.rows.find((r) => r.entity_id === a.entityId);
      if (row) {
        const shown = JSON.stringify(row.current_period);
        const expected = JSON.stringify(expectedPeriod);
        if (shown !== expected) {
          findings.push(
            `el periodo actual de A es ${shown} y el último periodo regular de A iniciado al ${today} es ${expected}`
          );
        }
        if (row.pending_drafts !== 1) findings.push(`A tiene 1 borrador pendiente y la fila dice ${row.pending_drafts}`);
        if (row.pending_questions !== 1) {
          findings.push(`A tiene 1 pregunta pendiente y la fila dice ${row.pending_questions}`);
        }

        const ctxA = {
          entityId: a.entityId,
          entityName: 'W1 · portfolio A',
          tenantId: a.tenantId,
          currency: 'MXN',
          country: 'MX',
          accountingStandard: 'mx_nif',
          taxId: 'XAXX010101000',
        };
        const board = await app.pendingBoard.getPendingBoard(ctxA);
        const itemCount = (kind: string): number => board.items.find((i) => i.kind === kind)?.count ?? 0;
        for (const [column, kind, value] of [
          ['pending_drafts', 'draft', row.pending_drafts],
          ['pending_questions', 'question', row.pending_questions],
          ['ended_open_periods', 'period_close', row.ended_open_periods],
        ] as const) {
          if (value !== itemCount(kind)) {
            findings.push(`${column} de A es ${value} y el tablero de pendientes del CLI dice ${itemCount(kind)}`);
          }
        }
      }

      if (result.unresolved !== 2) {
        findings.push(
          `omitted.unresolved es ${result.unresolved} y debía ser 2: el id de B (otro inquilino) y el id mal formado`
        );
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(result.asOfDate)) {
        findings.push(`as_of_date no es una fecha ISO: «${result.asOfDate}»`);
      }

      let selectorRefused = false;
      try {
        app.portfolio.portfolioCallerOf({ ...request, query: { entity_id: sibling.entityId } });
      } catch (e) {
        const err = e as { name?: string; statusCode?: number };
        selectorRefused = err.name === 'ValidationError' && err.statusCode === 422;
      }
      if (!selectorRefused) {
        findings.push('una cadena de consulta ?entity_id= no se rechazó con ValidationError (422)');
      }

      const changed = tables.filter((_, i) => before[i] !== after[i]);
      if (changed.length > 0) {
        findings.push(`leer la cartera cambió el número de filas de ${changed.join(', ')}`);
      }

      if (findings.length > 0) {
        return falla(
          `${findings.length} hallazgo(s) en la frontera de la cartera: ${findings.join('; ')}. Corre como ` +
            'superusuario, con RLS inerte: lo que falla aquí es el predicado de la consulta o la derivación ' +
            'del alcance, que son lo único que está siempre.'
        );
      }
      return ok(
        `con la entidad A, una hermana del mismo inquilino y una entidad de B en juego, la cartera devuelve ` +
          `sólo A (1 borrador, 1 pregunta, ${row?.ended_open_periods ?? 0} periodo(s) abierto(s) vencido(s), ` +
          'igual que el tablero de pendientes del CLI; su periodo actual es el suyo ' +
          `«${row?.current_period?.name ?? 'ninguno'}» y no el de la hermana, que empieza hoy), ` +
          'excluye a la hermana aunque la nombren entityId, ' +
          'x-entity-id, params y body, excluye a B aunque la nombre el token, cuenta 2 ids sin resolver, ' +
          'rechaza ?entity_id= y no escribe una sola fila'
      );
    },
  },

  // ----------------------------------------------------------
  // E1.2 · THE RECEIVED PPD CIRCUIT (ING-1 · #318, MNE-001-117)
  //
  // Measured on 2026-09-25: after approving eight agent drafts, `bill list`
  // said «No rows.», the REP found no invoice and the PPD VAT stayed in 1135
  // forever. The ledger balanced; accounts payable did not exist.
  //
  // The scenario runs the circuit the agent feeds, minus the model: the CFDI is
  // uploaded, the draft is created bound to its pre-registration as the ingest
  // does, a draft whose VAT is not the CFDI's is approved and must be refused,
  // the corrected one is approved, and the vendor's REP is ingested. Every
  // figure is worked out by hand and the whole ledger is compared, not deltas.
  // ----------------------------------------------------------
  {
    id: 'received-ppd-cfdi-becomes-bill-and-rep-releases-vat',
    paquete: 'E1.2',
    enunciado:
      'Aprobar el borrador de un CFDI recibido PPD crea la factura del proveedor sólo si cuadra con el XML, ' +
      'y su REP la salda y mueve el IVA de 1135 a 1130',
    mutantes: [
      {
        archivo: 'src/ai/draft-service.ts',
        de: 'const bill = origin && !invoice',
        a: 'const bill = origin && !invoice && false',
        porque: 'the approval would post the entry and never create the vendor bill, the defect #318 measured',
      },
      {
        archivo: 'src/services/xml-ingestion/pre-registration-service.ts',
        de: 'const mismatches = figures.filter((c) => c.entry.minus(c.cfdi).abs().gt(tolerance));',
        a: 'const mismatches = figures.filter(() => false);',
        porque: 'an approved entry whose VAT is not the CFDI VAT would become the bill and reach the ledger',
      },
    ],
    correr: async (app) => {
      const { query } = app.conexion;
      const tenant = await crearInquilino(app, 'E1.2 · received PPD circuit');
      const ctx = {
        entityId: tenant.entityId, entityName: 'E1.2 PPD', tenantId: tenant.tenantId, currency: 'MXN',
        country: 'MX', accountingStandard: 'mx_nif', taxId: RFC_DEL_ESCENARIO,
      };
      const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [tenant.userId]))
        .rows[0].email;
      const reviewer = { userId: tenant.userId, email };
      await app.policies.seedPolicies({ tenantId: tenant.tenantId, entityId: tenant.entityId });
      await query(
        `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
         VALUES ($1, $2, 'V-E12', 'Servicios Integrales SA', $3, 'rfc', 'MXN', $4)`,
        [crypto.randomUUID(), tenant.entityId, PPD_VENDOR_RFC, tenant.userId]
      );

      const uuid = crypto.randomUUID().toUpperCase();
      const svc = new app.preRegistrations.PreRegistrationService();
      const upload = await svc.processXMLUpload(
        tenant.entityId,
        fs.readFileSync(PPD_FIXTURE, 'utf-8').replace(PPD_FIXTURE_UUID, uuid),
        'manual_upload',
        tenant.userId
      );
      if (upload.autoProcessed) {
        return falla('el CFDI lo procesaron reglas del despacho y no llegó al borrador: el escenario no mide la aprobación');
      }
      const payload = (lines: Array<{ account_code: string; debit?: number; credit?: number }>) => ({
        entry_date: '2026-08-20',
        description: 'Servicios Integrales B2001',
        reference: 'B2001',
        lines,
      });
      const draft = await app.drafts.createDraft(ctx, {
        payload: payload([
          { account_code: '6100', debit: 8080 },
          { account_code: '1135', debit: 1200 },
          { account_code: '2110', credit: 9280 },
        ]),
        confidence: 0.9,
        reasoning: 'Consulting expense on credit',
        model: 'plan-scenario',
        preRegistrationId: String(upload.preRegistration.id),
      });
      const shown = await app.drafts.getDraft(ctx, draft.id);
      if (!shown?.origin) return falla('el borrador nació sin su vínculo al CFDI: la aprobación no sabría qué factura crear');
      const shownHash = app.drafts.canonicalDraftHash(shown.payload, shown.origin);
      const billOf = async () =>
        (await query<{ id: string; status: string; amount_due: string; journal_entry_id: string | null }>(
          `SELECT id, status, amount_due::text, journal_entry_id FROM bills WHERE entity_id = $1 AND lower(cfdi_uuid) = lower($2)`,
          [tenant.entityId, uuid]
        )).rows;

      // 1. VAT 1200 against a CFDI that says 1280: refused, nothing written.
      let refusal: string | null = null;
      try {
        await app.drafts.approveDraft(ctx, draft.id, reviewer, undefined, shownHash);
      } catch (e) {
        refusal = (e as Error).message;
      }
      if (refusal === null || !/transferred VAT is 1200\.00 in the entry and 1280\.00 in the CFDI/.test(refusal)) {
        return falla(
          `el borrador con IVA 1200 frente a 1280 del CFDI ${refusal === null ? 'se aprobó' : `se rechazó por otra cosa: ${refusal.slice(0, 160)}`}; ` +
            'o la aprobación ya no crea la factura del proveedor, o la factura ya no se cuadra contra el XML'
        );
      }
      const afterRefusal = await ledgerByCode(app, tenant);
      if ((await billOf()).length > 0 || Object.keys(afterRefusal).length > 0) {
        return falla(`la aprobación rechazada dejó rastro: mayor ${showLedger(afterRefusal)}`);
      }

      // 2. The reviewer corrects the VAT and approves: the bill is born and the entry posts as it.
      const posted = await app.drafts.approveDraft(ctx, draft.id, reviewer, undefined, shownHash, {
        payload: payload([
          { account_code: '6100', debit: 8000 },
          { account_code: '1135', debit: 1280 },
          { account_code: '2110', credit: 9280 },
        ]),
        basedOnHash: shownHash,
      });
      const [bill] = await billOf();
      if (!bill || bill.amount_due !== '9280.0000' || bill.journal_entry_id !== posted.entryId) {
        return falla(
          `aprobar el borrador no dejó la factura del proveedor por 9280.00 ligada a su póliza ` +
            `(${bill ? `saldo ${bill.amount_due}, póliza ${bill.journal_entry_id ?? 'ninguna'}` : 'no hay factura'}): ` +
            'CxP no existe para lo que entró por el agente'
        );
      }
      const source = (await query<{ source_type: string; source_id: string }>(
        'SELECT source_type, source_id FROM journal_entries WHERE id = $1 AND entity_id = $2',
        [posted.entryId, tenant.entityId]
      )).rows[0];
      if (source?.source_type !== 'bill' || source.source_id !== bill.id) {
        return falla(`la póliza aprobada salió con origen ${source?.source_type ?? '?'}, no con la factura: el REP no podría liberar su IVA`);
      }
      const approvedLedger = showLedger(await ledgerByCode(app, tenant));
      const approvedExpected = showLedger({ '6100': '8000.00', '1135': '1280.00', '2110': '-9280.00' });
      if (approvedLedger !== approvedExpected) {
        return falla(`tras aprobar, el mayor dice ${approvedLedger} y a mano sale ${approvedExpected}`);
      }

      // 3. The vendor's REP pays 9280: 2110 clears, the bank pays, 1280 moves from 1135 to 1130.
      const rep = await svc.processXMLUpload(
        tenant.entityId,
        vendorRepXml(uuid, crypto.randomUUID().toUpperCase(), '2026-08-25T00:00:00'),
        'manual_upload',
        tenant.userId
      );
      await svc.processToAccounting(rep.preRegistration, tenant.userId);
      const [paid] = await billOf();
      if (paid?.status !== 'paid' || paid.amount_due !== '0.0000') {
        return falla(`el REP no saldó la factura: queda ${paid?.status ?? '?'} con saldo ${paid?.amount_due ?? '?'}`);
      }
      const bankCode = (await query<{ code: string }>(
        'SELECT code FROM accounts WHERE id = $1 AND entity_id = $2',
        [tenant.roles.banco, tenant.entityId]
      )).rows[0]?.code;
      const finalLedger = showLedger(await ledgerByCode(app, tenant));
      const finalExpected = showLedger({ '6100': '8000.00', '1130': '1280.00', [bankCode ?? 'banco']: '-9280.00' });
      if (finalLedger !== finalExpected) {
        return falla(`tras el REP, el mayor dice ${finalLedger} y a mano sale ${finalExpected}`);
      }
      return ok(
        'el borrador con IVA 1200 frente a 1280 del CFDI se rechazó sin escribir nada; corregido y aprobado, ' +
          'nació la factura por 9280.00 con la póliza como origen; el REP la saldó y el mayor quedó en ' +
          `${finalLedger}, igual que a mano: 1135 en cero y 2110 en cero`
      );
    },
  },
  // ----------------------------------------------------------
  // E2.1 · /v1 WITHOUT A TENANT DOES NOT REACH THE DATABASE (#215)
  //
  // Was `/tenantContext/.test(src/index.ts)`: a word standing in for a mount.
  // It punished the refactor src/index.ts itself invites (the /v1 chain moving
  // to montajes.ts) and absolved a removed mount whose import stayed behind.
  // Now the API is built by the real bootstrap() and asked:
  //
  //   · with a signed token that names no tenant, on EVERY prefix of
  //     MONTAJES_V1 and on a path no router owns, nothing reaches Postgres
  //     and the answer is 401. One route is not enough: a mount narrowed to
  //     /v1/accounts passes that route and leaves the other routers unscoped,
  //     and only a mount at the /v1 root refuses a path no router matches;
  //   · with a token for a tenant, every statement the request sends travels
  //     with THAT tenant set on its connection, and at least one is sent — an
  //     instrument that saw nothing would absolve a request that never ran.
  //
  // The tenant of the token is a fresh uuid no other test has entered, so a
  // context leaked into this process by an earlier `enterTenant` cannot pass
  // for the one the middleware opens.
  // ----------------------------------------------------------
  {
    id: 'tenant-context-mounted-globally',
    paquete: 'E2.1',
    enunciado: 'El contexto de inquilino se monta una sola vez para todo /v1',
    mutantes: [
      {
        archivo: 'src/index.ts',
        de: '  app.use(apiPrefix, tenantContext);\n',
        a: '',
        porque: 'mount removed: the import stays, which is exactly what the old regex could not tell apart',
      },
      {
        archivo: 'src/index.ts',
        de: '  app.use(apiPrefix, tenantContext);\n',
        a: '  app.use(`${apiPrefix}/accounts`, tenantContext);\n',
        porque: 'mount narrowed to /v1/accounts: that route stays scoped and the other sixteen routers query with no tenant',
      },
      {
        archivo: 'src/api/rest/middleware/tenant-context.ts',
        de: '  void withTenant(tenantId, async () => {\n    next();\n  });',
        a: '  next();',
        porque: 'the middleware still rejects a token without tenant but no longer opens the context: every query travels unscoped',
      },
      {
        archivo: 'src/api/rest/middleware/tenant-context.ts',
        de: '  if (!tenantId) {',
        a: "  if (tenantId === '') {",
        porque: 'fail-open: a token that names no tenant goes on to the routers instead of being refused',
      },
    ],
    legitimateRefactors: [
      {
        why: 'the /v1 mount moves to src/api/rest/montajes.ts, the file src/index.ts already delegates its table to',
        edits: [
          {
            file: 'src/api/rest/montajes.ts',
            from: 'export const MONTAJES_V1: ReadonlyArray<readonly [string, Router]> = [',
            to:
              "import { tenantContext } from './middleware/tenant-context.js';\n\n" +
              'export function mountTenantContext(app: Express, prefix: string): void {\n' +
              '  app.use(prefix, tenantContext);\n' +
              '}\n\n' +
              'export const MONTAJES_V1: ReadonlyArray<readonly [string, Router]> = [',
          },
          {
            file: 'src/index.ts',
            from: "import { tenantContext } from './api/rest/middleware/tenant-context.js';\n",
            to: '',
          },
          {
            file: 'src/index.ts',
            from: "import { MONTAJES_V1 } from './api/rest/montajes.js';",
            to: "import { MONTAJES_V1, mountTenantContext } from './api/rest/montajes.js';",
          },
          {
            file: 'src/index.ts',
            from: '  app.use(apiPrefix, tenantContext);',
            to: '  mountTenantContext(app, apiPrefix);',
          },
        ],
      },
    ],
    correr: async (app) => {
      await app.posting.drainAttestations(3000);
      const { default: jwt } = await import('jsonwebtoken');
      const secret = app.settings.config.jwt.secret;
      const tenantId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const entityId = crypto.randomUUID();
      // authenticate looks the token's user up, with its entities, so both rows exist. They are
      // written with no tenant context of their own: `enterTenant` would leave
      // this tenant set in the process.
      await app.conexion.query(
        `INSERT INTO tenants (id, name, subdomain, schema_name, plan, is_active)
         VALUES ($1, 'Plan bootstrap', $2, $3, 'enterprise', true)`,
        [tenantId, `plan-${tenantId.slice(0, 13)}`, `plan_${tenantId.replace(/-/g, '').slice(0, 12)}`]
      );
      await app.conexion.query(
        `INSERT INTO users (id, tenant_id, email, password_hash, accessible_entities)
         VALUES ($1, $2, 'plan-bootstrap@example.test', 'x', $3::jsonb)`,
        [userId, tenantId, JSON.stringify([entityId])]
      );
      const sign = (tenant: string | undefined): string =>
        jwt.sign(
          {
            user_id: userId,
            ...(tenant ? { tenant_id: tenant } : {}),
            email: 'plan-bootstrap@example.test',
            roles: ['owner'],
            permissions: ['*'],
            entities: [entityId],
            session_id: crypto.randomUUID(),
          },
          secret,
          { algorithm: 'HS256', expiresIn: 300 }
        );

      const built = await app.server.bootstrap();
      const pool = app.conexion.getPool();
      lateStatements.length = 0;

      // Every prefix of the table, plus a path no router owns.
      const probes = [
        ...new Set([...app.mounts.MONTAJES_V1.map(([suffix]) => `/v1${suffix}`), '/v1/__no-such-route']),
      ];
      const tenantless = sign(undefined);
      for (const route of probes) {
        const anonymous = await requestV1(built, pool, route, tenantless);
        if (anonymous.statements.length > 0) {
          return falla(
            `GET ${route} with a token that names no tenant sent ${anonymous.statements.length} ` +
              `statement(s) to Postgres (answer ${anonymous.value}), first «${anonymous.statements[0]?.text}»: ` +
              'nothing opened or demanded a tenant before that router'
          );
        }
        if (anonymous.value !== 401) {
          return falla(
            `GET ${route} with a token that names no tenant answered ${anonymous.value}, not 401: ` +
              'the tenant context does not cover every /v1 path'
          );
        }
        if (!anonymous.settled) {
          return falla(`GET ${route} left a pool client checked out for 10 s: the recorder cannot tell what it sent`);
        }
      }

      const route = '/v1/accounts';
      const scoped = await requestV1(built, pool, route, sign(tenantId));
      if (scoped.value !== 200) {
        return falla(`GET ${route} with a valid tenant token answered ${scoped.value}: the scenario did not reach the router`);
      }
      if (!scoped.settled) {
        return falla(`GET ${route} left a pool client checked out for 10 s: the recorder cannot tell what it sent`);
      }
      if (scoped.statements.length === 0) {
        return falla(`GET ${route} answered 200 and no statement was observed: the recorder sees nothing, so it cannot absolve`);
      }
      const unscoped = scoped.statements.filter((st) => st.tenant !== tenantId);
      if (unscoped.length > 0) {
        return falla(
          `${unscoped.length} of ${scoped.statements.length} statement(s) of GET ${route} reached Postgres ` +
            `without the token's tenant, first «${unscoped[0]?.text}» with tenant ${unscoped[0]?.tenant ?? 'none'}: ` +
            'the RLS policies would read no tenant'
        );
      }
      if (lateStatements.length > 0) {
        return falla(
          `${lateStatements.length} statement(s) arrived after their request had gone idle, first ` +
            `«${lateStatements[0]?.text}»: the recorder closed too early to judge them`
        );
      }
      return ok(
        `with the API built by bootstrap(), a token without tenant is refused (401) before any statement on ` +
          `all ${probes.length} /v1 prefixes, and the ${scoped.statements.length} statement(s) of an ` +
          `authenticated GET ${route} all carry its tenant`
      );
    },
  },

  // ----------------------------------------------------------
  // E2.1 · STARTUP FAILS CLOSED ON A ROLE THAT IGNORES RLS
  //
  // Was three regexes: the guard throws, has a valve, and index.ts names it.
  // Now the real entry point, src/index.ts, is started in a child process
  // with NODE_ENV=production against this scenario's own database and role,
  // the way a deployment starts it: nothing in this process is faked, so a
  // refactor that reads the environment another way stays green, and the
  // exit code — start()'s job, not bootstrap()'s — is measured too.
  //
  // The scenario connects as the administrative role that created the
  // throwaway database, which in every setup this runs in is a superuser;
  // when it is not, there is no bypassing role to refuse and the test says
  // so instead of passing.
  // ----------------------------------------------------------
  {
    id: 'startup-rejects-rls-bypass-role',
    paquete: 'E2.1',
    enunciado: 'El arranque falla cerrado ante un rol que ignora RLS',
    mutantes: [
      {
        archivo: 'src/index.ts',
        de: '  await verificarRolSujetoARls();\n',
        a: '',
        porque: 'the guard exists and startup no longer calls it',
      },
      {
        archivo: 'src/database/rls-guard.ts',
        de: '    throw new RolIgnoraRlsError(fila.rol);',
        a: "    logger.error('db_role_bypasses_rls_in_production', { role: fila.rol });",
        porque: 'back to a log line in production: isolation hangs on someone reading it',
      },
      {
        archivo: 'src/database/rls-guard.ts',
        de: "const breakGlass = process.env.ALLOW_RLS_BYPASS_ROLE === 'I_UNDERSTAND';",
        a: 'const breakGlass = false;',
        porque: 'no explicit break-glass: the only way left to start in an emergency is to comment the guard out',
      },
      {
        archivo: 'src/index.ts',
        de: "stack: err instanceof Error ? safeErrorLog(err).stack : undefined });\n    process.exit(1);\n",
        a: "stack: err instanceof Error ? safeErrorLog(err).stack : undefined });\n",
        porque: 'start() logs the refusal and never exits: the process lingers with an open pool and no server',
      },
    ],
    legitimateRefactors: [
      {
        why: 'the guard reads NODE_ENV directly, which is what config.env is made of',
        edits: [
          {
            file: 'src/database/rls-guard.ts',
            from: "if (config.env === 'production' && !breakGlass) {",
            to: "if (process.env.NODE_ENV === 'production' && !breakGlass) {",
          },
        ],
      },
    ],
    correr: async (app) => {
      const { rows } = await app.conexion.query<{ role: string; bypasses: boolean }>(
        `SELECT current_user AS role, COALESCE(rolsuper OR rolbypassrls, false) AS bypasses
           FROM pg_roles WHERE rolname = current_user`
      );
      const role = rows[0];
      if (!role?.bypasses) {
        return {
          estado: 'no-evaluable',
          detalle: `the scenario connects as «${role?.role ?? '?'}», which is subject to RLS: there is no bypassing role for startup to refuse`,
        };
      }

      const url = app.settings.config.database.url;
      // Explicit values, not deletions: dotenv never overrides a variable that
      // is set, so an empty ALLOW_RLS_BYPASS_ROLE also keeps a local .env out.
      const production: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_ENV: 'production',
        DATABASE_URL: url,
        MIGRATION_DATABASE_URL: url,
        DATABASE_SSH_HOST: '',
        PORT: '0',
        JWT_SECRET: crypto.randomBytes(32).toString('hex'),
        ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
        ALLOW_RLS_BYPASS_ROLE: '',
      };
      const tail = (s: string): string => s.replace(/\s+/g, ' ').trim().slice(-240);

      const refused = await runEntryPoint(production);
      if (refused.started) {
        return falla(`src/index.ts started in production connected as «${role.role}», which ignores RLS`);
      }
      if (refused.timedOut) {
        return falla(`src/index.ts in production neither started nor exited within 60 s: ${tail(refused.output)}`);
      }
      if (refused.code === 0) {
        return falla(`src/index.ts in production stopped with exit code 0 without starting: ${tail(refused.output)}`);
      }
      if (!refused.output.includes('RolIgnoraRlsError')) {
        return falla(`src/index.ts failed in production (code ${refused.code}), but not on the role: ${tail(refused.output)}`);
      }

      const valve = await runEntryPoint({ ...production, ALLOW_RLS_BYPASS_ROLE: 'I_UNDERSTAND' });
      if (!valve.started) {
        return falla(
          `with ALLOW_RLS_BYPASS_ROLE=I_UNDERSTAND src/index.ts still did not start (code ${valve.code}): ${tail(valve.output)}`
        );
      }
      if (valve.code !== 0) {
        return falla(`with the break-glass src/index.ts started, and SIGTERM ended it with code ${valve.code}: ${tail(valve.output)}`);
      }
      return ok(
        `src/index.ts in production exits ${refused.code} on RolIgnoraRlsError as «${role.role}», which ignores RLS, ` +
          'and starts (and stops cleanly) only with the explicit break-glass'
      );
    },
  },  // ----------------------------------------------------------
  // E3.2 · THE FIRM CAN BRING FROM THE SAT THE CFDI THAT NEVER REACHED IT (#440)
  //
  // Was a source grep: six literals in descarga-masiva.ts and two DDL strings
  // in migration 167, green with nothing run (the AUD-6 class this criterion
  // was reset for). Now the real engine runs, with a stored e.firma, against
  // a SAT answered in-process (invariant 7):
  //
  //   · two identical issued XML requests go out, and the third is refused
  //     from the database with nothing sent;
  //   · a received XML request goes out as SolicitaDescargaRecibidos asking
  //     for Vigente, since the SAT refuses (5012) the XML of cancelled
  //     received CFDI and an unset status is sent as 'Todos';
  //   · a verification that answers 5004 reads as a period with nothing in
  //     it (no_data, 0 CFDI), not as a failed download;
  //   · every call the SAT received left a sat_auth row in the access log.
  //
  // The in-process SAT does not check the signature: the integration suite
  // (efirma-2-bulk-download.int.spec.ts) does, against the local simulator.
  // ----------------------------------------------------------
  {
    id: 'sat-bulk-cfdi-download',
    paquete: 'E3.2',
    enunciado: 'El despacho puede traer del SAT los CFDI que no le llegaron',
    mutantes: [
      {
        archivo: 'src/services/sat-download/descarga-masiva.ts',
        de: "received: 'SolicitaDescargaRecibidos',",
        a: "received: 'SolicitaDescargaEmitidos',",
        porque: 'a received request goes out as SolicitaDescargaEmitidos: the firm never gets what it received',
      },
      {
        archivo: 'src/services/sat-download/descarga-masiva.ts',
        de: "const VERIFY_OPERATION = 'VerificaSolicitudDescarga';",
        a: "const VERIFY_OPERATION = 'Verify';",
        porque: 'the request is never verified with the SAT: no request ever reaches its packages',
      },
      {
        archivo: 'src/services/sat-download/descarga-masiva.ts',
        de: "if (input.requestType === 'CFDI') await reserveXmlRequest(client, ctx, key);",
        a: '',
        porque: 'the lifetime limit on identical XML requests is left to the SAT: the third request burns the period for good',
      },
      {
        archivo: 'src/services/sat-download/sat-codes.ts',
        de: "requestType === 'CFDI' ? 'Vigente' : 'Todos'",
        a: "requestType === 'CFDI' ? 'Todos' : 'Todos'",
        porque: 'received XML asks for Todos, cancelled included: the SAT answers 5012 and nothing received ever arrives',
      },
      {
        archivo: 'src/services/sat-download/sat-codes.ts',
        de: "'5004': { key: 'sat_download.no_data', outcome: 'empty'",
        a: "'5004': { key: 'sat_download.no_data', outcome: 'error'",
        porque: 'a period with no CFDI reads as a failed download',
      },
      {
        archivo: 'src/database/migrations/167_the_sat_counts_identical_xml_requests.sql',
        de: 'CHECK (requests_made BETWEEN 0 AND 2)',
        a: 'CHECK (requests_made >= 0)',
        porque: 'the counter no longer stops the third identical XML request',
      },
    ],
    correr: async (app) => {
      const { query } = app.conexion;
      const rfc = 'AAA010101AAA';
      const tenant = await crearInquilino(app, 'E3.2 · Descarga Masiva');
      await query('UPDATE legal_entities SET tax_id = $1 WHERE id = $2 AND tenant_id = $3', [rfc, tenant.entityId, tenant.tenantId]);
      await app.policies.seedPolicies({ tenantId: tenant.tenantId, entityId: tenant.entityId });
      const blobs = new Map<string, Buffer>();
      app.vault.setVaultForTesting({
        backend: 'plan',
        put: async (_c: unknown, blob: Buffer) => {
          blobs.set('plan://efirma', Buffer.from(blob));
          return { backend: 'plan', ref: 'plan://efirma' };
        },
        get: async (_c: unknown, ref: { ref: string }) => Buffer.from(blobs.get(ref.ref) ?? Buffer.alloc(0)),
        destroy: async () => undefined,
        healthCheck: async () => ({ ok: true }),
      } as unknown as import('../services/vault/index.js').SecretVault);
      const certs = path.join(RAIZ, 'tests', 'fixtures', 'certs');
      await app.fiscalCredentials.storeCredential({
        tenantId: tenant.tenantId,
        entityId: tenant.entityId,
        material: {
          cer: fs.readFileSync(path.join(certs, 'fiel.cer')),
          key: fs.readFileSync(path.join(certs, 'fiel.key')),
          password: 'test1234',
        },
        consentBy: 'plan@example.test',
      });

      // The SAT, in-process: a token, a request id, and 5004 on verification.
      const DES = 'http://DescargaMasivaTerceros.sat.gob.mx';
      const TOKEN = 'plan-token';
      const sent: Array<{ action: string; body: string }> = [];
      const envelope = (inner: string): string =>
        `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>${inner}</s:Body></s:Envelope>`;
      const fetchImpl = async (_url: string, init: RequestInit): Promise<Response> => {
        const headers = init.headers as Record<string, string>;
        const action = headers.SOAPAction ?? '';
        const body = typeof init.body === 'string' ? init.body : '';
        sent.push({ action, body });
        const op = action.slice(action.lastIndexOf('/') + 1);
        if (op === 'Autentica') {
          return new Response(envelope(
            `<AutenticaResponse xmlns="http://DescargaMasivaTerceros.gob.mx"><AutenticaResult>${TOKEN}</AutenticaResult></AutenticaResponse>`
          ));
        }
        if (headers.Authorization !== `WRAP access_token="${TOKEN}"`) return new Response(envelope('<s:Fault/>'), { status: 500 });
        if (op.startsWith('SolicitaDescarga')) {
          const request = /<des:solicitud [^>]*>/.exec(body)?.[0] ?? '';
          const cancelledReceivedXml = op === 'SolicitaDescargaRecibidos' && request.includes('TipoSolicitud="CFDI"') &&
            !request.includes('EstadoComprobante="Vigente"');
          const answer = cancelledReceivedXml ? 'CodEstatus="5012"' : `CodEstatus="5000" IdSolicitud="${crypto.randomUUID()}"`;
          return new Response(envelope(`<${op}Response xmlns="${DES}"><${op}Result ${answer} Mensaje="plan"/></${op}Response>`));
        }
        if (op === 'VerificaSolicitudDescarga') {
          return new Response(envelope(
            `<${op}Response xmlns="${DES}"><${op}Result CodEstatus="5000" EstadoSolicitud="3" ` +
              `CodigoEstadoSolicitud="5004" NumeroCFDIs="0" Mensaje="plan"/></${op}Response>`
          ));
        }
        return new Response(envelope('<s:Fault/>'), { status: 500 });
      };
      const deps = { fetchImpl, url: 'http://sat.invalid/Autenticacion', requestUrl: 'http://sat.invalid/Solicita', verifyUrl: 'http://sat.invalid/Verifica' };
      const ctx = { tenantId: tenant.tenantId, entityId: tenant.entityId, actor: 'plan@example.test', unattended: false };
      const period = { start: '2026-01-01T00:00:00', end: '2026-01-31T23:59:59' };

      try {
        // 1. Two identical issued XML requests go out; the third never leaves.
        const issued = { ...period, direction: 'issued' as const, requestType: 'CFDI' as const };
        const first = await app.satDownload.requestDownload(ctx, issued, deps);
        await app.satDownload.requestDownload(ctx, issued, deps);
        const before = sent.length;
        let third: unknown = null;
        try {
          third = await app.satDownload.requestDownload(ctx, issued, deps);
        } catch (e) {
          third = e;
        }
        if ((third as { key?: string })?.key !== 'sat_download.lifetime_requests_exhausted' || sent.length !== before) {
          return falla(
            `la tercera solicitud XML idéntica ${sent.length !== before ? 'salió al SAT' : 'no se rehusó por el tope'}: ` +
              'el SAT permite dos de por vida y la tercera quema el periodo'
          );
        }

        // 2. Received XML goes out as Recibidos, asking for Vigente.
        const received = await app.satDownload.requestDownload(ctx, { ...period, direction: 'received', requestType: 'CFDI' }, deps);
        const last = sent.at(-1);
        if (!last?.action.endsWith('/SolicitaDescargaRecibidos') || !last.body.includes(`RfcReceptor="${rfc}"`)) {
          return falla(`la solicitud de recibidos salió como ${last?.action ?? 'nada'}: el despacho nunca trae lo que recibió`);
        }
        if (received.status !== 'accepted') {
          return falla(`la solicitud de XML recibidos quedó ${received.status} (${received.satCode ?? '?'}): sin EstadoComprobante=Vigente el SAT la rehúsa`);
        }

        // 3. 5004 on verification is a period with nothing in it.
        const verified = await app.satDownload.verifyDownload(ctx, first.id, deps);
        if (verified.status !== 'no_data' || verified.cfdiCount !== 0 || verified.errorKey !== null) {
          return falla(`un 5004 al verificar quedó ${verified.status} (${verified.errorKey ?? 'sin error'}): un mes sin CFDI se lee como descarga fallida`);
        }

        // 4. Every call the SAT received went through withCredential.
        const logged = await query<{ n: string }>(
          `SELECT count(*)::text AS n FROM fiscal_credential_access_log
            WHERE tenant_id = $1 AND entity_id = $2 AND purpose = 'sat_auth' AND outcome = 'success'`,
          [tenant.tenantId, tenant.entityId]
        );
        if (Number(logged.rows[0]?.n) !== sent.length) {
          return falla(`el SAT recibió ${sent.length} llamadas y la bitácora de la e.firma tiene ${logged.rows[0]?.n ?? 0}: alguna firmó fuera de withCredential`);
        }
        return ok(
          'dos solicitudes XML idénticas salieron y la tercera se rehusó desde la base sin llamar; los recibidos salieron por ' +
            `SolicitaDescargaRecibidos con Vigente y se aceptaron; 5004 quedó como periodo vacío; ${sent.length} llamadas, ${sent.length} accesos en bitácora`
        );
      } finally {
        app.vault.setVaultForTesting(null);
      }
    },
  },

  // ----------------------------------------------------------
  // MNE-001-874 (#1067) · THE STATEMENTS TIED TO EACH OTHER
  //
  // Each statement checked only itself. This runs the command that puts them
  // side by side, three times on the same books: healthy, over a month with
  // nothing posted, and with a debit that has no other side. The figures are
  // the acceptance's, by hand: a profit of 1,700.00 in three statements and a
  // closing equity of 59,700.00 in two.
  // ----------------------------------------------------------
  {
    id: 'statements-tie-to-each-other',
    paquete: 'E4.2',
    enunciado:
      'The financial statements tie to each other on real books, a tie that breaks exits 4 by name, and one with nothing to compare is never counted as holding',
    mutantes: [
      {
        archivo: 'src/services/reporting/statement-ties.ts',
        de: "status: difference.isZero() ? 'ties' : 'differs',",
        a: "status: 'ties',",
        porque: 'every tie holds whatever its difference: the command prints 100.00 of difference and exits 0',
      },
      {
        archivo: 'src/services/reporting/report-service.ts',
        de: 'const earnings = new Decimal(unclosed.total).minus(unclosed.prior_years).times(-1);',
        a: 'const earnings = new Decimal(unclosed.prior_years).times(-1);',
        porque:
          'the balance sheet stops printing the result of the period: the income statement still says 1,700.00, and only a tie between the two sees it',
      },
      {
        archivo: 'src/services/reporting/statement-ties.ts',
        de: "status: 'not_applicable',",
        a: "status: 'ties',",
        porque: 'a month with nothing posted reads as five ties that hold: an empty check passed as a good one',
      },
    ],
    correr: async (app) => {
      const tenant = await crearInquilino(app, 'MNE-001-874 · ties between statements');
      const bank = tenant.roles.banco;
      const [capital, accumulated, sales, rent] = ['3100', '3200', '4100', '6120'].map((c) => tenant.cuentas[c]);
      if (!bank || !capital || !accumulated || !sales || !rent) {
        return falla('the seeded chart lacks the bank, 3100, 3200, 4100 or 6120: the scenario cannot be posted');
      }
      await asiento(app, tenant, 1, 'Capital stock', bank, capital, '50000.0000');
      await asiento(app, tenant, 1, 'Accumulated results', bank, accumulated, '8000.0000');
      await asiento(app, tenant, 7, 'Sales', bank, sales, '5000.0000');
      await asiento(app, tenant, 7, 'Office rent', rent, bank, '3300.0000');
      await app.posting.drainAttestations(3000);

      // 1. Healthy books: the five figures, each read in its two documents.
      const expected: Array<[string, string]> = [
        ['profit_cash_flow', '1700.0000'],
        ['profit_balance_sheet', '1700.0000'],
        ['cash_change', '59700.0000'],
        ['closing_equity', '59700.0000'],
        ['trial_balance', '66300.0000'],
      ];
      const healthy = await runStatementTies(app, tenant, `${ANIO}-01-01`, `${ANIO}-12-31`);
      const wrong = expected.filter(([name, figure]) => {
        const row = healthy.ties[name];
        return row?.amount !== figure || row.against_amount !== figure || row.status !== 'ties';
      });
      if (wrong.length > 0 || healthy.code !== 0) {
        return falla(
          `on books that tie the command exited ${healthy.code}; ` +
            wrong
              .map(([name, figure]) => {
                const row = healthy.ties[name];
                return `${name} reads ${row?.amount ?? '(absent)'} against ${row?.against_amount ?? '(absent)'} (${row?.status ?? 'no row'}) and both must be ${figure}`;
              })
              .join('; ')
        );
      }

      // 2. A month with nothing posted: what has nothing to compare says so.
      const empty = await runStatementTies(app, tenant, `${ANIO}-02-01`, `${ANIO}-02-28`);
      const passed = ['profit_cash_flow', 'cash_change', 'trial_balance'].filter(
        (name) => empty.ties[name]?.status !== 'not_applicable' || empty.ties[name]?.reason !== 'nothing_posted'
      );
      if (passed.length > 0) {
        return falla(`in a month with nothing posted, ${passed.join(', ')} did not say that it does not apply: two zeros were read as a match`);
      }

      // 3. A debit of 100.00 on the bank with no other side. The ledger's
      // triggers refuse it, so they are off for this one row, on a database
      // this process created and drops.
      await app.conexion.withTransaction(async (client) => {
        await client.query('ALTER TABLE journal_entry_lines DISABLE TRIGGER USER');
        const stray = await client.query(
          `INSERT INTO journal_entry_lines (journal_entry_id, account_id, tenant_id, line_number, debit_amount, description)
           SELECT id, $2, $3, 99, 100, 'stray' FROM journal_entries WHERE entity_id = $1 AND description = 'Sales'`,
          [tenant.entityId, bank, tenant.tenantId]
        );
        if (stray.rowCount !== 1) throw new Error(`the stray debit went to ${stray.rowCount ?? 0} entries, not to one`);
        await client.query('ALTER TABLE journal_entry_lines ENABLE TRIGGER USER');
      });
      const broken = await runStatementTies(app, tenant, `${ANIO}-01-01`, `${ANIO}-12-31`);
      const named = Object.values(broken.ties).filter((row) => row.status === 'differs').map((row) => `${row.tie} ${row.difference}`);
      if (broken.code !== 4 || named.join('; ') !== 'cash_change -100.0000; trial_balance 100.0000') {
        return falla(
          `with a debit of 100.00 that has no other side the command exited ${broken.code} and named ` +
            `«${named.join('; ') || 'nothing'}»; it must exit 4 and name cash_change by -100.0000 and trial_balance by 100.0000`
        );
      }
      return ok(
        'the profit reads 1700.0000 in the income statement, the balance sheet and the cash flow, and equity 59700.0000 in its two; ' +
          'a month with nothing posted says it does not apply, and a stray debit of 100.00 exits 4 naming cash_change and trial_balance'
      );
    },
  },
];

// ============================================================
// EL PADRE: PEDIRLE AL HIJO
// ============================================================

/** Lo que el hijo deja escrito. */
interface Veredicto {
  resultados?: Record<string, Resultado>;
  motivo?: string;
  /** How the disposable database sorts text, read from it; absent when none was created. */
  collation?: DatabaseCollation;
}

let corrida: Veredicto | null = null;

/**
 * Corre TODAS las pruebas de conducta en un hijo, una sola vez por proceso, y
 * devuelve el resultado de la pedida.
 *
 * Una sola corrida para las tres: el escenario cuesta una creación de base y
 * una migración (~4 s), y pagarlo tres veces sería pagar por nada — cada
 * prueba trabaja sobre su propio inquilino dentro de la misma base efímera,
 * que es lo mismo que hace la suite de integración.
 */
export function correrConducta(id: string): Resultado {
  // NO SE MONTA UNA BASE DESDE DENTRO DE UN RUNNER QUE PROMETIÓ NO TOCAR
  // NINGUNA.
  //
  // tests/plan/criterios.spec.ts ejecuta `evaluar()` de LOS CIENTO VEINTIDÓS
  // criterios para comprobar que su detalle sirve para actuar, y corre en el
  // proyecto unitario, cuyo encabezado dice «rápido, sin base de datos». Sin
  // esta puerta, `npm test` crearía una base y correría sesenta y cinco
  // migraciones de paso. En CI no se vería —el job unitario no tiene Postgres
  // a propósito, así que el hijo fallaría y el criterio saldría no evaluable—
  // y en la máquina de quien desarrolla sí pasaría, en silencio. Es
  // exactamente el defecto que migrate.ts documenta en su propio cerrojo de
  // `require.main`, y se cierra en el MISMO sitio que él: en el lado que
  // arranca el trabajo, no en cada llamador que deba acordarse.
  //
  // La puerta tiene picaporte: con MNEMOSINE_CONDUCTA_EN_PRUEBAS=1 una prueba
  // que SÍ quiera el escenario completo lo pide por su nombre. El arnés de
  // espejos no lo necesita —lanza el hijo él mismo— y la conducta de verdad se
  // mide donde se tiene que medir: en `plan:status`.
  if (process.env.VITEST && !process.env.MNEMOSINE_CONDUCTA_EN_PRUEBAS) {
    return {
      estado: 'no-evaluable',
      detalle:
        'dentro de vitest no se monta la base efímera: el proyecto unitario declara ser rápido y ' +
        'sin base, y montarla aquí haría que `npm test` migrara una base sin decírselo. La ' +
        'conducta se mide en `npm run plan:status` y sus espejos en ' +
        'tests/integration/plan-conducta-mutacion.int.spec.ts; para forzarla, MNEMOSINE_CONDUCTA_EN_PRUEBAS=1.',
    };
  }
  if (!corrida) corrida = invocarHijo();
  if (corrida.motivo !== undefined) {
    return { estado: 'no-evaluable', detalle: corrida.motivo };
  }
  const r = corrida.resultados?.[id];
  if (!r) {
    // El hijo corrió y no trajo esta prueba: es un desajuste del arnés, no una
    // ausencia de entorno. Rojo, para que se arregle en vez de heredarse.
    return {
      estado: 'falla',
      detalle: `el escenario corrió y no devolvió veredicto para «${id}»: el arnés de conducta está desalineado`,
    };
  }
  return r;
}

function invocarHijo(): Veredicto {
  const salida = path.join(os.tmpdir(), `mnemosine-conducta-${crypto.randomBytes(6).toString('hex')}.json`);
  const guion = path.join(RAIZ, 'src', 'plan', 'conducta.ts');
  if (!fs.existsSync(guion)) {
    return { motivo: `no existe ${path.relative(RAIZ, guion)}: el escenario no se puede lanzar` };
  }
  const r = spawnSync('npx', ['tsx', guion, `--salida=${salida}`], {
    cwd: RAIZ,
    encoding: 'utf-8',
    timeout: 240_000,
    // El entorno se hereda ENTERO, DATABASE_URL incluida, y conviene decir por
    // qué no se borra: en una instalación con una sola URL configurada, ésa es
    // también la única candidata a rol administrador, y vaciarla dejaría al
    // hijo sin poder crear su base por un exceso de celo. Lo que impide que el
    // pool acabe apuntando ahí no es esconder la variable —el hijo la
    // sobrescribe con la efímera antes de que exista un `config`— sino el
    // guarda que compara las dos y se niega a medir si no coinciden.
    env: { ...process.env },
  });
  try {
    if (fs.existsSync(salida)) {
      const leido = JSON.parse(fs.readFileSync(salida, 'utf-8')) as Veredicto;
      fs.unlinkSync(salida);
      // To stderr, so that the board on stdout reads the same on every machine.
      const notice = leido.collation ? collationNotice(leido.collation) : null;
      if (notice) process.stderr.write(`plan: ${notice}\n`);
      return leido;
    }
  } catch (e) {
    return { motivo: `el escenario dejó un veredicto ilegible: ${(e as Error).message}` };
  }
  const cola = (r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' · ').slice(0, 300);
  return {
    motivo:
      `el escenario no llegó a dejar veredicto (código ${r.status ?? 'sin código'}` +
      `${r.error ? `, ${r.error.message}` : ''}): ${cola || 'sin salida'}`,
  };
}

// ============================================================
// EL HIJO: MONTAR, CORRER, DESMONTAR
// ============================================================

function urlConBase(url: string, base: string): string {
  const u = new URL(url);
  u.pathname = `/${base}`;
  return u.toString();
}

/** Prefijo de las bases desechables: sirve para reconocer y barrer huérfanas. */
const PREFIJO = 'mnemosine_plan_ej_';

/**
 * Cuánto tiene que llevar muerta una base para considerarla huérfana.
 *
 * POR QUÉ NO BASTA «SIN CONEXIONES» (auditoría adversarial de S4a). El barrido
 * miraba `pg_stat_activity` y borraba toda base del prefijo que no tuviera
 * conexiones abiertas. Entre que un hijo hace `CREATE DATABASE` y que su
 * migración —que arranca en OTRO proceso, `npx tsx`, con casi un segundo de
 * encendido— se conecta por primera vez, esa base NO TIENE CONEXIONES: es
 * indistinguible de una huérfana. Un segundo hijo que arranque en esa ventana
 * la borra bajo los pies del primero, y el primero muere con «la migración de
 * la base efímera falló … InitPostgres». Comprobado a mano contra este
 * Postgres: recién creada y sin conectar, la consulta del barrido la lista.
 *
 * Se ve con dos sesiones a la vez sobre el mismo clúster, que es exactamente
 * cómo se trabaja en este repositorio. El remedio es que el nombre lleve su
 * hora de nacimiento y que sólo se barra lo que es viejo de verdad: dejar una
 * base muerta sale infinitamente más barato que arrancarle la suya a una
 * corrida viva.
 */
const EDAD_PARA_BARRER_MS = 30 * 60 * 1000;

/** El nombre lleva su hora de nacimiento en base36, y el barrido la lee. */
const nombreEfimero = (): string =>
  `${PREFIJO}${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

/** Milisegundos desde que nació la base, o null si el nombre no lo dice. */
function nacimientoDe(datname: string): number | null {
  const marca = /^mnemosine_plan_ej_([0-9a-z]+)_[0-9a-f]+$/.exec(datname)?.[1];
  if (marca === undefined) return null;
  const ms = parseInt(marca, 36);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

async function main(salida: string): Promise<void> {
  // Known once the disposable database exists; every verdict after that carries it.
  let collation: DatabaseCollation | undefined;
  const escribir = (v: Veredicto): void => fs.writeFileSync(salida, JSON.stringify({ ...v, collation }), 'utf-8');

  // The loader of src/config by itself, not config: the ADMINISTRATION URL has
  // to be decided before there is a `config`, which can only be imported once
  // DATABASE_URL points at the disposable database.
  const { loadEnvFiles } = await import('../config/env-file.js');
  loadEnvFiles();

  const admin =
    process.env.TEST_ADMIN_DATABASE_URL ||
    process.env.MIGRATION_DATABASE_URL ||
    process.env.DATABASE_URL;
  if (!admin) {
    escribir({
      motivo:
        'no hay TEST_ADMIN_DATABASE_URL ni MIGRATION_DATABASE_URL ni DATABASE_URL: el escenario ' +
        'necesita un rol que pueda CREATE DATABASE para montar su base desechable',
    });
    return;
  }

  const { default: pg } = await import('pg');
  const nombre = nombreEfimero();
  const raizAdmin = urlConBase(admin, 'postgres');
  let cliente: InstanceType<typeof pg.Client> | null = null;
  try {
    cliente = new pg.Client({ connectionString: raizAdmin, connectionTimeoutMillis: 5000 });
    await cliente.connect();
  } catch (e) {
    escribir({ motivo: `no se pudo conectar al servidor para crear la base efímera: ${(e as Error).message}` });
    return;
  }

  try {
    // Higiene: una corrida que murió a mitad deja su base. Se barren las
    // huérfanas SIN conexiones abiertas Y con media hora cumplida — ver
    // EDAD_PARA_BARRER_MS: «sin conexiones» a secas incluye a la base que otro
    // hijo acaba de crear y todavía no ha conectado. Una base cuyo nombre no
    // declare su hora de nacimiento se deja estar: sólo puede venir de una
    // versión anterior de este archivo, y quedarse corta en la limpieza es un
    // error mucho más barato que borrar la base de una corrida viva.
    const ahora = Date.now();
    const huerfanas = await cliente.query<{ datname: string }>(
      `SELECT d.datname FROM pg_database d
        WHERE d.datname LIKE $1
          AND NOT EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.datname = d.datname)`,
      [`${PREFIJO}%`]
    );
    for (const h of huerfanas.rows) {
      const nacio = nacimientoDe(h.datname);
      if (nacio === null || ahora - nacio < EDAD_PARA_BARRER_MS) continue;
      await cliente.query(`DROP DATABASE IF EXISTS ${h.datname}`).catch(() => undefined);
    }
    // MNE-001-785: born sorting text as CI's databases do, by the rule of the
    // integration suite. The cluster's own order may be by byte, and then a
    // criterion that asserts an order of text passes here and fails there.
    collation = await createDatabaseSortingAsCi(cliente, nombre, `CREATE DATABASE ${nombre}`);
  } catch (e) {
    escribir({
      motivo:
        `el rol de ${raizAdmin.replace(/:[^:@]*@/, ':***@')} no pudo crear la base efímera: ` +
        `${(e as Error).message}. Sin CREATE DATABASE no hay escenario que sembrar.`,
    });
    await cliente.end().catch(() => undefined);
    return;
  }

  const urlEfimera = urlConBase(admin, nombre);
  // La conexión de administración, ya sin nulos: `limpiar` se llama desde
  // cuatro salidas distintas y ninguna debe cargar con un `!`.
  const raiz = cliente;
  const limpiar = async (): Promise<void> => {
    await raiz.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [nombre]
    ).catch(() => undefined);
    await raiz.query(`DROP DATABASE IF EXISTS ${nombre}`).catch(() => undefined);
    await raiz.end().catch(() => undefined);
  };

  // La migración va en su propio proceso, como en el global-setup de
  // integración: migrate.ts corre al importarse cuando es el módulo principal
  // y tiene su propio pool, así que compartirlo con el nuestro sería atarlos.
  const mig = spawnSync('npx', ['tsx', path.join(RAIZ, 'src', 'database', 'migrate.ts')], {
    cwd: RAIZ,
    encoding: 'utf-8',
    timeout: 180_000,
    env: { ...process.env, DATABASE_URL: urlEfimera, MIGRATION_DATABASE_URL: urlEfimera },
  });
  if (mig.status !== 0) {
    const cola = (mig.stderr || mig.stdout || '').trim().split('\n').slice(-3).join(' · ').slice(0, 300);
    escribir({ motivo: `la migración de la base efímera falló: ${cola || 'sin salida'}` });
    await limpiar();
    return;
  }

  // ------------------------------------------------------------
  // EL ESCENARIO YA ESTÁ MONTADO: A PARTIR DE AQUÍ, MORIR ES ROJO.
  //
  // Lo escribe la auditoría adversarial de S4a, y corrige una fuga del propio
  // contrato de este archivo. La cabecera dice —y `criterioDeConducta` lo
  // repite— que un escenario que NO SE PUDO MONTAR es `no-evaluable` y uno
  // MONTADO cuyo camino revienta es `falla`. La implementación sólo cumplía la
  // segunda mitad para las excepciones lanzadas DENTRO de `prueba.correr`: si
  // el hijo moría antes —al importar un módulo de la aplicación, que es lo que
  // pasa cuando `config` estrena una variable obligatoria, cuando un literal
  // queda mal formado o cuando un export deja de existir— no dejaba veredicto,
  // el padre lo leía como «no llegó a montarse» y `bloqueadoPorEntorno` lo
  // excusaba de `--exigir`. Resultado medido: con el motor de cierre roto al
  // importarse, `plan:status --exigir=E0.1` salía con CÓDIGO 0.
  //
  // El remedio no es adivinar la causa desde el padre: es que el hijo declare
  // el rojo EN CUANTO su base existe y está migrada. Cualquier muerte
  // posterior —importación, OOM, SIGKILL, el timeout de spawnSync— deja este
  // veredicto en pie, y el final lo sobrescribe con las cifras de verdad.
  // ------------------------------------------------------------
  escribir({
    resultados: Object.fromEntries(
      PRUEBAS_DE_CONDUCTA.map((p) => [
        p.id,
        {
          estado: 'falla' as const,
          detalle:
            'la base efímera se creó y migró, y el escenario murió antes de dar veredicto: casi ' +
            'siempre un módulo de la aplicación que revienta AL IMPORTARSE. El escenario SÍ se ' +
            'pudo montar, así que esto es rojo y no «aquí no había instrumento»; corre ' +
            '`npx tsx src/plan/conducta.ts --salida=/tmp/v.json` para ver la excepción entera.',
        },
      ])
    ),
  });

  // AHORA, y sólo ahora, se deja que exista un `config`.
  process.env.DATABASE_URL = urlEfimera;
  process.env.MIGRATION_DATABASE_URL = urlEfimera;

  const app: App = {
    conexion: await import('../database/connection.js'),
    posting: await import('../services/accounting/posting.js'),
    cierre: await import('../services/accounting/period-close.js'),
    informes: await import('../services/reporting/report-service.js'),
    contabilidad: await import('../services/accounting/entity-accounting.js'),
    cuentas: await import('../services/accounting/account-service.js'),
    alcance: await import('../database/scope.js'),
    tipos: await import('../types/index.js'),
    catalogoSat: await import('../services/accounting/sat-chart-import.js'),
    apertura: await import('../services/accounting/opening-balance.js'),
    balanza: await import('../services/sat/anexo24/balanza-service.js'),
    portfolio: await import('../services/portfolio/portfolio-service.js'),
    pendingBoard: await import('../ai/pending-service.js'),
    drafts: await import('../ai/draft-service.js'),
    preRegistrations: await import('../services/xml-ingestion/pre-registration-service.js'),
    policies: await import('../services/policy/policy-service.js'),
    payables: await import('../services/ap/ap-controls.js'),
    payments: await import('../services/payments/payment-service.js'),
    server: await import('../index.js'),
    mounts: await import('../api/rest/montajes.js'),
    settings: await import('../config/index.js'),
    vault: await import('../services/vault/index.js'),
    fiscalCredentials: await import('../services/fiscal-credentials/service.js'),
    satDownload: await import('../services/sat-download/descarga-masiva.js'),
    tieOut: await import('../cli/tie-out-command.js'),
    palette: await import('../cli/palette.js'),
  };

  const { config } = await import('../config/index.js');
  if (config.database.url !== urlEfimera) {
    // El cinturón del cinturón. Si algún import adelantara a `config`, el pool
    // apuntaría a la base de quien corre el comando y este archivo escribiría
    // en un mayor de verdad. Antes que eso, no se mide.
    // ROJO, y no `no-evaluable`: el propio comentario dice que es un fallo del
    // arnés, y un fallo del arnés no puede cobrar la excusa que `--exigir`
    // reserva para las máquinas sin base. El veredicto provisional de arriba ya
    // dice `falla`; aquí sólo se cambia el detalle por el motivo exacto.
    escribir({
      resultados: Object.fromEntries(
        PRUEBAS_DE_CONDUCTA.map((p) => [
          p.id,
          {
            estado: 'falla' as const,
            detalle:
              'el pool de la aplicación no quedó apuntando a la base efímera: el escenario se ' +
              'cancela para no escribir en la base del despacho. Es un fallo del arnés, no del ' +
              'entorno, y por eso es rojo.',
          },
        ])
      ),
    });
    await limpiar();
    return;
  }

  const resultados: Record<string, Resultado> = {};
  for (const prueba of PRUEBAS_DE_CONDUCTA) {
    try {
      resultados[prueba.id] = await prueba.correr(app);
    } catch (e) {
      // Ver la nota de cabecera: con escenario montado, una excepción del
      // camino real es ROJO. Excusarla como «no evaluable» la sacaría de
      // --exigir, que es justo por donde se escapa un mutante vivo.
      resultados[prueba.id] = {
        estado: 'falla',
        detalle: `el camino real reventó dentro del escenario: ${(e as Error).message.slice(0, 260)}`,
      };
    }
  }
  escribir({ resultados });

  await app.posting.drainAttestations(2000).catch(() => undefined);
  await app.conexion.closeDatabase().catch(() => undefined);
  await limpiar();
}

if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  const arg = process.argv.find((a) => a.startsWith('--salida='));
  if (!arg) {
    process.stderr.write('conducta.ts necesita --salida=<archivo.json>\n');
    process.exit(2);
  }
  main(arg.slice('--salida='.length))
    .then(() => process.exit(0))
    .catch((err) => {
      process.stderr.write(`el escenario de conducta reventó: ${(err as Error).stack}\n`);
      process.exit(1);
    });
}
