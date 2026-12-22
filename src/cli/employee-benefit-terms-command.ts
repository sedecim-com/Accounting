import type { Command } from 'commander';
import { resolveReviewer } from '../ai/draft-service.js';
import { EMPLOYEE_BENEFIT_TERMS } from '../services/payroll/mx/employee-benefit-terms.js';
import {
  listEmployeeBenefitTerms,
  setEmployeeBenefitTerms,
} from '../services/payroll/mx/employee-benefit-terms-service.js';
import {
  ExitCode,
  argumentByKey,
  declareRisk,
  describeCommand,
  optionByKey,
  render,
  withContext,
  withLimit,
  withOutput,
} from './kernel/index.js';
import { t } from '../i18n/index.js';
import type { EmployeeCommonOpts, EmployeeLeafKit } from './employee-command.js';

// ============================================================
// employee benefit-terms set | list (decision review #1502)
//
// The setting `employee_benefit_terms`: a worker's own year-end bonus days,
// vacation premium and extra vacation days, dated, over the entity's panel
// answers (LFT art. 25 fr. IX lets the contract agree more than arts. 87 and
// 80 set). `set` inserts one row from its date with its source; only the
// entity's administrator (settings:manage) answers it, and a figure below
// the legal floor of that date is refused. The settlement and the monthly
// accrual read the row in force on the date of their fact.
// Agent ✗: it changes what the settlement pays and the accrual books.
// ============================================================

interface SetOpts extends EmployeeCommonOpts {
  terms: string;
  effectiveFrom: string;
  yearEndBonusDays?: string;
  vacationPremium?: string;
  extraVacationDays?: string;
  source: string;
}

export function registerEmployeeBenefitTerms(family: Command, kit: EmployeeLeafKit): void {
  const group = describeCommand(family.command('benefit-terms').alias('prestaciones'), 'help.employee.benefit_terms.description');

  const set = describeCommand(group.command('set').alias('fijar'), 'help.employee.benefit_terms.set.description');
  argumentByKey(set, '<employee>', 'help.employee.benefit_terms.argument.employee');
  withOutput(withContext(set));
  optionByKey(set, '--terms <terms>', 'help.employee.benefit_terms.set.option.terms', {
    mandatory: true,
    params: { terms: EMPLOYEE_BENEFIT_TERMS.join(' | ') },
  });
  optionByKey(set, '--effective-from <date>', 'help.employee.benefit_terms.set.option.effective_from', { mandatory: true });
  optionByKey(set, '--year-end-bonus-days <days>', 'help.employee.benefit_terms.set.option.year_end_bonus_days');
  optionByKey(set, '--vacation-premium <fraction>', 'help.employee.benefit_terms.set.option.vacation_premium');
  optionByKey(set, '--extra-vacation-days <days>', 'help.employee.benefit_terms.set.option.extra_vacation_days');
  optionByKey(set, '--source <text>', 'help.employee.benefit_terms.set.option.source', { mandatory: true });
  declareRisk(set, {
    risk: 'escritura',
    agent: false,
    remote: 'server',
    fileOutputs: ['output'],
    writes: 'employee_benefit_terms (insert only) and audit_log; no journal entry',
  });
  set.addHelpText('after', () => `\n${t('help.employee.benefit_terms.set.footer')}\n`);
  set.action((ref: string, opts: SetOpts) =>
    kit.run(async () => {
      const scope = await kit.scopeForWrite(opts);
      const reviewer = await resolveReviewer(scope.tenantId, opts.user);
      const row = await setEmployeeBenefitTerms(
        ref,
        {
          terms: opts.terms,
          effectiveFrom: opts.effectiveFrom,
          yearEndBonusDays: opts.yearEndBonusDays,
          vacationPremium: opts.vacationPremium,
          extraVacationDays: opts.extraVacationDays,
          source: opts.source,
        },
        scope,
        { userId: reviewer.userId }
      );
      render([{ ...row }], { ...opts, idField: 'id' });
      return ExitCode.OK;
    })
  );

  const list = describeCommand(group.command('list').alias('listar'), 'help.employee.benefit_terms.list.description');
  argumentByKey(list, '<employee>', 'help.employee.benefit_terms.argument.employee');
  withOutput(withLimit(withContext(list)));
  declareRisk(list, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  list.addHelpText('after', () => `\n${t('help.employee.benefit_terms.list.footer')}\n`);
  list.action((ref: string, opts: EmployeeCommonOpts & { limit?: number }) =>
    kit.run(async () => {
      const scope = await kit.scopeForRead(opts);
      const rows = await listEmployeeBenefitTerms(ref, scope);
      const shown = rows.slice(0, opts.limit ?? rows.length);
      render(shown.map((r) => ({ ...r })), { ...opts, total: rows.length, idField: 'id' });
      return ExitCode.OK;
    })
  );
}
