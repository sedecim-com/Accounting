import type { PolicyThresholds } from './cfdi-decisions.js';
import Decimal from 'decimal.js';
import { query } from '../../database/connection.js';
import { classifyXml, type Classification, type ProposedLine, type SubstitutedBill } from './cfdi-classifier.js';
import type { AccountRole } from './cfdi-taxonomy.js';
import { FIXED_ASSET_ACCOUNT_SQL, NO_ELIGIBLE_SUGGESTION, pickLineAccount } from './expense-line-account.js';
import type { ErrorMessageKey } from '../../utils/errors.js';
import type { BorderRegionDeclaration } from '../jurisdiction/border-region.js';
import { billedConcepts } from './cfdi-facts.js';

// ============================================================
// DEL VEREDICTO AL ASIENTO.
//
// El clasificador declarativo existía completo y probado, y no lo llamaba
// nadie: la ruta viva de ingesta armaba el asiento a mano y mandaba TODO
// el IVA a la 1130 «IVA Acreditable», sin mirar el método de pago. Bajo
// PPD (pago en parcialidades o diferido) el IVA no es acreditable al
// recibir la factura sino al PAGARLA, cuando llega el REP. Cada factura a
// crédito adelantaba así un acreditamiento que todavía no existía.
//
// Este módulo es la costura, y reparte el trabajo entre los dos que ya
// sabían hacerlo:
//
//   · El CLASIFICADOR decide la ESTRUCTURA FISCAL: qué caso es, si el IVA
//     va a acreditable o a pendiente de acreditar, qué retenciones hay y
//     contra qué cuenta de control.
//   · El MAPEO POR RENGLÓN —reglas del inquilino y sugerencias— decide a
//     qué cuenta de gasto va cada concepto, que es más fino que el rol
//     genérico `gasto` del clasificador.
//
// Es decir: la línea de gasto propuesta se ABRE en las del documento; las
// demás (IVA, retenciones, cuenta por pagar) se respetan tal cual. Si la
// suma de los renglones no coincide con el importe que el clasificador
// atribuyó al gasto, la apertura no se hace y queda constancia: preferimos
// una cuenta genérica correcta a un desglose que descuadra.
//
// MNE-001-454: with `revenueLines`, the single revenue line of an issued sale
// is opened the same way, one credit per concept net of its own discount, so
// a person's coding of each line reaches the entry. Nets that do not add up
// to the CFDI's revenue leave the line closed and say so in
// `revenueLinesMismatch`; the caller decides whether to refuse.
// ============================================================

/** Roles cuyo importe se abre en los renglones del documento. */
const ROLES_DE_GASTO = new Set<AccountRole>([
  'gasto',
  'gasto_no_deducible',
  'gasto_anticipado',
  'inventario',
  'activo_fijo',
  'costo_ventas',
]);

/**
 * MNE-001-906 · The expense roles a person's coding of each concept may refine.
 * The non-deductible role is not one of them: an expense the law does not let
 * deduct, with the IVA that goes with it (LIVA art. 5o. fr. I), posts to the
 * account of that role, whatever account its lines are coded to. Opened by
 * line, the answer «non-deductible» moved nothing.
 */
const OPENED_BY_LINE = new Set<AccountRole>([...ROLES_DE_GASTO].filter((role) => role !== 'gasto_no_deducible'));

/**
 * MNE-001-1001 · The roles an answer moves the expense to that sit on the
 * balance sheet. Opened by line, a line coded to an expense account (the
 * vendor's coding of an expense, 6100) takes the account of the role: the
 * answer says the purchase is an asset, and its amount lands where the role
 * says. A line coded to any other account keeps it, and MNE-001-906 judges it.
 * MNE-001-1191: a purchase answered as a fixed asset and coded to another
 * fixed-asset account (1220 computer equipment, next to the role's 1210) is
 * where the answer says, only finer.
 */
const OFF_EXPENSE = new Set<AccountRole>(['gasto_anticipado', 'inventario', 'activo_fijo']);

