import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentContext } from '../../src/ai/context.js';
import { createSession } from '../../src/ai/session-store.js';
import { closeDatabase, query, withTenant } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { APP_ROLE } from './helpers/as-the-app.js';
import { contextOf, proposeDraft } from './helpers/draft-cli.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-699 (#1398) · the six root read leaves as a script meets them: the
// binary in its own process, its stdout a pipe of the shell, its entity chosen
// by the real selector.
//
// The unit spec (tests/cli/root-read-leaves.spec.ts) replaces `stdout.write`,
// `process.exit` and the selector, so it sees neither an output cut at the end
// of the process nor an entity other than the one of `draft list`.
//
// The binary connects as the role of the application: only then does the firm
// see its own entities alone, and «the only entity there is» exists.
// ============================================================

const ROOT = path.resolve(__dirname, '..', '..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const CLI = path.join(ROOT, 'src', 'cli', 'mnemosine.ts');
const DRAFTS = 5_000;

interface Ran { out: string; err: string; code: number }
interface Envelope { schema: number; count: number; total?: number; truncated?: boolean; rows: Array<Record<string, unknown>> }

let firm: Fixture;
let a: AgentContext;
let b: AgentContext;
let crowded: AgentContext;
let home: string;
const inTenant = <T>(ctx: AgentContext, fn: () => Promise<T>): Promise<T> => withTenant(ctx.tenantId, fn);

/** `mnemosine <argv> | <reader>`, with `before` written to the same pipe first. */
function binary(argv: string[], o: { tenant: string; env?: NodeJS.ProcessEnv; reader?: string; before?: string }): Promise<Ran> {
  const url = new URL(process.env.DATABASE_URL as string);
  url.searchParams.set('options', `-c role=${APP_ROLE}`);
  const env: NodeJS.ProcessEnv = {
    ...process.env, DATABASE_URL: url.toString(), HOME: home, NO_COLOR: '1', MNEMOSINE_LOCALE: 'en-US', MNEMOSINE_TENANT: o.tenant,
  };
  delete env.MNEMOSINE_ENTITY;
  delete env.MNEMOSINE_LANG;
  const script = `{ ${o.before ?? ':'}; "$0" "$@"; echo "exit $?" >&2; } | ${o.reader ?? 'cat'}`;
  const child = spawn('bash', ['-c', script, TSX, CLI, ...argv], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], timeout: 170_000, env: { ...env, ...o.env },
  });
  let out = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (c: string) => { out += c; });
  child.stderr.setEncoding('utf8').on('data', (c: string) => { stderr += c; });
  return new Promise((resolve) => {
    child.on('close', () => {
      const [, err, code] = /^([\s\S]*)exit (\d+)\n$/.exec(stderr) ?? [undefined, stderr, '-1'];
      resolve({ out, err, code: Number(code) });
    });
  });
}
const envelope = (r: Ran): Envelope => {
  expect(r.code, r.err).toBe(0);
  return JSON.parse(r.out) as Envelope;
};
const lastLine = (s: string): string => s.trimEnd().split('\n').at(-1) ?? '';

beforeAll(async () => {
  firm = await crearInquilino('MNE-001-699 A');
  a = contextOf(firm, 'MNE-001-699 A');
  b = contextOf(await crearEntidadHermana(firm, 'MNE-001-699 the other company'), 'MNE-001-699 the other company');
  crowded = contextOf(await crearInquilino('MNE-001-699 crowded'), 'MNE-001-699 crowded');
  for (const ctx of [a, b, crowded]) {
    await inTenant(ctx, async () => {
      await proposeDraft(ctx);
      const session = await createSession(ctx, { provider: 'anthropic', model: 'm1', terminalKey: 'pane-1' });
      // `compact` passes over a session used in the last five minutes: it may be open in another terminal.
      await query(`UPDATE ai_sessions SET last_active_at = NOW() - interval '1 hour' WHERE id = $1 AND entity_id = $2`, [session, ctx.entityId]);
    });
  }
  await inTenant(crowded, () => query(
    `INSERT INTO ai_drafts (tenant_id, entity_id, payload, ai_confidence, ai_reasoning, ai_model, created_at)
     SELECT tenant_id, entity_id, payload || jsonb_build_object('description', 'Draft ' || n), ai_confidence, ai_reasoning, ai_model,
            created_at + n * interval '1 second'
       FROM ai_drafts, generate_series(2, $2) n WHERE entity_id = $1`,
    [crowded.entityId, DRAFTS]
  ));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-699-home-'));
}, 180_000);

