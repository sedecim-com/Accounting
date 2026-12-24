import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { Command } from 'commander';
import { resolveReviewer } from '../ai/draft-service.js';
import { hasPermission } from '../auth/roles.js';
import { depositExclusionText } from '../i18n/deposit-exclusion-text.js';
import { getLanguage, t } from '../i18n/index.js';
import { conLlave, hashDeCarga, mirarLlave } from '../services/idempotency/idempotency-store.js';
import {
  generateNachaFile,
  previewNachaFile,
  type DepositFileSummary,
  type DepositReplacement,
} from '../services/payroll/usa/nacha-generator.js';
import { nachaCompanySchema, type NachaCompanyInfo } from '../services/payroll/usa/nacha-company.js';
import { personGrants } from '../services/portfolio/portfolio-service.js';
import { ForbiddenError } from '../utils/errors.js';
import { parseForClient } from '../utils/zod-client-errors.js';
import type { PayRunPostHelpers, PostOpts } from './pay-run-post-command.js';
import {
  abortedByUser,
  argumentByKey,
  declareRisk,
  describeCommand,
  describeOption,
  gateMutation,
  legible,
  optionByKey,
  render,
  usageError,
  withContext,
  withOutput,
  type Row,
} from './kernel/index.js';

// ============================================================
// mnemosine pay-run deposit generate — MNE-001-1348 (#1533)
//
// The US direct-deposit file from the terminal: the same service as
// POST /v1/payroll/nacha, the same permission and the same entity scope. None
// of its rules is copied here.
//
// SECURITY: the file carries bank accounts in clear. It goes to the path the
// person names, readable by its owner only, never over a file that is already
// there and never to the screen; what is printed carries no account number.
// ============================================================

function readCompany(file: string): NachaCompanyInfo {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw usageError({ key: 'payrun.file_invalid', params: { path: file, detail: (err as Error).message } });
  }
  const parsed = parseForClient(nachaCompanySchema, raw);
  if (!parsed.success) {
    const issue = parsed.issues[0];
    throw usageError({
      key: 'payrun.file_invalid',
      params: { path: file, detail: `${issue.path || '(root)'}: ${issue.message}` },
    });
  }
  return parsed.data;
}

const alreadyThere = (file: string) => usageError({ key: 'payrun.deposit_file.exists', params: { path: file } });

/**
 * Takes the path BEFORE the file is generated and fills it before the batch is
 * committed: a path that cannot be written, or a disk that fills up, must not
 * leave a batch that no file backs, whose paychecks go in no other file. The
 * open itself refuses a file that is already there.
 */
