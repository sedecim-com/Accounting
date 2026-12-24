import { Command } from 'commander';
import { createDraft, type DraftPayload } from '../../../src/ai/draft-service.js';
import type { AgentContext } from '../../../src/ai/context.js';
import { registerDraftCommand } from '../../../src/cli/draft-command.js';
import { registerEntryCommand } from '../../../src/cli/entry-command.js';
import { exitCodeFor } from '../../../src/cli/kernel/index.js';
import { resetOutputTargets } from '../../../src/cli/kernel/output.js';
import { resetDeclarations } from '../../../src/cli/kernel/risk.js';
import type { Fixture } from './tenant-fixture.js';

// ============================================================
// #1456 · shared by the specs of the drafts read, approved and rejected by
// id: the `draft` and `entry` families run in process as the binary runs them, and a balanced
// draft of 1,000.00 plus 160.00 (1,160.00 whole) that a model proposed.
// ============================================================

export interface CliResult { code: number; out: string; err: string; error?: unknown }

/** Runs `mnemosine draft <argv>` for the entity of the fixture. */
export const draftCli = (f: Fixture, argv: string[]): Promise<CliResult> => familyCli('draft', registerDraftCommand, f, argv);

/** Runs `mnemosine entry <argv>` for the entity of the fixture. */
export const entryCli = (f: Fixture, argv: string[]): Promise<CliResult> => familyCli('entry', registerEntryCommand, f, argv);

async function familyCli(
  family: string, register: typeof registerDraftCommand, f: Fixture, argv: string[]
): Promise<CliResult> {
  const plain = Object.fromEntries(['dim', 'bold', 'cyan', 'red', 'green', 'yellow'].map((c) => [c, (x: string) => x]));
  const out: string[] = [];
  const err: string[] = [];
  const result: CliResult = { code: 0, out: '', err: '' };
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    resetDeclarations();
    resetOutputTargets();
    const program = new Command('mnemosine').exitOverride();
    register(program, {
      palette: plain as never,
      shutdown: (c: number) => { result.code = c; },
      reportError: (e: unknown) => { result.error = e; err.push(`${(e as Error).message}\n`); },
    });
    await program.parseAsync(['node', 'mnemosine', family, ...argv, '-e', f.entityId, '-t', f.tenantId]);
  } catch (e) {
    result.error = e;
    result.code = exitCodeFor(e);
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  return { ...result, out: out.join(''), err: err.join('') };
}

export function contextOf(f: Fixture, name: string): AgentContext {
  return {
    entityId: f.entityId, entityName: name, tenantId: f.tenantId, currency: 'MXN',
    country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
}

export async function proposeDraft(
  ctx: AgentContext,
  over: { payload?: Partial<DraftPayload>; model?: string; reasoning?: string; confidence?: number } = {}
): Promise<string> {
  const { id } = await createDraft(ctx, {
    payload: {
      entry_date: '2026-08-20',
      description: 'August cleaning service',
      lines: [
        { account_code: '6100', debit: 1000, description: 'Service' },
        { account_code: '6100', debit: 160 },
        { account_code: '1110', credit: 1160 },
      ],
      ...over.payload,
    },
    confidence: over.confidence ?? 0.92,
    reasoning: over.reasoning ?? 'Same vendor and account as in July.',
    model: over.model ?? 'synthetic-model',
  });
  return id;
}
