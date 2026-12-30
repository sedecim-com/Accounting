import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { MIGRATION_LOCK_NAME } from '../../src/database/migrate.js';
import { migratorArguments, putBackInForce } from '../../src/database/back-in-force.js';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { closeDatabase, getClient, query } from '../../src/database/connection.js';
import * as doctor from '../../src/ai/doctor-service.js';
import {
  checkMappingCoverageDetallada,
  importAccountMappings,
  setAccountMapping,
  updateAccount,
} from '../../src/services/accounting/account-service.js';
import { sembrarCatalogoAgrupadores } from '../../src/services/accounting/sat-agrupadores.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { getTrialBalance } from '../../src/services/reporting/report-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import { registerAccountCommand } from '../../src/cli/account-command.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { todayFor } from '../../src/services/policy/today.js';

// ============================================================
// MNE-001-1378 (#1428) · The installation loads the grouping codes of the SAT.
//
// The database of this run is a new installation: global-setup.ts ran
// `npm run migrate` over an empty one and nothing else. Every other spec gives
// the list back as it found it (apartarCatalogos), so it is still what that
// command left.
// ============================================================

let f: Fixture;

apartarCatalogos('sat_codigos_agrupadores');

const count = async (): Promise<number> =>
  Number((await query<{ n: string }>('SELECT count(*)::text AS n FROM sat_codigos_agrupadores')).rows[0].n);
const check = () => doctor.checkGroupingCodes(new Date('2026-12-24T18:00:00Z'));
/** The command doctor names, as a person runs it. */
const migrate = (): string => execFileSync('npx', ['tsx', 'src/database/migrate.ts'], { encoding: 'utf-8', env: process.env });

