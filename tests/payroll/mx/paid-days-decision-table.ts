// ============================================================
// MNE-001-1457 · the decision table of NumDiasPagados, for an ordinary receipt
// of the fortnight of 1 to 15 December 2026. The unit spec asks the rule and
// the integration spec reads the XML: both walk every row, in the order given
// and in the reverse one. Synthetic data, 550.00 a day.
//
// Each row states the days for three employments:
//   whole  hired in 2025, still there: 15 days, 13 with the discounted leave
//   part   hired on the 10th: 6 days, 4 with the discounted leave, of which
//          two are of the week of the overtime
//   none   left on 30 November, paid afterwards
//
// null is a receipt that is refused, because its own lines prove more days
// than the figure it would state: overtime worked on three days of a period
// that the person had left, beside the guide's 1, or of a week with two days
// free of leaves; and the days of a paid leave
// alone where wages of other days are paid too. The same overtime of a week
// before the period, paid late, is stated.
// ============================================================

export interface TableLine {
  earning_type: string;
  amount: number;
  cfdi_clave_sat?: string;
  days?: number;
  [datum: string]: unknown;
}

export const wages = (days?: number): TableLine => ({
  earning_type: 'salary', cfdi_clave_sat: '001', amount: (days ?? 15) * 550, ...(days === undefined ? {} : { days }),
});
const overtime: TableLine = { earning_type: 'overtime', amount: 1650, hours: 6, days: 3, overtime_week: '2026-12-07' };
/** Of one day: hired on the 10th and on leave from the 11th, nobody works overtime on three. */
const overtimeOfADay: TableLine = { ...overtime, amount: 550, hours: 2, days: 1 };
/** Worked in the week of 23 November and paid late. */
const lateOvertime: TableLine = { ...overtime, overtime_week: '2026-11-23' };
const lateTriple: TableLine = { earning_type: 'overtime_triple', amount: 1237.5, hours: 6, days: 3, overtime_week: '2026-11-23' };
const triple: TableLine = { earning_type: 'overtime_triple', amount: 412.5, hours: 2, days: 1 };
const sunday: TableLine = { earning_type: 'sunday_premium', amount: 1375, days: 1 };
const restDay = (key: string): TableLine => ({ earning_type: 'rest_day_worked', cfdi_clave_sat: key, amount: 1300, days: 1 });
const bonus: TableLine = { earning_type: 'bonus', cfdi_clave_sat: '038', amount: 1500 };
const vacations: TableLine = { earning_type: 'vacaciones', cfdi_clave_sat: '001', amount: 1650, days: 3 };
const vacationPremium: TableLine = { earning_type: 'prima_vacacional', amount: 1250, days: 4 };
const hourly = (days: number): TableLine => ({ earning_type: 'hourly', amount: days * 550, days });
/** A leave the employer pays (014), all of it inside the three employments that have days. */
const paidLeave = (from: string, days: number): TableLine => ({
  earning_type: 'social_welfare', cfdi_clave_sat: '014', amount: days * 550,
  days, disability_type: '02', disability_from: from, disability_imss_certified: true,
});
const leave = paidLeave('2026-12-11', 5);
/** The leave the employer discounts (006): the 11th and the 12th. */
export const DISCOUNTED = { from: '2026-12-11', days: 2 };

export interface Row {
  receipt: string;
  earnings: TableLine[];
  discounted?: true;
  days: { whole: number | null; part: number | null; none: number | null };
}
const row = (receipt: string, earnings: TableLine[], [whole, part, none]: [number | null, number | null, number | null], discounted?: true): Row => ({
  receipt, earnings, days: { whole, part, none }, ...(discounted ? { discounted } : {}),
});

