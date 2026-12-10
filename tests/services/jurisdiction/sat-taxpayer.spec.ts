import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-331 (#123): WHO MAY ACT BEFORE THE SAT
//
// Eight sites decided it from `legal_entities.tax_id_type` alone. They now ask
// the fiscal axis of `jurisdictionOf` first, then the RFC. Every site is driven
// here through its own entry point with a mocked `query`: the entity row is the
// first read, and anything after the gate fails with PAST, so «the gate let it
// through» and «the gate refused it» are told apart without a database.
//
// The pairs the entity door writes (MX + rfc, US + ein) answer as on develop.
// The one pair that changes is a US entity identified by an RFC: a hand-written
// row, accepted before, refused now by its jurisdiction.
// ============================================================

const PAST = new Error('past the gate');

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  currentTenant: vi.fn(() => undefined),
  withTransaction: vi.fn(async () => {
    throw PAST;
  }),
  getClient: vi.fn(async () => {
    throw PAST;
  }),
}));
vi.mock('../../../src/services/policy/policy-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/policy/policy-service.js')>()),
  getPolicy: vi.fn(async () => {
    throw PAST;
  }),
}));
vi.mock('../../../src/services/sat/anexo24/catalog-reader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/sat/anexo24/catalog-reader.js')>()),
  readCtaCatalogo: vi.fn(() => {
    throw PAST;
  }),
}));
vi.mock('../../../src/services/sat/anexo24/balance-reader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/sat/anexo24/balance-reader.js')>()),
  readBalanzaComprobacion: vi.fn(() => {
    throw PAST;
  }),
}));

import { query } from '../../../src/database/connection.js';
import { t } from '../../../src/i18n/index.js';
import { ValidationError } from '../../../src/utils/errors.js';
import * as jurisdiction from '../../../src/services/jurisdiction/jurisdiction.js';
import { generarCatalogoCuentas } from '../../../src/services/sat/anexo24/catalogo-cuentas.js';
import { catalogoSegunElPlanDeCuentas } from '../../../src/services/sat/anexo24/balanza-service.js';
import { generarPolizas, traceOfOnePayment } from '../../../src/services/sat/anexo24/polizas-service.js';
import { importSatChart } from '../../../src/services/accounting/sat-chart-import.js';
import { importOpeningBalance } from '../../../src/services/accounting/opening-balance.js';
import { loadIncomeCfdiInput } from '../../../src/services/sat/cfdi40/income-cfdi-service.js';
import {
  assertExternalCredentialUsable,
  ExternalCredentialError,
} from '../../../src/services/integrations/accounting/entity-credentials.js';
import { getEntityStatus } from '../../../src/ai/tools/status-tools.js';
import type { AgentContext } from '../../../src/ai/context.js';

const mockQuery = query as unknown as Mock;
const RFC = 'AAA010101AAA';
const EIN = '12-3456789';
const CTX = { tenantId: 't1', entityId: 'e1' };

/** An entity row as each site reads it: the columns of `legal_entities`. */
interface Pair {
  label: string;
  country: string;
  type: string;
}
const MX_RFC: Pair = { label: 'MX + rfc', country: 'MX', type: 'rfc' };
const CA_RFC: Pair = { label: 'CA + rfc', country: 'CA', type: 'rfc' };
const US_EIN: Pair = { label: 'US + ein', country: 'US', type: 'ein' };
const MX_EIN: Pair = { label: 'MX + ein', country: 'MX', type: 'ein' };
const US_RFC: Pair = { label: 'US + rfc', country: 'US', type: 'rfc' };

const taxId = (p: Pair) => (p.type === 'rfc' ? RFC : EIN);

/** Each site, with how to hand it the entity row and how to call it. */
interface Site {
  name: string;
  document?: 'catalogo' | 'balanza' | 'polizas' | 'cfdi';
  run: (p: Pair) => Promise<unknown>;
}

function entityRead(p: Pair): void {
  mockQuery.mockResolvedValueOnce({
    rows: [{ tenant_id: 't1', tax_id: taxId(p), rfc: taxId(p), tax_id_type: p.type, incorporation_country: p.country, name: 'Acme' }],
  });
}

