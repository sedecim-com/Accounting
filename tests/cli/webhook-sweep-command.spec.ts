import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import type { MockInstance } from 'vitest';
import { Command } from 'commander';

vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTenant: vi.fn(),
  enterTenant: vi.fn(),
  currentTenant: vi.fn(() => undefined),
}));

vi.mock('../../src/ai/context.js', () => ({ bootstrapTenant: vi.fn() }));

vi.mock('../../src/services/webhooks/barrido-entregas.js', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../../src/services/webhooks/barrido-entregas.js')
  >();
  return { ...actual, barrerEntregasVencidas: vi.fn() };
});

import { registerWebhookSweepCommand } from '../../src/cli/webhook-sweep-command.js';
import { barrerEntregasVencidas } from '../../src/services/webhooks/barrido-entregas.js';
import { currentTenant } from '../../src/database/connection.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { CliError, ExitCode } from '../../src/cli/kernel/index.js';

const mockBarrido = barrerEntregasVencidas as unknown as Mock;
const mockTenant = currentTenant as unknown as Mock;

const id = (s: string): string => s;
const palette = { dim: id, bold: id, yellow: id };

// What the leaf writes to stdout, one entry per line it writes (MNE-001-628: process.stdout.write, never console.log).
let logs: string[];
let outSpy: MockInstance<typeof process.stdout.write>;
let logSpy: MockInstance<typeof console.log>;
let codigos: number[];
let errores: unknown[];

function makePrograma(): Command {
  const program = new Command();
  program.exitOverride();
  const subscription = program.command('subscription').alias('suscripcion');
  registerWebhookSweepCommand(subscription, {
    palette,
    shutdown: vi.fn(async (code: number) => {
      codigos.push(code);
      return undefined as never;
    }),
    reportError: vi.fn((e: unknown) => {
      errores.push(e);
    }),
  });
  return program;
}

const resultadoVacio = {
  inquilinosRevisados: 1,
  vencidas: 0,
  entregadas: 0,
  reintentables: 0,
  muertas: 0,
  congeladas: 0,
  detalle: [],
};

beforeEach(() => {
  logs = [];
  codigos = [];
  errores = [];
  outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => {
    logs.push(String(c).replace(/\n$/, ''));
    return true;
  });
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  mockBarrido.mockReset();
  mockBarrido.mockResolvedValue(resultadoVacio);
  mockTenant.mockReturnValue('tenant-a');
});

afterEach(() => {
  outSpy.mockRestore();
  logSpy.mockRestore();
});

describe('la hoja se cuelga de la familia de SALIDA, no de la de entrada', () => {
  it('es `subscription delivery sweep`, con alias `entrega barrer`', () => {
    const p = makePrograma();
    const sub = p.commands.find((c) => c.name() === 'subscription')!;
    const delivery = sub.commands.find((c) => c.name() === 'delivery')!;
    expect(delivery.aliases()).toContain('entrega');
    const sweep = delivery.commands.find((c) => c.name() === 'sweep')!;
    expect(sweep).toBeDefined();
    expect(sweep.aliases()).toContain('barrer');
  });

  it('reutiliza un `delivery` ya existente en vez de duplicarlo', () => {
    const program = new Command();
    program.exitOverride();
    const subscription = program.command('subscription');
    subscription.command('delivery').alias('entrega').command('list');
    registerWebhookSweepCommand(subscription, {
      palette,
      shutdown: vi.fn(async () => undefined as never),
      reportError: vi.fn(),
    });
    const deliveries = subscription.commands.filter((c) => c.name() === 'delivery');
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].commands.map((c) => c.name()).sort()).toEqual(['list', 'sweep']);
  });

  it('declara riesgo externo, y el núcleo le inyecta sus compuertas', () => {
    const p = makePrograma();
    const sweep = p.commands
      .find((c) => c.name() === 'subscription')!
      .commands.find((c) => c.name() === 'delivery')!
      .commands.find((c) => c.name() === 'sweep')!;
    const largos = sweep.options.map((o) => o.long);
    // externo ⇒ marcha seca, confirmación, llave de idempotencia y --live.
    expect(largos).toEqual(expect.arrayContaining(['--dry-run', '--yes', '--idempotency-key', '--live']));
  });
});