/**
 * #1508 · Cost of sales takes a line coded to an operating expense the same way: the
 * vendor's coding of an expense (6100) is not where a merchandise purchase posts on
 * direct-cost books. A line coded to another cost-of-sales account (fs_category `cogs`) keeps
 * it: that is a finer cost, not an expense.
 */
const COST_OF_SALES: AccountRole = 'costo_ventas';

/**
 * The one expense role of a classification and its account code, or why there
 * is none. Read under `received_line_without_account = role_generic_account`
 * (MNE-001-553, #684): a line nobody coded takes that account only when the
 * classifier leaves no doubt about which one it is.
 */
export function singleExpenseRole(
  lines: readonly ProposedLine[]
): { role: AccountRole; accountCode: string } | { why: string } {
  const expense = lines.filter((l) => ROLES_DE_GASTO.has(l.role));
  const roles = [...new Set(expense.map((l) => l.role))];
  if (roles.length === 0) return { why: 'the classifier proposes no expense line for this CFDI' };
  if (roles.length > 1) return { why: `the classifier proposes more than one expense role (${roles.join(', ')})` };
  const codes = [...new Set(expense.map((l) => l.accountCode))];
  const code = codes.length === 1 ? codes[0] : null;
  if (!code) return { why: `the role ${roles[0]} has no account in this entity` };
  return { role: roles[0], accountCode: code };
}

export interface RenglonDocumento {
  line_number: number;
  descripcion: string;
  importe: number;
  /** The concept's own discount: each concept opens net of it, since the CFDI's net amount is what posts. */
  discount?: number;
  /** MNE-001-1056: the concept's own VAT (002 transfers); only an expense line that carries the VAT reads it. */
  vat?: number;
  /**
   * MNE-001-494: the concept's own IEPS (003 transfers); only an expense line that carries the IEPS
   * as cost reads it. When no line states one, the IEPS is shared by amount.
   */
  ieps?: number;
  account_id?: string | null;
  suggested_account_id?: string | null;
  cost_center_id?: string;
}

export interface LineaAsiento {
  account_id: string;
  debit_amount: string | null;
  credit_amount: string | null;
  description: string;
  cost_center_id?: string;
  /** MNE-001-894: a line of the document itself (an expense role), which the cent of a conversion may fall on. */
  expense?: true;
}

export interface PlanDeAsiento {
  clasificacion: Classification;
  lineas: LineaAsiento[];
  /** Roles del clasificador sin cuenta resoluble en la entidad. */
  cuentasFaltantes: Array<{ role: AccountRole; code: string | null }>;
  /** Qué se hizo con la línea de gasto: 'abierta' | 'generica' | 'sin_gasto'. */
  desglose: 'abierta' | 'generica' | 'sin_gasto';
  avisos: string[];
  /**
   * F02 · cfdi_periodo_cerrado='periodo_actual': el periodo del documento
   * está cerrado y la política del despacho manda registrar la PÓLIZA en el
   * periodo abierto (la fecha fiscal del documento no cambia — solo la
   * contable). Lo fija planDeAsiento; lo consume quien crea el asiento.
   */
  fechaContableHoy?: boolean;
  /**
   * MNE-001-906: the answers a person gave for this CFDI alone, read from its
   * trail (decision-answers.ts). Set by `planDeAsiento` of the pre-registration
   * service; the door reads them to hold an answer whose entry does not exist yet.
   */
  documentAnswers?: Record<string, string>;
  /** MNE-001-1004: the firm's answer to `capitalized_purchase_not_deductible`, read with `documentAnswers` when they are two or more. */
  capitalizedNotDeductible?: string;
  /**
   * MNE-001-906: the expense roles this plan opened into the document's lines
   * with at least one line coded to an account other than the role's own, and
   * that account's code. The amount of such a role does not land on its account.
   * For a purchase answered as a fixed asset, another fixed-asset account does
   * not count (MNE-001-1191).
   */
  openedOffRoleAccount?: Partial<Record<AccountRole, string>>;
  /**
   * MNE-001-1001: the document lines this plan moved off their expense account
   * onto the account of a balance-sheet role, with that account's id. The door
   * writes the bill's lines the same way, since a credit note reverses them.
   * MNE-001-1191: and those of an expense posted whole on the account of its role.
   */
  movedToRoleAccount?: Array<{ line_number: number; account_id: string }>;
  /**
   * Set when `revenueLines` was asked for and the concepts' nets differ from
   * the CFDI's revenue (SubTotal − Descuento) by more than 0.01: the revenue
   * line was left whole.
   */
  revenueLinesMismatch?: { linesTotal: string; revenueTotal: string };
}

