import Decimal from 'decimal.js';
import type { KeyedText } from '../../../utils/errors.js';

// ============================================================
// MX — THE SAT KEY OF A DEDUCTION IS THE EMPLOYER'S WORD (#1526, MNE-001-1322)
//
// A line with no key was stamped as 004, "others". The SAT's filling guide
// (last change 16 Jan 2026, quoted in src/ai/docs/payroll.md) asks for the
// key of each deduction and leaves 004 to the ones the catalogue does not
// name: whether that is so of a savings fund or a loan is what the employer
// knows and the system does not. So a line with none is refused at the stamp,
// and the run says so when it is calculated, while its lines can still change.
// ============================================================

/**
 * c_TipoDeduccion as the vendored catNomina.xsd enumerates it. A spec holds it
 * equal to the file, so a new download that changes the catalogue says so.
 */
export const DEDUCTION_TYPE_KEYS: readonly string[] = [
  '001', '002', '003', '004', '005', '006', '007', '008', '009', '010', '011', '012', '013', '014', '015', '016',
  '017', '018', '019', '020', '021', '022', '023', '024', '025', '026', '027', '028', '029', '030', '031', '032',
  '033', '034', '035', '036', '037', '038', '039', '040', '041', '042', '043', '044', '045', '046', '047', '048',
  '049', '050', '051', '052', '053', '054', '055', '056', '057', '058', '059', '060', '061', '062', '063', '064',
  '065', '066', '067', '068', '069', '070', '071', '072', '073', '074', '075', '076', '077', '078', '079', '080',
  '081', '082', '083', '084', '085', '086', '087', '088', '089', '090', '091', '092', '093', '094', '095', '096',
  '097', '098', '099', '100', '101', '102', '103', '104', '105', '106', '107', '108', '109', '110', '111', '112',
  '113', '114', '115',
];

/** What the rule reads of a deduction line, as it was sent or as its row stored it. */
export interface KeyedDeduction {
  deduction_type: string;
  amount: Decimal.Value;
  cfdi_clave_sat?: string | null;
  description?: string | null;
  is_employer_contribution?: boolean;
}

/** The stored key with no blanks around it; '' when there is none. */
export const deductionKeyOf = (d: Pick<KeyedDeduction, 'cfdi_clave_sat'>): string => (d.cfdi_clave_sat ?? '').trim();

/** A deduction of 0.00 writes no node (NOM96), and an employer's contribution is not on the receipt: neither needs a key. */
const isOnTheReceipt = (d: KeyedDeduction): boolean =>
  !d.is_employer_contribution && new Decimal(d.amount).toDecimalPlaces(2).greaterThan(0);

/** The deductions of a receipt that cannot be stated, each an item of the refusal of the stamp. */
export function deductionKeyRefusals(deductions: readonly KeyedDeduction[]): KeyedText[] {
  return deductions.filter(isOnTheReceipt).flatMap((d): KeyedText[] => {
    const params = { type: d.deduction_type, concept: d.description?.trim() || d.deduction_type };
    const stored = deductionKeyOf(d);
    if (stored === '') return [{ key: 'payroll.cfdi.deduction.no_key', params }];
    if (DEDUCTION_TYPE_KEYS.includes(stored)) return [];
    return [{ key: 'payroll.cfdi.deduction.key_not_in_catalogue', params: { ...params, stored } }];
  });
}

/** What `pay-run calculate` says of a worker whose deductions could not be stamped. It stops nothing. */
export interface DeductionWithoutSatKey {
  reason: 'deduction_without_sat_key';
  employee: string;
  /** The types of the lines with no key, separated by commas. */
  deductions: string;
}

export function deductionsWithoutSatKey(employee: string, deductions: readonly KeyedDeduction[]): DeductionWithoutSatKey[] {
  const types = deductions.filter((d) => isOnTheReceipt(d) && deductionKeyOf(d) === '').map((d) => d.deduction_type);
  return types.length === 0 ? [] : [{ reason: 'deduction_without_sat_key', employee, deductions: [...new Set(types)].join(', ') }];
}