const SITES: Site[] = [
  {
    name: 'catalogo-cuentas generarCatalogoCuentas',
    document: 'catalogo',
    run: (p) => {
      entityRead(p);
      return generarCatalogoCuentas(CTX, { entityId: 'e1', anio: 2026, mes: 1, userId: 'u1' });
    },
  },
  {
    name: 'balanza-service contribuyente',
    document: 'balanza',
    run: (p) => {
      entityRead(p);
      return catalogoSegunElPlanDeCuentas('e1');
    },
  },
  {
    name: 'polizas-service contribuyente',
    document: 'polizas',
    run: (p) => {
      entityRead(p);
      return generarPolizas('e1', { periodo: '2026-01', solicitud: { tipo: 'AF', numOrden: 'ABC6912345/12' } } as Parameters<typeof generarPolizas>[1]);
    },
  },
  {
    name: 'sat-chart-import importSatChart',
    document: 'catalogo',
    run: (p) => {
      entityRead(p);
      return importSatChart(CTX, { entityId: 'e1', xml: '<x/>', userId: 'u1' });
    },
  },
  {
    name: 'opening-balance importOpeningBalance',
    document: 'balanza',
    run: (p) => {
      entityRead(p);
      return importOpeningBalance(CTX, { entityId: 'e1', xml: '<x/>', userId: 'u1' } as Parameters<typeof importOpeningBalance>[1]);
    },
  },
  {
    name: 'income-cfdi-service loadIncomeCfdiInput',
    document: 'cfdi',
    run: (p) => {
      const db = {
        query: vi
          .fn()
          .mockResolvedValueOnce({
            rows: [{
              invoice_number: 'F-1', currency_code: 'MXN', exchange_rate: '1', subtotal: '100', total_amount: '116',
              e_rfc: taxId(p), e_name: 'Acme', e_regime: '601', e_postal: '06600', e_id_type: p.type, e_country: p.country,
              c_rfc: 'URE180429TM6', c_id_type: 'rfc', c_name: 'Cliente', c_regime: '601', c_postal: '65000', c_uso: 'G03',
            }],
          })
          .mockRejectedValueOnce(PAST),
      };
      return loadIncomeCfdiInput('inv-1', 'e1', new Date('2026-01-15T12:00:00Z'), db);
    },
  },
];

beforeEach(() => {
  mockQuery.mockReset();
  // Anything read after the entity row is past the gate.
  mockQuery.mockRejectedValue(PAST);
});

describe('satTaxpayerGap: the fiscal axis first, then the RFC', () => {
  it.each([
    [MX_RFC, null],
    [CA_RFC, null],
    [{ label: 'blank + rfc', country: '  ', type: 'rfc' }, null],
    [{ label: 'mx + rfc', country: 'mx', type: 'rfc' }, null],
    [US_EIN, 'not_mexican'],
    [{ label: 'USA + ein', country: 'USA', type: 'ein' }, 'not_mexican'],
    [US_RFC, 'not_mexican'],
    [MX_EIN, 'without_rfc'],
    [{ label: 'MX + vat', country: 'MX', type: 'vat' }, 'without_rfc'],
    [{ label: 'MX + null', country: 'MX', type: null as unknown as string }, 'without_rfc'],
  ] as Array<[Pair, string | null]>)('%o → %s', (p, gap) => {
    expect(jurisdiction.satTaxpayerGap({ incorporation_country: p.country, tax_id_type: p.type })).toBe(gap);
  });

  it('the books do not decide it: a US entity keeping NIF books is not a SAT taxpayer', () => {
    expect(
      jurisdiction.satTaxpayerGap({ incorporation_country: 'US', accounting_standard: 'mx_nif', tax_id_type: 'rfc' })
    ).toBe('not_mexican');
  });

  it('assertSatTaxpayer names a missing identifier with a dash, and passes a SAT taxpayer', () => {
    let refusal: unknown;
    try {
      jurisdiction.assertSatTaxpayer({ name: 'Acme', incorporation_country: 'MX', tax_id_type: null }, 'cfdi');
    } catch (err) {
      refusal = err;
    }
    expect((refusal as ValidationError).messageKey?.params).toEqual({ name: 'Acme', type: '—', document: 'cfdi' });
    expect(jurisdiction.assertSatTaxpayer({ name: 'Acme', incorporation_country: 'MX', tax_id_type: 'rfc' }, 'cfdi')).toBeUndefined();
  });

  it('sqlSatTaxpayer is the fiscal fragment and the RFC, and validates its alias', () => {
    expect(jurisdiction.sqlSatTaxpayer('le')).toBe(
      `(${jurisdiction.sqlFiscalJurisdiction('le')} = 'MX' AND coalesce(le.tax_id_type, '') = 'rfc')`
    );
    expect(() => jurisdiction.sqlSatTaxpayer('le; DROP TABLE x')).toThrow(/Invalid table alias/);
  });
});

describe.each(SITES)('$name', (site) => {
  it.each([MX_RFC, CA_RFC])('lets $label through the gate, as on develop', async (p) => {
    await expect(site.run(p)).rejects.toBe(PAST);
  });

  it.each([US_EIN, MX_EIN])('refuses $label, as on develop', async (p) => {
    const err = await site.run(p).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
  });

  it('refuses a US entity identified by an RFC, naming its jurisdiction (the case that changes)', async () => {
    const err = await site.run(US_RFC).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).messageKey).toEqual({
      key: 'error.VALIDATION_ERROR.sat_taxpayer.not_mexican',
      params: { name: 'Acme', jurisdiction: 'US', country: 'US', document: site.document },
    });
  });

  it('refuses a Mexican entity without an RFC by key, naming its identifier', async () => {
    const err = await site.run(MX_EIN).catch((e: unknown) => e);
    expect((err as ValidationError).messageKey).toEqual({
      key: 'error.VALIDATION_ERROR.sat_taxpayer.without_rfc',
      params: { name: 'Acme', type: 'EIN', document: site.document },
    });
  });
});

