import * as readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import type { Command } from 'commander';
import { resolveEntity } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { sujetoAutenticado } from '../auth/sujeto-activo.js';
import { entityScope } from '../database/scope.js';
import { t, type TranslationKey } from '../i18n/index.js';
import {
  grant, withdraw, UNATTENDED_CONSENT_VERSION, type UnattendedGrant,
} from '../services/fiscal-credentials/unattended-grants.js';
import { abortedByUser, CliError, usageError } from './kernel/cli-error.js';
import { declareRisk, describeCommand, ExitCode, exitCodeFor, optionByKey } from './kernel/index.js';
import type { SatCommandDeps } from './sat-commands.js';

// ============================================================
// `mnemosine sat unattended approve | withdraw` (MNE-001-429, #441)
//
// SECURITY: this is the one place where a person lets a scheduled run use the
// credential with nobody present. A person at a terminal reads the text and
// types the RFC of the entity; `--yes`, a pipe, the scheduler and the agent
// cannot. Who approved comes from the verified session, or, on a deployment
// with no identity provider, from `--user`, and then the row says that nobody
// checked it. The rules of the approval itself live in
// src/services/fiscal-credentials/unattended-grants.ts.
// ============================================================

/**
 * CONTRACT: the text of UNATTENDED_CONSENT_VERSION, in both languages.
 * tests/cli/sat-unattended-command.spec.ts holds the two together.
 */
export const UNATTENDED_CONSENT_TEXT: TranslationKey = 'fiscal_mx.sat.unattended.consent_text';

const iso = (d: Date): string => new Date(d).toISOString();

/** One approval in one line, for `status`, `audit` and the receipt. */
export function grantLine(g: UnattendedGrant): string {
  return t('fiscal_mx.sat.unattended.line', {
    id: g.id.slice(0, 8), mode: g.mode, by: g.approvedBy, verified: g.approverVerified ? 'yes' : 'no',
    at: iso(g.approvedAt), until: iso(g.expiresAt), version: g.consentVersion,
  });
}

/** Where an approval stands: live, withdrawn (by whom and why) or over. */
export function grantState(g: UnattendedGrant): string {
  if (g.revokedAt) {
    return t('fiscal_mx.sat.unattended.withdrawn', {
      at: iso(g.revokedAt), by: g.revokedBy ?? '', reason: g.revokeReason ?? '',
    });
  }
  return t(g.live ? 'fiscal_mx.sat.unattended.live' : 'fiscal_mx.sat.unattended.over');
}

export function registerSatUnattended(sat: Command, deps: SatCommandDeps): void {
  const { color: c, shutdown, reportError, ask, session = sujetoAutenticado } = deps;
  const group = describeCommand(
    sat.command('unattended').alias('desatendido'), 'help.sat.unattended.description'
  );

  const approve = describeCommand(
    group.command('approve').alias('aprobar'), 'help.sat.unattended.approve.description'
  );
  optionByKey(approve, '--once', 'help.sat.unattended.approve.option.once');
  optionByKey(approve, '--always', 'help.sat.unattended.approve.option.always');
  optionByKey(approve, '-e, --entity <idOrName>', 'help.sat.unattended.option.entity');
  optionByKey(approve, '-u, --user <email>', 'help.sat.unattended.approve.option.user');
  declareRisk(approve, {
    risk: 'escritura', agent: false, remote: 'local-only', interactive: true,
    writes: 'fiscal_credential_unattended_grants: a person lets the scheduled metadata sync use the credential',
  });
  approve.addHelpText('after', () => `\n${t('help.sat.unattended.approve.footer')}\n`);
  approve.action(async (opts: { once?: boolean; always?: boolean; entity?: string; user?: string; yes?: boolean }) => {
    let rl: readline.Interface | undefined;
    try {
      if (Boolean(opts.once) === Boolean(opts.always)) {
        throw usageError({ key: 'fiscal_mx.sat.unattended.pick_one' });
      }
      if (opts.yes) throw usageError({ key: 'fiscal_mx.sat.unattended.yes_approves_nothing' });
      // stdout too: a text nobody could read was not read.
      if (!stdin.isTTY || !stdout.isTTY) {
        throw new CliError({ key: 'fiscal_mx.sat.unattended.no_terminal' }, ExitCode.PERMISSION);
      }
      const ctx = await resolveEntity(opts.entity);
      const approver = await resolveReviewer(ctx.tenantId, opts.user);
      const verified = (await session()) !== null;
      const mode = opts.once ? 'once' : 'always';

      stdout.write(`\n${t(UNATTENDED_CONSENT_TEXT)}\n\n`);
      stdout.write(`${c.bold(t('fiscal_mx.sat.unattended.about_to', {
        mode, entity: ctx.entityName, by: approver.email, version: UNATTENDED_CONSENT_VERSION,
      }))}\n`);
      rl = readline.createInterface({ input: stdin, output: stdout });
      const typedRfc = (await ask(rl, c.cyan(`${t('fiscal_mx.sat.unattended.prompt')}: `)))?.trim() ?? '';
      rl.close();
      if (typedRfc === '') throw abortedByUser({ key: 'fiscal_mx.sat.unattended.cancelled' });
      const given = await grant(entityScope(ctx.tenantId, ctx.entityId), {
        operation: 'sat_metadata_sync', mode, typedRfc, approver: { ...approver, verified },
      });
      stdout.write(`✔ ${t('fiscal_mx.sat.unattended.approved', { entity: ctx.entityName })}\n`);
      stdout.write(c.dim(`  ${grantLine(given)}\n`));
      await shutdown(ExitCode.OK);
    } catch (err) {
      rl?.close();
      reportError(err);
      await shutdown(exitCodeFor(err));
    }
  });

  const take = describeCommand(
    group.command('withdraw').alias('desautorizar'), 'help.sat.unattended.withdraw.description'
  );
  optionByKey(take, '--reason <text>', 'help.sat.unattended.withdraw.option.reason', { mandatory: true });
  optionByKey(take, '-e, --entity <idOrName>', 'help.sat.unattended.option.entity');
  optionByKey(take, '-u, --user <email>', 'help.sat.unattended.withdraw.option.user');
  declareRisk(take, {
    risk: 'escritura', agent: false, remote: 'local-only',
    writes: 'fiscal_credential_unattended_grants: withdraws the approval; the next signed call of a run is denied',
  });
  take.addHelpText('after', () => `\n${t('help.sat.unattended.withdraw.footer')}\n`);
  take.action(async (opts: { reason: string; entity?: string; user?: string }) => {
    try {
      const reason = opts.reason.trim();
      if (reason === '') throw usageError({ key: 'fiscal_mx.sat.unattended.reason_empty' });
      const ctx = await resolveEntity(opts.entity);
      const by = await resolveReviewer(ctx.tenantId, opts.user);
      const { withdrawn } = await withdraw(entityScope(ctx.tenantId, ctx.entityId), { ...by, reason });
      stdout.write(`${t(
        withdrawn > 0 ? 'fiscal_mx.sat.unattended.withdraw_done' : 'fiscal_mx.sat.unattended.withdraw_nothing',
        { entity: ctx.entityName }
      )}\n`);
      await shutdown(ExitCode.OK);
    } catch (err) {
      reportError(err);
      await shutdown(exitCodeFor(err));
    }
  });
}
