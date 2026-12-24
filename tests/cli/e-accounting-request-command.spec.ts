import { describe, it, expect, vi, beforeEach, afterAll, afterEach } from 'vitest';
import { Command } from 'commander';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readZip } from '../../src/services/sat-census/zip-reader.js';
import { registerEAccountingCommand } from '../../src/cli/e-accounting-command.js';
import {
  requestFromFlags,
  requestRefusal,
  requirePeriod,
  subledgerKindOf,
  type RequestFileEngine,
} from '../../src/cli/e-accounting-request-command.js';
import { avisarRastroIncompleto } from '../../src/cli/payment-command.js';
import { warnUntracedPayment } from '../../src/cli/trace-completion-output.js';
import { untracedPaymentFinding } from '../../src/services/sat/anexo24/untraced-payment-finding.js';
import { resetLanguage, setLanguage, t } from '../../src/i18n/index.js';
import { auditProgram } from '../../src/cli/kernel/audit.js';
import { riskOf, ExitCode, exitCodeFor } from '../../src/cli/kernel/index.js';
import { commandCitations } from '../../src/plan/criteria/e5-1.js';

// ============================================================
// MNE-001-054 (#328) · `e-accounting voucher generate` and
// `e-accounting subledger generate` at the terminal, with the Anexo 24 engine
// replaced by a double. The engine and the XSD are proven against Postgres in
// tests/integration/mne-001-054-request-files.int.spec.ts; here: the flags,
// the hand-over to the engine, the exit codes and what reaches the disk.
// ============================================================

const world = vi.hoisted(() => ({
  vouchers: undefined as unknown,
  subledger: undefined as unknown,
  lastVouchers: undefined as unknown,
  lastSubledger: undefined as unknown,
  calls: 0,
}));

vi.mock('../../src/ai/context.js', () => ({
  bootstrapTenant: () => undefined,
  resolveEntity: (id?: string) =>
    Promise.resolve({
      tenantId: 'T1',
      entityId: id ?? 'E1',
      entityName: 'Acme SA de CV',
      currency: 'MXN',
      country: 'MX',
      accountingStandard: 'NIF',
      taxId: 'AAA010101AAA',
    }),
  listEntities: () => Promise.resolve([{ id: 'E1' }]),
}));

// MNE-001-571 · the capture warning asks the generator; here the generator's answer is given.
vi.mock('../../src/services/sat/anexo24/untraced-payment-finding.js', () => ({
  untracedPaymentFinding: vi.fn(),
}));

vi.mock('../../src/ai/draft-service.js', () => ({
  resolveReviewer: () => Promise.resolve({ userId: 'U-1', email: 'contador@despacho.mx' }),
}));

/** The engine double, handed in through the command's test seam. */
const engine = {
  vouchers: (entityId: string, opts: unknown) => {
    world.calls += 1;
    world.lastVouchers = { entityId, opts };
    return Promise.resolve(world.vouchers);
  },
  subledger: (entityId: string, kind: string, opts: unknown) => {
    world.calls += 1;
    world.lastSubledger = { entityId, kind, opts };
    return Promise.resolve(world.subledger);
  },
} as unknown as RequestFileEngine;

const plain = {
  dim: (s: string) => s,
  bold: (s: string) => s,
  cyan: (s: string) => s,
  red: (s: string) => s,
  green: (s: string) => s,
  yellow: (s: string) => s,
};

const META = {
  tenant_id: 'T1',
  entity_id: 'E1',
  rfc: 'AAA010101AAA',
  anio: 2026,
  mes: '07',
  period_name: 'Julio 2026',
  desde: '2026-07-01',
  hasta: '2026-07-31',
  polizas: 2,
  transacciones: 5,
  con_rastro: 1,
  criterio_sellado: 'nunca_sellar_en_el_sistema',
  sellada: false,
  bancos_sembrados: true,
};