function reserve(file: string): { fill(content: string): void; release(): void } {
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  let fd: number;
  try {
    fd = openSync(file, 'wx', 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw alreadyThere(file);
    throw err;
  }
  let open = true;
  const close = (): void => {
    if (!open) return;
    open = false; // whatever `close` answers, the descriptor is gone
    closeSync(fd);
  };
  return {
    fill: (content) => {
      writeFileSync(fd, content, 'utf8');
      fsyncSync(fd);
      close();
    },
    release: () => {
      // It runs because something failed: that error is the one to read, not one of these.
      for (const step of [close, () => unlinkSync(file)]) {
        try { step(); } catch { /* the first error is on its way */ }
      }
    },
  };
}

/** --replace and --reason go together: one without the other is refused, never dropped. */
function statedReplacement(opts: { replace?: string; reason?: string }): DepositReplacement | undefined {
  if (opts.replace === undefined && opts.reason === undefined) return undefined;
  if (opts.replace === undefined || !opts.reason?.trim()) throw usageError({ key: 'payrun.deposit_file.replace_and_reason' });
  return { batchId: opts.replace, reason: opts.reason };
}

/** What the leaf did, as recorded under the idempotency key: never the content of the file. */
type Generated = Omit<DepositFileSummary, 'total_amount'> & {
  batch_id: string | null;
  output: string | null;
  total_amount: string;
} & Record<string, unknown>;

/** Made-up data, shown by the help. */
const COMPANY_EXAMPLE = JSON.stringify({
  immediate_destination: '021000021',
  immediate_origin: '1234567890',
  company_name: 'SAMPLE CO',
  company_identification: '1234567890',
  odfi_routing: '02100002',
});

export function registerPayRunDepositCommand(payRun: Command, h: PayRunPostHelpers): void {
  const p = h.palette;
  const deposit = describeCommand(payRun.command('deposit').alias('deposito'), 'help.pay_run.deposit.description');
  const generate = describeCommand(
    argumentByKey(deposit.command('generate').alias('generar'), '<id>', 'help.pay_run.deposit.generate.argument.id'),
    'help.pay_run.deposit.generate.description'
  );
  withContext(generate);
  withOutput(generate);
  const out = generate.options.find((o) => o.long === '--output');
  if (out) describeOption(out, 'help.pay_run.deposit.generate.option.output');
  optionByKey(generate, '--file <path>', 'help.pay_run.deposit.generate.option.file', { mandatory: true });
  optionByKey(generate, '--replace <batch-id>', 'help.pay_run.deposit.generate.option.replace');
  optionByKey(generate, '--reason <text>', 'help.pay_run.deposit.generate.option.reason');
  declareRisk(generate, {
    // The bank executes what the file says: nothing takes it back from here.
    risk: 'irreversible',
    agent: false,
    llave: { scope: 'pay-run deposit generate' },
    writes:
      'direct_deposit_batches (one draft batch) + paychecks.direct_deposit_batch_id of the paychecks in the file + ' +
      'audit_log, and the bank file named by --output; with --replace, the replaced batch becomes rejected and lets ' +
      'its paychecks go; nothing is sent to the bank',
    remote: 'server',
    fileInputs: ['file'],
    fileOutputs: ['output'],
  });
  generate.addHelpText('after', () => `\n${t('help.pay_run.deposit.generate.footer', { company: COMPANY_EXAMPLE })}\n`);
  generate.action((id: string, opts: PostOpts & { file: string; replace?: string; reason?: string }, cmd: Command) =>
    h.run(async () => {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      const { output, ...toScreen } = opts;
      if (!dryRun && output === undefined) throw usageError({ key: 'payrun.deposit_file.output_required' });
      const replaces = statedReplacement(opts);
      const company = readCompany(opts.file);
      const scope = await h.scopeForWrite(opts);
      const reviewer = await resolveReviewer(scope.tenantId, opts.user);
      const { permissions } = await personGrants(scope.tenantId, reviewer.userId);
      if (!hasPermission(permissions, 'payroll:approve')) {
        throw new ForbiddenError({ key: 'error.FORBIDDEN.missing_permission', params: { permission: 'payroll:approve' } });
      }

      const key = {
        scope: 'pay-run deposit generate',
        clave: opts.idempotencyKey,
        payloadHash: hashDeCarga(scope.entityId, id, JSON.stringify(company), JSON.stringify(replaces ?? null)),
      };
      // The key first: a retry finds its own file at the path, and refusing it
      // would hide the recorded result the key promises.
      let done = dryRun ? undefined : await mirarLlave<Generated>({ tenantId: scope.tenantId }, key);
      const repeated = done !== undefined;
      let going: Row[] = [];
      let told = false;
      if (done === undefined) {
        if (!dryRun && existsSync(output!)) throw alreadyThere(output!);
        const { included, ...plan } = await h.blockedOnConflict(() => previewNachaFile(scope, id, company, replaces));
        going = included.map((e) => ({
          number: e.employee_number, name: e.employee_name, paycheck: e.paycheck_id, net_pay: e.net_pay,
        }));
        done = { ...plan, total_amount: plan.total_amount.toFixed(2), batch_id: null, output: null };
        if (!dryRun) {
          if (opts.yes !== true) {
            sayWhatChanges(plan);
            told = true;
            const ok = await h.ask(
              t('payrun.deposit_file.confirm', {
                id, count: plan.entry_count, total: done.total_amount, out: plan.excluded.length, left: plan.excluded_total,
              })
            );
            if (!ok) throw abortedByUser({ key: 'payrun.deposit_file.aborted' });
          }
          done = (
            await conLlave<Generated>({ tenantId: scope.tenantId, entityId: scope.entityId }, key, async () => {
              const file = reserve(output!);
              try {
                const { content: _file, ...made } = await h.blockedOnConflict(() =>
                  generateNachaFile(scope, id, company, { userId: reviewer.userId, replaces, deliver: (content) => file.fill(content) })
                );
                return { ...made, total_amount: made.total_amount.toFixed(2), output: output! };
              } catch (err) {
                file.release();
                throw err;
              }
            })
          ).resultado;
        }
      }

      // Without --output: here it names the bank file, not where the summary goes.
      if (!legible(toScreen)) {
        const excluded = done.excluded.map((e) => ({ ...e, message: depositExclusionText(e, getLanguage()) }));
        const row = { pay_run: id, dry_run: dryRun, repeated, ...done, excluded, ...(dryRun && { included: going }) };
        render([row], { ...toScreen, idField: 'pay_run' });
        return;
      }
      if (going.length > 0) render(going, { ...toScreen, idField: 'number', numeric: ['net_pay'] });
      if (!told) sayWhatChanges(done);
      const said = dryRun ? 'payrun.deposit_file.dry_run' : repeated ? 'payrun.deposit_file.repeated' : 'payrun.deposit_file.done';
      process.stderr.write(
        `${dryRun ? p.yellow('◑') : p.green('✔')} ${t(said, {
          id, count: done.entry_count, total: done.total_amount, net: done.run_net_pay,
          out: done.excluded.length, left: done.excluded_total, path: done.output ?? '',
        })}\n`
      );
    })
  );

  const sayWhatChanges = (plan: Pick<DepositFileSummary, 'excluded' | 'replaces_batch_id'>): void => {
    const lines = plan.excluded.map((e) => depositExclusionText(e, getLanguage()));
    if (plan.replaces_batch_id !== null) lines.push(t('payrun.deposit_file.replaces', { batch: plan.replaces_batch_id }));
    for (const line of lines) process.stderr.write(`${p.yellow('⚠')} ${line}\n`);
  };
}
