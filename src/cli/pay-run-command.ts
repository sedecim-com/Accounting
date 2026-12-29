import { readFileSync } from 'node:fs';
import * as readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { InvalidArgumentError, type Command } from 'commander';
import { z } from 'zod';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { entityScope, type EntityScope } from '../database/scope.js';
import { PAY_RUN_TYPES } from '../database/enums.js';
import { conLlave, hashDeCarga, mirarLlave } from '../services/idempotency/idempotency-store.js';
import {
  approvePayRun,
  calculatePayRun,
  createPayRun,
  getPayRun,
  type EmployeePayInput,
  type PayRunSummary,
  type PayRunWarning,
} from '../services/payroll/common/pay-run-service.js';
import { hallazgosQueBloquean } from '../services/payroll/common/employer-liability-service.js';
import type { StaleAnnualParameter } from '../services/payroll/mx/annual-parameters.js';
import type { ResultadoAcumulacion } from '../services/payroll/common/employer-liability-service.js';
import { ConflictError } from '../utils/errors.js';
import { parseForClient } from '../utils/zod-client-errors.js';
import { getLanguage, t, type TranslationKey } from '../i18n/index.js';
import { confirmarConReintento, noEntendi, yesNoPrompt } from './kernel/confirmacion.js';
import type { Palette } from './palette.js';
import type { AskText } from './payment-method-option.js';
import { registerPayRunDepositCommand } from './pay-run-deposit-command.js';
import { registerPayRunPostCommand } from './pay-run-post-command.js';
import { registerPayRunVoidCommand } from './pay-run-void-command.js';
import {
  ExitCode,
  abortedByUser,
  blockedByState,
  declareRisk,
  exitCodeFor,
  gateMutation,
  legible,
  render,
  resolveFormat,
  requireExplicitEntity,
  usageError,
  withContext,
  withOutput,
  describeCommand,
  optionByKey,
  argumentByKey,
  type ExitCodeValue,
  type Row,
} from './kernel/index.js';
import { findingText } from '../i18n/payroll-finding-text.js';

// ============================================================
// mnemosine pay-run · corrida — MNE-001-068 (#306, part 2/4)
//
// The run of a pay period from the terminal: create, calculate, approve. Each
// leaf calls the SAME service the REST routes call (pay-run-service.ts); none
// of them computes a peso. The nouns and verbs are the catalog rows
// (docs/cli-command-catalog.md, «Orquestación de la corrida»).
//
// - `create` writes a draft run over a pay period of the entity. The service
//   reads the period inside the entity scope, so a sibling's period is a 404.
// - `calculate` takes the per-employee inputs from a JSON file, the same shape
//   the REST body carries (`employee_inputs`). There is no input stage yet
//   (`pay-run input import` is its own row), and inventing a salary-to-period
//   rule here would be a second payroll engine.
// - `approve` is IRREVERSIBLE: it seals the totals and writes the employer
//   liability (IMSS, INFONAVIT, state payroll tax). Its dry run is the real
//   approval rolled back, so what it shows is what would be written. Posting
//   the run to the ledger is `pay-run post` (MNE-001-069), not this.
//
// Neither write is open to the agent: the kernel only lets it write into a
// review queue, and a pay run is not one.
// ============================================================

export interface PayRunCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
  /** Test seam: answers the confirmation of `pay-run approve`. */
  confirm?: (question: string) => Promise<boolean>;
  /** Test seam of the question for `--method` of `pay-run post`. */
  askMethod?: AskText;
}

interface CommonOpts {
  entity?: string;
  tenant?: string;
  user?: string;
  format?: string;
  json?: boolean;
  fields?: string | boolean;
  quiet?: boolean;
  output?: string;
}

