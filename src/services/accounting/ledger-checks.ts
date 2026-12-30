import type pg from 'pg';
import { query } from '../../database/connection.js';
import { ValidationError, textIn } from '../../utils/errors.js';
import type { MessageParams, TranslationKey } from '../../i18n/index.js';
import { resolvePeriod } from './fiscal-calendar-service.js';
import { resolveAccount } from './account-service.js';

// ============================================================
// F01 · LEDGER CHECKS — verificaciones nombradas y enumerables
//
// El modelo es `hledger check`: un solo comando, un registro de
// verificaciones con nombre, `--check a,b` corre exactamente ésas y
// sin bandera corren las bloqueantes. Hasta ahora el único checklist
// del mayor era el del cierre (fijo, dentro de getPeriodCloseStatus)
// y la integridad global vivía en doctor (checkLedgerIntegrity, sin
// alcance por entidad ni detalle por cuenta). Aquí las verificaciones
// son POR ENTIDAD y devuelven filas señalables, no un conteo.
//
//   balance      (bloqueante)  tres contrastes sobre account_balances:
//                debit/credit ≠ Σ líneas posteadas, el invariante que la
//                tabla declara (ending = beginning + cargos − abonos) y el
//                encadenamiento ending(N) = beginning(N+1) tras un cierre duro
//   audit-trail  (bloqueante)  posteados sin fila 'post' en audit_log
//   year-sweep   (blocking)    income or expense posted to a sealed fiscal
//                year after its sweep (MNE-001-662, see checkYearSweep)
//   continuity   (advertencia) huecos en la serie anual del folio —
//                desde R3 el contador solo se consume si la transacción
//                comete, así que un hueco es un hecho raro que merece
//                mirada, no una alarma
// ============================================================

export interface LedgerFinding {
  check: string;
  severity: 'blocking' | 'warning';
  referencia: string;
  detalle: string;
  /**
   * When present, the detail text is the English of this catalogue key: each human
   * surface paints it in its reader's language (no service imports the
   * language, see the E4.2 criterion report-labels-come-from-the-catalog).
   */
  detail_key?: TranslationKey;
  detail_params?: MessageParams;
}

/** The detail of a finding by key: its English, and the key a surface renders (#1373). */
const detailByKey = (
  key: TranslationKey,
  params: MessageParams
): Pick<LedgerFinding, 'detalle' | 'detail_key' | 'detail_params'> => ({
  detalle: textIn({ key, params }, 'en'),
  detail_key: key,
  detail_params: params,
});

export const LEDGER_CHECK_NAMES = ['balance', 'audit-trail', 'continuity', 'year-sweep'] as const;
export type LedgerCheckName = (typeof LEDGER_CHECK_NAMES)[number];
const BLOQUEANTES: LedgerCheckName[] = ['balance', 'audit-trail', 'year-sweep'];

export interface LedgerCheckFilters {
  /** Código de cuenta: acota `balance` a una sola cuenta. */
  account?: string;
  /** Nombre (o fragmento) del periodo fiscal: acota `balance`. */
  period?: string;
  /**
   * The id of a period about to close (not a CLI flag): `year-sweep` then names
   * only the sealed years that period follows in books order, the ones whose
   * swept result it inherits.
   */
  closing?: string;
}

/**
 * Los filtros se RESUELVEN, no se interpolan.
 *
 * `balance` devuelve sólo los renglones descuadrados, así que un filtro que no
 * casa nada y un mayor sano dan exactamente lo mismo —cero filas—, y arriba eso
 * se imprime como «✔ el mayor pasa las verificaciones bloqueantes» con salida 0.
 * Un `ILIKE '%lo que sea%'` convertía cualquier forma no prevista en un visto
 * bueno silencioso: con `account_balances` corrompido a propósito, `--period
 * 2026-08` salía con 0 y daba el visto bueno mientras la misma corrida sin
 * bandera salía con 4 y nombraba el descuadre. Quien copiara esa línea antes de
 * cerrar el mes cerraba creyendo que había comprobado la integridad.
 *
 * `resolvePeriod` es el resolvedor que la casa ya tiene para esto —acepta uuid,
 * «2026-08» y cualquier parte inequívoca del nombre, y rehúsa el match ambiguo
 * en vez de tomar el primero—, y nació justamente porque `close -p` podía
 * cerrar en silencio un mes distinto del que se quería. Es el mismo fallo, así
 * que se usa el mismo remedio: aquí ya no se compara texto, se filtra por id.
 * Un filtro que no existe lanza NotFoundError —igual que en el resto del
 * sistema— en vez de estrenar un universo vacío y llamarlo limpio.
 */
