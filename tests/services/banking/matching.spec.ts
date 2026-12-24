import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// Sin Postgres detrás. Las cuatro reglas y las dos compuertas son aritmética
// sobre datos que ya están en memoria: sembrar dos entidades, una cuenta, tres
// facturas y sus asientos para preguntar si 500 casa con 500 costaría cien
// líneas de andamio y no probaría nada que no se pueda probar aquí.
//
// Lo que SÍ necesita doble es la lectura de candidatos, porque el defecto que
// tenía era de SQL —proyectaba una columna distinta de la que filtraba— y ese
// se caza mirando la consulta que sale.
vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
}));
vi.mock('../../../src/database/scope.js', () => ({
  findByIdInScope: vi.fn(),
  requireByIdInScope: vi.fn(),
}));
vi.mock('../../../src/services/policy/policy-service.js', () => ({
  getPolicy: vi.fn(),
}));

import { query } from '../../../src/database/connection.js';
import { findByIdInScope, type Scope } from '../../../src/database/scope.js';
import {
  evaluarReglas,
  findBestMatch,
  techoDeMontoAuto,
  descriptionSimilarity,
  type Matchable,
  type MovimientoCotejable,
} from '../../../src/services/banking/matching.js';
import { FLOOR_MAX_AUTO_POST } from '../../../src/ai/floor.js';
import { BankTransactionType, type BankTransaction } from '../../../src/types/index.js';

const mockQuery = query as unknown as Mock;
const mockFindByIdInScope = findByIdInScope as unknown as Mock;

const ALCANCE: Scope = { kind: 'entity', tenantId: 'inq-1', entityId: 'ent-1' };

const mov = (over: Partial<MovimientoCotejable> = {}): MovimientoCotejable => ({
  amount: '1000.0000',
  transaction_date: new Date('2026-03-10T00:00:00Z'),
  description: 'TRANSFERENCIA SPEI ACME',
  merchant_name: null,
  ...over,
});

const candidato = (over: Partial<Matchable> = {}): Matchable => ({
  id: 'cand-1',
  type: 'invoice',
  amount: '1000.0000',
  date: new Date('2026-03-10T00:00:00Z'),
  description: 'TRANSFERENCIA SPEI ACME',
  ...over,
});

const movimientoCompleto = (over: Partial<BankTransaction> = {}): BankTransaction => ({
  id: 'tx-1',
  bank_account_id: 'cta-1',
  bank_transaction_id: 'BBVA-0001',
  transaction_date: new Date('2026-03-10T00:00:00Z'),
  posted_date: null,
  amount: '1000.0000',
  transaction_type: BankTransactionType.CREDIT,
  description: 'TRANSFERENCIA SPEI ACME',
  merchant_name: null,
  category: null,
  raw_data: null,
  is_matched: false,
  matched_at: null,
  matched_by: null,
  confidence_score: null,
  imported_at: new Date('2026-03-11T00:00:00Z'),
  import_batch_id: null,
  ...over,
});

const filas = <T>(rows: T[]) => ({ rows, rowCount: rows.length });

beforeEach(() => {
  mockQuery.mockReset();
  mockFindByIdInScope.mockReset();
});

// ============================================================
// LAS CUATRO REGLAS
// ============================================================

describe('regla 1 · importe exacto y misma fecha', () => {
  it('casa el candidato único con confianza 1.0 y lo declara auto-aplicable', () => {
    const r = evaluarReglas(mov(), [candidato()]);

    expect(r).not.toBeNull();
    expect(r!.rule).toBe('exact_amount_date');
    expect(r!.match_id).toBe('cand-1');
    expect(r!.confidence).toBe(1.0);
    expect(r!.auto_applicable).toBe(true);
    // El importe cotejado sale con los CUATRO decimales de la columna, no con
    // los dos de la costumbre: en F05a se cazaron tres defectos por esa poda.
    expect(r!.matched_amount).toBe('1000.0000');
  });

  it('no casa cuando hay dos candidatos idénticos: la ambigüedad no la resuelve esta regla', () => {
    const r = evaluarReglas(mov(), [
      candidato({ id: 'a' }),
      candidato({ id: 'b' }),
    ]);

    // Cae a las reglas siguientes, y ninguna puede nombrar un ganador sin
    // recurrir al texto. El resultado es «no sé», que es la respuesta correcta.
    expect(r).toBeNull();
  });

  it('la CUARTA cifra decimal decide: 1160.5001 no es 1160.5000', () => {
    // La poda a dos decimales —el defecto de F05a— habría hecho iguales estos
    // dos importes y la regla 1 habría casado en firme. Aquí no casa, y la
    // regla que sí lo recoge lo marca como no auto-aplicable.
    const r = evaluarReglas(
      mov({ amount: '1160.5000' }),
      [candidato({ amount: '1160.5001' })]
    );

    expect(r!.rule).not.toBe('exact_amount_date');
    expect(r!.auto_applicable).toBe(false);
  });
});

