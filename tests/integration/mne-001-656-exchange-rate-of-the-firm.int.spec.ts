import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type pg from 'pg';
import { apartarCatalogos, clientePropio } from './helpers/catalogos-globales.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { asTheApp, poolAsTheApp } from './helpers/as-the-app.js';
import { closeDatabase, withTenant, withTransaction } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { resolverTipoCambio } from '../../src/services/accounting/moneda-origen.js';
import {
  exigirPar, fijarTipo, listarTipos, tipoParaConversion, verTipo, type FuenteDeTipo,
} from '../../src/services/fx/rate-service.js';

/**
 * MNE-001-656 (#599) · an exchange rate belongs to the firm that recorded it.
 *
 * Two firms of one installation, and the program's pool running as
 * mnemosine_app, so what is judged is the SQL and the policy together. The two
 * twin resolvers are asked the same question each time. The figures of the
 * payment, the revaluation, the received CFDI, the cashed cheque and the
 * inbox threshold with another firm's rate beside them are in their own specs,
 * through helpers/another-firms-rates.ts.
 */

apartarCatalogos('exchange_rates');

let a: Fixture;
let b: Fixture;
let admin: pg.Client;
let suitePool: () => Promise<void>;

const USD_MXN = exigirPar('USD/MXN');
const as = <T>(f: Fixture, fn: () => Promise<T>): Promise<T> => withTenant(f.tenantId, fn);
const record = (f: Fixture, pair: string, day: string, rate: string, source: FuenteDeTipo = 'dof') =>
  as(f, () => fijarTipo({ par: exigirPar(pair), fecha: day, tasa: rate, fuente: source, creadoPor: f.userId }));
/** A figure published for the whole installation: a row with no tenant, which the owner writes. */
const share = (from: string, to: string, day: string, rate: string, source = 'dof') =>
  admin.query(
    `INSERT INTO exchange_rates (from_currency, to_currency, rate, effective_date, source, created_by, tenant_id)
     VALUES ($1, $2, $3, $4, $5, $6, NULL)`,
    [from, to, rate, day, source, a.userId]
  );
/** What a conversion of `day` uses, asked to both resolvers: they answer the same or this fails. */
async function conversion(f: Fixture, day: string, par = USD_MXN): Promise<number> {
  const byPool = await as(f, () => tipoParaConversion(f.tenantId, f.entityId, day, par));
  const inTransaction = await as(f, () =>
    withTransaction((c) => resolverTipoCambio(c, { tenantId: f.tenantId, entityId: f.entityId }, { ...par, fecha: day }))
  );
  expect(inTransaction.tasa).toBe(byPool.tasa);
  return Number(byPool.tasa);
}

beforeAll(async () => {
  a = await crearInquilino('MNE-001-656 firm A');
  b = await crearInquilino('MNE-001-656 firm B');
  admin = await clientePropio();
  await drainAttestations(2000);
  suitePool = await poolAsTheApp();
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await suitePool?.();
  await admin?.end();
  await closeDatabase();
});

describe('each firm converts with the rate it recorded', () => {
  it('two firms record the DOF rate of the same day, and each reads its own', async () => {
    await record(a, 'USD/MXN', '2026-04-01', '17.5000');
    await record(b, 'USD/MXN', '2026-04-01', '18.4000');
    expect(await conversion(a, '2026-04-01')).toBe(17.5);
    expect(await conversion(b, '2026-04-01')).toBe(18.4);
  });

  it('the inverse pair too: a rate recorded as MXN/USD', async () => {
    await record(a, 'MXN/USD', '2026-04-02', '0.05');
    await record(b, 'MXN/USD', '2026-04-02', '0.0625');
    expect(await conversion(a, '2026-04-02')).toBe(20);
    expect(await conversion(b, '2026-04-02')).toBe(16);
  });

  it('a firm that recorded none is told the date and the command, by both resolvers', async () => {
    await record(b, 'USD/MXN', '2026-04-03', '18.4000');
    await expect(as(a, () => tipoParaConversion(a.tenantId, a.entityId, '2026-04-03', USD_MXN))).rejects.toThrow(
      /fx rate set USD\/MXN 2026-04-03 <rate> --source dof/
    );
    await expect(
      as(a, () => withTransaction((c) =>
        resolverTipoCambio(c, { tenantId: a.tenantId, entityId: a.entityId }, { ...USD_MXN, fecha: '2026-04-03' })
      ))
    ).rejects.toMatchObject({ code: 'FX_RATE_MISSING' });
  });

  it('the same figure twice in one firm is still a conflict', async () => {
    await expect(record(a, 'USD/MXN', '2026-04-01', '17.6000')).rejects.toThrow(/There is already a USD\/MXN/);
  });

  it('a user who is not in the installation records nothing', async () => {
    await expect(
      as(a, () => fijarTipo({
        par: USD_MXN, fecha: '2026-04-04', tasa: '17', fuente: 'dof', creadoPor: '00000000-0000-4000-8000-00000000f00d',
      }))
    ).rejects.toMatchObject({ messageKey: { key: 'error.FX_RATE_RECORDER_UNKNOWN' } });
  });
});

