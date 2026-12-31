import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { registerEntityCommand } from '../../src/cli/entity-command.js';
import { IdentidadSection } from '../../src/cli/init/s1-identity.js';
import type { SectionContext } from '../../src/cli/init/section.js';
import { listClosablePeriods } from '../../src/ai/close-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import { query, closeDatabase, currentTenant, enterTenant, withTenant, withTransaction } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { createFiscalYear, ensureFiscalYear } from '../../src/services/accounting/fiscal-calendar-service.js';
import { ensurePriorYear } from '../../src/services/accounting/opening-prior-year.js';
import { explainCloseCheck } from '../../src/services/accounting/close-explain.js';
import { getPeriodCloseStatus, softClosePeriod } from '../../src/services/accounting/period-close.js';
import { createEntity } from '../../src/services/entity/entity-service.js';
import { setEntityIncorporationDate } from '../../src/services/entity/incorporation-date.js';

// ============================================================
// MNE-001-348 (#1444), against Postgres: what the first fiscal year of a
// company and the day it was incorporated do to each other when two people
// decide them at once, and what a refusal leaves behind. The turns are set
// with a transaction that holds the row of the entity while the others queue.
// Names, tax ids and dates are invented.
// ============================================================

const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };
/** A day after the years are over: every period is born open. */
const AFTER = new Date('2028-02-01T12:00:00Z');
const DAY = '2026-05-15';

let f: Fixture;
let home: string;
let serial = 0;

const company = async (incorporatedOn?: string): Promise<string> =>
  (await createEntity({
    name: `Sintetica por turnos ${++serial} SA`, taxId: `STU2605${String(10 + serial)}QK8`, country: 'MX',
    tenantId: f.tenantId, createdBy: f.userId, incorporatedOn,
  })).entityId;

const setDay = (entityId: string) => setEntityIncorporationDate(entityId, f.tenantId, DAY, { userId: f.userId, tenantId: f.tenantId });

/** The company as stored: its day, its postal code, its zone, its language, and how many rows its trail has. */
const stored = async (entityId: string) =>
  (await query<{ day: string | null; cp: string | null; zone: string; language: string | null; audited: number }>(
    `SELECT incorporated_on::text AS day, tax_postal_code AS cp, minimum_wage_zone AS zone, language,
            (SELECT count(*)::int FROM audit_log a
              WHERE a.entity_id = le.id AND a.entity_type = 'legal_entities' AND a.action = 'update') AS audited
       FROM legal_entities le WHERE id = $1 AND tenant_id = $2`,
    [entityId, f.tenantId]
  )).rows[0];

const firstDays = async (entityId: string): Promise<string[]> =>
  (await query<{ d: string }>('SELECT start_date::text AS d FROM fiscal_periods WHERE entity_id = $1 ORDER BY start_date, period_number', [entityId]))
    .rows.map((r) => r.d);

/** Until `n` transactions of this database wait for a lock. */
const waiting = async (n: number): Promise<void> => {
  for (let i = 0; i < 200; i++) {
    const { rows } = await query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    if (rows[0].n >= n) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`fewer than ${n} wait`);
};

/** Starts each act while the row of the entity is held, one behind the other, and lets them go in that order. */
async function inTurn<T>(entityId: string, ...acts: Array<() => Promise<T>>): Promise<PromiseSettledResult<T>[]> {
  const running: Promise<T>[] = [];
  await withTransaction(async (holder) => {
    await holder.query('SELECT 1 FROM legal_entities WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [entityId, f.tenantId]);
    for (const act of acts) {
      const work = act();
      work.catch(() => undefined);
      running.push(work);
      await waiting(running.length);
    }
  });
  return Promise.allSettled(running);
}

async function edit(entityId: string, ...flags: string[]): Promise<{ exitCode?: number; err: string }> {
  const r: { exitCode?: number; err: string } = { err: '' };
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const p = new Command('mnemosine');
    registerEntityCommand(p, {
      palette: plain as never,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
      home,
    });
    await p.parseAsync(['node', 'mnemosine', 'entity', 'edit', entityId, ...flags, '-t', f.tenantId]);
  } finally {
    process.stdout.write = write;
  }
  enterTenant(f.tenantId);
  return r;
}

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne348-turns-'));
  f = await crearInquilino('MNE-348 in turn');
  enterTenant(f.tenantId);
}, 180_000);

