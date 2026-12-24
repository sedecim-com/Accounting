import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { Command } from 'commander';
import { z } from 'zod';
import { resolveReviewer } from '../ai/draft-service.js';
import { hasPermission } from '../auth/roles.js';
import { depositExclusionText } from '../i18n/deposit-exclusion-text.js';
import { getLanguage, t } from '../i18n/index.js';
import { conLlave, hashDeCarga, mirarLlave } from '../services/idempotency/idempotency-store.js';
import {
  generateNachaFile,
  previewNachaFile,
  type DepositExclusion,
  type DepositFileSummary,
  type NachaCompanyInfo,
} from '../services/payroll/usa/nacha-generator.js';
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

/** What the API calls `company_info`: how the bank knows the company that pays. */
const companySchema = z
  .object({
    immediate_destination: z.string().regex(/^\d{9}$/),
    immediate_origin: z.string().min(1).max(10),
    company_name: z.string().min(1),
    company_identification: z.string().min(1).max(10),
    odfi_routing: z.string().regex(/^\d{8,9}$/),
    company_descriptive_date: z.string().max(6).optional(),
  })
  .strict();

function readCompany(file: string): NachaCompanyInfo {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw usageError({ key: 'payrun.file_invalid', params: { path: file, detail: (err as Error).message } });
  }
  const parsed = parseForClient(companySchema, raw);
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
 * Takes the path BEFORE the file is generated: the generation links paychecks
 * to a batch, and a path that cannot be written must not leave a batch that no
 * file backs. The open itself refuses a file that is already there.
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
  return {
    fill: (content) => {
      writeFileSync(fd, content, 'utf8');
      closeSync(fd);
    },
    release: () => {
      closeSync(fd);
      unlinkSync(file);
    },
  };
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
  declareRisk(generate, {
    // The bank executes what the file says: nothing takes it back from here.
    risk: 'irreversible',
    agent: false,
    llave: { scope: 'pay-run deposit generate' },
    writes:
      'direct_deposit_batches (one draft batch) + paychecks.direct_deposit_batch_id of the paychecks in the file + ' +
      'audit_log, and the bank file named by --output; nothing is sent to the bank',
    remote: 'server',
    fileInputs: ['file'],
    fileOutputs: ['output'],
  });
  generate.addHelpText('after', () => `\n${t('help.pay_run.deposit.generate.footer', { company: COMPANY_EXAMPLE })}\n`);
  generate.action((id: string, opts: PostOpts & { file: string }, cmd: Command) =>
    h.run(async () => {
      const { dryRun } = gateMutation(cmd, opts as unknown as Record<string, unknown>);
      const { output, ...toScreen } = opts;
      if (!dryRun && output === undefined) throw usageError({ key: 'payrun.deposit_file.output_required' });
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
        payloadHash: hashDeCarga(scope.entityId, id, JSON.stringify(company)),
      };
      // The key first: a retry finds its own file at the path, and refusing it
      // would hide the recorded result the key promises.
      let done = dryRun ? undefined : await mirarLlave<Generated>({ tenantId: scope.tenantId }, key);
      const repeated = done !== undefined;
      let going: Row[] = [];
      let told = false;
      if (done === undefined) {
        if (!dryRun && existsSync(output!)) throw alreadyThere(output!);
        const { included, ...plan } = await h.blockedOnConflict(() => previewNachaFile(scope, id, company));
        going = included.map((e) => ({
          number: e.employee_number, name: e.employee_name, paycheck: e.paycheck_id, net_pay: e.net_pay,
        }));
        done = { ...plan, total_amount: plan.total_amount.toFixed(2), batch_id: null, output: null };
        if (!dryRun) {
          if (opts.yes !== true) {
            sayExcluded(plan.excluded);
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
                const { content, ...made } = await h.blockedOnConflict(() =>
                  generateNachaFile(scope, id, company, { userId: reviewer.userId })
                );
                file.fill(content);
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
      if (!told) sayExcluded(done.excluded);
      const said = dryRun ? 'payrun.deposit_file.dry_run' : repeated ? 'payrun.deposit_file.repeated' : 'payrun.deposit_file.done';
      process.stderr.write(
        `${dryRun ? p.yellow('◑') : p.green('✔')} ${t(said, {
          id, count: done.entry_count, total: done.total_amount, net: done.run_net_pay,
          out: done.excluded.length, left: done.excluded_total, path: done.output ?? '',
        })}\n`
      );
    })
  );

  const sayExcluded = (excluded: readonly DepositExclusion[]): void => {
    for (const e of excluded) process.stderr.write(`${p.yellow('⚠')} ${depositExclusionText(e, getLanguage())}\n`);
  };
}
