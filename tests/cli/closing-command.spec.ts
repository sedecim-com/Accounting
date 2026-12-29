import { describe, it, expect, vi } from 'vitest';
import { Command } from 'commander';
import {
  registerClosingCommand,
  conteoParaSalida,
  renderCasillas,
  runClosingLine,
  verdictRows,
  renderSteps,
  runExitCode,
  type ClosingCommandDeps,
} from '../../src/cli/closing-command.js';
import { ValidationError } from '../../src/utils/errors.js';
import {
  CLOSING_STEPS,
  ClosingRunStateError,
  isClosingStep,
  type ClosingRunOutcome,
  type ClosingStep,
  type ClosingStepOutcome,
} from '../../src/services/accounting/closing-conductor.js';
import { auditProgram } from '../../src/cli/kernel/audit.js';
import { checkExitCode, riskOf, ExitCode } from '../../src/cli/kernel/index.js';
import {
  CLOSE_CHECK_CODES,
  type PeriodCloseChecklistItem,
} from '../../src/services/accounting/period-close.js';
import type { CloseReadiness, ClosablePeriod } from '../../src/ai/close-service.js';

// ============================================================
// F06b · `closing` contra el rulebook y contra su contrato de salida (§4):
// limpio 0, bloqueante 4, aviso 0 salvo --strict, código desconocido 2.
//
// El patrón es el de ap-command.spec: el programa se construye con dobles de
// los servicios (aquí NO se prueba el motor — eso lo hace
// close-checklist.spec y la integración), se le habla por parseAsync y se
// afirma sobre stdout/stderr y el código con que pidió apagarse.
// ============================================================

// ---- dobles --------------------------------------------------------

const mundo = vi.hoisted(() => ({
  periodos: [] as unknown[],
  readiness: undefined as unknown,
  explicacion: undefined as unknown,
  /** Country and standard of the active entity; none counts as Mexican. */
  books: {} as { country?: string; accountingStandard?: string },
  /** Cuántas veces se consultó el servicio de cierre: la promesa de que
   * `--check` a secas no toca la base se afirma con este contador. */
  consultas: 0,
}));

vi.mock('../../src/ai/context.js', () => ({
  bootstrapTenant: () => undefined,
  resolveEntity: () => Promise.resolve({ tenantId: 'T1', entityId: 'E1', entityName: 'Acme SA', ...mundo.books }),
}));

vi.mock('../../src/ai/close-service.js', () => ({
  listClosablePeriods: () => {
    mundo.consultas += 1;
    return Promise.resolve(mundo.periodos);
  },
  nextPeriodToClose: () => Promise.resolve(mundo.periodos[0]),
  getCloseReadiness: () => {
    mundo.consultas += 1;
    return Promise.resolve(mundo.readiness);
  },
}));

// The house period resolver (#327), answered from the same world: an id or
// the YYYY-MM of a listed period finds it, anything else is NOT_FOUND.
vi.mock('../../src/services/accounting/fiscal-calendar-service.js', async (importOriginal) => {
  const { NotFoundError } = await import('../../src/utils/errors.js');
  return {
    ...(await importOriginal<object>()),
    resolvePeriod: (_entityId: string, ref: string) => {
      const hit = (mundo.periodos as ClosablePeriod[]).find(
        (p) => p.id === ref || p.start_date.startsWith(`${ref}-`)
      );
      return hit ? Promise.resolve(hit) : Promise.reject(new NotFoundError('Fiscal period', ref));
    },
  };
});

vi.mock('../../src/services/accounting/close-explain.js', () => ({
  explainCloseCheck: () => {
    mundo.consultas += 1;
    return Promise.resolve(mundo.explicacion);
  },
}));

// Identity palette: assert on text, not ANSI codes.
const plain = {
  dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s,
  red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s,
};

const CASILLAS: PeriodCloseChecklistItem[] = [
  { codigo: 'entries-posted', item: 'All journal entries posted', is_complete: true, severity: 'blocking' },
  {
    codigo: 'bank-lines-unexplained', item: 'Bank statement lines explained',
    is_complete: false, severity: 'blocking', details: '2 movimiento(s) por 350.0000',
  },
  {
    codigo: 'bank-items-overdue', item: 'Reconciling items within their expected dates',
    is_complete: false, severity: 'warning', details: '1 partida(s) vencida(s)',
  },
];

const PERIODO: ClosablePeriod = {
  id: 'P-2026-08', period_name: '2026-08', period_number: 8,
  start_date: '2026-08-01', end_date: '2026-08-31',
  status: 'open', year_number: 2026, overdue: true,
};

