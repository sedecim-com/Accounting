import { describe, it, expect } from 'vitest';
import {
  diotIdentityProblem,
  normalizeDiotValue,
  resolverTercero,
  type PoliticasDelTercero,
  type VendorDiotIdentity,
  type TerceroCrudo,
} from '../../../src/services/sat/diot/tercero.js';
import { RFC_GENERICO_NACIONAL } from '../../../src/services/sat/diot/rfc.js';
import { textIn } from '../../../src/utils/errors.js';

// ============================================================
// F07c · EL TERCERO, Y LAS DOS POLÍTICAS QUE LO DECIDEN
//
// La prueba que importa de un panel de políticas no es que la política se
// lea: es que contestarla CAMBIE la respuesta. Cada bloque de aquí corre la
// misma fila de proveedor con los dos valores y comprueba que salen dos cosas
// distintas.
// ============================================================

const proveedor = (o: Partial<TerceroCrudo> = {}): TerceroCrudo => ({
  vendorId: 'v1',
  nombre: 'Papelería del Centro SA de CV',
  taxId: 'ABC010101AA1',
  taxIdType: 'rfc',
  tipoTercero: null,
  tipoOperacion: null,
  idFiscalExtranjero: null,
  paisResidencia: null,
  nacionalidad: null,
  foreignJurisdiction: null,
  ...o,
});

const POR_OMISION: PoliticasDelTercero = {
  tipoOperacionPorOmision: '85',
  terceroSinRfc: 'bloquear',
  foreignOperationDefault: '07',
};

describe('el tipo de tercero', () => {
  it('infiere 04 de un RFC mexicano bien formado, que es la única inferencia segura', () => {
    const r = resolverTercero(proveedor(), POR_OMISION);
    expect(r.tercero).toMatchObject({ tipoTercero: '04', rfc: 'ABC010101AA1' });
    expect(r.tercero?.procedencia.tipoTercero).toBe('inferido');
  });

  it('respeta el tipo declarado por encima de la inferencia', () => {
    const r = resolverTercero(proveedor({ tipoTercero: '15' }), POR_OMISION);
    expect(r.tercero?.tipoTercero).toBe('15');
    expect(r.tercero?.procedencia.tipoTercero).toBe('declarado');
  });

  it('NO infiere 05 por la ausencia de RFC: no tener el dato no es una pista', () => {
    const r = resolverTercero(proveedor({ taxId: null }), POR_OMISION);
    expect(r.tercero).toBeNull();
    expect(r.hallazgos.map((h) => h.codigo)).toContain('DIOT-SIN-RFC');
  });
});

describe('el tercero extranjero (05)', () => {
  const extranjero = (o: Partial<TerceroCrudo> = {}) =>
    proveedor({
      tipoTercero: '05',
      taxId: null,
      idFiscalExtranjero: 'US-99-1234567',
      paisResidencia: 'USA',
      nacionalidad: 'Estadounidense',
      ...o,
    });

  it('se declara sin RFC: la DIOT lo identifica por su identificación fiscal', () => {
    const r = resolverTercero(extranjero(), POR_OMISION);
    expect(r.tercero).toMatchObject({
      tipoTercero: '05',
      idFiscalExtranjero: 'US-99-1234567',
      paisResidencia: 'USA',
      nacionalidad: 'Estadounidense',
    });
    expect(r.tercero?.rfc).toBeUndefined();
    // Y no lo tumba la política del RFC, que es lo que pasaría si el orden
    // fuese al revés: se pregunta primero el tipo, porque decide qué se exige.
    expect(r.hallazgos.filter((h) => h.severidad === 'bloqueante')).toHaveLength(0);
  });

  it('bloquea y dice cuál de los dos datos falta', () => {
    const r = resolverTercero(extranjero({ paisResidencia: null }), POR_OMISION);
    expect(r.tercero).toBeNull();
    const h = r.hallazgos.find((x) => x.codigo === 'DIOT-EXTRANJERO-INCOMPLETO');
    expect(h?.severidad).toBe('bloqueante');
    expect(textIn(h!.mensaje, 'en')).toContain('missing: country of residence.');
  });

  it('se declara sin nacionalidad: el layout 2025 no tiene ese campo (decision review #1516)', () => {
    const r = resolverTercero(extranjero({ nacionalidad: null }), POR_OMISION);
    expect(r.tercero).toMatchObject({ tipoTercero: '05', nacionalidad: '' });
    expect(r.hallazgos.filter((h) => h.severidad === 'bloqueante')).toHaveLength(0);
  });

  it('con el país ZZZ lleva el lugar de su jurisdicción', () => {
    const r = resolverTercero(extranjero({ paisResidencia: 'ZZZ', foreignJurisdiction: ' Isla Sintetica ' }), POR_OMISION);
    expect(r.tercero).toMatchObject({ paisResidencia: 'ZZZ', foreignJurisdiction: 'Isla Sintetica' });
  });
});