describe('la compuerta de efecto externo', () => {
  it('sin --live NO entrega: degrada a censo y lo dice', async () => {
    const p = makePrograma();
    await p.parseAsync(['subscription', 'delivery', 'sweep', '-t', 'tenant-a'], { from: 'user' });

    expect(mockBarrido).toHaveBeenCalledWith(expect.objectContaining({ marchaSeca: true }));
    expect(logs.join('\n')).toContain('sandbox: nothing was sent');
    expect(codigos).toEqual([0]);
  });

  it('con --live entrega de verdad', async () => {
    const p = makePrograma();
    await p.parseAsync(['subscription', 'delivery', 'sweep', '-t', 'tenant-a', '--live'], { from: 'user' });
    expect(mockBarrido).toHaveBeenCalledWith(expect.objectContaining({ marchaSeca: false }));
  });

  it('--dry-run manda aunque venga --live', async () => {
    const p = makePrograma();
    await p.parseAsync(
      ['subscription', 'delivery', 'sweep', '-t', 'tenant-a', '--live', '--dry-run'],
      { from: 'user' }
    );
    expect(mockBarrido).toHaveBeenCalledWith(expect.objectContaining({ marchaSeca: true }));
  });
});

describe('el alcance es una decisión, no un defecto', () => {
  it('sin inquilino y sin --all-tenants falla en vez de barrerlo todo', async () => {
    mockTenant.mockReturnValue(undefined);
    const p = makePrograma();
    await p.parseAsync(['subscription', 'delivery', 'sweep'], { from: 'user' });

    expect(mockBarrido).not.toHaveBeenCalled();
    expect(codigos).toEqual([1]);
    expect((errores[0] as Error).message).toContain('--all-tenants');
  });

  it('--all-tenants pasa alcance abierto: sin tenantId', async () => {
    mockTenant.mockReturnValue(undefined);
    const p = makePrograma();
    await p.parseAsync(['subscription', 'delivery', 'sweep', '--all-tenants', '--live'], { from: 'user' });
    expect(mockBarrido).toHaveBeenCalledWith(expect.objectContaining({ tenantId: undefined }));
    expect(codigos).toEqual([0]);
  });

  it('un --limit ilegible es error de uso, no un tope inventado', async () => {
    const p = makePrograma();
    await p.parseAsync(['subscription', 'delivery', 'sweep', '-t', 'tenant-a', '-n', 'muchas'], { from: 'user' });
    expect(mockBarrido).not.toHaveBeenCalled();
    expect((errores[0] as Error).message).toContain('Invalid --limit');
    expect(codigos).toEqual([1]);
  });
});

describe('lo que el barrido cuenta, el comando lo dice', () => {
  it('las muertas se anuncian con el modo de inspeccionarlas', async () => {
    mockBarrido.mockResolvedValue({
      ...resultadoVacio,
      vencidas: 3,
      entregadas: 1,
      muertas: 2,
      detalle: [],
    });
    const p = makePrograma();
    await p.parseAsync(['subscription', 'delivery', 'sweep', '-t', 'tenant-a', '--live'], { from: 'user' });

    const salida = logs.join('\n');
    expect(salida).toContain('dead 2');
    expect(salida).toContain('are now DEAD');
    expect(salida).toContain('/v1/webhooks/deliveries/<deliveryId>/retry');
    expect(salida).not.toContain('subscription delivery list');
  });

  it('las congeladas se dicen aunque nadie las haya tocado', async () => {
    mockBarrido.mockResolvedValue({ ...resultadoVacio, congeladas: 4 });
    const p = makePrograma();
    await p.parseAsync(['subscription', 'delivery', 'sweep', '-t', 'tenant-a', '--live'], { from: 'user' });
    expect(logs.join('\n')).toContain('DISABLED subscriptions and were left untouched');
  });

  it('--json emite el resultado entero, sin traza que lo ensucie', async () => {
    mockBarrido.mockResolvedValue({ ...resultadoVacio, vencidas: 2, entregadas: 2 });
    const p = makePrograma();
    await p.parseAsync(['subscription', 'delivery', 'sweep', '-t', 'tenant-a', '--live', '--json'], { from: 'user' });

    expect(mockBarrido).toHaveBeenCalledWith(expect.objectContaining({ traza: undefined }));
    const json = JSON.parse(logs.join('\n')) as { vencidas: number; entregadas: number };
    expect(json.vencidas).toBe(2);
    expect(json.entregadas).toBe(2);
  });

  it('una entrega muerta NO es fallo del barrido: sale 0', async () => {
    mockBarrido.mockResolvedValue({ ...resultadoVacio, vencidas: 1, muertas: 1 });
    const p = makePrograma();
    await p.parseAsync(['subscription', 'delivery', 'sweep', '-t', 'tenant-a', '--live'], { from: 'user' });
    expect(codigos).toEqual([0]);
  });
});