function readiness(over: Partial<CloseReadiness> = {}): CloseReadiness {
  return {
    period: PERIODO,
    canClose: false,
    blockingIssues: ['2 movimiento(s) del extracto sin explicar al cierre'],
    warnings: ['1 partida(s) conciliatoria(s) pasaron su fecha esperada'],
    checklist: CASILLAS,
    ai: { pendingDrafts: 0, pendingQuestions: 0, pendingExternalOps: 0 },
    ...over,
  };
}

describe('conteoParaSalida', () => {
  it('cuenta sólo lo incompleto, separado por severidad', () => {
    expect(conteoParaSalida(CASILLAS)).toEqual({ blocking: 1, warning: 1 });
  });

  it('todo completo cuenta cero de cero: la salida es 0', () => {
    const limpio = CASILLAS.map((c) => ({ ...c, is_complete: true }));
    expect(conteoParaSalida(limpio)).toEqual({ blocking: 0, warning: 0 });
    expect(checkExitCode(conteoParaSalida(limpio))).toBe(ExitCode.OK);
  });

  it('el contrato §4 completo: bloqueante 4; sólo avisos 0, y 4 con --strict', () => {
    expect(checkExitCode(conteoParaSalida(CASILLAS))).toBe(ExitCode.VALIDATION);
    const soloAvisos = CASILLAS.filter((c) => c.severity !== 'blocking' || c.is_complete);
    expect(checkExitCode(conteoParaSalida(soloAvisos))).toBe(ExitCode.OK);
    expect(checkExitCode(conteoParaSalida(soloAvisos), { strict: true })).toBe(ExitCode.VALIDATION);
  });
});

describe('renderCasillas', () => {
  it('marca, código y prosa por casilla; el peso sólo cuando está incompleta', () => {
    const out = renderCasillas(CASILLAS, plain).join('\n');
    expect(out).toMatch(/✔ entries-posted.*All journal entries posted/);
    expect(out).not.toMatch(/entries-posted.*\[blocking\]/);
    expect(out).toMatch(/✘ bank-lines-unexplained.*\[blocking\]/);
    expect(out).toMatch(/✘ bank-items-overdue.*\[warning\]/);
  });

  it('muestra el detalle cuando lo hay', () => {
    const out = renderCasillas(CASILLAS, plain).join('\n');
    expect(out).toMatch(/2 movimiento\(s\) por 350\.0000/);
  });

  it('una selección vacía se dice, no se calla', () => {
    expect(renderCasillas([], plain).join('\n')).toMatch(/no checks selected/);
  });
});

