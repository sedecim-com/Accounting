// ============================================================
// The legal minimum of the Anexo 24 files (decision review #1514).
//
// The panel answer for the minimum files the entity's ledger accounts and
// their first-level subaccounts, with every deeper level rolled up into the
// first-level subaccount above it. RMF 2026 rule 2.8.1.5 fr. I sends the
// catalogue at least at ledger-account and first-level-subaccount level,
// fr. II asks the same floor of the trial balance, and Anexo 24 section E
// names the accounts auxiliary of the ledger account and/or first-level
// subaccount.
//
// The option it replaces cut at `accounts.account_level <= 2`. That column
// is tree depth, and on the seeded chart depth 1 and 2 are 1000 and 1100,
// statement headings (assets, current assets) that fr. I says are neither
// ledger accounts nor first-level subaccounts. The minimum filed headings
// only.
//
// WHERE THE LEDGER ACCOUNT IS. Depth cannot say it: on the seeded chart the
// ledger account 1110 is at depth 3 and 4100 at depth 2. So it is found
// branch by branch: the first account from the root that is not a heading.
// An account is a heading when
//   · it is a header (`is_header`), which is how the seeded chart marks
//     1000, 1100, 2000, 4000...;
//   · or its grouping code is one of the statement concepts of the SAT, the
//     rows the grouping-code table prints with no level (100, 100.01,
//     100.02, 200, 200.01, 200.02, 300, 400, 500, 600, 700, 800), which is
//     how an imported chart, where no account is a header, marks them;
//   · or it has no grouping code yet. Then nothing says what it is, and
//     reading it as a heading moves the floor DOWN, never up: the file
//     carries more detail, never less than the minimum.
// Every account above a branch's ledger account is filed (headings keep the
// SubCtaDe chain resolvable), and so are the ledger account and its
// children. An account two or more levels under the ledger account is not
// filed: its figures and movements belong to its first-level subaccount.
// ============================================================

/** The panel value of the legal minimum. */
export const MINIMUM_LEVELS = 'hasta_subcuenta_primer_nivel';

/**
 * The statement concepts that the grouping-code table of the Anexo 24 RMF
 * 2026 (section A, item a) prints with no level: the ones RMF 2026 rule
 * 2.8.1.5 fr. I lists as not being ledger accounts.
 */
export const SAT_HEADING_GROUPING_CODES: ReadonlySet<string> = new Set([
  '100', '100.01', '100.02', '200', '200.01', '200.02', '300', '400', '500', '600', '700', '800',
]);

/** What the population needs to know about one account of the chart. */
export interface ChartNode {
  code: string;
  parent_code: string | null;
  is_header: boolean;
  codigo_agrupador_sat: string | null;
}

/** True when the account is a statement heading, not a ledger account. */
export function isStatementHeading(node: ChartNode): boolean {
  const code = node.codigo_agrupador_sat?.trim() ?? '';
  return node.is_header || code === '' || SAT_HEADING_GROUPING_CODES.has(code);
}

/**
 * For each account of the chart, the code of the account it is filed under
 * at the legal minimum: itself when it is filed, else the first-level
 * subaccount it rolls up into. Pure: the same chart gives the same map.
 */
export function minimumFilingAccounts(nodes: readonly ChartNode[]): Map<string, string> {
  const byCode = new Map(nodes.map((n) => [n.code, n]));
  const filedUnder = new Map<string, string>();
  for (const node of nodes) {
    // The path from the root down to this account. The `seen` set ends a
    // hand-edited parent cycle instead of looping on it.
    const path: ChartNode[] = [];
    const seen = new Set<string>();
    for (let n: ChartNode | undefined = node; n !== undefined && !seen.has(n.code); ) {
      seen.add(n.code);
      path.unshift(n);
      n = n.parent_code === null ? undefined : byCode.get(n.parent_code);
    }
    const major = path.findIndex((n) => !isStatementHeading(n));
    const filed = major === -1 || path.length - 1 <= major + 1;
    filedUnder.set(node.code, filed ? node.code : path[major + 1].code);
  }
  return filedUnder;
}

/** The codes filed at the legal minimum. */
export function minimumFiledCodes(nodes: readonly ChartNode[]): Set<string> {
  const filedUnder = minimumFilingAccounts(nodes);
  return new Set([...filedUnder].filter(([code, under]) => code === under).map(([code]) => code));
}
