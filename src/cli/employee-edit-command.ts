import type { Command } from 'commander';
import { resolveReviewer } from '../ai/draft-service.js';
import { setEmployeePostalCode } from '../services/payroll/common/employee-service.js';
import {
  ExitCode,
  argumentByKey,
  declareRisk,
  describeCommand,
  optionByKey,
  render,
  usageError,
  withContext,
  withOutput,
} from './kernel/index.js';
import { t } from '../i18n/index.js';
import type { EmployeeCommonOpts, EmployeeLeafKit } from './employee-command.js';

// ============================================================
// employee edit (MNE-001-278, #92)
//
// Sets the postal code of one employee's fiscal address: the
// DomicilioFiscalReceptor of their payroll CFDI, which the stamp refuses to
// write as zeros. It is the one datum this leaf sets; the other columns of
// the catalogue row keep waiting for a task of their own.
//
// The write goes through `setEmployeePostalCode`: the employee is read and
// locked through the scope (another entity's employee is a 404), the UPDATE
// is guarded by its row count, and the value replaced goes to `audit_log`.
// Agent ✗: it changes a person's record.
// ============================================================

interface EditOpts extends EmployeeCommonOpts {
  postalCode?: string;
  reason?: string;
}

export function registerEmployeeEdit(family: Command, kit: EmployeeLeafKit): void {
  const edit = describeCommand(family.command('edit').alias('editar'), 'help.employee.edit.description');
  argumentByKey(edit, '<employee>', 'help.employee.edit.argument.employee');
  withOutput(withContext(edit));
  optionByKey(edit, '--postal-code <cp>', 'help.employee.edit.option.postal_code');
  optionByKey(edit, '--reason <text>', 'help.employee.edit.option.reason');
  declareRisk(edit, { risk: 'escritura', agent: false, writes: 'employees.postal_code; no journal entry' });
  edit.addHelpText('after', () => `\n${t('help.employee.edit.footer')}\n`);
  edit.action((ref: string, opts: EditOpts) =>
    kit.run(async () => {
      if (opts.postalCode === undefined) throw usageError({ key: 'payroll.employee.edit.postal_code_missing' });
      const scope = await kit.scopeForWrite(opts);
      const reviewer = await resolveReviewer(scope.tenantId, opts.user);
      const written = await setEmployeePostalCode(ref, opts.postalCode, scope, { userId: reviewer.userId, reason: opts.reason });
      render([{ number: written.employee_number, postal_code: written.postal_code, id: written.id }], { ...opts, idField: 'id' });
      return ExitCode.OK;
    })
  );
}
