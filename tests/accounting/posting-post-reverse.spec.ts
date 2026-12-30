import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { clienteFalso, type ClienteFalso, type ReglaConsulta } from '../helpers/fake-pg.js';
import { asientoFalso, lineaFalsa, ID } from '../helpers/entidades.js';
import type { JournalEntry, JournalEntryLine } from '../../src/types/index.js';
import type { AccountingError } from '../../src/utils/errors.js';

// vi.hoisted eleva estas referencias junto con los vi.mock que las capturan:
// sin esto haría falta un import dinámico (await de nivel superior), que bajo
// CommonJS es un error de compilación aunque el runtime lo soporte.
const { arnes, validateJournalEntry, attest, followNoteReversal, refreshAssetCard, disposedAssetOfEntry, countedItemOfEntry, writtenDownItemOfEntry } = vi.hoisted(() => ({
  arnes: { actual: null as ClienteFalso | null },
  validateJournalEntry: vi.fn(),
  attest: vi.fn(),
  followNoteReversal: vi.fn<(...a: unknown[]) => Promise<JournalEntry[]>>(),
  refreshAssetCard: vi.fn<(...a: unknown[]) => Promise<number>>(),
  disposedAssetOfEntry: vi.fn<(...a: unknown[]) => Promise<string | null>>(),
  countedItemOfEntry: vi.fn<(...a: unknown[]) => Promise<string | null>>(),
  writtenDownItemOfEntry: vi.fn<(...a: unknown[]) => Promise<string | null>>(),
}));

vi.mock('../../src/database/connection.js', () => ({
  withTransaction: vi.fn(async (fn: (c: unknown) => unknown) => fn(arnes.actual!.client)),
  query: vi.fn(),
  currentTenant: vi.fn(() => 'tenant-1'),
}));

// F01: el maker-checker lee la política del panel dentro de postJournalEntry;
// el arnés la deja en 'off' (el default de la casa) para que estas pruebas
// midan lo suyo. El propio maker-checker tiene sus pruebas aparte.
// MNE-001-876: a mirror with no date takes the entity's day, so the zone
// answers with the panel's default.
vi.mock('../../src/services/policy/policy-service.js', () => ({
  getPolicy: vi.fn(async (_ctx: unknown, key: string) => ({
    key, value: key === 'zona_horaria' ? 'America/Mexico_City' : 'off', defined: false, question: '', rationale: '',
  })),
}));

vi.mock('../../src/services/accounting/validation.js', () => ({
  validateJournalEntry: (...a: unknown[]) => validateJournalEntry(...a),
}));

vi.mock('../../src/services/blockchain/orchestrator.js', () => ({
  blockchainOrchestrator: { attestJournalEntry: (...a: unknown[]) => attest(...a) },
}));

// MNE-001-612: what a credit note's reversal posts besides its mirror, loaded on demand by posting.ts.
vi.mock('../../src/services/accounting/ar-ap-posting.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  followNoteReversal: (...a: unknown[]) => followNoteReversal(...a),
}));

// MNE-001-1208: the units a credit note returned, taken back with its entry; this note returned none.
vi.mock('../../src/services/inventory/sale-returns.js', () => ({ reverseNoteReturns: vi.fn(async () => []) }));

// MNE-001-646: the asset card a depreciation entry's reversal refreshes, loaded on demand by posting.ts.
vi.mock('../../src/services/assets/depreciation.js', () => ({
  refreshAssetCard: (...a: unknown[]) => refreshAssetCard(...a),
}));

// MNE-001-879: the asset an entry disposed of, loaded on demand by posting.ts.
vi.mock('../../src/services/assets/asset-disposal-link.js', () => ({
  disposedAssetOfEntry: (...a: unknown[]) => disposedAssetOfEntry(...a),
}));

// MNE-001-1211: the item an approved count adjusted, loaded on demand by posting.ts.
vi.mock('../../src/services/inventory/count-link.js', () => ({
  countedItemOfEntry: (...a: unknown[]) => countedItemOfEntry(...a),
}));

// MNE-001-1212: and the item an approved write-down to net realizable value belongs to.
vi.mock('../../src/services/inventory/nrv-link.js', () => ({
  writtenDownItemOfEntry: (...a: unknown[]) => writtenDownItemOfEntry(...a),
}));

import {
  postJournalEntry, reverseJournalEntry, voidJournalEntry, voidJournalEntryInTx, drainAttestations,
  SUBCENT_ADJUSTMENT_PRODUCER, subcentAdjustmentReference,
} from '../../src/services/accounting/posting.js';

/** El motor escribe el rastro de auditoría en TODA ruta de escritura del
 *  libro; el arnés es estricto y lo desconocería. Ver src/services/audit. */
const AUDITORIA: ReglaConsulta = { cuando: /INSERT INTO audit_log/, responde: {} };

const LINEAS_BD = [
  lineaFalsa({ line_number: 1, account_id: ID.cuentaA, debit_amount: '1000.0000' }),
  lineaFalsa({ line_number: 2, account_id: ID.cuentaB, credit_amount: '1000.0000' }),
];

/** El asiento que devuelve el SELECT ... FOR UPDATE. */
function reglas(entry: JournalEntry, extra: ReglaConsulta[] = []) {
  return clienteFalso([
      AUDITORIA,
    // R1: el posteo toma el candado compartido del periodo dentro de su transacción.
    { cuando: /SELECT status, period_name FROM fiscal_periods WHERE id = \$1 FOR SHARE/, responde: { rows: [{ status: 'open', period_name: 'Periodo de prueba' }] } },
    { cuando: /SELECT \* FROM journal_entries WHERE id = \$1 FOR UPDATE/, responde: { rows: [entry] } },
    { cuando: /SELECT \* FROM journal_entry_lines WHERE journal_entry_id/, responde: { rows: LINEAS_BD } },
    { cuando: /UPDATE journal_entries SET status = 'posted'|UPDATE journal_entries SET status = 'posted', posted_date/, responde: {} },
    { cuando: /UPDATE journal_entries\s+SET status = 'posted'/, responde: {} },
    { cuando: /INSERT INTO account_balances/, responde: {} },
    ...extra,
    { cuando: /SELECT \* FROM journal_entries WHERE id = \$1$/, responde: { rows: [entry] } },
  ]);
}

beforeEach(() => {
  validateJournalEntry.mockReset();
  validateJournalEntry.mockResolvedValue({ isValid: true, errors: [], warnings: [] });
  attest.mockReset();
  attest.mockResolvedValue(undefined);
  followNoteReversal.mockReset();
  followNoteReversal.mockResolvedValue([]);
  refreshAssetCard.mockReset();
  refreshAssetCard.mockResolvedValue(1);
  disposedAssetOfEntry.mockReset();
  disposedAssetOfEntry.mockResolvedValue(null);
  countedItemOfEntry.mockReset();
  countedItemOfEntry.mockResolvedValue(null);
  writtenDownItemOfEntry.mockReset();
  writtenDownItemOfEntry.mockResolvedValue(null);
});

