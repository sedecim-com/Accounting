import * as fs from 'node:fs';
import type { Command } from 'commander';
import { resolveReviewer } from '../ai/draft-service.js';
import { setEmployeeFiscalData, type EmployeeFiscalPatch } from '../services/payroll/common/employee-service.js';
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
import { MINIMUM_WAGE_ZONES } from '../database/enums.js';
import type { EmployeeCommonOpts, EmployeeLeafKit } from './employee-command.js';

// ============================================================
// employee edit (MNE-001-278, MNE-001-928 and MNE-001-1029, #92)
//
// Sets what one employee's payroll CFDI states of them and the stamp refuses
// to replace: the postal code of the fiscal address (DomicilioFiscalReceptor),
// the work risk class (RiesgoPuesto), the state where they work (ClaveEntFed),
// the integrated daily wage (SalarioDiarioIntegrado, `employees.sbc`, which the
// next run also takes for the IMSS quotas), and RFC, CURP and NSS. The other
// columns of the catalogue row keep waiting for a task of their own.
//
// `--minimum-wage-zone` declares a Mexican employee's own zone when they work
// in another area than the entity's (decision review #1509): it measures their
// IMSS old-age band under `imss_old_age_minimum_wage_area = worker_area`.
//
// `--sat-contract`, `--sat-regime` and `--number` correct the TipoContrato,
// TipoRegimen and NumEmpleado the SAT rejects and the stamp refuses
// (MNE-001-1039, #1340). The contract also decides the IMSS quotas and the
// employment subsidy of the next run, not of a paycheck already calculated.
//
// `--position` with `--position-from` records the position they hold and since
// when (MNE-001-1375, #1379), for the payroll CFDI and the average the PTU cap of a
// worker with less than three years takes (LFT art. 127 fr. VIII).
//
// `--w4 <path>` records a US employee's new Form W-4 (MNE-001-976, #91): a JSON
// object of the form's fields, refused by key if it carries one the form does
// not have; it replaces the one on file from its `effective_from` (default: the
// entity's today), sets `is_exempt_fit` from its exemption claim, and the audit
// trail keeps the one it replaced. Paychecks already calculated keep theirs.
//
// SECURITY: RFC, CURP AND NSS COME FROM A FILE, NEVER FROM THE COMMAND LINE,
// as in `employee create`: a flag would leave them in shell history and in
// `ps` output. They come back masked, as `employee show` prints them.
//
// The write goes through `setEmployeeFiscalData`: the employee is read and
// locked through the scope (another entity's employee is a 404), the UPDATE
// is guarded by its row count, and the values replaced go to `audit_log`.
// Agent ✗: it changes a person's record.
// ============================================================

interface EditOpts extends EmployeeCommonOpts {
  postalCode?: string;
  riskClass?: string;
  workState?: string;
  sbc?: string;
  minimumWageZone?: string;
  satContract?: string;
  satRegime?: string;
  number?: string;
  position?: string;
  positionFrom?: string;
  file?: string;
  w4?: string;
  reason?: string;
}

/** The fields `--file` may carry: the identifiers, which never go on the command line. */
const IDENTIFIER_FIELDS: ReadonlySet<string> = new Set(['rfc', 'curp', 'nss']);

/** The identifiers of `--file`, checked before anything touches the database. */
export function readEmployeeIdentifiers(raw: string): Pick<EmployeeFiscalPatch, 'rfc' | 'curp' | 'nss'> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw usageError({ key: 'payroll.employee.create.file_not_json' });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw usageError({ key: 'payroll.employee.create.file_not_object', params: { command: 'employee import' } });
  }
  const unknown = Object.keys(parsed).filter((k) => !IDENTIFIER_FIELDS.has(k));
  if (unknown.length > 0) {
    throw usageError({ key: 'payroll.employee.create.file_unknown_fields', params: { fields: unknown.join(', ') } });
  }
  return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
}

