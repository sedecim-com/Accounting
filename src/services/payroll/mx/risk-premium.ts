import Decimal from 'decimal.js';
import { query, withTransaction } from '../../../database/connection.js';
import { registrarAuditoria } from '../../audit/audit-log.js';
import { NotFoundError, ValidationError } from '../../../utils/errors.js';
import { addCalendarDays, isRealCalendarDate } from '../../../utils/calendar-date.js';
import { getTaxParameters, requiredRates } from '../tax-engine/tax-tables.js';

// ============================================================
// MX — THE WORK-RISK PREMIUM OF THE EMPLOYER REGISTRATION (#1076, MNE-001-927)
//
// LSS arts. 72 to 74: a firm starts on the mean premium of its class (art.
// 73) and from then on revises its own premium each year, between 0.5 % and
// 15 % of the SBC (art. 74). RACERF art. 32 fr. III: the premium found is in
// force from 1 March of the year after the period computed to the last day of
// the next February (quoted in payroll.md); fr. VI: an IMSS rectification
// takes effect on the same 1 March. So the premium belongs to the
// registration and has a window.
//
// It lives in `imss_risk_premiums` (migration 352), one row per premium of
// the entity's registration. Each contribution day pays the row in force that
// day; where two rows cover a day, the one recorded last (highest seq). A day
// no row covers refuses the run by key: no class mean, no earlier premium and
// no default is taken in its place. The rows are only inserted: a correction
// is a new row, and the earlier one keeps explaining the paychecks it priced.
// ============================================================

export const RISK_PREMIUM_KINDS = ['class_mean', 'annual_determination', 'imss_rectification'] as const;
export type RiskPremiumKind = (typeof RISK_PREMIUM_KINDS)[number];

export interface RiskPremiumWindow {
  seq: number;
  kind: RiskPremiumKind;
  riskClass: number | null;
  /** Per cent of the SBC with five decimals, as the law prints it: '1.50000'. */
  premiumPercent: string;
  from: string;
  to: string;
  source: string;
}

/** The registration and the windows of its premium that touch a period. */
export interface EmployerRiskPremiums {
  registration: string;
  windows: RiskPremiumWindow[];
}

/** The window in force on a day: the one recorded last among those covering it. */
function inForce(windows: readonly RiskPremiumWindow[], day: string): RiskPremiumWindow | undefined {
  let found: RiskPremiumWindow | undefined;
  for (const w of windows) {
    if (w.from <= day && day <= w.to && (!found || w.seq > found.seq)) found = w;
  }
  return found;
}

/** The first day from `from` to `to` that no window covers, or null: what refuses a run, and what doctor names before it. */
export function firstDayWithoutPremium(
  windows: ReadonlyArray<{ from: string; to: string }>,
  from: string,
  to: string
): string | null {
  for (let day = from; day <= to; day = addCalendarDays(day, 1)) {
    if (!windows.some((w) => w.from <= day && day <= w.to)) return day;
  }
  return null;
}

/**
 * The contribution days from `start`, `days` of them, cut where the premium in
 * force changes. A day without one throws: the run reads the premiums first
 * and refuses by key, so reaching this is a caller that skipped that read.
 */
export function riskPremiumStretches(
  premiums: EmployerRiskPremiums,
  start: string,
  days: number
): Array<{ window: RiskPremiumWindow; from: string; days: number }> {
  const out: Array<{ window: RiskPremiumWindow; from: string; days: number }> = [];
  for (let i = 0; i < days; i++) {
    const day = addCalendarDays(start, i);
    const w = inForce(premiums.windows, day);
    if (!w) {
      throw new Error(
        `No work-risk premium of registration ${premiums.registration} is in force on ${day} ` +
          '(LSS arts. 72-74): the employer quota is not calculated with a class mean in its place.'
      );
    }
    const last = out[out.length - 1];
    if (last && last.window.seq === w.seq) last.days += 1;
    else out.push({ window: w, from: day, days: 1 });
  }
  return out;
}

function registrationMissing(entity: string): ValidationError {
  const item = { key: 'payroll.entity.imss_registration_missing' as const, params: { entity } };
  return new ValidationError(
    { key: 'error.VALIDATION_ERROR.payroll.risk_premium_registration_missing', params: { entity }, lists: { missing: { join: '; ', items: [item] } } },
    'imss_registro_patronal',
    { missing: [item.key] }
  );
}

interface PremiumRow {
  tax_id: string;
  registration: string | null;
  seq: string | null;
  kind: RiskPremiumKind | null;
  risk_class: number | null;
  premium_percent: string | null;
  effective_from: string | null;
  effective_to: string | null;
  source: string | null;
}