describe('registro del comando closing', () => {
  const program = new Command();
  registerClosingCommand(program, {
    palette: plain,
    shutdown: () => undefined,
    reportError: () => undefined,
  });
  const closing = program.commands.find((c) => c.name() === 'closing');
  const hoja = (nombre: string) => closing?.commands.find((c) => c.name() === nombre);

  it('closing · cierre-proceso con sus hojas de lectura, el conductor y el expediente', () => {
    expect(closing).toBeDefined();
    expect(closing?.aliases()).toContain('cierre-proceso');
    const hojas = Object.fromEntries(
      (closing?.commands ?? []).map((c) => [c.name(), c.aliases()])
    );
    expect(hojas.preview).toContain('previsualizar');
    expect(hojas.check).toContain('verificar');
    expect(hojas.explain).toContain('explicar');
    // A6 añade el conductor y su expediente, y NADA MÁS: `start`, `status`,
    // `task*`, `approve`, `calendar*` y `template*` siguen siendo F06d y
    // siguen sin existir, ni siquiera como esqueleto.
    expect(hojas.run).toContain('ejecutar');
    expect(hojas.pack).toContain('paquete');
    // MNE-001-083 (#305) adds the fx group and its one leaf, the closing revaluation.
    expect(hojas.fx).toContain('cambio');
    // MNE-001-869 (#1068) adds the attestation group and its one leaf, the signature a person records.
    expect(hojas.attestation).toContain('atestacion');
    expect(Object.keys(hojas).sort()).toEqual(['attestation', 'check', 'explain', 'fx', 'pack', 'preview', 'run']);
    const attestationLeaves = (closing?.commands.find((c) => c.name() === 'attestation')?.commands ?? []).map(
      (c) => [c.name(), c.aliases()]
    );
    expect(attestationLeaves).toEqual([['record', ['registrar']]]);
    const fxLeaves = (closing?.commands.find((c) => c.name() === 'fx')?.commands ?? []).map((c) => [c.name(), c.aliases()]);
    expect(fxLeaves).toEqual([['revalue', ['revaluar']]]);

    const packGroup = closing?.commands.find((c) => c.name() === 'pack');
    const subleaves = Object.fromEntries(
      (packGroup?.commands ?? []).map((c) => [c.name(), c.aliases()])
    );
    expect(subleaves.generate).toContain('generar');
    // `comprobar` y no `verificar`: el diccionario del núcleo asigna
    // «verificar» a `check`, que es la hoja hermana de al lado.
    expect(subleaves.verify).toContain('comprobar');
    expect(Object.keys(subleaves).sort()).toEqual(['generate', 'verify']);
  });

  it('leer es ✓ para el agente; conducir el cierre y sellar el expediente, NO', () => {
    const riskOfPath = (path: string[]): { risk?: string; agent?: boolean } => {
      let cmd = closing;
      for (const n of path) cmd = cmd?.commands.find((c) => c.name() === n);
      const r = cmd ? riskOf(cmd) : undefined;
      return { risk: r?.risk, agent: r?.agentAllowed };
    };

    // Leer nunca certifica nada.
    for (const n of ['preview', 'check', 'explain']) {
      expect(riskOfPath([n]), n).toEqual({ risk: 'lectura', agent: true });
    }
    expect(riskOfPath(['pack', 'verify'])).toEqual({ risk: 'lectura', agent: true });

    // Conducir el cierre postea al mayor por tres de sus cinco pasos: es
    // irreversible, y el agente no lo invoca. Ésta es la asimetría que A7
    // construyó su única puerta para sostener.
    expect(riskOfPath(['run'])).toEqual({ risk: 'irreversible', agent: false });
    // Sellar escribe una fila de sólo-agregar, y tampoco la firma una máquina.
    expect(riskOfPath(['pack', 'generate'])).toEqual({ risk: 'escritura', agent: false });
    // The revaluation posts an entry and its mirror: irreversible, human-only.
    expect(riskOfPath(['fx', 'revalue'])).toEqual({ risk: 'irreversible', agent: false });
  });

  it('pasa la auditoría de consistencia sin violaciones', () => {
    expect(auditProgram(program)).toEqual([]);
  });

  it('las tres llevan el grupo de salida COMPLETO, no --json suelto', () => {
    for (const nombre of ['preview', 'check', 'explain']) {
      const longs = hoja(nombre)?.options.map((o) => o.long);
      expect(longs, nombre).toEqual(
        expect.arrayContaining(['--format', '--json', '--fields', '--output', '--quiet'])
      );
    }
  });

  it('preview y check llevan --strict; explain lleva -n/--limit y --period', () => {
    expect(hoja('preview')?.options.map((o) => o.long)).toContain('--strict');
    expect(hoja('check')?.options.map((o) => o.long)).toContain('--strict');
    const explain = hoja('explain');
    expect(explain?.options.map((o) => o.long)).toEqual(
      expect.arrayContaining(['--limit', '--period'])
    );
    expect(explain?.options.find((o) => o.long === '--limit')?.short).toBe('-n');
  });
});

// ---- conducta ------------------------------------------------------

async function correr(argv: string[], extra: Partial<ClosingCommandDeps> = {}) {
  let exitCode: number | undefined;
  const errs: unknown[] = [];
  const out: string[] = [];
  const err: string[] = [];
  mundo.consultas = 0;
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
    registerClosingCommand(p, {
      palette: plain,
      shutdown: (c: number) => { exitCode = c; },
      reportError: (e: unknown) => { errs.push(e); },
      ...extra,
    });
    await p.parseAsync(['node', 'mnemosine', ...argv]);
  } finally {
    process.stdout.write = stdoutOriginal;
    process.stderr.write = stderrOriginal;
  }
  return { exitCode, errs, out: out.join(''), err: err.join('') };
}