// I8b · part 13 (MNE-001-809, #150): under es-MX the sweep speaks Spanish from the catalogue, written here by hand
// before the code; flags, paths and counts pass through, and --json keeps its bytes.
describe('under es-MX, the sweep speaks Spanish', () => {
  afterEach(() => { resetLanguage(); });
  const es = async (...argv: string[]): Promise<string> => {
    setLanguage('es');
    let err = '';
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((c) => { err += String(c); return true; });
    await makePrograma().parseAsync(['subscription', 'delivery', 'sweep', ...argv], { from: 'user' });
    spy.mockRestore();
    const refusals = errores.map((e) => (e as { localized: () => string }).localized());
    return [...logs, err, ...refusals].join('\n');
  };

  it('the refusals keep exit 1, the sandbox, the ignored key, the verdict and the two warnings', async () => {
    expect(await es('--limit', '0')).toContain('--limit "0" no válido: usa un número positivo.');
    mockTenant.mockReturnValue(undefined);
    expect(await es()).toContain('El barrido necesita un alcance: pasa --tenant <uuid> (o define MNEMOSINE_TENANT) para barrer un despacho, o --all-tenants');
    expect(codigos).toEqual([1, 1]);
    mockTenant.mockReturnValue('tenant-a');
    mockBarrido.mockResolvedValue({ ...resultadoVacio, vencidas: 3, reintentables: 1, muertas: 1, congeladas: 1 });
    logs = [];
    const census = await es('--idempotency-key', 'k1');
    expect(census).toContain('sandbox: no se envió nada. Un webhook no tiene destino de pruebas: la URL es la del cliente. Agrega --live para reintentar de verdad.');
    expect(census).toContain('--idempotency-key no aplica al barrido: cada entrega ya lleva su propia llave estable (X-Webhook-ID), y deduplicar pasadas enteras saltaría entregas vencidas.');
    expect(census).toContain('Se barrería: despachos 1 · vencidas 3 · entregadas 0 · reintentables 1 · muertas 1 · congeladas 1');
    expect(census).toContain('1 entrega vencida pertenece a una suscripción DESACTIVADA y se dejó intacta: ni se reintentó ni se mató.');
    logs = [];
    const live = await es('--live', '-y');
    expect(live).toContain('Se barrió: despachos 1');
    expect(live).toContain('1 entrega agotó sus intentos y ahora está MUERTA: no se volverá a reintentar. Su id está en las líneas de arriba; la CLI todavía no tiene un verbo para listarla o reenviarla, la API sí: `GET /v1/webhooks/<subscriptionId>/deliveries?status=failed` y `POST /v1/webhooks/deliveries/<deliveryId>/retry`.');
    logs = [];
    expect(await es('--live', '-y', '--json')).toContain('"inquilinosRevisados": 1');
  });
});

