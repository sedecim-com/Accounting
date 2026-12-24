import { t, type Language, type TranslationKey } from './index.js';
import type { DepositExclusion, DepositExclusionReason } from '../services/payroll/usa/nacha-generator.js';

// MNE-001-1348 (#1533) · A paycheck the US deposit file does not carry, in
// words. The service answers a reason by code; the API and the terminal render
// it here, so both say the same. The caller names the language, with no default.

const REASON_TEXT: Readonly<Record<DepositExclusionReason, TranslationKey>> = {
  already_in_file: 'payrun.deposit_file.excluded.already_in_file',
  no_net_pay: 'payrun.deposit_file.excluded.no_net_pay',
  employee_not_us: 'payrun.deposit_file.excluded.employee_not_us',
  no_bank_account: 'payrun.deposit_file.excluded.no_bank_account',
  incomplete_bank_account: 'payrun.deposit_file.excluded.incomplete_bank_account',
};

/** Who, which paycheck, how much and why; and that the payment is still pending, or which file pays it. */
export function depositExclusionText(e: DepositExclusion, language: Language): string {
  return t(
    REASON_TEXT[e.reason],
    {
      number: e.employee_number, name: e.employee_name, paycheck: e.paycheck_id, amount: e.net_pay,
      batch: e.batch_id ?? '', day: e.file_made_on ?? '',
    },
    language
  );
}
