import { query } from '../../database/connection.js';
import { concordanciaSombra } from '../../ai/shadow-verdicts.js';
import { getPolicySpec, specIn } from './pending-catalog.js';
import { JURISDICTIONS, type JurisdictionCode } from '../jurisdiction/jurisdiction.js';
import { FLOOR_SOMBRA_ACUERDO, FLOOR_SOMBRA_DIAS, FLOOR_SOMBRA_VEREDICTOS } from '../../ai/floor.js';
import { legalParameterAt, LegalParameterUnavailableError, notInForce } from '../jurisdiction/legal-parameters.js';
import { LAW_KEYS } from '../xml-ingestion/cfdi-decisions.js';

// ============================================================
// POLICY IMPACT PREVIEW
// A policy question asked in the abstract ("what threshold do you
// want?") is hard to answer well. The same question asked against
// the company's own data ("with $20,000 I would have interrupted
// you 8 times last year; with $50,000, twice") is a decision the
// accountant can actually make.
//
// Every preview degrades to silence: with no history there is
// nothing useful to say, and inventing an example would be worse
// than saying nothing.
// ============================================================

/**
 * What a preview needs to speak: wording by key and figures by the formatter,
 * both already bound to the reader's language by the EDGE (CLI, API, agent).
 * NOTE: no file under `src/services` imports the language catalog, because a
 * service can only resolve the language of the PROCESS and the API negotiates
 * it per request (plan criterion `report-labels-come-from-the-catalog`).
 */
export interface PreviewText {
  /** The message under `key` (a `policy_preview.*` key), params filled in. */
  t(key: string, params?: Readonly<Record<string, string | number>>): string;
  /** A whole-unit amount of money in `currency`. */
  money(amount: number, currency: string): string;
  /** A number with the reader's separators. */
  number(value: number, options?: { minimumFractionDigits?: number; maximumFractionDigits?: number }): string;
  /** A proportion (0.75) as a percentage in the reader's convention ("75%"). */
  percent(ratio: number, options?: { minimumFractionDigits?: number; maximumFractionDigits?: number }): string;
}

export interface PreviewContext {
  entityId: string;
  tenantId: string;
  currency: string;
  text: PreviewText;
  /** The fiscal jurisdiction the panel is read for (the row's `asked_jurisdiction`); MNE-001-325. */
  jurisdiction?: string | null;
}

/** Lines to show under "In your data:". Empty = nothing to show. */
export type PreviewFn = (ctx: PreviewContext) => Promise<string[]>;

// Wording by key (`policy_preview.*`) and figures by the formatter: no plural
// by ternary, no hand-written `$`, no pinned `en-US`. Both come from
// `ctx.text`, which the edge binds to the reader's language.
const money = (ctx: PreviewContext, n: number): string => ctx.text.money(n, ctx.currency);
const pct = (ctx: PreviewContext, part: number, whole: number): string =>
  ctx.text.percent(Math.round((part / whole) * 100) / 100);

/**
 * The figures a preview probes are the catalog's own options, read from it:
 * adding an option to the key adds its line here, and the preview cannot
 * drift from what the accountant is offered.
 */
function optionAmounts(key: string, jurisdiction?: string | null): number[] {
  const spec = getPolicySpec(key);
  return (spec ? specIn(spec, jurisdiction).options : []).map((o) => Number(o.value)).filter(Number.isFinite);
}

/**
 * MNE-001-325: the currency a denominated key's options are in, when it is not
 * MXN; null keeps the preview as it was, every CFDI in the entity's currency.
 */
function foreignLegalCurrency(key: string, jurisdiction?: string | null): string | null {
  if (getPolicySpec(key)?.denomination !== 'legal_currency') return null;
  const legal = JURISDICTIONS[jurisdiction as JurisdictionCode]?.legalCurrency;
  return legal && legal !== 'MXN' ? legal : null;
}