describe('diot_tercero_sin_rfc · contestarla cambia el resultado', () => {
  const rotos: Array<[string, Partial<TerceroCrudo>]> = [
    ['vacío', { taxId: null }],
    ['malformado', { taxId: 'ABC01' }],
    ['genérico', { taxId: RFC_GENERICO_NACIONAL }],
  ];

  it.each(rotos)('bloquear: con el RFC %s se niega y nombra al proveedor', (_caso, campos) => {
    const r = resolverTercero(proveedor(campos), { ...POR_OMISION, terceroSinRfc: 'bloquear' });
    expect(r.tercero).toBeNull();
    const h = r.hallazgos.find((x) => x.codigo === 'DIOT-SIN-RFC');
    expect(h?.severidad).toBe('bloqueante');
    expect(h?.politica).toBe('diot_tercero_sin_rfc');
    expect(textIn(h!.mensaje, 'en')).toContain('Papelería del Centro');
  });

  it.each(rotos)('declarar_global: con el RFC %s lo declara como 15 y avisa', (_caso, campos) => {
    const r = resolverTercero(proveedor(campos), {
      ...POR_OMISION,
      terceroSinRfc: 'declarar_global',
    });
    expect(r.tercero).toMatchObject({ tipoTercero: '15', rfc: RFC_GENERICO_NACIONAL });
    expect(r.tercero?.procedencia.tipoTercero).toBe('politica');
    const h = r.hallazgos.find((x) => x.codigo === 'DIOT-SIN-RFC-DECLARADO-GLOBAL');
    expect(h?.severidad).toBe('aviso');
    expect(textIn(h!.mensaje, 'en')).toContain('identifiable counterparty');
  });

  it('el genérico es el caso que el sistema NO veía: tiene forma de RFC', () => {
    const r = resolverTercero(proveedor({ taxId: RFC_GENERICO_NACIONAL }), POR_OMISION);
    expect(r.tercero).toBeNull();
  });

  it('avisa cuando un tercero global (15) arrastra el RFC real de un proveedor', () => {
    const r = resolverTercero(proveedor({ tipoTercero: '15' }), POR_OMISION);
    expect(r.hallazgos.map((h) => h.codigo)).toContain('DIOT-GLOBAL-CON-RFC');
    expect(r.tercero?.rfc).toBe(RFC_GENERICO_NACIONAL);
  });
});