describe('postJournalEntry · candados', () => {
  it('toma el asiento con FOR UPDATE: serializa posteos concurrentes del mismo id', async () => {
    const cf = (arnes.actual = reglas(asientoFalso()));
    await postJournalEntry(ID.asiento, ID.usuario);
    expect(cf.coincidencias(/FOR UPDATE/)).toHaveLength(1);
  });

  it('rechaza ALREADY_POSTED si ya estaba posteado, sin tocar saldos', async () => {
    const cf = (arnes.actual = reglas(asientoFalso({ status: 'posted' } as Partial<JournalEntry>)));
    await expect(postJournalEntry(ID.asiento, ID.usuario)).rejects.toThrow(/already posted/i);
    expect(cf.coincidencias(/INSERT INTO account_balances/)).toHaveLength(0);
  });

  it('rechaza ENTRY_VOID si el asiento está anulado', async () => {
    arnes.actual = reglas(asientoFalso({ status: 'void' } as Partial<JournalEntry>));
    await expect(postJournalEntry(ID.asiento, ID.usuario)).rejects.toThrow(/voided/i);
  });

  it('rechaza ENTRY_NOT_FOUND si no existe', async () => {
    arnes.actual = clienteFalso([
      AUDITORIA,
      { cuando: /FOR UPDATE/, responde: { rows: [] } },
    ]);
    await expect(postJournalEntry(ID.asiento, ID.usuario)).rejects.toThrow(/not found/i);
  });

  it('valida antes de postear: si falla, ni UPDATE ni saldos', async () => {
    validateJournalEntry.mockResolvedValue({ isValid: false, errors: ['desbalanceado'], reasons: ['desbalanceado'], warnings: [] });
    const cf = (arnes.actual = reglas(asientoFalso()));
    await expect(postJournalEntry(ID.asiento, ID.usuario)).rejects.toThrow(/Validation failed/);
    expect(cf.coincidencias(/UPDATE journal_entries/)).toHaveLength(0);
    expect(cf.coincidencias(/INSERT INTO account_balances/)).toHaveLength(0);
  });

  it('the refusal renders each reason of the validation in the language of its reader (MNE-001-796)', async () => {
    validateJournalEntry.mockResolvedValue({
      isValid: false, warnings: [],
      errors: ['Line 1: debit_amount must be positive', 'desbalanceado'],
      reasons: [{ key: 'accounting.entry.invalid.line_debit_not_positive', params: { line: 1 } }, 'desbalanceado'],
    });
    arnes.actual = reglas(asientoFalso());
    const err = (await postJournalEntry(ID.asiento, ID.usuario).catch((e: unknown) => e)) as AccountingError;
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.message).toBe('Validation failed: Line 1: debit_amount must be positive; desbalanceado');
    expect(err.localized('es')).toBe('La póliza no pasó la validación: Renglón 1: debit_amount debe ser positivo; desbalanceado');
  });

  it('al postear aplica un upsert de saldos por línea', async () => {
    const cf = (arnes.actual = reglas(asientoFalso()));
    await postJournalEntry(ID.asiento, ID.usuario);
    expect(cf.coincidencias(/INSERT INTO account_balances/)).toHaveLength(2);
  });

  /**
   * EL AGUJERO EN LA CADENA DE INTEGRIDAD.
   *
   * `attestEntryAsync` se disparaba al crear con autoPost, al revertir y al
   * anular — nunca aquí. Y postear un borrador es el camino normal: lo usan
   * `entry post`, REST, GraphQL y el posteo de nómina, que crea sin autoPost
   * y postea aparte. Todo asiento nacido borrador quedaba sin `entry_hash` y,
   * por tanto, fuera del sello del periodo.
   */
  it('postear un borrador lo mete en la cadena de atestación', async () => {
    arnes.actual = reglas(asientoFalso());
    await postJournalEntry(ID.asiento, ID.usuario);
    await drainAttestations(200);
    expect(attest, 'un asiento posteado desde borrador nunca entraba a la cadena').toHaveBeenCalledTimes(1);
    expect(attest).toHaveBeenCalledWith(
      expect.objectContaining({ journalEntryId: ID.asiento, entityId: ID.entidad })
    );
  });

  it('atesta DESPUÉS del commit, no dentro de la transacción', async () => {
    // El orquestador vuelve a leer el asiento de la base; dispararlo dentro de
    // la transacción es una carrera contra su propio commit. Se comprueba por
    // el orden observable: cuando se llama al espía, el trabajo de la
    // transacción ya está hecho.
    const cf = (arnes.actual = reglas(asientoFalso()));
    let consultasAlAtestar = -1;
    attest.mockImplementation(() => {
      consultasAlAtestar = cf.coincidencias(/INSERT INTO account_balances/).length;
      return Promise.resolve(undefined);
    });
    await postJournalEntry(ID.asiento, ID.usuario);
    await drainAttestations(200);
    expect(consultasAlAtestar, 'se atestó antes de terminar los saldos').toBe(2);
  });

  it('si la validación falla no se atesta nada', async () => {
    validateJournalEntry.mockResolvedValue({ isValid: false, errors: ['desbalanceado'], reasons: ['desbalanceado'], warnings: [] });
    arnes.actual = reglas(asientoFalso());
    await expect(postJournalEntry(ID.asiento, ID.usuario)).rejects.toThrow(/Validation failed/);
    await drainAttestations(200);
    expect(attest).not.toHaveBeenCalled();
  });

  it('un asiento ya posteado no se vuelve a atestar', async () => {
    arnes.actual = reglas(asientoFalso({ status: 'posted' } as Partial<JournalEntry>));
    await expect(postJournalEntry(ID.asiento, ID.usuario)).rejects.toThrow(/already posted/i);
    await drainAttestations(200);
    expect(attest).not.toHaveBeenCalled();
  });
});