describe('closing check · el contrato de salida', () => {
  it('--check a secas imprime el registro entero SIN tocar la base, y sale 0', async () => {
    const r = await correr(['closing', 'check', '--check']);
    for (const codigo of CLOSE_CHECK_CODES) expect(r.out).toContain(codigo);
    expect(mundo.consultas, 'preguntar qué se puede verificar no cuesta una conexión').toBe(0);
    expect(r.exitCode).toBe(ExitCode.OK);
  });

  it('un código desconocido es error de USO (2) que lista los disponibles', async () => {
    const r = await correr(['closing', 'check', '--check', 'no-existe']);
    expect(r.exitCode).toBe(ExitCode.USAGE);
    expect(String(r.errs[0])).toMatch(/no-existe/);
    expect(String(r.errs[0])).toMatch(/previous-period-closed/);
    expect(mundo.consultas, 'el typo se rechaza ANTES de tocar la base').toBe(0);
  });

  it('completo, un bloqueante del motor manda exit 4', async () => {
    mundo.periodos = [PERIODO];
    mundo.readiness = readiness();
    const r = await correr(['closing', 'check']);
    expect(r.out).toMatch(/✘ bank-lines-unexplained.*\[blocking\]/);
    expect(r.exitCode).toBe(ExitCode.VALIDATION);
  });

  it('filtrado a una casilla de aviso: 0 a secas, 4 con --strict', async () => {
    mundo.periodos = [PERIODO];
    mundo.readiness = readiness();
    const suave = await correr(['closing', 'check', '--check', 'bank-items-overdue']);
    expect(suave.exitCode, 'el veredicto filtrado es SÓLO de lo pedido').toBe(ExitCode.OK);
    const duro = await correr(['closing', 'check', '--check', 'bank-items-overdue', '--strict']);
    expect(duro.exitCode).toBe(ExitCode.VALIDATION);
  });

  it('completo y sin casilla roja, un borrador de IA pendiente sigue mandando 4 — y se dice por stderr', async () => {
    mundo.periodos = [PERIODO];
    mundo.readiness = readiness({
      checklist: CASILLAS.map((c) => ({ ...c, is_complete: true, details: undefined })),
      blockingIssues: ['1 AI draft(s) dated inside this period are still pending review'],
      warnings: [],
      ai: { pendingDrafts: 1, pendingQuestions: 0, pendingExternalOps: 0 },
    });
    const r = await correr(['closing', 'check']);
    expect(r.exitCode).toBe(ExitCode.VALIDATION);
    expect(r.err, 'un exit 4 con todas las casillas en ✔ sería un misterio').toMatch(/AI draft/);
  });

  it('--fields se lee TAMBIÉN en la salida por omisión', async () => {
    mundo.periodos = [PERIODO];
    mundo.readiness = readiness();
    const r = await correr(['closing', 'check', '--fields', 'codigo']);
    expect(r.out).toContain('bank-lines-unexplained');
    // La columna de prosa NO se pidió: una bandera aceptada y no leída es
    // una promesa incumplida (la lección de ap reconcile).
    expect(r.out).not.toContain('All journal entries posted');
  });

  it('--json entrega el sobre versionado con las casillas como filas', async () => {
    mundo.periodos = [PERIODO];
    mundo.readiness = readiness();
    const r = await correr(['closing', 'check', '--json']);
    const sobre = JSON.parse(r.out) as { rows: Array<Record<string, unknown>> };
    expect(sobre.rows.map((f) => f.codigo)).toEqual(CASILLAS.map((c) => c.codigo));
    expect(sobre.rows[1].severity).toBe('blocking');
  });

  it('un periodo que no existe es NOT_FOUND (3), con los disponibles en el mensaje', async () => {
    mundo.periodos = [PERIODO];
    mundo.readiness = readiness();
    const r = await correr(['closing', 'check', '--period', '2026-99']);
    expect(r.exitCode).toBe(ExitCode.NOT_FOUND);
    expect(String(r.errs[0])).toMatch(/2026-08/);
  });
});