export interface OpcionesPlan {
  entityId: string;
  entityRfc: string;
  xml: string;
  renglones: RenglonDocumento[];
  /** Cuenta de gasto por defecto cuando un renglón no trae la suya. */
  cuentaGastoPorDefecto?: string | null;
  referencia: string;
  vendorExists?: boolean;
  periodOpen?: boolean;
  satStatus?: 'vigente' | 'cancelado' | 'no_encontrado' | 'sin_validar';
  answers?: Record<string, string>;
  /**
   * F02 · E1.3: los umbrales resueltos del PANEL. Sin ellos rigen los
   * DEFAULT_THRESHOLDS — que es exactamente lo que pasaba en producción
   * desde que se diseñó la inyección y nadie la inyectaba: el despacho
   * contestaba umbral_capitalizacion_mxn y no cambiaba nada.
   */
  thresholds?: PolicyThresholds;
  /** MNE-001-742: `false` on an entity that does not keep Mexican books; see `ClassifyOptions.cashBasisVat`. */
  cashBasisVat?: boolean;
  /** MNE-001-1056: `true` on an entity whose purchase tax is cost; see `ClassifyOptions.purchaseTaxIsCost`. */
  purchaseTaxIsCost?: boolean;
  /** MNE-001-894: the entity's functional currency; see `ClassifyOptions.functionalCurrency`. */
  functionalCurrency?: string;
  /** MNE-001-894: the rate the door converts a received CFDI in another currency at; see `ClassifyOptions.foreignRate`. */
  foreignRate?: { rate: string; basis: string };
  /** MNE-001-999: the live bill a received invoice substitutes; see `ClassifyOptions.substitutedBill`. */
  substitutedBill?: SubstitutedBill;
  /** MNE-001-1027: the received invoice that substitutes this one; see `ClassifyOptions.substitutedBy`. */
  substitutedBy?: string;
  /** MNE-001-922: the border region the entity declared; null, none. */
  borderRegion?: BorderRegionDeclaration | null;
  /** #1508: the issuer is a vendor that supplies merchandise for resale; see `ClassifyOptions.merchandiseVendor`. */
  merchandiseVendor?: boolean;
  /**
   * Opens the revenue line of an issued sale by concept. Each credit goes to
   * the first account that exists: the line's `account_id`, `callerAccountId`,
   * `storedDefaultAccountId`, the account of the `ingreso` role. A line's
   * `suggested_account_id` is never read: a suggestion is an expense account.
   */
  revenueLines?: { callerAccountId?: string | null; storedDefaultAccountId?: string | null };
}

/** Códigos de cuenta → id, dentro de la entidad. */
async function resolverCuentas(
  entityId: string,
  codigos: string[]
): Promise<Map<string, string>> {
  if (codigos.length === 0) return new Map();
  const r = await query<{ id: string; code: string }>(
    `SELECT id, code FROM accounts WHERE entity_id = $1 AND code = ANY($2::text[])`,
    [entityId, [...new Set(codigos)]]
  );
  return new Map(r.rows.map((x) => [x.code, x.id]));
}