afterAll(async () => {
  fs.rmSync(home, { recursive: true, force: true });
  await closeDatabase();
});

describe('a year and the day of incorporation, decided at once', () => {
  it('the day first: the year waits for it and starts on it', async () => {
    const id = await company();
    const [day, year] = await inTurn<unknown>(id, () => setDay(id), () => createFiscalYear(id, 2026, AFTER));
    expect(day).toMatchObject({ status: 'fulfilled', value: { incorporated_on: DAY, changed: true } });
    expect(year).toMatchObject({ status: 'fulfilled', value: { created: true, periods: 9, calendar: { start: DAY, months: 8 } } });
    expect((await firstDays(id))[0]).toBe(DAY);
  }, 60_000);

  it('the year first: the day waits for it and is refused, naming the year', async () => {
    const id = await company();
    const [year, day] = await inTurn<unknown>(id, () => createFiscalYear(id, 2026, AFTER), () => setDay(id));
    expect(year).toMatchObject({ status: 'fulfilled', value: { created: true, periods: 13 } });
    expect(day).toMatchObject({ status: 'rejected', reason: { statusCode: 409, messageKey: { key: 'platform.entity.edit.incorporation_year_kept' } } });
    expect(await stored(id)).toMatchObject({ day: null, audited: 0 });
    expect(await firstDays(id)).toHaveLength(13);
  }, 60_000);

  it('the day given in a transaction still open is waited for, and one rolled back is not', async () => {
    const id = await company();
    let year: Promise<unknown> | undefined;
    await withTransaction(async (client) => {
      await client.query('UPDATE legal_entities SET incorporated_on = $3::date WHERE id = $1 AND tenant_id = $2', [id, f.tenantId, DAY]);
      year = createFiscalYear(id, 2026, AFTER);
      year.catch(() => undefined);
      await waiting(1);
      throw new Error('rolled back');
    }).catch((e: Error) => expect(e.message).toBe('rolled back'));
    expect(await year).toMatchObject({ created: true, periods: 13 });
  }, 60_000);

  it('two creations of the same year: one creates it, the other finds it', async () => {
    const id = await company();
    const both = await inTurn(id, () => ensureFiscalYear(id, 2026, AFTER), () => ensureFiscalYear(id, 2026, AFTER));
    expect(both).toMatchObject([
      { status: 'fulfilled', value: { created: true, periods: 13 } }, { status: 'fulfilled', value: { created: false, periods: 13 } },
    ]);
    const loads = await inTurn(id, () => ensurePriorYear(id, 2025, f.userId), () => ensurePriorYear(id, 2025, f.userId));
    expect(loads.map((l) => l.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await firstDays(id)).toHaveLength(26);
  }, 60_000);

  it('a close that holds the last period still writes entries of the entity while the next year waits for it', async () => {
    const id = await company();
    await createFiscalYear(id, 2026, AFTER);
    let year: Promise<unknown> | undefined;
    await withTransaction(async (close) => {
      await close.query(`SELECT 1 FROM fiscal_periods WHERE entity_id = $1 AND period_number = 13 FOR UPDATE`, [id]);
      year = createFiscalYear(id, 2027, AFTER);
      year.catch(() => undefined);
      await waiting(1);
      // What the foreign key of every entry takes on the entity. A stronger lock of the year would be a deadlock.
      await close.query('SELECT 1 FROM legal_entities WHERE id = $1 AND tenant_id = $2 FOR KEY SHARE', [id, f.tenantId]);
    });
    expect(await year).toMatchObject({ created: true, periods: 13 });
  }, 60_000);
});

describe('entity edit writes all it was given, or nothing', () => {
  it('a year created between its first look and its writes never leaves half of it', async () => {
    const id = await company();
    const [edited] = await inTurn<unknown>(
      id, () => edit(id, '--tax-postal-code', '64000', '--incorporated-on', DAY), () => createFiscalYear(id, 2026, AFTER)
    );
    expect(edited).toMatchObject({ status: 'fulfilled', value: { exitCode: 0, err: '' } });
    expect(await stored(id)).toMatchObject({ day: DAY, cp: '64000', audited: 2 });
    expect((await firstDays(id))[0]).toBe(DAY);
  }, 60_000);

  it('the year first: the edit is refused, and neither its postal code nor a row of its trail is left', async () => {
    const id = await company();
    const [, edited] = await inTurn<unknown>(
      id, () => createFiscalYear(id, 2026, AFTER), () => edit(id, '--tax-postal-code', '64000', '--incorporated-on', DAY)
    );
    expect(edited).toMatchObject({ status: 'fulfilled', value: { err: expect.stringContaining('does not fit fiscal year 2026') } });
    expect((edited as PromiseFulfilledResult<{ exitCode?: number }>).value.exitCode).not.toBe(0);
    expect(await stored(id)).toMatchObject({ day: null, cp: null, audited: 0 });
  }, 60_000);

  it('a failure of its last write undoes the ones before it, with their rows', async () => {
    const id = await company();
    const before = await stored(id);
    await query(`CREATE FUNCTION mne348_no_language() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no language today'; END $$`);
    try {
      await query(`CREATE TRIGGER mne348_no_language BEFORE UPDATE OF language ON legal_entities
                     FOR EACH ROW WHEN (NEW.id = '${id}') EXECUTE FUNCTION mne348_no_language()`);
      const r = await edit(
        id, '--tax-postal-code', '64000', '--minimum-wage-zone', 'northern_border', '--border-region', 'northern',
        '--border-region-from', '2026-06-01', '--border-region-evidence', 'synthetic', '--incorporated-on', DAY, '--language', 'en'
      );
      expect(r.exitCode).not.toBe(0);
      expect(r.err).toContain('no language today');
    } finally {
      await query('DROP FUNCTION mne348_no_language() CASCADE');
    }
    expect(await stored(id)).toEqual(before);
    expect((await query('SELECT 1 FROM legal_entities WHERE id = $1 AND border_region IS NOT NULL', [id])).rows).toEqual([]);
  }, 60_000);
});

describe('a company incorporated on the last day of its year', () => {
  it('its period 13 does not close while December, which starts the same day, is open', async () => {
    const id = await company('2026-12-31');
    await createFiscalYear(id, 2026, AFTER);
    const { rows } = await query<{ n: number; id: string }>('SELECT period_number AS n, id FROM fiscal_periods WHERE entity_id = $1', [id]);
    const [december, thirteen] = [12, 13].map((n) => rows.find((r) => r.n === n)!.id);
    const box = async () => (await getPeriodCloseStatus(thirteen, id)).checklist.find((c) => c.codigo === 'previous-period-closed');

    expect(await box()).toMatchObject({ is_complete: false, severity: 'blocking' });
    await expect(softClosePeriod(thirteen, id, f.userId)).rejects.toMatchObject({
      code: 'CANNOT_CLOSE_PERIOD', message: expect.stringContaining('December 2026'),
    });
    expect((await explainCloseCheck(id, thirteen, 'previous-period-closed')).renglones).toMatchObject([{ period_name: 'December 2026' }]);

    // December does not wait for 13, and comes first where the oldest is chosen.
    await query(`UPDATE fiscal_periods SET updated_at = NOW() WHERE id = $1 AND entity_id = $2`, [december, id]);
    expect((await listClosablePeriods({ entityId: id, tenantId: f.tenantId } as AgentContext)).map((p) => p.period_number)).toEqual([12, 13]);
    expect((await softClosePeriod(december, id, f.userId)).status).toBe('soft_close');
    expect(await box()).toMatchObject({ is_complete: true });
    expect((await softClosePeriod(thirteen, id, f.userId)).status).toBe('soft_close');
  }, 60_000);
});

describe('init, given a day after the year it creates', () => {
  it('asks again, and with no other answer leaves no entity, no tenant and no selection', async () => {
    const next = `${new Date().getFullYear() + 1}-01-01`;
    const taxId = 'SIF270101QK8';
    const wizardHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mne348-init-'));
    const pinned = process.env.MNEMOSINE_TENANT;
    delete process.env.MNEMOSINE_TENANT;
    const lines: string[] = [];
    const answers = [next];
    const ctx: SectionContext = {
      rl: null, flags: { entity: 'Sintetica del Futuro SA', country: 'MX', rfc: taxId },
      print: (l = '') => void lines.push(l),
      askText: async () => {
        const answer = answers.shift();
        if (answer === undefined) throw new Error('the person left');
        return answer;
      },
      askSecret: async () => null,
      confirm: async () => true,
    };
    try {
      await expect(new IdentidadSection({ cwd: wizardHome, home: wizardHome }).configure(ctx)).rejects.toThrow('the person left');
      expect(lines.join('\n')).toContain(`before the company was incorporated on ${next}`);
      expect((await query('SELECT 1 FROM legal_entities WHERE tax_id = $1', [taxId])).rows).toEqual([]);
      expect(process.env.MNEMOSINE_TENANT).toBeUndefined();
      expect(fs.readdirSync(wizardHome)).toEqual([]);
    } finally {
      if (pinned === undefined) delete process.env.MNEMOSINE_TENANT;
      else process.env.MNEMOSINE_TENANT = pinned;
      fs.rmSync(wizardHome, { recursive: true, force: true });
      enterTenant(f.tenantId);
    }
  }, 60_000);
});

describe('init --yes over a company already there, incorporated next year', () => {
  it('is refused, and neither the .env nor the tenant in force changes', async () => {
    const own = await crearInquilino('MNE-348 not yet');
    await query('UPDATE legal_entities SET is_active = false WHERE tenant_id = $1', [own.tenantId]);
    const next = `${new Date().getFullYear() + 1}-01-01`;
    const { entityId } = await createEntity({
      name: 'Sintetica por nacer SA', taxId: 'SPN270101QK8', country: 'MX', tenantId: own.tenantId, createdBy: own.userId, incorporatedOn: next,
    });
    const wizardHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mne348-yes-'));
    const pinned = process.env.MNEMOSINE_TENANT;
    process.env.MNEMOSINE_TENANT = own.tenantId;
    const ctx: SectionContext = {
      rl: null, flags: { yes: true }, print: () => undefined, askText: async () => null, askSecret: async () => null,
      confirm: async (_q, byDefault = true) => byDefault,
    };
    try {
      const wizard = new IdentidadSection({ cwd: wizardHome, home: wizardHome });
      await expect(withTenant(own.tenantId, () => wizard.configure(ctx))).rejects.toMatchObject({ code: 'FISCAL_YEAR_BEFORE_INCORPORATION' });
      expect(currentTenant()).toBe(f.tenantId);
      expect(fs.readdirSync(wizardHome)).toEqual([]);
      expect(await firstDays(entityId)).toEqual([]);
    } finally {
      if (pinned === undefined) delete process.env.MNEMOSINE_TENANT;
      else process.env.MNEMOSINE_TENANT = pinned;
      fs.rmSync(wizardHome, { recursive: true, force: true });
      enterTenant(f.tenantId);
    }
  }, 60_000);
});

describe('a year asked for the entity of another firm', () => {
  it('is not found, with the year there or not, and waits for no lock of that row', async () => {
    const id = await company();
    await createFiscalYear(id, 2026, AFTER);
    const other = await crearInquilino('MNE-348 another firm');
    // Whoever holds the row would stop a lock on it: the refusal must come while it is held.
    await withTransaction(async (holder) => {
      await holder.query('SELECT 1 FROM legal_entities WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [id, f.tenantId]);
      for (const year of [2026, 2027]) {
        const answer = withTenant(other.tenantId, () => ensureFiscalYear(id, year, AFTER));
        const late = new Promise((_, no) => setTimeout(() => no(new Error('it waited for the lock')), 10_000));
        await expect(Promise.race([answer, late]), String(year)).rejects.toMatchObject({
          statusCode: 404, messageKey: { key: 'error.RESOURCE_NOT_FOUND.period.other_tenant' },
        });
      }
    });
    expect(await firstDays(id)).toHaveLength(13);
  }, 60_000);
});
