import type { CfdiPreRegistration, PortfolioPeriod } from '@/types/mnemosine';

/**
 * MNE-001-1440: a document of the inbox has two states, and neither tells the other. `status` says how far the
 * installation is with it; its approval is in `requires_approval` and `approval_status`. It awaits approval
 * under the same condition as the API approves it.
 */
export const awaitsApproval = (doc: CfdiPreRegistration): boolean =>
  doc.requires_approval && doc.approval_status === 'pending' && doc.status !== 'rejected';

/** Approved, and not in the books yet. */
export const isToBeProcessed = (doc: CfdiPreRegistration): boolean => doc.approval_status === 'approved' && doc.status === 'ready';

/** Both states of a document, each by its own name. */
export const statesOf = (doc: CfdiPreRegistration): Array<{ text: string; color: 'success' | 'error' | 'warning' | 'info' }> => {
  const color = (state: string) => (/^(approved|completed)$/.test(state) ? 'success' : /^(rejected|error|duplicate)$/.test(state) ? 'error' : 'info');
  const approval = doc.approval_status || (doc.requires_approval ? 'no informada' : 'not_required');
  return [
    { text: `Proceso: ${doc.status || 'no informado'}`, color: color(doc.status) },
    { text: `Aprobación: ${approval}`, color: awaitsApproval(doc) ? 'warning' : color(approval) },
  ];
};

/** The rules that classify: one that is off is on file and does nothing. */
export const activeOf = <T extends { is_active: boolean }>(rules: readonly T[]): T[] => rules.filter((rule) => rule.is_active);

/** The state of a period, in the words of the console. The API writes `soft_close` and `hard_close`. */
export const periodStatusFromApi = (status: unknown): PortfolioPeriod['status'] => {
  const stated = typeof status === 'string' ? status.trim() : '';
  return { soft_close: 'soft_closed', hard_close: 'hard_closed' }[stated] ?? stated;
};
