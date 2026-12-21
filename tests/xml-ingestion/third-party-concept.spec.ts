import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn() }));

import { CFDIParser } from '../../src/services/xml-ingestion/cfdi-parser.js';
import { extractFacts } from '../../src/services/xml-ingestion/cfdi-facts.js';
import { classifyXml } from '../../src/services/xml-ingestion/cfdi-classifier.js';
import { decisionsFor } from '../../src/services/xml-ingestion/cfdi-decisions.js';
import { ROLE_MAP, UNSEEDED_ROLES, cuentasRequeridasPara, rolesPara } from '../../src/services/xml-ingestion/account-roles-seed.js';
import { C_CODAGRUP } from '../../src/services/accounting/sat-agrupadores-catalogo.js';
import { seedLawReader } from '../helpers/seed-law-reader.js';

// ============================================================
// MNE-001-1003 (#1318) · THE PARSER NAMES THE THIRD-PARTY NODE.
//
// `por_cuenta_terceros` applies when the facts name the Terceros complement
// (cfdi-decisions.ts), and the parser named no such thing: a received CFDI
// billed on behalf of a third party entered as the entity's own expense and
// nobody was asked. CFDI 4.0 says it in the node ACuentaTerceros of each
// Concepto (cfdv40.xsd:309, RfcACuentaTerceros and NombreACuentaTerceros
// required); CFDI 3.3 said it with the concept complement PorCuentadeTerceros
// (terceros11.xsd, attributes `rfc` required and `nombre` optional), which
// lives in the Concepto's ComplementoConcepto. Synthetic data only.
// ============================================================

const XML = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/ask-a-cuenta-terceros.xml'), 'utf-8');
const ENTITY_RFC = 'XAXX010101000';
const ISSUER_RFC = 'GIC050505GI5';
const THIRD_PARTY = { rfc: 'COB070707CB7', name: 'Comercializadora del Bajio SA de CV' };

/** The same CFDI with no third-party node: the plain expense it was read as before. */
const PLAIN = XML.replace(/\s*<cfdi:ACuentaTerceros [^>]*\/>/, '');

/** The same CFDI, 3.3, with the concept complement of terceros11.xsd instead of the 4.0 node. */
const LEGACY = XML.replace('xmlns:cfdi="http://www.sat.gob.mx/cfd/4"', 'xmlns:cfdi="http://www.sat.gob.mx/cfd/3" xmlns:terceros="http://www.sat.gob.mx/terceros"')
  .replace('Version="4.0"', 'Version="3.3"')
  .replace(
    /<cfdi:ACuentaTerceros [^>]*\/>/,
    `<cfdi:ComplementoConcepto><terceros:PorCuentadeTerceros version="1.1" rfc="${THIRD_PARTY.rfc}" nombre="${THIRD_PARTY.name}">` +
      '<terceros:Impuestos/></terceros:PorCuentadeTerceros></cfdi:ComplementoConcepto>'
  );

const SEEDED = new Map(Object.entries(ROLE_MAP).map(([role, code]) => [role, { code, name: `Account ${code}` }]));

const classify = (xml: string, extra: Record<string, unknown> = {}) =>
  classifyXml(xml, {
    entityId: 'e1', entityRfc: ENTITY_RFC, roleMap: SEEDED, satStatus: 'vigente', vendorExists: true, periodOpen: true,
    readLegalParameter: seedLawReader, ...extra,
  });

const entry = (c: Awaited<ReturnType<typeof classify>>) => c.lines.map((l) => `${l.accountCode} ${l.debit ?? 0}/${l.credit ?? 0}`);

describe('the parser reads who the operation is on behalf of', () => {
  const parser = new CFDIParser();

  it('CFDI 4.0: the concept keeps its ACuentaTerceros as onBehalfOf, and the CFDI names the Terceros complement', () => {
    const cfdi = parser.parse(XML);
    expect(cfdi.conceptos[0].onBehalfOf).toEqual(THIRD_PARTY);
    expect(cfdi.complementos.find((c) => c.type === 'Terceros')?.data).toEqual({ thirdParties: [THIRD_PARTY] });
    expect(parser.validate(cfdi)).toEqual({ valid: true, errors: [] });
  });

  it('CFDI 3.3: the concept complement PorCuentadeTerceros says the same', () => {
    const cfdi = parser.parse(LEGACY);
    expect(cfdi.conceptos[0].onBehalfOf).toEqual(THIRD_PARTY);
    expect(cfdi.complementos.map((c) => c.type)).toContain('Terceros');
  });

  it('a CFDI with neither names no Terceros complement', () => {
    const cfdi = parser.parse(PLAIN);
    expect(cfdi.conceptos[0].onBehalfOf).toBeUndefined();
    expect(cfdi.complementos.map((c) => c.type)).toEqual(['TimbreFiscalDigital']);
  });

  it('two concepts for the same third party name it once; two third parties are both named', () => {
    const concept = /<cfdi:Concepto [\s\S]*?<\/cfdi:Concepto>/.exec(XML)![0];
    const other = concept.replace(THIRD_PARTY.rfc, 'OTR080808OT8').replace(THIRD_PARTY.name, 'Otro Tercero SA de CV');
    const twice = parser.parse(XML.replace(concept, concept + concept));
    expect(twice.complementos.find((c) => c.type === 'Terceros')?.data).toEqual({ thirdParties: [THIRD_PARTY] });
    const two = parser.parse(XML.replace(concept, concept + other));
    expect(two.complementos.find((c) => c.type === 'Terceros')?.data).toEqual({
      thirdParties: [THIRD_PARTY, { rfc: 'OTR080808OT8', name: 'Otro Tercero SA de CV' }],
    });
  });
});

