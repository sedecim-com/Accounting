import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'node:stream';
import { Command } from 'commander';

vi.mock('../../src/services/user/user-service.js', () => ({
  listUsers: vi.fn(),
  createUser: vi.fn(),
  archiveUser: vi.fn(),
  resolveUserTenant: vi.fn(),
}));

vi.mock('../../src/services/user/entity-access.js', () => ({ changeEntityAccess: vi.fn(), showUser: vi.fn(), storeRightsAsLists: vi.fn() }));
vi.mock('../../src/ai/draft-service.js', () => ({ resolveReviewer: vi.fn() }));

import { resolveReviewer } from '../../src/ai/draft-service.js';
import { changeEntityAccess, showUser, storeRightsAsLists, type EntityAccessResult, type KeptAs } from '../../src/services/user/entity-access.js';
import { listUsers, createUser, archiveUser, resolveUserTenant } from '../../src/services/user/user-service.js';
import { registerUserCommand, readPassword, PASSWORD_ENV, type UserCommandDeps } from '../../src/cli/user-command.js';
import { riskOf, ExitCode } from '../../src/cli/kernel/index.js';

// ============================================================
// MNE-001-086 (#326) · `mnemosine user create|list|archive` with the service
// stubbed; tests/integration/mne086-user-without-tty.int.spec.ts runs the
// real binary against Postgres. Here: where the password may come from, and
// that it never reaches stdout, stderr or an argument.
// ============================================================

const SECRET = 'correct-horse-battery-staple';

const plain = {
  dim: (x: string) => x, bold: (x: string) => x, cyan: (x: string) => x,
  red: (x: string) => x, green: (x: string) => x, yellow: (x: string) => x,
};

interface Run { exitCode?: number; out: string; err: string; errors: unknown[] }

function deps(over: Partial<UserCommandDeps> = {}): UserCommandDeps & { exits: number[]; errors: unknown[] } {
  const exits: number[] = [];
  const errors: unknown[] = [];
  return {
    palette: plain as never,
    shutdown: (c: number) => { exits.push(c); },
    reportError: (e: unknown) => { errors.push(e); },
    readSecret: vi.fn(async () => null),
    stdin: Object.assign(Readable.from([]), { isTTY: false }),
    env: {},
    exits,
    errors,
    ...over,
  };
}