describe('closing preview · la listeza como veredicto', () => {
  it('bloqueado: enseña las casillas, los bloqueos y sale 4', async () => {
    mundo.periodos = [PERIODO];
    mundo.readiness = readiness();
    const r = await correr(['closing', 'preview']);
    expect(r.out).toMatch(/2026-08/);
    expect(r.out).toMatch(/Blocking:/);
    expect(r.out).toMatch(/cannot enter close/);
    expect(r.exitCode).toBe(ExitCode.VALIDATION);
  });

  it('limpio: lo dice y sale 0; con avisos, --strict endurece a 4', async () => {
    mundo.periodos = [PERIODO];
    mundo.readiness = readiness({ canClose: true, blockingIssues: [], warnings: [] });
    const limpio = await correr(['closing', 'preview']);
    expect(limpio.out).toMatch(/can enter close/);
    expect(limpio.exitCode).toBe(ExitCode.OK);

    mundo.readiness = readiness({ canClose: true, blockingIssues: [] });
    expect((await correr(['closing', 'preview'])).exitCode).toBe(ExitCode.OK);
    expect((await correr(['closing', 'preview', '--strict'])).exitCode).toBe(ExitCode.VALIDATION);
  });

  it('sin periodos abiertos no hay nada que previsualizar: 3, no un 0 vacío', async () => {
    mundo.periodos = [];
    const r = await correr(['closing', 'preview']);
    expect(r.exitCode).toBe(ExitCode.NOT_FOUND);
  });

  it('--json entrega el documento entero: veredicto, bloqueos y casillas', async () => {
    mundo.periodos = [PERIODO];
    mundo.readiness = readiness();
    const r = await correr(['closing', 'preview', '--json']);
    const sobre = JSON.parse(r.out) as { rows: Array<Record<string, unknown>> };
    expect(sobre.rows).toHaveLength(1);
    expect(sobre.rows[0].canClose).toBe(false);
    expect(sobre.rows[0].checklist).toHaveLength(CASILLAS.length);
  });
});

describe('MNE-001-995 · a box of Mexican law asked by its name on other books', () => {
  const WHY = /does not apply to the books of this entity/;
  const NOTHING = {
    codigo: 'rep-missing', item: 'Payments in period have their REP', remedio: 'x',
    not_applicable_key: 'accounting.close.not_of_these_books', total: 0, renglones: [],
  };
  const asked = async (argv: string[], books: typeof mundo.books = { country: 'US', accountingStandard: 'us_gaap' }) => {
    mundo.periodos = [PERIODO];
    mundo.readiness = readiness();
    mundo.explicacion = NOTHING;
    mundo.books = books;
    try { return await correr(argv); } finally { mundo.books = {}; }
  };

  it('closing check names every such box, exits 0 and gives no row', async () => {
    const r = await asked(['closing', 'check', '--check', 'rep-missing,sat-census-missing', '--json']);
    expect((JSON.parse(r.out) as { rows: unknown[] }).rows).toEqual([]);
    expect(r.err).toMatch(/^rep-missing, sat-census-missing: does not apply/m);
    expect(r.exitCode).toBe(ExitCode.OK);
  });

  it('for a person it does not say that no box was selected', async () => {
    const r = await asked(['closing', 'check', '--check', 'rep-missing']);
    expect(r.err).toMatch(WHY);
    expect(r.out).not.toContain(renderCasillas([], plain).join('\n').trim());
  });

  it('a box that is there is still listed and still decides the exit', async () => {
    const r = await asked(['closing', 'check', '--check', 'rep-missing,bank-lines-unexplained']);
    expect(r.out).toMatch(/bank-lines-unexplained/);
    expect(r.err).toMatch(WHY);
    expect(r.exitCode).toBe(ExitCode.VALIDATION);
  });

  it('says nothing on NIF books, wherever the entity was incorporated', async () => {
    const r = await asked(['closing', 'check', '--check', 'rep-missing'], { country: 'US', accountingStandard: 'mx_nif' });
    expect(r.err).not.toMatch(WHY);
  });

  it('closing explain gives the reason instead of "nothing to explain"', async () => {
    const person = await asked(['closing', 'explain', 'rep-missing']);
    expect(person.out).toMatch(WHY);
    expect(person.out).not.toMatch(/nothing to explain/);
    const json = await asked(['closing', 'explain', 'rep-missing', '--json']);
    expect((JSON.parse(json.out) as { rows: unknown[] }).rows).toEqual([]);
    expect(json.err).toMatch(WHY);
    expect([person.exitCode, json.exitCode]).toEqual([ExitCode.OK, ExitCode.OK]);
  });
});

