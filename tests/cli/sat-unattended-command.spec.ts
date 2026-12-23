import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { ForbiddenError } from '../../src/utils/errors.js';
import { registerSatCommands } from '../../src/cli/sat-commands.js';
import { UNATTENDED_CONSENT_TEXT } from '../../src/cli/sat-unattended-command.js';
import { UNATTENDED_CONSENT_VERSION } from '../../src/services/fiscal-credentials/unattended-grants.js';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { ExitCode } from '../../src/cli/kernel/index.js';
import { resetLanguage, setLanguage, t } from '../../src/i18n/index.js';

// ============================================================
// MNE-001-429 part B (#441): who can approve the unattended use of an
// e.firma from the terminal, what they read first, and where the approval
// shows. The services are doubles; what an approval opens is proven by
// tests/integration/efirma-3-unattended-approval.int.spec.ts. No key, no
// certificate and no network here; the RFC is invented.
// ============================================================

const RFC = 'TST010101AB1';
const GRANT = {
  id: '11112222-0000-4000-8000-000000000001', credentialId: 'C1', operation: 'sat_metadata_sync', mode: 'once',
  consentVersion: '2026-11-1', approvedBy: 'a@b.c', approverVerified: false,
  approvedAt: new Date('2026-12-20T10:00:00Z'), expiresAt: new Date('2026-12-23T10:00:00Z'),
  askClaimedAt: null, revokedAt: null as Date | null, revokedBy: null as string | null, revokeReason: null as string | null, live: true,
};
const s = vi.hoisted(() => ({
  session: null as null | { email: string },
  grants: [] as unknown[], status: [] as unknown[], log: [] as unknown[], withdrawn: 1,
  grant: vi.fn(), withdraw: vi.fn(),
}));
vi.mock('../../src/ai/context.js', async (original) => ({
  ...(await original<typeof import('../../src/ai/context.js')>()),
  resolveEntity: () => Promise.resolve({
    tenantId: '00000000-0000-4000-8000-000000000001', entityId: '00000000-0000-4000-8000-000000000002',
    entityName: 'Demo Corp', taxId: 'TST010101AB1',
  }),
}));
vi.mock('../../src/ai/draft-service.js', async (original) => ({
  ...(await original<typeof import('../../src/ai/draft-service.js')>()),
  resolveReviewer: () => Promise.resolve({ userId: 'U1', email: 'a@b.c' }),
}));
vi.mock('../../src/services/fiscal-credentials/unattended-grants.js', () => ({
  UNATTENDED_CONSENT_VERSION: '2026-11-1',
  grant: s.grant, withdraw: s.withdraw, listGrants: () => Promise.resolve(s.grants),
}));
vi.mock('../../src/services/fiscal-credentials/service.js', () => ({
  CONSENT_TEXT: '', storeCredential: vi.fn(), revokeCredential: vi.fn(),
  getCredentialStatus: () => Promise.resolve(s.status), getAccessLog: () => Promise.resolve(s.log),
}));
vi.mock('../../src/services/vault/index.js', () => ({
  getVault: () => ({ backend: 'invented', healthCheck: () => Promise.resolve({ healthy: true, detail: '' }) }),
}));
vi.mock('node:readline/promises', () => ({ createInterface: () => ({ close: () => undefined }) }));

