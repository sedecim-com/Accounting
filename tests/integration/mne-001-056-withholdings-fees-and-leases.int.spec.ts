import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { legalParameterAt } from '../../src/services/jurisdiction/legal-parameters.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { WITHHOLDING_KEYS } from '../../src/services/xml-ingestion/withholding-law.js';

// ============================================================
// MNE-001-056 · #309 — WITHHOLDINGS ON FEES AND LEASES, AGAINST POSTGRES.
//
// A legal entity receives an individual's professional-fees CFDI and a lease
// CFDI. Both go through `bill inbox run` (upload, then processToAccounting) on
// a migrated database: the rates come from migration 129, with no seeder. The
// withheld ISR and VAT land on the new role accounts, and each balance is the
// sum of what was withheld, which is what #308 reads for the 17th.
// All data is synthetic.
// ============================================================

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', name), 'utf8');
const FEES = fixture('honorarios-pf-612.xml');
const LEASE = fixture('arrendamiento-pf-606.xml');
const ENTITY_RFC = 'EMP010101AB1';

let f: Fixture;
const svc = new PreRegistrationService();

async function post(xml: string): Promise<string> {
  const fresh = xml.replace(/UUID="[^"]+"/, `UUID="${uuidv4().toUpperCase()}"`);
  const up = await svc.processXMLUpload(f.entityId, fresh, 'manual_upload', f.userId);
  const r = await svc.processToAccounting(up.preRegistration, f.userId);
  return (r.bill as { journal_entry_id: string }).journal_entry_id;
}

