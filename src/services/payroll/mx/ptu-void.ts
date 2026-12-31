import type { EntityScope } from '../../../database/scope.js';
import { voidPayRun, type VoidShown } from '../common/pay-run-void.js';

// ============================================================
// VOIDING A PTU RUN GIVES THE PROVISION BACK — MNE-001-943 (#1419), part 2
//
// The act is the one of any pay run (../common/pay-run-void.ts, MNE-001-1099);
// this door takes only a run `ptu run` calculated and answers in its words. The
// mirror credits the PTU provision, and a voided run no longer counts as paid,
// so `ptu run` pays those workers again.
// ============================================================

export interface PtuVoided {
  year: number;
  workers: number;
  amount: string;
  /** The number of each mirror posted. Empty when the run had not reached the ledger. */
  reversals: string[];
  shown: VoidShown;
}

export async function voidPtuRun(
  scope: EntityScope,
  payRunId: string,
  act: { userId: string; reason: string; dryRun?: boolean; shown?: VoidShown }
): Promise<PtuVoided> {
  const { ptu, workers, reversals, shown } = await voidPayRun(scope, payRunId, { ...act, door: 'ptu' });
  return { ...ptu!, workers, reversals, shown };
}