export const DECISION_TABLE: readonly Row[] = [
  // One line, alone on the receipt.
  row('wages of 15', [wages(15)], [15, 6, 15]),
  row('wages of 12', [wages(12)], [12, 6, 12]),
  row('wages of 3', [wages(3)], [3, 3, 3]),
  row('wages with no days', [wages()], [15, 6, 1]),
  row('overtime', [overtime], [15, 6, null]),
  row('a paid leave', [leave], [5, 5, 5]),
  row('two paid leaves', [paidLeave('2026-12-11', 2), paidLeave('2026-12-13', 3)], [5, 5, 5]),
  row('a Sunday premium', [sunday], [1, 1, 1]),
  row('a rest day worked', [restDay('054')], [1, 1, 1]),
  row('a bonus with no days', [bonus], [15, 6, 1]),
  row('a vacation premium', [vacationPremium], [4, 4, 4]),
  row('vacations', [vacations], [3, 3, 3]),
  // One wage line that states its days, beside others: it decides.
  row('wages of 12, overtime', [wages(12), overtime], [12, 6, 12]),
  row('wages of 15, a paid leave', [wages(15), leave], [15, 6, 15]),
  row('wages of 6, a paid leave', [wages(6), leave], [11, 6, 11]),
  row('wages of 12, a Sunday premium', [wages(12), sunday], [12, 6, 12]),
  row('wages of 12, a rest day worked', [wages(12), restDay('054')], [12, 6, 12]),
  row('wages of 12, a rest day worked keyed 001', [wages(12), restDay('001')], [12, 6, 12]),
  row('wages of 12, a bonus', [wages(12), bonus], [12, 6, 12]),
  row('wages of 12, a vacation premium', [wages(12), vacationPremium], [12, 6, 12]),
  row('wages of 12, everything else', [wages(12), overtime, sunday, restDay('054'), bonus, vacationPremium], [12, 6, 12]),
  // Wages whose days nothing states, or stated by two lines.
  row('wages with no days, overtime', [wages(), overtime], [15, 6, null]),
  row('wages with no days, a paid leave', [wages(), leave], [15, 6, 5]),
  row('wages with no days, a Sunday premium', [wages(), sunday], [15, 6, 1]),
  row('wages with no days, a rest day worked', [wages(), restDay('054')], [15, 6, 1]),
  row('wages with no days, a bonus', [wages(), bonus], [15, 6, 1]),
  row('wages of 12, vacations', [wages(12), vacations], [15, 6, 1]),
  // Two lines never cover more days than both state: 8 or 2 are not a fortnight, and 1 is what the guide asks.
  row('wages of 3, hours of 5', [wages(3), hourly(5)], [1, 6, 1]),
  row('wages of 1, hours of 1', [wages(1), hourly(1)], [1, 1, 1]),
  row('wages of 10, hours of 5', [wages(10), hourly(5)], [15, 6, 1]),
  row('wages with no days, hours of 5', [wages(), hourly(5)], [15, 6, 1]),
  row('wages of 3, hours of 5, a paid leave', [wages(3), hourly(5), leave], [null, 6, null]),
  // No wages and several perceptions: none of them says what the receipt pays.
  row('overtime, a Sunday premium', [overtime, sunday], [15, 6, null]),
  row('overtime, a rest day worked', [overtime, restDay('054')], [15, 6, null]),
  row('overtime, a rest day worked keyed 001', [overtime, restDay('001')], [15, 6, null]),
  row('overtime, a bonus', [overtime, bonus], [15, 6, null]),
  row('overtime, a vacation premium', [overtime, vacationPremium], [15, 6, null]),
  row('double and triple overtime', [overtime, triple], [15, 6, null]),
  row('double and triple overtime, a Sunday premium', [overtime, triple, sunday], [15, 6, null]),
  row('overtime, a paid leave', [overtimeOfADay, leave], [15, 6, null]),
  row('overtime paid late', [lateOvertime], [15, 6, 1]),
  row('double and triple overtime paid late, a Sunday premium', [lateOvertime, lateTriple, sunday], [15, 6, 1]),
  row('overtime paid late, a paid leave', [lateOvertime, leave], [15, 6, 5]),
  row('wages of 2, triple overtime paid late', [wages(2), lateTriple], [2, 2, 2]),
  row('a paid leave, a Sunday premium', [leave, sunday], [15, 6, 5]),
  row('a paid leave, a rest day worked', [leave, restDay('054')], [15, 6, 5]),
  row('a paid leave, a bonus', [leave, bonus], [15, 6, 5]),
  row('a Sunday premium, a rest day worked', [sunday, restDay('054')], [15, 6, 1]),
  row('a Sunday premium, a bonus', [sunday, bonus], [15, 6, 1]),
  // A leave discounted (006): out of the employment, or of the period when the employment is over.
  row('wages of 15, less a leave', [wages(15)], [13, 4, 13], true),
  row('wages of 6, less a leave', [wages(6)], [6, 4, 6], true),
  row('wages with no days, less a leave', [wages()], [13, 4, 1], true),
  row('wages of 3, hours of 5, less a leave', [wages(3), hourly(5)], [1, 4, 1], true),
  row('overtime, less a leave', [overtime], [13, null, null], true),
  row('a Sunday premium, less a leave', [sunday], [1, 1, 1], true),
  row('a bonus, less a leave', [bonus], [13, 4, 1], true),
  row('overtime, a Sunday premium, less a leave', [overtime, sunday], [13, null, null], true),
];