/** The ids among `ids` of the entity's expense accounts; with `outsideCostOfSales`, those not of cost of sales. */
async function expenseAccounts(entityId: string, ids: string[], outsideCostOfSales = false): Promise<Set<string>> {
  const r = await query<{ id: string }>(
    `SELECT a.id FROM accounts a WHERE a.entity_id = $1 AND a.id = ANY($2::uuid[]) AND a.account_type = 'expense'
        AND NOT ($3::boolean AND a.fs_category IS NOT DISTINCT FROM 'cogs')`,
    [entityId, [...new Set(ids)], outsideCostOfSales]
  );
  return new Set(r.rows.map((x) => x.id));
}

/** The ids among `ids` of the entity's fixed-asset accounts. */
async function fixedAssetAccounts(entityId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const r = await query<{ id: string }>(
    `SELECT a.id FROM accounts a WHERE a.entity_id = $1 AND a.id = ANY($2::uuid[]) AND ${FIXED_ASSET_ACCOUNT_SQL}`,
    [entityId, [...new Set(ids)]]
  );
  return new Set(r.rows.map((x) => x.id));
}

export async function planearAsiento(opts: OpcionesPlan): Promise<PlanDeAsiento> {
  const clasificacion = await classifyXml(opts.xml, {
    entityId: opts.entityId,
    entityRfc: opts.entityRfc,
    vendorExists: opts.vendorExists,
    periodOpen: opts.periodOpen,
    satStatus: opts.satStatus,
    answers: opts.answers,
    thresholds: opts.thresholds,
    cashBasisVat: opts.cashBasisVat,
    purchaseTaxIsCost: opts.purchaseTaxIsCost,
    functionalCurrency: opts.functionalCurrency,
    foreignRate: opts.foreignRate,
    substitutedBill: opts.substitutedBill,
    substitutedBy: opts.substitutedBy,
    borderRegion: opts.borderRegion,
    merchandiseVendor: opts.merchandiseVendor,
  });

  const avisos = [...clasificacion.warnings];
  const cuentasFaltantes: Array<{ role: AccountRole; code: string | null }> = [];

  if (clasificacion.lines.length === 0) {
    return {
      clasificacion, lineas: [], cuentasFaltantes,
      desglose: 'sin_gasto', avisos,
    };
  }

  const porCodigo = await resolverCuentas(
    opts.entityId,
    clasificacion.lines.map((l) => l.accountCode).filter((c): c is string => c !== null)
  );

  // ── ¿Se puede abrir la línea de gasto en los renglones del documento?
  const lineasGasto = clasificacion.lines.filter((l) => OPENED_BY_LINE.has(l.role));
  const importeGasto = lineasGasto.reduce(
    (s, l) => s.plus(l.debit ?? 0).minus(l.credit ?? 0),
    new Decimal(0)
  );
  // MNE-001-908: a line that carries a share of some concepts (the deductible share of a meal) opens
  // each one at that share. The cut is cumulative, at the cent, so the parts add up to the share
  // of the concepts' sum, which is the line's own amount when the concepts add up to the CFDI.
  // MNE-001-1435: a concept billed beside the meal is in no share and keeps its whole amount.
  // Concepts of two roles (merchandise at cost of sales, a banquet on the expense) open the line of each: `line` is its
  // place among them, and a concept in no share is of the first, which carries what no rule of its own names.
  const shares = lineasGasto.flatMap((l, line) => (l.conceptShares ?? []).map((share) => ({ ...share, line })));
  // MNE-001-1435: a concept given away, down to a leftover under a cent, takes none of what is posted.
  const { concepts = [] } = clasificacion.facts;
  const billed = new Set(billedConcepts(concepts));
  const given = opts.renglones.map((r) => {
    const concept = concepts[r.line_number - 1];
    return concept !== undefined && !billed.has(concept);
  });
  // MNE-001-1056: the VAT an expense line carries as cost rides on each concept, by the concept's own
  // VAT (by its amount when no concept states one), exact, before any share: the cents are rounded once, below.
  const vatInCost = lineasGasto.reduce((s, l) => s.plus(l.vatInCost ?? 0), new Decimal(0));
  // CONTRACT: net of the concept's discount, so a discounted CFDI posts on the accounts its lines were coded to (MNE-001-1435).
  const conceptBases = opts.renglones.map((r) => new Decimal(r.importe).minus(r.discount ?? 0));
  const rideOn = (tax: Decimal, ofConcept: (r: RenglonDocumento) => number): Decimal[] => {
    const stated = opts.renglones.map((r, k) => new Decimal(given[k] ? 0 : ofConcept(r)));
    const total = (of: Decimal[]) => of.reduce((s, i) => s.plus(i), new Decimal(0));
    const weights = total(stated).greaterThan(0) ? stated : conceptBases.map((base, k) => (given[k] ? new Decimal(0) : base));
    const whole = total(weights);
    return weights.map((weight) => (whole.greaterThan(0) ? tax.times(weight).div(whole) : new Decimal(0)));
  };
  const vatShares = rideOn(vatInCost, (r) => r.vat ?? 0);
  // MNE-001-494: the IEPS an expense line carries as cost (the panel's IEPS treatment) rides the same way,
  // by each concept's own IEPS, by amount only when no concept states one.
  const iepsInCost = lineasGasto.reduce((s, l) => s.plus(l.iepsInCost ?? 0), new Decimal(0));
  const iepsShares = rideOn(iepsInCost, (r) => r.ieps ?? 0);
  const conceptAmounts = conceptBases.map((i, k) => i.plus(vatShares[k]).plus(iepsShares[k]));
  // The caller resolves an eligible suggestion into `account_id` before it asks (MNE-001-552): the
  // plan reads no accounts' eligibility, so a suggestion alone opens nothing here.
  const cuentaDe = (r: RenglonDocumento) => pickLineAccount(r, opts.cuentaGastoPorDefecto, NO_ELIGIBLE_SUGGESTION);
  // A concept may state fractions of a cent and the ledger takes none: each cut and what is whole are each
  // rounded cumulatively, and the cent those roundings leave goes on the largest line of the same cut, or of what is
  // whole (the check below bounds it): a meal that keeps nothing never takes the cent of the concepts beside it, nor does
  // a concept given away. A cent too many comes out of the largest line that has it, so none is left below zero. They run
  // in the order of what the concepts are and, of two that say the same, of where the firm posts each, its account and its
  // cost centre: the place an issuer gave a concept moves no cent (MNE-001-1435). Two alike in all of it are one amount.
  const cutOf = opts.renglones.map((r) => shares.findIndex((s) => s.lines === null || s.lines.includes(r.line_number)));
  const exact = conceptAmounts.map((amount, k) => (cutOf[k] < 0 ? amount : amount.times(shares[cutOf[k]].share)));
  const lineOf = cutOf.map((cut) => (cut < 0 ? 0 : shares[cut].line));
  const sumaRenglones = exact.reduce((s, i) => s.plus(i), new Decimal(0));
  const byBytes = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const inOrder = opts.renglones.map((_, k) => k).filter((k) => !given[k]).sort((a, b) => {
    const [one, other] = [opts.renglones[a], opts.renglones[b]];
    return byBytes(concepts[one.line_number - 1]?.key ?? '', concepts[other.line_number - 1]?.key ?? '')
      || exact[a].comparedTo(exact[b]) || one.importe - other.importe || byBytes(one.descripcion, other.descripcion)
      || byBytes(cuentaDe(one) ?? '', cuentaDe(other) ?? '') || byBytes(one.cost_center_id ?? '', other.cost_center_id ?? '');
  });
  const running = new Map<number, Decimal>();
  const lineAmounts = exact.map(() => new Decimal(0));
  for (const k of inOrder) {
    const before = running.get(cutOf[k]) ?? new Decimal(0);
    running.set(cutOf[k], before.plus(exact[k]));
    lineAmounts[k] = before.plus(exact[k]).toDecimalPlaces(2).minus(before.toDecimalPlaces(2));
  }
  const settle = (carried: Decimal, among: number[]) => {
    if (among.length === 0) return;
    const largestFirst = [...among].sort((a, b) => exact[b].comparedTo(exact[a]));
    let left = carried.minus(among.reduce((s, k) => s.plus(lineAmounts[k]), new Decimal(0)));
    for (const k of largestFirst) {
      const taken = Decimal.max(left, lineAmounts[k].negated());
      lineAmounts[k] = lineAmounts[k].plus(taken);
      left = left.minus(taken);
    }
  };
  const linesOf = (cut: number) => inOrder.filter((k) => cutOf[k] === cut);
  shares.forEach((share, cut) => settle(new Decimal(share.amount), linesOf(cut)));
  settle(importeGasto.minus(shares.reduce((s, share) => s.plus(share.amount), new Decimal(0))), linesOf(-1));

  // An expense line that is not opened by line posts to the account of its role.
  let desglose: PlanDeAsiento['desglose'] =
    clasificacion.lines.some((l) => ROLES_DE_GASTO.has(l.role)) ? 'generica' : 'sin_gasto';
  if (lineasGasto.length > 0) {
    // The header rounds its concepts by up to a cent, and each cut of a meal, its share and the line, by one more.
    const cuadra = importeGasto.minus(sumaRenglones).abs().lessThanOrEqualTo(new Decimal('0.01').times(1 + shares.length));
    // A line with nothing to post needs no account and is on none (MNE-001-1435): a concept given away, a meal that keeps nothing.
    const todosConCuenta = opts.renglones.every((r, k) => lineAmounts[k].isZero() || cuentaDe(r) !== undefined);
    if (opts.renglones.length > 0 && cuadra && todosConCuenta) {
      desglose = 'abierta';
    } else {
      desglose = 'generica';
      if (opts.renglones.length > 0 && !cuadra) {
        avisos.push(
          `El desglose por renglón no coincide con el gasto del CFDI ` +
            `(renglones ${sumaRenglones.toFixed(2)} vs ${importeGasto.toFixed(2)}): ` +
            `el asiento usa la cuenta genérica del rol para no descuadrar.`
        );
      }
      if (opts.renglones.length > 0 && !todosConCuenta) {
        avisos.push(
          'Hay renglones sin cuenta asignada ni sugerida: el asiento usa la cuenta ' +
            'genérica del rol en vez de un desglose incompleto.'
        );
      }
    }
  }

  // ── The revenue line of an issued sale, opened by concept on request.
  const revenue = clasificacion.lines.filter((l) => l.role === 'ingreso' && l.credit !== null);
  let revenueNets: Decimal[] | null = null;
  let revenueLinesMismatch: PlanDeAsiento['revenueLinesMismatch'];
  if (opts.revenueLines && revenue.length === 1) {
    const revenueTotal = new Decimal(revenue[0].credit ?? 0);
    const nets = opts.renglones.map((r) => new Decimal(r.importe).minus(r.discount ?? 0));
    const residual = revenueTotal.minus(nets.reduce((s, n) => s.plus(n), new Decimal(0)));
    // The line that takes the residual, the last one it does not leave at zero or below; with none, the line is not opened.
    const last = nets.reduce((at, n, i) => (n.greaterThan(0) && n.plus(residual).greaterThan(0) ? i : at), -1);
    if (nets.length === 0 || residual.abs().greaterThan('0.01') || (!residual.isZero() && last < 0)) {
      revenueLinesMismatch = { linesTotal: revenueTotal.minus(residual).toFixed(2), revenueTotal: revenueTotal.toFixed(2) };
      avisos.push(
        `The revenue lines add up to ${revenueLinesMismatch.linesTotal} and the CFDI's revenue ` +
          `(SubTotal − Descuento) is ${revenueLinesMismatch.revenueTotal}: the revenue line was not opened by concept.`
      );
    } else {
      // NOTE: the debit side comes from the CFDI's header and the entry must balance exactly, so a
      // rounding residual of up to one cent stays inside revenue, on the last line that has it to give:
      // a concept given away has no revenue for it to be of, and none is credited below zero (MNE-001-1435).
      if (!residual.isZero()) {
        nets[last] = nets[last].plus(residual);
        avisos.push(
          `Revenue line ${opts.renglones[last].line_number} carries a rounding residual of ` +
            `${residual.toFixed(2)} so the credits add up to the CFDI's SubTotal − Descuento.`
        );
      }
      revenueNets = nets;
    }
  }

  const lineas: LineaAsiento[] = [];
  const openedOffRoleAccount: Partial<Record<AccountRole, string>> = {};
  const movedToRoleAccount: Array<{ line_number: number; account_id: string }> = [];
  for (const propuesta of clasificacion.lines) {
    if (revenueNets && propuesta === revenue[0]) {
      const roleAccount = propuesta.accountCode ? porCodigo.get(propuesta.accountCode) : undefined;
      for (const [i, r] of opts.renglones.entries()) {
        const account =
          r.account_id || opts.revenueLines?.callerAccountId || opts.revenueLines?.storedDefaultAccountId || roleAccount;
        if (!account) {
          if (!cuentasFaltantes.some((c) => c.role === propuesta.role)) {
            cuentasFaltantes.push({ role: propuesta.role, code: propuesta.accountCode });
          }
          continue;
        }
        lineas.push({
          account_id: account,
          debit_amount: null,
          credit_amount: revenueNets[i].toFixed(4),
          description: r.descripcion,
          ...(r.cost_center_id ? { cost_center_id: r.cost_center_id } : {}),
        });
      }
      continue;
    }
    if (desglose === 'abierta' && OPENED_BY_LINE.has(propuesta.role)) {
      // La línea de gasto se abre en los renglones del documento; cada uno
      // conserva su cuenta y su centro de costo.
      const roleAccount = propuesta.accountCode ? porCodigo.get(propuesta.accountCode) : undefined;
      const own = opts.renglones.map((r, k) => ({ r, amount: lineAmounts[k], line: lineOf[k] }))
        .filter(({ line, amount }) => lineasGasto[line] === propuesta && !amount.isZero());
      const coded = own.map(({ r }) => cuentaDe(r) as string);
      const takesExpense = OFF_EXPENSE.has(propuesta.role) || propuesta.role === COST_OF_SALES;
      const expense =
        roleAccount && takesExpense && coded.some((a) => a !== roleAccount)
          ? await expenseAccounts(opts.entityId, coded, propuesta.role === COST_OF_SALES)
          : new Set<string>();
      const accounts = coded.map((a) => (expense.has(a) ? (roleAccount as string) : a));
      const elsewhere = accounts.filter((a) => a !== roleAccount);
      const finer = propuesta.role === 'activo_fijo' ? await fixedAssetAccounts(opts.entityId, elsewhere) : new Set<string>();
      if (propuesta.accountCode && elsewhere.some((a) => !finer.has(a))) {
        openedOffRoleAccount[propuesta.role] = propuesta.accountCode;
      }
      for (const [i, { r, amount }] of own.entries()) {
        if (accounts[i] !== coded[i]) movedToRoleAccount.push({ line_number: r.line_number, account_id: accounts[i] });
        lineas.push({
          account_id: accounts[i],
          debit_amount: amount.toFixed(4),
          credit_amount: null,
          description: r.descripcion,
          ...(r.cost_center_id ? { cost_center_id: r.cost_center_id } : {}),
          expense: true,
        });
      }
      continue;
    }
    const linea = aLineaDeAsiento(propuesta, porCodigo, opts.referencia);
    if (!linea) {
      cuentasFaltantes.push({ role: propuesta.role, code: propuesta.accountCode });
      continue;
    }
    lineas.push(linea);
  }

  // MNE-001-1191: an expense posted whole is on one account, whatever its lines were coded to. A split
  // meal has two, and its lines say the deductible part's, as when that part is opened by line.
  // CONTRACT (MNE-001-1435): a concept that keeps nothing of its amount is on the non-deductible account, beside others as
  // alone. One that nothing refuses (a courtesy, a fraction of a cent carried whole) is not.
  const keepsNothing = (k: number) =>
    !given[k] && lineAmounts[k].isZero() && !conceptAmounts[k].isZero() && (cutOf[k] >= 0 || lineasGasto.length === 0);
  const refusedCode = clasificacion.lines.find((l) => l.role === 'gasto_no_deducible')?.accountCode;
  const refusedAccount = refusedCode ? porCodigo.get(refusedCode) : undefined;
  if (desglose !== 'sin_gasto') {
    const whole = lineasGasto.length > 0 ? lineasGasto : clasificacion.lines.filter((l) => ROLES_DE_GASTO.has(l.role));
    for (const [k, r] of opts.renglones.entries()) {
      if (refusedAccount && keepsNothing(k)) {
        if (cuentaDe(r) !== refusedAccount) movedToRoleAccount.push({ line_number: r.line_number, account_id: refusedAccount });
        continue;
      }
      // Of several lines, each concept is of its own, and one given away is of none.
      if (desglose === 'abierta' || (whole.length > 1 && lineAmounts[k].isZero())) continue;
      const code = whole[whole.length > 1 ? lineOf[k] : 0]?.accountCode;
      const account = code ? porCodigo.get(code) : undefined;
      if (account && cuentaDe(r) !== account) movedToRoleAccount.push({ line_number: r.line_number, account_id: account });
    }
  }

  // A concept given away, or a meal that keeps no deductible share, has no amount to post, and a line of 0.00 is no line.
  return {
    clasificacion, lineas: lineas.filter((l) => !new Decimal(l.debit_amount ?? l.credit_amount ?? 0).isZero()), cuentasFaltantes, desglose, avisos, openedOffRoleAccount, movedToRoleAccount,
    ...(revenueLinesMismatch ? { revenueLinesMismatch } : {}),
  };
}

