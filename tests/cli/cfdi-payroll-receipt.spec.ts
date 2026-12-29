import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { registerCfdiCommand } from '../../src/cli/cfdi-command.js';
import { exitCodeFor, ExitCode } from '../../src/cli/kernel/index.js';
import { resetLanguage, t } from '../../src/i18n/index.js';

// MNE-001-1438: the terminal prints the receiver of a payroll receipt as `employee show` prints that person.
vi.mock('../../src/ai/context.js', () => ({
  bootstrapTenant: () => undefined,
  resolveEntity: () => Promise.resolve({ tenantId: 'T1', entityId: 'E1', entityName: 'Acme SA' }),
  listEntities: () => Promise.resolve([{ id: 'E1', name: 'Acme SA' }]),
}));
vi.mock('../../src/ai/draft-service.js', () => ({ resolveReviewer: () => Promise.resolve({ userId: 'U1', email: 'a@b.c' }) }));
const door = vi.fn();
vi.mock('../../src/services/xml-ingestion/pre-registration-service.js', () => ({
  PreRegistrationService: class { postIssuedCfdiByHand = door; },
}));
const held = vi.hoisted(() => ({ doc: {} as Record<string, unknown> }));
vi.mock('../../src/services/xml-ingestion/cfdi-query-service.js', () => ({
  getCfdiByUuid: () => Promise.resolve(held.doc),
  listCfdis: () => {
    const { xml_content: _xml, lineas: _lines, ...row } = held.doc; // the list reads neither
    return Promise.resolve({ rows: [row], total: 1 });
  },
}));

const UUID = '3F2504E0-4F89-11D3-9A0C-0305E82C3301';
const RFC = 'SINA800101AB7';
const XML = `<cfdi:Comprobante TipoDeComprobante="N"><cfdi:Receptor Rfc="${RFC}"/></cfdi:Comprobante>`;
const receipt = (document_type: string) => ({
  cfdi_uuid: UUID, document_type, direction: 'emitido', emisor_rfc: 'AME010101AAA', receptor_rfc: RFC,
  total: '8000.00', moneda: 'MXN', metodo_pago: null, xml_content: XML, lineas: [{ line_number: 1, descripcion: 'x' }],
});

let out = '';
let dir = '';
const pass = (s: string) => s;
async function run(argv: string[]): Promise<unknown[]> {
  const errs: unknown[] = [];
  const program = new Command('mnemosine').exitOverride();
  registerCfdiCommand(program, {
    palette: { dim: pass, bold: pass, cyan: pass, red: pass, green: pass, yellow: pass } as never,
    shutdown: () => undefined, reportError: (e: unknown) => { errs.push(e); },
    confirm: (q: string) => { out += q; return Promise.resolve(false); },
  });
  await program.parseAsync(['node', 'mnemosine', 'cfdi', ...argv, '--entity', 'E1']);
  return errs;
}

beforeEach(() => {
  out = '';
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payroll-receipt-'));
  const say = (s: unknown) => { out += String(s); return true; };
  vi.spyOn(process.stdout, 'write').mockImplementation(say);
  vi.spyOn(process.stderr, 'write').mockImplementation(say);
});
afterEach(() => {
  vi.restoreAllMocks();
  resetLanguage();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('cfdi: a payroll receipt in the terminal', () => {
  it.each([
    ['show, for a person', ['show', UUID]],
    ['show, as JSON', ['show', UUID, '--json']],
    ['list', ['list']],
    ['list, as CSV', ['list', '--format', 'csv']],
    ['the question of post', ['post', UUID]],
  ])('%s: the last three characters of the RFC', async (_name, argv) => {
    held.doc = receipt('cfdi_nomina');
    await run(argv);
    expect(out).toContain('••••AB7');
    expect(out).not.toContain(RFC);
  });

  it('--format xml writes the exact bytes to a file, and nothing on the screen', async () => {
    held.doc = receipt('cfdi_nomina');
    const [refused] = await run(['show', UUID, '--format', 'xml']);
    expect(exitCodeFor(refused)).toBe(ExitCode.USAGE);
    expect((refused as Error).message).toContain('--output');
    expect(out).not.toContain(RFC);

    const file = path.join(dir, 'receipt.xml');
    expect(await run(['show', UUID, '--format', 'xml', '--output', file])).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe(XML);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(out).not.toContain(RFC);
  });

  it.each([
    ['an open file', (at: string) => fs.writeFileSync(at, 'mine', { mode: 0o644 })],
    ['a link to an open file', (at: string) => { fs.writeFileSync(`${at}.target`, 'mine', { mode: 0o644 }); fs.symlinkSync(`${at}.target`, at); }],
    ['a link to nothing', (at: string) => fs.symlinkSync(`${at}.target`, at)],
    ['a link to the standard output', (at: string) => fs.symlinkSync('/dev/stdout', at)],
    ['a folder', (at: string) => fs.mkdirSync(at)],
  ])('--output over %s is refused before a byte is written', async (_name, put) => {
    held.doc = receipt('cfdi_nomina');
    const at = path.join(dir, 'taken.xml');
    put(at);
    const before = fs.readdirSync(dir);
    // With and without the slash at the end: the system refuses each with a code of its own.
    for (const written of [at, `${at}/`]) {
      const [refused] = await run(['show', UUID, '--format', 'xml', '--output', written]);
      expect(exitCodeFor(refused)).toBe(ExitCode.USAGE);
      expect((refused as Error).message).toBe(t('cfdi.show.payroll_xml_new_file', { path: written }));
      expect(out).not.toContain(RFC);
    }
    expect(fs.readdirSync(dir)).toEqual(before);
    if (fs.lstatSync(at).isDirectory()) expect(fs.readdirSync(at)).toEqual([]);
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (fs.existsSync(file) && fs.statSync(file).isFile()) expect(fs.readFileSync(file, 'utf8')).toBe('mine');
    }
  });

  it.each(['/dev/stdout', '/dev/stderr', '/dev/fd/1', '/proc/self/fd/2'])('--output %s is refused', async (device) => {
    held.doc = receipt('cfdi_nomina');
    const [refused] = await run(['show', UUID, '--format', 'xml', '--output', device]);
    expect(exitCodeFor(refused)).toBe(ExitCode.USAGE);
    expect(out).not.toContain(RFC);
  });

  it('any other CFDI prints as before', async () => {
    held.doc = receipt('cfdi_ingreso');
    await run(['show', UUID, '--json']);
    expect(out).toContain(RFC);
    out = '';
    await run(['show', UUID, '--format', 'xml']);
    expect(out).toBe(XML);
    const at = path.join(dir, 'again.xml');
    fs.writeFileSync(at, 'mine');
    expect(await run(['show', UUID, '--format', 'xml', '--output', at])).toEqual([]);
    expect(fs.readFileSync(at, 'utf8')).toBe(XML);
  });
});