describe('regla 2 · importe exacto y fecha cercana', () => {
  it('casa dentro de los tres días con confianza 0.90 y auto-aplicable', () => {
    const r = evaluarReglas(
      mov(),
      [candidato({ date: new Date('2026-03-12T00:00:00Z') })]
    );

    expect(r!.rule).toBe('exact_amount_near_date');
    expect(r!.confidence).toBe(0.90);
    expect(r!.auto_applicable).toBe(true);
  });

  it('a cuatro días ya no es la regla 2 la que responde', () => {
    const r = evaluarReglas(
      mov(),
      [candidato({ date: new Date('2026-03-14T00:00:00Z') })]
    );

    expect(r?.rule).not.toBe('exact_amount_near_date');
  });
});

describe('regla 3 · descripción difusa', () => {
  it('con el importe DENTRO de la banda del 5 % pero no exacto, propone y no aplica', () => {
    // 1020 contra 1000: el 2 % cae en la tolerancia, así que quien elige a este
    // candidato y no a otro de la banda es la descripción. Señal blanda.
    const r = evaluarReglas(mov(), [candidato({ amount: '1020.0000' })]);

    expect(r!.rule).toBe('fuzzy_description');
    expect(r!.confidence).toBe(1.0);
    expect(r!.auto_applicable).toBe(false);
  });

  it('FUERA de la banda del 5 % el texto ya no rescata a nadie: el motor dice «no sé»', () => {
    // S4 · mutante 6/6, que estaba VIVO. Las dos pruebas de arriba usan
    // importes DENTRO de la banda —1020 contra 1000 es un 2 %, y el otro es
    // exacto—, así que ensanchar la tolerancia del 5 % al 95 % no cambiaba
    // ninguno de los dos veredictos y 5 516 pruebas seguían en verde.
    //
    // 1080 contra 1000 es un 8 %, con la MISMA descripción palabra por palabra.
    // Hoy no lo nombra ninguna regla: la 4 se queda en 0.64, por debajo de su
    // 0.75. «No sé» es la respuesta correcta —un depósito de 1 000 no es la
    // factura de 1 080— y con la banda abierta pasaría a ser
    // `fuzzy_description` con confianza 1.00: un silencio convertido en un
    // nombre seguro y equivocado, que es lo que un humano firma.
    //
    // El importe está DENTRO del ±10 % con que `getCandidates` acota en la
    // base, así que es un escenario que la producción puede dar de verdad.
    expect(evaluarReglas(mov(), [candidato({ amount: '1080.0000' })])).toBeNull();
  });

  it('el borde es el 5 %, y un peso más allá lo contesta otra regla y con otra confianza', () => {
    // La banda cerrada POR LA DERECHA. Sin este caso, el criterio podría
    // ensancharse sin que nada se moviera.
    expect(evaluarReglas(mov(), [candidato({ amount: '1050.0000' })])!.rule).toBe('fuzzy_description');

    const outsideBand = evaluarReglas(mov(), [candidato({ amount: '1051.0000' })])!;
    expect(outsideBand.rule, 'un peso fuera de la banda y la regla 3 sigue contestando').toBe(
      'puntaje_ponderado'
    );
    expect(outsideBand.confidence, 'y lo hace con una confianza que dice que no está segura').toBe(0.77);
  });

  it('con el importe EXACTO sí aplica, aunque la fecha esté lejos', () => {
    // Diecinueve días: las reglas 1 y 2 no llegan. Lo que sostiene el cotejo es
    // la identidad del importe al centavo, que no es texto, más una descripción
    // que confirma. Segunda señal dura.
    const r = evaluarReglas(
      mov(),
      [candidato({ date: new Date('2026-03-29T00:00:00Z') })]
    );

    expect(r!.rule).toBe('fuzzy_description');
    expect(r!.auto_applicable).toBe(true);
  });
});

