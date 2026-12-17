import { AppError } from '../../../../utils/errors.js';
import type { FilingStatus } from '../../tax-engine/tax-engine.interface.js';

// ============================================================
// FORM W-4 AS THE SYSTEM RECORDS IT (MNE-001-976 part 2, #91)
//
// One reading of `employees.w4_data` for the three places that touch it: the
// writers (`createEmployee`, `employee edit --w4`, REST) refuse what the form
// does not hold, by key and before anything is written, and the FIT
// (fit-calculator.ts) reads the same fields with the same rules. A field the
// form does not have is refused, never dropped: a silent drop withholds by a
// W-4 nobody furnished.
//
// Sources (opened on irs.gov, read 2026-12-02):
//  · Form W-4 (2026), https://www.irs.gov/pub/irs-pdf/fw4.pdf: «Exempt from
//    withholding: I claim exemption from withholding for 2026 […] I understand
//    I will need to submit a new Form W-4 for 2027», and page 2: «To claim
//    exemption from withholding, certify that you meet both of the conditions
//    by checking the box in the Exempt from withholding section. Then, complete
//    Steps 1(a), 1(b), and 5. Do not complete any other steps.»
//  · Pub 15 (2026), section 9, https://www.irs.gov/pub/irs-pdf/p15.pdf: «You
//    may treat a Form W-4 as invalid if the employee wrote “exempt” below Step
//    4(c) and checked the box in Step 2(c) or entered numbers for Steps 3 and 4.»
//    «When you receive a new Form W-4 from an employee, don’t adjust withholding
//    for pay periods before the effective date of the new form.» «Caution: A
//    Form W-4 that makes a change for the next calendar year won’t take effect
//    in the current calendar year.»
//  · Nonresident alien status (#1515). Pub 15-T (2027), «Substitute Submissions
//    of Form W-4», https://www.irs.gov/pub/irs-pdf/p15t.pdf (read 2026-12-16):
//    «Field required for nonresident alien status. You must provide a field for
//    nonresident aliens to enter nonresident alien status.» Pub 15 (2026),
//    section 9, «Nonresident alien employee’s Form W-4»: nonresident aliens are
//    required to «Not claim exemption from income tax withholding (even if they
//    meet both of the conditions […])» and to «Request withholding as if they’re
//    single, regardless of their actual filing status». The FIT refuses a worker
//    so marked until the adjustment of Pub 15-T is applied (fit-calculator.ts).
// ============================================================

/** The filing statuses of Step 1(c) (line 3 of a 2019-or-earlier form: single or married_jointly). */
export const W4_FILING_STATUSES = ['single', 'married_jointly', 'head_of_household', 'married_separately'] as const;

/** Every field a W-4 record may carry, and what it holds. */
const W4_FIELDS = {
  form_year: 'year', // the year printed on the form; absent = 2020 or later (Pub 15-T)
  filing_status: 'status', // Step 1(c); line 3 of a 2019-or-earlier form
  multiple_jobs_box: 'boolean', // Step 2(c)
  dependents_amount: 'amount', // Step 3
  other_income: 'amount', // Step 4(a)
  deductions: 'amount', // Step 4(b)
  extra_withholding: 'amount', // Step 4(c); line 6 of a 2019-or-earlier form
  allowances: 'count', // line 5 of a 2019-or-earlier form
  exempt: 'boolean', // «Exempt from withholding», below Step 4(c); line 7 of a 2019-or-earlier form
  nonresident_alien: 'boolean', // the field Pub 15-T requires for nonresident alien status («NRA» below Step 4(c))
  effective_from: 'date', // the day the employer puts the form into effect (Pub 15 section 9)
} as const;

type W4Field = keyof typeof W4_FIELDS;

/** A Form W-4 as recorded: only the fields the employee filled in. */
export interface FormW4 {
  form_year?: number;
  filing_status?: FilingStatus;
  multiple_jobs_box?: boolean;
  dependents_amount?: number;
  other_income?: number;
  deductions?: number;
  extra_withholding?: number;
  allowances?: number;
  exempt?: boolean;
  nonresident_alien?: boolean;
  effective_from?: string;
}

