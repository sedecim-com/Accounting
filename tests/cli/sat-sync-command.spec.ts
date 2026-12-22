import { afterEach, describe, expect, it } from 'vitest';
import { Command } from 'commander';
import { registerSatCommands } from '../../src/cli/sat-commands.js';
import { exitForSync } from '../../src/cli/sat-sync-command.js';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { CredentialAccessDenied } from '../../src/services/fiscal-credentials/service.js';
import { SatDownloadError } from '../../src/services/sat-download/descarga-masiva.js';
import { syncWindow, type SyncResult } from '../../src/services/sat-download/sync.js';

// ============================================================
// MNE-001-430 (#441): the flags, the help and the exit codes of
// `sat download sync`. What it does is proven by
// tests/integration/efirma-3-sync-command.int.spec.ts.
// ============================================================

const leaf = (): Command => {
  const program = new Command();
  const color = { dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s, red: (s: string) => s };
  registerSatCommands(program, {
    color, colorErr: color, shutdown: () => Promise.reject(new Error('shutdown')), reportError: () => undefined,
    ask: () => Promise.resolve(null),
  });
  const find = (cmd: Command, name: string): Command => cmd.commands.find((x) => x.name() === name)!;
  return find(find(find(program, 'sat'), 'download'), 'sync');
};
const help = (cmd: Command): string => {
  let out = '';
  cmd.configureOutput({ writeOut: (s) => { out += s; } });
  cmd.outputHelp();
  return out;
};
const run = (over: Partial<SyncResult>): SyncResult => ({
  status: 'done', skip: null, window: { from: '', to: '' }, verified: 0, loaded: 0, asked: [], askSpent: false, refused: [],
  lost: 0, marks: { mirror: 0, invoices: 0, bills: 0 }, findings: [], toFetch: { issued: 0, received: 0 }, errors: [], ...over,
});

afterEach(() => resetLanguage());

describe('sat download sync', () => {
  it('has the flags of its row and neither --kind nor --user', () => {
    const sync = leaf();
    const flags = sync.options.map((o) => o.long);
    expect(flags).toEqual(expect.arrayContaining([
      '--window', '--all-entities', '--concurrency', '--entity', '--dry-run', '--live', '--yes', '--idempotency-key',
    ]));
    expect(flags).not.toContain('--kind');
    expect(flags).not.toContain('--user');
    expect(sync.opts()).toMatchObject({ window: 62, concurrency: 1 });
    expect(sync.alias()).toBe('sincronizar');
    expect(riskOf(sync)).toMatchObject({ risk: 'externo', agent: false });
  });

  it.each([
    ['en', /once and each package is loaded once/, /window of 186 days/],
    ['es', /cada paquete se carga una vez/, /ventana de 186 días/],
  ] as const)('its help in %s says why it needs no key, and shows both cron lines with their width', (lang, key, weekly) => {
    setLanguage(lang);
    const text = help(leaf());
    expect(text.replace(/\s+/g, ' ')).toMatch(key);
    expect(text).toMatch(weekly);
    expect(text).toContain('23 6,10 * * * MNEMOSINE_TENANT=<tenant> mnemosine sat download sync --all-entities --live');
    expect(text).toContain('--window 186 --live');
  });

  it.each(['0', '-3', '1.5', 'x'])('refuses --window %s', (value) => {
    const sync = leaf().exitOverride().configureOutput({ writeErr: () => undefined });
    expect(() => sync.parseOptions(['--window', value])).toThrow(/--window/);
  });

  it('exits with the code of the first failure, 9 on a refused request, and 0 with none', () => {
    expect(exitForSync(run({}))).toBe(0);
    expect(exitForSync(run({ refused: [{ direction: 'issued', errorKey: null, satCode: '301' }] }))).toBe(9);
    expect(exitForSync(run({ errors: [new CredentialAccessDenied('x', 'rate_limit')] }))).toBe(7);
    expect(exitForSync(run({ errors: [new SatDownloadError('x', 'k', 'permanent_quota')] }))).toBe(5);
    expect(exitForSync(run({ errors: [new SatDownloadError('x', 'k', 'ambiguous'), new CredentialAccessDenied('x', 'y')] }))).toBe(8);
    expect(exitForSync(run({ errors: [new TypeError('fetch failed')] }))).toBe(8);
    expect(exitForSync(run({ errors: [Object.assign(new Error('x'), { name: 'TimeoutError' })] }))).toBe(8);
    expect(exitForSync(run({ errors: [new TypeError('x is undefined')] }))).toBe(1);
  });
});

describe('the window', () => {
  it('is whole days that end yesterday in Mexico City, whatever the clock of the machine', () => {
    // 05:59 UTC is still 30 September in Mexico City; 06:00 UTC is 1 October.
    expect(syncWindow(62, new Date('2026-10-01T05:59:00Z'))).toEqual({ from: '2026-07-30', to: '2026-09-29' });
    expect(syncWindow(62, new Date('2026-10-01T06:00:00Z'))).toEqual({ from: '2026-07-31', to: '2026-09-30' });
    expect(syncWindow(1, new Date('2026-03-01T18:00:00Z'))).toEqual({ from: '2026-02-28', to: '2026-02-28' });
  });
});