async function checkBalance(entityId: string, f: LedgerCheckFilters): Promise<LedgerFinding[]> {
  const accountId = f.account ? (await resolveAccount(entityId, f.account)).id : null;
  const periodId = f.period ? (await resolvePeriod(entityId, f.period)).id : null;

  return [
    ...(await balanceContraLineas(entityId, accountId, periodId)),
    ...(await balanceInvarianteDeclarado(entityId, accountId, periodId)),
    ...(await balanceEncadenamiento(entityId, accountId, periodId)),
  ];
}

/** account_balances.debit_total/credit_total contra la suma de líneas posteadas. */
async function balanceContraLineas(
  entityId: string,
  accountId: string | null,
  periodId: string | null
): Promise<LedgerFinding[]> {
  const cond: string[] = [];
  const params: unknown[] = [entityId];
  let i = 2;
  if (accountId) {
    cond.push(`a.id = $${i++}`);
    params.push(accountId);
  }
  if (periodId) {
    cond.push(`fp.id = $${i++}`);
    params.push(periodId);
  }
  const extra = cond.length > 0 ? ` AND ${cond.join(' AND ')}` : '';
  const result = await query<{
    code: string; period_name: string; ab_d: string; ab_c: string; l_d: string; l_c: string;
  }>(
    `SELECT a.code, fp.period_name,
            COALESCE(ab.debit_total, 0)::text AS ab_d, COALESCE(ab.credit_total, 0)::text AS ab_c,
            COALESCE(l.d, 0)::text AS l_d, COALESCE(l.c, 0)::text AS l_c
       FROM accounts a
       JOIN fiscal_periods fp ON fp.entity_id = a.entity_id
       LEFT JOIN account_balances ab
         ON ab.account_id = a.id AND ab.fiscal_period_id = fp.id
       LEFT JOIN (
         SELECT jel.account_id, je.fiscal_period_id,
                SUM(jel.debit_amount) AS d, SUM(jel.credit_amount) AS c
           FROM journal_entry_lines jel
           JOIN journal_entries je ON je.id = jel.journal_entry_id
          WHERE je.status = 'posted' AND je.entity_id = $1
          GROUP BY jel.account_id, je.fiscal_period_id
       ) l ON l.account_id = a.id AND l.fiscal_period_id = fp.id
      WHERE a.entity_id = $1${extra}
        AND (COALESCE(ab.debit_total, 0)  IS DISTINCT FROM COALESCE(l.d, 0)
          OR COALESCE(ab.credit_total, 0) IS DISTINCT FROM COALESCE(l.c, 0))
      ORDER BY a.code, fp.start_date
      LIMIT 100`,
    params
  );
  return result.rows.map((r) => ({
    check: 'balance',
    severity: 'blocking' as const,
    referencia: `${r.code} · ${r.period_name}`,
    ...detailByKey('ledger.check.balance.lines_differ', {
      balance_debit: r.ab_d, balance_credit: r.ab_c, lines_debit: r.l_d, lines_credit: r.l_c,
    }),
  }));
}

/**
 * EL INVARIANTE QUE LA TABLA DECLARA Y NADIE COMPROBABA.
 *
 * `account_balances` promete —en el comentario de carryForwardBalances, y en
 * todo el código que la lee— que ending = beginning + debit − credit, en signo
 * deudor-positivo. `balance` sólo contrastaba debit_total/credit_total contra
 * las líneas, así que inyectar 99 999 en `ending_balance` devolvía CERO
 * hallazgos. No es una columna de adorno: es la que el cierre escribe y la que
 * el ejercicio siguiente HEREDA como saldo inicial, de modo que una mentira
 * aquí sale por el saldo inicial del año que viene, ya con los estados
 * firmados.
 *
 * (F06b cerró la deriva SIMÉTRICA en debit/credit —sumar lo mismo a los dos
 * lados no descuadra el par—. Ésta es otra columna y otro invariante.)
 */
