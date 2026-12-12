import { describe, it, expect } from 'vitest';
import {
  bancoEnCatalogo,
  codeInOfficialList,
  contarHallazgos,
  correrVerificaciones,
  estadoDeBanco,
  nationalUuids,
  originCfdiWithoutNode,
  POLIZA_CHECK_NAMES,
  textoNormalizado,
  polizaConDineroSinRastro,
  polizaCuadra,
  renglonConUnSoloLado,
  totalesDePolizas,
  uuidDeComprobante,
  type CatalogoDeBancos,
} from '../../../src/services/sat/anexo24/polizas-invariantes.js';
import type { Poliza, Transaccion } from '../../../src/services/sat/anexo24/polizas-xml.js';

// ============================================================
// F07d · LAS INVARIANTES DE LAS PÓLIZAS, SIN BASE.
//
// El modelo es el de `balanza-invariantes.spec.ts`: funciones de datos a
// hallazgos, así que el caso raro cuesta cuatro líneas en vez de una entidad
// sembrada. Las dos trampas que este archivo existe para cazar:
//
//   1. UNA PÓLIZA PUEDE CUADRAR EN EL MAYOR Y NO EN EL ARCHIVO. El libro son
//      cuatro decimales y el Anexo 24 dos; el redondeo va por renglón y la
//      autoridad suma lo que se le entregó.
//   2. SIN CATÁLOGO DE BANCOS NO SE PUEDE AFIRMAR NADA. Ni aprobar ni
//      rechazar: decirlo. Es la lección de F07a con el c_CodAgrup.
// ============================================================

const t = (over: Partial<Transaccion> = {}): Transaccion => ({
  numCta: '1120',
  desCta: 'Bancos',
  concepto: 'x',
  debe: '0.00',
  haber: '100.00',
  ...over,
});

const p = (over: Partial<Poliza> = {}): Poliza => ({
  numUnIdenPol: 'JE-1',
  fecha: '2026-02-10',
  concepto: 'x',
  transacciones: [t({ debe: '100.00', haber: '0.00', numCta: '5100' }), t()],
  ...over,
});

const SIN_CATALOGO: CatalogoDeBancos = { sembrado: false, claves: new Set() };
const CON_CATALOGO: CatalogoDeBancos = { sembrado: true, claves: new Set(['002', '012']) };

describe('la póliza cuadra EN LAS CIFRAS DEL ARCHIVO', () => {
  it('una póliza equilibrada no produce hallazgo', () => {
    expect(polizaCuadra([p()])).toEqual([]);
  });

  it('EL REDONDEO POR RENGLÓN puede romper lo que el mayor tenía cuadrado', () => {
    // En el libro: 0.005 + 0.005 al debe = 0.01 al haber. Cuadra exacto.
    // En el archivo, redondeando CADA renglón a dos decimales: 0.01 + 0.01
    // frente a 0.01. La autoridad rehace la suma sobre estas cifras.
    const rota = p({
      transacciones: [
        t({ numCta: '5100', debe: '0.01', haber: '0.00' }),
        t({ numCta: '5200', debe: '0.01', haber: '0.00' }),
        t({ numCta: '1120', debe: '0.00', haber: '0.01' }),
      ],
    });
    const hs = polizaCuadra([rota]);
    expect(hs).toHaveLength(1);
    expect(hs[0].severity).toBe('blocking');
    expect(hs[0].referencia).toBe('JE-1');
    // El hallazgo trae la diferencia DENTRO, no sólo el veredicto.
    expect(hs[0].detalle).toContain('0.01');
  });
});