let out = '';
let answers: Array<string | null> = [];
let prompts: string[] = [];
const terminal = (stdin: boolean, stdout = stdin): void => {
  Object.defineProperty(process.stdin, 'isTTY', { value: stdin, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: stdout, configurable: true });
};
const real = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
beforeEach(() => {
  out = ''; answers = []; prompts = [];
  Object.assign(s, { session: null, grants: [], status: [], log: [] });
  s.grant.mockReset().mockResolvedValue(GRANT);
  s.withdraw.mockReset().mockResolvedValue({ withdrawn: 1 });
  terminal(true);
  vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { out += String(c); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  resetLanguage();
  terminal(real.stdin, real.stdout);
});

class Stop extends Error {}
const pass = (x: string) => x;
function program() {
  const state: { exitCode?: number; errs: string[] } = { errs: [] };
  const cli = new Command('mnemosine').exitOverride();
  registerSatCommands(cli, {
    color: { dim: pass, bold: pass, cyan: pass }, colorErr: { dim: pass, red: pass },
    shutdown: async (code: number) => { state.exitCode ??= code; throw new Stop(); },
    reportError: (e: unknown) => {
      if (!(e instanceof Stop)) state.errs.push((e as { localized?: () => string }).localized?.() ?? (e as Error).message);
    },
    session: () => Promise.resolve(s.session),
    ask: async (_rl, prompt) => { prompts.push(prompt); return answers.shift() ?? null; },
  });
  return { cli, state };
}
async function run(...argv: string[]) {
  const { cli, state } = program();
  await cli.parseAsync(['node', 'mnemosine', 'sat', ...argv]).catch((e: unknown) => {
    if (!(e instanceof Stop)) throw e;
  });
  return state;
}
const approve = (...argv: string[]) => run('unattended', 'approve', ...argv);

describe('sat unattended approve', () => {
  it('prints the whole text and then approves with the RFC the person typed', async () => {
    answers = [RFC];
    const { exitCode, errs } = await approve('--once');
    expect(errs).toEqual([]);
    expect(exitCode).toBe(ExitCode.OK);
    expect(out.indexOf(t(UNATTENDED_CONSENT_TEXT))).toBeGreaterThan(-1);
    expect(out).toContain('You approve ONE run for Demo Corp, as a@b.c (text 2026-11-1).');
    expect(prompts).toEqual(['Type the RFC of the entity to approve: ']);
    expect(s.grant).toHaveBeenCalledWith(expect.objectContaining({}), {
      operation: 'sat_metadata_sync', mode: 'once', typedRfc: RFC,
      approver: { userId: 'U1', email: 'a@b.c', verified: false },
    });
    expect(out).toContain('✔ Unattended use approved for Demo Corp');
    expect(out).toContain('declared, nobody checked it');
  });

  it('--always, and the session makes the approver verified', async () => {
    s.session = { email: 'a@b.c' };
    answers = [RFC];
    await approve('--always');
    expect(s.grant.mock.calls[0][1]).toMatchObject({ mode: 'always', approver: { verified: true } });
  });

  it.each([
    ['--yes', () => terminal(true), ['--once', '--yes'], ExitCode.USAGE, /--yes does not approve this/],
    ['a pipe', () => terminal(false), ['--once'], ExitCode.PERMISSION, /Only a person at a terminal/],
    ['a terminal nobody can read', () => terminal(true, false), ['--once'], ExitCode.PERMISSION, /Only a person at a terminal/],
    ['neither mode', () => terminal(true), [], ExitCode.USAGE, /--once or --always/],
    ['both modes', () => terminal(true), ['--once', '--always'], ExitCode.USAGE, /--once or --always/],
  ] as const)('%s approves nothing and asks nothing', async (_name, set, argv, code, says) => {
    set();
    answers = [RFC];
    const { exitCode, errs } = await approve(...argv);
    expect(exitCode).toBe(code);
    expect(errs.join()).toMatch(says);
    expect(prompts).toEqual([]);
    expect(s.grant).not.toHaveBeenCalled();
  });

  it('an empty answer cancels, and a refusal of the service ends in its own code', async () => {
    answers = ['  '];
    expect((await approve('--once')).exitCode).toBe(ExitCode.ABORTED);
    expect(s.grant).not.toHaveBeenCalled();
    s.grant.mockRejectedValue(new ForbiddenError({ key: 'error.FORBIDDEN.sat_unattended_not_admin' }));
    answers = [RFC];
    const { exitCode } = await approve('--once');
    expect(exitCode).toBe(ExitCode.PERMISSION);
    expect(out).not.toContain('✔');
  });

  it('no agent may give or withdraw one', () => {
    const { cli } = program();
    const group = cli.commands[0].commands.find((x) => x.name() === 'unattended')!;
    expect(group.commands.map((x) => [x.name(), x.alias(), riskOf(x)?.agentAllowed, riskOf(x)?.risk])).toEqual([
      ['approve', 'aprobar', false, 'escritura'], ['withdraw', 'desautorizar', false, 'escritura'],
    ]);
  });
});

describe('sat unattended withdraw', () => {
  it('withdraws with a reason, says when there was nothing, and needs no terminal', async () => {
    terminal(false);
    await run('unattended', 'withdraw', '--reason', 'by hand from now on');
    expect(s.withdraw).toHaveBeenCalledWith(expect.anything(), { userId: 'U1', email: 'a@b.c', reason: 'by hand from now on' });
    expect(out).toContain('Withdrawn for Demo Corp');
    s.withdraw.mockResolvedValue({ withdrawn: 0 });
    out = '';
    expect((await run('unattended', 'withdraw', '--reason', 'again')).exitCode).toBe(ExitCode.OK);
    expect(out).toBe('There is no approval to withdraw for Demo Corp.\n');
    s.withdraw.mockClear();
    expect((await run('unattended', 'withdraw', '--reason', '  ')).exitCode).toBe(ExitCode.USAGE);
    expect(s.withdraw).not.toHaveBeenCalled();
  });
});

describe('where an approval shows', () => {
  const credential = (over: Record<string, unknown> = {}) => ({
    status: 'active', credential_type: 'efirma', rfc: RFC, days_to_expiry: 400, cert_serial: 'S1', vault_backend: 'vb',
    unattended_access: true, max_daily_access: 10, last_used_at: null, ...over,
  });

  it('status says which approval is live, or how to give one, and only where it applies', async () => {
    s.status = [credential()];
    await run('cred', 'status');
    expect(out).toContain('  unattended approval: none. A scheduled run cannot use it until a person approves with: mnemosine sat unattended approve\n');
    s.grants = [{ ...GRANT, live: false }, GRANT];
    out = '';
    await run('cred', 'status');
    expect(out).toContain('  unattended approval: 11112222 · once · approved by a@b.c (declared, nobody checked it) on 2026-12-20T10:00:00.000Z · lapses 2026-12-23T10:00:00.000Z · text 2026-11-1\n');
    s.status = [credential({ unattended_access: false }), credential({ status: 'revoked' })];
    out = '';
    await run('cred', 'status');
    expect(out).not.toContain('unattended approval');
    setLanguage('es');
    s.status = [credential()];
    s.grants = [];
    out = '';
    await run('cred', 'status');
    expect(out).toContain('  aprobación desatendida: ninguna. Una corrida programada no puede usarla');
  });

  it('audit names the approval of each unattended access and lists them with how they ended', async () => {
    s.log = [{
      outcome: 'success', accessed_at: '2026-12-21T10:00:00Z', purpose: 'sat_auth', actor: 'scheduler', unattended: true,
      denied_reason: null, error: null, unattended_grant_id: GRANT.id,
    }];
    s.grants = [GRANT, { ...GRANT, live: false, revokedAt: new Date('2026-12-21T00:00:00Z'), revokedBy: 'x@y.z', revokeReason: 'done' }, { ...GRANT, live: false }];
    await run('cred', 'audit');
    expect(out).toContain('· sat_auth · scheduler · unattended · success · approval 11112222\n');
    expect(out).toContain('\nApprovals of unattended use\n✔ 11112222');
    expect(out).toContain('· withdrawn on 2026-12-21T00:00:00.000Z by x@y.z: done\n');
    expect(out).toMatch(/· over\n$/);
  });
});

// Every approval stores the version of the text its person read, and a new
// version ends the `always` given under the earlier one. A text that changes
// under the same version would leave them approving words they never read.
// When this fails because the text changed on purpose: raise
// UNATTENDED_CONSENT_VERSION first, then write the new digests here.
describe('the text a person approves', () => {
  const digest = (language: 'en' | 'es') =>
    createHash('sha256').update(t(UNATTENDED_CONSENT_TEXT, {}, language)).digest('hex');

  it('is the one its version names, in both languages', async () => {
    const { UNATTENDED_CONSENT_VERSION: real } =
      await vi.importActual<typeof import('../../src/services/fiscal-credentials/unattended-grants.js')>(
        '../../src/services/fiscal-credentials/unattended-grants.js'
      );
    expect(UNATTENDED_CONSENT_VERSION).toBe(real);
    expect({ version: real, en: digest('en'), es: digest('es') }).toEqual({
      version: '2026-11-1',
      en: '7e1e553ea595846783cbb51a0a45f745c7ff4370ed3bba9d1c47ecd564741200',
      es: '2d9efb00e2251626a8dfcf18ebff43a665f9a4d3ba92e6aa50cdec2ae159df0f',
    });
  });

  it.each([
    ['en', [/list \(metadata\)/, /does not download XML/, /72 hours/, /12 months/, /withdraw/, /stored again/]],
    ['es', [/lista \(los metadatos\)/, /No descarga XML/, /72\s+horas/, /12 meses/, /retiras/, /vuelve a guardar/]],
  ] as const)('says what is approved, for how long and how it ends (%s)', (language, says) => {
    for (const line of says) expect(t(UNATTENDED_CONSENT_TEXT, {}, language)).toMatch(line);
  });
});