function aLineaDeAsiento(
  propuesta: ProposedLine,
  porCodigo: Map<string, string>,
  referencia: string
): LineaAsiento | null {
  const id = propuesta.accountCode ? porCodigo.get(propuesta.accountCode) : undefined;
  if (!id) return null;
  return {
    account_id: id,
    debit_amount: propuesta.debit === null ? null : new Decimal(propuesta.debit).toFixed(4),
    credit_amount: propuesta.credit === null ? null : new Decimal(propuesta.credit).toFixed(4),
    description: `${propuesta.description} — ${referencia}`,
    ...(ROLES_DE_GASTO.has(propuesta.role) ? { expense: true as const } : {}),
  };
}

/**
 * ¿El plan se puede contabilizar sin intervención?
 *
 * Se exige un veredicto 'ready' Y que todas las cuentas resolvieran: un rol
 * mapeado a un código que la entidad no tiene produce un asiento incompleto,
 * y un asiento incompleto no descuadra por casualidad —descuadra siempre—.
 */
export function planContabilizable(plan: PlanDeAsiento): { ok: boolean; motivo: string | ErrorMessageKey } {
  if (plan.clasificacion.verdict !== 'ready') {
    return { ok: false, motivo: plan.clasificacion.reason };
  }
  if (plan.cuentasFaltantes.length > 0) {
    const faltan = plan.cuentasFaltantes
      .map((c) => `${c.role}${c.code ? ` (${c.code})` : ''}`)
      .join(', ');
    return { ok: false, motivo: { key: 'error.CFDI_REQUIERE_DECISION.missing_accounts', params: { missing: faltan } } };
  }
  const cargos = plan.lineas.reduce((s, l) => s.plus(l.debit_amount ?? 0), new Decimal(0));
  const abonos = plan.lineas.reduce((s, l) => s.plus(l.credit_amount ?? 0), new Decimal(0));
  if (!cargos.equals(abonos)) {
    return {
      ok: false,
      motivo: {
        key: 'error.CFDI_REQUIERE_DECISION.unbalanced',
        params: { debits: cargos.toFixed(2), credits: abonos.toFixed(2) },
      },
    };
  }
  return { ok: true, motivo: plan.clasificacion.reason };
}