describe('la póliza que mueve dinero y no dice por dónde', () => {
  it('nombra la póliza POR SU NÚMERO, que es lo que el contador busca', () => {
    const hs = polizaConDineroSinRastro([
      { numUnIdenPol: 'JE-2026-0007', motivo: 'el pago VPMT-3 no tiene cuenta destino capturada' },
    ]);
    expect(hs).toHaveLength(1);
    expect(hs[0].referencia).toBe('JE-2026-0007');
    expect(hs[0].detalle).toContain('VPMT-3');
  });

  it('BLOQUEA by default: the default of anexo24_voucher_money_without_trace is block', () => {
    const hs = polizaConDineroSinRastro([{ numUnIdenPol: 'JE-1', motivo: 'x', withoutRegisteredPayment: true }]);
    expect(hs[0].severity).toBe('blocking');
    expect(hs[0].detalle).toContain('anexo24_voucher_money_without_trace');
  });

  it('"warn" only warns for money with NO registered payment; a payment that lacks data still blocks', () => {
    const hs = polizaConDineroSinRastro(
      [
        { numUnIdenPol: 'JE-FEE', motivo: 'source_type bank_reconciliation', withoutRegisteredPayment: true },
        { numUnIdenPol: 'JE-PAY', motivo: 'el pago VPMT-3 no tiene cuenta destino capturada' },
      ],
      'warn'
    );
    expect(hs.map((h) => [h.referencia, h.severity])).toEqual([
      ['JE-FEE', 'warning'],
      ['JE-PAY', 'blocking'],
    ]);
  });

  it('the remedy follows the cause: a datum on the payment, or one on the counterparty record', () => {
    const [onPayment, onRecord, noCause] = polizaConDineroSinRastro([
      {
        numUnIdenPol: 'JE-PAY',
        motivo: 'el pago VPMT-3 no tiene cuenta destino capturada',
        completedBy: 'payment trace record VPMT-3 --to-account <cuenta> --reason <motivo>',
      },
      {
        numUnIdenPol: 'JE-VND',
        motivo: 'el beneficiario del pago VPMT-4 no tiene RFC capturado',
        missingOnRecord: 'el registro del proveedor «Fletes del Norte» (id v-1)',
      },
      { numUnIdenPol: 'JE-ODD', motivo: 'el asiento dice venir de un pago y no dice de cuál' },
    ]);
    // MNE-001-568: the payment is completed where it is, never captured again.
    expect(onPayment.detalle).toContain(
      'Complétalo en el pago ya registrado (`payment trace record VPMT-3 --to-account <cuenta> --reason <motivo>`)'
    );
    expect(onPayment.detalle).not.toContain('payment create');
    // With no cause, nothing is prescribed rather than a command that fixes nothing.
    expect(noCause.severity).toBe('blocking');
    expect(noCause.detalle).not.toMatch(/payment create|payment trace|bank account edit/);
    expect(noCause.detalle).toMatch(/pidió las pólizas\.$/);
    // Reversing and paying again leaves the record as it was: two blocking
    // entries where there was one. The remedy must not send anyone there.
    expect(onRecord.severity).toBe('blocking');
    expect(onRecord.detalle).not.toContain('payment create');
    expect(onRecord.detalle).toContain('falta en el registro del proveedor «Fletes del Norte» (id v-1)');
  });

  it('the remedy follows the cause: a bank account without its code, or a datum no command completes', () => {
    const [onAccount, noCommand] = polizaConDineroSinRastro([
      {
        numUnIdenPol: 'JE-ACC',
        motivo: 'el cheque 30001 sale de una cuenta sin clave c_Banco, y el nodo Cheque exige BanEmisNal',
        missingOnBankAccount: 'la cuenta bancaria «Operativa» (id ba-1)',
      },
      {
        numUnIdenPol: 'JE-RCP',
        motivo: 'el banco del cliente no está capturado, y el nodo Transferencia exige BancoOriNal',
        noCommandFixes: '`receipt record` no tiene dónde capturarlo',
      },
    ]);
    expect(onAccount.severity).toBe('blocking');
    expect(onAccount.detalle).toContain('falta en la cuenta bancaria «Operativa» (id ba-1)');
    expect(onAccount.detalle).toContain('bank account edit <cuenta> --sat-bank-code');
    expect(onAccount.detalle).not.toContain('payment create');
    expect(noCommand.severity).toBe('blocking');
    expect(noCommand.detalle).toContain('Hoy ningún comando lo completa: `receipt record` no tiene dónde capturarlo');
    expect(noCommand.detalle).not.toContain('payment create');
  });

  // MNE-001-502: an account with no code has two ways out, and only a person takes the second.
  it('an account without its code names both ways out; another datum of the account names only its own flag', () => {
    const [noCode, longName] = polizaConDineroSinRastro([
      {
        numUnIdenPol: 'JE-ACC',
        motivo: 'el cheque 30001 sale de una cuenta sin clave c_Banco, y el nodo Cheque exige BanEmisNal',
        missingOnBankAccount: 'la cuenta bancaria «Operativa» (id ba-1)',
      },
      {
        numUnIdenPol: 'JE-EXT',
        motivo: 'el cheque 30002 sale de una cuenta de banco extranjero cuyo nombre tiene 151 caracteres',
        missingOnBankAccount: 'la cuenta bancaria «Nueva York» (id ba-2)',
        bankAccountFlag: '--bank <nombre de hasta 150 caracteres>',
      },
    ]);
    expect(noCode.detalle).toContain(
      'El dato falta en la cuenta bancaria «Operativa» (id ba-1), no en el pago: captura su clave ' +
        '(`bank account edit <cuenta> --sat-bank-code <clave>`) o, si su banco no reside en México, márcala ' +
        '(`bank account edit <cuenta> --foreign-bank --reason <motivo>`), y vuelve a generar.'
    );
    expect(longName.detalle).toContain('(`bank account edit <cuenta> --bank <nombre de hasta 150 caracteres>`) y vuelve a generar.');
    expect(longName.detalle).not.toContain('--foreign-bank');
    expect(longName.detalle).not.toContain('--sat-bank-code');
  });

  it('sin nada que denunciar, no denuncia', () => {
    expect(polizaConDineroSinRastro([])).toEqual([]);
  });
});