async function balanceInvarianteDeclarado(
  entityId: string,
  accountId: string | null,
  periodId: string | null
): Promise<LedgerFinding[]> {
  const cond: string[] = [];
  const params: unknown[] = [entityId];
  let i = 2;
  if (accountId) {
    cond.push(`a.id = $${i++}`);
    params.push(accountId);
  }
  if (periodId) {
    cond.push(`fp.id = $${i++}`);
    params.push(periodId);
  }
  const extra = cond.length > 0 ? ` AND ${cond.join(' AND ')}` : '';
  const result = await query<{
    code: string; period_name: string; b: string; d: string; c: string; e: string; esperado: string;
  }>(
    `SELECT a.code, fp.period_name,
            ab.beginning_balance::text AS b, ab.debit_total::text AS d,
            ab.credit_total::text AS c, ab.ending_balance::text AS e,
            (ab.beginning_balance + ab.debit_total - ab.credit_total)::text AS esperado
       FROM account_balances ab
       JOIN accounts a ON a.id = ab.account_id
       JOIN fiscal_periods fp ON fp.id = ab.fiscal_period_id
      WHERE a.entity_id = $1 AND fp.entity_id = $1${extra}
        AND ab.ending_balance IS DISTINCT FROM
            (ab.beginning_balance + ab.debit_total - ab.credit_total)
      ORDER BY a.code, fp.start_date
      LIMIT 100`,
    params
  );
  return result.rows.map((r) => ({
    check: 'balance',
    severity: 'blocking' as const,
    referencia: `${r.code} · ${r.period_name}`,
    ...detailByKey('ledger.check.balance.ending_differs', {
      ending: r.e, beginning: r.b, debits: r.d, credits: r.c, expected: r.esperado,
    }),
  }));
}

/**
 * EL ENCADENAMIENTO ENTRE PERIODOS: ending(N) = beginning(N+1).
 *
 * Es el arrastre lo que se está verificando, y por eso el alcance es exacto:
 *
 *  - sólo desde un periodo con cierre DURO ('hard_close' o 'locked'), porque
 *    es el cierre duro el que corre carryForwardBalances. Exigirlo en un
 *    periodo abierto marcaría como rota una cadena que todavía no se ha
 *    tendido;
 *  - sólo cuentas de balance, porque las de resultados NO arrastran: guardan
 *    actividad del periodo y el cierre del ejercicio las barre. Pedirles
 *    encadenamiento produciría un hallazgo por cada cuenta de resultados con
 *    movimiento, que es ruido, no un descuadre.
 *
 * "Next" follows the books' order, (start_date, period_number), the same one
 * the carry-forward follows: December links to period 13, which starts on
 * December 31, and period 13 to January (#304, #99). Jumping from December
 * straight to January flagged every period-13 adjustment as a broken chain.
 *
 * El siguiente periodo puede no tener renglón (el arrastre no siembra los
 * finales en cero): ausencia se lee como inicial 0, que es lo que el auxiliar
 * también muestra.
 */
async function balanceEncadenamiento(
  entityId: string,
  accountId: string | null,
  periodId: string | null
): Promise<LedgerFinding[]> {
  const cond: string[] = [];
  const params: unknown[] = [entityId];
  let i = 2;
  if (accountId) {
    cond.push(`a.id = $${i++}`);
    params.push(accountId);
  }
  if (periodId) {
    // Cualquiera de los dos extremos: quien filtra por «2026-08» quiere ver
    // tanto el eslabón que sale de agosto como el que debía llegar a agosto.
    cond.push(`(fp.id = $${i} OR sig.id = $${i})`);
    i++;
    params.push(periodId);
  }
  const extra = cond.length > 0 ? ` AND ${cond.join(' AND ')}` : '';
  const result = await query<{
    code: string; period_name: string; sig_name: string; e: string; b: string;
  }>(
    `SELECT a.code, fp.period_name, sig.period_name AS sig_name,
            ab.ending_balance::text AS e,
            COALESCE(sab.beginning_balance, 0)::text AS b
       FROM account_balances ab
       JOIN accounts a ON a.id = ab.account_id
       JOIN fiscal_periods fp ON fp.id = ab.fiscal_period_id
       JOIN LATERAL (
         SELECT x.id, x.period_name
           FROM fiscal_periods x
          WHERE x.entity_id = fp.entity_id
            AND (x.start_date, x.period_number) > (fp.start_date, fp.period_number)
          ORDER BY x.start_date ASC, x.period_number ASC
          LIMIT 1
       ) sig ON true
       LEFT JOIN account_balances sab
         ON sab.account_id = ab.account_id AND sab.fiscal_period_id = sig.id
      WHERE a.entity_id = $1 AND fp.entity_id = $1${extra}
        AND fp.status IN ('hard_close', 'locked')
        AND a.account_type IN ('asset', 'liability', 'equity',
                               'contra_asset', 'contra_liability', 'contra_equity')
        AND ab.ending_balance IS DISTINCT FROM COALESCE(sab.beginning_balance, 0)
      ORDER BY a.code, fp.start_date
      LIMIT 100`,
    params
  );
  return result.rows.map((r) => ({
    check: 'balance',
    severity: 'blocking' as const,
    referencia: `${r.code} · ${r.period_name} → ${r.sig_name}`,
    ...detailByKey('ledger.check.balance.carry_broken', {
      period: r.period_name, ending: r.e, next: r.sig_name, beginning: r.b,
    }),
  }));
}

