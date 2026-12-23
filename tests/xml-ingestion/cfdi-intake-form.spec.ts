import { describe, it, expect } from 'vitest';
import { CFDIParser } from '../../src/services/xml-ingestion/cfdi-parser.js';
import { emptyReading, readXml } from '../../src/services/sat-census/census.js';
import { ValidationError } from '../../src/utils/errors.js';

// What a CFDI must look like to come in: its UUID in the official form, kept in
// one letter case, and no character XML 1.0 does not allow. The XML of a row
// already stored is still read: only what comes in is held to it.

const UPPER = 'A1B2C3D4-E5F6-4A7B-8C9D-E0F1A2B3C4D5';

const xmlOf = (over: { uuid?: string; description?: string } = {}): string => `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" Version="4.0" Fecha="2026-10-05T10:00:00" Moneda="MXN"
  SubTotal="100.00" Total="116.00" TipoDeComprobante="I" MetodoPago="PUE" FormaPago="03" LugarExpedicion="06000">
  <cfdi:Emisor Rfc="BBB010101BB1" Nombre="Proveedor" RegimenFiscal="601"/>
  <cfdi:Receptor Rfc="AAA010101AAA" Nombre="Cliente" UsoCFDI="G03"/>
  <cfdi:Conceptos><cfdi:Concepto ClaveProdServ="01010101" ClaveUnidad="E48" Cantidad="1"
    Descripcion="${over.description ?? 'Servicio'}" ValorUnitario="100.00" Importe="100.00" ObjetoImp="02"/></cfdi:Conceptos>
  <cfdi:Impuestos TotalImpuestosTrasladados="16.00"><cfdi:Traslados>
    <cfdi:Traslado Base="100.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="16.00"/>
  </cfdi:Traslados></cfdi:Impuestos>
  <cfdi:Complemento><tfd:TimbreFiscalDigital xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="1.1"
    UUID="${over.uuid ?? UPPER}" FechaTimbrado="2026-10-05T10:01:00" SelloCFD="x" NoCertificadoSAT="1" SelloSAT="y"/>
  </cfdi:Complemento>
</cfdi:Comprobante>`;

const parser = new CFDIParser();
const refusalOf = (xml: string): ValidationError => {
  try {
    parser.parseIncoming(xml);
  } catch (err) {
    return err as ValidationError;
  }
  throw new Error('it was not refused');
};

describe('the UUID of a CFDI', () => {
  it.each([UPPER, UPPER.toLowerCase()])('written %s it reads in upper case', (uuid) => {
    expect(parser.parseIncoming(xmlOf({ uuid })).timbreFiscalDigital?.uuid).toBe(UPPER);
    expect(parser.parse(xmlOf({ uuid })).timbreFiscalDigital?.uuid).toBe(UPPER);
  });

  it.each([
    ['no hyphens', UPPER.replace(/-/g, '')], ['a digit more', `${UPPER}0`], ['a letter out of range', UPPER.replace('A1', 'Z1')],
    ['a space inside', UPPER.replace('-', ' ')],
  ])('with %s the CFDI is refused by key', (_what, uuid) => {
    const refused = refusalOf(xmlOf({ uuid }));
    expect(refused).toBeInstanceOf(ValidationError);
    expect(refused.messageKey).toEqual({ key: 'error.VALIDATION_ERROR.cfdi.uuid_form', params: { uuid } });
  });

  it('a CFDI with no stamp still gets the answer of validate()', () => {
    const cfdi = parser.parseIncoming(xmlOf().replace(/<cfdi:Complemento>[\s\S]*<\/cfdi:Complemento>/, ''));
    expect(parser.validate(cfdi).errors).toEqual(['Missing UUID (TimbreFiscalDigital)']);
  });
});

describe('a character XML 1.0 does not allow', () => {
  it.each([['as it is', '\u001b'], ['as a reference', '&#27;']])('%s: the CFDI is refused by key, and named', (_how, ch) => {
    const xml = xmlOf({ description: `Servicio${ch}[0m` });
    const refused = refusalOf(xml);
    expect(refused).toBeInstanceOf(ValidationError);
    expect(refused.messageKey).toEqual({
      key: 'error.VALIDATION_ERROR.cfdi.forbidden_character', params: { character: 'U+001B' },
    });
    for (const language of ['en', 'es'] as const) expect(refused.localized(language)).toContain('U+001B');
    // The XML of a row that is already stored is read all the same.
    expect(parser.parse(xml).conceptos).toHaveLength(1);
  });

  it('the SAT census does not enter it either', () => {
    const into = emptyReading();
    expect(readXml(xmlOf({ description: 'a\u0007b' }), 'AAA010101AAA', into, 'one.xml')).toBeNull();
    expect(into.rows).toEqual([]);
    expect(into.invalid.map((i) => i.key)).toEqual(['ingest.census.invalid.xml']);
  });

  it('a line break or a tab in a description is allowed, and reads as a space', () => {
    expect(parser.parseIncoming(xmlOf({ description: 'one&#10;two\tthree' })).conceptos[0].descripcion).toBe('one two three');
  });
});