// MNE-001-1006 · A draft is a stored figure posted later: one written before
// MNE-001-862 part 2g can hold a line finer than the cent.
describe('postJournalEntry · a draft written before the cent rule', () => {
  const draft = (lines: JournalEntryLine[], entry: Partial<JournalEntry> = {}) => clienteFalso([
    AUDITORIA,
    { cuando: /SELECT status, period_name FROM fiscal_periods WHERE id = \$1 FOR SHARE/, responde: { rows: [{ status: 'open', period_name: 'Periodo de prueba' }] } },
    { cuando: /SELECT \* FROM journal_entries WHERE id = \$1 FOR UPDATE/, responde: { rows: [asientoFalso(entry)] } },
    { cuando: /SELECT \* FROM journal_entry_lines WHERE journal_entry_id/, responde: { rows: lines } },
    { cuando: /SELECT functional_currency FROM legal_entities/, responde: { rows: [{ functional_currency: 'MXN' }] } },
    { cuando: /UPDATE journal_entries\s+SET status = 'posted'/, responde: {} },
    { cuando: /INSERT INTO account_balances/, responde: {} },
    { cuando: /SELECT \* FROM journal_entries WHERE id = \$1$/, responde: { rows: [asientoFalso(entry)] } },
  ]);
  const pair = (amount: string, tags: Record<string, unknown> | null = null) => [
    lineaFalsa({ line_number: 1, account_id: ID.cuentaA, debit_amount: amount, tags }),
    lineaFalsa({ line_number: 2, account_id: ID.cuentaB, credit_amount: amount, tags }),
  ];

  it('refuses its finer line by key, naming the draft and entry edit, and touches no balance', async () => {
    const cf = (arnes.actual = draft(pair('100.0058')));
    const e = (await postJournalEntry(ID.asiento, ID.usuario).catch((x: unknown) => x)) as AccountingError;
    expect(e.messageKey).toEqual({
      key: 'error.LINE_FINER_THAN_MINOR_UNIT.draft',
      params: { line: 1, amount: '100.0058', currency: 'MXN', decimals: 2, description: 'Asiento de prueba', entry: 'JE-2026-00007' },
    });
    expect(e.message).toContain('edit that line to the minor unit (entry edit JE-2026-00007) and post it again');
    expect(e.localized('es')).toContain('corrige ese renglón a la unidad mínima (entry edit JE-2026-00007)');
    expect(cf.coincidencias(/UPDATE journal_entries/)).toHaveLength(0);
    expect(cf.coincidencias(/INSERT INTO account_balances/)).toHaveLength(0);
  });

  it('names a draft with no description by an empty one', async () => {
    arnes.actual = draft(pair('0.505'), { description: null } as Partial<JournalEntry>);
    const e = (await postJournalEntry(ID.asiento, ID.usuario).catch((x: unknown) => x)) as AccountingError;
    expect(e.messageKey).toMatchObject({ params: { amount: '0.505', description: '' } });
  });

  it('asks for the currency only when a line has decimals: a whole amount is finer than no unit', async () => {
    const cf = (arnes.actual = draft(pair('1000.0000')));
    await postJournalEntry(ID.asiento, ID.usuario);
    expect(cf.coincidencias(/functional_currency/)).toHaveLength(0);
    expect(cf.coincidencias(/INSERT INTO account_balances/)).toHaveLength(2);
  });

  it("posts the draft of `ledger subcent correct`, whose fractions are its job (MNE-001-863)", async () => {
    const cf = (arnes.actual = draft(
      pair('0.0010', { producer: SUBCENT_ADJUSTMENT_PRODUCER }),
      { reference: subcentAdjustmentReference(ID.entidad) } as Partial<JournalEntry>
    ));
    await postJournalEntry(ID.asiento, ID.usuario);
    expect(cf.coincidencias(/functional_currency/)).toHaveLength(1);
    expect(cf.coincidencias(/INSERT INTO account_balances/)).toHaveLength(2);
  });
});