// `hours` is checked here like `amount`: an overtime line's hours are held
// against the LFT limit (LISR art. 93 fr. I), and a `null` there used to reach
// the Decimal arithmetic as a crash instead of a usage error. `days`, the days
// those hours were worked, goes to the payroll CFDI's HorasExtra (MNE-001-931);
// on any other line it is the days it pays, a fraction included (MNE-001-1322).
// Which of the two must be whole is checked in the service.
// A line keyed 014 (a leave the employer pays) or 006 (one it discounts) states
// the leave; what it needs is refused by key in the service (MNE-001-1258).
const leaveSchema = {
  disability_type: z.string().optional(),
  disability_from: z.string().optional(),
  disability_imss_certified: z.boolean().optional(),
  // Only on a 014 line that is an indemnity: "law", "collective_contract" or "law_contract" (MNE-001-1273).
  disability_indemnity_due_by: z.string().optional(),
};
const earningSchema = z
  .object({
    earning_type: z.string().min(1),
    amount: z.number().finite(),
    hours: z.number().finite().nonnegative().optional(),
    days: z.number().finite().positive().optional(),
    // The first day of the week of an overtime line's hours (MNE-001-1318); the date is checked in the service.
    overtime_week: z.string().optional(),
    ...leaveSchema,
  })
  .passthrough();
const deductionSchema = z
  .object({
    deduction_type: z.string().min(1),
    is_pre_tax: z.boolean(),
    amount: z.number().finite(),
    // The rate of a Mexican local_salary_tax, a fraction: LISR art. 96 lets it lower the ISR base up to 0.05 (#1509).
    rate: z.number().finite().optional(),
    days: z.number().int().positive().optional(),
    ...leaveSchema,
  })
  .passthrough();
const employeeInputSchema = z
  .object({
    employee_id: z.string().uuid(),
    earnings: z.array(earningSchema).min(1),
    deductions: z.array(deductionSchema).optional(),
    hours_worked: z.number().finite().optional(),
  })
  .strict();
const inputsSchema = z.array(employeeInputSchema).min(1);

/**
 * The inputs of a calculation, read from the text of a file.
 *
 * Validated before anything is written: the service calculates employee by
 * employee, each in its own transaction, so a bad line in the middle leaves
 * the first half of the run written. A repeated employee is refused here for
 * the same reason, since the second paycheck would hit UNIQUE(pay_run_id,
 * employee_id) after the first one was already in.
 */
export function parseEmployeeInputs(text: string, path: string): EmployeePayInput[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw usageError({ key: 'payrun.file_invalid', params: { path, detail: (err as Error).message } });
  }
  // The REST body's envelope is unwrapped before validating, so one schema
  // checks the list whatever the shape and the reported field is prefixed
  // with the envelope only when the file carried it.
  const wrapped = typeof raw === 'object' && raw !== null && !Array.isArray(raw) && 'employee_inputs' in raw;
  const list: unknown = wrapped ? (raw as { employee_inputs: unknown }).employee_inputs : raw;
  // The zod issue becomes prose only through the adapter (#367), like every
  // other surface that shows one to a person.
  const parsed = parseForClient(inputsSchema, list);
  if (!parsed.success) {
    const issue = parsed.issues[0];
    const field = [wrapped ? 'employee_inputs' : '', issue.path].filter(Boolean).join('.');
    const detail = `${field || '(root)'}: ${issue.message}`;
    throw usageError({ key: 'payrun.file_invalid', params: { path, detail } });
  }
  const inputs = parsed.data as EmployeePayInput[];
  const seen = new Set<string>();
  for (const i of inputs) {
    if (seen.has(i.employee_id)) {
      throw usageError({ key: 'payrun.file_duplicate_employee', params: { path, employee: i.employee_id } });
    }
    seen.add(i.employee_id);
  }
  return inputs;
}

/** The run as one printable row. */
/** The name of each parameter of `MX_ANNUAL_PARAMETERS`, by its key in its table. */
const ANNUAL_PARAMETER_LABEL: Readonly<Record<string, TranslationKey>> = {
  salario_minimo_general_diario: 'payroll.parameter.minimum_wage_general',
  salario_minimo_frontera_diario: 'payroll.parameter.minimum_wage_border',
  uma_daily: 'payroll.parameter.uma_daily',
  'uma.monthly': 'payroll.parameter.uma_monthly',
};