/** Received CFDIs, which is the population most policies act on. */
async function receivedInvoices(
  ctx: PreviewContext,
  currency: string | null = null
): Promise<Array<{ subtotal: number; total: number }>> {
  // With a currency, only the CFDIs stated in it: a USD line says nothing
  // against an MXN subtotal (MNE-001-325).
  const r = await query<{ subtotal: string; total: string }>(
    `SELECT subtotal, total FROM xml_documents
     WHERE entity_id = $1 AND document_type != 'cfdi_nomina'
       AND receptor_rfc = (SELECT tax_id FROM legal_entities WHERE id = $1)
       AND ($2::text IS NULL OR moneda = $2)
     ORDER BY cfdi_fecha DESC LIMIT 500`,
    [ctx.entityId, currency]
  );
  return r.rows.map((x) => ({ subtotal: Number(x.subtotal ?? 0), total: Number(x.total ?? 0) }));
}

export const PREVIEWS: Record<string, PreviewFn> = {
  /** How often each candidate threshold would interrupt the user. */
  async umbral_capitalizacion_mxn(ctx) {
    const legal = foreignLegalCurrency('umbral_capitalizacion_mxn', ctx.jurisdiction);
    const invoices = await receivedInvoices(ctx, legal);
    if (invoices.length === 0) return [];
    const lines = [ctx.text.t('policy_preview.threshold.intro', { count: invoices.length })];
    for (const threshold of optionAmounts('umbral_capitalizacion_mxn', ctx.jurisdiction)) {
      const asked = invoices.filter((i) => i.subtotal >= threshold).length;
      lines.push(
        ctx.text.t('policy_preview.threshold.line', {
          threshold: legal ? ctx.text.money(threshold, legal) : money(ctx, threshold),
          asked,
          pct: pct(ctx, asked, invoices.length),
        })
      );
    }
    return lines;
  },

  /** How much of the ledger would auto-post under the current thresholds. */
  async ingest_auto_post(ctx) {
    const r = await query<{ status: string; n: string }>(
      `SELECT status, count(*)::text n FROM ai_drafts WHERE entity_id = $1 GROUP BY status`,
      [ctx.entityId]
    );
    if (r.rows.length === 0) return [];
    const total = r.rows.reduce((s, x) => s + Number(x.n), 0);
    const approved = Number(r.rows.find((x) => x.status === 'approved')?.n ?? 0);
    const rejected = Number(r.rows.find((x) => x.status === 'rejected')?.n ?? 0);
    const lines = [ctx.text.t('policy_preview.auto_post.intro', { total })];
    lines.push(ctx.text.t('policy_preview.auto_post.counts', { approved, rejected }));
    if (rejected > 0) {
      lines.push(ctx.text.t('policy_preview.auto_post.rejected'));
    } else if (approved >= FLOOR_SOMBRA_VEREDICTOS) {
      lines.push(ctx.text.t('policy_preview.auto_post.track_record'));
    } else {
      lines.push(ctx.text.t('policy_preview.auto_post.too_few'));
    }
    // A4: la evidencia de SOMBRA — la que resolvePolicy exige para 'on'. The
    // floors are read from the code's constants, not retyped in the text.
    const sombra = await concordanciaSombra({ tenantId: ctx.tenantId, entityId: ctx.entityId });
    if (sombra.veredictos > 0) {
      lines.push(
        ctx.text.t('policy_preview.auto_post.shadow_some', {
          verdicts: sombra.veredictos,
          days: sombra.dias_con_veredictos,
          decided: sombra.decididos,
          agreement:
            sombra.tasa_acuerdo === null
              ? '—'
              : ctx.text.number(Number(sombra.tasa_acuerdo), { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
          corrected: sombra.corregidos,
          minDays: FLOOR_SOMBRA_DIAS,
          minDecided: FLOOR_SOMBRA_VEREDICTOS,
          minAgreement: ctx.text.number(FLOOR_SOMBRA_ACUERDO, { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
        })
      );
    } else {
      lines.push(ctx.text.t('policy_preview.auto_post.shadow_none'));
    }
    return lines;
  },

  /** Amount distribution, so the cap is not picked blindly. */
  async ingest_auto_post_max_monto(ctx) {
    // MNE-001-325 part 2b: a cap in dollars is measured against the CFDIs in dollars.
    const legal = foreignLegalCurrency('ingest_auto_post_max_monto', ctx.jurisdiction);
    const inCurrency = (amount: number) => (legal ? ctx.text.money(amount, legal) : money(ctx, amount));
    const invoices = await receivedInvoices(ctx, legal);
    if (invoices.length === 0) return [];
    const totals = invoices.map((i) => i.total).sort((a, b) => a - b);
    const at = (p: number) => totals[Math.min(totals.length - 1, Math.floor(totals.length * p))];
    const lines = [ctx.text.t('policy_preview.amounts.intro')];
    lines.push(ctx.text.t('policy_preview.amounts.half', { amount: inCurrency(at(0.5)) }));
    lines.push(ctx.text.t('policy_preview.amounts.nine_of_ten', { amount: inCurrency(at(0.9)) }));
    lines.push(
      ctx.text.t('policy_preview.amounts.largest', { amount: inCurrency(totals[totals.length - 1]) })
    );
    for (const cap of optionAmounts('ingest_auto_post_max_monto', ctx.jurisdiction)) {
      const covered = totals.filter((total) => total <= cap).length;
      lines.push(
        ctx.text.t('policy_preview.amounts.cap', {
          cap: inCurrency(cap),
          pct: pct(ctx, covered, totals.length),
        })
      );
    }
    return lines;
  },

  /** Whether the company actually moves inventory today. */
  async lleva_inventarios(ctx) {
    const r = await query<{ n: string }>(
      `SELECT count(*)::text n
       FROM journal_entry_lines jel
       JOIN accounts a ON a.id = jel.account_id
       JOIN journal_entries je ON je.id = jel.journal_entry_id AND je.status = 'posted'
       WHERE a.entity_id = $1 AND a.name ILIKE '%inventario%'`,
      [ctx.entityId]
    );
    const n = Number(r.rows[0]?.n ?? 0);
    return n > 0
      ? [ctx.text.t('policy_preview.inventory.some', { count: n })]
      : [ctx.text.t('policy_preview.inventory.none')];
  },

  /**
   * Whether restaurant invoices are frequent enough to matter. MNE-001-326: the
   * deductible share of LISR art. 28 fr. XX is the `legal_parameters` row in force
   * on EACH CFDI's date, joined in the same query (the unique key of 080 serves the
   * lookup); a CFDI with no rate in force refuses by key instead of being priced at
   * a rate nobody loaded, and `previewFor` turns that into silence.
   */
  async politica_restaurantes(ctx) {
    const r = await query<{
      n: string; total: string; deductible: string; min_rate: string | null; max_rate: string | null;
      unrated: string; first_unrated: string | null;
    }>(
      `SELECT count(*)::text n, COALESCE(SUM(x.subtotal),0)::text total,
              COALESCE(SUM(x.subtotal * lp.value::numeric),0)::text deductible,
              MIN(lp.value::numeric)::text min_rate, MAX(lp.value::numeric)::text max_rate,
              count(*) FILTER (WHERE lp.value IS NULL)::text unrated,
              to_char(MIN(x.cfdi_fecha::date) FILTER (WHERE lp.value IS NULL), 'YYYY-MM-DD') first_unrated
       FROM xml_documents x
       LEFT JOIN LATERAL (
         SELECT value FROM legal_parameters
          WHERE jurisdiction = 'MX' AND key = $2 AND effective_from <= x.cfdi_fecha::date
          ORDER BY effective_from DESC LIMIT 1
       ) lp ON true
       WHERE x.entity_id = $1
         AND (x.emisor_nombre ILIKE '%restaurant%' OR x.emisor_nombre ILIKE '%cafe%'
              OR x.emisor_nombre ILIKE '%comedor%')`,
      [ctx.entityId, LAW_KEYS.restaurantRate]
    );
    const row = r.rows[0];
    const n = Number(row?.n ?? 0);
    if (n === 0) return [ctx.text.t('policy_preview.restaurants.none')];
    if (Number(row.unrated) > 0) {
      // The reader names why (never loaded, not yet in force, repealed); it always throws here.
      const day = row.first_unrated ?? '';
      const err: unknown = await legalParameterAt('MX', LAW_KEYS.restaurantRate, day).then(() => null, (e: unknown) => e);
      if (err instanceof LegalParameterUnavailableError) throw notInForce(err);
      throw err instanceof Error ? err : new Error(`No ${LAW_KEYS.restaurantRate} was in force on ${day} for a restaurant CFDI.`);
    }
    const total = Number(row.total);
    const deductible = Number(row.deductible);
    const pctOf = (rate: string | null) => ctx.text.percent(Number(rate), { maximumFractionDigits: 1 });
    return [
      ctx.text.t('policy_preview.restaurants.intro', { count: n, total: money(ctx, total) }),
      ctx.text.t('policy_preview.restaurants.deductible', {
        rate: row.min_rate === row.max_rate ? pctOf(row.min_rate) : `${pctOf(row.min_rate)}–${pctOf(row.max_rate)}`,
        amount: money(ctx, deductible),
      }),
      ctx.text.t('policy_preview.restaurants.non_deductible', { amount: money(ctx, total - deductible) }),
    ];
  },

  /** Whether any invoice actually carries IEPS. */
  async tratamiento_ieps() {
    // The current schema has no IEPS column in xml_documents; saying
    // nothing is better than implying we checked.
    return [];
  },

  /** Real decryption cadence, so the cap is not arbitrary. */
  async efirma_max_accesos_diarios(ctx) {
    const r = await query<{ n: string; days: string }>(
      `SELECT count(*)::text n,
              GREATEST(1, EXTRACT(DAY FROM (NOW() - MIN(accessed_at))))::text days
       FROM fiscal_credential_access_log
       WHERE entity_id = $1 AND outcome IN ('success', 'error')`,
      [ctx.entityId]
    );
    const n = Number(r.rows[0]?.n ?? 0);
    if (n === 0) return [ctx.text.t('policy_preview.efirma.none')];
    const days = Number(r.rows[0].days ?? 1);
    return [
      ctx.text.t('policy_preview.efirma.summary', {
        count: n,
        days,
        perDay: ctx.text.number(n / days, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
      }),
    ];
  },

  /** Whether closed-period invoices are a real problem here. */
  async cfdi_periodo_cerrado(ctx) {
    const r = await query<{ n: string }>(
      `SELECT count(*)::text n
       FROM xml_documents x
       WHERE x.entity_id = $1
         AND EXISTS (
           SELECT 1 FROM fiscal_periods fp
           WHERE fp.entity_id = x.entity_id
             AND x.cfdi_fecha::date BETWEEN fp.start_date AND fp.end_date
             AND fp.status IN ('soft_close','hard_close','locked')
         )`,
      [ctx.entityId]
    );
    const n = Number(r.rows[0]?.n ?? 0);
    return n > 0
      ? [ctx.text.t('policy_preview.closed_period.some', { count: n })]
      : [ctx.text.t('policy_preview.closed_period.none')];
  },
};

/**
 * Computes a preview, swallowing errors: a failed preview must never block
 * the wizard — it only removes the extra context.
 */
export async function previewFor(key: string, ctx: PreviewContext): Promise<string[]> {
  const fn = PREVIEWS[key];
  if (!fn) return [];
  try {
    return await fn(ctx);
  } catch {
    return [];
  }
}
