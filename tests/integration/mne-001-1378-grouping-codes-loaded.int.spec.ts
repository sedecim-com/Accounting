import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { closeDatabase, query } from '../../src/database/connection.js';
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
const check = () => doctor.checkGroupingCodes('2026-12-24');
/** The command doctor names, as a person runs it. */
const migrate = (): string => execFileSync('npx', ['tsx', 'src/database/migrate.ts'], { encoding: 'utf-8', env: process.env });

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
});
