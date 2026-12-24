import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { Command } from 'commander';
import { query, withTransaction, closeDatabase } from '../../src/database/connection.js';
import { registrarAuditoria } from '../../src/services/audit/audit-log.js';
import { bootstrapTenant } from '../../src/ai/context.js';
import { registerAuditCommand } from '../../src/cli/audit-command.js';
import { registerUserCommand } from '../../src/cli/user-command.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1340 (#1517) · WHO SIGNS A LOGIN, AND WHOSE TRAIL IS READ
//
// The firm of the test has two entities, A and B, and three people:
//   · ana is granted both;
//   · beto is granted B alone;
//   · nadie is granted none.
// The trail holds two rows of A, one of B and one that names no entity.
//
// The suite runs as superuser, where RLS is inert: what holds here is the
// condition inside the statement.
// ============================================================

const SECRET = 'a-synthetic-password-1340';
const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };

interface CliResult { code?: number; out: string; err: string }

async function cli(argv: string[], tenant: string, env: NodeJS.ProcessEnv = {}): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((x: string | Uint8Array) => { r.out += String(x); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((x: string | Uint8Array) => { r.err += String(x); return true; }) as typeof process.stderr.write;
  try {
    resetDeclarations();
    // The binary's preAction hook reads -t into the session before the leaf runs.
    bootstrapTenant(tenant);
    const program = new Command('mnemosine').exitOverride();
    const deps = {
      palette: plain as never,
      shutdown: (code: number) => { r.code ??= code; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    };
    registerAuditCommand(program, { ...deps, home: '/tmp/mne-001-1340-no-home' });
    registerUserCommand(program, {
      ...deps, env, readSecret: async () => null,
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
    });
    await program.parseAsync(['node', 'mnemosine', ...argv, '-t', tenant]);
  } catch (e) {
    r.err += `${(e as Error).message}\n`;
    r.code ??= 1;
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}

let a: Fixture;
let b: Fixture;
let ana: string;
let beto: string;
let nadie: string;
const objectOf = { a1: randomUUID(), a2: randomUUID(), b1: randomUUID(), firm: randomUUID() };
const rowOf: Record<keyof typeof objectOf, string> = { a1: '', a2: '', b1: '', firm: '' };

async function person(tenantId: string, name: string, entities: string[]): Promise<string> {
  const email = `${name}-${randomUUID().slice(0, 8)}@example.test`;
  await query(
    `INSERT INTO users (id, tenant_id, email, password_hash, roles, permissions, accessible_entities, is_active)
     VALUES ($1, $2, $3, 'x', '["admin"]'::jsonb, '["*"]'::jsonb, $4::jsonb, true)`,
    [randomUUID(), tenantId, email, JSON.stringify(entities)]
  );
  return email;
}

async function audited(key: keyof typeof objectOf, legalEntityId: string | null): Promise<void> {
  await withTransaction((client) =>
    registrarAuditoria(client, {
      tenantId: a.tenantId, legalEntityId, userId: a.userId, action: 'update',
      entityType: 'mne1340', entityId: objectOf[key], oldValues: { n: 1 }, newValues: { n: 2 }, reason: `row ${key}`,
    })
  );
  const r = await query<{ id: string }>('SELECT id FROM audit_log WHERE entity_id = $1', [objectOf[key]]);
  rowOf[key] = r.rows[0].id;
}

const list = (argv: string[], who?: string) =>
  cli(['audit', 'list', '--entity-type', 'mne1340', '--json', ...argv, ...(who ? ['--as', who] : [])], a.tenantId);
const reasons = (r: CliResult): string[] =>
  (JSON.parse(r.out) as { rows: Array<{ reason: string }> }).rows.map((x) => x.reason).sort();

beforeAll(async () => {
  a = await crearInquilino('MNE-1340 A');
  b = await crearEntidadHermana(a, 'MNE-1340 B');
  ana = await person(a.tenantId, 'ana', [a.entityId, b.entityId]);
  beto = await person(a.tenantId, 'beto', [b.entityId]);
  nadie = await person(a.tenantId, 'nadie', []);
  await audited('a1', a.entityId);
  await audited('a2', a.entityId);
  await audited('b1', b.entityId);
  await audited('firm', null);
}, 180_000);

afterAll(() => closeDatabase());

describe('audit list answers for the entity asked for', () => {
  it('lists the rows of that entity alone, and says how many of the firm name none', async () => {
    const r = await list(['-e', a.entityId], ana);
    expect(r.code, r.err).toBe(0);
    expect(reasons(r)).toEqual(['row a1', 'row a2']);
    expect(r.err).toContain('1 row of the firm names no entity');
    expect(r.err).toContain('--firm-wide');
    expect(reasons(await list(['-e', b.entityId], ana))).toEqual(['row b1']);
  });

  it('--firm-wide lists every row of the firm, with the entity of each', async () => {
    const r = await list(['-e', a.entityId, '--firm-wide'], ana);
    expect(r.code, r.err).toBe(0);
    const { rows } = JSON.parse(r.out) as { rows: Array<{ reason: string; entity: string }> };
    expect(Object.fromEntries(rows.map((x) => [x.reason, x.entity]))).toEqual({
      'row a1': 'MNE-1340 A', 'row a2': 'MNE-1340 A', 'row b1': 'MNE-1340 B', 'row firm': '',
    });
  });

  it('who is granted B alone reads B, and A answers like an entity that does not exist', async () => {
    const own = await list(['-e', b.entityId], beto);
    expect(own.code, own.err).toBe(0);
    expect(reasons(own)).toEqual(['row b1']);
    expect(own.err).toContain('granted every entity');

    const ghost = randomUUID();
    const other = await list(['-e', a.entityId], beto);
    const missing = await list(['-e', ghost], beto);
    expect(other.out).toBe('');
    expect(other.code).toBe(missing.code);
    expect(other.err.replaceAll(a.entityId, 'ID')).toBe(missing.err.replaceAll(ghost, 'ID'));

    const byName = await list(['-e', 'MNE-1340 A'], beto);
    const noName = await list(['-e', 'MNE-1340 Z'], beto);
    expect(byName.err.replace('1340 A', '1340 _')).toBe(noName.err.replace('1340 Z', '1340 _'));
  });

  it('--firm-wide is refused, not cut down, for who is not granted every entity', async () => {
    const r = await list(['-e', b.entityId, '--firm-wide'], beto);
    expect(r.code).not.toBe(0);
    expect(r.out).toBe('');
    expect(r.err).toContain('--firm-wide');
  });

  it('who is granted no entity reads nothing', async () => {
    for (const f of [a, b]) {
      const r = await list(['-e', f.entityId], nadie);
      expect(r.code).not.toBe(0);
      expect(r.out).toBe('');
    }
  });

  it('with several people and no session, it asks who reads', async () => {
    const r = await list(['-e', a.entityId]);
    expect(r.code).not.toBe(0);
    expect(r.out).toBe('');
    expect(r.err).toContain('--as <email>');
  });
});

describe('audit show answers for the entities of the person', () => {
  const show = (id: string, who: string) =>
    cli(['audit', 'show', id, '--json', '-e', b.entityId, '--as', who], a.tenantId);

  it('a row of the other entity, and one that names none, read like an id that does not exist', async () => {
    expect((await show(rowOf.b1, beto)).code).toBe(0);
    const ghost = randomUUID();
    const missing = await show(ghost, beto);
    for (const id of [rowOf.a1, rowOf.firm]) {
      const r = await show(id, beto);
      expect(r.out).toBe('');
      expect(r.code).toBe(missing.code);
      expect(r.err.replaceAll(id, 'ID')).toBe(missing.err.replaceAll(ghost, 'ID'));
    }
  });

  it('who is granted both reads every one of them', async () => {
    for (const id of Object.values(rowOf)) expect((await show(id, ana)).code).toBe(0);
  });
});

describe('a firm with one entity has no boundary to keep', () => {
  it('its trail reads as before, with several people and nobody named', async () => {
    const lone = await crearInquilino('MNE-1340 lone');
    await person(lone.tenantId, 'eva', []);
    await withTransaction((client) =>
      registrarAuditoria(client, {
        tenantId: lone.tenantId, legalEntityId: lone.entityId, userId: lone.userId, action: 'update',
        entityType: 'mne1340', entityId: randomUUID(), reason: 'lone row',
      })
    );
    const r = await cli(['audit', 'list', '--entity-type', 'mne1340', '--json', '-e', lone.entityId], lone.tenantId);
    expect(r.code, r.err).toBe(0);
    expect(reasons(r)).toEqual(['lone row']);
  });
});

describe('a login is signed by who creates or archives it', () => {
  const trailOf = async (tenantId: string, email: string) =>
    (await query<{ action: string; signer: string; reason: string | null }>(
      `SELECT l.action, s.email AS signer, l.reason
         FROM audit_log l JOIN users u ON u.id = l.entity_id JOIN users s ON s.id = l.user_id
        WHERE l.tenant_id = $1 AND l.entity_type = 'users' AND u.email = $2 ORDER BY l.timestamp, l.id`,
      [tenantId, email]
    )).rows;
  const create = (tenant: string, email: string, ...rest: string[]) =>
    cli(['user', 'create', '--email', email, '--role', 'viewer', '--json', ...rest], tenant, { MNEMOSINE_USER_PASSWORD: SECRET });

  it('the row of the creation and the one of the archiving name the administrator', async () => {
    const email = `new-${randomUUID().slice(0, 8)}@example.test`;
    const made = await create(a.tenantId, email, '--user', ana);
    expect(made.code, made.err).toBe(0);
    expect((JSON.parse(made.out) as { rows: Array<{ signedBy: string }> }).rows[0].signedBy).toBe(ana);
    const gone = await cli(['user', 'archive', email, '--reason', 'left the firm', '--user', ana], a.tenantId);
    expect(gone.code, gone.err).toBe(0);
    expect(await trailOf(a.tenantId, email)).toEqual([
      { action: 'create', signer: ana, reason: null },
      { action: 'update', signer: ana, reason: 'left the firm' },
    ]);
  });

  it('with several people and nobody named, no login is created or archived', async () => {
    const email = `unsigned-${randomUUID().slice(0, 8)}@example.test`;
    const r = await create(a.tenantId, email);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('--user <email>');
    expect((await query('SELECT 1 FROM users WHERE email = $1', [email])).rows).toEqual([]);
    const kept = await cli(['user', 'archive', beto, '--reason', 'x'], a.tenantId);
    expect(kept.code).not.toBe(0);
    expect((await query<{ is_active: boolean }>('SELECT is_active FROM users WHERE email = $1', [beto])).rows[0].is_active).toBe(true);
  });

  it('the first of a firm with nobody is signed by the system and says so; the second, by the first', async () => {
    const tenant = randomUUID();
    const tag = tenant.replace(/-/g, '').slice(0, 12);
    await query(
      `INSERT INTO tenants (id, name, subdomain, schema_name, plan, is_active) VALUES ($1, 'MNE-1340 new firm', $2, $3, 'enterprise', true)`,
      [tenant, `it-${tag}`, `it_${tag}`]
    );
    const first = `first-${tag}@example.test`;
    const second = `second-${tag}@example.test`;
    const r = await create(tenant, first);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain('signed by the system');
    const [row] = await trailOf(tenant, first);
    expect(row.signer).toMatch(/^system@/);
    expect(row.reason).toContain('no active user');

    expect((await create(tenant, second)).code).toBe(0);
    expect((await trailOf(tenant, second))[0]).toMatchObject({ signer: first, reason: null });
  });
});