// I8.6 · platform 3/3, part 2 (MNE-001-628, #268): every line the sweep prints comes from a key and goes out
// through process.stdout.write, never console.log; the English is the text before the change, byte for byte,
// written here by hand. The usage errors stay exit 1, now said out loud as ExitCode.FAILURE.
describe('the sweep prints by key through stdout', () => {
  const run = async (...argv: string[]): Promise<{ out: string; err: string }> => {
    let err = '';
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((c) => { err += String(c); return true; });
    await makePrograma().parseAsync(['subscription', 'delivery', 'sweep', ...argv], { from: 'user' });
    spy.mockRestore();
    return { out: outSpy.mock.calls.map((c) => String(c[0])).join(''), err };
  };

  it('the census writes the sandbox note, the verdict, the summary and the frozen warning, nothing through console', async () => {
    mockBarrido.mockImplementation(async (o: Parameters<typeof barrerEntregasVencidas>[0]) => {
      o?.traza?.({
        key: 'platform.sweep.trace.not_processed',
        params: { id: 'd1', event: 'invoice.paid', cause: '500, 100% %s' },
      });
      return { ...resultadoVacio, vencidas: 3, reintentables: 1, muertas: 1, congeladas: 2 };
    });
    const { out, err } = await run('-t', 'tenant-a', '--idempotency-key', 'k1');
    expect(out).toBe(
      "sandbox: nothing was sent. A webhook has no test endpoint — the URL is the customer's. Add --live to actually retry.\n" +
        '  could not be processed: d1 invoice.paid — 500, 100% %s\n' +
        '\n' +
        '  Would sweep: tenants 1 · due 3 · delivered 0 · retryable 1 · dead 1 · frozen 2\n' +
        '  2 due deliver(ies) belong to DISABLED subscriptions and were left untouched — neither retried nor killed.\n' +
        '\n'
    );
    expect(err).toBe(
      '  --idempotency-key does not apply to the sweep: each delivery already carries its own stable key ' +
        '(X-Webhook-ID), and deduplicating whole passes would skip due deliveries.\n'
    );
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('live writes «Swept» and the dead warning with the API that inspects them', async () => {
    mockBarrido.mockResolvedValue({ ...resultadoVacio, vencidas: 2, entregadas: 1, muertas: 1 });
    const { out } = await run('-t', 'tenant-a', '--live', '-y');
    expect(out).toBe(
      '\n' +
        '  Swept: tenants 1 · due 2 · delivered 1 · retryable 0 · dead 1 · frozen 0\n' +
        '  1 deliver(y/ies) exhausted their attempts and are now DEAD: they will not be retried again. Their ids are ' +
        'in the lines above; the CLI has no verb to list or resend them yet, the API does: ' +
        '`GET /v1/webhooks/<subscriptionId>/deliveries?status=failed` and `POST /v1/webhooks/deliveries/<deliveryId>/retry`.\n' +
        '\n'
    );
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('--json writes the result alone to stdout', async () => {
    mockBarrido.mockResolvedValue({ ...resultadoVacio, vencidas: 2, entregadas: 2 });
    const { out } = await run('-t', 'tenant-a', '--live', '-y', '--json');
    expect(out).toBe(`${JSON.stringify({ ...resultadoVacio, vencidas: 2, entregadas: 2 }, null, 2)}\n`);
    expect(logSpy).not.toHaveBeenCalled();
  });

  // MNE-001-1157 (#952): with --json, stdout carries the record only; the census note is for a person, so it
  // goes to stderr, plain (the palette's colour follows stdout), next to the ignored-key note.
  it('a census with --json and without --live leaves a stdout that JSON.parse reads whole, and the note on stderr', async () => {
    const result = { ...resultadoVacio, vencidas: 3, reintentables: 1, muertas: 1 };
    mockBarrido.mockResolvedValue(result);
    const { out, err } = await run('-t', 'tenant-a', '--json');
    expect(mockBarrido).toHaveBeenCalledWith(expect.objectContaining({ marchaSeca: true, traza: undefined }));
    expect(JSON.parse(out)).toEqual(result);
    expect(out).toBe(`${JSON.stringify(result, null, 2)}\n`);
    expect(err).toBe(
      "sandbox: nothing was sent. A webhook has no test endpoint — the URL is the customer's. Add --live to actually retry.\n"
    );
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('both usage errors are CliErrors by key with ExitCode.FAILURE, so the exit stays 1', async () => {
    await run('-t', 'tenant-a', '-n', 'muchas');
    mockTenant.mockReturnValue(undefined);
    await run();
    const [limit, scope] = errores as CliError[];
    expect(limit).toBeInstanceOf(CliError);
    expect(limit.message).toBe('Invalid --limit "muchas": use a positive number.');
    expect(limit.exitCode).toBe(ExitCode.FAILURE);
    expect(scope).toBeInstanceOf(CliError);
    expect(scope.message).toBe(
      'The sweep needs a scope: pass --tenant <uuid> (or set MNEMOSINE_TENANT) to sweep one tenant, or --all-tenants ' +
        'to sweep every active tenant. It does not default to everything: crossing every tenant is a decision, not a fallback.'
    );
    expect(scope.exitCode).toBe(ExitCode.FAILURE);
    expect(codigos).toEqual([1, 1]);
    expect(mockBarrido).not.toHaveBeenCalled();
  });

  it('under es-MX the same lines come out in Spanish, through stdout', async () => {
    setLanguage('es');
    try {
      mockBarrido.mockImplementation(async (o: Parameters<typeof barrerEntregasVencidas>[0]) => {
        o?.traza?.({
          key: 'platform.sweep.trace.outcome',
          params: { outcome: 'dead', id: 'd1', event: 'invoice.paid', attempts: '5' },
        });
        return { ...resultadoVacio, vencidas: 4, muertas: 2, congeladas: 2 };
      });
      const { out } = await run('-t', 'tenant-a', '--live', '-y');
      expect(out).toBe(
        '  ENTREGA MUERTA: d1 invoice.paid tras 5 intento(s)\n' +
          '\n' +
          '  Se barrió: despachos 1 · vencidas 4 · entregadas 0 · reintentables 0 · muertas 2 · congeladas 2\n' +
          '  2 entregas vencidas pertenecen a suscripciones DESACTIVADAS y se dejaron intactas: ni se reintentaron ni se mataron.\n' +
          '  2 entregas agotaron sus intentos y ahora están MUERTAS: no se volverán a reintentar. Sus ids están en las ' +
          'líneas de arriba; la CLI todavía no tiene un verbo para listarlas o reenviarlas, la API sí: ' +
          '`GET /v1/webhooks/<subscriptionId>/deliveries?status=failed` y `POST /v1/webhooks/deliveries/<deliveryId>/retry`.\n' +
          '\n'
      );
      expect(logSpy).not.toHaveBeenCalled();
    } finally {
      resetLanguage();
    }
  });
});