describe('a shared rate serves the firm that has not recorded the same figure', () => {
  it('both read it; the one that records its own reads its own from then on', async () => {
    await share('USD', 'MXN', '2026-04-10', '17.0000');
    expect(await conversion(a, '2026-04-10')).toBe(17);
    expect(await conversion(b, '2026-04-10')).toBe(17);
    await record(a, 'USD/MXN', '2026-04-10', '17.9000');
    expect(await conversion(a, '2026-04-10')).toBe(17.9);
    expect(await conversion(b, '2026-04-10')).toBe(17);
  });

  it('its own comes first also when it recorded the inverse pair', async () => {
    const pair = exigirPar('AUD/MXN');
    await share('AUD', 'MXN', '2026-04-11', '12.0000');
    await record(a, 'MXN/AUD', '2026-04-11', '0.08');
    expect(await conversion(a, '2026-04-11', pair)).toBe(12.5);
    expect(await conversion(b, '2026-04-11', pair)).toBe(12);
    expect(await as(a, () => verTipo(a.tenantId, pair, '2026-04-11'))).toMatchObject({ rate: '12.5000000000', renglon: null });
  });

  it('no session of a firm writes one, changes one or turns its own into one', async () => {
    const day = '2026-04-10';
    const refused = { code: '42501' };
    const shared = `tenant_id IS NULL AND effective_date = '${day}'`;
    await expect(asTheApp(admin, a.tenantId, `UPDATE exchange_rates SET rate = 1 WHERE ${shared}`)).rejects.toMatchObject(refused);
    await expect(asTheApp(admin, a.tenantId, `DELETE FROM exchange_rates WHERE ${shared}`)).rejects.toMatchObject(refused);
    await expect(
      asTheApp(admin, a.tenantId, `UPDATE exchange_rates SET tenant_id = NULL WHERE tenant_id = $1`, [a.tenantId])
    ).rejects.toMatchObject(refused);
    const insert = `INSERT INTO exchange_rates (from_currency, to_currency, rate, effective_date, source, created_by, tenant_id)
                    VALUES ('USD', 'MXN', 17, '2026-04-12', 'dof', $1, $2)`;
    await expect(asTheApp(admin, a.tenantId, insert, [a.userId, null])).rejects.toMatchObject(refused);
    // A row of the other firm is refused by the policy, and with its own the statement goes through.
    await expect(asTheApp(admin, a.tenantId, insert, [a.userId, b.tenantId])).rejects.toMatchObject(refused);
    expect((await asTheApp(admin, a.tenantId, insert, [a.userId, a.tenantId])).rowCount).toBe(1);
  });

  it('a row that names no firm takes the one of the session', async () => {
    const { rows } = await asTheApp<{ tenant_id: string }>(
      admin, a.tenantId,
      `INSERT INTO exchange_rates (from_currency, to_currency, rate, effective_date, source, created_by)
       VALUES ('USD', 'MXN', 17, '2026-04-12', 'dof', $1) RETURNING tenant_id`,
      [a.userId]
    );
    expect(rows).toEqual([{ tenant_id: a.tenantId }]);
  });

  it('the policy keeps the rows of the other firm out of sight, with no filter in the statement', async () => {
    const { rows } = await asTheApp<{ tenant_id: string | null }>(
      admin, a.tenantId, 'SELECT DISTINCT tenant_id FROM exchange_rates WHERE created_by = ANY($1)', [[a.userId, b.userId]]
    );
    expect(rows.map((r) => r.tenant_id)).toEqual(expect.arrayContaining([a.tenantId, null]));
    expect(rows).toHaveLength(2);
  });
});

