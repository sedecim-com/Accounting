/**
 * MNE-001-1281 · Which accounts without a grouping code may stay out of the
 * month's files, when the firm chose in the panel to leave them out.
 *
 * RMF 2026 rule 2.8.1.5 fr. I (DOF 28 Dec 2025) wants the account number to
 * be the same in the catalogue and in the trial balance of a period. So an
 * account stays out only when neither file needs it: it carries no figure in
 * the month, and no account that is filed hangs from it. Leaving out the
 * second would file a SubCtaDe that names nothing.
 *
 * CONTRACT: the catalogue and the balance both ask here. If one of them
 * answered on its own, the balance would name an account the catalogue left
 * out, which is the refusal this rule exists to avoid.
 */
export interface AccountToFile {
  code: string;
  parentCode: string | null;
  groupingCode: string | null;
  /** Opening balance, debits, credits or closing balance other than zero in the month. */
  carriesFigures: boolean;
}

export const isUngrouped = (groupingCode: string | null): boolean =>
  groupingCode === null || groupingCode.trim() === '';

/** The codes of the ungrouped accounts the month's files may leave out. */
export function ungroupedToLeaveOut(accounts: readonly AccountToFile[]): Set<string> {
  const byCode = new Map(accounts.map((a) => [a.code, a]));
  const needed = new Set<string>();
  for (const account of accounts) {
    if (isUngrouped(account.groupingCode) && !account.carriesFigures) continue;
    let current: AccountToFile | undefined = account;
    while (current !== undefined && !needed.has(current.code)) {
      needed.add(current.code);
      current = current.parentCode === null ? undefined : byCode.get(current.parentCode);
    }
  }
  return new Set(accounts.filter((a) => !needed.has(a.code)).map((a) => a.code));
}
