import { describe, it, expect, vi, beforeEach } from 'vitest';
import { clienteFalso, type ClienteFalso } from '../helpers/fake-pg.js';
import { asientoFalso, lineaFalsa, ID } from '../helpers/entidades.js';
import type { AccountingError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-862 part 2g · THE ENGINE REFUSES A LINE FINER THAN THE MINOR UNIT.
//
// Parts 1 and 2a-2f taught every producer to post the functional currency at
// its minor unit; this is the door they all cross. A line of 100.005 on peso
// books is refused by key, naming the line, before a folio is drawn or a row
// written. Three writers are exempt, all by marks only the engine sets: the
// mirror of a posted entry, the unapply of a receipt or a vendor payment
// (MNE-001-1006), and the adjusting entry of `ledger subcent correct`
// (MNE-001-863), named by its producer AND its reference.
// ============================================================

const { harness } = vi.hoisted(() => ({ harness: { current: null as ClienteFalso | null } }));

vi.mock('../../src/database/connection.js', () => ({
  withTransaction: vi.fn(async (fn: (c: unknown) => unknown) => fn(harness.current!.client)),
  query: vi.fn(),
  currentTenant: vi.fn(() => 'tenant-1'),
}));
// Whose accounts a draft may name is tests/database/scope-ids-of-entity.spec.ts.
vi.mock('../../src/database/scope.js', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  requireIdsOfEntity: vi.fn(async () => {}),
}));
vi.mock('../../src/services/blockchain/orchestrator.js', () => ({
  blockchainOrchestrator: { attestJournalEntry: vi.fn(async () => undefined) },
}));

import { createJournalEntry, UNDOES_STORED_FIGURES } from '../../src/services/accounting/posting.js';
import {
  SUBCENT_ADJUSTMENT_PRODUCER,
  subcentAdjustmentReference,
} from '../../src/services/accounting/subcent-census.js';

/** A draft's whole path; the period statement brings the entity's functional currency. */
function rules(currency = 'MXN') {
  return clienteFalso([
    { cuando: /FROM fiscal_periods/, responde: { rows: [{ id: ID.periodo, functional_currency: currency }] } },
    { cuando: /INSERT INTO entity_sequences/, responde: { rows: [{ value: '7' }] } },
    { cuando: /INSERT INTO journal_entries/, responde: {} },
    { cuando: /INSERT INTO journal_entry_lines/, responde: {} },
    { cuando: /SELECT \* FROM journal_entries WHERE id/, responde: { rows: [asientoFalso()] } },
    { cuando: /SELECT \* FROM journal_entry_lines WHERE journal_entry_id/, responde: { rows: [lineaFalsa()] } },
    { cuando: /SELECT tenant_id FROM legal_entities/, responde: { rows: [{ tenant_id: 'tenant-1' }] } },
    { cuando: /INSERT INTO audit_log/, responde: {} },
  ]);
}

const pair = (debit: string, credit = debit) => [
  { account_id: ID.cuentaA, debit_amount: debit, credit_amount: null, description: 'debit' },
  { account_id: ID.cuentaB, debit_amount: null, credit_amount: credit, description: 'credit' },
];

const create = (lines: Parameters<typeof createJournalEntry>[4], options?: Parameters<typeof createJournalEntry>[6]) =>
  createJournalEntry(ID.entidad, '2026-04-30', 'standard' as never, 'Depreciation April', lines, ID.usuario, options);

const refusal = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as AccountingError);

beforeEach(() => {
  harness.current = null;
});

describe('createJournalEntry · a line finer than the minor unit of the functional currency', () => {
  it('is refused by key, naming the line, the amount and the unit, before a folio is drawn', async () => {
    const cf = (harness.current = rules());
    const e = await refusal(create(pair('333.3333')));

    expect(e).toMatchObject({
      code: 'LINE_FINER_THAN_MINOR_UNIT',
      messageKey: {
        key: 'error.LINE_FINER_THAN_MINOR_UNIT',
        params: { line: 1, amount: '333.3333', currency: 'MXN', decimals: 2, description: 'Depreciation April' },
      },
    });
    expect(e!.message).toBe(
      'Line 1 of "Depreciation April" states 333.3333, finer than the minor unit of MXN (2 decimals). Nothing was posted: the ledger books MXN at its minor unit, so whatever prepared this entry must state each amount at that unit.'
    );
    expect(e!.localized('es')).toBe(
      'El renglón 1 de «Depreciation April» declara 333.3333, más fino que la unidad mínima de MXN (2 decimales). No se registró nada: el mayor lleva MXN a su unidad mínima, así que quien preparó esta póliza debe declarar cada importe a esa unidad.'
    );
    expect(cf.coincidencias(/INSERT INTO entity_sequences/)).toHaveLength(0);
    expect(cf.coincidencias(/INSERT INTO journal_entr/)).toHaveLength(0);
  });

  it('names the first finer line, on either side: half a cent on a credit is line 2', async () => {
    harness.current = rules();
    const e = await refusal(create(pair('100.01', '100.005')));
    expect(e?.messageKey).toMatchObject({ params: { line: 2, amount: '100.005' } });
  });

  it("posts cents, whatever the column's trailing zeros, and asks no other statement for the currency", async () => {
    const cf = (harness.current = rules());
    await create(pair('100.0100'));
    expect(cf.coincidencias(/INSERT INTO journal_entry_lines/)).toHaveLength(2);
    // The currency comes with the period: no entry pays a statement for it.
    expect(cf.coincidencias(/legal_entities/).filter((c) => /functional_currency/.test(c.sql))).toHaveLength(1);
    expect(cf.coincidencias(/SELECT functional_currency FROM legal_entities/)).toHaveLength(0);
  });

  it("judges by the entity's functional currency: yen in whole units, dinars in thousandths", async () => {
    harness.current = rules('JPY');
    expect((await refusal(create(pair('100.50'))))?.messageKey).toMatchObject({ params: { currency: 'JPY', decimals: 0 } });

    const cf = (harness.current = rules('KWD'));
    await create(pair('0.005'));
    expect(cf.coincidencias(/INSERT INTO journal_entry_lines/)).toHaveLength(2);
  });

  it('lets the mirror of a posted entry cancel four decimals posted before, exactly as they were posted', async () => {
    const cf = (harness.current = rules());
    await create(pair('333.3333'), { isReversal: true, reversesEntryId: ID.asiento, reference: 'JE-2026-00001' });
    expect(cf.coincidencias(/INSERT INTO journal_entry_lines/).map((c) => c.params[4] ?? c.params[5])).toEqual(['333.3333', '333.3333']);
  });
});