describe('reverseJournalEntry · NIF B-1', () => {
  /** El espejo lo crea createJournalEntry, que corre sobre el MISMO cliente. */
  function reglasReversa(original: JournalEntry, lineas = LINEAS_BD) {
    return clienteFalso([
      AUDITORIA,
      { cuando: /SELECT \* FROM journal_entries WHERE id = \$1 FOR UPDATE/, responde: { rows: [original] } },
      { cuando: /SELECT \* FROM journal_entry_lines WHERE journal_entry_id/, responde: { rows: lineas } },
      // R4: si el original trae líneas FX, el espejo pasa por la
      // verificación de origen y necesita la moneda funcional, que llega con el periodo.
      { cuando: /FROM fiscal_periods/, responde: { rows: [{ id: ID.periodo, functional_currency: 'MXN' }] } },
      { cuando: /INSERT INTO entity_sequences/, responde: { rows: [{ value: '8' }] } },
      { cuando: /INSERT INTO journal_entries/, responde: {} },
      { cuando: /INSERT INTO journal_entry_lines/, responde: {} },
      {
        cuando: /SELECT \* FROM journal_entries WHERE id = \$1$/,
        responde: { rows: [asientoFalso({ id: 'espejo', status: 'posted', is_reversal: true } as Partial<JournalEntry>)] },
      },
      { cuando: /UPDATE journal_entries SET status = 'posted'/, responde: {} },
      { cuando: /INSERT INTO account_balances/, responde: {} },
      { cuando: /UPDATE journal_entries SET reversed_by_entry_id/, responde: {} },
      { cuando: /UPDATE journal_entries SET notes/, responde: {} },
      { cuando: /SELECT tenant_id FROM legal_entities/, responde: { rows: [{ tenant_id: 'tenant-1' }] } },
      { cuando: /e\.source_type IN \(\$3, \$4\)/, responde: { rows: [] } },
    ]);
  }

  it('rechaza reversar un borrador: nunca tocó saldos', async () => {
    const cf = (arnes.actual = reglasReversa(asientoFalso({ status: 'draft' } as Partial<JournalEntry>)));
    await expect(reverseJournalEntry(ID.asiento, ID.usuario)).rejects.toThrow(/never touched the ledger|ENTRY_NOT_POSTED/);
    expect(cf.coincidencias(/INSERT INTO account_balances/)).toHaveLength(0);
  });

  it('rechaza una segunda reversa: duplicaría el efecto en saldos', async () => {
    const cf = (arnes.actual = reglasReversa(
      asientoFalso({ status: 'posted', reversed_by_entry_id: 'espejo-previo' } as Partial<JournalEntry>)
    ));
    await expect(reverseJournalEntry(ID.asiento, ID.usuario)).rejects.toThrow(/already has a reversal|ALREADY_REVERSED/);
    expect(cf.coincidencias(/INSERT INTO account_balances/)).toHaveLength(0);
  });

  // MNE-001-627 (#151): the refusals throw by key; the English is today's, and a Spanish session reads Spanish.
  it('las negativas del motor van por clave: inglés de hoy en message, español al pintarlas', async () => {
    arnes.actual = reglasReversa(asientoFalso({ status: 'posted', reversed_by_entry_id: 'espejo-previo' } as Partial<JournalEntry>));
    const reversed = (await reverseJournalEntry(ID.asiento, ID.usuario).catch((e: unknown) => e)) as AccountingError;
    expect(reversed).toMatchObject({
      code: 'ALREADY_REVERSED',
      messageKey: { key: 'error.ALREADY_REVERSED', params: { entry: 'JE-2026-00007' } },
      message: 'Entry JE-2026-00007 already has a reversal — reversing again would corrupt balances',
    });
    expect(reversed.localized('es')).toBe('La póliza JE-2026-00007 ya tiene reversión — revertirla otra vez corrompería los saldos');

    arnes.actual = reglas(asientoFalso({ status: 'posted' } as Partial<JournalEntry>));
    const posted = (await postJournalEntry(ID.asiento, ID.usuario).catch((e: unknown) => e)) as AccountingError;
    expect(posted).toMatchObject({ code: 'ALREADY_POSTED', messageKey: { key: 'error.ALREADY_POSTED.post' }, message: 'Journal entry is already posted' });
    expect(posted.localized('es')).toBe('La póliza ya está aplicada');
  });

  it('crea el espejo con las columnas invertidas y lo marca como reversa', async () => {
    const cf = (arnes.actual = reglasReversa(asientoFalso({ status: 'posted' } as Partial<JournalEntry>)));
    await reverseJournalEntry(ID.asiento, ID.usuario, { reason: 'error de captura' });

    const lineas = cf.coincidencias(/INSERT INTO journal_entry_lines/);
    expect(lineas).toHaveLength(2);
    // La línea 1 del original era cargo 1000 → en el espejo debe ser abono 1000.
    expect(lineas[0].params[4]).toBeNull();
    expect(lineas[0].params[5]).toBe('1000.0000');
    expect(lineas[1].params[4]).toBe('1000.0000');
    expect(lineas[1].params[5]).toBeNull();

    const cab = cf.coincidencias(/INSERT INTO journal_entries/)[0].params;
    expect(cab[11]).toBe(true);            // is_reversal
    expect(cab[12]).toBe(ID.asiento);      // reverses_entry_id
  });

  it('el espejo CRUZA los lados extranjeros: el origen sobrevive a la reversión (R4)', async () => {
    // La primera versión del espejo nacía sólo-funcional — la pérdida de
    // origen que R4 existe para matar, reintroducida por la puerta de la
    // reversión. El adversarial la cazó con una prueba que fallaba; ésta
    // la ancla en unitario: cargo USD → abono USD con foreign CRUZADO y la
    // MISMA tasa, y la verificación del motor pasa porque el original pasó.
    const lineasFx = [
      lineaFalsa({
        line_number: 1, account_id: ID.cuentaA, debit_amount: '1712.3400',
        currency_code: 'USD', foreign_debit: '100.00', exchange_rate: '17.1234',
      } as never),
      lineaFalsa({
        line_number: 2, account_id: ID.cuentaB, credit_amount: '1712.3400',
        currency_code: 'USD', foreign_credit: '100.00', exchange_rate: '17.1234',
      } as never),
    ];
    const cf = (arnes.actual = reglasReversa(asientoFalso({ status: 'posted' } as Partial<JournalEntry>), lineasFx));
    await reverseJournalEntry(ID.asiento, ID.usuario);

    const espejo = cf.coincidencias(/INSERT INTO journal_entry_lines/);
    expect(espejo).toHaveLength(2);
    // Original línea 1: DR 1712.34, foreign_debit 100. Espejo: CR 1712.34
    // y el extranjero cruzado a foreign_credit, misma moneda, misma tasa.
    expect(espejo[0].params.slice(9, 13)).toEqual(['USD', null, '100.00', '17.1234']);
    expect(espejo[1].params.slice(9, 13)).toEqual(['USD', '100.00', null, '17.1234']);
    // #699: the mirror copies no tags, so an IEPS move it undoes stops counting with its original.
    expect(espejo.map((l) => l.params[13])).toEqual([null, null]);
  });

  it('MNE-001-862 · an entry posted at four decimals before the cent rule is still reversed, as it was posted', async () => {
    // USD 33.35 × 17.1141 = 570.755235: posted as 570.7552 then, 570.76 now.
    // The mirror is what was posted, not a new conversion: refusing it would
    // leave every earlier foreign-currency entry impossible to reverse or void.
    const posted = [
      lineaFalsa({
        line_number: 1, account_id: ID.cuentaA, debit_amount: '570.7552',
        currency_code: 'USD', foreign_debit: '33.35', exchange_rate: '17.1141',
      } as never),
      lineaFalsa({
        line_number: 2, account_id: ID.cuentaB, credit_amount: '570.7552',
        currency_code: 'USD', foreign_credit: '33.35', exchange_rate: '17.1141',
      } as never),
    ];
    const cf = (arnes.actual = reglasReversa(asientoFalso({ status: 'posted' } as Partial<JournalEntry>), posted));
    await reverseJournalEntry(ID.asiento, ID.usuario);

    const mirror = cf.coincidencias(/INSERT INTO journal_entry_lines/);
    expect(mirror.map((l) => l.params.slice(4, 6))).toEqual([[null, '570.7552'], ['570.7552', null]]);
    expect(mirror[0].params.slice(9, 13)).toEqual(['USD', null, '33.35', '17.1141']);
  });

  it('enlaza el original con su espejo en la misma transacción', async () => {
    const cf = (arnes.actual = reglasReversa(asientoFalso({ status: 'posted' } as Partial<JournalEntry>)));
    await reverseJournalEntry(ID.asiento, ID.usuario);
    const enlace = cf.coincidencias(/UPDATE journal_entries SET reversed_by_entry_id/);
    expect(enlace).toHaveLength(1);
    expect(enlace[0].params[1]).toBe(ID.asiento);
  });

  it('el espejo queda posteado y afecta saldos', async () => {
    const cf = (arnes.actual = reglasReversa(asientoFalso({ status: 'posted' } as Partial<JournalEntry>)));
    await reverseJournalEntry(ID.asiento, ID.usuario);
    expect(cf.coincidencias(/INSERT INTO account_balances/)).toHaveLength(2);
  });

  it('MNE-001-1220 · a credit note\'s entry is refused naming `credit-note void`, and no follow-up is posted', async () => {
    const cf = (arnes.actual = reglasReversa(asientoFalso({ status: 'posted', source_type: 'credit_note' } as Partial<JournalEntry>)));
    await expect(reverseJournalEntry(ID.asiento, ID.usuario, { reversalDate: '2026-07-10' })).rejects.toMatchObject({
      messageKey: { key: 'error.DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR', params: { command: 'credit-note void' } },
    });
    expect(followNoteReversal).not.toHaveBeenCalled();
    expect(cf.coincidencias(/INSERT INTO journal_entries/)).toHaveLength(0);
  });

  it('MNE-001-612 · an entry of any other source posts no follow-up and attests the mirror alone', async () => {
    // MNE-001-952: a receipt's entry is refused here now, so a bank fee's stands for «any other source».
    arnes.actual = reglasReversa(asientoFalso({ status: 'posted', source_type: 'bank_fee' } as Partial<JournalEntry>));
    await reverseJournalEntry(ID.asiento, ID.usuario);
    expect(followNoteReversal).not.toHaveBeenCalled();
    expect(refreshAssetCard).not.toHaveBeenCalled();
    await drainAttestations(200);
    expect(attest).toHaveBeenCalledTimes(1);
  });

  const ASSET = '55555555-5555-4555-8555-555555555555';
  const depreciation = () =>
    asientoFalso({ status: 'posted', source_type: 'depreciation', source_id: ASSET } as Partial<JournalEntry>);

  it("MNE-001-646 · a depreciation entry's reversal refreshes its asset card on the same client, scoped by the entry's entity", async () => {
    const cf = (arnes.actual = reglasReversa(depreciation()));
    await reverseJournalEntry(ID.asiento, ID.usuario);
    expect(refreshAssetCard.mock.calls).toEqual([[cf.client, ID.entidad, ASSET]]);
    expect(followNoteReversal).not.toHaveBeenCalled();
  });

  it('MNE-001-646 · a card that was not refreshed refuses the reversal', async () => {
    refreshAssetCard.mockResolvedValue(0);
    arnes.actual = reglasReversa(depreciation());
    await expect(reverseJournalEntry(ID.asiento, ID.usuario)).rejects.toMatchObject({ code: 'ASSET_CARD_NOT_REFRESHED' });
  });

  it('MNE-001-646 · a depreciation entry that names no asset is refused without asking for a card', async () => {
    arnes.actual = reglasReversa(asientoFalso({ status: 'posted', source_type: 'depreciation' } as Partial<JournalEntry>));
    await expect(reverseJournalEntry(ID.asiento, ID.usuario)).rejects.toMatchObject({ code: 'ASSET_CARD_NOT_REFRESHED' });
    expect(refreshAssetCard).not.toHaveBeenCalled();
  });

  // MNE-001-879 · the entry of an approved asset disposal has no undo yet: the
  // shared reversal core asks the disposal link, loaded on demand, and refuses.
  const DRAFT = '66666666-6666-4666-8666-666666666666';
  const fromDraft = () =>
    asientoFalso({ status: 'posted', source_type: 'ai_draft', source_id: DRAFT } as Partial<JournalEntry>);

  // The rule itself runs against the fake client: what it asks, and what it says of each kind of refund.
  it.each([
    ['a vendor gave back', 'vendor_credit_refund', 'vendor-credit refund record'],
    ['a customer got back', 'credit_note_refund', 'credit-note refund record'],
  ])('MNE-001-1251 · the mirror that undid what %s is refused by key, naming the command that records it again', async (_what, source, command) => {
    const mirror = asientoFalso({ status: 'posted', entry_number: 'JE-2026-00012', is_reversal: true, reverses_entry_id: 'refund' } as Partial<JournalEntry>);
    const cf = reglas(mirror, [{
      cuando: /e\.source_type IN \(\$3, \$4\)/, responde: { rows: [{
        refund: 'JE-2026-00011', source, document: 'DOC-1', amount: '50.00', currency: 'MXN', functional: 'MXN', ledger_id: 'l-1', ledger: '1112', known: true, bank: 'box-1',
      }] },
    }, {
      cuando: /FROM bank_accounts b LEFT JOIN accounts a/, responde: { rows: [{ id: 'box-1', account_name: 'Caja', account_type: 'petty-cash', currency: 'MXN', is_active: true, ledger_id: 'l-1', is_named: true }] },
    }, {
      cuando: /SELECT account_name, gl_account_id, currency_code FROM bank_accounts/, responde: { rows: [{ account_name: 'Caja', gl_account_id: 'l-1', currency_code: 'MXN' }] },
    }]);
    arnes.actual = cf;
    const err = (await reverseJournalEntry(ID.asiento, ID.usuario).catch((e: unknown) => e)) as AccountingError;
    expect(err).toMatchObject({
      code: 'REFUND_MIRROR_NOT_REVERSIBLE',
      messageKey: { params: { entry: 'JE-2026-00012', refund: 'JE-2026-00011', document: 'DOC-1', command, amount: '50.00', bank: 'box-1', account: 'Caja', ledger: '1112' } },
    });
    expect(err.localized('en')).toContain(`with mnemosine ${command} DOC-1 --amount 50.00 --date <day> --bank box-1. Nothing`);
    expect(err.localized('es')).toContain(`con mnemosine ${command} DOC-1 --amount 50.00 --date <día> --bank box-1. No se`);
    expect(cf.coincidencias(/e\.source_type IN/)[0].params?.slice(0, 2)).toEqual(['refund', mirror.entity_id]);
    expect(cf.coincidencias(/INSERT INTO journal_entries/)).toHaveLength(0);
  });

  it.each(['vendor_credit_refund', 'credit_note_refund'])('MNE-001-1251 · a %s is not undone before its own day, and is on that day', async (source) => {
    const refund = () => asientoFalso({ status: 'posted', entry_number: 'JE-2026-00011', source_type: source, entry_date: new Date(2026, 9, 5) } as Partial<JournalEntry>);
    const cf = (arnes.actual = reglasReversa(refund()));
    const err = (await reverseJournalEntry(ID.asiento, ID.usuario, { reversalDate: '2026-10-04' }).catch((e: unknown) => e)) as AccountingError;
    expect(err).toMatchObject({
      code: 'VALIDATION_ERROR',
      messageKey: { key: 'error.VALIDATION_ERROR.refund_undone_before_its_day', params: { entry: 'JE-2026-00011', date: '2026-10-04', day: '2026-10-05' } },
    });
    expect(err.localized('es')).toContain('no se deshace con fecha 2026-10-04');
    expect(cf.coincidencias(/INSERT INTO journal_entries/)).toHaveLength(0);
    const same = (arnes.actual = reglasReversa(refund()));
    await reverseJournalEntry(ID.asiento, ID.usuario, { reversalDate: '2026-10-05' });
    expect(same.coincidencias(/INSERT INTO journal_entries/)).toHaveLength(1);
    // The mirror of a vendor's refund asks for the month of its day, never for the adjustment period.
    expect(same.coincidencias(/FROM fiscal_periods[\s\S]*period_type = 'regular'/)).toHaveLength(source === 'vendor_credit_refund' ? 1 : 0);
  });

  it.each(['vendor_credit_refund', 'credit_note_refund'])('MNE-001-1251 · a %s is not undone on a day after today', async (source) => {
    const cf = (arnes.actual = reglasReversa(
      asientoFalso({ status: 'posted', entry_number: 'JE-2026-00011', source_type: source, entry_date: new Date(2026, 9, 5) } as Partial<JournalEntry>)
    ));
    const err = (await reverseJournalEntry(ID.asiento, ID.usuario, { reversalDate: '2999-01-01' }).catch((e: unknown) => e)) as AccountingError;
    expect(err).toMatchObject({
      code: 'VALIDATION_ERROR',
      messageKey: { key: 'error.VALIDATION_ERROR.refund_undone_in_the_future', params: { entry: 'JE-2026-00011', date: '2999-01-01' } },
    });
    expect(err.localized('es')).toContain('es posterior a hoy');
    expect(cf.coincidencias(/INSERT INTO journal_entries/)).toHaveLength(0);
  });

  it('MNE-001-1251 · the mirror of any other entry still reverses', async () => {
    const cf = reglasReversa(asientoFalso({ status: 'posted', is_reversal: true, reverses_entry_id: 'other' } as Partial<JournalEntry>));
    arnes.actual = cf;
    await reverseJournalEntry(ID.asiento, ID.usuario);
    expect(cf.coincidencias(/e\.source_type IN/)).toHaveLength(1);
    expect(cf.coincidencias(/INSERT INTO journal_entries/)).toHaveLength(1);
  });

  it('MNE-001-879 · an approved disposal\'s entry is refused by key, naming the asset, and nothing is written', async () => {
    disposedAssetOfEntry.mockResolvedValue('AF-2026-00007');
    const cf = (arnes.actual = reglasReversa(fromDraft()));
    const err = (await reverseJournalEntry(ID.asiento, ID.usuario).catch((e: unknown) => e)) as AccountingError;
    expect(err).toMatchObject({
      code: 'ASSET_DISPOSAL_NOT_REVERSIBLE',
      messageKey: { key: 'error.ASSET_DISPOSAL_NOT_REVERSIBLE', params: { entry: 'JE-2026-00007', asset: 'AF-2026-00007' } },
    });
    expect(err.localized('es')).toMatch(/^La póliza JE-2026-00007 dio de baja el activo AF-2026-00007/);
    const [client, entry] = disposedAssetOfEntry.mock.calls[0] as [unknown, JournalEntry];
    expect([client, entry.id, entry.source_id]).toEqual([cf.client, ID.asiento, DRAFT]);
    expect(cf.coincidencias(/SELECT \* FROM journal_entry_lines/)).toHaveLength(0);
    expect(cf.coincidencias(/INSERT INTO journal_entries|INSERT INTO account_balances|UPDATE journal_entries SET reversed_by_entry_id/)).toHaveLength(0);
  });

  it('MNE-001-1061 · the VAT entry of a sale whose CFDI came later is refused by its own key', async () => {
    disposedAssetOfEntry.mockResolvedValue('AF-2026-00007');
    arnes.actual = reglasReversa(
      asientoFalso({ status: 'posted', source_type: 'asset_sale_vat', source_id: DRAFT } as Partial<JournalEntry>)
    );
    const err = (await reverseJournalEntry(ID.asiento, ID.usuario).catch((e: unknown) => e)) as AccountingError;
    expect(err).toMatchObject({
      code: 'ASSET_DISPOSAL_NOT_REVERSIBLE',
      messageKey: { key: 'error.ASSET_DISPOSAL_NOT_REVERSIBLE.sale_vat', params: { entry: 'JE-2026-00007', asset: 'AF-2026-00007' } },
    });
    const [, entry] = disposedAssetOfEntry.mock.calls[0] as [unknown, JournalEntry];
    expect([entry.source_type, entry.source_id]).toEqual(['asset_sale_vat', DRAFT]);
  });

  it('MNE-001-879 · any other approved draft\'s entry still reverses', async () => {
    disposedAssetOfEntry.mockResolvedValue(null);
    const cf = (arnes.actual = reglasReversa(fromDraft()));
    await reverseJournalEntry(ID.asiento, ID.usuario);
    expect(disposedAssetOfEntry).toHaveBeenCalledTimes(1);
    expect(cf.coincidencias(/UPDATE journal_entries SET reversed_by_entry_id/)).toHaveLength(1);
  });

  it('MNE-001-879 · an entry that did not come from a draft never asks the disposal link', async () => {
    arnes.actual = reglasReversa(asientoFalso({ status: 'posted', source_type: 'bank_fee' } as Partial<JournalEntry>));
    await reverseJournalEntry(ID.asiento, ID.usuario);
    expect(disposedAssetOfEntry).not.toHaveBeenCalled();
  });

  it.each([
    ['reversed', () => reverseJournalEntry(ID.asiento, ID.usuario)],
    ['voided', () => voidJournalEntry(ID.asiento, ID.usuario, 'Miscounted')],
  ])('MNE-001-1211 · the entry of an approved count is not %s: refused by key, naming the item, and nothing is written', async (_how, door) => {
    countedItemOfEntry.mockResolvedValue('SODA-600');
    const cf = (arnes.actual = reglasReversa(fromDraft()));
    const err = (await door().catch((e: unknown) => e)) as AccountingError;
    expect(err).toMatchObject({
      code: 'INVENTORY_COUNT_NOT_REVERSIBLE',
      messageKey: { key: 'error.INVENTORY_COUNT_NOT_REVERSIBLE', params: { entry: 'JE-2026-00007', code: 'SODA-600' } },
    });
    expect(cf.coincidencias(/INSERT INTO journal_entries|INSERT INTO account_balances|UPDATE journal_entries/)).toHaveLength(0);
  });

  it('MNE-001-1212 · nor is the entry of an approved write-down of inventory, and nothing is written', async () => {
    writtenDownItemOfEntry.mockResolvedValue('SODA-600');
    const cf = (arnes.actual = reglasReversa(fromDraft()));
    await expect(reverseJournalEntry(ID.asiento, ID.usuario)).rejects.toMatchObject({
      code: 'INVENTORY_NRV_NOT_REVERSIBLE',
      messageKey: { key: 'error.INVENTORY_NRV_NOT_REVERSIBLE', params: { entry: 'JE-2026-00007', code: 'SODA-600' } },
    });
    expect(cf.coincidencias(/INSERT INTO journal_entries|INSERT INTO account_balances|UPDATE journal_entries/)).toHaveLength(0);
  });

  it('MNE-001-1211 · an entry that did not come from a draft never asks the count link, nor the write-down link (MNE-001-1212)', async () => {
    arnes.actual = reglasReversa(asientoFalso({ status: 'posted', source_type: 'inventory_recost' } as Partial<JournalEntry>));
    await reverseJournalEntry(ID.asiento, ID.usuario);
    expect(countedItemOfEntry).not.toHaveBeenCalled();
    expect(writtenDownItemOfEntry).not.toHaveBeenCalled();
  });

  // MNE-001-952 · NIF B-1: the reversal of a document's entry is the document's.
  it.each([
    ['invoice', 'invoice void'], ['bill', 'bill void'], ['customer_payment', 'receipt reverse'], ['vendor_payment', 'payment reverse'],
  ])("MNE-001-952 · the entry of a %s is refused by key, naming `%s`, and nothing is written", async (source, command) => {
    const cf = (arnes.actual = reglasReversa(asientoFalso({ status: 'posted', source_type: source } as Partial<JournalEntry>)));
    await expect(reverseJournalEntry(ID.asiento, ID.usuario)).rejects.toMatchObject({
      code: 'DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR',
      messageKey: { key: 'error.DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR', params: { entry: 'JE-2026-00007', source, command } },
    });
    expect(cf.coincidencias(/SELECT \* FROM journal_entry_lines/)).toHaveLength(0);
    expect(cf.coincidencias(/INSERT INTO journal_entries|INSERT INTO account_balances|UPDATE journal_entries/)).toHaveLength(0);
  });
});