const XML_VOUCHERS = '<?xml version="1.0" encoding="UTF-8"?>\n<PLZ:Polizas Version="1.3"/>';
const XML_AUX = '<?xml version="1.0" encoding="UTF-8"?>\n<RepAuxFol:RepAuxFol Version="1.3"/>';

function vouchers(over: Record<string, unknown> = {}) {
  return {
    xml: XML_VOUCHERS,
    hash: 'ab'.repeat(32),
    bytes: Buffer.byteLength(XML_VOUCHERS, 'utf8'),
    nombre: 'AAA010101AAA202607PL.XML',
    meta: META,
    hallazgos: [],
    conteo: { blocking: 0, warning: 0 },
    puedeEntregarse: true,
    totales: { debe: '1160.00', haber: '1160.00' },
    artefacto: { id: 'ART-9', hash_sha256: 'ab'.repeat(32), bytes: 64, generado_en: 'x', yaExistia: false },
    notaDeSellado: 'SIN SELLAR',
    ...over,
  };
}

function subledger(over: Record<string, unknown> = {}) {
  return {
    clase: 'folios',
    xml: XML_AUX,
    hash: 'cd'.repeat(32),
    bytes: Buffer.byteLength(XML_AUX, 'utf8'),
    nombre: 'AAA010101AAA202607XF.XML',
    meta: META,
    findings: [],
    deliverable: true,
    artefacto: null,
    notaDeSellado: 'SIN SELLAR',
    ...over,
  };
}

beforeEach(() => {
  world.calls = 0;
  world.lastVouchers = undefined;
  world.lastSubledger = undefined;
  world.vouchers = vouchers();
  world.subledger = subledger();
});

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mne054-cli-'));
afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