describe('fx rate list and fx rate show answer for the firm', () => {
  const show = (f: Fixture, par: string, day: string, source?: FuenteDeTipo) =>
    as(f, () => verTipo(f.tenantId, exigirPar(par), day, 'spot', source));

  it('list: its own rates and the shared ones it has not recorded, never the ones of the other firm', async () => {
    const seen = async (f: Fixture) =>
      (await as(f, () => listarTipos(f.tenantId, { par: USD_MXN, desde: '2026-04-01', hasta: '2026-04-10' }))).map(
        (r) => [r.effective_date, Number(r.rate)]
      );
    expect(await seen(a)).toEqual([['2026-04-10', 17.9], ['2026-04-01', 17.5]]);
    expect(await seen(b)).toEqual([['2026-04-10', 17], ['2026-04-03', 18.4], ['2026-04-01', 18.4]]);
  });

  it('show: direct, inverse and carried from an earlier day', async () => {
    await record(a, 'CHF/MXN', '2026-05-04', '20');
    await record(b, 'CHF/MXN', '2026-05-04', '25');
    await record(b, 'CHF/MXN', '2026-05-05', '26');
    expect(await show(a, 'CHF/MXN', '2026-05-04')).toMatchObject({ rate: '20.0000000000', arrastradoDe: null });
    expect(await show(b, 'MXN/CHF', '2026-05-04')).toMatchObject({ rate: '0.0400000000', renglon: null });
    expect(await show(a, 'CHF/MXN', '2026-05-06')).toMatchObject({ rate: '20.0000000000', arrastradoDe: '2026-05-04' });
    expect(await show(b, 'CHF/MXN', '2026-05-06')).toMatchObject({ rate: '26.0000000000', arrastradoDe: '2026-05-05' });
  });

  it('show: a cross through USD takes both legs from the firm', async () => {
    for (const [f, eur, usd] of [[a, '1.10', '17'], [b, '1.20', '18']] as const) {
      await record(f, 'EUR/USD', '2026-05-11', eur);
      await record(f, 'USD/MXN', '2026-05-11', usd);
    }
    expect(Number((await show(a, 'EUR/MXN', '2026-05-11')).rate)).toBeCloseTo(18.7, 8);
    expect(Number((await show(b, 'EUR/MXN', '2026-05-11')).rate)).toBeCloseTo(21.6, 8);
  });

  it('show: only the sources the firm reads make the day ambiguous, and only they are named', async () => {
    await record(a, 'GBP/MXN', '2026-05-12', '23', 'dof');
    await record(b, 'GBP/MXN', '2026-05-12', '24', 'banco_mexico');
    expect(await show(a, 'GBP/MXN', '2026-05-12')).toMatchObject({ rate: '23.0000000000' });
    await record(a, 'GBP/MXN', '2026-05-12', '23.5', 'manual');
    await expect(show(a, 'GBP/MXN', '2026-05-12')).rejects.toMatchObject({
      code: 'FX_AMBIGUOUS_SOURCE', message: expect.stringContaining(': dof, manual.') as string,
    });
    expect(await show(a, 'GBP/MXN', '2026-05-12', 'manual')).toMatchObject({ rate: '23.5000000000' });
  });

  it('with no firm at all, only the shared rates are read', async () => {
    const rows = await listarTipos(null, { par: USD_MXN, desde: '2026-04-01', hasta: '2026-04-30' });
    expect(rows.map((r) => r.effective_date)).toEqual(['2026-04-10']);
  });
});
