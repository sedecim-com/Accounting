import { describe, it, expect, vi, beforeEach } from 'vitest';

// vi.hoisted: bajo CommonJS un await de nivel superior es error de
// compilación, y los mocks capturan estas referencias al izarse.
const { getPolicyMock, fileValuesMock } = vi.hoisted(() => ({
  getPolicyMock: vi.fn(),
  fileValuesMock: vi.fn(),
}));

vi.mock('../../src/services/policy/policy-service.js', () => ({
  getPolicy: (...a: unknown[]) => getPolicyMock(...a),
}));
vi.mock('../../src/ai/providers/config.js', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  return { ...real, ingestFileValues: (...a: unknown[]) => fileValuesMock(...a) };
});

import { resolverUmbralesConPanel } from '../../src/ai/ingest-thresholds.js';
import { buildTools } from '../../src/ai/tools/index.js';
import { SUPERFICIE_DESATENDIDA, SUPERFICIE_DESATENDIDA_SANDBOX } from '../../src/ai/tools/superficie.js';

/**
 * LA FRONTERA DE LA CORRIDA DESATENDIDA.
 *
 * Dos mitades del mismo borde. El auto-posteo decide si un asiento llega al
 * mayor SIN humano, y lo gobernaba un booleano en un json local mientras las
 * dos claves del panel no las leía nadie: el despacho contestaba y no
 * cambiaba nada — contra la regla de la casa, que manda toda bifurcación de
 * criterio contable al panel con su lector. Y la sesión desatendida recibía
 * TODAS las herramientas por omisión: hoy inofensivo (ninguna puede
 * postear), pero la primera herramienta futura habría entrado a lo
 * desatendido sin que nadie lo decidiera.
 */

const CTX = { tenantId: 't-1', entityId: 'e-1' };

const politica = (respuestas: Record<string, { value: string; defined: boolean }>) => {
  getPolicyMock.mockImplementation((_ctx: unknown, key: string) => {
    const r = respuestas[key];
    if (!r) throw new Error(`política inesperada: ${key}`);
    return Promise.resolve({ key, ...r, question: key, rationale: null });
  });
};

beforeEach(() => {
  getPolicyMock.mockReset();
  fileValuesMock.mockReset();
  fileValuesMock.mockReturnValue({});
});

