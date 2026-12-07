import type { Command } from 'commander';
import { hojasDe } from './riesgos-retrofit.js';
import { riskOf } from './risk.js';

// ============================================================
// THE LEAVES THAT DO NOT YET SAY WHERE THEY RUN (MNE-001-694, #952 stage 1)
//
// `declareRisk` takes a locality since this task: `remote` ('server' or
// 'local-only'), the options and arguments that name a file on the caller's
// machine, and whether the leaf needs a terminal or runs for a long time. The
// gateway of #952 can only mount a route for a leaf that answers, so a leaf
// without an answer is debt, and this list names it.
//
// It works like the audit baseline in audit.ts, and only goes down:
//   · a leaf without locality that is not here turns the test red, so a NEW
//     command has to declare where it runs;
//   · an entry that now declares, or no longer exists, turns it red too, so
//     declaring a leaf means deleting its line;
//   · tests/cli/kernel/locality.spec.ts keeps a frozen photo of this list as it
//     was born, so a line cannot be swapped for a new one.
//
// MNE-001-695, 696 and 697 declare the families and take it to zero.
// Paths in code-point order.
// ============================================================

// NOTE: one path per line in a template block, not quoted strings. The E5.1
// criterion that checks every declared idempotency scope reaches the store
// (src/plan/criteria/e5-1.ts) reads every single-quoted literal under src/cli
// as a use of a scope, and paths like `receipt record` are also scope names:
// quoted here, they would keep that criterion green with the handler's own
// scope gone, which its mutants prove. Empty lines are dropped, so the list
// can reach zero.
export const LOCALITY_BASELINE: readonly string[] = `
account archive
account balance show
account create
account edit
account list
account map check
account map import
account map list
account map set
account restore
account role list
account role seed
account role set
account role sync
account set
account show
ai stats
annual figure record
annual income-tax close
ap check
ap reconcile
approvals grant
approvals list
approvals revoke
ar check
ar reconcile
asset category seed
asset create
asset dispose
asset edit
asset restore
asset retire
audit list
audit show
backup create
backup export
backup list
backup restore
backup verify
bank account create
bank account edit
bank account list
bank account set
bank account show
bank adjustment create
bank book-item list
bank check reconcile
bank fee post
bank interest post
bank match apply
bank match create
bank match preview
bank match run
bank match unapply
bank reconciliation approve
bank reconciliation close
bank reconciliation generate
bank reconciliation list
bank reconciliation open
bank reconciliation post
bank reconciliation reopen
bank reconciliation run
bank reconciliation status
bank reconciling-item assign
bank reconciling-item correct
bank reconciling-item list
bank statement check
bank statement import
bank statement list
bank statement show
bank transaction list
bank transaction reclassify
bank transaction show
batch check
batch list
batch post
batch reverse
batch show
bill approve
bill create
bill inbox answer
bill inbox edit
bill inbox list
bill inbox run
bill line set
bill list
bill rule create
bill rule list
bill show
bill void
cashflow generate
cashflow reconcile
cfdi explain
cfdi list
cfdi post
cfdi show
cfdi status show
cfdi status sync
chart import
close
closing check
closing explain
closing fx revalue
closing pack generate
closing pack verify
closing preview
closing run
compact
credit-note apply
credit-note create
credit-note issue
credit-note list
credit-note show
customer archive
customer create
customer edit
customer list
customer restore
customer show
customer tax list
customer tax set
customer tax show
deferred-revenue create
deferred-revenue run
depreciation post
depreciation run
diot check
diot export
diot generate
doctor
drafts
e-accounting balance check
e-accounting balance generate
e-accounting balance seal
e-accounting catalog generate
e-accounting catalog seal
e-accounting subledger generate
e-accounting voucher generate
employee create
employee edit
employee list
employee show
entities
entity archive
entity create
entity edit
entity list
entity risk-premium add
entity risk-premium list
entity show
entity unset
entity use
entry check
entry create
entry edit
entry export
entry import
entry line list
entry list
entry post
entry preview
entry reverse
entry show
entry void
filing correct
filing prepare
filing record
filing workpaper generate
fx rate download
fx rate list
fx rate set
fx rate show
garnishment archive
garnishment list
garnishment record
imss sua export
ingest
invoice create
invoice delete
invoice edit
invoice issue
invoice list
invoice series check
invoice series list
invoice show
invoice void
isn calculate
isn rate list
isn rate set
jobs adopt
jobs create
jobs disable
jobs enable
jobs history
jobs list
jobs run-due
jobs unadopt
ledger auxiliary show
ledger balance show
ledger check
ledger stale-draft list
ledger subcent correct
ledger subcent list
legal-parameter import
legal-parameter list
memory correct
memory restore
memory retire
memory teach
onboard
opening-balance check
opening-balance import
outbox list
outbox run
pay-period create
pay-period list
pay-run approve
pay-run calculate
pay-run create
pay-run post
pay-schedule create
pay-schedule list
payment apply
payment create
payment reverse
payment trace record
payment unapply
payroll accrue
payslip list
payslip show
pending define
pending dismiss
pending explain
pending reopen
period list
period open
period reopen
period show
prepaid create
prepaid list
prepaid run
prepaid show
prompt-size
providers approve
ptu close
question answer
question list
receipt allocation close
receipt apply
receipt cause record
receipt list
receipt record
receipt reverse
receipt show
receipt trace record
receipt transfer record
receipt unapply
rep missing list
rep reconcile
report aged-payable show
report aged-receivable show
report balance-sheet show
report general-ledger show
report income-statement show
report trial-balance show
report view show
report view sync
review
sat cred add
sat cred audit
sat cred revoke
sat cred status
sat download check
sat download create
sat download list
sat download reconcile
sat download status
sat package download
sat quota show
sessions
skills drafts
skills list
skills view
status
subscription delivery sweep
tax-deposit list
tax-deposit record
tenant create
tenant list
usage
user archive
user create
user list
vendor 1099 generate
vendor 1099 list
vendor 1099 mark-filed
vendor create
vendor edit
vendor list
vendor show
vendor tax set
vendor terms set
vendor w9 record
w2 prepare
w2 reconcile
webhooks create
webhooks deliveries
webhooks disable
webhooks list
whoami
year carry-forward run
year create
year list
year show
`
  .split('\n')
  .filter((line) => line !== '');

export interface LocalityAudit {
  /** Leaves without locality that are not in the baseline. The test fails on any. */
  missing: string[];
  /** Baseline entries that now declare, or are no longer a leaf: delete them. */
  obsolete: string[];
}

export function auditLocality(
  program: Command,
  known: readonly string[] = LOCALITY_BASELINE
): LocalityAudit {
  const undeclared = new Set(
    hojasDe(program)
      .filter(({ cmd }) => riskOf(cmd)?.remote === undefined)
      .map((leaf) => leaf.ruta)
  );
  const baseline = new Set(known);
  return {
    missing: [...undeclared].filter((path) => !baseline.has(path)),
    obsolete: [...baseline].filter((path) => !undeclared.has(path)),
  };
}