describe('voidJournalEntry · el estado void es solo para borradores', () => {
  it('un borrador pasa a void y NO genera espejo', async () => {
    const cf = (arnes.actual = clienteFalso([
      AUDITORIA,
      { cuando: /FOR UPDATE/, responde: { rows: [asientoFalso({ status: 'draft' } as Partial<JournalEntry>)] } },
      { cuando: /UPDATE journal_entries SET status = 'void'/, responde: {} },
      {
        cuando: /SELECT \* FROM journal_entries WHERE id = \$1$/,
        responde: { rows: [asientoFalso({ status: 'void' } as Partial<JournalEntry>)] },
      },
    ]));
    const r = await voidJournalEntry(ID.asiento, ID.usuario, 'capturado por error');
    expect(r.status).toBe('void');
    expect(cf.coincidencias(/INSERT INTO journal_entries/)).toHaveLength(0);
  });

  it('un posteado NO cambia de estado: se le enlaza un espejo', async () => {
    const posted = asientoFalso({ status: 'posted' } as Partial<JournalEntry>);
    const cf = (arnes.actual = clienteFalso([
      AUDITORIA,
      { cuando: /FOR UPDATE/, responde: { rows: [posted] } },
      { cuando: /SELECT \* FROM journal_entry_lines WHERE journal_entry_id/, responde: { rows: LINEAS_BD } },
      { cuando: /FROM fiscal_periods/, responde: { rows: [{ id: ID.periodo, functional_currency: 'MXN' }] } },
      { cuando: /INSERT INTO entity_sequences/, responde: { rows: [{ value: '9' }] } },
      { cuando: /INSERT INTO journal_entries/, responde: {} },
      { cuando: /INSERT INTO journal_entry_lines/, responde: {} },
      { cuando: /UPDATE journal_entries SET status = 'posted'/, responde: {} },
      { cuando: /INSERT INTO account_balances/, responde: {} },
      { cuando: /UPDATE journal_entries SET reversed_by_entry_id/, responde: {} },
      { cuando: /UPDATE journal_entries SET notes/, responde: {} },
      { cuando: /SELECT tenant_id FROM legal_entities/, responde: { rows: [{ tenant_id: 'tenant-1' }] } },
      { cuando: /SELECT \* FROM journal_entries WHERE id = \$1$/, responde: { rows: [posted] } },
    ]));

    const r = await voidJournalEntry(ID.asiento, ID.usuario, 'anulada');
    // Nunca se emite un UPDATE ... SET status = 'void' sobre un posteado:
    // eso descuadraba las vistas materializadas contra account_balances.
    expect(cf.coincidencias(/SET status = 'void'/)).toHaveLength(0);
    expect(cf.coincidencias(/UPDATE journal_entries SET reversed_by_entry_id/)).toHaveLength(1);
    expect(r.status).toBe('posted');
  });

  // MNE-001-612 · The core `credit-note void` calls posts what `followNoteReversal` returns, on its client, and returns it
  // for `voidCreditNote` to attest with the mirror (MNE-001-1220).
  it('MNE-001-612 · the core returns the follow-up of a posted credit note with its mirror, posted on the same client', async () => {
    followNoteReversal.mockResolvedValue([asientoFalso({ id: 'pair-2', status: 'posted' } as Partial<JournalEntry>)]);
    const note = asientoFalso({ status: 'posted', source_type: 'credit_note' } as Partial<JournalEntry>);
    const inTx = clienteFalso([
      AUDITORIA,
      { cuando: /FOR UPDATE/, responde: { rows: [note] } },
      { cuando: /SELECT \* FROM journal_entry_lines WHERE journal_entry_id/, responde: { rows: LINEAS_BD } },
      { cuando: /FROM fiscal_periods/, responde: { rows: [{ id: ID.periodo, functional_currency: 'MXN' }] } },
      { cuando: /INSERT INTO entity_sequences/, responde: { rows: [{ value: '11' }] } },
      { cuando: /INSERT INTO journal_entries/, responde: {} },
      { cuando: /INSERT INTO journal_entry_lines/, responde: {} },
      { cuando: /UPDATE journal_entries SET status = 'posted'/, responde: {} },
      { cuando: /INSERT INTO account_balances/, responde: {} },
      { cuando: /UPDATE journal_entries SET reversed_by_entry_id/, responde: {} },
      { cuando: /UPDATE journal_entries SET notes/, responde: {} },
      { cuando: /SELECT tenant_id FROM legal_entities/, responde: { rows: [{ tenant_id: 'tenant-1' }] } },
      { cuando: /SELECT \* FROM journal_entries WHERE id = \$1$/, responde: { rows: [note] } },
    ]);

    const { reversal, followUps } = await voidJournalEntryInTx(inTx.client, ID.asiento, ID.usuario, 'CFDI cancelado');
    expect(followUps.map((f) => f.id)).toEqual(['pair-2']);
    expect(followNoteReversal.mock.calls).toEqual([[inTx.client, note, reversal, ID.usuario]]);
  });

  it("MNE-001-952 · a bill's entry is refused by key, naming `bill void`, before the core runs: nothing is written", async () => {
    const cf = (arnes.actual = clienteFalso([
      AUDITORIA,
      { cuando: /FOR UPDATE/, responde: { rows: [asientoFalso({ status: 'posted', source_type: 'bill' } as Partial<JournalEntry>)] } },
    ]));
    await expect(voidJournalEntry(ID.asiento, ID.usuario, 'CFDI cancelado')).rejects.toMatchObject({
      code: 'DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR',
      messageKey: { key: 'error.DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR', params: { entry: 'JE-2026-00007', source: 'bill', command: 'bill void' } },
    });
    expect(cf.coincidencias(/FOR UPDATE/)).toHaveLength(1);
    expect(cf.coincidencias(/INSERT INTO|UPDATE journal_entries/)).toHaveLength(0);
  });

  it("MNE-001-952 · voidJournalEntryInTx, the engines' core, still voids a bill's entry", async () => {
    const bill = asientoFalso({ status: 'posted', source_type: 'bill' } as Partial<JournalEntry>);
    const cf = clienteFalso([
      AUDITORIA,
      { cuando: /FOR UPDATE/, responde: { rows: [bill] } },
      { cuando: /SELECT \* FROM journal_entry_lines WHERE journal_entry_id/, responde: { rows: LINEAS_BD } },
      { cuando: /FROM fiscal_periods/, responde: { rows: [{ id: ID.periodo, functional_currency: 'MXN' }] } },
      { cuando: /INSERT INTO entity_sequences/, responde: { rows: [{ value: '12' }] } },
      { cuando: /INSERT INTO journal_entries/, responde: {} },
      { cuando: /INSERT INTO journal_entry_lines/, responde: {} },
      { cuando: /UPDATE journal_entries SET status = 'posted'/, responde: {} },
      { cuando: /INSERT INTO account_balances/, responde: {} },
      { cuando: /UPDATE journal_entries SET reversed_by_entry_id/, responde: {} },
      { cuando: /UPDATE journal_entries SET notes/, responde: {} },
      { cuando: /SELECT \* FROM journal_entries WHERE id = \$1$/, responde: { rows: [bill] } },
    ]);
    const { reversal } = await voidJournalEntryInTx(cf.client, ID.asiento, ID.usuario, 'bill void');
    expect(reversal).not.toBeNull();
  });

  it('rechaza anular dos veces', async () => {
    arnes.actual = clienteFalso([
      AUDITORIA,
      { cuando: /FOR UPDATE/, responde: { rows: [asientoFalso({ status: 'void' } as Partial<JournalEntry>)] } },
    ]);
    await expect(voidJournalEntry(ID.asiento, ID.usuario, 'otra vez')).rejects.toThrow(/already voided/i);
  });

  it('voidJournalEntryInTx corre sobre el cliente del llamador y devuelve el espejo', async () => {
    const posted = asientoFalso({ status: 'posted' } as Partial<JournalEntry>);
    const cf = (arnes.actual = clienteFalso([
      AUDITORIA,
      { cuando: /FOR UPDATE/, responde: { rows: [posted] } },
      { cuando: /SELECT \* FROM journal_entry_lines WHERE journal_entry_id/, responde: { rows: LINEAS_BD } },
      { cuando: /FROM fiscal_periods/, responde: { rows: [{ id: ID.periodo, functional_currency: 'MXN' }] } },
      { cuando: /INSERT INTO entity_sequences/, responde: { rows: [{ value: '10' }] } },
      { cuando: /INSERT INTO journal_entries/, responde: {} },
      { cuando: /INSERT INTO journal_entry_lines/, responde: {} },
      { cuando: /UPDATE journal_entries SET status = 'posted'/, responde: {} },
      { cuando: /INSERT INTO account_balances/, responde: {} },
      { cuando: /UPDATE journal_entries SET reversed_by_entry_id/, responde: {} },
      { cuando: /UPDATE journal_entries SET notes/, responde: {} },
      { cuando: /SELECT \* FROM journal_entries WHERE id = \$1$/, responde: { rows: [posted] } },
    ]));

    const { entry, reversal } = await voidJournalEntryInTx(cf.client, ID.asiento, ID.usuario, 'anulada');
    expect(entry.status).toBe('posted');
    expect(reversal).not.toBeNull();
    // La atestación es responsabilidad del llamador, no de esta función.
    await drainAttestations(200);
    expect(attest).not.toHaveBeenCalled();
  });
});