describe('closing explain · la lente, no el veredicto', () => {
  const EXPLICACION = {
    codigo: 'bank-items-overdue',
    item: 'Reconciling items within their expected dates',
    remedio: 'mnemosine bank reconciling-item assign <session> <item> --expected <YYYY-MM-DD>',
    total: 3,
    renglones: [
      { id: 'RI-1', importe: '120.0000', fecha: '2026-08-02' },
      { id: 'RI-2', importe: '-30.5000', fecha: '2026-08-15' },
    ],
  };

  it('enseña los renglones y el remedio, y sale 0 AUNQUE haya ofensores', async () => {
    mundo.periodos = [PERIODO];
    mundo.explicacion = EXPLICACION;
    const r = await correr(['closing', 'explain', 'bank-items-overdue']);
    expect(r.out).toMatch(/RI-1/);
    // Dos decimales, no cuatro: la armonización del tronco unificó cómo se
    // imprime un importe. La fila sigue siendo la misma —la base guarda cuatro
    // por precisión cambiaria—; lo que cambió es cómo se enseña.
    expect(r.out).toMatch(/RI-1\s+120\.00\b/);
    expect(r.out).toMatch(/fix with: mnemosine bank reconciling-item assign/);
    expect(r.exitCode, 'el código del hallazgo lo da `closing check`; mirar sale 0').toBe(ExitCode.OK);
  });

  it('a remedy that travels with its key is rendered from the catalogue (#1373)', async () => {
    mundo.periodos = [PERIODO];
    mundo.explicacion = { ...EXPLICACION, remedio: 'not this text', remedy_key: 'accounting.close.remedy.entries_posted' };
    const r = await correr(['closing', 'explain', 'entries-posted']);
    expect(r.out).toContain('fix with: mnemosine entry post <entry_number>  (or mnemosine review for the ones pending approval)');
  });

  it('limpio, lo dice en prosa en vez de una tabla vacía', async () => {
    mundo.periodos = [PERIODO];
    mundo.explicacion = { ...EXPLICACION, total: 0, renglones: [] };
    const r = await correr(['closing', 'explain', 'bank-items-overdue']);
    expect(r.out).toMatch(/nothing to explain/);
    expect(r.exitCode).toBe(ExitCode.OK);
  });

  it('--json: los renglones como filas y el TOTAL real en el sobre — el recorte de --limit nunca calla', async () => {
    mundo.periodos = [PERIODO];
    mundo.explicacion = EXPLICACION;
    const r = await correr(['closing', 'explain', 'bank-items-overdue', '--json']);
    const sobre = JSON.parse(r.out) as { total: number; truncated: boolean; rows: unknown[] };
    expect(sobre.rows).toHaveLength(2);
    expect(sobre.total).toBe(3);
    expect(sobre.truncated).toBe(true);
    expect(r.err, 'el remedio es nota: viaja por stderr, no ensucia el pipe').toMatch(/fix with:/);
  });

  it('json and csv carry the remedy in every row: the stderr note is lost in a file (#99)', async () => {
    mundo.periodos = [PERIODO];
    mundo.explicacion = EXPLICACION;
    const json = await correr(['closing', 'explain', 'bank-items-overdue', '--json']);
    const rows = (JSON.parse(json.out) as { rows: Array<Record<string, unknown>> }).rows;
    expect(rows.map((x) => x.fix_with)).toEqual([EXPLICACION.remedio, EXPLICACION.remedio]);
    const csv = await correr(['closing', 'explain', 'bank-items-overdue', '--format', 'csv']);
    expect(csv.out.split('\n')[0]).toMatch(/fix_with/);
    expect(csv.out).toContain('mnemosine bank reconciling-item assign');
  });
});

// ============================================================
// A6 · EL CONTRATO DE SALIDA DEL CONDUCTOR, Y SU RENDER
//
// `salidaDeLaCorrida` es UNA regla para el ensayo y para la corrida de verdad,
// y por eso se prueba sola: la lección que la puso así viene de `payroll
// accrue`, donde la misma condición contestaba 4 en ensayo y 0 corriendo.
// ============================================================