/** The fields a 2019-or-earlier form does not have: Step 2, Step 3, 4(a) and 4(b) of the 2020 form. */
const FIELDS_OF_THE_2020_FORM = ['multiple_jobs_box', 'dependents_amount', 'other_income', 'deductions'] as const;

/** What an exempt form leaves blank: Step 2(c), Step 3 and Step 4 (Pub 15, «Invalid Forms W-4»). */
const STEPS_AN_EXEMPT_FORM_LEAVES_BLANK = [...FIELDS_OF_THE_2020_FORM, 'extra_withholding'] as const;

/** The field a worksheet line reads is refused by key when it is not what the form holds. */
export function invalidW4Field(field: string, value: unknown): AppError {
  return new AppError(422, 'FIT_W4_FIELD_INVALID', {
    key: 'error.FIT_W4_FIELD_INVALID',
    params: { field, value: JSON.stringify(value) ?? String(value) },
  });
}

const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real 'YYYY-MM-DD' day (no 2026-02-30). */
function isCalendarDate(value: unknown): value is string {
  const m = typeof value === 'string' ? CALENDAR_DATE.exec(value) : null;
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

const HOLDS: Record<(typeof W4_FIELDS)[W4Field], (v: unknown) => boolean> = {
  year: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1900,
  count: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0,
  boolean: (v) => typeof v === 'boolean',
  status: (v) => typeof v === 'string' && (W4_FILING_STATUSES as readonly string[]).includes(v),
  // Dollars, from 0, to the cent: 1e-9 tolerates the binary form of a two-decimal number.
  amount: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && Math.abs(v * 100 - Math.round(v * 100)) < 1e-9,
  date: isCalendarDate,
};

/** The form's fields as the worksheet reads them, after its rules. */
export interface W4Reading {
  formYear: number | undefined;
  /** A form of 2019 or earlier (Worksheet 1A, lines 1j-1l). */
  pre2020: boolean;
  allowances: number | undefined;
  /** Step 2(c) checked on a 2020-or-later form: the checkbox schedule and no line 1g. */
  checked: boolean;
  /** The day the form takes effect: the later of `effective_from` and 1 January of its year; undefined = from hire. */
  inEffectFrom: string | undefined;
  /** The employee entered nonresident alien status (Pub 15-T): the FIT needs the adjustment of its Table 1 or 2. */
  nonresidentAlien: boolean;
}

/**
 * The rules that tie the fields together, for the capture and for the FIT:
 * the fields a worksheet line reads (part 1), the 2019-or-earlier form, a
 * nonresident alien's form (no exemption, single; #1515), and an
 * exemption claim (`exempt`, the form's or `employees.is_exempt_fit`), which
 * leaves Steps 2 to 4 blank and says its year. `filingStatus` is the status the
 * worksheet will use. Each refusal is a 422 by key.
 */
export function readW4(w4: Record<string, unknown>, filingStatus: FilingStatus, exempt: boolean): W4Reading {
  const whole = (field: 'form_year' | 'allowances'): number | undefined => {
    const value = w4[field];
    if (value === undefined || value === null) return undefined;
    if (!HOLDS[W4_FIELDS[field]](value)) throw invalidW4Field(field, value);
    return value as number;
  };
  const formYear = whole('form_year');
  const allowances = whole('allowances');
  for (const field of ['multiple_jobs_box', 'exempt', 'nonresident_alien'] as const) {
    const value = w4[field];
    if (value !== undefined && value !== null && typeof value !== 'boolean') throw invalidW4Field(field, value);
  }
  const effective = w4.effective_from;
  if (effective !== undefined && effective !== null && !isCalendarDate(effective)) throw invalidW4Field('effective_from', effective);

  const pre2020 = formYear !== undefined && formYear <= 2019;
  if (pre2020) {
    // «Don't use the Head of Household table if the Form W-4 is from 2019 or earlier»:
    // line 3 of that form is Single or Married.
    if (filingStatus !== 'single' && filingStatus !== 'married_jointly') {
      throw new AppError(422, 'FIT_W4_PRE_2020_FILING_STATUS', {
        key: 'error.FIT_W4_PRE_2020_FILING_STATUS',
        params: { status: filingStatus },
      });
    }
    const foreign = FIELDS_OF_THE_2020_FORM.find((f) => ![undefined, null, false, 0].includes(w4[f] as never));
    if (foreign) throw new AppError(422, 'FIT_W4_PRE_2020_FIELD', { key: 'error.FIT_W4_PRE_2020_FIELD', params: { field: foreign } });
  } else if (allowances !== undefined) {
    throw invalidW4Field('allowances', allowances);
  }

  // Pub 15 section 9: a nonresident alien may not claim exemption, and withholds as single.
  const nonresidentAlien = w4.nonresident_alien === true;
  if (nonresidentAlien && exempt) throw new AppError(422, 'FIT_W4_NRA_EXEMPT', { key: 'error.FIT_W4_NRA_EXEMPT' });
  if (nonresidentAlien && filingStatus !== 'single') {
    throw new AppError(422, 'FIT_W4_NRA_FILING_STATUS', { key: 'error.FIT_W4_NRA_FILING_STATUS', params: { status: filingStatus } });
  }

  if (exempt) {
    const filled = STEPS_AN_EXEMPT_FORM_LEAVES_BLANK.find((f) => ![undefined, null, false, 0].includes(w4[f] as never));
    if (filled) throw new AppError(422, 'FIT_W4_EXEMPT_WITH_STEPS', { key: 'error.FIT_W4_EXEMPT_WITH_STEPS', params: { field: filled } });
    // The claim holds for the year printed on the form: without it, nobody knows when it expires.
    if (formYear === undefined) throw new AppError(422, 'FIT_W4_EXEMPT_NEEDS_YEAR', { key: 'error.FIT_W4_EXEMPT_NEEDS_YEAR' });
  }

  // A form for next year does not take effect in this one (Pub 15 section 9).
  const yearStart = formYear === undefined ? undefined : `${formYear}-01-01`;
  const from = typeof effective === 'string' ? effective : undefined;
  const inEffectFrom = from && yearStart ? (from > yearStart ? from : yearStart) : (from ?? yearStart);
  return { formYear, pre2020, allowances, checked: !pre2020 && w4.multiple_jobs_box === true, inEffectFrom, nonresidentAlien };
}

/**
 * A W-4 as captured (`employee create`, `employee edit --w4`, REST): a JSON
 * object of the form's fields, each what the form holds, with the rules of
 * `readW4`. An unknown field is refused by key, never dropped. Null fields are
 * left out; nothing is defaulted.
 */
export function parseW4(raw: unknown): FormW4 {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw invalidW4Field('w4_data', raw);
  const w4 = raw as Record<string, unknown>;
  const unknown = Object.keys(w4).filter((k) => !Object.hasOwn(W4_FIELDS, k));
  if (unknown.length > 0) {
    throw new AppError(422, 'FIT_W4_UNKNOWN_FIELD', { key: 'error.FIT_W4_UNKNOWN_FIELD', params: { fields: unknown.join(', ') } });
  }
  for (const field of Object.keys(W4_FIELDS) as W4Field[]) {
    const value = w4[field];
    if (value !== undefined && value !== null && !HOLDS[W4_FIELDS[field]](value)) throw invalidW4Field(field, value);
  }
  readW4(w4, (w4.filing_status as FilingStatus | undefined) ?? 'single', w4.exempt === true);
  const form: FormW4 = Object.fromEntries(Object.entries(w4).filter(([, v]) => v !== undefined && v !== null));
  return form;
}