describe('la clave de banco contra el c_Banco', () => {
  const conPago = (clave: string): Poliza =>
    p({
      transacciones: [
        t({
          pagos: [
            {
              clase: 'transferencia',
              bancoOriNal: '012',
              ctaDest: '002180009876543210',
              bancoDestNal: clave,
              fecha: '2026-02-10',
              benef: 'X',
              rfc: 'AAA010101AAA',
              monto: '100.00',
            },
          ],
        }),
      ],
    });

  it('los tres estados están separados, y `sin_clave` no es `fuera_de_catalogo`', () => {
    expect(estadoDeBanco('012', CON_CATALOGO)).toBe('valido');
    expect(estadoDeBanco('999', CON_CATALOGO)).toBe('fuera_de_catalogo');
    expect(estadoDeBanco('012', SIN_CATALOGO)).toBe('sin_catalogo');
    expect(estadoDeBanco('', CON_CATALOGO)).toBe('sin_clave');
    expect(estadoDeBanco(undefined, CON_CATALOGO)).toBe('sin_clave');
  });

  it('con catálogo sembrado, una clave que no está BLOQUEA', () => {
    // 072 is on the XSD's list and not on this seeded one. (999 used to be
    // the example; since MNE-001-401 a bare 999 also warns on its own.)
    const hs = bancoEnCatalogo([conPago('072')], CON_CATALOGO);
    expect(hs).toHaveLength(1);
    expect(hs[0].severity).toBe('blocking');
    expect(hs[0].detalle).toContain('072');
  });

  it('SIN CATÁLOGO NO APRUEBA EN SILENCIO: avisa de que no miró nada', () => {
    // Éste es el caso real hoy: la 064 creó `sat_bancos` VACÍA. Aprobar
    // cualquier cadena de tres caracteres porque la tabla está vacía es
    // inventarse una respuesta, igual que rechazarla.
    const hs = bancoEnCatalogo([conPago('012')], SIN_CATALOGO);
    expect(hs).toHaveLength(1);
    expect(hs[0].severity).toBe('warning');
    expect(hs[0].detalle).toContain('sat_bancos');
    expect(hs[0].detalle).toContain('no se miraron');
    // The XSD list was checked; only the seeded list in force was not.
    expect(hs[0].detalle).not.toContain('SIN VALIDAR');
    expect(hs[0].detalle).toContain('XSD');
  });

  it('a code off the XSD c_Banco blocks and names the entry, even with no seeded catalog', () => {
    const hs = bancoEnCatalogo([p({ ...conPago('003'), numUnIdenPol: 'JE-7' })], SIN_CATALOGO);
    // The origin code is on the XSD list, so it gets the one «not checked
    // against sat_bancos» warning; the off-list destination is the block.
    expect(hs.filter((h) => h.severity === 'warning')).toHaveLength(1);
    const blocking = hs.filter((h) => h.severity === 'blocking');
    expect(blocking).toHaveLength(1);
    expect(blocking[0].referencia).toBe('JE-7');
    expect(blocking[0].detalle).toContain('PLZ:Transferencia/@BancoDestNal = «003»');
    expect(blocking[0].detalle).toContain('CatalogosParaEsqContE.xsd');
  });

  it('a code off both the XSD and the seeded list is reported once, for the XSD', () => {
    const hs = bancoEnCatalogo([conPago('003')], CON_CATALOGO);
    expect(hs).toHaveLength(1);
    expect(hs[0].detalle).toContain('c_Banco de');
  });

  it('el aviso de «no hay catálogo» sale UNA vez, no una por póliza', () => {
    const hs = bancoEnCatalogo([conPago('012'), conPago('002'), conPago('072')], SIN_CATALOGO);
    expect(hs).toHaveLength(1);
  });

  it('con catálogo sembrado y clave válida, no dice nada', () => {
    expect(bancoEnCatalogo([conPago('012')], CON_CATALOGO)).toEqual([]);
  });

  // MNE-001-401 (#532): 999 is «N/A» in c_Banco. With the foreign bank's name
  // it declares a foreign bank; alone it names no bank, so it warns.
  const PUBLISHED: CatalogoDeBancos = { sembrado: true, claves: new Set(['002', '012', '999']) };
  const foreignTransfer = (ext: string | undefined): Poliza =>
    p({
      numUnIdenPol: 'JE-9',
      transacciones: [
        t({
          pagos: [
            {
              clase: 'transferencia',
              bancoOriNal: '012',
              ctaDest: 'GB29NWBK60161331926819',
              bancoDestNal: '999',
              ...(ext !== undefined ? { bancoDestExt: ext } : {}),
              fecha: '2026-02-10',
              benef: 'X',
              rfc: 'AAA010101AAA',
              monto: '100.00',
            },
          ],
        }),
      ],
    });

  it('a bare 999 warns once, naming the voucher and the missing name', () => {
    const hs = bancoEnCatalogo([foreignTransfer(undefined)], PUBLISHED);
    expect(hs).toHaveLength(1);
    expect(hs[0]).toMatchObject({ check: 'banco-en-catalogo', severity: 'warning', referencia: 'JE-9' });
    expect(hs[0].detalle).toContain('BancoDestNal="999" sin BancoDestExt');
    expect(hs[0].detalle).toContain('«N/A»');
  });

  it('999 with the foreign bank name says nothing', () => {
    expect(bancoEnCatalogo([foreignTransfer('Bank of Nowhere')], PUBLISHED)).toEqual([]);
    // A blank name is no name.
    expect(bancoEnCatalogo([foreignTransfer('  ')], PUBLISHED)).toHaveLength(1);
  });

  it('a cheque from 999 with no name warns for BanEmisExt', () => {
    const checkVoucher = p({
      numUnIdenPol: 'JE-10',
      transacciones: [t({ pagos: [{
        clase: 'cheque', num: '30101', banEmisNal: '999', ctaOri: '012180001234567895',
        fecha: '2026-02-10', benef: 'X', rfc: 'AAA010101AAA', monto: '100.00',
      }] })],
    });
    const hs = bancoEnCatalogo([checkVoucher], PUBLISHED);
    expect(hs).toHaveLength(1);
    expect(hs[0]).toMatchObject({ severity: 'warning', referencia: 'JE-10' });
    expect(hs[0].detalle).toContain('BanEmisNal="999" sin BanEmisExt');
  });

  it('with no seeded catalogue a bare 999 still gets its own warning, besides «no se miraron»', () => {
    const hs = bancoEnCatalogo([foreignTransfer(undefined)], SIN_CATALOGO);
    expect(hs).toHaveLength(2);
    expect(hs.every((h) => h.severity === 'warning')).toBe(true);
    expect(hs.filter((h) => h.referencia === 'JE-9')).toHaveLength(1);
  });
});