describe('regla 4 · puntaje ponderado', () => {
  it('ya no se llama ml_prediction, porque no hay modelo ninguno detrás', () => {
    const r = evaluarReglas(
      mov(),
      [candidato({ amount: '1002.0000', date: new Date('2026-03-12T00:00:00Z'), description: 'TRANSFERENCIA SPEI ACMX' })]
    );

    expect(r!.rule).toBe('puntaje_ponderado');
    expect(r!.rule).not.toBe('ml_prediction');
  });

  it('supera el umbral de confianza y AUN ASÍ no se auto-aplica', () => {
    const r = evaluarReglas(
      mov(),
      [candidato({ amount: '1002.0000', date: new Date('2026-03-12T00:00:00Z'), description: 'TRANSFERENCIA SPEI ACMX' })]
    );

    // Ni el importe ni la fecha coinciden: 1002 contra 1000 y dos días de
    // separación. Con .45 y .25 de sumandos blandos el puntaje pasa de 0.85 sin
    // que ninguna señal sea una identidad, y el catálogo prohíbe aplicar eso.
    expect(r!.confidence).toBeGreaterThanOrEqual(0.85);
    expect(r!.auto_applicable).toBe(false);
  });
});

// ============================================================
// EL DESEMPATE, QUE ES DONDE ESTABA EL DEFECTO
// ============================================================

describe('el desempate', () => {
  it('no aplica entre dos candidatos que sólo la descripción separa', () => {
    // Mismo importe AL CENTAVO y misma fecha en los dos: las reglas 1 y 2 los
    // rechazaron por ambiguos. Y entonces la regla 3 los recogía: 'a' pasa su
    // 0.70 de parecido y 'b' no, así que se quedaba sola en la lista y se
    // aplicaba en firme —con el importe exacto como coartada, cuando el importe
    // exacto lo tenían los dos y no distinguía nada. Quien elegía era el texto.
    const r = evaluarReglas(mov(), [
      candidato({ id: 'a', description: 'TRANSFERENCIA SPEI ACME' }),
      candidato({ id: 'b', description: 'TRANSFERENCIA SPEI ACMX' }),
    ]);

    // El ganador por texto se sigue nombrando —para eso existe la vista previa—
    // pero no puede aplicarse solo.
    expect(r).not.toBeNull();
    expect(r!.rule).toBe('fuzzy_description');
    expect(r!.match_id).toBe('a');
    expect(r!.auto_applicable).toBe(false);
  });

  it('devuelve nada cuando los dos primeros están dentro del margen', () => {
    // Idénticos en las tres señales: no hay nada que los separe, ni siquiera
    // ruido. Nombrar a uno sería inventar una razón.
    const r = evaluarReglas(mov(), [
      candidato({ id: 'a' }),
      candidato({ id: 'b' }),
    ]);

    expect(r).toBeNull();
  });

  it('la descripción que decide es la misma que la regla 3 dejó pasar de largo', () => {
    // El número que hace todo esto posible: 0.68 no llega al 0.70 que la regla
    // 3 exige, así que ese par cae siempre en manos de la regla 4.
    const s = descriptionSimilarity('TRANSFERENCIA SPEI ACME', 'TRANSFERENCIA SPEI ACMX');

    expect(s).toBeGreaterThan(0.5);
    expect(s).toBeLessThan(0.70);
  });
});

// ============================================================
// LAS DOS COMPUERTAS
// ============================================================

describe('techoDeMontoAuto · el techo se combina con el piso por Math.min', () => {
  it('respeta un techo configurado por debajo del piso', () => {
    expect(techoDeMontoAuto('10000')).toBe(10000);
  });

  it('NO deja que la configuración levante el piso', () => {
    expect(techoDeMontoAuto('999999')).toBe(FLOOR_MAX_AUTO_POST);
    expect(techoDeMontoAuto(1_000_000)).toBe(FLOOR_MAX_AUTO_POST);
  });

  it('el "0" del catálogo es «sin compuerta propia», y entonces manda el piso', () => {
    expect(techoDeMontoAuto('0')).toBe(FLOOR_MAX_AUTO_POST);
  });

  it('un valor negativo o ilegible cierra la puerta, no la abre', () => {
    expect(techoDeMontoAuto('-1')).toBe(0);
    expect(techoDeMontoAuto('no-es-un-numero')).toBe(0);
  });
});

// ============================================================
// LA LECTURA DE CANDIDATOS: LO QUE SE FILTRA Y LO QUE SE COMPARA
// ============================================================