afterAll(async () => {
  fs.rmSync(home, { recursive: true, force: true });
  await drainAttestations(2000);
  await closeDatabase();
});

const LEAVES = ['entities', 'sessions', 'drafts', 'whoami', 'prompt-size', 'compact'] as const;

describe('what a leaf printed reaches a slow reader before the command ends well', () => {
  it('drafts --json: 5,000 drafts, in order, to a reader that takes 4 KiB and pauses', async () => {
    const r = await binary(['drafts', '--json'], { tenant: crowded.tenantId, reader: '(head -c 4096; sleep 3; cat)' });
    expect(r.out.length).toBeGreaterThan(1_000_000);
    const { count, total, truncated, rows } = envelope(r);
    expect({ count, total, truncated }).toEqual({ count: DRAFTS, total: DRAFTS, truncated: false });
    expect(rows.slice(1).map((d) => d.description)).toEqual(Array.from({ length: DRAFTS - 1 }, (_, i) => `Draft ${i + 2}`));
  }, 180_000);

  // Most of these print less than a pipe holds, so the pipe is full before the command starts: nothing it
  // prints can be handed over until the reader wakes up. JSON allows the spaces in front.
  it('each of the six, with the pipe already full', async () => {
    const all = await Promise.all(LEAVES.map((leaf) => binary([leaf, '--json'], {
      tenant: crowded.tenantId, before: `head -c 65536 /dev/zero | tr '\\0' ' '`, reader: '(sleep 25; cat)',
    })));
    const counts = Object.fromEntries(LEAVES.map((leaf, i) => {
      const { count, rows } = envelope(all[i]);
      expect(rows, leaf).toHaveLength(count);
      return [leaf, count];
    }));
    expect(counts).toMatchObject({ entities: 1, sessions: 1, drafts: DRAFTS, whoami: 0, compact: 1 });
    expect(counts['prompt-size']).toBeGreaterThan(8);
  }, 180_000);
});