describe('the other closed lists of the XSD', () => {
  const withNodes = (over: Partial<Transaccion>): Poliza =>
    p({ numUnIdenPol: 'JE-8', transacciones: [t({ debe: '100.00', haber: '0.00', numCta: '5100' }), t(over)] });

  it('each off-list value blocks, names its entry, its node and its attribute', () => {
    const hs = codeInOfficialList([
      withNodes({
        comprobantes: [
          { clase: 'nacional', uuid: 'u', rfc: 'AAA010101AAA', montoTotal: '1.00', moneda: 'VES' },
          { clase: 'nacional_otro', serie: 'ABCDEFGHIJK', numFolio: '1', rfc: 'AAA010101AAA', montoTotal: '1.00' },
        ],
        pagos: [
          { clase: 'otro', metPagoPol: '28', fecha: '2026-02-10', benef: 'X', rfc: 'AAA010101AAA', monto: '1.00', moneda: 'BYN' },
          // Bank codes are banco-en-catalogo's, not this check's.
          { clase: 'cheque', num: '1', banEmisNal: '003', ctaOri: '1', fecha: '2026-02-10', benef: 'X', rfc: 'AAA010101AAA', monto: '1.00' },
        ],
      }),
    ]);
    expect(hs.map((h) => [h.check, h.severity, h.referencia])).toEqual(
      Array(4).fill(['code-in-official-list', 'blocking', 'JE-8'])
    );
    expect(hs.map((h) => h.detalle.split(' no está')[0])).toEqual([
      'PLZ:CompNal/@Moneda = «VES»',
      'PLZ:CompNalOtr/@CFD_CBB_Serie = «ABCDEFGHIJK»',
      'PLZ:OtrMetodoPago/@MetPagoPol = «28»',
      'PLZ:OtrMetodoPago/@Moneda = «BYN»',
    ]);
  });

  it('values on the lists say nothing', () => {
    expect(
      codeInOfficialList([
        withNodes({
          comprobantes: [{ clase: 'nacional_otro', serie: 'ABCDEFGHIJ', numFolio: '1', rfc: 'AAA010101AAA', montoTotal: '1.00', moneda: 'USD' }],
          pagos: [{ clase: 'otro', metPagoPol: '99', fecha: '2026-02-10', benef: 'X', rfc: 'AAA010101AAA', monto: '1.00', moneda: 'MXN' }],
        }),
      ])
    ).toEqual([]);
  });

  it('runs by default in the orchestrator', () => {
    const hs = correrVerificaciones({
      polizas: [withNodes({ pagos: [{ clase: 'otro', metPagoPol: '28', fecha: '2026-02-10', benef: 'X', rfc: 'AAA010101AAA', monto: '1.00' }] })],
      sinRastro: [],
      sinComprobante: [],
      bancos: CON_CATALOGO,
      validarUuids: false,
      normalizados: [],
    });
    expect(hs.map((h) => h.check)).toContain('code-in-official-list');
  });
});