describe('la asimetría (A7): apagar es de cualquiera, encender es del panel', () => {
  it('sin nada, la omisión es conservadora y lo dice', async () => {
    politica({
      ingest_auto_post: { value: 'off', defined: false },
      ingest_auto_post_max_monto: { value: '10000', defined: false },
    });
    const r = await resolverUmbralesConPanel({}, CTX);
    expect(r.autoPost).toBe(false);
    expect(r.fuentes?.autoPost).toBe('omision');
    expect(r.fuentes?.maxAmount).toBe('omision');
  });

  it('la política del despacho enciende cuando nadie más habló', async () => {
    // Éste es el caso que antes NO funcionaba: el despacho contestaba 'on'
    // en el panel y no cambiaba nada, porque nadie leía la clave.
    politica({
      ingest_auto_post: { value: 'on', defined: true },
      ingest_auto_post_max_monto: { value: '5000', defined: true },
    });
    const r = await resolverUmbralesConPanel({}, CTX);
    expect(r.autoPost).toBe(true);
    expect(r.fuentes?.autoPost).toBe('politica');
    expect(r.maxAmount).toBe(5000);
    expect(r.fuentes?.maxAmount).toBe('politica');
  });

  it('el archivo del operador APAGA sobre la política, porque apagar es local', async () => {
    // Apagar siempre puede ser más local que encender: un operador que apagó
    // el auto-posteo en su máquina no debe verlo encendido por el panel.
    politica({
      ingest_auto_post: { value: 'on', defined: true },
      ingest_auto_post_max_monto: { value: '5000', defined: true },
    });
    fileValuesMock.mockReturnValue({ autoPost: false });
    const r = await resolverUmbralesConPanel({}, CTX);
    expect(r.autoPost).toBe(false);
    expect(r.fuentes?.autoPost).toBe('archivo');
  });

  it('la bandera APAGA sobre un panel encendido', async () => {
    politica({
      ingest_auto_post: { value: 'on', defined: true },
      ingest_auto_post_max_monto: { value: '5000', defined: true },
    });
    const r = await resolverUmbralesConPanel({ autoPost: false }, CTX);
    expect(r.autoPost).toBe(false);
    expect(r.fuentes?.autoPost).toBe('bandera');
  });

  // ESTA PRUEBA AFIRMABA LO CONTRARIO, Y ERA EL AGUJERO.
  //
  // Decía «la bandera explícita gana a todos» y pasaba: --auto-post encendía
  // sobre un panel en 'off'. Era una de las tres puertas al auto-posteo con
  // una sola custodiada. La compuerta de evidencia (A4) vive en el panel, así
  // que cualquier capa que encienda por su cuenta la rodea entera.
  it('la bandera NO enciende sobre un panel que no lo autorizó', async () => {
    politica({
      ingest_auto_post: { value: 'off', defined: true },
      ingest_auto_post_max_monto: { value: '5000', defined: true },
    });
    const r = await resolverUmbralesConPanel({ autoPost: true }, CTX);
    expect(r.autoPost, 'la bandera rodearía el peaje de la evidencia').toBe(false);
    expect(r.fuentes?.autoPost).toBe('politica');
    expect(r.encendidoIgnorado, 'y el intento no desaparece en silencio').toBe(true);
  });

  it('el archivo NO enciende sobre un panel en sombra, y la sombra sigue viva', async () => {
    // El escenario exacto que la auditoría integral II ejecutó: panel en
    // 'shadow' (el despacho contestó «mídelo primero») + archivo en true.
    // Antes: posteaba de verdad y no registraba ni un veredicto de sombra.
    politica({
      ingest_auto_post: { value: 'shadow', defined: true },
      ingest_auto_post_max_monto: { value: '5000', defined: true },
    });
    fileValuesMock.mockReturnValue({ autoPost: true });
    const r = await resolverUmbralesConPanel({}, CTX);
    expect(r.autoPost, 'el archivo rodeaba el peaje de la evidencia').toBe(false);
    expect(r.sombra, 'y la sombra dejaba de medir justo cuando más importaba').toBe(true);
    expect(r.encendidoIgnorado).toBe(true);
  });

  it('cuando el panel SÍ autoriza, la capa local puede confirmarlo y se le atribuye', async () => {
    politica({
      ingest_auto_post: { value: 'on', defined: true },
      ingest_auto_post_max_monto: { value: '5000', defined: true },
    });
    fileValuesMock.mockReturnValue({ autoPost: true });
    const r = await resolverUmbralesConPanel({}, CTX);
    expect(r.autoPost).toBe(true);
    expect(r.fuentes?.autoPost).toBe('archivo');
    expect(r.encendidoIgnorado).toBe(false);
  });

  it('un valor desconocido en el panel NO enciende nada', async () => {
    // El vocabulario está cerrado al declarar y abierto al escribir: un
    // «sí» tecleado a mano no puede acabar posteando sin revisión.
    politica({
      ingest_auto_post: { value: 'sí', defined: true },
      ingest_auto_post_max_monto: { value: '10000', defined: false },
    });
    const r = await resolverUmbralesConPanel({}, CTX);
    expect(r.autoPost).toBe(false);
  });
});

describe('el tope: apretar es de cualquiera, aflojar es del panel', () => {
  it('el operador puede bajar la exposición de su máquina', async () => {
    politica({
      ingest_auto_post: { value: 'on', defined: true },
      ingest_auto_post_max_monto: { value: '50000', defined: true },
    });
    fileValuesMock.mockReturnValue({ maxAmount: 8000 });
    const r = await resolverUmbralesConPanel({}, CTX);
    expect(r.maxAmount).toBe(8000);
    expect(r.fuentes?.maxAmount).toBe('archivo');
  });

  it('pero no puede subirla por encima de lo que el despacho contestó', async () => {
    // Invertiría quién responde por la contabilidad: el panel es del
    // despacho; el json, de una máquina.
    politica({
      ingest_auto_post: { value: 'on', defined: true },
      ingest_auto_post_max_monto: { value: '5000', defined: true },
    });
    fileValuesMock.mockReturnValue({ maxAmount: 50000 });
    const r = await resolverUmbralesConPanel({}, CTX);
    expect(r.maxAmount, 'el tope laxo del json no debe pisar el estricto del panel').toBe(5000);
    expect(r.fuentes?.maxAmount).toBe('politica');
  });

  it('la bandera tampoco puede aflojar el tope (A7: vivía fuera de la regla)', async () => {
    // El archivo ya respetaba la asimetría; la bandera no, así que
    // `--max-amount 999999` subía el tope por encima del panel.
    politica({
      ingest_auto_post: { value: 'on', defined: true },
      ingest_auto_post_max_monto: { value: '5000', defined: true },
    });
    const r = await resolverUmbralesConPanel({ maxAmount: 999999 }, CTX);
    expect(r.maxAmount).toBe(5000);
    expect(r.fuentes?.maxAmount).toBe('politica');
  });

  it('pero sí puede apretarlo', async () => {
    politica({
      ingest_auto_post: { value: 'on', defined: true },
      ingest_auto_post_max_monto: { value: '5000', defined: true },
    });
    const r = await resolverUmbralesConPanel({ maxAmount: 100 }, CTX);
    expect(r.maxAmount).toBe(100);
    expect(r.fuentes?.maxAmount).toBe('bandera');
  });
});