describe('por_cuenta_terceros is asked', () => {
  const parser = new CFDIParser();

  it('of a received CFDI with the node, and its question names the third party', () => {
    const facts = extractFacts(parser.parse(XML), ENTITY_RFC);
    const asked = decisionsFor(facts).find((d) => d.id === 'por_cuenta_terceros');
    expect(asked).toBeDefined();
    expect(asked!.context(facts)).toContain(`${THIRD_PARTY.rfc} ${THIRD_PARTY.name}`);
  });

  it('never of the issuer: the decision is the receiver\'s', () => {
    const facts = extractFacts(parser.parse(XML), ISSUER_RFC);
    expect(decisionsFor(facts).map((d) => d.id)).not.toContain('por_cuenta_terceros');
  });

  it('nor of the same CFDI without the node', () => {
    const facts = extractFacts(parser.parse(PLAIN), ENTITY_RFC);
    expect(decisionsFor(facts).map((d) => d.id)).not.toContain('por_cuenta_terceros');
  });
});

describe('the classifier holds it until a person answers', () => {
  it('unanswered: it waits on por_cuenta_terceros, so nothing posts as the entity\'s own expense', async () => {
    const c = await classify(XML);
    expect(c.verdict).toBe('needs_input');
    expect(c.decisions.filter((d) => d.id === 'por_cuenta_terceros')).toHaveLength(1);
    // Before MNE-001-1003 the same CFDI was ready, on 6100.
    expect((await classify(PLAIN)).verdict).toBe('ready');
  });

  it('answered «gasto»: the plain expense, its IVA parked as any expense\'s', async () => {
    const c = await classify(XML, { answers: { por_cuenta_terceros: 'gasto' } });
    expect(c.verdict).toBe('ready');
    expect(entry(c)).toEqual(['6100 2000/0', '1135 320/0', '2110 0/2320']);
  });

  it('answered «cxc_tercero» on the seeded Mexican chart: the third party owes the whole CFDI, its IVA included, on 1175 with no mapping by hand', async () => {
    const c = await classify(XML, { answers: { por_cuenta_terceros: 'cxc_tercero' } });
    expect(c.verdict).toBe('ready');
    expect(entry(c)).toEqual(['1175 2320/0', '2110 0/2320']);
    expect(c.lines.map((l) => l.accountCode)).not.toContain(ROLE_MAP.cxc);
  });

  it('answered «cxc_tercero» where no account carries cxc_terceros (an entity seeded before it): held naming the role', async () => {
    const before = new Map(SEEDED);
    before.delete('cxc_terceros');
    const c = await classify(XML, { answers: { por_cuenta_terceros: 'cxc_tercero' }, roleMap: before });
    expect(c.verdict).toBe('needs_input');
    expect(c.missingRoles).toEqual(['cxc_terceros']);
    expect(c.lines.map((l) => l.accountCode)).not.toContain(ROLE_MAP.cxc);
  });

  it('answered «cxc_tercero» with cxc_terceros repointed by an administrator: the entry follows the account it points to', async () => {
    const mapped = new Map(SEEDED).set('cxc_terceros', { code: '1176', name: 'Deudores por cuenta de terceros' });
    const c = await classify(XML, { answers: { por_cuenta_terceros: 'cxc_tercero' }, roleMap: mapped });
    expect(c.verdict).toBe('ready');
    expect(entry(c)).toEqual(['1176 2320/0', '2110 0/2320']);
  });
});

describe('the seed of cxc_terceros (owner\'s decision of 21 Dec 2026)', () => {
  it('Mexican books map it to 1175, an asset under 1100 born with the SAT grouping code 107.05, never the customers\' 1120', () => {
    expect(ROLE_MAP.cxc_terceros).toBe('1175');
    expect(UNSEEDED_ROLES).not.toContain('cxc_terceros');
    expect(cuentasRequeridasPara(true).find((a) => a.code === '1175')).toMatchObject({
      name: 'Otros Deudores Diversos', account_type: 'asset', normal_balance: 'debit', parent: '1100', groupingCode: '107.05',
    });
    expect(C_CODAGRUP.find((g) => g.codigo === '107.05')?.nombre).toBe('Otros deudores diversos');
  });

  it('other books get neither the role nor the account: a CFDI is Mexican', () => {
    expect(rolesPara(false).cxc_terceros).toBeUndefined();
    expect(cuentasRequeridasPara(false).map((a) => a.code)).not.toContain('1175');
  });
});