describe('el UUID del comprobante', () => {
  const conUuid = (uuid: string): Poliza =>
    p({
      transacciones: [
        t({ comprobantes: [{ clase: 'nacional', uuid, rfc: 'AAA010101AAA', montoTotal: '100.00' }] }),
      ],
    });

  it('sólo comprueba cuando se le pide: es `--validate-uuids`', () => {
    expect(uuidDeComprobante([conUuid('A-100')], false)).toEqual([]);
  });

  it('caza el folio tecleado a mano', () => {
    const hs = uuidDeComprobante([conUuid('A-100')], true);
    expect(hs).toHaveLength(1);
    expect(hs[0].severity).toBe('blocking');
  });

  it('acepta un folio fiscal bien formado', () => {
    expect(uuidDeComprobante([conUuid('A1B2C3D4-1111-2222-3333-444455556666')], true)).toEqual([]);
  });
});

describe('el renglón carga o abona', () => {
  it('un renglón con las dos cifras BLOQUEA: el signo queda ambiguo', () => {
    const hs = renglonConUnSoloLado([
      p({ transacciones: [t({ debe: '100.00', haber: '100.00' })] }),
    ]);
    expect(hs[0].severity).toBe('blocking');
  });

  it('un renglón en cero por los dos lados AVISA: suele ser el redondeo', () => {
    const hs = renglonConUnSoloLado([p({ transacciones: [t({ debe: '0.00', haber: '0.00' })] })]);
    expect(hs[0].severity).toBe('warning');
    expect(hs[0].detalle).toContain('redondear');
  });
});

