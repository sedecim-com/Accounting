import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Command } from 'commander';

import { query, closeDatabase, withTenant } from '../../src/database/connection.js';
import { archiveEntity, restoreEntity } from '../../src/services/entity/entity-service.js';
import { registerEntityCommand } from '../../src/cli/entity-command.js';
import { useEntity, readState } from '../../src/cli/kernel/index.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-639 · ARCHIVING A COMPANY AND PUTTING IT BACK
//
// Both acts write one row of `legal_entities`, bound to the tenant and to the
// state they start from, and leave an audit row with who and when. Another
// tenant's company answers not-found. A second archive, and a restore of an
// active company, are refused and write nothing.
// ============================================================

type Firm = Fixture & { label: string };

let f: Firm;
let other: Firm;
let home: string;

const firm = async (kind: string): Promise<Firm> => {
  const label = `MNE-639 ${kind} ${randomUUID().slice(0, 8)}`;
  return { ...(await crearInquilino(label)), label };
};

// audit_log is append-only, so each case has firms of its own.
beforeEach(async () => {
  f = await firm('firm');
  other = await firm('another firm');
}, 120_000);

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne639-'));
});

afterAll(async () => {
  fs.rmSync(home, { recursive: true, force: true });
  await closeDatabase();
});

const by = (x: Firm, reason?: string) => ({ userId: x.userId, tenantId: x.tenantId, reason });

const active = async (id: string): Promise<boolean> =>
  (await query<{ is_active: boolean }>('SELECT is_active FROM legal_entities WHERE id = $1', [id])).rows[0].is_active;

async function audit(id: string): Promise<Array<Record<string, unknown>>> {
  const r = await query<Record<string, unknown>>(
    `SELECT tenant_id, legal_entity_id, user_id, action, old_values, new_values, reason,
            timestamp > NOW() - interval '1 minute' AS now
       FROM audit_log WHERE entity_type = 'legal_entities' AND entity_id = $1 ORDER BY timestamp`,
    [id]
  );
  return r.rows;
}

const step = (x: Firm, from: boolean, reason: string | null) => ({
  tenant_id: x.tenantId, legal_entity_id: x.entityId, user_id: x.userId, action: 'update',
  old_values: { is_active: from }, new_values: { is_active: !from }, reason, now: true,
});

describe('the service', () => {
  it('archives and restores, each with its own audit row', async () => {
    const name = await archiveEntity(f.entityId, f.tenantId, by(f, 'Engagement ended'));
    expect(name).toEqual({ name: f.label });
    expect(await active(f.entityId)).toBe(false);
    await restoreEntity(f.entityId, f.tenantId, by(f, 'Engagement resumed'));
    expect(await active(f.entityId)).toBe(true);
    expect(await audit(f.entityId)).toEqual([step(f, true, 'Engagement ended'), step(f, false, 'Engagement resumed')]);
  });

  it('answers not-found for a company of another tenant, and writes nothing', async () => {
    await expect(archiveEntity(other.entityId, f.tenantId, by(f))).rejects.toMatchObject({ statusCode: 404 });
    expect(await active(other.entityId)).toBe(true);
    await query('UPDATE legal_entities SET is_active = false WHERE id = $1', [other.entityId]);
    await expect(restoreEntity(other.entityId, f.tenantId, by(f))).rejects.toMatchObject({ statusCode: 404 });
    expect(await active(other.entityId)).toBe(false);
    expect(await audit(other.entityId)).toEqual([]);
  });

  it('refuses a second archive and a restore of an active company, and audits neither', async () => {
    await expect(restoreEntity(f.entityId, f.tenantId, by(f))).rejects.toMatchObject({
      statusCode: 409, messageKey: { key: 'entity.restore.already_active' },
    });
    expect(await audit(f.entityId)).toEqual([]);
    await archiveEntity(f.entityId, f.tenantId, by(f));
    await expect(archiveEntity(f.entityId, f.tenantId, by(f))).rejects.toMatchObject({
      statusCode: 409, messageKey: { key: 'entity.archive.already_archived' },
    });
    expect(await audit(f.entityId)).toHaveLength(1);
  });

  it('two archives at once: one is done, one is refused, one audit row', async () => {
    const done = await Promise.allSettled([1, 2].map(() => archiveEntity(f.entityId, f.tenantId, by(f))));
    expect(done.map((d) => d.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await audit(f.entityId)).toHaveLength(1);
  });
});

describe('the commands', () => {
  async function run(...argv: string[]): Promise<{ out: string; error: unknown }> {
    const program = new Command('mnemosine').exitOverride();
    let error: unknown;
    let out = '';
    const plain = (s: string) => s;
    const palette = new Proxy({}, { get: () => plain }) as never;
    registerEntityCommand(program, { palette, home, shutdown: () => undefined, reportError: (e) => { error = e; } });
    const stdout = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((s: string) => { out += s; return true; }) as never;
    try {
      await withTenant(f.tenantId, () => program.parseAsync(['entity', ...argv], { from: 'user' }));
    } finally {
      process.stdout.write = stdout;
    }
    return { out, error };
  }

  it('archive takes the pin away and names who; restore finds the archived company and brings it back', async () => {
    await withTenant(f.tenantId, () => useEntity(f.entityId, home));
    expect((await run('archive', f.entityId, '--reason', 'Engagement ended')).error).toBeUndefined();
    expect(await active(f.entityId)).toBe(false);
    expect(readState(home).entityId).toBeUndefined();

    const back = await run('restore', f.label, '--reason', 'Engagement resumed');
    expect(back.error).toBeUndefined();
    expect(back.out).toContain(f.label);
    expect(await active(f.entityId)).toBe(true);
    expect(await audit(f.entityId)).toEqual([step(f, true, 'Engagement ended'), step(f, false, 'Engagement resumed')]);
  });

  it('restore answers not-found for an active company, an unknown one and one of another tenant', async () => {
    await query('UPDATE legal_entities SET is_active = false WHERE id = $1', [other.entityId]);
    for (const ref of [f.entityId, f.label, randomUUID(), other.entityId, other.label]) {
      expect((await run('restore', ref)).error, ref).toMatchObject({ statusCode: 404 });
    }
    expect(await active(other.entityId)).toBe(false);
    expect([...(await audit(f.entityId)), ...(await audit(other.entityId))]).toEqual([]);
  });
});