// ============================================================
// LAS GUARDAS QUE NADIE EJERCITABA.
//
// Son las tres rutas de error que la cobertura de posting.ts señalaba sin
// tocar. No son ramas decorativas: la del periodo es una carrera —el cierre
// pudo ganarle al posteo mientras el asiento estaba en vuelo— y las dos de
// asiento inexistente son la última línea entre una reversa y un NULL.
// ============================================================
// MNE-001-876 (#1068) · The mirror's day with a fixed clock and zone. 18:30 on
// January 31st in Mexico City is 00:30 on February 1st in UTC, where the
// process runs: the mirror takes the entity's day, or the one it is given.
describe('MNE-001-876 · the mirror of a void takes the entity\'s day', () => {
  const EVENING_IN_MEXICO_CITY = new Date('2026-02-01T00:30:00Z');
  const originalTz = process.env.TZ;
  afterEach(() => {
    vi.useRealTimers();
    process.env.TZ = originalTz;
  });

  const voiding = (periods: unknown[] = [{ id: ID.periodo, functional_currency: 'MXN' }]): ClienteFalso => {
    const posted = asientoFalso({ status: 'posted' } as Partial<JournalEntry>);
    return clienteFalso([
      AUDITORIA,
      { cuando: /FOR UPDATE/, responde: { rows: [posted] } },
      { cuando: /SELECT \* FROM journal_entry_lines WHERE journal_entry_id/, responde: { rows: LINEAS_BD } },
      { cuando: /FROM fiscal_periods/, responde: { rows: periods } },
      { cuando: /INSERT INTO entity_sequences/, responde: { rows: [{ value: '12' }] } },
      { cuando: /INSERT INTO journal_entries/, responde: {} },
      { cuando: /INSERT INTO journal_entry_lines/, responde: {} },
      { cuando: /UPDATE journal_entries SET status = 'posted'/, responde: {} },
      { cuando: /INSERT INTO account_balances/, responde: {} },
      { cuando: /UPDATE journal_entries SET reversed_by_entry_id/, responde: {} },
      { cuando: /UPDATE journal_entries SET notes/, responde: {} },
      { cuando: /SELECT \* FROM journal_entries WHERE id = \$1$/, responde: { rows: [posted] } },
    ]);
  };
  const dayAsked = (cf: ClienteFalso): unknown => cf.coincidencias(/FROM fiscal_periods/)[0]?.params[1];
  const atEvening = (): void => {
    process.env.TZ = 'UTC';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(EVENING_IN_MEXICO_CITY);
  };

  it('with no date, the mirror is booked on 2026-01-31, not on the process clock\'s 2026-02-01', async () => {
    atEvening();
    const cf = voiding();
    await voidJournalEntryInTx(cf.client, ID.asiento, ID.usuario, 'Captured twice');
    expect(dayAsked(cf)).toBe('2026-01-31');
  });

  it('with a date, the mirror is booked that day', async () => {
    atEvening();
    const cf = voiding();
    await voidJournalEntryInTx(cf.client, ID.asiento, ID.usuario, 'Captured twice', '2026-01-15');
    expect(dayAsked(cf)).toBe('2026-01-15');
  });

  it('a day no open period takes is refused by key, naming the day and the entry, before anything is written', async () => {
    atEvening();
    const cf = voiding([]);
    const err = (await voidJournalEntryInTx(cf.client, ID.asiento, ID.usuario, 'Captured twice').catch((e: unknown) => e)) as AccountingError;
    expect(err.code).toBe('PERIOD_CLOSED');
    expect(err.messageKey).toEqual({ key: 'error.PERIOD_CLOSED.mirror', params: { entry: 'JE-2026-00007', date: '2026-01-31' } });
    expect(err.localized('es')).toBe(
      'El espejo de JE-2026-00007 llevaría fecha 2026-01-31, y ningún periodo fiscal abierto toma esa fecha; no se aplicó nada. Dale una fecha de un periodo abierto, o reabre el periodo.'
    );
    expect(cf.coincidencias(/INSERT INTO journal_entries|UPDATE journal_entries/)).toHaveLength(0);
  });
});

