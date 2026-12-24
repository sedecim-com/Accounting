import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { archivarArtefacto } from '../../src/services/sat/anexo24/artefactos.js';
import { generarCatalogoCuentas } from '../../src/services/sat/anexo24/index.js';
import { generarBalanza, verificarBalanza, type BalanzaGenerada } from '../../src/services/sat/anexo24/balanza-service.js';
import { JournalEntryType } from '../../src/types/index.js';

/**
 * MNE-001-1282 · The balance of a month is compared with the catalogue in
 * force that month, and the one after a sealed normal balance is the
 * complementary (Anexo 24 of the RMF 2026, section B: it is the one sent
 * when an earlier submission of the normal balance exists).
 *
 * Catalogues are archived for March and October. Account 9910 is opened
 * between the two and moves in June, so only October's declares it.
 */

let f: Fixture;
let march: string;

async function catalogue(month: number): Promise<string> {
  const r = await generarCatalogoCuentas(
    { tenantId: f.tenantId, entityId: f.entityId },
    { entityId: f.entityId, anio: 2026, mes: month, userId: f.userId }
  );
  expect(r.puedeEntregarse).toBe(true);
  return r.artefacto!.hash_sha256;
}

async function entry(month: number, debit: string, amount: string): Promise<void> {
  await createJournalEntry(
    f.entityId, fechaEnPeriodo(month, 10), JournalEntryType.STANDARD, 'Sale',
    [
      { account_id: f.cuentas[debit], debit_amount: amount, credit_amount: null, description: 'Sale' },
      { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: amount, description: 'Sale' },
    ],
    f.userId, { autoPost: true }
  );
}

const generate = (period: string, more: Parameters<typeof generarBalanza>[1] = {}) =>
  generarBalanza(f.entityId, { periodo: period, generadoPor: f.userId, ...more });

/** The sealed copy as `balance seal` archives it, without an e.firma: only the record matters here. */
async function sealedCopyOf(b: BalanzaGenerada): Promise<string> {
  const sealed = await archivarArtefacto({
    tenantId: f.tenantId, entityId: f.entityId, tipo: 'balanza', version: '1.3', rfc: b.meta.rfc,
    anio: b.meta.anio, mes: Number(b.meta.mes), tipoEnvio: b.meta.tipo_envio,
    xml: b.xml.replace(' TipoEnvio=', ' Sello="synthetic" TipoEnvio='),
    politicaSellado: 'sellar_con_custodia', hallazgos: [], generadoPor: f.userId, sealedFrom: b.artefacto!.id,
  });
  return sealed.hash_sha256;
}

const earlier = (b: Pick<BalanzaGenerada, 'hallazgos'>) =>
  b.hallazgos.filter((h) => h.check === 'previous-submission');

beforeAll(async () => {
  f = await crearInquilino('Balance against its month');
  await seedPolicies({ tenantId: f.tenantId });
  await query(`UPDATE accounts SET codigo_agrupador_sat = '102.01' WHERE entity_id = $1`, [f.entityId]);
  await entry(4, '1120', '700.0000');
  march = await catalogue(3);
  const opened = await query<{ id: string }>(
    `INSERT INTO accounts (code, name, account_type, normal_balance, currency_code, entity_id, codigo_agrupador_sat, created_by)
     VALUES ('9910', 'Opened in June', 'asset', 'debit', 'MXN', $1, '102.01', $2) RETURNING id`,
    [f.entityId, f.userId]
  );
  f.cuentas['9910'] = opened.rows[0].id;
  await entry(6, '9910', '300.0000');
  await catalogue(10);
}, 120_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('the catalogue a balance is compared with', () => {
  it("April's complementary is compared with March's catalogue, and not October's", async () => {
    const r = await verificarBalanza(f.entityId, { periodo: '2026-04', tipo: 'C', fechaModBal: '2026-11-05' });
    expect(r.catalogo).toMatchObject({ origen: 'artefacto_archivado', referencia: march });
  });

  it('it comes out without the account opened later, which has no figure in April, and says so', async () => {
    const b = await generate('2026-04', { tipo: 'C', fechaModBal: '2026-11-05' });
    expect(b.xml).not.toContain('NumCta="9910"');
    const said = b.hallazgos.filter((h) => h.check === 'cuentas-en-catalogo');
    expect(said.map((h) => h.severity)).toEqual(['warning']);
    expect(said[0].detalle).toContain('9910');
  });

  it('the account with a figure the catalogue of the month lacks still blocks', async () => {
    const r = await verificarBalanza(f.entityId, { periodo: '2026-06' });
    const blocking = r.hallazgos.filter((h) => h.severity === 'blocking');
    expect(blocking.map((h) => [h.check, h.referencia])).toEqual([['cuentas-en-catalogo', '9910']]);
  });

  it('with no catalogue that early it uses the chart of accounts, and says so', async () => {
    const r = await verificarBalanza(f.entityId, { periodo: '2026-02' });
    expect(r.catalogo?.origen).toBe('plan_de_cuentas');
    expect(r.hallazgos.filter((h) => h.check === 'cuentas-en-catalogo').map((h) => h.severity)).toEqual(['warning']);
  });
});

describe('the balance that follows another one of the same month', () => {
  it('generated and never sealed: still N, with a notice that names it', async () => {
    const first = await generate('2026-04');
    expect(first.meta.tipo_envio).toBe('N');
    expect(earlier(first)).toEqual([]);

    await entry(4, '1120', '50.0000');
    const second = await generate('2026-04');
    expect(second.meta.tipo_envio).toBe('N');
    expect(earlier(second).map((h) => h.severity)).toEqual(['warning']);
    expect(earlier(second)[0].detalle).toContain(first.hash);
  });

  it('sealed: without a type it is C and asks for the date', async () => {
    const sealed = await sealedCopyOf(await generate('2026-04'));

    // The file in hand is the one that was sealed: there is nothing to warn of.
    expect(earlier(await verificarBalanza(f.entityId, { periodo: '2026-04' }))).toEqual([]);

    await expect(generate('2026-04')).rejects.toMatchObject({
      messageKey: { key: 'anexo24.balance.follows_sealed', params: { period: '2026-04', sha256: sealed } },
    });
    const c = await generate('2026-04', { fechaModBal: '2026-11-05' });
    expect(c.meta.tipo_envio).toBe('C');
    expect(c.xml).toContain('TipoEnvio="C"');
    expect(earlier(c)).toEqual([]);

    const typed = await generate('2026-04', { tipo: 'N' });
    expect(typed.xml).toContain('TipoEnvio="N"');
    expect(earlier(typed)[0].detalle).toContain(sealed);

    await entry(4, '1120', '25.0000');
    expect(earlier(await verificarBalanza(f.entityId, { periodo: '2026-04' }))[0].detalle).toContain(sealed);
  });

  it('another month is not touched by it', async () => {
    const b = await generate('2026-03');
    expect(b.meta.tipo_envio).toBe('N');
    expect(earlier(b)).toEqual([]);
  });
});
