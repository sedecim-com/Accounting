import { t } from '../i18n/index.js';
import type { SaldoPorPeriodo } from '../services/accounting/account-service.js';

/**
 * What `account balance show` and `ledger balance show` print: the same rows
 * and the same notes, so the two doors to one figure cannot drift apart.
 */
export function periodBalanceView(balances: SaldoPorPeriodo[]): {
  rows: Array<Omit<SaldoPorPeriodo, 'carry_differs'>>;
  notes: string[];
} {
  const notes: string[] = [];
  if (balances.some((b) => b.period_status === 'open' || b.period_status === 'soft_close')) {
    notes.push(t('ledger.account.balance.open_period_note'));
  }
  const rows = balances.map(({ carry_differs, ...row }) => {
    if (carry_differs) {
      notes.push(t('ledger.balance.carry_differs', { period: row.period_name, ...carry_differs }));
    }
    return row;
  });
  return { rows, notes };
}