describe('the two refusals read in both languages', () => {
  it('names the authority and the identifier, en and es', () => {
    const notMexican = { name: 'Acme', jurisdiction: 'US', country: 'US', document: 'polizas' };
    expect(t('error.VALIDATION_ERROR.sat_taxpayer.not_mexican', notMexican, 'en')).toMatch(/answers to the tax authority of US/);
    expect(t('error.VALIDATION_ERROR.sat_taxpayer.not_mexican', notMexican, 'es')).toMatch(/no ante el SAT/);
    const withoutRfc = { name: 'Acme', type: 'EIN', document: 'cfdi' };
    expect(t('error.VALIDATION_ERROR.sat_taxpayer.without_rfc', withoutRfc, 'en')).toMatch(/identified by EIN, not by an RFC.*a CFDI/);
    expect(t('error.VALIDATION_ERROR.sat_taxpayer.without_rfc', withoutRfc, 'es')).toMatch(/EIN y no con RFC.*un CFDI/);
  });
});

describe('polizas-service traceOfOnePayment: an entity that files no Anexo 24 has no voucher to warn about', () => {
  it('returns null for a US entity identified by an RFC (it went on to read payments on develop)', async () => {
    entityRead(US_RFC);
    await expect(traceOfOnePayment('e1', 'vendor', 'p1')).resolves.toBeNull();
  });

  it('still reads the payment of a Mexican entity', async () => {
    entityRead(MX_RFC);
    await expect(traceOfOnePayment('e1', 'vendor', 'p1')).rejects.toBe(PAST);
  });
});

describe('entity-credentials: a Contalink key binds to a Mexican taxpayer', () => {
  const cred = { rows: [{ id: 'c1', rfc: RFC, vault_backend: 'test', vault_ref: 'r1', vault_version: null }] };
  const run = (p: Pair) => {
    mockQuery.mockResolvedValueOnce(cred).mockResolvedValueOnce({
      rows: [{ tax_id: taxId(p), tax_id_type: p.type, incorporation_country: p.country }],
    });
    return assertExternalCredentialUsable(CTX, 'contalink');
  };

  it.each([MX_RFC, CA_RFC])('accepts $label, as on develop', async (p) => {
    await expect(run(p)).resolves.toMatchObject({ id: 'c1' });
  });

  it('refuses US + ein and MX + ein, as on develop, the second with the text it had', async () => {
    await expect(run(US_EIN)).rejects.toBeInstanceOf(ExternalCredentialError);
    await expect(run(MX_EIN)).rejects.toThrow('The entity has no RFC, so no external accounting company can be bound to it');
  });

  it('refuses a US entity identified by an RFC, by key (the case that changes)', async () => {
    const err = await run(US_RFC).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExternalCredentialError);
    expect((err as ExternalCredentialError).messageKey).toEqual({
      key: 'error.EXTERNAL_CREDENTIAL_UNUSABLE.entity_not_mexican',
      params: { jurisdiction: 'US', country: 'US' },
    });
    expect((err as ExternalCredentialError).localized('es')).toMatch(/Contalink|contabilidad externa/);
  });

  it('refuses a Mexican entity without an RFC by key', async () => {
    const err = await run(MX_EIN).catch((e: unknown) => e);
    expect((err as ExternalCredentialError).messageKey).toEqual({ key: 'error.EXTERNAL_CREDENTIAL_UNUSABLE.entity_without_rfc' });
  });
});

describe('status-tools: the external keys it counts are the ones entity-credentials accepts', () => {
  it('scopes the count with the SQL half of the same predicate', async () => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({
      rows: [{
        accounts: '0', periods: '0', posted: '0', opening: 'false', drafts: '0', questions: '0', ops: '0',
        customers: '0', vendors: '0', creds: '0', external_creds: '0',
      }],
    });
    const ctx: AgentContext = {
      entityId: 'e1', entityName: 'Acme', tenantId: 't1', currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: RFC,
    };
    await getEntityStatus(ctx);
    const [sql] = mockQuery.mock.calls[0] as [string];
    expect(sql).toContain(jurisdiction.sqlSatTaxpayer('le'));
  });
});

describe('the acceptance grep: no tax_id_type comparison with rfc outside jurisdiction.ts', () => {
  it('finds none in src', () => {
    const root = join(__dirname, '../../../src');
    const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts'));
    const hits = files
      .filter((f) => !f.endsWith(join('jurisdiction', 'jurisdiction.ts')))
      .flatMap((f) =>
        readFileSync(join(root, f), 'utf8')
          .split('\n')
          .map((line, i) => ({ where: `${f}:${i + 1}`, line }))
          .filter(({ line }) => /tax_id_type\s*[!=]==?\s*'rfc'/.test(line))
      );
    expect(hits).toEqual([]);
  });
});
