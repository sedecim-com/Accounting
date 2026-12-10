import { afterEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import fs from 'node:fs';
import path from 'node:path';

// I8b · ap, bank and assets speak by key (MNE-001-842, #150; part 2 of MNE-001-807). Under es-MX the flag parsers,
// screens, dry runs and refusals of `bank`, `bill rule`, `asset` and `prepaid`, and the `innecesaria` reasons of
// `bill approve` and `payment trace record`, are Spanish from the catalogue, written here by hand before the code;
// flags, commands, rule types, statuses and amounts pass through untranslated. The English was compared by a dump.

const CTX = { tenantId: 't1', entityId: 'e1', entityName: 'Entidad Sintetica SA', country: 'MX', currency: 'MXN', accountingStandard: 'mx_nif' };
vi.mock('../../src/ai/context.js', () => ({ bootstrapTenant: vi.fn() }));
vi.mock('../../src/ai/draft-service.js', () => ({ resolveReviewer: vi.fn(async () => ({ userId: 'u1' })) }));
vi.mock('../../src/cli/kernel/entity-context.js', async (o) => ({ ...(await o<Record<string, unknown>>()),
  resolveActiveEntity: vi.fn(async () => ({ ctx: CTX })), requireExplicitEntity: vi.fn(async () => CTX) }));
vi.mock('../../src/database/connection.js', async (o) => ({ ...(await o<Record<string, unknown>>()), query: vi.fn(async () => ({ rows: [], rowCount: 0 })) }));
vi.mock('../../src/services/accounting/account-service.js', async (o) => ({ ...(await o<Record<string, unknown>>()), resolveAccount: vi.fn() }));
vi.mock('../../src/services/xml-ingestion/processing-rules.js', async (o) => ({ ...(await o<Record<string, unknown>>()), createProcessingRule: vi.fn() }));
vi.mock('../../src/services/assets/asset-service.js', async (o) => ({ ...(await o<Record<string, unknown>>()), sembrarCategoriasDeActivo: vi.fn() }));
vi.mock('../../src/services/banking/bank-statement-service.js', async (o) => ({ ...(await o<Record<string, unknown>>()), obtenerEstadoDeCuenta: vi.fn(), verificarEstadosDeCuenta: vi.fn() }));
vi.mock('../../src/services/banking/transactions.js', async (o) => ({ ...(await o<Record<string, unknown>>()), obtenerMovimiento: vi.fn() }));

import { registerBankCommand } from '../../src/cli/bank-command.js';
import { registerBillCommand } from '../../src/cli/bill-command.js';
import { registerAssetCommand } from '../../src/cli/asset-command.js';
import { registerPrepaidCommand } from '../../src/cli/prepaid-command.js';
import { registerPaymentCommands } from '../../src/cli/payment-command.js';
import { resetDeclarations, riskOf } from '../../src/cli/kernel/risk.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { englishUserStrings } from '../../scripts/language/lanes/cli-strings.js';
import * as acc from '../../src/services/accounting/account-service.js';
import * as pr from '../../src/services/xml-ingestion/processing-rules.js';
import * as as from '../../src/services/assets/asset-service.js';
import * as bs from '../../src/services/banking/bank-statement-service.js';
import * as tx from '../../src/services/banking/transactions.js';

const m = (f: unknown) => vi.mocked(f as (...a: unknown[]) => unknown);
const pass = (s: string) => s, palette = { dim: pass, bold: pass, cyan: pass, red: pass, green: pass, yellow: pass };
afterEach(() => { resetLanguage(); });

function build(): Command {
  resetDeclarations();
  const program = new Command('mnemosine').exitOverride();
  const deps = { palette, home: '/tmp/mnemosine-tests-no-home', shutdown: () => undefined, reportError: (e: unknown) => { process.stderr.write((e as { localized: () => string }).localized()); } };
  for (const register of [registerBankCommand, registerBillCommand, registerAssetCommand, registerPrepaidCommand, registerPaymentCommands]) register(program, deps as never);
  // `bank reconciling-item assign|correct` keep a dry-run branch no flag reaches yet: the spec adds the flag to read it.
  const items = program.commands.find((c) => c.name() === 'bank')?.commands.find((c) => c.name() === 'reconciling-item');
  for (const c of items?.commands ?? []) if (['assign', 'correct'].includes(c.name())) c.option('--dry-run');
  return program;
}
const leaf = (where: string[]): Command => { let c = build(); for (const name of where) c = c.commands.find((x) => x.name() === name) as Command; return c; };
async function es(...argv: string[]): Promise<string> {
  setLanguage('es');
  let out = '';
  const spies = [process.stdout, process.stderr].map((st) => vi.spyOn(st, 'write').mockImplementation((c: unknown) => { out += String(c); return true; }));
  await build().parseAsync(['node', 'mnemosine', ...argv]).catch(() => undefined);
  for (const s of spies) s.mockRestore();
  return out.replace(/[ \t]+/g, ' ');
}
function parsed(where: string[], flag: string, value: string): string {
  setLanguage('es');
  const c = leaf(where);
  try { return String(c.options.find((o) => o.long === flag)?.parseArg?.(value, undefined as never)); } catch (e) { return (e as Error).message; }
}

describe('under es-MX, bank, bill rule, asset and prepaid speak Spanish', () => {
  it('the flag parsers', () => {
    expect(parsed(['bank', 'statement', 'show'], '--limit', '0')).toBe('--limit tiene que ser un número entero de 1 o más; llegó "0".');
    expect(parsed(['bank', 'book-item', 'list'], '--over-days', '-1')).toBe('--over-days tiene que ser un número entero de 0 o más; llegó "-1".');
    expect(parsed(['bank', 'match', 'preview'], '--min-confidence', '85')).toBe('--min-confidence tiene que ser una confianza entre 0 y 1 (0.85, no 85); llegó "85".');
    expect(parsed(['bank', 'match', 'create'], '--adjust', 'comision=x')).toBe('--adjust tiene que ser "<concepto>=<importe>", por ejemplo --adjust "comision bancaria=-35.00"; llegó "comision=x".');
    expect(parsed(['asset', 'create'], '--life-years', '0')).toBe('--life-years tiene que ser un número entero de 1 o más; llegó "0".');
    expect(parsed(['prepaid', 'list'], '--limit', '-1')).toBe('--limit tiene que ser un entero no negativo; llegó "-1".');
  });
  it('the bank screens and dry runs', async () => {
    const st = (closes: boolean) => ({ id: 's1', numeroDeEstado: 'EC-07', cuenta: 'BAN-01', periodoInicio: '2026-07-01', periodoFin: '2026-07-31', formato: 'csv', perfil: null, moneda: 'MXN',
      saldoInicial: '1000.00', saldoFinal: '1500.00', lineCount: 3, lineasEnBase: 3, archivo: null, sha256: 'abc', importadoEl: '2026-08-01', lineas: null,
      cadenaDeSaldos: { cuadra: closes, diferencia: '25.00', suma: '475.00', esperado: '1475.00', declarado: '1500.00' } });
    m(bs.obtenerEstadoDeCuenta).mockResolvedValue(st(false));
    expect(await es('bank', 'statement', 'show', 's1')).toContain('✘ La cadena de saldos no cierra por 25.00: 1000.00 + 475.00 = 1475.00, el documento dice 1500.00.');
    m(bs.obtenerEstadoDeCuenta).mockResolvedValue(st(true));
    expect(await es('bank', 'statement', 'show', 's1')).toContain('✔ La cadena de saldos cierra.');
    const e1 = { id: 's1', numeroDeEstado: 'EC-07', cuenta: 'BAN-01', periodoInicio: '2026-07-01', periodoFin: '2026-07-31', hallazgos: [] };
    m(bs.verificarEstadosDeCuenta).mockResolvedValue({ estados: [e1], checks: ['chain'], cuadra: true, bloqueantes: 0, advertencias: 1, omitidos: 0 });
    const clean = await es('bank', 'statement', 'check', 's1');
    expect(clean).toContain('Integridad de los estados de cuenta · 1 estado de cuenta · 1 verificación: chain');
    expect(clean).toContain('✔ 1 aviso, ningún hallazgo bloqueante.');
    m(bs.verificarEstadosDeCuenta).mockResolvedValue({ estados: [e1, e1], checks: ['chain', 'gaps'], cuadra: false, bloqueantes: 2, advertencias: 1, omitidos: 0 });
    const found = await es('bank', 'statement', 'check');
    expect(found).toContain('· 2 estados de cuenta · 2 verificaciones: chain, gaps');
    expect(found).toContain('✘ 2 hallazgos bloqueantes y 1 aviso.');
    m(tx.obtenerMovimiento).mockResolvedValue({ importe: '-35.00', moneda: 'MXN', fecha: '2026-07-03', cuenta: 'BAN-01', tipo: 'cargo', cotejada: true, contentHash: 'h', importadoEl: '2026-08-01', cotejos: [] });
    expect(await es('bank', 'transaction', 'show', 'm1')).toContain('Ningún cotejo vivo. `bank match preview` dice qué propondría el motor.');
    expect(await es('bank', 'reconciling-item', 'assign', 's1', 'i1', '--owner', 'Ana', '--dry-run')).toContain('Asignaría {"responsable":"Ana"}');
    expect(await es('bank', 'reconciling-item', 'correct', 's1', 'i1', '--type', 'cargo-del-banco', '--amount', '-35.00', '--dry-run'))
      .toContain('Reclasificaría como cargo-del-banco con aportación de -35.00');
  });
  it('bill rule create and list, and the asset category seed', async () => {
    const rule = (...more: string[]) => es('bill', 'rule', 'create', '--name', 'R', '--entity', 'e1', ...more);
    const when = ['--when', 'emisor_rfc equals XAXX010101000'], then = ['--then', 'set_account=6100'];
    expect(await rule()).toContain('Una regla necesita al menos un --when "<campo> <operador> <valor>".');
    expect(await rule(...when)).toContain('Una regla necesita al menos un --then "<acción>=<valor>".');
    expect(await rule(...when, ...then, '--priority', 'x')).toContain('--priority tiene que ser un número entero; llegó "x".');
    m(acc.resolveAccount).mockResolvedValue({ id: 'a1', code: '6100', is_header: true, is_active: true });
    expect(await rule(...when, ...then)).toContain('La cuenta 6100 no admite movimientos (es de encabezado o está inactiva).');
    m(acc.resolveAccount).mockResolvedValue({ id: 'a1', code: '6100', is_header: false, is_active: true });
    expect(await rule(...when, ...then, '--dry-run')).toContain('Ensayo: no se escribió nada.');
    m(pr.createProcessingRule).mockResolvedValue({ id: 'r1', rule_name: 'R', priority: 100 });
    const created = await rule(...when, ...then);
    expect(created).toContain('✔ regla R · prioridad 100 · r1');
    expect(created).toContain('El próximo `mnemosine ingest` la aplica.');
    expect(await es('bill', 'rule', 'list', '--type', 'nada')).toContain('--type es uno de account_mapping, cost_center_mapping');
    expect(await es('bill', 'rule', 'list', '--status', 'paused')).toContain('--status es active o inactive; llegó "paused".');
    m(as.sembrarCategoriasDeActivo).mockResolvedValue({ creadas: [], yaExistian: ['equipo'], sinCuentaDeActivo: ['Terrenos'], cuentasFaltantes: ['1290'] });
    const seed = await es('asset', 'category', 'seed', '--entity', 'e1');
    expect(seed).toContain('⚠ "Terrenos" no tiene cuenta de activo en este catálogo');
    expect(seed).toContain('⚠ falta la cuenta 1290, así que la depreciación no tiene dónde contabilizarse');
  });
  it('the innecesaria reasons of bill approve and payment trace record', () => {
    setLanguage('es');
    expect(riskOf(leaf(['bill', 'approve']))?.llave).toEqual({ innecesaria: 'la aprobación ya es idempotente detrás del estado de la factura y su journal_entry_id' });
    expect(riskOf(leaf(['payment', 'trace', 'record']))?.llave).toEqual({ innecesaria: 'sólo se llenan los campos vacíos: un reintento los encuentra llenos y los reporta sin cambio' });
  });
});

describe('the lane', () => {
  it('counts no English string without a key in the six files', () => {
    for (const f of ['bank-command', 'bill-rule-command', 'asset-command', 'bill-command', 'payment-command', 'prepaid-command']) {
      const rel = `src/cli/${f}.ts`;
      expect(englishUserStrings(fs.readFileSync(path.resolve(rel), 'utf8'), rel), rel).toEqual([]);
    }
  });
});