/**
 * The entity's registration and the windows of its premium that touch
 * `from`..`to`, in ONE query bounded by entity and tenant (the run reads it
 * once for all its paychecks). Refused by key, before any paycheck: without a
 * registration, with the item the payroll CFDI uses (MNE-001-278); with a day
 * no window covers, naming the registration, that first day and the command.
 */
export async function readEmployerRiskPremiums(args: {
  tenantId: string;
  entityId: string;
  payRunId: string;
  from: string;
  to: string;
}): Promise<EmployerRiskPremiums> {
  const { rows } = await query<PremiumRow>(
    `SELECT le.tax_id, le.imss_registro_patronal AS registration,
            p.seq, p.kind, p.risk_class, p.premium_percent::text AS premium_percent,
            to_char(p.effective_from, 'YYYY-MM-DD') AS effective_from,
            to_char(p.effective_to, 'YYYY-MM-DD') AS effective_to, p.source
       FROM legal_entities le
       LEFT JOIN imss_risk_premiums p
         ON p.entity_id = le.id AND p.employer_registration = le.imss_registro_patronal
        AND p.effective_from <= $4 AND p.effective_to >= $3
      WHERE le.id = $1 AND le.tenant_id = $2
      ORDER BY p.seq`,
    [args.entityId, args.tenantId, args.from, args.to]
  );
  if (rows.length === 0) throw new NotFoundError('Legal entity', args.entityId);
  const entity = rows[0].tax_id;
  const registration = (rows[0].registration ?? '').trim();
  if (registration === '') throw registrationMissing(entity);
  const windows = rows
    .filter((r) => r.seq !== null)
    .map((r) => ({
      seq: Number(r.seq), kind: r.kind as RiskPremiumKind, riskClass: r.risk_class,
      premiumPercent: r.premium_percent as string, from: r.effective_from as string,
      to: r.effective_to as string, source: r.source as string,
    }));
  const day = firstDayWithoutPremium(windows, args.from, args.to);
  if (day !== null) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.payroll.risk_premium_missing', params: { run: args.payRunId, registration, entity, date: day } },
      'imss_risk_premiums',
      { registration, date: day }
    );
  }
  return { registration, windows };
}

// ------------------------------------------------------------
// The writer of `entity risk-premium add`
// ------------------------------------------------------------

export interface RiskPremiumInput {
  kind: string;
  premium?: string;
  riskClass?: string;
  from: string;
  to?: string;
  source: string;
}

export interface ParsedRiskPremium {
  kind: RiskPremiumKind;
  /** Null for a class mean: its premium is the law's table, read when written. */
  premiumPercent: string | null;
  riskClass: number | null;
  from: string;
  to: string;
  source: string;
}

const CLASSES: Record<string, number> = { I: 1, II: 2, III: 3, IV: 4, V: 5, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5 };

const isLastDayOfFebruary = (day: string): boolean => addCalendarDays(day, 1).slice(5) === '03-01';

/** What `entity risk-premium add` accepts, refused by key before anything is read or written. */
export function parseRiskPremiumInput(input: RiskPremiumInput): ParsedRiskPremium {
  const kind = input.kind.trim() as RiskPremiumKind;
  if (!RISK_PREMIUM_KINDS.includes(kind)) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.payroll.risk_premium.kind_invalid', params: { value: input.kind, kinds: RISK_PREMIUM_KINDS.join(' | ') } },
      'kind'
    );
  }
  const source = input.source.trim();
  if (source === '') throw new ValidationError({ key: 'error.VALIDATION_ERROR.payroll.risk_premium.source_missing' }, 'source');
  for (const value of [input.from, input.to]) {
    if (value !== undefined && !isRealCalendarDate(value)) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.payroll.risk_premium.date_invalid', params: { value } }, 'from');
    }
  }
  const from = input.from;
  const premiumOrClass = (): ValidationError =>
    new ValidationError({ key: 'error.VALIDATION_ERROR.payroll.risk_premium.premium_or_class', params: { kind } }, 'premium');

  if (kind === 'class_mean') {
    const riskClass = input.riskClass === undefined ? undefined : CLASSES[input.riskClass.trim().toUpperCase()];
    if (input.premium !== undefined || riskClass === undefined) throw premiumOrClass();
    // RACERF art. 32 fr. IV and LSS art. 72: when a class mean ends depends on the case, so it is stated.
    if (input.to === undefined || input.to < from || !isLastDayOfFebruary(input.to)) {
      throw new ValidationError(
        { key: 'error.VALIDATION_ERROR.payroll.risk_premium.class_mean_window', params: { from, to: input.to ?? '—' } },
        'to'
      );
    }
    return { kind, premiumPercent: null, riskClass, from, to: input.to, source };
  }

  if (input.riskClass !== undefined || input.premium === undefined) throw premiumOrClass();
  const premium = input.premium.trim();
  if (!/^\d{1,2}(\.\d{1,5})?$/.test(premium) || new Decimal(premium).lt('0.5') || new Decimal(premium).gt(15)) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.payroll.risk_premium.premium_invalid', params: { value: input.premium } }, 'premium');
  }
  const to = addCalendarDays(`${Number(from.slice(0, 4)) + 1}-03-01`, -1);
  if (from.slice(5) !== '03-01' || (input.to !== undefined && input.to !== to)) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.payroll.risk_premium.yearly_window', params: { kind, from } }, 'from');
  }
  return { kind, premiumPercent: new Decimal(premium).toFixed(5), riskClass: null, from, to, source };
}