async function run(argv: string[]) {
  let exitCode: number | undefined;
  const errs: unknown[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const stdoutOriginal = process.stdout.write.bind(process.stdout);
  const stderrOriginal = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => {
    out.push(String(c));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => {
    err.push(String(c));
    return true;
  }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine').exitOverride();
    registerEAccountingCommand(p, {
      palette: plain,
      shutdown: (c: number) => {
        exitCode = c;
      },
      reportError: (e: unknown) => {
        errs.push(e);
      },
      confirm: () => Promise.resolve(false),
      requestFileEngine: engine,
    });
    await p.parseAsync(['node', 'mnemosine', 'e-accounting', ...argv, '-e', 'E1']);
  } finally {
    process.stdout.write = stdoutOriginal;
    process.stderr.write = stderrOriginal;
  }
  return { exitCode, errs, out: out.join(''), err: err.join('') };
}

const AUDIT = ['--request-type', 'AF', '--order-number', 'ABC1234567/26'];

// ---- the request header, checked before the database ----------------

describe('requestFromFlags: TipoSolicitud and its number, never a default', () => {
  it('AF and FC take the order number; DE and CO the procedure number', () => {
    expect(requestFromFlags({ requestType: 'af', orderNumber: ' ABC1234567/26 ' })).toEqual({
      tipo: 'AF',
      numOrden: 'ABC1234567/26',
    });
    expect(requestFromFlags({ requestType: 'DE', procedureNumber: 'DE202600000009' })).toEqual({
      tipo: 'DE',
      numTramite: 'DE202600000009',
    });
  });

  it('refuses as a usage error (2): no type, an unknown type, the wrong number, a bad shape', () => {
    const cases = [
      {},
      { requestType: 'XX', orderNumber: 'ABC1234567/26' },
      { requestType: 'AF' },
      { requestType: 'AF', orderNumber: 'ABC1234567/26', procedureNumber: 'DE202600000009' },
      { requestType: 'CO', orderNumber: 'ABC1234567/26' },
      { requestType: 'FC', orderNumber: '1234' },
      { requestType: 'DE', procedureNumber: 'DE2026' },
    ];
    for (const c of cases) {
      let caught: unknown;
      try {
        requestFromFlags(c);
      } catch (e) {
        caught = e;
      }
      expect(caught, JSON.stringify(c)).toBeDefined();
      expect(exitCodeFor(caught), JSON.stringify(c)).toBe(ExitCode.USAGE);
    }
  });

  it('each refusal has its own message key, so it speaks the locale and not the builder\'s Spanish', () => {
    const cases: [Record<string, string>, string][] = [
      [{ requestType: 'XX', orderNumber: 'ABC1234567/26' }, 'e_accounting.request.type_unknown'],
      [{ requestType: 'AF' }, 'e_accounting.request.order_missing'],
      [{ requestType: 'AF', orderNumber: 'ABC1234567/26', procedureNumber: 'DE202600000009' }, 'e_accounting.request.order_not_filing'],
      [{ requestType: 'DE' }, 'e_accounting.request.filing_missing'],
      [{ requestType: 'CO', orderNumber: 'ABC1234567/26' }, 'e_accounting.request.filing_missing'],
      [{ requestType: 'CO', procedureNumber: 'CO202600000011', orderNumber: 'ABC1234567/26' }, 'e_accounting.request.filing_not_order'],
      [{ requestType: 'FC', orderNumber: '1234' }, 'e_accounting.request.order_shape'],
      [{ requestType: 'DE', procedureNumber: 'DE2026' }, 'e_accounting.request.filing_shape'],
    ];
    for (const [flags, key] of cases) {
      let caught: unknown;
      try {
        requestFromFlags(flags);
      } catch (e) {
        caught = e;
      }
      const request = {
        tipo: flags.requestType as never,
        ...(flags.orderNumber !== undefined ? { numOrden: flags.orderNumber } : {}),
        ...(flags.procedureNumber !== undefined ? { numTramite: flags.procedureNumber } : {}),
      };
      expect(requestRefusal(request).key, JSON.stringify(flags)).toBe(key);
      // The builder's own text is Spanish prose about «estas pólizas»; the
      // terminal gets the catalog's text for the key instead.
      expect((caught as Error).message, JSON.stringify(flags)).not.toMatch(/estas pólizas|a requerimiento, y el archivo dice/);
    }
  });

  it('asks for the month, and refuses --closing: these files have no month 13', () => {
    expect(() => requirePeriod({})).toThrow();
    expect(() => requirePeriod({ period: '2026-07' })).not.toThrow();
    expect(() => requirePeriod({ closing: true, period: '2026' })).toThrow(/--period .*2026-12/);
  });

  it('--kind is folios or accounts, with no default', () => {
    expect(subledgerKindOf('Folios')).toBe('folios');
    expect(subledgerKindOf('accounts')).toBe('accounts');
    for (const bad of [undefined, '', 'cuentas']) {
      expect(() => subledgerKindOf(bad), String(bad)).toThrow();
    }
  });
});

// ---- the tree ----------------------------------------------------------

describe('the two leaves exist where the catalog puts them', () => {
  const program = new Command('mnemosine');
  registerEAccountingCommand(program, {
    palette: plain,
    shutdown: () => undefined,
    reportError: () => undefined,
  });
  const family = program.commands.find((c) => c.name() === 'e-accounting');
  const leaf = (group: string) =>
    family?.commands.find((c) => c.name() === group)?.commands.find((c) => c.name() === 'generate');

  it('voucher·poliza generate·generar and subledger·auxiliar generate·generar', () => {
    const voucher = family?.commands.find((c) => c.name() === 'voucher');
    const aux = family?.commands.find((c) => c.name() === 'subledger');
    expect(voucher?.aliases()).toContain('poliza');
    expect(aux?.aliases()).toContain('auxiliar');
    expect(leaf('voucher')?.aliases()).toContain('generar');
    expect(leaf('subledger')?.aliases()).toContain('generar');
  });

  it('write only the archived artifact: escritura, agent allowed with draftOnly', () => {
    for (const g of ['voucher', 'subledger']) {
      const r = riskOf(leaf(g) as Command);
      expect(r?.risk, g).toBe('escritura');
      expect(r?.agentAllowed, g).toBe(true);
      expect(r?.draftOnly, g).toBe(true);
      expect(r?.writes, g).toMatch(/sat_anexo24_artefactos/);
    }
  });

  it('carry the catalog flags plus the request header', () => {
    const common = ['--period', '--closing', '--request-type', '--order-number', '--procedure-number', '--dry-run', '--output', '--yes'];
    expect(leaf('voucher')?.options.map((o) => o.long)).toEqual(
      expect.arrayContaining([...common, '--validate-uuids'])
    );
    expect(leaf('subledger')?.options.map((o) => o.long)).toEqual(expect.arrayContaining([...common, '--kind']));
  });

  it('pass the consistency audit', () => {
    expect(auditProgram(program)).toEqual([]);
  });
});

// ---- behaviour ---------------------------------------------------------

describe('voucher generate', () => {
  it('hands period, request, --validate-uuids and --dry-run to the engine and writes nothing', async () => {
    const target = path.join(tmpRoot, 'dry.xml');
    const r = await run(['voucher', 'generate', '--period', '2026-07', ...AUDIT, '--validate-uuids', '--dry-run', '-o', target]);
    expect(r.exitCode, String(r.errs[0])).toBe(ExitCode.OK);
    expect(world.lastVouchers).toEqual({
      entityId: 'E1',
      opts: {
        periodo: '2026-07',
        solicitud: { tipo: 'AF', numOrden: 'ABC1234567/26' },
        validarUuids: true,
        generadoPor: 'U-1',
        dryRun: true,
      },
    });
    expect(fs.existsSync(target)).toBe(false);
  });

  it('writes the exact bytes the engine hashed when the file is deliverable', async () => {
    const target = path.join(tmpRoot, 'nested', 'polizas.xml');
    const r = await run(['voucher', 'generate', '--period', '2026-07', ...AUDIT, '-o', target, '--json']);
    expect(r.exitCode, String(r.errs[0])).toBe(ExitCode.OK);
    expect(fs.readFileSync(target, 'utf8')).toBe(XML_VOUCHERS);
    const row = (JSON.parse(r.out) as { rows: Record<string, unknown>[] }).rows[0];
    expect(row).toMatchObject({ request_type: 'AF', order_number: 'ABC1234567/26', sealed: false, deliverable: true, archived: 'new' });
  });

  it('-o NAME.zip writes the ZIP with the XML inside under its SAT name (MNE-001-905)', async () => {
    const target = path.join(tmpRoot, 'AAA010101AAA202607PL.zip');
    const r = await run(['voucher', 'generate', '--period', '2026-07', ...AUDIT, '-o', target, '--json']);
    expect(r.exitCode, String(r.errs[0])).toBe(ExitCode.OK);
    const entries = readZip(fs.readFileSync(target));
    expect(entries.map((e) => [e.name, e.data.toString('utf8')])).toEqual([['AAA010101AAA202607PL.XML', XML_VOUCHERS]]);
    const row = (JSON.parse(r.out) as { rows: Record<string, unknown>[] }).rows[0];
    expect(row).toMatchObject({ file: 'AAA010101AAA202607PL.XML', sat_zip_name: 'AAA010101AAA202607PL.zip', target });
  });

  it('a blocking finding exits 4, names the voucher and leaves no file on disk', async () => {
    world.vouchers = vouchers({
      puedeEntregarse: false,
      conteo: { blocking: 1, warning: 0 },
      artefacto: null,
      hallazgos: [
        { check: 'poliza-con-dinero-sin-rastro', severity: 'blocking', referencia: 'JE-0042', detalle: 'sin cuenta destino' },
      ],
    });
    const target = path.join(tmpRoot, 'blocked.xml');
    const r = await run(['voucher', 'generate', '--period', '2026-07', ...AUDIT, '-o', target]);
    expect(r.exitCode).toBe(ExitCode.VALIDATION);
    expect(r.err).toMatch(/poliza-con-dinero-sin-rastro\s+JE-0042/);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('--closing is refused in both leaves before the database, and says they go in December (2)', async () => {
    const calls = world.calls;
    for (const leaf of [['voucher', 'generate'], ['subledger', 'generate', '--kind', 'accounts']]) {
      const r = await run([...leaf, '--closing', '--period', '2026', ...AUDIT, '--dry-run']);
      expect(r.exitCode, leaf[0]).toBe(ExitCode.USAGE);
      expect(String(r.errs[0]), leaf[0]).toMatch(/December/);
    }
    expect(world.calls).toBe(calls);
  });

  it('a blocked file with -o does not report that path as its target', async () => {
    world.vouchers = vouchers({
      puedeEntregarse: false,
      conteo: { blocking: 1, warning: 0 },
      artefacto: null,
      hallazgos: [
        { check: 'poliza-con-dinero-sin-rastro', severity: 'blocking', referencia: 'JE-0042', detalle: 'sin pago' },
      ],
    });
    const target = path.join(tmpRoot, 'blocked-json.xml');
    const r = await run(['voucher', 'generate', '--period', '2026-07', ...AUDIT, '-o', target, '--json']);
    expect(r.exitCode).toBe(ExitCode.VALIDATION);
    const row = (JSON.parse(r.out) as { rows: Record<string, unknown>[] }).rows[0];
    expect(row.deliverable).toBe(false);
    expect(row.target).not.toBe(target);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('refuses before the database without a request type (2)', async () => {
    const r = await run(['voucher', 'generate', '--period', '2026-07']);
    expect(r.exitCode).toBe(ExitCode.USAGE);
    expect(world.calls).toBe(0);
  });
});

describe('subledger generate', () => {
  it('hands the kind and the request to the engine and writes the file', async () => {
    const target = path.join(tmpRoot, 'aux.xml');
    const r = await run([
      'subledger', 'generate', '--period', '2026-07', '--kind', 'folios',
      '--request-type', 'CO', '--procedure-number', 'CO202600000011', '-o', target,
    ]);
    expect(r.exitCode, String(r.errs[0])).toBe(ExitCode.OK);
    expect(world.lastSubledger).toMatchObject({
      entityId: 'E1',
      kind: 'folios',
      opts: { periodo: '2026-07', solicitud: { tipo: 'CO', numTramite: 'CO202600000011' }, dryRun: false },
    });
    expect(fs.readFileSync(target, 'utf8')).toBe(XML_AUX);
  });

  it('--dry-run hands dryRun: true to the engine, writes no file and says nothing was archived', async () => {
    const target = path.join(tmpRoot, 'aux-dry.xml');
    const r = await run([
      'subledger', 'generate', '--kind', 'folios', '--period', '2026-07', ...AUDIT, '--dry-run', '-o', target,
    ]);
    expect(r.exitCode, String(r.errs[0])).toBe(ExitCode.OK);
    expect(world.lastSubledger).toMatchObject({ kind: 'folios', opts: { dryRun: true } });
    expect(fs.existsSync(target)).toBe(false);
    expect(r.err).toMatch(/--dry-run: (nothing was archived|no se archivó)/);
  });

  it('names every CFDI the folio auxiliary left out, on stderr and in the receipt', async () => {
    world.subledger = subledger({
      findings: [
        { check: 'comprobante-sin-rfc-usable', severity: 'warning', referencia: 'JE-0077', detalle: 'RFC «XAXX»' },
      ],
    });
    const r = await run(['subledger', 'generate', '--kind', 'folios', '--period', '2026-07', ...AUDIT, '--json']);
    expect(r.exitCode, String(r.errs[0])).toBe(ExitCode.OK);
    expect(r.err).toMatch(/comprobante-sin-rfc-usable\s+JE-0077/);
    const row = (JSON.parse(r.out) as { rows: Record<string, unknown>[] }).rows[0];
    expect(row.findings).toEqual([
      { check: 'comprobante-sin-rfc-usable', severity: 'warning', voucher: 'JE-0077', detail: 'RFC «XAXX»' },
    ]);
    // A warning does not block: the receipt says the file is deliverable (MNE-001-667).
    expect(row.deliverable).toBe(true);
  });

  it('refuses before the database without --kind (2)', async () => {
    const r = await run(['subledger', 'generate', '--period', '2026-07', ...AUDIT]);
    expect(r.exitCode).toBe(ExitCode.USAGE);
    expect(world.calls).toBe(0);
  });
});

// ---- not deliverable by the official XSD (MNE-001-667, #608) ---------

describe('a file the official XSD does not accept', () => {
  const english = 'The SAT XSD (AuxiliarFolios_1_3.xsd) does not accept this file, so it is not deliverable: line 2: x';
  const xsd = {
    check: 'xsd',
    severity: 'blocking',
    referencia: '',
    detalle: english,
    messageKey: { key: 'anexo24.xsd.rejected', params: { schema: 'AuxiliarFolios_1_3.xsd', errors: 'line 2: x', more: 0 } },
  };
  const left = { check: 'comprobante-sin-rfc-usable', severity: 'warning', referencia: 'JE-0077', detalle: 'RFC «XAXX»' };
  const spanish = /✘ xsd\s+\[blocking\]\s+El XSD del SAT \(AuxiliarFolios_1_3\.xsd\) no acepta este archivo/;

  afterEach(() => resetLanguage());

  it('subledger generate exits 4, writes no file and says why: Spanish on screen, English in the receipt', async () => {
    setLanguage('es');
    world.subledger = subledger({ deliverable: false, findings: [left, xsd] });
    const target = path.join(tmpRoot, 'aux-xsd.xml');
    const argv = ['subledger', 'generate', '--kind', 'folios', '--period', '2026-07', ...AUDIT, '-o', target];
    const screen = await run(argv);
    expect(screen.exitCode).toBe(ExitCode.VALIDATION);
    expect(screen.err).toMatch(/comprobante-sin-rfc-usable\s+JE-0077/);
    expect(screen.err).toMatch(spanish);
    expect(screen.err).toContain('No se generó ningún archivo entregable: 1 hallazgo bloqueante arriba. ');
    expect(fs.existsSync(target)).toBe(false);

    const json = await run([...argv, '--json']);
    expect(json.exitCode).toBe(ExitCode.VALIDATION);
    const row = (JSON.parse(json.out) as { rows: Record<string, unknown>[] }).rows[0];
    expect(row.deliverable).toBe(false);
    expect(row.target).not.toBe(target);
    expect((row.findings as Record<string, unknown>[])[1]).toEqual({ check: 'xsd', severity: 'blocking', voucher: '', detail: english });
    expect(fs.existsSync(target)).toBe(false);
  });

  it('voucher generate shows the finding by key and keeps its English text in the receipt', async () => {
    world.vouchers = vouchers({ puedeEntregarse: false, conteo: { blocking: 1, warning: 0 }, artefacto: null, hallazgos: [xsd] });
    setLanguage('es');
    const screen = await run(['voucher', 'generate', '--period', '2026-07', ...AUDIT]);
    expect(screen.exitCode).toBe(ExitCode.VALIDATION);
    expect(screen.err).toMatch(spanish);
    const json = await run(['voucher', 'generate', '--period', '2026-07', ...AUDIT, '--json']);
    const row = (JSON.parse(json.out) as { rows: Record<string, unknown>[] }).rows[0];
    expect(row.findings).toEqual([{ check: 'xsd', severity: 'blocking', voucher: '', detail: english }]);
  });
});

// ---- payment create no longer points at a command that does not exist --

describe('payment create names a command the binary answers', () => {
  const captured = async (fn: () => void | Promise<void>): Promise<string> => {
    const err: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((c: string | Uint8Array) => {
      err.push(String(c));
      return true;
    }) as typeof process.stderr.write;
    try {
      await fn();
    } finally {
      process.stderr.write = original;
    }
    return err.join('');
  };
  const DETAIL = 'Mueve dinero y no lleva el nodo de pago que el Anexo 24 exige: el pago VPMT-2026-00001 es una transferencia…';
  const finding = vi.mocked(untracedPaymentFinding);

  it('the capture hook no longer lists the trace by hand: the generator judges the payment once written (MNE-001-571)', async () => {
    const err = await captured(() =>
      avisarRastroIncompleto(
        { entityId: 'E1', paymentAmount: '1.00', paymentDate: '2026-07-01', paymentMethod: 'spei', applications: [] },
        plain as never,
        false
      )
    );
    expect(err).toBe('');
  });

  it('its untraced-payment warning cites `mnemosine e-accounting voucher generate` and repeats the voucher finding word for word', async () => {
    finding.mockResolvedValueOnce({ voucher: 'JE-2026-0042', paymentNumber: 'VPMT-2026-00001', detail: DETAIL });
    const err = await captured(() => warnUntracedPayment('vendor', 'E1', 'vp-1', { palette: plain as never }));
    expect(finding).toHaveBeenLastCalledWith('E1', 'vendor', 'vp-1');
    // The citation is the command alone: a bare `--period` form would exit 2
    // for want of --request-type, so it is not offered as runnable.
    expect(err).toContain('`mnemosine e-accounting voucher generate`');
    expect(err).toContain(t('payment.capture.untraced_voucher', { number: 'VPMT-2026-00001', entry: 'JE-2026-0042' }));
    expect(err).toContain(DETAIL);
  });

  it('says nothing when the voucher would carry its node, or under --json, which is a machine contract', async () => {
    finding.mockResolvedValueOnce(null);
    expect(await captured(() => warnUntracedPayment('customer', 'E1', 'cp-1', { palette: plain as never }))).toBe('');
    finding.mockClear();
    expect(await captured(() => warnUntracedPayment('vendor', 'E1', 'vp-1', { palette: plain as never, json: true }))).toBe('');
    expect(finding).not.toHaveBeenCalled();
  });

  // MNE-001-401 (#532): 999 is «N/A» in c_Banco; alone it names no bank.
  const capturedWarning = (over: Partial<Parameters<typeof avisarRastroIncompleto>[0]>, json = false): string => {
    const err: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((c: string | Uint8Array) => {
      err.push(String(c));
      return true;
    }) as typeof process.stderr.write;
    try {
      avisarRastroIncompleto(
        {
          entityId: 'E1', paymentAmount: '58.00', paymentDate: '2026-12-10', paymentMethod: 'spei', applications: [],
          cuentaDestino: '002180009876543210', ...over,
        },
        plain as never,
        json
      );
    } finally {
      process.stderr.write = original;
    }
    return err.join('');
  };

  it('warns at capture when --to-bank is 999 with no foreign bank name', () => {
    const text = capturedWarning({ bancoDestinoSat: '999' });
    expect(text).toContain(t('payment.capture.foreign_code_without_name'));
    expect(text).toContain('--to-foreign-bank');
  });

  it('says nothing for a foreign bank given by its name, nor under --json', () => {
    expect(capturedWarning({ bancoDestinoExtranjero: 'Bank of Nowhere' })).toBe('');
    expect(capturedWarning({ bancoDestinoSat: '999' }, true)).toBe('');
  });

  it('every e-accounting citation in the capture warning\'s text resolves in the tree', () => {
    const program = new Command('mnemosine');
    registerEAccountingCommand(program, { palette: plain, shutdown: () => undefined, reportError: () => undefined });
    // MNE-001-571 · the warning's words live by key, so the English catalogue holds the citation.
    const file = path.resolve(__dirname, '../../src/i18n/en.ts');
    const found = commandCitations(file, fs.readFileSync(file, 'utf8'), program);
    // Only the e-accounting family is in this tree: citations of other
    // families are the criterion's job over the whole binary.
    expect(found.dead.filter((d) => d.startsWith('mnemosine e-accounting'))).toEqual([]);
    expect(found.live).toBeGreaterThan(0);
  });
});