describe('A6 · el código de salida de la corrida', () => {
  const stepOutcome = (
    step: ClosingStep,
    status: ClosingStepOutcome['status'],
    cause?: unknown
  ): ClosingStepOutcome => ({
    step,
    ordinal: CLOSING_STEPS.indexOf(step) + 1,
    status,
    processed: 0,
    amount: null,
    journalEntryIds: [],
    detail: '',
    priorAttempt: false,
    ...(cause !== undefined ? { cause } : {}),
  });

  const runOutcome = (steps: ClosingStepOutcome[]): ClosingRunOutcome => ({
    runId: 'R1',
    entityId: 'E1',
    periodId: 'P1',
    periodName: 'July 2026',
    status: 'completed',
    steps,
    haltedAtStep: null,
  });

  it('limpio sale 0', () => {
    expect(runExitCode(runOutcome(CLOSING_STEPS.map((s) => stepOutcome(s, 'done'))))).toBe(ExitCode.OK);
  });

  it('un paso bloqueado es un hallazgo: sale 4, como toda verificación', () => {
    expect(
      runExitCode(runOutcome([stepOutcome('accrue-benefits', 'done'), stepOutcome('verify-checklist', 'blocked')]))
    ).toBe(ExitCode.VALIDATION);
  });

  it('un motor que devolvió errores por renglón es un hallazgo de datos: 4, no el 1 genérico', () => {
    expect(runExitCode(runOutcome([stepOutcome('amortize-prepaids', 'failed')]))).toBe(ExitCode.VALIDATION);
  });

  it('un motor que LANZÓ sale con el código que su error merece', () => {
    // Un panel mal contestado es un 4 en `depreciation run`; aplanarlo a 1
    // aquí le quitaba a un guion la manera de distinguirlo de un proceso caído.
    expect(
      runExitCode(runOutcome([stepOutcome('depreciate-assets', 'failed', new ValidationError('base_depreciacion inválida'))]))
    ).toBe(ExitCode.VALIDATION);
    expect(
      runExitCode(runOutcome([stepOutcome('soft-close', 'failed', new ClosingRunStateError('X', 'estado'))]))
    ).toBe(ExitCode.BLOCKED);
    expect(runExitCode(runOutcome([stepOutcome('soft-close', 'failed', new Error('se cayó la conexión'))]))).toBe(
      ExitCode.FAILURE
    );
  });

  it('un paso omitido no es un hallazgo: un mes sin nada que devengar sale 0', () => {
    expect(runExitCode(runOutcome(CLOSING_STEPS.map((s) => stepOutcome(s, 'skipped'))))).toBe(ExitCode.OK);
  });

  it('el ensayo contesta LO MISMO que la corrida ante la misma condición', () => {
    const dryRun = runOutcome([stepOutcome('accrue-benefits', 'pending'), stepOutcome('verify-checklist', 'blocked')]);
    const real = runOutcome([stepOutcome('accrue-benefits', 'done'), stepOutcome('verify-checklist', 'blocked')]);
    expect(runExitCode(dryRun)).toBe(runExitCode(real));
  });
});

describe('A6 · el anexo de verify lleva también lo que el veredicto acusa', () => {
  const clean = {
    sealIntact: true,
    issued: true,
    issuedAt: null,
    envelopeMatches: true,
    figuresReproduce: true,
    identityUnchanged: true,
    expectedSeal: 'a'.repeat(64),
    recomputedSeal: 'a'.repeat(64),
    differences: [],
  };

  it('un expediente forjado sin diferencias de campo NO escribe un anexo vacío', () => {
    const rows = verdictRows({ ...clean, issued: false, envelopeMatches: false });
    expect(rows).toEqual([
      { kind: 'registry', path: 'closing_packs', expected: 'issued by these books', actual: 'not issued' },
    ]);
  });

  it('un sello roto va primero, con los dos sellos', () => {
    const rows = verdictRows({ ...clean, sealIntact: false, recomputedSeal: 'b'.repeat(64) });
    expect(rows[0]).toEqual({ kind: 'seal', path: 'seal', expected: 'a'.repeat(64), actual: 'b'.repeat(64) });
  });

  it('un sobre reescrito sobre un expediente emitido se dice; limpio, no hay filas', () => {
    expect(verdictRows({ ...clean, envelopeMatches: false })[0].kind).toBe('envelope');
    expect(verdictRows(clean)).toEqual([]);
  });
});

