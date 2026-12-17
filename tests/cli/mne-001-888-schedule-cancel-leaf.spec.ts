import { describe, it, expect, beforeAll } from 'vitest';
import { Command } from 'commander';
import { auditProgram } from '../../src/cli/kernel/audit.js';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { registerPrepaidCommand } from '../../src/cli/prepaid-command.js';
import { registerDeferredRevenueCommand } from '../../src/cli/deferred-revenue-command.js';
import type { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-888 (#111) · `prepaid cancel` and `deferred-revenue cancel`, the
// leaf against the rulebook: a human-only write that leaves a draft (never
// irreversible, never the agent's), `--reason` from the kernel, `--dry-run`,
// and the remainder of a deferred revenue asked with no default. The usage
// refusals come before any database access.
// ============================================================

const palette = {
  dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s,
  red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s,
};
let program: Command;
const reported: unknown[] = [];
const codes: number[] = [];

beforeAll(() => {
  program = new Command('mnemosine').exitOverride();
  const deps = {
    palette,
    shutdown: (code: number) => {
      codes.push(code);
    },
    reportError: (err: unknown) => {
      reported.push(err);
    },
  };
  registerPrepaidCommand(program, deps);
  registerDeferredRevenueCommand(program, deps);
});

function find(path: string): Command {
  let node: Command = program;
  for (const token of path.split(' ')) node = node.commands.find((c) => c.name() === token)!;
  return node;
}

const longs = (path: string) => find(path).options.map((o) => o.long);

describe.each(['prepaid', 'deferred-revenue'])('%s cancel', (family) => {
  const path = `${family} cancel`;

  it('is a human-only write with its Spanish alias, and the audit finds nothing', () => {
    expect(find(path).aliases()).toEqual(['cancelar']);
    expect(riskOf(find(path))).toMatchObject({ risk: 'escritura', agentAllowed: false });
    expect(auditProgram(program).filter((v) => v.command.includes('cancel'))).toEqual([]);
  });

  it('takes --date, --reason, --refund-account and --dry-run', () => {
    expect(longs(path)).toEqual(expect.arrayContaining(['--date', '--reason', '--refund-account', '--dry-run']));
  });

  it('refuses a cancellation without --reason, and a date that does not exist, before touching the database', async () => {
    const remainder = family === 'deferred-revenue' ? ['--remainder', 'recognize'] : [];
    reported.length = 0;
    await program.parseAsync([family, 'cancel', 'x', '--date', '2026-04-30', ...remainder], { from: 'user' });
    expect((reported[0] as AppError).messageKey?.key ?? (reported[0] as { key?: string }).key).toBe('cli.risk.undo_needs_reason');
    reported.length = 0;
    await program.parseAsync([family, 'cancel', 'x', '--date', '2026-02-31', '--reason', 'r', ...remainder], { from: 'user' });
    expect(JSON.stringify(reported[0])).toContain('ap.prepaid.flag.date_invalid');
  });
});

describe('the remainder of a deferred revenue is asked, never defaulted', () => {
  it('only deferred-revenue cancel has --remainder, and it is mandatory', () => {
    expect(longs('prepaid cancel')).not.toContain('--remainder');
    const option = find('deferred-revenue cancel').options.find((o) => o.long === '--remainder')!;
    expect(option.mandatory).toBe(true);
    expect(option.defaultValue).toBeUndefined();
  });
});