async function checkAuditTrail(entityId: string): Promise<LedgerFinding[]> {
  const result = await query<{ entry_number: string; posted_date: string | null }>(
    `SELECT je.entry_number, je.posted_date::text AS posted_date
       FROM journal_entries je
      WHERE je.entity_id = $1 AND je.status = 'posted'
        AND NOT EXISTS (
          SELECT 1 FROM audit_log a
           WHERE a.entity_type = 'journal_entries' AND a.entity_id = je.id AND a.action = 'post'
        )
      ORDER BY je.posted_date
      LIMIT 100`,
    [entityId]
  );
  return result.rows.map((r) => ({
    check: 'audit-trail',
    severity: 'blocking' as const,
    referencia: r.entry_number,
    ...detailByKey('ledger.check.audit_trail.no_author', { dated: r.posted_date ? 'yes' : 'no', posted: r.posted_date ?? '' }),
  }));
}

async function checkContinuity(entityId: string): Promise<LedgerFinding[]> {
  // Por serie anual (JE-AAAA): #distintos vs (máx − mín + 1). Barato y sin
  // materializar la serie completa; el detalle fino es trabajo del auditor.
  const result = await query<{ serie: string; n: string; esperados: string }>(
    `SELECT substring(entry_number from '^JE-\\d{4}') AS serie,
            COUNT(DISTINCT split_part(entry_number, '-', 3)::bigint)::text AS n,
            (MAX(split_part(entry_number, '-', 3)::bigint)
             - MIN(split_part(entry_number, '-', 3)::bigint) + 1)::text AS esperados
       FROM journal_entries
      WHERE entity_id = $1 AND entry_number ~ '^JE-\\d{4}-\\d+$'
      GROUP BY 1
     HAVING COUNT(DISTINCT split_part(entry_number, '-', 3)::bigint)
          < MAX(split_part(entry_number, '-', 3)::bigint)
          - MIN(split_part(entry_number, '-', 3)::bigint) + 1
      ORDER BY 1`,
    [entityId]
  );
  return result.rows.map((r) => ({
    check: 'continuity',
    severity: 'warning' as const,
    referencia: r.serie,
    ...detailByKey('ledger.check.continuity.gaps', { found: r.n, expected: r.esperados }),
  }));
}

/**
 * MNE-001-662 (#602). INCOME OR EXPENSE POSTED TO A SEALED YEAR AFTER ITS SWEEP.
 *
 * A fiscal year is sealed when its last period (the highest period_number:
 * period 13, or December in a year that kept twelve) is 'hard_close' or
 * 'locked' (`isFiscalYearSealed`); that hard close posted the sweep into
 * equity with what the ledger held at that moment, and stamped `hard_close_date`. A month that is not
 * hard-closed still takes entries (validation.ts, a soft close only warns), so
 * an entry posted to another period of that year afterwards is outside the
 * swept result. `fiscal_years.status` does not mark the seal: under
 * `year_seal_with_unsealed_months` = 'accept_unsealed' the year stays 'open'.
 *
 * Two conditions, both needed, in one statement bounded by the entity:
 *  - the entry was posted after the seal (`posted_date > hard_close_date`)
 *    to another period of that year, and moves a revenue or expense account,
 *    the universe the sweep sweeps. The sealing period itself never qualifies:
 *    it takes entries only while it is not sealed, and the seal that follows
 *    sweeps them;
 *  - that account's balance over the year is not zero any more. So a late
 *    entry and its reversal pass, a new sweep (the period closed again) passes,
 *    and a residue the firm accepted at the seal (the unswept-result policy
 *    set to warn) with no late posting on it is not reopened here.
 *
 * With `closing`, only the sealed years before that period: the months of the
 * same year still close, so the late entry can be fixed and the seal redone.
 */