describe('el texto que hubo que limpiar', () => {
  it('se DENUNCIA, con el texto que de verdad salió al archivo', () => {
    // El constructor rechaza el salto de línea dentro de un atributo, así que
    // limpiarlo es lo que permite que el archivo salga; callarlo entregaría un
    // texto que el contribuyente nunca escribió.
    const hs = textoNormalizado([
      { numUnIdenPol: 'JE-4', campo: 'Concepto de la póliza', texto: 'Pago de renta' },
    ]);
    expect(hs).toHaveLength(1);
    expect(hs[0].severity).toBe('warning');
    expect(hs[0].referencia).toBe('JE-4');
    expect(hs[0].detalle).toContain('Pago de renta');
  });
});

describe('MNE-001-896 · a CFDI the origin carries and the voucher does not declare', () => {
  const UUID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
  const OTHER = 'ffffffff-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
  const declaring = (uuid: string) =>
    p({
      numUnIdenPol: 'JE-7',
      transacciones: [
        t({ numCta: '2110', comprobantes: [{ clase: 'nacional', uuid, rfc: 'AAA010101AAA', montoTotal: '58.00' }] }),
        t({ numCta: '6100', debe: '0.00', haber: '58.00' }),
      ],
    });
  const declared = (ps: readonly ReturnType<typeof p>[]) =>
    ps.map((x) => nationalUuids(x.numUnIdenPol, x.transacciones.flatMap((y) => y.comprobantes ?? [])));

  it('names the voucher and the UUID left out, as a warning: the file is valid without the node', () => {
    const hs = originCfdiWithoutNode(declared([p({ numUnIdenPol: 'JE-7' })]), [{ numUnIdenPol: 'JE-7', uuids: [UUID] }], []);
    expect(hs.map((h) => [h.check, h.severity, h.referencia])).toEqual([['origin-cfdi-without-node', 'warning', 'JE-7']]);
    expect(hs[0].detalle).toContain(UUID);
    expect(hs[0].messageKey).toEqual({ key: 'anexo24.voucher.origin_cfdi_without_node', params: { count: 1, uuids: UUID } });
  });

  it('a voucher that declares it, in any case of the UUID, says nothing', () => {
    expect(originCfdiWithoutNode(declared([declaring(UUID.toUpperCase())]), [{ numUnIdenPol: 'JE-7', uuids: [UUID] }], [])).toEqual([]);
  });

  it('only the UUIDs left out are named, once per voucher', () => {
    const hs = originCfdiWithoutNode(declared([declaring(UUID)]), [{ numUnIdenPol: 'JE-7', uuids: [UUID, OTHER] }], []);
    expect(hs).toHaveLength(1);
    expect(hs[0].detalle).toContain(OTHER);
    expect(hs[0].detalle).not.toContain(UUID);
  });

  it('a CFDI already named for its RFC is not named twice', () => {
    const explained = [{ numUnIdenPol: 'JE-7', motivo: 'RFC «XAXX»', uuid: UUID.toUpperCase() }];
    expect(originCfdiWithoutNode(declared([p({ numUnIdenPol: 'JE-7' })]), [{ numUnIdenPol: 'JE-7', uuids: [UUID] }], explained)).toEqual([]);
  });

  it('runs by default in the orchestrator, and before xsd', () => {
    const ctx = {
      polizas: [p({ numUnIdenPol: 'JE-7' })],
      originCfdis: [{ numUnIdenPol: 'JE-7', uuids: [UUID] }],
      sinRastro: [], sinComprobante: [], bancos: CON_CATALOGO, validarUuids: false, normalizados: [],
    };
    expect(correrVerificaciones(ctx).map((h) => h.check)).toEqual(['origin-cfdi-without-node']);
    expect(correrVerificaciones(ctx, ['poliza-cuadra'])).toEqual([]);
    expect(POLIZA_CHECK_NAMES.indexOf('origin-cfdi-without-node')).toBe(POLIZA_CHECK_NAMES.length - 2);
  });
});