/** A warning of `calculatePayRun` (MNE-001-636), in the language of the terminal. */
export function staleParameterText(s: StaleAnnualParameter): string {
  const label = ANNUAL_PARAMETER_LABEL[s.key];
  return t('payrun.calculate.stale_parameter', {
    parameter: label ? t(label) : s.key,
    value: s.value,
    since: s.since,
    due: s.dueFrom,
    pay_date: s.payDate,
  });
}

const NOTICE_TEXT: Readonly<Record<Extract<PayRunWarning, { reason: string }>['reason'], TranslationKey>> = {
  not_certified: 'payrun.calculate.leave_not_certified',
  child_care_licence: 'payrun.calculate.leave_child_care_licence',
  already_charged: 'payrun.calculate.leave_already_charged',
  deduction_without_sat_key: 'payrun.calculate.deduction_without_sat_key',
};

/** Any warning of `calculatePayRun`, in the language of the terminal. */
export function payRunWarningText(w: PayRunWarning): string {
  if (!('reason' in w)) return staleParameterText(w);
  const { reason, ...params } = w;
  return t(NOTICE_TEXT[reason], params);
}

export function payRunRow(r: PayRunSummary): Row {
  return {
    id: r.id,
    status: r.status,
    type: r.run_type,
    tax_year: r.tax_year_used,
    employees: r.employee_count,
    gross: r.total_gross,
    employee_taxes: r.total_employee_taxes,
    employer_taxes: r.total_employer_taxes,
    net_pay: r.total_net_pay,
    employer_cost: r.total_employer_cost,
  };
}

/** The employer liability an approval writes, one row per tax and period. */
export function liabilityRows(r: ResultadoAcumulacion): Row[] {
  return r.renglones.map((l) => ({
    tax_type: l.taxType,
    jurisdiction: l.jurisdiction,
    period: `${l.periodStart}..${l.periodEnd}`,
    amount: l.importe,
    due_date: l.fechaLimite,
    action: l.accion,
  }));
}

const RUN_NUMERIC = ['gross', 'employee_taxes', 'employer_taxes', 'net_pay', 'employer_cost'];

const EXAMPLES = {
  create: `
Examples:
  # A regular run over a pay period of the active entity.
  mnemosine pay-run create --period 3f0c2a1e-5b7d-4c89-a1e2-6d4f8b9c0a17
  # A year-end bonus run over the same period.
  mnemosine pay-run create --period 3f0c2a1e-5b7d-4c89-a1e2-6d4f8b9c0a17 --type bonus --json
`,
  calculate: `
Examples:
  # Gross to net for every employee in the file: [{"employee_id": "…",
  # "earnings": [{"earning_type": "salary", "amount": 7500}]}, …]
  mnemosine pay-run calculate 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d --file quincena-2026-07-1.json
  # In that file, overtime paid double is one line of "earnings" for each week,
  # with its hours and the first day of that week. The labour limit is of each
  # week (9 hours in 2026 and 2027); without "overtime_week" the hours pass only
  # while they all fit in one week. The hours beyond it are paid triple, in a
  # line of type "overtime_triple", which is taxed whole. The exempt part keeps
  # its own cap, 5 UMA for each week of the period (key overtime_exempt_weeks).
  # {"earning_type": "overtime", "amount": 1350, "hours": 9, "days": 3,
  #  "overtime_week": "2026-07-06"}
  # A disability leave the employer pays is one more line of
  # "earnings". A leave it discounts is a line of "deductions" with
  # "cfdi_clave_sat": "006", "is_pre_tax": false and the same leave data:
  # {"earning_type": "social_welfare", "cfdi_clave_sat": "014", "amount": 1650,
  #  "days": 5, "disability_type": "02", "disability_from": "2026-07-06",
  #  "disability_imss_certified": true}
  # That line is a subsidy, exempt from ISR up to the yearly limit of social
  # welfare. If it is an indemnity for a work risk ("01") or an illness ("02"),
  # add what makes it due and it is exempt whole: "law", "collective_contract"
  # or "law_contract".
  #  "disability_indemnity_due_by": "collective_contract"
  # In a run of type bonus, final or off_cycle, a line may state the days it
  # pays, up to three decimals: the CFDI declares them, or 1 when no line does.
  # {"earning_type": "aguinaldo", "amount": 7500, "days": 15}
  # A deduction carries the SAT key of its concept in "cfdi_clave_sat" (004 is
  # for what the catalogue does not name). Without it the CFDI is not stamped.
  # {"deduction_type": "salary_advance", "is_pre_tax": false, "amount": 500,
  #  "cfdi_clave_sat": "012"}
`,
  approve: `
Examples:
  # ALWAYS this one first: the real approval, rolled back. It shows the employer
  # liability the approval would write and any blocking finding.
  mnemosine pay-run approve 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d --dry-run
  # The approval, with a key: a retry returns the recorded result.
  mnemosine pay-run approve 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d --yes --idempotency-key corrida-2026-07-1
`,
};