/** The W-4 file as JSON; its fields are read by `parseW4`, in the writer, before the database. */
function readW4File(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw usageError({ key: 'payroll.employee.edit.w4_not_json' });
  }
}

export function registerEmployeeEdit(family: Command, kit: EmployeeLeafKit): void {
  const edit = describeCommand(family.command('edit').alias('editar'), 'help.employee.edit.description');
  argumentByKey(edit, '<employee>', 'help.employee.edit.argument.employee');
  withOutput(withContext(edit));
  optionByKey(edit, '--postal-code <cp>', 'help.employee.edit.option.postal_code');
  optionByKey(edit, '--risk-class <class>', 'help.employee.edit.option.risk_class');
  optionByKey(edit, '--work-state <key>', 'help.employee.edit.option.work_state');
  optionByKey(edit, '--sbc <amount>', 'help.employee.edit.option.sbc');
  optionByKey(edit, '--minimum-wage-zone <zone>', 'help.employee.edit.option.minimum_wage_zone', {
    params: { zones: MINIMUM_WAGE_ZONES.join(' | ') },
  });
  optionByKey(edit, '--sat-contract <key>', 'help.employee.edit.option.sat_contract');
  optionByKey(edit, '--sat-regime <key>', 'help.employee.edit.option.sat_regime');
  optionByKey(edit, '--number <number>', 'help.employee.edit.option.number');
  optionByKey(edit, '--position <text>', 'help.employee.edit.option.position');
  optionByKey(edit, '--position-from <date>', 'help.employee.edit.option.position_from');
  optionByKey(edit, '--file <path>', 'help.employee.edit.option.file');
  optionByKey(edit, '--w4 <path>', 'help.employee.edit.option.w4');
  optionByKey(edit, '--reason <text>', 'help.employee.edit.option.reason');
  declareRisk(edit, { risk: 'escritura', agent: false, writes: 'employees: postal code, risk class, work state, SBC, minimum-wage zone, SAT contract and regime, employee number, position, RFC, CURP, NSS, W-4 (w4_data, is_exempt_fit); no journal entry' });
  edit.addHelpText('after', () => `\n${t('help.employee.edit.footer')}\n`);
  edit.action((ref: string, opts: EditOpts) =>
    kit.run(async () => {
      const patch: EmployeeFiscalPatch = {
        ...(opts.file === undefined ? {} : readEmployeeIdentifiers(fs.readFileSync(opts.file, 'utf8'))),
        ...(opts.postalCode === undefined ? {} : { postal_code: opts.postalCode }),
        ...(opts.riskClass === undefined ? {} : { riesgo_puesto: opts.riskClass }),
        ...(opts.workState === undefined ? {} : { work_state: opts.workState }),
        ...(opts.sbc === undefined ? {} : { sbc: opts.sbc }),
        ...(opts.minimumWageZone === undefined ? {} : { minimum_wage_zone: opts.minimumWageZone }),
        ...(opts.satContract === undefined ? {} : { tipo_contrato_sat: opts.satContract }),
        ...(opts.satRegime === undefined ? {} : { tipo_regimen_sat: opts.satRegime }),
        ...(opts.number === undefined ? {} : { employee_number: opts.number }),
        ...(opts.position === undefined ? {} : { position: opts.position }),
        ...(opts.positionFrom === undefined ? {} : { position_from: opts.positionFrom }),
        ...(opts.w4 === undefined ? {} : { w4_data: readW4File(fs.readFileSync(opts.w4, 'utf8')) }),
      };
      if (Object.keys(patch).length === 0) throw usageError({ key: 'payroll.employee.edit.nothing_to_set' });
      const scope = await kit.scopeForWrite(opts);
      const reviewer = await resolveReviewer(scope.tenantId, opts.user);
      const written = await setEmployeeFiscalData(ref, patch, scope, { userId: reviewer.userId, reason: opts.reason });
      render([{ number: written.employee_number, ...written.values, id: written.id }], { ...opts, idField: 'id' });
      return ExitCode.OK;
    })
  );
}