describe('createJournalEntry · an unapply takes back the figures its rows stored (MNE-001-1006)', () => {
  it('posts the 386.6650 a receipt of 386.665 stored before the rule, from either unapply', async () => {
    for (const sourceType of ['receipt_unapplication', 'vendor_unapplication']) {
      const cf = (harness.current = rules());
      await create(pair('386.6650'), { sourceType, sourceId: ID.asiento, reference: 'PMT-2026-00001' });
      expect(cf.coincidencias(/INSERT INTO journal_entry_lines/)).toHaveLength(2);
    }
  });

  it('names exactly the two unapplies and the two pairs that undo a note\'s restitution (part 2)', () => {
    expect([...UNDOES_STORED_FIGURES]).toEqual([
      'receipt_unapplication', 'vendor_unapplication', 'receipt_reversal_iva', 'held_restitution_reversal',
    ]);
  });

  it('refuses the same lines from any other engine, the application that posts them included', async () => {
    for (const sourceType of [
      'customer_payment', 'receipt_application', 'ai_draft', 'receipt_unapplication ', 'customer_cheque_cashing',
      'vat_overcredit_correction', 'iva_reclass', 'fx_revaluation',
    ]) {
      harness.current = rules();
      expect((await refusal(create(pair('386.6650'), { sourceType })))?.code).toBe('LINE_FINER_THAN_MINOR_UNIT');
    }
  });
});

describe('createJournalEntry · the one named exception: the adjustment of `ledger subcent correct`', () => {
  const adjustment = (tags: Record<string, unknown> | null) => [
    { account_id: ID.cuentaA, debit_amount: '0.0010', credit_amount: null, description: 'Balance brought to the minor unit', tags },
    { account_id: ID.cuentaB, debit_amount: null, credit_amount: '0.0010', description: 'Balance brought to the minor unit', tags },
  ];
  const its = { producer: SUBCENT_ADJUSTMENT_PRODUCER };

  it('posts its fractions when every finer line carries its producer and the entry its reference', async () => {
    const cf = (harness.current = rules());
    await create(adjustment(its), { reference: subcentAdjustmentReference(ID.entidad) });
    expect(cf.coincidencias(/INSERT INTO journal_entry_lines/)).toHaveLength(2);
  });

  it('refuses the same lines from any other producer, even under its reference', async () => {
    harness.current = rules();
    const e = await refusal(create(adjustment({ producer: 'mnemosine/ieps-release' }), { reference: subcentAdjustmentReference(ID.entidad) }));
    expect(e?.code).toBe('LINE_FINER_THAN_MINOR_UNIT');

    harness.current = rules();
    expect((await refusal(create(adjustment(null), { reference: subcentAdjustmentReference(ID.entidad) })))?.code).toBe('LINE_FINER_THAN_MINOR_UNIT');
  });

  it('refuses its producer without its reference, or with the reference of another entity', async () => {
    harness.current = rules();
    expect((await refusal(create(adjustment(its))))?.code).toBe('LINE_FINER_THAN_MINOR_UNIT');

    harness.current = rules();
    const other = subcentAdjustmentReference(ID.asiento);
    expect((await refusal(create(adjustment(its), { reference: other })))?.code).toBe('LINE_FINER_THAN_MINOR_UNIT');
  });

  it('exempts a line, not an entry: an untagged finer line in the adjustment is refused', async () => {
    harness.current = rules();
    const mixed = [...adjustment(its), { ...adjustment(null)[0], debit_amount: '5.005' }, { ...adjustment(null)[1], credit_amount: '5.005' }];
    const e = await refusal(create(mixed, { reference: subcentAdjustmentReference(ID.entidad) }));
    expect(e?.messageKey).toMatchObject({ params: { line: 3, amount: '5.005' } });
  });
});