async function checkYearSweep(entityId: string, f: LedgerCheckFilters): Promise<LedgerFinding[]> {
  const rows = await findLatePostings(entityId, { closing: f.closing });
  return rows.map((r) => ({
    check: 'year-sweep',
    severity: 'blocking' as const,
    referencia: r.entry_number,
    // The English of `ledger.check.year_sweep.found`, which the spec pins to en.ts.
    detalle:
      `posted to ${r.period_name} on ${r.posted}, after ${r.sealed} swept the fiscal year on ${r.sealed_at}: ` +
      `${r.accounts} no longer agree with that sweep. Close ${r.sealed} again (period reopen, then close twice), ` +
      'or reverse the entry',
    detail_key: 'ledger.check.year_sweep.found' as const,
    detail_params: {
      period: r.period_name, posted: r.posted, sealed: r.sealed, sealed_at: r.sealed_at, accounts: r.accounts,
    },
  }));
}

/**
 * WHEN A FISCAL YEAR IS SEALED: its last period (the highest period_number) is
 * 'hard_close' or 'locked'. The one definition (MNE-001-1300), as a SQL
 * predicate over a row of `fiscal_periods`: TRUE only for the last period of a
 * sealed year. Never `fiscal_years.status`, which stays 'open' when the year
 * was sealed over months that are not (see checkYearSweep above). A year whose
 * last period was reopened is not sealed until it is closed again.
 *
 * It does not bound the entity by itself: the caller's query does.
 *
 * @param alias alias of `fiscal_periods` in the query.
 */
export function isFiscalYearSealed(alias: string): string {
  // Interpolated, since an identifier cannot be a parameter: validated for that.
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) {
    throw new Error(`Invalid table alias for the sealed-year predicate: ${JSON.stringify(alias)}`);
  }
  return (
    `(${alias}.status IN ('hard_close', 'locked')
      AND NOT EXISTS (SELECT 1 FROM fiscal_periods later
                       WHERE later.entity_id = ${alias}.entity_id AND later.fiscal_year_id = ${alias}.fiscal_year_id
                         AND later.period_number > ${alias}.period_number))`
  );
}

/** One entry `year-sweep` names: posted to a sealed year after its sweep. */
export interface LatePosting {
  entry_number: string;
  period_name: string;
  /** YYYY-MM-DD */
  posted: string;
  /** The period whose hard close swept the year. */
  sealed: string;
  /** YYYY-MM-DD */
  sealed_at: string;
  /** The revenue and expense codes it moved, comma-separated. */
  accounts: string;
}

/**
 * The statement behind `year-sweep` (see checkYearSweep for the rule), so the
 * check and `restorePeriodStatus` (MNE-001-781) share one definition of «posted
 * after the sweep». `sealedBy` keeps only the year that period seals; `client` is
 * the caller's transaction client, which sees what it already wrote.
 */
export async function findLatePostings(
  entityId: string,
  scope: { closing?: string; sealedBy?: string },
  client?: pg.PoolClient
): Promise<LatePosting[]> {
  const sql =
    `WITH sealed AS (
       SELECT last.id, last.fiscal_year_id, last.period_name, last.hard_close_date
         FROM fiscal_periods last
        WHERE last.entity_id = $1
          AND ${isFiscalYearSealed('last')} AND last.hard_close_date IS NOT NULL
          AND ($3::uuid IS NULL OR last.id = $3::uuid)
          AND ($2::uuid IS NULL OR EXISTS (
                SELECT 1 FROM fiscal_periods c
                 WHERE c.id = $2::uuid AND c.entity_id = $1
                   AND (c.start_date, c.period_number) > (last.start_date, last.period_number)))
     ), late AS (
       SELECT DISTINCT s.id AS sealed_id, s.period_name AS sealed, s.hard_close_date, je.id AS entry_id, je.entry_number,
              je.posted_date, fp.period_name, jel.account_id
         FROM sealed s
         JOIN fiscal_periods fp ON fp.entity_id = $1 AND fp.fiscal_year_id = s.fiscal_year_id AND fp.id <> s.id
         JOIN journal_entries je
           ON je.entity_id = $1 AND je.fiscal_period_id = fp.id AND je.status = 'posted'
          AND je.posted_date > s.hard_close_date
         JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
         JOIN accounts a ON a.id = jel.account_id AND a.entity_id = $1 AND a.account_type IN ('revenue', 'expense')
     ), unswept AS (
       SELECT s.id AS sealed_id, ab.account_id
         FROM sealed s
         JOIN fiscal_periods fp ON fp.entity_id = $1 AND fp.fiscal_year_id = s.fiscal_year_id
         JOIN account_balances ab ON ab.fiscal_period_id = fp.id AND ab.entity_id = $1
        WHERE ab.account_id IN (SELECT l.account_id FROM late l WHERE l.sealed_id = s.id)
        GROUP BY s.id, ab.account_id
       HAVING SUM(ab.debit_total - ab.credit_total) <> 0
     )
     SELECT l.entry_number, l.period_name, l.sealed,
            to_char(l.posted_date, 'YYYY-MM-DD') AS posted,
            to_char(l.hard_close_date, 'YYYY-MM-DD') AS sealed_at,
            string_agg(a.code, ', ' ORDER BY a.code COLLATE "C") AS accounts
       FROM late l
       JOIN unswept u ON u.sealed_id = l.sealed_id AND u.account_id = l.account_id
       JOIN accounts a ON a.id = l.account_id
      GROUP BY l.sealed_id, l.sealed, l.hard_close_date, l.entry_id, l.entry_number, l.period_name, l.posted_date
      ORDER BY l.posted_date, l.entry_number COLLATE "C"
      LIMIT 100`;
  const params = [entityId, scope.closing ?? null, scope.sealedBy ?? null];
  const result = client ? await client.query<LatePosting>(sql, params) : await query<LatePosting>(sql, params);
  return result.rows;
}