describe('diot_tipo_operacion_por_omision · contestarla cambia el resultado', () => {
  it('85: lo declara con el cajón del catálogo y lo lista', () => {
    const r = resolverTercero(proveedor(), { ...POR_OMISION, tipoOperacionPorOmision: '85' });
    expect(r.tercero?.tipoOperacion).toBe('85');
    expect(r.tercero?.procedencia.tipoOperacion).toBe('politica');
    expect(r.hallazgos.map((h) => h.codigo)).toContain('DIOT-TIPO-OPERACION-POR-OMISION');
  });

  it('03: la misma fila sale con otro tipo', () => {
    const r = resolverTercero(proveedor(), { ...POR_OMISION, tipoOperacionPorOmision: '03' });
    expect(r.tercero?.tipoOperacion).toBe('03');
  });

  it('bloquear: se niega y explica que es un dato del proveedor, no de la factura', () => {
    const r = resolverTercero(proveedor(), { ...POR_OMISION, tipoOperacionPorOmision: 'bloquear' });
    expect(r.tercero).toBeNull();
    const h = r.hallazgos.find((x) => x.codigo === 'DIOT-TIPO-OPERACION-SIN-DECLARAR');
    expect(h?.severidad).toBe('bloqueante');
  });

  it('el tipo capturado gana sobre la política, y sin aviso', () => {
    const r = resolverTercero(proveedor({ tipoOperacion: '06' }), POR_OMISION);
    expect(r.tercero).toMatchObject({ tipoOperacion: '06' });
    expect(r.tercero?.procedencia.tipoOperacion).toBe('declarado');
    expect(r.hallazgos.map((h) => h.codigo)).not.toContain('DIOT-TIPO-OPERACION-POR-OMISION');
  });

  it('un valor de política fuera del catálogo se detiene, no se traduce', () => {
    const r = resolverTercero(proveedor(), { ...POR_OMISION, tipoOperacionPorOmision: '99' });
    expect(r.tercero).toBeNull();
    expect(r.hallazgos.map((h) => h.codigo)).toContain('DIOT-POLITICA-FUERA-DE-CATALOGO');
  });
});

describe('the 2025 operation-type catalogue (§3.1)', () => {
  const foreign = (o: Partial<TerceroCrudo> = {}) =>
    proveedor({
      tipoTercero: '05',
      taxId: null,
      idFiscalExtranjero: 'US-99-1234567',
      paisResidencia: 'USA',
      nacionalidad: 'Estadounidense',
      ...o,
    });

  it('a foreign supplier with no declared type takes the foreign default (07), not the national 85', () => {
    const r = resolverTercero(foreign(), POR_OMISION);
    expect(r.tercero).toMatchObject({ tipoTercero: '05', tipoOperacion: '07' });
    expect(r.hallazgos.find((h) => h.codigo === 'DIOT-TIPO-OPERACION-POR-OMISION')?.politica).toBe(
      'diot_default_operation_type_foreign'
    );
  });

  it('answering the foreign key changes the answer, and "block" refuses', () => {
    expect(resolverTercero(foreign(), { ...POR_OMISION, foreignOperationDefault: '03' }).tercero?.tipoOperacion).toBe('03');
    const blocked = resolverTercero(foreign(), { ...POR_OMISION, foreignOperationDefault: 'block' });
    expect(blocked.tercero).toBeNull();
    expect(blocked.hallazgos.map((h) => h.codigo)).toContain('DIOT-TIPO-OPERACION-SIN-DECLARAR');
    const national85 = resolverTercero(foreign(), { ...POR_OMISION, foreignOperationDefault: '85' });
    expect(national85.hallazgos.map((h) => h.codigo)).toContain('DIOT-POLITICA-FUERA-DE-CATALOGO');
  });

  it('a declared type the catalogue does not accept for that party type blocks at build time', () => {
    for (const [raw, type] of [
      [foreign({ tipoOperacion: '85' }), '85'],
      [foreign({ tipoOperacion: '06' }), '06'],
      [proveedor({ tipoOperacion: '07' }), '07'],
    ] as const) {
      const r = resolverTercero(raw, POR_OMISION);
      expect(r.tercero, type).toBeNull();
      const h = r.hallazgos.find((x) => x.codigo === 'DIOT-OPERATION-TYPE-NOT-ALLOWED');
      expect(h?.severidad).toBe('bloqueante');
      expect(textIn(h!.mensaje, 'en')).toContain(type);
    }
  });

  it('a national supplier can be declared, or defaulted, as 02 transfer of goods', () => {
    expect(resolverTercero(proveedor({ tipoOperacion: '02' }), POR_OMISION).tercero?.tipoOperacion).toBe('02');
    expect(resolverTercero(proveedor(), { ...POR_OMISION, tipoOperacionPorOmision: '02' }).tercero?.tipoOperacion).toBe('02');
    expect(resolverTercero(foreign({ tipoOperacion: '07' }), POR_OMISION).tercero?.tipoOperacion).toBe('07');
  });
});