function runType(value: string): string {
  if (!(PAY_RUN_TYPES as readonly string[]).includes(value)) {
    throw new InvalidArgumentError(t('payrun.type_unknown', { types: PAY_RUN_TYPES.join(', ') }));
  }
  return value;
}

/** A state refusal of the service is exit 5 (blocked by state), not 6 (key conflict). */
async function blockedOnConflict<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ConflictError) throw blockedByState(err.messageKey ?? err.message);
    throw err;
  }
}

export function registerPayRunCommand(program: Command, deps: PayRunCommandDeps): void {
  const p = deps.palette;
  // The help of this family is rendered by key (#314):
  // help.pay_run.<leaf>.{description,option.<flag>,argument.<name>}.
  const payRun = describeCommand(program.command('pay-run').alias('corrida'), 'help.pay_run.description');

  const run = async (fn: () => Promise<ExitCodeValue | void>): Promise<void> => {
    try {
      const code = await fn();
      await deps.shutdown(code ?? 0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  /** A write names its entity; the tenant goes first because entity lookup runs under RLS. */
  const scopeForWrite = async (opts: CommonOpts): Promise<EntityScope> => {
    bootstrapTenant(opts.tenant);
    const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
    return entityScope(ctx.tenantId, ctx.entityId);
  };

  const ask = async (question: string): Promise<boolean> => {
    if (deps.confirm) return deps.confirm(question);
    if (!stdin.isTTY) return false;
    const rl = readline.createInterface({ input: stdin, output: stdout });
    try {
      const answer = await confirmarConReintento(
        (q) => rl.question(q).catch(() => null),
        p.cyan(yesNoPrompt(question))
      );
      if (answer.incomprendida !== undefined) process.stderr.write(`${noEntendi(answer.incomprendida)}\n`);
      return answer.si;
    } finally {
      rl.close();
    }
  };

  // ---- pay-run create ------------------------------------------------
  const create = describeCommand(payRun.command('create').alias('crear'), 'help.pay_run.create.description');
  withContext(create);
  withOutput(create);
  optionByKey(create, '--period <id>', 'help.pay_run.create.option.period');
  optionByKey(create, '--type <type>', 'help.pay_run.create.option.type', {
    params: { types: PAY_RUN_TYPES.join(' | ') },
    parser: runType,
    defaultValue: 'regular',
  });
  declareRisk(create, { risk: 'escritura', agent: false, writes: 'pay_runs (one draft row)' });
  create.addHelpText('after', EXAMPLES.create);
  create.action((opts: CommonOpts & { period?: string; type: string }) =>
    run(async () => {
      const period = opts.period;
      if (!period) throw usageError({ key: 'payrun.create.period_required' });
      const scope = await scopeForWrite(opts);
      const reviewer = await resolveReviewer(scope.tenantId, opts.user);
      // A period that already has its regular run is a state, not a key clash: exit 5.
      const id = await blockedOnConflict(() =>
        createPayRun(
          {
            tenant_id: scope.tenantId,
            pay_period_id: period,
            run_type: opts.type as (typeof PAY_RUN_TYPES)[number],
            employee_inputs: [],
            created_by: reviewer.userId,
          },
          scope
        )
      );
      render([payRunRow(await getPayRun(id, scope))], { ...opts, idField: 'id', numeric: RUN_NUMERIC });
      if (legible(opts)) process.stderr.write(p.dim(`  ${t('payrun.create.next', { id })}\n`));
    })
  );

  // ---- pay-run calculate ---------------------------------------------
  const calculate = describeCommand(
    argumentByKey(payRun.command('calculate').alias('calcular'), '<id>', 'help.pay_run.calculate.argument.id'),
    'help.pay_run.calculate.description'
  );
  withContext(calculate);
  withOutput(calculate);
  // The object shape goes in as a parameter: a literal brace is a placeholder to t().
  optionByKey(calculate, '--file <path>', 'help.pay_run.calculate.option.file', {
    params: { shape: '{"employee_inputs": [...]}' },
  });
  declareRisk(calculate, {
    risk: 'escritura',
    agent: false,
    writes:
      'paychecks with their earnings, deductions and taxes, replacing the ones the run had; pay_runs totals; ' +
      'NEVER journal_entries',
  });
  calculate.addHelpText('after', EXAMPLES.calculate);
  calculate.action((id: string, opts: CommonOpts & { file?: string }) =>
    run(async () => {
      if (!opts.file) throw usageError({ key: 'payrun.calculate.file_required' });
      let text: string;
      try {
        text = readFileSync(opts.file, 'utf8');
      } catch (err) {
        throw usageError({ key: 'payrun.file_invalid', params: { path: opts.file, detail: (err as Error).message } });
      }
      const inputs = parseEmployeeInputs(text, opts.file);
      const scope = await scopeForWrite(opts);
      const reviewer = await resolveReviewer(scope.tenantId, opts.user);
      const before = await getPayRun(id, scope);
      const calculation = await blockedOnConflict(() =>
        calculatePayRun(
          id,
          {
            tenant_id: scope.tenantId,
            pay_period_id: before.pay_period_id,
            employee_inputs: inputs,
            created_by: reviewer.userId,
          },
          scope
        )
      );
      // A yearly parameter the pay date found without its new row (MNE-001-636), and
      // the leaves to look at (MNE-001-1258): a field of the row in JSON, otherwise lines on stderr.
      const warnings = calculation.warnings.map(payRunWarningText);
      const row = payRunRow(await getPayRun(id, scope));
      const asJson = ['json', 'ndjson'].includes(resolveFormat(opts));
      render([asJson ? { ...row, warnings } : row], { ...opts, idField: 'id', numeric: RUN_NUMERIC });
      if (!asJson) for (const w of warnings) process.stderr.write(p.yellow(`${w}\n`));
      if (legible(opts)) process.stderr.write(p.dim(`  ${t('payrun.calculate.next', { id })}\n`));
    })
  );

  // ---- pay-run approve -----------------------------------------------
  const approve = describeCommand(
    argumentByKey(payRun.command('approve').alias('aprobar'), '<id>', 'help.pay_run.approve.argument.id'),
    'help.pay_run.approve.description'
  );
  withContext(approve);
  withOutput(approve);
  declareRisk(approve, {
    risk: 'irreversible',
    agent: false,
    llave: { scope: 'pay-run approve' },
    writes:
      'pay_runs (status calculated → approved, approved_by/at); employer_tax_liabilities ' +
      '(IMSS, INFONAVIT and state payroll tax of the run); NEVER journal_entries',
  });
  approve.addHelpText('after', EXAMPLES.approve);
  approve.action(
    (
      id: string,
      opts: CommonOpts & { dryRun?: boolean; yes?: boolean; idempotencyKey?: string },
      cmd: Command
    ) =>
      run(async () => {
        const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
        const scope = await scopeForWrite(opts);
        const reviewer = await resolveReviewer(scope.tenantId, opts.user);
        const runBefore = await getPayRun(id, scope);
        type Recorded = { result: ResultadoAcumulacion } & Record<string, unknown>;
        const key = { scope: 'pay-run approve', clave: opts.idempotencyKey, payloadHash: hashDeCarga(scope.entityId, id) };

        // The key is looked at BEFORE the rehearsal: a retry finds the run
        // already approved, and the rehearsal would refuse it instead of
        // returning the recorded result the key promises.
        const recorded = dryRun ? undefined : await mirarLlave<Recorded>({ tenantId: scope.tenantId }, key);
        let result: ResultadoAcumulacion;
        let repeated = recorded !== undefined;
        if (recorded !== undefined) {
          result = recorded.result;
        } else {
          result = await blockedOnConflict(() => approvePayRun(id, reviewer.userId, scope, { dryRun: true }));
        }
        if (!dryRun && !repeated) {
          if (opts.yes !== true) {
            const ok = await ask(
              t('payrun.approve.confirm', {
                id,
                employees: runBefore.employee_count,
                net: runBefore.total_net_pay,
              })
            );
            if (!ok) throw abortedByUser({ key: 'payrun.approve.aborted' });
          }
          const done = await conLlave<Recorded>(
            { tenantId: scope.tenantId, entityId: scope.entityId },
            key,
            async () => ({
              result: await blockedOnConflict(() => approvePayRun(id, reviewer.userId, scope)),
            })
          );
          result = done.resultado.result;
          repeated = done.repetido;
        }

        const blocking = hallazgosQueBloquean(result.hallazgos);
        const runAfter = await getPayRun(id, scope);
        if (!legible(opts)) {
          render(
            [
              {
                ...payRunRow(runAfter),
                dry_run: dryRun,
                repeated,
                liabilities: liabilityRows(result),
                findings: result.hallazgos.map((h) => ({
                  code: h.codigo, severity: h.severidad, message: findingText(h, getLanguage()),
                })),
              },
            ],
            { ...opts, idField: 'id' }
          );
        } else {
          render(liabilityRows(result), { ...opts, idField: 'tax_type', numeric: ['amount'] });
          for (const h of result.hallazgos) process.stderr.write(p.yellow(`  ⚠ ${h.codigo}: ${findingText(h, getLanguage())}\n`));
          const done = dryRun ? 'payrun.approve.dry_run' : repeated ? 'payrun.approve.repeated' : 'payrun.approve.done';
          process.stderr.write(`${dryRun ? p.yellow('◑') : p.green('✔')} ${t(done, { id, status: runAfter.status })}\n`);
        }
        // Approved with a blocking finding is still approved, but a script
        // reading the exit code must not take it for a clean run; the dry run
        // exits with the code the approval would.
        return blocking.length > 0 ? ExitCode.VALIDATION : ExitCode.OK;
      })
  );

  // ---- pay-run post (MNE-001-069, its own file) -----------------------
  const helpers = { palette: p, run, scopeForWrite, ask, askMethod: deps.askMethod, blockedOnConflict };
  registerPayRunPostCommand(payRun, helpers);

  // ---- pay-run deposit generate (MNE-001-1348, its own file) ----------
  registerPayRunDepositCommand(payRun, helpers);

  // ---- pay-run void (MNE-001-1099, its own file) ----------------------
  registerPayRunVoidCommand(payRun, helpers);
}
