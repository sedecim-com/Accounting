import Decimal from 'decimal.js';
import type { Hallazgo } from '../sat/diot/index.js';
import { roundToWhole, toCents, type WorkpaperLine } from './iva-workpaper.js';

// ============================================================
// WHAT THE SAT'S IVA TOOL FOR LEGAL ENTITIES CAPTURES (MNE-001-631, #1405;
// #308, comment 6942738922, section 1)
//
// The SAT's FAQ on that tool (March 2024, read on sat.gob.mx) says:
//   · Q2: the monthly IVA of a period from January 2024 is filed in the new
//     tool; earlier years still go through the older form.
//   · Q7, Q9: its fields hold the value of the taxed acts, prefilled as a
//     suggestion the taxpayer may change.
//   · Q11: for the border-region acts the tool shows the tax it determines.
//   · Q12: it suggests the proportion of mixed activities, and the taxpayer
//     may change it.
//   · Q13: it refuses an IVA withheld above the total IVA charged.
//
// So for a period from 2024 the paper marks as what is captured the bases, the
// IVA withheld by customers, the prior balance in favour and, prorated, the
// proportion (`capture`, apart from `source.kind: 'captured'`, which means a
// person gave the line). The IVA lines by rate stay the ledger's figures.
// Each taxed rate gains a check line: the base rounded to whole MXN times the
// rate, adjusted with the 1–50 / 51–99 cents rule of `roundToWhole`. That
// rounding is an assumption about the tool: CFF art. 20 sets it only for the
// amount paid. A difference from the ledger's line, both rounded to whole MXN,
// is a finding that never blocks; the settlement keeps the ledger's figures.
// An earlier period says that its form was not verified, and gains no mark
// and no check line.
//
// No panel key: what the tool captures is a fact, not a policy.
// ============================================================

/** The first year whose monthly IVA is filed in the tool (FAQ, Q2). */
export const IVA_TOOL_FIRST_YEAR = 2024;

export const IVA_TOOL_BASIS =
  'SAT, «IVA personas morales 2024 · Preguntas frecuentes», March 2024: Q2 (periods from January 2024), ' +
  'Q7 and Q9 (the fields hold the value of the acts), Q12 (the proportion), Q13 (withholding)';

/** Whether a period's form is the tool that captures the value of the acts. */
export function capturesValues(year: number): boolean {
  return year >= IVA_TOOL_FIRST_YEAR;
}

/** What a person captures in the tool for a line: its own figure, or the proportion that derives it. */
export type ToolCapture = 'value' | 'proportion';

/** The tool's capture of a settlement line, or null when the line is the ledger's or derived. */
export function toolCaptureOf(key: string): ToolCapture | null {
  if (/^(charged|creditable)\..+\.base$/.test(key)) return 'value';
  if (key === 'withheld_by_customers' || key === 'prior_balance_in_favor') return 'value';
  if (key === 'creditable.prorated') return 'proportion';
  return null;
}

/** The rate of a box, or null when the box is not taxed at a known rate (exempt, not subject, a quota). */
export function rateOfBox(box: string): Decimal | null {
  if (box === 'tasa16') return new Decimal('0.16');
  if (box === 'tasa8') return new Decimal('0.08');
  if (box === 'tasa0') return new Decimal(0);
  const other = /^otras:(\d+(?:\.\d+)?)$/.exec(box);
  return other ? new Decimal(other[1]).dividedBy(100) : null;
}

export interface IvaToolCheck {
  /** `<side>.<box>.check`. */
  key: string;
  side: 'charged' | 'creditable';
  /** The ledger's line it is compared with: `<side>.<box>.iva`. */
  against: string;
  /** The rate as a percentage, two decimals. */
  rate: string;
  baseWhole: string;
  /** The whole base times the rate, to the cent. */
  cents: string;
  /** The same, adjusted to whole MXN. */
  whole: string;
  ledgerWhole: string;
  /** whole − ledgerWhole. */
  difference: string;
}

/** One check line per taxed rate of the settlement, in the order of its IVA lines. */
export function toolChecks(lines: readonly WorkpaperLine[]): IvaToolCheck[] {
  const byKey = new Map(lines.map((l) => [l.key, l]));
  const checks: IvaToolCheck[] = [];
  for (const l of lines) {
    const m = /^(charged|creditable)\.(.+)\.iva$/.exec(l.key);
    const rate = m ? rateOfBox(m[2]) : null;
    const base = m ? byKey.get(`${m[1]}.${m[2]}.base`) : undefined;
    if (!m || rate === null || !base) continue;
    const product = new Decimal(base.whole).times(rate);
    const whole = roundToWhole(product);
    checks.push({
      key: `${m[1]}.${m[2]}.check`,
      side: m[1] as 'charged' | 'creditable',
      against: l.key,
      rate: rate.times(100).toFixed(2),
      baseWhole: base.whole,
      cents: toCents(product).toFixed(2),
      whole: whole.toFixed(0),
      ledgerWhole: l.whole,
      difference: whole.minus(l.whole).toFixed(0),
    });
  }
  return checks;
}

/**
 * A check line that differs from the ledger's names the difference and its
 * direction, and never blocks. A charged check below the ledger, or a
 * creditable one above it, means the tool would determine less tax than the
 * ledger shows: the finding then asks for review before declaring.
 */
export function toolCheckFindings(checks: readonly IvaToolCheck[]): Hallazgo[] {
  return checks.filter((c) => !new Decimal(c.difference).isZero()).map((c) => {
    const above = new Decimal(c.difference).greaterThan(0);
    const lessTax = (c.side === 'charged') !== above;
    return {
      codigo: lessTax ? 'IVA-WP-TOOL-CHECK-LESS-TAX' : 'IVA-WP-TOOL-CHECK-MORE-TAX',
      severidad: 'aviso',
      mensaje: {
        key: lessTax ? 'filing.workpaper.iva.finding_tool_check_less_tax' : 'filing.workpaper.iva.finding_tool_check_more_tax',
        params: {
          line: c.key, against: c.against, base: c.baseWhole, rate: c.rate, check: c.whole, ledger: c.ledgerWhole,
          difference: new Decimal(c.difference).abs().toFixed(0), direction: above ? 'above' : 'below',
        },
      },
    };
  });
}

/**
 * What the form of the period asks before anything is settled: an earlier
 * period says its form was not verified; one from 2024 blocks when the IVA
 * withheld by customers exceeds the month's IVA charged, which the tool
 * refuses (Q13).
 */
export function toolFormFindings(year: number, withheldByCustomers: Decimal.Value, chargedIva: Decimal.Value): Hallazgo[] {
  if (!capturesValues(year)) {
    return [{
      codigo: 'IVA-WP-TOOL-FORM-UNVERIFIED',
      severidad: 'aviso',
      mensaje: { key: 'filing.workpaper.iva.finding_tool_form_unverified', params: { year: String(year) } },
    }];
  }
  const withheld = toCents(withheldByCustomers);
  const charged = toCents(chargedIva);
  if (!withheld.greaterThan(charged)) return [];
  return [{
    codigo: 'IVA-WP-TOOL-WITHHELD-ABOVE-CHARGED',
    severidad: 'bloqueante',
    mensaje: {
      key: 'filing.workpaper.iva.finding_tool_withheld_above_charged',
      params: { withheld: withheld.toFixed(2), charged: charged.toFixed(2) },
    },
  }];
}