describe('el orquestador', () => {
  it('corre sólo las verificaciones pedidas', () => {
    const ctx = {
      polizas: [p({ transacciones: [t({ debe: '5.00', haber: '1.00' })] })],
      sinRastro: [{ numUnIdenPol: 'JE-9', motivo: 'x' }],
      sinComprobante: [],
      bancos: CON_CATALOGO,
      validarUuids: false,
      normalizados: [],
    };
    const soloRastro = correrVerificaciones(ctx, ['poliza-con-dinero-sin-rastro']);
    expect(soloRastro).toHaveLength(1);
    expect(soloRastro[0].check).toBe('poliza-con-dinero-sin-rastro');
  });

  it('no se detiene en el primer hallazgo: la lista entera es el producto', () => {
    const ctx = {
      polizas: [p({ transacciones: [t({ debe: '5.00', haber: '1.00' })] })],
      sinRastro: [{ numUnIdenPol: 'JE-9', motivo: 'x' }],
      sinComprobante: [],
      bancos: CON_CATALOGO,
      validarUuids: false,
      normalizados: [],
    };
    const hs = correrVerificaciones(ctx);
    expect(contarHallazgos(hs).blocking).toBeGreaterThanOrEqual(3);
  });

  it('xsd (MNE-001-667) is published last and the battery never runs it: it judges bytes, not data', () => {
    expect(POLIZA_CHECK_NAMES[POLIZA_CHECK_NAMES.length - 1]).toBe('xsd');
    const clean = { polizas: [p()], sinRastro: [], sinComprobante: [], bancos: CON_CATALOGO, validarUuids: false, normalizados: [] };
    expect(correrVerificaciones(clean)).toEqual([]);
    expect(correrVerificaciones(clean, ['xsd'])).toEqual([]);
  });

  it('los totales suman las dos columnas del archivo', () => {
    expect(totalesDePolizas([p()])).toEqual({ debe: '100.00', haber: '100.00' });
  });
});