describe('la superficie desatendida es nombrada y falla cerrado', () => {
  const ctx = {
    entityId: 'e', entityName: 'E', tenantId: 't', currency: 'MXN',
    country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
  const deps = { model: 'm' } as never;

  it('la lista nombra herramientas que existen, todas', () => {
    // Si esto falla, alguien renombró una herramienta sin tocar la lista: la
    // superficie declarada ya no sería la real, y eso debe romper aquí y no
    // descubrirse en una corrida nocturna.
    expect(() => buildTools(ctx as never, deps, SUPERFICIE_DESATENDIDA)).not.toThrow();
  });

  it('con la lista, la sesión recibe exactamente esos nombres', () => {
    const todas = buildTools(ctx, deps);
    const recortadas = buildTools(ctx, deps, SUPERFICIE_DESATENDIDA);
    expect(recortadas.map((t) => t.name).sort()).toEqual([...SUPERFICIE_DESATENDIDA].sort());
    // The list was born as the whole surface, so that the commit that brought it changed no
    // behaviour. What stays outside since is named here: nobody has decided to let it in.
    // MNE-001-852: get_deferred_revenue.
    const outside = todas.map((t) => t.name).filter((n) => !SUPERFICIE_DESATENDIDA.includes(n));
    expect(outside).toEqual(['get_deferred_revenue']);
  });

  it('una herramienta nueva NO entra a lo desatendido por sí sola', () => {
    const todas = buildTools(ctx as never, deps).map((t) => t.name);
    const sinUna = SUPERFICIE_DESATENDIDA.filter((n) => n !== 'draft_journal_entry');
    const recortadas = buildTools(ctx as never, deps, sinUna).map((t) => t.name);
    expect(todas).toContain('draft_journal_entry');
    expect(recortadas, 'lo que no está en la lista no viaja').not.toContain('draft_journal_entry');
  });

  it('un nombre fantasma en la lista LANZA en vez de filtrar en silencio', () => {
    expect(() =>
      buildTools(ctx as never, deps, [...SUPERFICIE_DESATENDIDA, 'herramienta_renombrada'])
    ).toThrow(/no existen/);
  });

  it('la variante SANDBOX es la misma lista sin el brazo externo, y también es válida', () => {
    // S0.6: `jobs run-due` sin --live corre con esta variante. El único
    // alcance fuera del sistema de una corrida desatendida son las dos
    // lecturas contra el sistema del cliente con su credencial; quitarlas es
    // exactamente lo que la compuerta --live del kernel promete gobernar.
    const externas = ['external_pull', 'external_diff_trial_balance'];
    expect([...SUPERFICIE_DESATENDIDA_SANDBOX].sort()).toEqual(
      SUPERFICIE_DESATENDIDA.filter((n) => !externas.includes(n)).sort()
    );
    for (const n of externas) {
      expect(SUPERFICIE_DESATENDIDA_SANDBOX, `${n} no viaja sin --live`).not.toContain(n);
    }
    // Y sigue siendo una lista de nombres reales: si un renombre la rompe,
    // rompe aquí y no en una corrida nocturna.
    const recortadas = buildTools(ctx, deps, SUPERFICIE_DESATENDIDA_SANDBOX);
    expect(recortadas.map((t) => t.name).sort()).toEqual([...SUPERFICIE_DESATENDIDA_SANDBOX].sort());
  });
});