describe('A6 · la última línea dice lo que de verdad pasó', () => {
  const base: ClosingRunOutcome = {
    runId: 'R1',
    entityId: 'E1',
    periodId: 'P1',
    periodName: 'July 2026',
    status: 'completed',
    steps: [],
    haltedAtStep: null,
  };

  it('tras un ensayo NO manda a --resume: el ensayo no abrió ninguna corrida', () => {
    const clean = runClosingLine({ ...base, status: 'previewed' });
    expect(clean).toMatch(/Nothing was written/);
    expect(clean).not.toMatch(/--resume/);
    const blocked = runClosingLine({ ...base, status: 'previewed', haltedAtStep: 'verify-checklist' });
    expect(blocked).toMatch(/would block at verify-checklist/);
    expect(blocked).not.toMatch(/--resume/);
    const stopped = runClosingLine({ ...base, status: 'previewed', haltedAtStep: 'soft-close' }, 'soft-close');
    expect(stopped).toMatch(/would stop before soft-close/);
  });

  it('pero si el periodo YA tiene una corrida abierta, el ensayo manda a --resume', () => {
    // Si no lo dice, el consejo del ensayo manda a un comando que el conductor
    // va a negar: la segunda revisión lo construyó tras un bloqueo.
    for (const r of [
      runClosingLine({ ...base, status: 'previewed' }, undefined, true),
      runClosingLine({ ...base, status: 'previewed', haltedAtStep: 'verify-checklist' }, undefined, true),
      runClosingLine({ ...base, status: 'previewed', haltedAtStep: 'soft-close' }, 'soft-close', true),
    ]) {
      expect(r).toMatch(/--resume/);
    }
    // Another conductor still acting on the run: the advice is to wait, never --resume now.
    const live = runClosingLine({ ...base, status: 'previewed' }, undefined, true, true);
    expect(live).toMatch(/wait until the conductor acting on its run stops/);
  });

  it('tras un --stop-at no hay causa que arreglar: se paró porque se pidió', () => {
    const r = runClosingLine({ ...base, status: 'stopped', haltedAtStep: 'soft-close' }, 'soft-close');
    expect(r).toMatch(/Stopped before soft-close, as asked/);
    expect(r).not.toMatch(/Fix the cause/);
  });

  it('past the soft close there is nothing to resume: the seal goes to close --hard (#99)', () => {
    for (const r of [
      runClosingLine({ ...base, status: 'stopped', haltedAtStep: 'hard-close' }, 'hard-close'),
      runClosingLine({ ...base, status: 'failed', haltedAtStep: 'hard-close' }),
    ]) {
      expect(r).toMatch(/the period is soft-closed/);
      expect(r).toContain('mnemosine close --period "July 2026" --hard');
      expect(r).not.toMatch(/--resume/);
    }
  });

  it('bloqueado y fallido dicen dónde, y cómo continuar', () => {
    expect(runClosingLine({ ...base, status: 'blocked', haltedAtStep: 'verify-checklist' })).toMatch(
      /Blocked at verify-checklist.*--resume/
    );
    expect(runClosingLine({ ...base, status: 'failed', haltedAtStep: 'depreciate-assets' })).toMatch(
      /Failed at depreciate-assets.*--resume/
    );
  });

  it('completo manda a sellar el expediente de ESE periodo', () => {
    expect(runClosingLine(base)).toContain('closing pack generate "July 2026"');
  });
});

describe('A6 · renderPasos', () => {
  const c = { dim: (s: string) => s, red: (s: string) => `RED(${s})` };

  it('marca lo hecho, señala lo bloqueado en rojo y dice qué ya había anotado otro intento', () => {
    const lines = renderSteps(
      {
        runId: 'R1',
        entityId: 'E1',
        periodId: 'P1',
        periodName: 'July 2026',
        status: 'blocked',
        haltedAtStep: 'verify-checklist',
        steps: [
          {
            step: 'accrue-benefits',
            ordinal: 1,
            status: 'done',
            processed: 2,
            amount: '100.0000',
            journalEntryIds: ['J1'],
            detail: '2 accrued',
            priorAttempt: true,
          },
          {
            step: 'verify-checklist',
            ordinal: 4,
            status: 'blocked',
            processed: 5,
            amount: null,
            journalEntryIds: [],
            detail: 'blocking: two drafts',
            priorAttempt: false,
          },
        ],
      },
      c
    );
    expect(lines[0]).toContain('accrue-benefits');
    expect(lines[0]).toContain('2 accrued');
    expect(lines[0]).toContain('also recorded by an earlier attempt');
    expect(lines[1]).toMatch(/^RED\(/);
    expect(lines[1]).toContain('blocking: two drafts');
    expect(lines[1]).not.toContain('earlier attempt');
  });
});

describe('A6 · el orden de los pasos es contrato', () => {
  it('es el único orden en que el cierre puede ocurrir', () => {
    // Los motores postean antes del checklist para que su veredicto describa
    // el mes como se va a cerrar, y el checklist va antes del cierre suave que
    // autoriza. Escribirlo aquí impide que un reordenamiento «inofensivo»
    // pase sin que nadie lo note.
    expect([...CLOSING_STEPS]).toEqual([
      'accrue-benefits',
      'amortize-prepaids',
      'recognize-deferred-revenue',
      'depreciate-assets',
      'revalue-fx',
      'verify-checklist',
      'soft-close',
      'hard-close',
    ]);
  });

  it('isClosingStep no admite un paso inventado', () => {
    expect(isClosingStep('soft-close')).toBe(true);
    expect(isClosingStep('hard-close')).toBe(true);
    expect(isClosingStep('seal')).toBe(false);
    expect(isClosingStep('')).toBe(false);
  });
});