const RUNNERS: Record<LedgerCheckName, (entityId: string, f: LedgerCheckFilters) => Promise<LedgerFinding[]>> = {
  balance: checkBalance,
  'audit-trail': (e) => checkAuditTrail(e),
  continuity: (e) => checkContinuity(e),
  'year-sweep': checkYearSweep,
};

/** Sin nombres corre las BLOQUEANTES (el contrato del catálogo). */
export async function runLedgerChecks(
  entityId: string,
  nombres: string[] | undefined,
  filtros: LedgerCheckFilters = {}
): Promise<LedgerFinding[]> {
  const pedidos = nombres?.length ? nombres : BLOQUEANTES;
  const desconocidos = pedidos.filter((n) => !(LEDGER_CHECK_NAMES as readonly string[]).includes(n));
  if (desconocidos.length > 0) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.ledger_check_unknown',
      params: { unknown: desconocidos.join(', '), known: LEDGER_CHECK_NAMES.join(', ') },
    });
  }
  const resultados: LedgerFinding[] = [];
  for (const nombre of pedidos as LedgerCheckName[]) {
    resultados.push(...(await RUNNERS[nombre](entityId, filtros)));
  }
  return resultados;
}

// ============================================================
// F01 · BORRADORES VIEJOS — el bloqueo número uno del cierre
//
// getPeriodCloseStatus los CUENTA; aquí se LISTAN con edad, que es lo
// que un cierre necesita para repartir trabajo. Población: pólizas
// (journal_entries en draft/pending_approval) — NO ai_drafts, que es
// otra cola con otro ciclo y ya tiene superficie propia.
// ============================================================

export interface BorradorViejo {
  entry_number: string;
  description: string;
  status: string;
  created_at: string;
  edad_dias: number;
  period_name: string | null;
}

export async function listStaleDrafts(
  entityId: string,
  opts: { days?: number; period?: string } = {}
): Promise<BorradorViejo[]> {
  const dias = opts.days ?? 30;
  if (!Number.isFinite(dias) || dias < 0) {
    throw new ValidationError(`--days ilegible: "${opts.days}".`);
  }
  const cond: string[] = [
    'je.entity_id = $1',
    "je.status IN ('draft', 'pending_approval')",
    `je.created_at < NOW() - ($2 || ' days')::interval`,
  ];
  const params: unknown[] = [entityId, String(dias)];
  if (opts.period) {
    // Por id, como en `balance` y por lo mismo: una lista vacía y «no hay
    // borradores viejos» se imprimen igual, así que un filtro que no casaba
    // ningún periodo tranquilizaba en vez de avisar.
    const periodo = await resolvePeriod(entityId, opts.period);
    cond.push('fp.id = $3');
    params.push(periodo.id);
  }
  const result = await query<BorradorViejo>(
    `SELECT je.entry_number, je.description, je.status,
            je.created_at::text AS created_at,
            FLOOR(EXTRACT(EPOCH FROM (NOW() - je.created_at)) / 86400)::int AS edad_dias,
            fp.period_name
       FROM journal_entries je
       LEFT JOIN fiscal_periods fp ON fp.id = je.fiscal_period_id
      WHERE ${cond.join(' AND ')}
      ORDER BY je.created_at
      LIMIT 500`,
    params
  );
  return result.rows;
}
