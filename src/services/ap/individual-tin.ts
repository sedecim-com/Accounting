/** An SSN, ITIN or ATIN: nine digits as XXX-XX-XXXX, the hyphens optional. Also an employee's SSN (MNE-001-1122). */
export const INDIVIDUAL_TIN_RE = /^(\d{3})-?(\d{2})-?(\d{4})$/;

/** The number in the IRS's XXX-XX-XXXX, or null when it is not nine digits so. Never echoes it. */
export function individualTin(raw: string): string | null {
  const m = INDIVIDUAL_TIN_RE.exec(raw.trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
