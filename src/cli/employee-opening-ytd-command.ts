import type { Command } from 'commander';
import { resolveReviewer } from '../ai/draft-service.js';
import { addOpeningYtd, listOpeningYtd, OPENING_YTD_BASES } from '../services/payroll/usa/opening-ytd.js';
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
// employee opening-ytd add | list (decision review #1515)
//
// The wages a US employer paid a worker in a year before it ran payroll
// here, per base: social_security, medicare (the Additional Medicare
// threshold), futa, and suta with its state. Both year-to-date readers add
// the figure in force, so the first run on the system taxes only the room
// left under each cap. For a Mexican worker, the four figures the annual ISR
// of `isr annual-adjustment calculate` counts (MNE-001-934). `add` inserts one row with its source and reason; a
// correction is another `add`, the one recorded last is in force. The same
// writer serves `POST /v1/payroll/employees/:id/opening-ytd`.
// Agent ✗: it changes what every later paycheck of the year is taxed.
// ============================================================

interface AddOpts extends EmployeeCommonOpts {
  year: string;
  base: string;
  state?: string;
  wages: string;
  source: string;
  reason: string;
}

export function registerEmployeeOpeningYtd(family: Command, kit: EmployeeLeafKit): void {
  const group = describeCommand(family.command('opening-ytd').alias('acumulado-inicial'), 'help.employee.opening_ytd.description');

  const add = describeCommand(group.command('add').alias('agregar'), 'help.employee.opening_ytd.add.description');
  argumentByKey(add, '<employee>', 'help.employee.opening_ytd.argument.employee');
  withOutput(withContext(add));
  optionByKey(add, '--year <yyyy>', 'help.employee.opening_ytd.add.option.year', { mandatory: true });
  optionByKey(add, '--base <base>', 'help.employee.opening_ytd.add.option.base', {
    mandatory: true,
    params: { bases: OPENING_YTD_BASES.join(' | ') },
  });
  optionByKey(add, '--state <code>', 'help.employee.opening_ytd.add.option.state');
  optionByKey(add, '--wages <amount>', 'help.employee.opening_ytd.add.option.wages', { mandatory: true });
  optionByKey(add, '--source <text>', 'help.employee.opening_ytd.add.option.source', { mandatory: true });
  optionByKey(add, '--reason <text>', 'help.employee.opening_ytd.add.option.reason', { mandatory: true });
  declareRisk(add, {
    risk: 'escritura',
    agent: false,
    remote: 'server',
    fileOutputs: ['output'],
    writes: 'payroll_opening_ytd (insert only) and audit_log; no journal entry',
  });
  add.addHelpText('after', () => `\n${t('help.employee.opening_ytd.add.footer')}\n`);
  add.action((ref: string, opts: AddOpts) =>
    kit.run(async () => {
      const scope = await kit.scopeForWrite(opts);
      const reviewer = await resolveReviewer(scope.tenantId, opts.user);
      const row = await addOpeningYtd(
        ref,
        { year: opts.year, base: opts.base, state: opts.state, wages: opts.wages, source: opts.source, reason: opts.reason },
        scope,
        { userId: reviewer.userId }
      );
      render([{ ...row }], { ...opts, idField: 'id' });
      return ExitCode.OK;
    })
  );

  const list = describeCommand(group.command('list').alias('listar'), 'help.employee.opening_ytd.list.description');
  argumentByKey(list, '<employee>', 'help.employee.opening_ytd.argument.employee');
  withOutput(withLimit(withContext(list)));
  declareRisk(list, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  list.addHelpText('after', () => `\n${t('help.employee.opening_ytd.list.footer')}\n`);
  list.action((ref: string, opts: EmployeeCommonOpts & { limit?: number }) =>
    kit.run(async () => {
      const scope = await kit.scopeForRead(opts);
      const rows = await listOpeningYtd(ref, scope);
      const shown = rows.slice(0, opts.limit ?? rows.length);
      render(shown.map((r) => ({ ...r })), { ...opts, total: rows.length, idField: 'id' });
      return ExitCode.OK;
    })
  );
}
