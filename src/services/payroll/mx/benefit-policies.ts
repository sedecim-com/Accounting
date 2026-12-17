import { getPolicy, type PolicyContext } from '../../policy/policy-service.js';
import { AccountingError } from '../../../utils/errors.js';
import {
  DAILY_SALARY_DIVISORS,
  parseVacationDaysSchedule,
  type DailySalaryDivisor,
  type VacationDaysSchedule,
} from './finiquito-math.js';

// ============================================================
// THE PANEL KEYS OF THE LFT BENEFITS THAT THE SETTLEMENT AND THE MONTHLY
// PROVISION SHARE (decision review #1509)
//
// One reader per key, and both engines call it: the provision accrues month
// by month what the settlement pays on the day of the termination, so the two
// have to read the same answer the same way. A reader closes on declaring: a
// value it does not know is refused and named, never taken as the default.
// ============================================================

/** The policy that says how many vacation days the firm grants per service year. Its values are persisted. */
const VACATION_DAYS_SCHEDULE_POLICY = 'vacation_days_schedule';

export interface VacationDaysScheduleAnswer {
  /** The answer as the panel stores it, for the basis and the schedule's metadata. */
  value: string;
  schedule: VacationDaysSchedule;
  /** Whether the firm answered it, or the default is in use. */
  defined: boolean;
}

/**
 * Reads `vacation_days_schedule` for the entity. A firm table with a row
 * below LFT art. 76 is refused here too: `pending define` refuses it before
 * it is filed, and this covers a value filed another way.
 */
export async function readVacationDaysSchedule(ctx: PolicyContext): Promise<VacationDaysScheduleAnswer> {
  const { value, defined } = await getPolicy(ctx, VACATION_DAYS_SCHEDULE_POLICY);
  return { value, schedule: parseVacationDaysSchedule(value), defined };
}

/** The policy that says what the annual salary is divided by to get the daily wage. Its values are persisted. */
const DAILY_SALARY_DIVISOR_POLICY = 'daily_salary_divisor';

/**
 * Reads `daily_salary_divisor` for the entity: 360 (default, LFT art. 89) or
 * 365. It does not reach the minimum-wage test (minimum-wage-worker.ts), and
 * never an indemnity base, which divides by thirty or by seven whatever it says.
 */
export async function readDailySalaryDivisor(
  ctx: PolicyContext
): Promise<{ value: DailySalaryDivisor; defined: boolean }> {
  const { value, defined } = await getPolicy(ctx, DAILY_SALARY_DIVISOR_POLICY);
  const known = DAILY_SALARY_DIVISORS.find((d) => d === value);
  if (!known) {
    throw new AccountingError('POLICY_VALUE_UNKNOWN', {
      key: 'error.POLICY_VALUE_UNKNOWN.payroll_reader',
      params: { policy: DAILY_SALARY_DIVISOR_POLICY, value, known: DAILY_SALARY_DIVISORS.join(', ') },
    });
  }
  return { value: known, defined };
}