describe('getCandidates · la factura pagada a medias', () => {
  beforeEach(() => {
    mockFindByIdInScope.mockResolvedValue({ entity_id: 'ent-1' });
  });

  it('proyecta el SALDO y no el total, así que una parcialidad puede casar', () => {
    // Factura de 1160 con 660 ya cobrados: saldo 500. El depósito es de 500.
    // Antes entraba al rango por su saldo y se comparaba contra su total, de
    // modo que una factura parcialmente cobrada no casaba jamás.
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM invoices')) {
        return Promise.resolve(filas([{
          id: 'inv-parcial',
          type: 'invoice',
          amount: '500.0000',
          date: new Date('2026-03-10T00:00:00Z'),
          description: 'Factura A-1',
        }]));
      }
      return Promise.resolve(filas([]));
    });

    return findBestMatch('cta-1', movimientoCompleto({ amount: '500.0000' }), ALCANCE).then((r) => {
      expect(r).not.toBeNull();
      expect(r!.match_id).toBe('inv-parcial');
      expect(r!.confidence).toBe(1.0);

      const sqlFacturas = mockQuery.mock.calls.map((c) => c[0] as string).find((s) => s.includes('FROM invoices'))!;
      expect(sqlFacturas).toContain('amount_due as amount');
      expect(sqlFacturas).not.toContain('total_amount as amount');

    });
  });

  it('projects the bill BALANCE (amount_due) for a charge', async () => {
    mockQuery.mockResolvedValue(filas([]));
    await findBestMatch('cta-1', movimientoCompleto({ amount: '-500.0000' }), ALCANCE);
    const sqlGastos = mockQuery.mock.calls.map((c) => c[0] as string).find((s) => s.includes('FROM bills'))!;
    expect(sqlGastos).toContain('amount_due as amount');
    expect(sqlGastos).not.toContain('total_amount as amount');
  });
});

describe('getCandidates · the direction of the movement picks the ledger side (MNE-001-284)', () => {
  const tables = (): string[] =>
    mockQuery.mock.calls
      .map((c) => c[0] as string)
      .flatMap((s) =>
        s.includes('FROM invoices') ? ['invoices'] : s.includes('FROM bills') ? ['bills'] : s.includes('FROM journal_entry_lines') ? ['jel'] : []
      );
  const jelSql = (): string => mockQuery.mock.calls.map((c) => c[0] as string).find((s) => s.includes('FROM journal_entry_lines'))!;

  beforeEach(() => {
    mockFindByIdInScope.mockResolvedValue({ entity_id: 'ent-1', gl_account_id: 'gl-1' });
    mockQuery.mockResolvedValue(filas([]));
  });

  it('a deposit only reads receivables', async () => {
    await findBestMatch('cta-1', movimientoCompleto({ amount: '1160.0000' }), ALCANCE);
    expect(tables()).toEqual(['invoices', 'jel']);
    expect(jelSql()).toContain('jel.debit_amount IS NOT NULL');
    expect(jelSql()).not.toContain('jel.credit_amount IS NOT NULL');
  });

  it('a charge only reads payables', async () => {
    await findBestMatch('cta-1', movimientoCompleto({ amount: '-1160.0000' }), ALCANCE);
    expect(tables()).toEqual(['bills', 'jel']);
    expect(jelSql()).toContain('jel.credit_amount IS NOT NULL');
    expect(jelSql()).not.toContain('jel.debit_amount IS NOT NULL');
  });

  it('a zero movement reads neither', async () => {
    await findBestMatch('cta-1', movimientoCompleto({ amount: '0.0000' }), ALCANCE);
    expect(tables()).toEqual([]);
  });

  // MNE-001-1177: a card statement is stored debt positive (MNE-001-1154), so
  // on a credit-card account the sign reads the other way round.
  describe('on a credit-card account the liability sign decides (MNE-001-1177)', () => {
    beforeEach(() => {
      mockFindByIdInScope.mockResolvedValue({ entity_id: 'ent-1', gl_account_id: 'gl-1', account_type: 'credit-card' });
    });

    it('a card charge (+) reads payables and CREDIT book lines', async () => {
      await findBestMatch('cta-1', movimientoCompleto({ amount: '1160.0000' }), ALCANCE);
      expect(tables()).toEqual(['bills', 'jel']);
      expect(jelSql()).toContain('jel.credit_amount IS NOT NULL');
      expect(jelSql()).not.toContain('jel.debit_amount IS NOT NULL');
    });

    it('a payment to the card (−) reads receivables and DEBIT book lines', async () => {
      await findBestMatch('cta-1', movimientoCompleto({ amount: '-1160.0000' }), ALCANCE);
      expect(tables()).toEqual(['invoices', 'jel']);
      expect(jelSql()).toContain('jel.debit_amount IS NOT NULL');
      expect(jelSql()).not.toContain('jel.credit_amount IS NOT NULL');
    });

    it('a zero card movement reads neither', async () => {
      await findBestMatch('cta-1', movimientoCompleto({ amount: '0.0000' }), ALCANCE);
      expect(tables()).toEqual([]);
    });
  });

  it('reads the account type with the account, in scope', async () => {
    await findBestMatch('cta-1', movimientoCompleto({ amount: '1160.0000' }), ALCANCE);
    expect(mockFindByIdInScope).toHaveBeenCalledWith(
      'bank_accounts', 'cta-1', ALCANCE, { columns: 'entity_id, gl_account_id, account_type' }
    );
  });
});