describe('the writer of the DIOT identity checks it against the 2025 layout (decision review #1516)', () => {
  const NONE: VendorDiotIdentity = {
    tipo_tercero: null, tipo_operacion: null, id_fiscal_extranjero: null,
    pais_residencia: null, nacionalidad: null, foreign_tax_jurisdiction: null,
  };
  const FOREIGN: VendorDiotIdentity = { ...NONE, tipo_tercero: '05', tipo_operacion: '07', id_fiscal_extranjero: '12-3456789', pais_residencia: 'USA' };
  const problem = (o: Partial<VendorDiotIdentity>) => diotIdentityProblem({ ...NONE, ...o });

  it('«not declared» and every §3.1 pair pass', () => {
    expect(problem({})).toBeNull();
    for (const op of ['02', '03', '06', '08', '85']) expect(problem({ tipo_tercero: '04', tipo_operacion: op })).toBeNull();
    for (const op of ['02', '03', '07']) expect(diotIdentityProblem({ ...FOREIGN, tipo_operacion: op })).toBeNull();
    expect(problem({ tipo_tercero: '15' })).toBeNull();
    expect(diotIdentityProblem({ ...FOREIGN, pais_residencia: 'ZZZ', foreign_tax_jurisdiction: 'Isla Sintetica' })).toBeNull();
  });

  it('names the column and the reason of each refusal', () => {
    const cases: Array<[Partial<VendorDiotIdentity>, string, string]> = [
      [{ tipo_tercero: '06' }, 'tipo_tercero', 'party_type_unknown'],
      [{ tipo_operacion: '87' }, 'tipo_operacion', 'operation_type_unknown'],
      [{ tipo_tercero: '15', tipo_operacion: '85' }, 'tipo_operacion', 'global_operation'],
      [{ ...FOREIGN, tipo_operacion: '85' }, 'tipo_operacion', 'operation_not_allowed'],
      [{ tipo_tercero: '04', tipo_operacion: '07' }, 'tipo_operacion', 'operation_not_allowed'],
      [{ ...FOREIGN, id_fiscal_extranjero: 'X'.repeat(41) }, 'id_fiscal_extranjero', 'too_long'],
      [{ ...FOREIGN, pais_residencia: 'MEX' }, 'pais_residencia', 'country_unknown'],
      [{ ...FOREIGN, pais_residencia: 'ZZZ' }, 'foreign_tax_jurisdiction', 'jurisdiction_missing'],
      [{ ...FOREIGN, foreign_tax_jurisdiction: 'Isla Sintetica' }, 'foreign_tax_jurisdiction', 'jurisdiction_without_zzz'],
      [{ ...FOREIGN, id_fiscal_extranjero: null }, 'id_fiscal_extranjero', 'foreign_incomplete'],
      [{ ...FOREIGN, pais_residencia: null }, 'pais_residencia', 'foreign_incomplete'],
    ];
    for (const [o, field, reason] of cases) {
      const p = problem(o);
      expect(p?.field, reason).toBe(field);
      expect(p?.message.key).toBe(`error.VALIDATION_ERROR.vendor.diot.${reason}`);
    }
    expect(textIn(problem({ ...FOREIGN, tipo_operacion: '85' })!.message, 'en')).toContain('accepts 02, 03, 07 for it (§3.1)');
  });

  it('an empty value is «not declared», and the country is a key in capitals', () => {
    expect(normalizeDiotValue('tipo_tercero', '  ')).toBeNull();
    expect(normalizeDiotValue('pais_residencia', ' usa ')).toBe('USA');
    expect(normalizeDiotValue('foreign_tax_jurisdiction', ' Isla ')).toBe('Isla');
  });
});