async function cli(argv: string[], d = deps()): Promise<Run> {
  const root = new Command('mnemosine');
  root.exitOverride();
  registerUserCommand(root, d);
  const out: string[] = [];
  const err: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  let thrown: unknown;
  try {
    await root.parseAsync(['node', 'mnemosine', ...argv]);
  } catch (e) {
    thrown = e;
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return { exitCode: d.exits[0], out: out.join(''), err: err.join(''), errors: thrown ? [thrown, ...d.errors] : d.errors };
}

function leaf(root: Command, ...names: string[]): Command {
  let node = root;
  for (const name of names) node = (node.commands as Command[]).find((c) => c.name() === name)!;
  return node;
}

beforeEach(() => {
  vi.mocked(resolveUserTenant).mockResolvedValue('t-1');
  vi.mocked(createUser).mockReset().mockImplementation(async (i) => ({ id: 'u-1', email: i.email, role: 'viewer' }));
  vi.mocked(archiveUser).mockReset().mockResolvedValue({ id: 'u-1', email: 'ana@example.com' });
});

describe('the declarations', () => {
  it('names the family as the catalog does, and #326 disable is an alias of archive', () => {
    const root = new Command('mnemosine');
    registerUserCommand(root, deps());
    expect(leaf(root, 'user').aliases()).toEqual(['usuario']);
    expect(leaf(root, 'user', 'archive').aliases()).toEqual(['archivar', 'disable', 'desactivar']);
    for (const names of [['list'], ['show'], ['create'], ['archive'], ['access', 'add'], ['access', 'remove']]) {
      expect(riskOf(leaf(root, 'user', ...names))?.agentAllowed).toBe(false);
    }
    expect(leaf(root, 'user', 'access').aliases()).toEqual(['acceso']);
    expect(leaf(root, 'user', 'access', 'add').aliases()).toEqual(['agregar']);
    expect(leaf(root, 'user', 'access', 'remove').aliases()).toEqual(['quitar']);
  });

  it('there is no option that takes the password as an argument', async () => {
    const root = new Command('mnemosine');
    registerUserCommand(root, deps());
    const longs = leaf(root, 'user', 'create').options.map((o) => o.long);
    expect(longs).toContain('--password-stdin');
    expect(longs.filter((l) => l?.startsWith('--password'))).toEqual(['--password-stdin']);
    const r = await cli(['user', 'create', '--email', 'a@b.mx', '--role', 'viewer', '--password', SECRET]);
    expect(createUser).not.toHaveBeenCalled();
    expect(String(r.errors[0])).toMatch(/unknown option/);
  });
});

describe('readPassword', () => {
  it('reads stdin whole, dropping only the trailing line ending', async () => {
    const d = deps({ stdin: Readable.from([Buffer.from(' spaced '), Buffer.from('pass\r\n')]) });
    expect(await readPassword({ passwordStdin: true }, d)).toBe(' spaced pass');
  });

  it('takes the variable and removes it, so nothing spawned later inherits it', async () => {
    const env: NodeJS.ProcessEnv = { [PASSWORD_ENV]: SECRET };
    expect(await readPassword({}, deps({ env }))).toBe(SECRET);
    expect(env[PASSWORD_ENV]).toBeUndefined();
  });

  it('refuses two sources instead of choosing one', async () => {
    const d = deps({ env: { [PASSWORD_ENV]: SECRET }, stdin: Readable.from([SECRET]) });
    await expect(readPassword({ passwordStdin: true }, d)).rejects.toMatchObject({ exitCode: ExitCode.USAGE });
  });

  it('without a terminal and without a source, it fails with usage and never prompts', async () => {
    const d = deps();
    await expect(readPassword({}, d)).rejects.toThrow(/--password-stdin/);
    expect(d.readSecret).not.toHaveBeenCalled();
  });

  it('--password-stdin on a terminal is refused instead of reading typed, echoed input', async () => {
    const stdin = Object.assign(Readable.from([SECRET]), { isTTY: true });
    const d = deps({ stdin });
    const refused = readPassword({ passwordStdin: true }, d);
    await expect(refused).rejects.toMatchObject({ exitCode: ExitCode.USAGE });
    await expect(refused).rejects.toThrow(/expects a pipe/);
    // The stream was never read: nothing typed was consumed in cooked mode.
    expect(stdin.readableEnded).toBe(false);
    expect(d.readSecret).not.toHaveBeenCalled();
  });

  it('a cancelled prompt says so, instead of asking for a pipe', async () => {
    const d = deps({ stdin: Object.assign(Readable.from([]), { isTTY: true }) });
    const cancelled = readPassword({}, d);
    await expect(cancelled).rejects.toMatchObject({ exitCode: ExitCode.USAGE });
    await expect(cancelled).rejects.toThrow(/^Cancelled; nothing was created/);
  });

  it('on a real terminal it asks with the hidden-echo prompt', async () => {
    const d = deps({ stdin: Object.assign(Readable.from([]), { isTTY: true }), readSecret: vi.fn(async () => SECRET) });
    expect(await readPassword({}, d)).toBe(SECRET);
  });
});

describe('user create', () => {
  it('passes the piped password to the service and never prints it', async () => {
    const d = deps({ stdin: Readable.from([`${SECRET}\n`]) });
    const r = await cli(['user', 'create', '--email', 'ana@example.com', '--role', 'contador', '--password-stdin'], d);
    expect(r.exitCode).toBe(0);
    expect(createUser).toHaveBeenCalledWith({ tenantId: 't-1', email: 'ana@example.com', role: 'contador', password: SECRET });
    expect(r.out + r.err).not.toContain(SECRET);
    expect(r.out).toContain('ana@example.com');
    expect(r.err).toContain('mnemosine user access add ana@example.com --all-entities');
  });

  it('a login never gets a role by default', async () => {
    const r = await cli(['user', 'create', '--email', 'ana@example.com'], deps({ env: { [PASSWORD_ENV]: SECRET } }));
    expect(r.exitCode).toBe(ExitCode.USAGE);
    expect(createUser).not.toHaveBeenCalled();
  });

  it('--json prints the result, without the password', async () => {
    const r = await cli(['usuario', 'crear', '--email', 'ana@example.com', '--role', 'viewer', '--json'], deps({ env: { [PASSWORD_ENV]: SECRET } }));
    expect((JSON.parse(r.out) as { rows: unknown[] }).rows).toEqual([{ id: 'u-1', email: 'ana@example.com', role: 'viewer', tenantId: 't-1' }]);
    expect(r.out).not.toContain(SECRET);
  });
});

describe('user list', () => {
  it('prints the firm\'s users with their state, and honours --status', async () => {
    vi.mocked(listUsers).mockResolvedValue([
      { id: 'u-1', email: 'a@x.mx', roles: ['owner'], is_active: true, last_login_at: null, created_at: '2026-01-01', entities: 2 },
      { id: 'u-2', email: 'b@x.mx', roles: ['viewer'], is_active: false, last_login_at: null, created_at: '2026-01-02', entities: 0 },
    ]);
    const r = await cli(['user', 'list', '--json', '--status', 'archived']);
    expect(listUsers).toHaveBeenCalledWith('t-1');
    const body = JSON.parse(r.out) as { total: number; rows: unknown[] };
    expect(body.rows).toEqual([{ id: 'u-2', email: 'b@x.mx', roles: 'viewer', status: 'archived', last_login_at: null, entities: 0 }]);
  });

  it('refuses an unknown --status', async () => {
    const r = await cli(['user', 'list', '-s', 'deleted']);
    expect(r.exitCode).toBe(ExitCode.USAGE);
  });
});

describe('user archive', () => {
  it('requires --reason', async () => {
    const r = await cli(['user', 'archive', 'ana@example.com']);
    expect(r.exitCode).toBe(ExitCode.USAGE);
    expect(archiveUser).not.toHaveBeenCalled();
  });

  it('`user disable` (the word of #326) archives with the reason', async () => {
    const r = await cli(['user', 'disable', 'ana@example.com', '--reason', 'left the firm']);
    expect(r.exitCode).toBe(0);
    expect(archiveUser).toHaveBeenCalledWith({ tenantId: 't-1', email: 'ana@example.com', reason: 'left the firm' });
  });
});

const LISTS: KeptAs = { roles: 'list', permissions: 'list', entities: 'list', other_spelling: [], reserved_role: false };
const ALFA = { id: 'e-a', name: 'Alfa', tax_id: 'AAA010101AAA', is_active: true };
const BETA = { id: 'e-b', name: 'Beta', tax_id: null, is_active: true };
const STRAY = { id: 'e-x', name: null, tax_id: null, is_active: false };

describe('user access add | remove', () => {
  const result = (over: Partial<EntityAccessResult> = {}): EntityAccessResult => ({
    id: 'u-1', email: 'ana@example.com', changed: true, entities: [ALFA], respelled: [], before: [], after: [ALFA], emptied: false, keptAs: LISTS, lacksPermissions: false, ...over,
  });
  beforeEach(() => {
    vi.mocked(resolveReviewer).mockReset().mockResolvedValue({ userId: 'boss', email: 'boss@example.com' });
    vi.mocked(changeEntityAccess).mockReset().mockResolvedValue(result());
    vi.mocked(storeRightsAsLists).mockReset();
  });

  it('names who acts, whose access changes, the entities and the reason', async () => {
    const r = await cli(['usuario', 'acceso', 'agregar', 'ana@example.com', 'Alfa', 'Beta', '--reason', 'books', '-u', 'boss@example.com']);
    expect(r.exitCode).toBe(0);
    expect(resolveReviewer).toHaveBeenCalledWith('t-1', 'boss@example.com');
    expect(changeEntityAccess).toHaveBeenCalledWith({
      tenantId: 't-1', actorId: 'boss', email: 'ana@example.com', action: 'add', entities: ['Alfa', 'Beta'], reason: 'books', dryRun: false,
    });
    expect(r.out).toBe('✔ ana@example.com now has access to Alfa (AAA010101AAA).\n');
    expect(r.err).toContain('With the identity provider, the API uses Alfa (AAA010101AAA) when a request names no entity.');
  });

  it.each([
    ['no reason', ['Alfa']],
    ['a blank reason', ['Alfa', '--reason', ' ']],
    ['no entity', ['--reason', 'x']],
    ['entities and --all-entities', ['Alfa', '--all-entities', '--reason', 'x']],
  ])('with %s it is a usage error, before anybody is resolved', async (_case, args) => {
    for (const leafName of ['add', 'remove']) {
      const r = await cli(['user', 'access', leafName, 'ana@example.com', ...args]);
      expect(r.exitCode).toBe(ExitCode.USAGE);
    }
    expect(resolveReviewer).not.toHaveBeenCalled();
    expect(changeEntityAccess).not.toHaveBeenCalled();
  });

  it('--dry-run asks for no reason and says nothing was written', async () => {
    const r = await cli(['user', 'access', 'add', 'ana@example.com', '--all-entities', '--dry-run']);
    expect(changeEntityAccess).toHaveBeenCalledWith(expect.objectContaining({ entities: 'all', dryRun: true }));
    expect(r.out).toMatch(/^Dry run: .*Nothing was written/);
  });

  it('says that the default of the API moved, and that the person has no role yet', async () => {
    vi.mocked(changeEntityAccess).mockResolvedValue(result({ before: [ALFA, BETA], after: [BETA] }));
    const removed = await cli(['user', 'access', 'remove', 'ana@example.com', 'Alfa', '--reason', 'x']);
    expect(removed.out).toContain('no longer has access to Alfa');
    expect(removed.err).toContain('With the identity provider, the API now uses Beta when a request names no entity; it used Alfa (AAA010101AAA).');

    vi.mocked(changeEntityAccess).mockResolvedValue(result({ before: [BETA], after: [BETA, ALFA], lacksPermissions: true }));
    const added = await cli(['user', 'access', 'add', 'ana@example.com', 'Alfa', '--reason', 'x']);
    expect(added.err).toContain('no role or permissions yet');
    expect(added.err).not.toContain('The API');
  });

  it('an entity stored under another spelling of its id is told apart from one just given', async () => {
    const add = async (...more: string[]) => cli(['user', 'access', 'add', 'ana@example.com', '--all-entities', '--reason', 'x', ...more]);
    vi.mocked(changeEntityAccess).mockResolvedValue(result({ respelled: [ALFA], before: [ALFA] }));
    const only = await add();
    expect(only.out).toBe(
      '✔ ana@example.com already had access to Alfa (AAA010101AAA), stored in another spelling or as a text, which not every check reads: it is now stored as `mnemosine user show` prints it.\n'
    );
    expect(only.out + only.err).not.toContain('now has access');
    expect((await add('--dry-run')).out).toMatch(/^Dry run: ana@example\.com already has access to Alfa .*Nothing was written\.\n$/);
    expect((JSON.parse((await add('--json')).out) as { rows: unknown[] }).rows).toMatchObject([{ changed: true, entities: ['e-a'], respelled: ['e-a'] }]);

    vi.mocked(changeEntityAccess).mockResolvedValue(result({ entities: [ALFA, BETA], respelled: [ALFA], before: [ALFA], after: [ALFA, BETA] }));
    const both = await add();
    expect(both.out).toBe('✔ ana@example.com now has access to Beta.\n');
    expect(both.err).toContain('already had access to Alfa (AAA010101AAA)');
  });

  it('--stored-rights goes alone, and says which columns are lists now and what they hold', async () => {
    const rights = { id: 'u-1', email: 'ana@example.com', changed: true, stored: ['permissions' as const], roles: ['admin'], permissions: ['users:manage', 'settings:manage'] };
    vi.mocked(storeRightsAsLists).mockResolvedValue(rights);
    const store = (...more: string[]) => cli(['user', 'access', 'add', 'ana@example.com', '--stored-rights', '--reason', 'x', ...more]);
    const done = await store('-u', 'boss@example.com');
    expect(storeRightsAsLists).toHaveBeenCalledWith({ tenantId: 't-1', actorId: 'boss', email: 'ana@example.com', reason: 'x', dryRun: false });
    expect(done.out).toBe('✔ The permissions of ana@example.com are now stored as lists: every check reads what `mnemosine user show` prints.\n');
    expect(done.err).toContain('Role: admin. Permissions: users:manage, settings:manage.');
    expect((await store('--dry-run')).out).toMatch(/^Dry run: the permissions of .*Nothing was written\.\n$/);
    expect((JSON.parse((await store('--json')).out) as { rows: unknown[] }).rows).toEqual([
      { id: 'u-1', email: 'ana@example.com', action: 'add', changed: true, dry_run: false, stored: ['permissions'], roles: ['admin'], permissions: ['users:manage', 'settings:manage'] },
    ]);
    vi.mocked(storeRightsAsLists).mockResolvedValue({ ...rights, changed: false, stored: [] });
    expect((await store()).out).toBe('The role and the permissions of ana@example.com were stored as lists already. Nothing changed.\n');

    vi.mocked(storeRightsAsLists).mockClear();
    for (const more of [['Alfa'], ['--all-entities']]) expect((await store(...more)).exitCode).toBe(ExitCode.USAGE);
    expect((await cli(['user', 'access', 'add', 'ana@example.com', '--stored-rights'])).exitCode).toBe(ExitCode.USAGE);
    expect(String((await cli(['user', 'access', 'remove', 'ana@example.com', '--stored-rights', '--reason', 'x'])).errors[0])).toMatch(/unknown option/);
    expect(storeRightsAsLists).not.toHaveBeenCalled();
    expect(changeEntityAccess).not.toHaveBeenCalled();
  });

  it('what was no list is said to be emptied, and a change says what some checks still do not read', async () => {
    vi.mocked(changeEntityAccess).mockResolvedValue(result({ entities: [], after: [], emptied: true }));
    const emptied = await cli(['user', 'access', 'remove', 'ana@example.com', '--all-entities', '--reason', 'x']);
    expect(emptied.out).toContain('it is empty now, and no check finds an entity in it');
    expect(emptied.out + emptied.err).not.toContain('had no access');
    vi.mocked(changeEntityAccess).mockResolvedValue(result({ changed: false, before: [ALFA], keptAs: { ...LISTS, permissions: 'text' } }));
    const repeated = await cli(['user', 'access', 'add', 'ana@example.com', 'Alfa', '--reason', 'x']);
    expect(repeated.out).toContain('Nothing changed');
    expect(repeated.err).toContain('mnemosine user access add ana@example.com --stored-rights');
  });

  it('a repeat says nothing changed, also with an empty list', async () => {
    vi.mocked(changeEntityAccess).mockResolvedValue(result({ changed: false, before: [ALFA] }));
    expect((await cli(['user', 'access', 'add', 'ana@example.com', 'Alfa', '--reason', 'x'])).out).toBe(
      'ana@example.com already had access to Alfa (AAA010101AAA). Nothing changed.\n'
    );
    vi.mocked(changeEntityAccess).mockResolvedValue(result({ changed: false, entities: [], after: [] }));
    expect((await cli(['user', 'access', 'remove', 'ana@example.com', '--all-entities', '--reason', 'x'])).out).toBe(
      'ana@example.com had no access to any entity. Nothing changed.\n'
    );
  });
});

describe('user show', () => {
  const person = {
    id: 'u-1', email: 'ana@example.com', roles: ['owner'], permissions: ['*'], is_active: true,
    last_login_at: null, created_at: '2026-01-01', entities: [ALFA, { ...BETA, is_active: false }, STRAY], kept_as: LISTS,
  };

  it('prints role, permissions, state and entities, the first one marked', async () => {
    vi.mocked(showUser).mockResolvedValue(person);
    const r = await cli(['usuario', 'ver', 'ana@example.com']);
    expect(showUser).toHaveBeenCalledWith('t-1', 'ana@example.com');
    expect(r.out.split('\n')).toEqual([
      'ana@example.com (active)',
      '  Role: owner',
      '  Permissions: all of them (*)',
      '  Entities (3):',
      '    · Alfa (AAA010101AAA) e-a (the one the API uses, with the identity provider, when a request names none)',
      '    · Beta e-b (archived)',
      '    · e-x (no entity of this firm has this id)',
      '',
    ]);
  });

  it('--json keeps the lists, and a person with no entity gets the command', async () => {
    vi.mocked(showUser).mockResolvedValue({ ...person, roles: [], permissions: [], entities: [] });
    const json = await cli(['user', 'show', 'ana@example.com', '--json']);
    expect((JSON.parse(json.out) as { rows: unknown[] }).rows).toEqual([
      { id: 'u-1', email: 'ana@example.com', status: 'active', roles: [], permissions: [], last_login_at: null, entities: [], kept_as: LISTS },
    ]);
    const card = await cli(['user', 'show', 'ana@example.com']);
    expect(card.out).toContain('Role: none');
    expect(card.out).toContain('Entities: none');
    expect(card.err).toContain('mnemosine user access add ana@example.com');
  });

  it.each([
    [{ permissions: 'text' }, ['The permissions are kept as a text', '--stored-rights'], ['--section users']],
    [{ roles: 'text' }, ['The role is kept as a text', '--stored-rights'], ['--section users']],
    [{ roles: 'text', permissions: 'text' }, ['The role and the permissions are kept as a text', '--stored-rights'], []],
    [{ roles: 'text', reserved_role: true }, ['a name reserved to the internal account', 'mnemosine init --section users', 'mnemosine user archive ana@example.com'], ['--stored-rights']],
    [{ roles: 'unreadable', permissions: 'text' }, ['The role is kept in a form that is no list', 'mnemosine init --section users'], ['--stored-rights']],
    [{ entities: 'text' }, ['The entities are kept as a text', 'refuse for Alfa (AAA010101AAA), Beta (archived), e-x', 'user access add ana@example.com <entity...>'], []],
    [{ other_spelling: ['e-b'] }, ['does not find Beta', 'user access add ana@example.com e-b '], ['does not find Alfa']],
  ] as Array<[Partial<KeptAs>, string[], string[]]>)('kept as %j: says what does not read it, and the command that changes it', async (over, said, not) => {
    vi.mocked(showUser).mockResolvedValue({ ...person, kept_as: { ...LISTS, ...over } });
    const { out, err } = await cli(['user', 'show', 'ana@example.com']);
    expect(out).toContain('Role: owner');
    for (const words of said) expect(err).toContain(words);
    for (const words of not) expect(err).not.toContain(words);
    vi.mocked(showUser).mockResolvedValue({ ...person, is_active: false, kept_as: { ...LISTS, ...over } });
    expect((await cli(['user', 'show', 'ana@example.com'])).err).toBe('');
  });

  it('entities kept as no list: none is announced as missing, and the way out empties what is there', async () => {
    vi.mocked(showUser).mockResolvedValue({ ...person, entities: [], kept_as: { ...LISTS, entities: 'unreadable' } });
    const { err } = await cli(['user', 'show', 'ana@example.com']);
    expect(err).toContain('mnemosine user access remove ana@example.com --all-entities');
    expect(err).not.toContain('has no access to any entity yet');
  });
});