export interface RiskPremiumRow {
  id: string;
  seq: number;
  employer_registration: string;
  kind: RiskPremiumKind;
  risk_class: number | null;
  premium_percent: string;
  effective_from: string;
  effective_to: string;
  source: string;
  recorded_at: string;
}

const ROW_COLUMNS = `p.id, p.seq::int AS seq, p.employer_registration, p.kind, p.risk_class,
  p.premium_percent::text AS premium_percent, to_char(p.effective_from, 'YYYY-MM-DD') AS effective_from,
  to_char(p.effective_to, 'YYYY-MM-DD') AS effective_to, p.source, p.recorded_at`;

/** The mean premium of a class (1 to 5) on a day, in per cent with five decimals: the LSS art. 73 table of `tax_parameters`. */
export async function classMeanPercent(riskClass: number, day: string): Promise<string> {
  const year = Number(day.slice(0, 4));
  const key = `riesgo_trabajo_clase_${riskClass}`;
  const rates = requiredRates(await getTaxParameters('MX', year, day), 'imss_employer', [key], year);
  return new Decimal(rates[key]).times(100).toFixed(5);
}

/**
 * Loads one premium of the entity's registration (`entity risk-premium add`).
 * A class mean is the LSS art. 73 table of `tax_parameters` on its first day
 * (migration 349 corrected class IV), never a typed figure. INSERT only, with
 * its audit row, in one transaction that holds the entity's row so the
 * registration cannot change under it.
 */
export async function addRiskPremium(
  scope: { tenantId: string; entityId: string },
  input: RiskPremiumInput,
  audit: { userId: string; reason?: string }
): Promise<RiskPremiumRow> {
  const parsed = parseRiskPremiumInput(input);
  const premium = parsed.riskClass !== null ? await classMeanPercent(parsed.riskClass, parsed.from) : parsed.premiumPercent;
  return withTransaction(async (client) => {
    const entity = await client.query<{ tax_id: string; registration: string | null }>(
      `SELECT tax_id, imss_registro_patronal AS registration FROM legal_entities
        WHERE id = $1 AND tenant_id = $2 AND is_active = true FOR SHARE`,
      [scope.entityId, scope.tenantId]
    );
    if (entity.rows.length === 0) throw new NotFoundError('Active legal entity', scope.entityId);
    const registration = (entity.rows[0].registration ?? '').trim();
    if (registration === '') throw registrationMissing(entity.rows[0].tax_id);
    const { rows } = await client.query<RiskPremiumRow>(
      `INSERT INTO imss_risk_premiums AS p (entity_id, employer_registration, kind, risk_class, premium_percent,
         effective_from, effective_to, source, recorded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING ${ROW_COLUMNS}`,
      [scope.entityId, registration, parsed.kind, parsed.riskClass, premium, parsed.from, parsed.to, parsed.source, audit.userId]
    );
    const row = rows[0];
    await registrarAuditoria(client, {
      tenantId: scope.tenantId,
      legalEntityId: scope.entityId,
      userId: audit.userId,
      action: 'create',
      entityType: 'imss_risk_premiums',
      entityId: row.id,
      newValues: { ...row },
      reason: audit.reason,
    });
    return row;
  });
}

/** The premiums loaded for the entity, newest window first; a correction after what it corrects. */
export async function listRiskPremiums(scope: { tenantId: string; entityId: string }): Promise<RiskPremiumRow[]> {
  const { rows } = await query<RiskPremiumRow>(
    `SELECT ${ROW_COLUMNS}
       FROM imss_risk_premiums p
       JOIN legal_entities le ON le.id = p.entity_id AND le.tenant_id = $2
      WHERE p.entity_id = $1
      ORDER BY p.effective_from DESC, p.seq DESC`,
    [scope.entityId, scope.tenantId]
  );
  return rows;
}