/** The posted balance of the account a role points to, as #308 would read it. */
async function roleBalance(role: string): Promise<{ code: string; balance: string }> {
  const r = await query<{ code: string; balance: string }>(
    `SELECT a.code, COALESCE(SUM(COALESCE(jl.credit_amount, 0) - COALESCE(jl.debit_amount, 0))
                     FILTER (WHERE je.status = 'posted'), 0)::numeric(18,2)::text AS balance
       FROM account_roles ar
       JOIN accounts a ON a.id = ar.account_id
       LEFT JOIN journal_entry_lines jl ON jl.account_id = a.id
       LEFT JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.entity_id = ar.entity_id
      WHERE ar.entity_id = $1 AND ar.role = $2 AND ar.qualifier IS NULL
      GROUP BY a.code`,
    [f.entityId, role]
  );
  return r.rows[0];
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-056 withholdings');
  // A legal entity: only a 12-character RFC withholds.
  await query(`UPDATE legal_entities SET tax_id = $2 WHERE id = $1`, [f.entityId, ENTITY_RFC]);
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  for (const [n, name, rfc] of [
    ['V-HON', 'Julian Gomez Martinez', 'GOMJ800101HA5'],
    ['V-ARR', 'Laura Ruiz Avila', 'RUAL750505KX2'],
  ]) {
    await query(
      `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code,
         created_by, default_expense_account_id)
       VALUES ($1, $2, $3, $4, $5, 'rfc', 'MXN', $6,
         (SELECT id FROM accounts WHERE entity_id = $2 AND code = '6100'))`,
      [uuidv4(), f.entityId, n, name, rfc, f.userId]
    );
  }
}, 180_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('withholdings on an individual\'s fees and lease', () => {
  it('the rates are in legal_parameters, dated and sourced, without running any seeder', async () => {
    const on = '2026-08-01';
    expect((await legalParameterAt('MX', WITHHOLDING_KEYS.professionalFeesIsr, on)).value).toBe('0.1000');
    expect((await legalParameterAt('MX', WITHHOLDING_KEYS.leaseIsr, on)).value).toBe('0.1000');
    const thirds = await legalParameterAt('MX', WITHHOLDING_KEYS.vatThirds, on);
    expect([thirds.value, thirds.unit]).toEqual(['2.0000', 'thirds']);
    expect(thirds.sourceUrl).toMatch(/Reg_LIVA/);
  });

  it('ACCEPTANCE: ISR and VAT withheld by law land on new role accounts whose balance is the sum withheld', async () => {
    const entries = [await post(FEES), await post(LEASE)];
    const { rows } = await query<{ code: string; credit: string }>(
      `SELECT a.code, jl.credit_amount::text AS credit
         FROM journal_entry_lines jl JOIN accounts a ON a.id = jl.account_id
        WHERE jl.journal_entry_id = ANY($1::uuid[]) AND a.code IN ('2140', '2141', '2142')
        ORDER BY jl.credit_amount`,
      [entries]
    );
    expect(rows).toEqual([
      { code: '2141', credit: '800.0000' },
      { code: '2142', credit: '853.3300' },
      { code: '2141', credit: '1000.0000' },
      { code: '2142', credit: '1066.6700' },
    ]);

    expect(await roleBalance('isr_retenido_por_pagar')).toEqual({ code: '2141', balance: '1800.00' });
    expect(await roleBalance('iva_retenido_por_pagar')).toEqual({ code: '2142', balance: '1920.00' });
    // Payroll ISR keeps 2140: the new accounts hold only what was withheld from vendors.
    expect((await roleBalance('isr_nomina_por_pagar')).code).toBe('2140');
  }, 120_000);

  it('a lease that declares no withholding is held, not booked without the one the law requires', async () => {
    const silent = LEASE.replace(/<cfdi:Retenciones>[\s\S]*?<\/cfdi:Retenciones>/g, '')
      .replace(' TotalImpuestosRetenidos="1653.33"', '')
      .replace('Total="7626.67"', 'Total="9280.00"');
    const before = await roleBalance('isr_retenido_por_pagar');
    expect(before.code).toBe('2141');
    await expect(post(silent)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    expect(await roleBalance('isr_retenido_por_pagar')).toEqual(before);
  }, 120_000);

  // MNE-001-1397: 8,000.00 + 1,280.00 = 9,280.00 owes 800.00 of ISR and 853.33 of VAT whatever regime the landlord wrote.
  it('MNE-001-1397 · the same rent under regime 612 is held too, with both figures, and nothing is posted', async () => {
    const silent = LEASE.replace(/<cfdi:Retenciones>[\s\S]*?<\/cfdi:Retenciones>/g, '')
      .replace(' TotalImpuestosRetenidos="1653.33"', '')
      .replace('Total="7626.67"', 'Total="9280.00"')
      .replace('RegimenFiscal="606"', 'RegimenFiscal="612"');
    const bills = async () =>
      (await query<{ n: number }>('SELECT COUNT(*)::int AS n FROM bills WHERE entity_id = $1', [f.entityId])).rows[0].n;
    const before = { bills: await bills(), isr: await roleBalance('isr_retenido_por_pagar'), vat: await roleBalance('iva_retenido_por_pagar') };
    await expect(post(silent)).rejects.toMatchObject({
      code: 'CFDI_REQUIERE_DECISION',
      message: expect.stringMatching(/ISR 800\.00 and VAT 853\.33, but the CFDI declares ISR 0\.00 and VAT 0\.00/) as string,
    });
    expect({ bills: await bills(), isr: await roleBalance('isr_retenido_por_pagar'), vat: await roleBalance('iva_retenido_por_pagar') }).toEqual(before);
  }, 120_000);

  // LIVA art. 1o.-A fr. II a): equipment leased for 8,000.00 + 1,280.00 owes 853.33 of VAT and no ISR, also beside
  // maintenance of 1,000.00 + 160.00, which owes nothing. It was posted with nothing withheld.
  it('MNE-001-1397 · equipment leased beside maintenance is held for its VAT, wherever it stands, and posts when it is withheld', async () => {
    const concept = (key: string, amount: number, vat: string | null) => `<cfdi:Concepto ClaveProdServ="${key}" ClaveUnidad="E48" Descripcion="Concepto ${key}" Cantidad="1" ValorUnitario="${amount.toFixed(2)}" Importe="${amount.toFixed(2)}" ObjetoImp="02"><cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Base="${amount.toFixed(2)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${(amount * 0.16).toFixed(2)}"/></cfdi:Traslados>${vat && key === '80131506' ? `<cfdi:Retenciones><cfdi:Retencion Base="${amount.toFixed(2)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.106666" Importe="${vat}"/></cfdi:Retenciones>` : ''}</cfdi:Impuestos></cfdi:Concepto>`;
    const bill = (order: Array<[string, number]>, vat: string | null) => LEASE
      .replace(/<cfdi:Conceptos>[\s\S]*<\/cfdi:Conceptos>\s*<cfdi:Impuestos [\s\S]*?<\/cfdi:Impuestos>/, `<cfdi:Conceptos>${order.map(([key, amount]) => concept(key, amount, vat)).join('')}</cfdi:Conceptos><cfdi:Impuestos ${vat ? `TotalImpuestosRetenidos="${vat}" ` : ''}TotalImpuestosTrasladados="1440.00">${vat ? `<cfdi:Retenciones><cfdi:Retencion Impuesto="002" Importe="${vat}"/></cfdi:Retenciones>` : ''}<cfdi:Traslados><cfdi:Traslado Base="9000.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="1440.00"/></cfdi:Traslados></cfdi:Impuestos>`)
      .replace('SubTotal="8000.00"', 'SubTotal="9000.00"').replace('Total="7626.67"', `Total="${(10440 - Number(vat ?? 0)).toFixed(2)}"`)
      .replace('RegimenFiscal="606"', 'RegimenFiscal="612"');
    const sold: Array<[string, number]> = [['80131506', 8000], ['80131801', 1000]];
    for (const order of [sold, [...sold].reverse()]) {
      const before = { isr: await roleBalance('isr_retenido_por_pagar'), vat: await roleBalance('iva_retenido_por_pagar') };
      await expect(post(bill(order, null))).rejects.toMatchObject({
        code: 'CFDI_REQUIERE_DECISION',
        message: expect.stringMatching(/ISR 0\.00 and VAT 853\.33, but the CFDI declares ISR 0\.00 and VAT 0\.00/) as string,
      });
      expect({ isr: await roleBalance('isr_retenido_por_pagar'), vat: await roleBalance('iva_retenido_por_pagar') }).toEqual(before);
      await post(bill(order, '853.33'));
      expect(await roleBalance('isr_retenido_por_pagar')).toEqual(before.isr);
      expect(Number((await roleBalance('iva_retenido_por_pagar')).balance) - Number(before.vat.balance)).toBeCloseTo(853.33, 2);
    }
  }, 120_000);

  // Equipment of 10.00 + 1.60 owes 1.07 of VAT. The tolerance was a cent for each line of the CFDI, so 106.00 of maintenance in
  // 106 lines excused all of it, and in one line none. 81101711 (making electronic components) read as a professional service.
  it('MNE-001-1397 · 106 lines of maintenance excuse no more of the rent than one does, and what is no fee asks no withholding', async () => {
    const concept = (key: string, amount: number, vat: string | null) => `<cfdi:Concepto ClaveProdServ="${key}" ClaveUnidad="E48" Descripcion="Concepto ${key}" Cantidad="1" ValorUnitario="${amount.toFixed(2)}" Importe="${amount.toFixed(2)}" ObjetoImp="02"><cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Base="${amount.toFixed(2)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${(amount * 0.16).toFixed(2)}"/></cfdi:Traslados>${vat && key === '80131506' ? `<cfdi:Retenciones><cfdi:Retencion Base="${amount.toFixed(2)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.106667" Importe="${vat}"/></cfdi:Retenciones>` : ''}</cfdi:Impuestos></cfdi:Concepto>`;
    const bill = (sold: Array<[string, number]>, withheld: string | null) => {
      const net = sold.reduce((sum, [, amount]) => sum + amount, 0);
      const vat = Number((net * 0.16).toFixed(2));
      return LEASE
        .replace(/<cfdi:Conceptos>[\s\S]*<\/cfdi:Conceptos>\s*<cfdi:Impuestos [\s\S]*?<\/cfdi:Impuestos>/, `<cfdi:Conceptos>${sold.map(([key, amount]) => concept(key, amount, withheld)).join('')}</cfdi:Conceptos><cfdi:Impuestos ${withheld ? `TotalImpuestosRetenidos="${withheld}" ` : ''}TotalImpuestosTrasladados="${vat.toFixed(2)}">${withheld ? `<cfdi:Retenciones><cfdi:Retencion Impuesto="002" Importe="${withheld}"/></cfdi:Retenciones>` : ''}<cfdi:Traslados><cfdi:Traslado Base="${net.toFixed(2)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${vat.toFixed(2)}"/></cfdi:Traslados></cfdi:Impuestos>`)
        .replace('SubTotal="8000.00"', `SubTotal="${net.toFixed(2)}"`).replace('Total="7626.67"', `Total="${(net + vat - Number(withheld ?? 0)).toFixed(2)}"`)
        .replace('RegimenFiscal="606"', 'RegimenFiscal="612"');
    };
    const balances = async () => [await roleBalance('isr_retenido_por_pagar'), await roleBalance('iva_retenido_por_pagar')].map((b) => Number(b.balance));
    const rent: [string, number] = ['80131506', 10];
    const apart = Array.from({ length: 106 }, (): [string, number] => ['80131801', 1]);
    for (const beside of [[['80131801', 106]] as Array<[string, number]>, apart]) for (const sold of [[rent, ...beside], [...beside, rent]]) {
      const before = await balances();
      await expect(post(bill(sold, null)), `${beside.length} lines`).rejects.toMatchObject({
        code: 'CFDI_REQUIERE_DECISION', message: expect.stringMatching(/ISR 0\.00 and VAT 1\.07, but the CFDI declares ISR 0\.00 and VAT 0\.00/) as string,
      });
      expect(await balances()).toEqual(before);
      await post(bill(sold, '1.07'));
      expect((await balances()).map((b, i) => Number((b - before[i]).toFixed(2)))).toEqual([0, 1.07]);
    }
    for (const sold of [[['80131506', 10000], ['81101711', 1000]], [['81101711', 1000], ['80131506', 10000]]] as Array<Array<[string, number]>>) {
      const before = await balances();
      await post(bill(sold, '1066.67'));
      expect((await balances()).map((b, i) => Number((b - before[i]).toFixed(2)))).toEqual([0, 1066.67]);
    }
  }, 240_000);
});