describe('las guardas de posting.ts', () => {
  /** Igual que reglas(), pero con el candado del periodo bajo control. */
  function reglasConPeriodo(periodo: { rows: Array<{ status: string; period_name: string }> }) {
    return clienteFalso([
      AUDITORIA,
      { cuando: /SELECT status, period_name FROM fiscal_periods WHERE id = \$1 FOR SHARE/, responde: periodo },
      { cuando: /SELECT \* FROM journal_entries WHERE id = \$1 FOR UPDATE/, responde: { rows: [asientoFalso()] } },
      { cuando: /SELECT \* FROM journal_entry_lines WHERE journal_entry_id/, responde: { rows: LINEAS_BD } },
      { cuando: /UPDATE journal_entries/, responde: {} },
      { cuando: /INSERT INTO account_balances/, responde: {} },
      { cuando: /SELECT \* FROM journal_entries WHERE id = \$1$/, responde: { rows: [asientoFalso()] } },
    ]);
  }

  it('si el periodo desapareció entre la lectura y el candado, no postea', async () => {
    const cf = (arnes.actual = reglasConPeriodo({ rows: [] }));
    await expect(postJournalEntry(ID.asiento, ID.usuario)).rejects.toThrow(/Fiscal period not found/i);
    expect(cf.coincidencias(/INSERT INTO account_balances/)).toHaveLength(0);
  });

  it.each(['hard_close', 'locked'])(
    'si el periodo cerró (%s) mientras el asiento estaba en vuelo, no postea y lo dice',
    async (estado) => {
      const cf = (arnes.actual = reglasConPeriodo({ rows: [{ status: estado, period_name: 'Agosto 2026' }] }));
      // El mensaje nombra el periodo y el estado: quien lo lee sabe que perdió
      // una carrera, no que su asiento estaba mal.
      await expect(postJournalEntry(ID.asiento, ID.usuario)).rejects.toThrow(
        new RegExp(`Agosto 2026.*${estado}.*nothing was posted`, 'i')
      );
      expect(cf.coincidencias(/INSERT INTO account_balances/)).toHaveLength(0);
    }
  );

  it('reverseJournalEntry rechaza un asiento inexistente', async () => {
    arnes.actual = clienteFalso([
      AUDITORIA,
      { cuando: /SELECT \* FROM journal_entries WHERE id = \$1 FOR UPDATE/, responde: { rows: [] } },
    ]);
    await expect(reverseJournalEntry(ID.asiento, ID.usuario)).rejects.toThrow(/not found/i);
  });

  it('voidJournalEntryInTx rechaza un asiento inexistente', async () => {
    const cf = (arnes.actual = clienteFalso([
      AUDITORIA,
      { cuando: /SELECT \* FROM journal_entries WHERE id = \$1 FOR UPDATE/, responde: { rows: [] } },
    ]));
    await expect(
      voidJournalEntryInTx(cf.client as never, ID.asiento, ID.usuario, 'motivo')
    ).rejects.toThrow(/not found/i);
  });
});