describe('with an output option and no -e, a leaf reads the entity `draft list` reads', () => {
  const PINNED = [['draft', 'list', '--all'], ['drafts'], ['sessions'], ['compact'], ['prompt-size']];
  const inFirm = (argv: string[], env?: NodeJS.ProcessEnv): Promise<Ran> => binary(argv, { tenant: firm.tenantId, env });
  /** One after another: each is a whole process. */
  const each = async (env?: NodeJS.ProcessEnv): Promise<Ran[]> => {
    const ran: Ran[] = [];
    for (const argv of PINNED) ran.push(await inFirm([...argv, '--json'], env));
    return ran;
  };
  const idsOf = async (ctx: AgentContext) => (await query<{ draft: string; session: string }>(
    `SELECT d.id AS draft, s.id AS session FROM ai_drafts d JOIN ai_sessions s ON s.entity_id = d.entity_id WHERE d.entity_id = $1`,
    [ctx.entityId]
  )).rows[0];

  beforeAll(() => {
    fs.mkdirSync(path.join(home, '.mnemosine'), { recursive: true });
    fs.writeFileSync(path.join(home, '.mnemosine', 'state.json'), JSON.stringify({ entityId: a.entityId }));
  });

  it('with both active, the pinned one, and the one of MNEMOSINE_ENTITY before it', async () => {
    const pinned = await each();
    const named = await each({ MNEMOSINE_ENTITY: b.entityId });
    for (const [ctx, ran] of [[a, pinned], [b, named]] as const) {
      const { draft, session } = await idsOf(ctx);
      const [list, drafts, sessions, compact, prompt] = ran.map(envelope);
      expect(list.rows.map((r) => r.id)).toEqual([draft]);
      expect(drafts).toEqual(list);
      expect(sessions.rows.map((r) => r.id)).toEqual([session]);
      expect(compact.rows.map((r) => r.session_id)).toEqual([session]);
      expect(prompt).toEqual(envelope(await inFirm(['prompt-size', '--json', '-e', ctx.entityId])));
    }
    // `--format table` typed prints the text of the leaf about the same company.
    for (const [ctx, env] of [[a, undefined], [b, { MNEMOSINE_ENTITY: b.entityId }]] as const) {
      const { draft, session } = await idsOf(ctx);
      for (const [argv, id] of [[['drafts'], draft], [['sessions'], session], [['compact'], session]] as const) {
        expect(await inFirm([...argv, '--format', 'table'], env), argv[0]).toMatchObject({ code: 0, out: expect.stringContaining(id) as unknown });
      }
    }
    // With two companies and no option there is none to guess, as before.
    expect(await inFirm(['drafts'], { MNEMOSINE_ENTITY: b.entityId })).toMatchObject({ code: 1, out: '' });
    // The name of the entity is in the prompt, and theirs differ in length: the two measures cannot be the same.
    expect(named[4].out).not.toBe(pinned[4].out);
  }, 400_000);

  it('compact --session: a session that is not there is exit 3, and one that is not an id is a usage error', async () => {
    const other = (await idsOf(b)).session;
    for (const [id, code, key] of [
      ['00000000-0000-4000-8000-000000000000', 3, 'platform.compact.session_not_found'], [other, 3, 'platform.compact.session_not_found'],
      ['nope', 2, 'bank.parse.uuid_invalid'], ['', 2, 'bank.parse.uuid_invalid'],
    ] as const) {
      const r = await inFirm(['compact', '--session', id, '--json']);
      expect({ out: r.out, code: r.code }, r.err).toEqual({ out: '', code });
      expect(JSON.parse(lastLine(r.err))).toMatchObject({ exit_code: code, key });
    }
    const nowhere = await inFirm(['drafts', '--json', '-o', '']);
    expect({ out: nowhere.out, code: nowhere.code }).toEqual({ out: '', code: 2 });
    expect(JSON.parse(lastLine(nowhere.err))).toMatchObject({ key: 'cli.output.empty_destination' });
  }, 400_000);

  it('with the pinned one archived and only the other left, all refuse as `draft list` does', async () => {
    await query(`UPDATE legal_entities SET is_active = false WHERE id = $1 AND tenant_id = $2`, [a.entityId, a.tenantId]);
    const ran = await each();
    expect(JSON.parse(lastLine(ran[0].err))).toMatchObject({ exit_code: 3, key: 'cli.entity.pinned_unresolved' });
    for (const [i, r] of ran.entries()) {
      expect({ out: r.out, code: r.code, error: lastLine(r.err) }, PINNED[i].join(' ')).toEqual({ out: '', code: 3, error: lastLine(ran[0].err) });
    }
    for (const argv of PINNED.slice(1)) {
      for (const asked of [['--format', 'table'], ['-o', path.join(home, 'never-written.txt')]]) {
        const r = await inFirm([...argv, ...asked]);
        expect({ out: r.out, code: r.code, pin: r.err.includes(a.entityId) }, [...argv, ...asked].join(' ')).toEqual({ out: '', code: 3, pin: true });
      }
    }
    // With no option the text is the one of before, and so is the entity it is about.
    expect(await inFirm(['drafts'])).toMatchObject({ code: 0, out: expect.stringContaining((await idsOf(b)).draft) as unknown });
  }, 400_000);
});
