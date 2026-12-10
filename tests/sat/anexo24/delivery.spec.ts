import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SAT_FILE_KEYS,
  deliveryStem,
  deliveryXmlName,
  deliveryZipName,
  deliveryZip,
} from '../../../src/services/sat/anexo24/delivery.js';
import { ANIO_MAXIMO, ANIO_MINIMO, nombreDelArchivo } from '../../../src/services/sat/anexo24/balanza-xml.js';
import { nombreDelArchivoDePolizas } from '../../../src/services/sat/anexo24/polizas-xml.js';
import { nombreDelArchivoAuxiliar } from '../../../src/services/sat/anexo24/polizas-auxiliar-xml.js';
import { readZip } from '../../../src/services/sat-census/zip-reader.js';

// MNE-001-905 (#608) · The names of the Anexo 24 files, against the SAT's own
// text: «Preguntas frecuentes de contabilidad electrónica», question 5, on the
// SAT's site at gob.mx
// (https://www.gob.mx/sat/acciones-y-programas/contabilidad_electronica_preguntas_buzon,
// read 2026-12-09): «deben nombrarse: RFC Ejercicio Periodo Clave Extensión».
// One case per file, each quoting the line of that text that names its key.

const PERIOD = { rfc: 'AAA010101AAA', anio: 2026, mes: '02' };
const SAT_PERIOD = { rfc: 'AAA010101AAA', year: 2026, month: '02' };

describe('the file names of the Anexo 24 (SAT FAQ, question 5)', () => {
  it('«Caracteres CT que identifican el Catálogo de cuentas»', () => {
    expect(SAT_FILE_KEYS.chart).toBe('CT');
    expect(deliveryXmlName(SAT_PERIOD, 'chart')).toBe('AAA010101AAA202602CT.XML');
    expect(deliveryZipName(SAT_PERIOD, 'chart')).toBe('AAA010101AAA202602CT.zip');
  });

  it('«Caracteres BN que identifican a las balanzas de comprobación con información normal»', () => {
    expect(SAT_FILE_KEYS.trialBalanceNormal).toBe('BN');
    expect(nombreDelArchivo({ ...PERIOD, tipoEnvio: 'N' })).toBe('AAA010101AAA202602BN.XML');
    expect(deliveryZipName(SAT_PERIOD, 'trialBalanceNormal')).toBe('AAA010101AAA202602BN.zip');
  });

  it('«Caracteres BC que identifican a las balanzas de comprobación con información complementaria»', () => {
    expect(SAT_FILE_KEYS.trialBalanceAmended).toBe('BC');
    expect(nombreDelArchivo({ ...PERIOD, mes: '13', tipoEnvio: 'C' })).toBe('AAA010101AAA202613BC.XML');
  });

  it('«Caracteres PL que identifican las Pólizas del periodo»', () => {
    expect(SAT_FILE_KEYS.journal).toBe('PL');
    expect(nombreDelArchivoDePolizas(PERIOD)).toBe('AAA010101AAA202602PL.XML');
  });

  it('«Caracteres XC que identifican el Auxiliar de cuenta o subcuenta»', () => {
    expect(SAT_FILE_KEYS.accountSubledger).toBe('XC');
    expect(nombreDelArchivoAuxiliar(PERIOD, 'accounts')).toBe('AAA010101AAA202602XC.XML');
  });

  it('«Caracteres XF que identifican el Auxiliar de folios»', () => {
    expect(SAT_FILE_KEYS.folioSubledger).toBe('XF');
    expect(nombreDelArchivoAuxiliar(PERIOD, 'folios')).toBe('AAA010101AAA202602XF.XML');
  });

  it('«12 o 13 caracteres» of RFC, «4 caracteres» of year, «2 caracteres» of month', () => {
    expect(deliveryStem({ rfc: 'AAA010101AAA', year: 2026, month: 2 }, 'chart')).toBe('AAA010101AAA202602CT');
    expect(deliveryStem({ rfc: 'AAAA010101AAA', year: 2026, month: '13' }, 'trialBalanceNormal')).toBe(
      'AAAA010101AAA202613BN'
    );
  });
});

describe('the range of Anio is the one of the SAT XSDs', () => {
  const root = path.resolve(__dirname, '../../../src/services/sat/anexo24/xsd/ContabilidadE/1_3');
  const schemas = [
    'CatalogoCuentas/CatalogoCuentas_1_3.xsd',
    'BalanzaComprobacion/BalanzaComprobacion_1_3.xsd',
    'PolizasPeriodo/PolizasPeriodo_1_3.xsd',
    'AuxiliarCtas/AuxiliarCtas_1_3.xsd',
    'AuxiliarFolios/AuxiliarFolios_1_3.xsd',
  ];

  it.each(schemas)('%s bounds Anio at ANIO_MINIMO and ANIO_MAXIMO', (file) => {
    const xsd = fs.readFileSync(path.join(root, file), 'utf8');
    const bounds = /name="Anio"[\s\S]*?<\/xs:attribute>/.exec(xsd)?.[0] ?? '';
    expect(bounds).toContain(`<xs:minInclusive value="${ANIO_MINIMO}"/>`);
    expect(bounds).toContain(`<xs:maxInclusive value="${ANIO_MAXIMO}"/>`);
  });
});

describe('the ZIP the SAT asks for (FAQ questions 5 and 40)', () => {
  const xml = Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<BCE:Balanza Version="1.3" Anio="2026"/>', 'utf8');

  it('holds one entry, the XML under its SAT name, with the same bytes and hash', () => {
    const zip = deliveryZip('AAA010101AAA202602BN.XML', xml);
    const entries = readZip(zip);
    expect(entries.map((e) => e.name)).toEqual(['AAA010101AAA202602BN.XML']);
    expect(entries[0].data.equals(xml)).toBe(true);
    expect(createHash('sha256').update(entries[0].data).digest('hex')).toBe(
      createHash('sha256').update(xml).digest('hex')
    );
  });

  it('is the same bytes on every build: no clock inside', () => {
    expect(deliveryZip('A.XML', xml).equals(deliveryZip('A.XML', xml))).toBe(true);
  });
});
