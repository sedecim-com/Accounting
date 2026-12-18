import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { signYearCloseAttestation } from '../services/accounting/year-close-attestations.js';
import type { Palette } from './palette.js';
import { t } from '../i18n/index.js';
import {
  argumentByKey,
  declareRisk,
  describeCommand,
  optionByKey,
  render,
  requireExplicitEntity,
  usageError,
  withContext,
  withOutput,
  ExitCode,
  type ExitCodeValue,
} from './kernel/index.js';

// ============================================================
// mnemosine closing attestation record (MNE-001-869, #1068)
//
// A person signs one of the three attestations the seal of a fiscal year
// waits for (box year-attestations-signed): going concern uncertainties (NIF A-2),
// subsequent events (NIF B-13), inflationary environment (NIF B-10). The
// statement is the signer's own: the system evaluates none of them.
//
// SECURITY: human-only (`agent: false`), and the signer is the resolved user.
// The row is append-only: signing again leaves both, and the seal reads that
// each kind has one.
// ============================================================

interface Opts {
  entity?: string;
  tenant?: string;
  user?: string;
  text: string;
  format?: string;
  json?: boolean;
  fields?: string | boolean;
  quiet?: boolean;
  output?: string;
}

export function registerClosingAttestation(
  closing: Command,
  deps: { palette: Palette; home?: string },
  run: (fn: () => Promise<ExitCodeValue | void>) => Promise<void>
): void {
  const group = describeCommand(closing.command('attestation').alias('atestacion'), 'help.closing.attestation.description');
  const attest = describeCommand(group.command('record').alias('registrar'), 'help.closing.attestation.record.description');
  argumentByKey(attest, '<kind>', 'help.closing.attestation.record.argument.kind');
  argumentByKey(attest, '<year>', 'help.closing.attestation.record.argument.year');
  optionByKey(attest, '--text <statement>', 'help.closing.attestation.record.option.text', { mandatory: true });
  withContext(attest);
  withOutput(attest);
  declareRisk(attest, {
    risk: 'escritura',
    agent: false,
    remote: 'server',
    fileOutputs: ['output'],
    writes: 'year_close_attestations (one append-only row: who signs, when, the statement and its norm)',
  });
  attest.addHelpText('after', () => `\n${t('help.closing.attestation.record.footer')}\n`);
  attest.action((kind: string, year: string, opts: Opts) =>
    run(async () => {
      if (!/^\d{4}$/.test(year)) throw usageError({ key: 'error.FISCAL_YEAR_NOT_FOUND', params: { year } });
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const signedBy = (await resolveReviewer(ctx.tenantId, opts.user)).userId;
      const signed = await signYearCloseAttestation(
        { tenantId: ctx.tenantId, entityId: ctx.entityId },
        { year: Number(year), kind, statement: opts.text, signedBy }
      );
      render([{ ...signed }], { ...opts, idField: 'id' });
      process.stderr.write(
        deps.palette.green(
          `${t('closing.attestation.signed', { kind: signed.kind, source: signed.source, year: signed.year, signedAt: signed.signed_at })}\n`
        )
      );
      return ExitCode.OK;
    })
  );
}
