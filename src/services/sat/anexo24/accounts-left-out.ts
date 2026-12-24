/**
 * MNE-001-1281, MNE-001-1282 · Which accounts may stay out of a month's file.
 *
 * RMF 2026 rule 2.8.1.5 fr. I (DOF 28 Dec 2025) wants the account number to
 * be the same in the catalogue and in the trial balance of a period. So an
 * account stays out only when the file does not need it, and no account that
 * is filed hangs from it: leaving the second out would file a SubCtaDe that
 * names nothing.
 *
 * What a file needs is its caller's to say. The catalogue needs the accounts
 * with a grouping code and the ones with a figure in the month; the balance,
 * the ones with a figure and the ones the catalogue of the month declares.
 */
export interface AccountInFile {
  code: string;
  parentCode: string | null;
  needed: boolean;
}

export const isUngrouped = (groupingCode: string | null): boolean =>
  groupingCode === null || groupingCode.trim() === '';

/** The codes of the accounts the file can do without. */
export function accountsToLeaveOut(accounts: readonly AccountInFile[]): Set<string> {
  const byCode = new Map(accounts.map((a) => [a.code, a]));
  const kept = new Set<string>();
  for (const account of accounts) {
    if (!account.needed) continue;
    let current: AccountInFile | undefined = account;
    while (current !== undefined && !kept.has(current.code)) {
      kept.add(current.code);
      current = current.parentCode === null ? undefined : byCode.get(current.parentCode);
    }
  }
  return new Set(accounts.filter((a) => !kept.has(a.code)).map((a) => a.code));
}