/** `mnemosine account ...` as a person runs it: what it printed, where, and the code it ended with. */
async function account(...argv: string[]): Promise<{ out: string; err: string; exitCode?: number }> {
  const r: { out: string; err: string; exitCode?: number } = { out: '', err: '' };
  const plain = Object.fromEntries(['dim', 'bold', 'cyan', 'red', 'green', 'yellow'].map((k) => [k, (x: string) => x])) as never;
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  const out = vi.spyOn(process.stdout, 'write').mockImplementation((c) => { r.out += String(c); return true; });
  const err = vi.spyOn(process.stderr, 'write').mockImplementation((c) => { r.err += String(c); return true; });
  try {
    const program = new Command('mnemosine').exitOverride();
    registerAccountCommand(program, {
      palette: plain,
      shutdown: (code: number) => { r.exitCode = code; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    });
    await program.parseAsync(['node', 'mnemosine', 'account', ...argv, '-e', f.entityId, '-t', f.tenantId, '-u', email]);
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
  return r;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1378 grouping codes');
});

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('MNE-001-1378 · a new installation', () => {
  it('ACCEPTANCE: holds the 1,080 codes when `npm run migrate` ends, and doctor says so', async () => {
    expect(await count()).toBe(1080);
    const c = await check();
    expect(c).toMatchObject({ id: 'sat-grouping-codes-loaded', level: 'ok' });
    expect(c.detail).toContain('the 1080 codes');
    expect(c.fix).toBeUndefined();
  });

  it('so a code that is not on the list is refused, and one that is there is taken', async () => {
    const opts = { fecha: '2026-12-24' };
    await expect(setAccountMapping(f.cuentas['1120'], 'sat-agrupador', '199.99', f.userId, opts)).rejects.toThrow(/199\.99/);
    await setAccountMapping(f.cuentas['1120'], 'sat-agrupador', '102.01', f.userId, opts);
  });
});

describe('MNE-001-1378 · a list that is there and does not match', () => {
  const DAY = '2026-12-24';
  const T = 'sat_codigos_agrupadores';
  const all = async () => (await query<Record<string, unknown>>(`SELECT t::text AS row FROM ${T} t`)).rows.map((r) => String(r.row));
  const taken = (code: string) => setAccountMapping(f.cuentas['1120'], 'sat-agrupador', code, f.userId, { fecha: DAY });
  /** Runs the command of the remedy as a person copies it, and says which rows of before are no longer as they were. */
  async function runRemedy(fix: string): Promise<string[]> {
    const before = await all();
    execFileSync('bash', ['-c', fix.slice(fix.indexOf('npm run --silent migrate -- '))], { encoding: 'utf-8', env: process.env, stdio: 'pipe' });
    const after = new Set(await all());
    return before.filter((row) => !after.has(row));
  }

  it('with only a code of another list in force, doctor says that codes are checked, which is what the validator does', async () => {
    await query(`DELETE FROM ${T}`);
    await query(`INSERT INTO ${T} (codigo, nombre, nivel, vigente_desde) VALUES ('999.99', 'Of nobody', 2, '2026-01-01')`);
    await expect(taken('102.01')).rejects.toThrow(/102\.01/);

    const c = await check();
    expect(c.level).toBe('warn');
    expect(c.detail).toContain('a valid one can be refused');
    expect(c.detail).not.toMatch(/without being checked|empty/);
    expect(c.detail).toContain('999.99');
    expect(c.fix).toBe('npm run migrate');

    // The remedy works, touches nothing of what was there, and doctor still says that the code is accepted.
    migrate();
    const fixed = await check();
    expect(fixed.level).toBe('ok');
    expect(fixed.detail).toContain('999.99');
    await taken('102.01');
  }, 60_000);

  it.each([
    ['one code', `codigo = '102.01'`, `vigente_hasta = '2026-06-30', nombre = 'Corrected by hand'`, 1],
    ['the whole list', 'true', `vigente_hasta = '2026-06-30'`, 1080],
    ['a row voided with an end before its start', `codigo = '102.01'`, `vigente_hasta = '2025-12-31'`, 1],
  ])('with %s ended, migrate adds nothing and the remedy doctor gives puts it back, with no row changed', async (_what, where, change, n) => {
    await query(`DELETE FROM ${T}`);
    await sembrarCatalogoAgrupadores();
    await query(`UPDATE ${T} SET ${change} WHERE ${where}`);
    expect(migrate()).toContain('1080 listed, 0 added now.');

    const c = await check();
    expect(c.level).toBe('warn');
    expect(c.detail).toContain(`${1080 - n} of the 1080 codes`);
    expect(c.detail).toContain('loaded with an end that leaves out one of those days');
    expect(c.fix).not.toMatch(/^npm run migrate/);

    expect(await runRemedy(c.fix as string)).toEqual([]);
    expect(await check()).toMatchObject({ level: 'ok' });
    await taken('102.01');
    expect(await count()).toBe(1080 + n);
    // Copied and run again it is refused, and adds nothing.
    await expect(runRemedy(c.fix as string)).rejects.toThrow(/Nothing was written/);
    expect(await count()).toBe(1080 + n);
  }, 60_000);

  it.each(['2026-01-01', '2026-01-14'])('a code in force from %s and ended in June is not put back by migrate: May has one row, December refuses it', async (since) => {
    await query(`DELETE FROM ${T}`);
    await sembrarCatalogoAgrupadores();
    await query(`UPDATE ${T} SET vigente_desde = $1, vigente_hasta = '2026-06-30' WHERE codigo = '102.01'`, [since]);
    const c = await check();
    expect(c.detail).toContain('loaded with an end that leaves out one of those days: 102.01 (2026-06-30)');
    expect(c.detail).not.toContain('not loaded');
    expect(migrate()).toContain('1080 listed, 0 added now.');
    const rows = await query(`SELECT 1 FROM ${T} WHERE codigo = '102.01' AND vigente_desde <= '2026-05-15' AND coalesce(vigente_hasta, 'infinity') >= '2026-05-15'`);
    expect(rows.rowCount).toBe(1);
    // The refusal does not say that the SAT does not list the code: it does.
    await expect(taken('102.01')).rejects.toThrow(/102\.01.*loaded in this installation and in force on 2026-12-24/);
  }, 60_000);

  it('the row the remedy adds ends where one that somebody wrote for later begins, and keeps the name that was corrected', async () => {
    await query(`DELETE FROM ${T}`);
    await sembrarCatalogoAgrupadores();
    await query(`UPDATE ${T} SET vigente_hasta = '2026-06-30', nombre = 'Corrected by hand' WHERE codigo = '102.01'`);
    await query(`INSERT INTO ${T} (codigo, nombre, nivel, vigente_desde) VALUES ('102.01', 'Of 2099', 2, '2099-01-01')`);
    expect(await runRemedy((await check()).fix as string)).toEqual([]);
    const rows = await query(
      `SELECT nombre AS name, vigente_desde::text AS since, vigente_hasta::text AS until FROM ${T} WHERE codigo = '102.01' ORDER BY vigente_desde`);
    expect(rows.rows).toEqual([
      { name: 'Corrected by hand', since: '2026-01-01', until: '2026-06-30' },
      { name: 'Corrected by hand', since: '2026-07-01', until: '2098-12-31' },
      { name: 'Of 2099', since: '2099-01-01', until: null },
    ]);
    // It ended and goes on in a row of its own, so there is nothing to say of it.
    expect(await check()).toMatchObject({ level: 'ok' });
  });
});

describe('MNE-001-1378 · one instant, two calendar days', () => {
  // In Mexico City it is 22:00 on the 29th; in Tokyo, 13:00 on the 30th.
  const INSTANT = '2026-12-30T04:00:00Z';
  const T = 'sat_codigos_agrupadores';
  const originalTz = process.env.TZ;
  const firms: Record<string, Fixture> = {};
  type Row = [since: string, until: string | null];

  beforeAll(async () => {
    for (const zone of ['America/Mexico_City', 'Asia/Tokyo']) {
      firms[zone] = await crearInquilino(`MNE-001-1378 ${zone}`);
      await query(
        `INSERT INTO policy_decisions
           (tenant_id, entity_id, key, category, question, impact, options, default_value,
            status, resolved_value, resolved_by, resolved_at, source)
         VALUES ($1, $2, 'zona_horaria', 'operativa', 'q', 'i', '[]'::jsonb, 'America/Mexico_City',
                 'resolved', $3, 'test', NOW(), 'test')`,
        [firms[zone].tenantId, firms[zone].entityId, zone]
      );
    }
  });
  afterEach(() => {
    vi.useRealTimers();
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  /** The clock of the machine at `instant`, in a process of zone `tz`. */
  function at(instant: string, tz: string): void {
    process.env.TZ = tz;
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(instant) });
  }
  /** The whole list, and 102.01 with the rows given. */
  async function given(rows: Row[]): Promise<void> {
    await query(`DELETE FROM ${T}`);
    await sembrarCatalogoAgrupadores();
    await query(`DELETE FROM ${T} WHERE codigo = '102.01'`);
    for (const [since, until] of rows) {
      await query(`INSERT INTO ${T} (codigo, nombre, nivel, vigente_desde, vigente_hasta) VALUES ('102.01', 'By hand', 2, $1, $2)`, [since, until]);
    }
  }
  const rowsNow = async (): Promise<Row[]> =>
    (await query<{ since: string; until: string | null }>(
      `SELECT vigente_desde::text AS since, vigente_hasta::text AS until FROM ${T} WHERE codigo = '102.01' ORDER BY 1`)).rows.map((r) => [r.since, r.until]);
  /** What `account map` answers each firm today, its own today. */
  async function mapped(): Promise<Record<string, string>> {
    const answers: Record<string, string> = {};
    for (const [zone, firm] of Object.entries(firms)) {
      answers[zone] = await setAccountMapping(firm.cuentas['1120'], 'sat-agrupador', '102.01', firm.userId)
        .then(() => 'taken', (e: Error) => /in force on (\S+?)\./.exec(e.message)?.[1] ?? e.message);
    }
    return answers;
  }
  const BOTH = { 'America/Mexico_City': 'taken', 'Asia/Tokyo': 'taken' };
  const now = () => doctor.checkGroupingCodes(new Date());
  /** `--back-in-force` as `doctor` prints it, with the clock of the case. */
  async function remedy(command: string): Promise<string> {
    const words = command.slice(command.indexOf(' -- ') + 4).split(' ');
    const client = await getClient();
    try {
      return await putBackInForce(client, migratorArguments(words) as NonNullable<ReturnType<typeof migratorArguments>>, { lockName: MIGRATION_LOCK_NAME });
    } finally {
      client.release();
    }
  }
  const ZONES = ['UTC', 'America/Mexico_City', 'Asia/Tokyo'];

  it('ACCEPTANCE: with a row that starts on the later day, the load covers the earlier one, `doctor` is content and both firms are served', async () => {
    for (const tz of ZONES) {
      at(INSTANT, tz);
      await given([['2026-12-30', null]]);
      expect(await mapped(), tz).toEqual({ ...BOTH, 'America/Mexico_City': '2026-12-29' });
      expect(await now(), tz).toMatchObject({ level: 'warn', fix: 'npm run migrate' });

      expect((await sembrarCatalogoAgrupadores()).insertados, tz).toBe(1);
      expect(await rowsNow()).toEqual([['2026-01-01', '2026-12-29'], ['2026-12-30', null]]);
      const c = await now();
      expect(c, tz).toMatchObject({ level: 'ok' });
      expect(c.detail).toContain('2026-12-29 to 2026-12-30');
      expect(await mapped(), tz).toEqual(BOTH);
      expect((await sembrarCatalogoAgrupadores()).insertados, tz).toBe(0);
    }
  }, 60_000);

  it('ACCEPTANCE: with a voided row that starts on the earlier day, no remedy is offered or accepted until that day is over everywhere', async () => {
    for (const tz of ZONES) {
      at(INSTANT, tz);
      await given([['2026-12-29', '2026-12-28']]);
      expect((await sembrarCatalogoAgrupadores()).insertados, tz).toBe(0);
      const c = await now();
      expect(c.level).toBe('warn');
      expect(c.fix, tz).toMatch(/^the last row of 1 code starts on the day shown and is voided.*: 102\.01 \(2026-12-29\)\. Run `doctor` again once that day is over in every time zone/);
      const { rows: [{ id }] } = await query<{ id: string }>("SELECT current_database() || '@' || system_identifier AS id FROM pg_control_system()");
      const early = `npm run --silent migrate -- --back-in-force 102.01=2026-12-30/.. --database=${id}`;
      await expect(remedy(early), tz).rejects.toThrow(/Nothing was written[^]*102\.01: its last row starts on 2026-12-29 and is voided/);
      expect(await mapped(), tz).toEqual({ 'America/Mexico_City': '2026-12-29', 'Asia/Tokyo': '2026-12-30' });

      // Noon UTC of the 30th: the 29th is over at UTC-12 too, and what doctor gives serves both firms.
      at('2026-12-30T12:00:00Z', tz);
      expect((await now()).fix, tz).toContain(early);
      expect(await remedy(early)).toContain('102.01: 2026-12-30 – …');
      expect(await now(), tz).toMatchObject({ level: 'ok' });
      expect(await mapped(), tz).toEqual(BOTH);
    }
  }, 60_000);

  it.each<[string, Row[], string, string, Record<string, string>]>([
    ['that ends on the earlier day', [['2026-01-01', '2026-12-29']], '2026-12-30/..', '2026-12-29', { ...BOTH, 'Asia/Tokyo': '2026-12-30' }],
    ['with a gap on the earlier day', [['2026-01-01', '2026-12-28'], ['2026-12-30', null]], '2026-12-29/2026-12-29', '2026-12-28', { ...BOTH, 'America/Mexico_City': '2026-12-29' }],
    ['with a gap on the later day', [['2026-01-01', '2026-12-29'], ['2026-12-31', null]], '2026-12-30/2026-12-30', '2026-12-29', { ...BOTH, 'Asia/Tokyo': '2026-12-30' }],
  ])('a code %s is not said to be in force to the firm that is refused it, and the remedy serves both', async (_what, rows, days, until, refused) => {
    for (const tz of ZONES) {
      at(INSTANT, tz);
      await given(rows);
      expect(await mapped(), tz).toEqual(refused);
      expect((await sembrarCatalogoAgrupadores()).insertados, tz).toBe(0);
      const c = await now();
      expect(c.level, tz).toBe('warn');
      expect(c.detail).toContain(`1 is loaded with an end that leaves out one of those days: 102.01 (${until})`);
      expect(c.fix).toContain(` --back-in-force 102.01=${days} --database=`);
      const said = await remedy((c.fix as string).slice((c.fix as string).indexOf('npm run')));
      expect(said).not.toContain('no row covers');
      expect(await now(), tz).toMatchObject({ level: 'ok' });
      expect(await mapped(), tz).toEqual(BOTH);
    }
  }, 60_000);
});

describe('MNE-001-1378 · an installation that already exists', () => {
  it.each([
    ['empty', 'DELETE FROM sat_codigos_agrupadores', 0],
    ['short', `DELETE FROM sat_codigos_agrupadores WHERE codigo LIKE '8%'`, undefined],
  ])('ACCEPTANCE: with the list %s, doctor names the command, and the command loads it', async (_how, damage, left) => {
    await sembrarCatalogoAgrupadores();
    await query(damage);
    if (left !== undefined) expect(await count()).toBe(left);

    const before = await check();
    expect(before.level).toBe('warn');
    expect(before.fix).toBe('npm run migrate');

    expect(migrate()).toContain('1080');
    expect(await count()).toBe(1080);
    expect(await check()).toMatchObject({ level: 'ok' });
  });

  it('a code stored before that is not on the list stays on its account, and stops nothing else', async () => {
    const account = f.cuentas['1140'];
    await query('DELETE FROM sat_codigos_agrupadores');
    await setAccountMapping(account, 'sat-agrupador', '199.99', f.userId, { fecha: '2026-12-24' });
    await sembrarCatalogoAgrupadores();
    const stored = async () =>
      (await query<{ v: string | null }>('SELECT codigo_agrupador_sat AS v FROM accounts WHERE id = $1', [account])).rows[0].v;
    expect(await stored()).toBe('199.99');

    // The account is read, edited and posted to.
    await updateAccount(f.entityId, account, { name: 'Clientes nacionales' }, f.userId);
    await createJournalEntry(
      f.entityId, fechaEnPeriodo(2, 10), JournalEntryType.STANDARD, 'Sale on credit',
      [
        { account_id: account, debit_amount: '100.0000', credit_amount: null, description: 'sale' },
        { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '100.0000', description: 'sale' },
      ],
      f.userId, { autoPost: true }
    );
    const balance = await getTrialBalance(f.entityId, { fiscalPeriodId: f.periodos[2] });
    expect(balance.rows.find((r) => r.account_id === account)?.account_name).toBe('Clientes nacionales');
    await checkMappingCoverageDetallada(f.entityId, 'sat-agrupador', { tenantId: f.tenantId });

    // In a file, its row is refused and the others are applied; it keeps what it had.
    const rows = await importAccountMappings(
      f.entityId, 'sat-agrupador', [{ code: '1140', value: '199.99' }, { code: '4100', value: '401.01' }], f.userId, { fecha: '2026-12-24' }
    );
    expect(rows.map((r) => r.resultado)).toEqual(['fuera_de_catalogo', 'aplicado']);
    expect(await stored()).toBe('199.99');
    await setAccountMapping(account, 'sat-agrupador', '105.01', f.userId, { fecha: '2026-12-24' });
    expect(await stored()).toBe('105.01');
  });

  it('ACCEPTANCE: `account map import` names every row it refuses, the first time and on the replay, and its result does not read as a success', async () => {
    // One refused code is on the SAT's list and is missing here; the other is foreign to it (199.99).
    await sembrarCatalogoAgrupadores();
    await query("DELETE FROM sat_codigos_agrupadores WHERE codigo = '102.02'");
    const codeOf = async (code: string) =>
      (await query<{ v: string | null }>('SELECT codigo_agrupador_sat AS v FROM accounts WHERE id = $1', [f.cuentas[code]])).rows[0].v;
    const before = { 1140: await codeOf('1140'), 1120: await codeOf('1120') };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-1378-'));
    const file = path.join(dir, 'codes.csv');
    fs.writeFileSync(file, '1140,199.99\n4100,401.01\n1120,102.02\n');
    const today = await todayFor({ tenantId: f.tenantId, entityId: f.entityId });
    const refusedEn = (acct: string, code: string) =>
      `  · ${acct}: this row was not applied. The grouping code "${code}" is not in the c_CodAgrup catalog loaded in this installation and in force on ${today}.`;
    const why = '2 rows refused: the grouping catalog in force in this installation did not admit the code';
    const summary = `1/3 mappings applied (sat-agrupador); ${why}`;

    try {
      // The rehearsal says it before anything is written.
      const rehearsal = await account('map', 'import', file, '--scheme', 'sat-agrupador', '--dry-run');
      expect(rehearsal.out).toContain(`! 1/3 mappings applicable (sat-agrupador); ${why}`);
      expect(rehearsal.out).not.toContain('✔');
      expect(rehearsal.err).toContain(refusedEn('1140', '199.99'));
      expect(rehearsal.err).toContain(refusedEn('1120', '102.02'));

      const first = await account('map', 'import', file, '--scheme', 'sat-agrupador', '--idempotency-key', 'mne-1378-refused');
      expect(first.out).toContain(`! ${summary}`);
      expect(first.out).not.toContain('✔');
      expect(first.err).toContain(refusedEn('1140', '199.99'));
      expect(first.err).toContain(refusedEn('1120', '102.02'));
      // The code the command ends with is the one it already gives for a row it does not apply: 0.
      expect(first.exitCode).toBe(0);
      // The good row went in, and each refused account keeps what it had.
      expect(await codeOf('4100')).toBe('401.01');
      expect({ 1140: await codeOf('1140'), 1120: await codeOf('1120') }).toEqual(before);

      // The same key and file answer the first result, and the rows are named again, in the language of who reads now.
      setLanguage('es');
      const replay = await account('map', 'import', file, '--scheme', 'sat-agrupador', '--idempotency-key', 'mne-1378-refused');
      expect(replay.out).toContain('! 1/3 mapeos aplicados (sat-agrupador); 2 filas rechazadas: el catálogo de agrupadores vigente en esta instalación no admitió el código [repetido: resultado de la primera corrida]');
      expect(replay.err).toContain(
        `  · 1140: esta fila no se aplicó. El código agrupador "199.99" no está en el catálogo c_CodAgrup cargado en esta instalación y vigente al ${today}.`);
      expect(replay.err).toContain(
        `  · 1120: esta fila no se aplicó. El código agrupador "102.02" no está en el catálogo c_CodAgrup cargado en esta instalación y vigente al ${today}.`);
      expect(replay.exitCode).toBe(0);
      // Nothing printed says that the SAT does not list 102.02: it does.
      for (const r of [rehearsal, first, replay]) expect(r.out + r.err).not.toMatch(/SAT's list|lista del SAT|SAT revis/);
    } finally {
      resetLanguage();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it.each([
    ['refused and then valid', '1130,199.99\n1130,118.01\n', '118.01'],
    ['valid and then refused', '1130,118.01\n1130,199.99\n', '118.01'],
  ])('a file that repeats an account, %s: the notice speaks of the row, and a replay writes nothing', async (how, content, final) => {
    await sembrarCatalogoAgrupadores();
    const id = f.cuentas['1130'];
    const stored = async () =>
      (await query<{ v: string | null }>('SELECT codigo_agrupador_sat AS v FROM accounts WHERE id = $1', [id])).rows[0].v;
    /** The whole row, with its date of change. */
    const row = async () => (await query('SELECT a::text AS account FROM accounts a WHERE id = $1', [id])).rows;
    await setAccountMapping(id, 'sat-agrupador', '102.02', f.userId, { fecha: '2026-12-24' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-1378-'));
    const file = path.join(dir, 'codes.csv');
    fs.writeFileSync(file, content);
    const key = `mne-1378-${how.replaceAll(' ', '-')}`;
    const run = () => account('map', 'import', file, '--scheme', 'sat-agrupador', '--idempotency-key', key);
    const says = (r: { out: string; err: string }) => {
      expect(r.out).toContain('! 1/2 mappings applied (sat-agrupador); 1 row refused');
      expect(r.err).toContain('  · 1130: this row was not applied. The grouping code "199.99"');
      expect(r.err).not.toMatch(/keeps/);
    };
    try {
      says(await run());
      expect(await stored()).toBe(final);

      // Changed by hand since: the replay says the same of the row, and writes nothing.
      await setAccountMapping(id, 'sat-agrupador', '105.01', f.userId, { fecha: '2026-12-24' });
      const before = await row();
      const replay = await run();
      says(replay);
      expect(replay.out).toContain('[repeated: the result of the first run]');
      expect(await stored()).toBe('105.01');
      expect(await row()).toEqual(before);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
