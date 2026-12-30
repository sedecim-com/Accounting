import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));

import { DECISIONS, getDecision } from '../../../src/services/xml-ingestion/cfdi-decisions.js';
import { EN } from '../../../src/i18n/en.js';
import { ES } from '../../../src/i18n/es.js';
import {
  answerablePending, answeredPerDocument, answeredRole, answerWithoutEntry, documentAnswers, optionsText,
} from '../../../src/services/xml-ingestion/decision-answers.js';

// MNE-001-906 (#1075), part 1: which decisions a person answers for one CFDI,
// and what the door reads from the trail. The door itself is in
// tests/integration/mne-001-906-inbox-decision-answer.int.spec.ts.

describe('which decisions are answered per document', () => {
  it('the blocking ones whose every option names the role it posts to, and no other', () => {
    expect(DECISIONS.filter(answeredPerDocument).map((d) => d.id)).toEqual([
      'gasto_vs_activo', 'efectivo_no_deducible', 'food_service_kind', 'combustible_efectivo', 'anticipo_o_gasto',
      'por_cuenta_terceros',
    ]);
  });

  it('never one whose answer the classifier could not turn into an entry', () => {
    // No role on their options: «do not record» would only release the CFDI.
    for (const id of ['proveedor_nuevo', 'periodo_cerrado', 'cfdi_cancelado']) {
      expect(getDecision(id)?.severity).toBe('blocking');
      expect(answeredPerDocument(getDecision(id))).toBe(false);
    }
    // Advisory: the firm's panel answers them, or the default stands.
    for (const id of ['gasto_vs_anticipado', 'consumo_restaurante', 'cuenta_ambigua', 'ieps_acreditable']) {
      expect(answeredPerDocument(getDecision(id))).toBe(false);
    }
    expect(answeredPerDocument(undefined)).toBe(false);
  });
});

describe('what the door reads from a trail', () => {
  const trail = [
    { id: 'efectivo_no_deducible', severity: 'blocking', options: [{ value: 'no_deducible' }, { value: 'gasto' }], answer: 'gasto', answered_by: 'u1' },
    { id: 'gasto_vs_activo', severity: 'blocking', options: [{ value: 'activo_fijo' }, { value: 'gasto' }] },
    { id: 'cfdi_cancelado', severity: 'blocking', options: [{ value: 'rechazar' }], answer: 'registrar' },
    { id: 'cuenta_ambigua', severity: 'advisory', options: [] },
  ];

  it('only the answers of decisions answered per document reach the classifier', () => {
    expect(documentAnswers(trail)).toEqual({ efectivo_no_deducible: 'gasto' });
    expect(documentAnswers(null)).toEqual({});
    expect(documentAnswers('not a list')).toEqual({});
  });

  it('the pending ones a person can answer, with the options the trail offered', () => {
    expect(answerablePending(trail).map((d) => d.id)).toEqual(['gasto_vs_activo']);
    expect(optionsText(answerablePending(trail))).toBe('gasto_vs_activo = activo_fijo | gasto');
  });
});

describe('an answer the entry cannot honour yet keeps the CFDI held', () => {
  const judged = (roles: string[], openedOffRoleAccount: Record<string, string> = {}) => ({ lineRoles: new Set(roles), openedOffRoleAccount });
  const expenseEntry = judged(['gasto', 'iva_pendiente_acreditar', 'cxp']);

  it('«no_deducible» is judged like any other answer: posted when the entry carries its role, held when it does not', () => {
    const nonDeductibleEntry = judged(['gasto_no_deducible', 'cxp']);
    expect(answerWithoutEntry({ efectivo_no_deducible: 'no_deducible' }, nonDeductibleEntry)).toBeNull();
    expect(answerWithoutEntry({ combustible_efectivo: 'no_deducible' }, expenseEntry)).toEqual({
      decision: 'combustible_efectivo', answer: 'no_deducible', role: 'gasto_no_deducible', why: 'not_followed',
    });
  });

  it('an answer whose role has no line in the entry the classifier proposes', () => {
    // The classifier follows the first answered decision only: the second one's role is not in the entry.
    expect(answerWithoutEntry({ gasto_vs_activo: 'gasto', anticipo_o_gasto: 'anticipo' }, expenseEntry)).toEqual({
      decision: 'anticipo_o_gasto', answer: 'anticipo', role: 'anticipo_proveedores', why: 'not_followed',
    });
    expect(answerWithoutEntry({ anticipo_o_gasto: 'gasto' }, judged(['anticipo_proveedores', 'iva_acreditable', 'cxp'])))
      .toMatchObject({ role: 'gasto', why: 'not_followed' });
  });

  it('an answer the classifier follows, whose amount the plan put on accounts that are not the role\'s', () => {
    const openedElsewhere = judged(['activo_fijo', 'iva_pendiente_acreditar', 'cxp'], { activo_fijo: '1210' });
    expect(answerWithoutEntry({ gasto_vs_activo: 'activo_fijo' }, openedElsewhere)).toEqual({
      decision: 'gasto_vs_activo', answer: 'activo_fijo', role: 'activo_fijo', why: 'off_role_account', account: '1210',
    });
    expect(answerWithoutEntry({ gasto_vs_activo: 'activo_fijo', efectivo_no_deducible: 'gasto' }, openedElsewhere))
      .toMatchObject({ decision: 'gasto_vs_activo', why: 'off_role_account' });
    // The plain expense is the person's own coding: its lines never sit on the role's generic account.
    expect(answerWithoutEntry({ gasto_vs_activo: 'gasto' }, judged(['gasto', 'cxp'], { gasto: '6100' }))).toBeNull();
  });

  it('«an expense and not an asset» is followed by a non-deductible expense; «deductible» is not', () => {
    const notDeductible = judged(['gasto_no_deducible', 'cxp']);
    expect(answerWithoutEntry({ gasto_vs_activo: 'gasto' }, notDeductible)).toBeNull();
    expect(answerWithoutEntry({ anticipo_o_gasto: 'gasto' }, notDeductible)).toBeNull();
    expect(answerWithoutEntry({ efectivo_no_deducible: 'gasto' }, notDeductible))
      .toMatchObject({ decision: 'efectivo_no_deducible', role: 'gasto', why: 'not_followed' });
  });

  it('MNE-001-1435: «deductible» is followed by merchandise at cost of sales, and an answer about nothing contradicts no other', () => {
    const merchandise = judged(['costo_ventas', 'iva_pendiente_acreditar', 'cxp']);
    expect(answerWithoutEntry({ efectivo_no_deducible: 'gasto' }, merchandise)).toBeNull();
    const equipment = judged(['activo_fijo', 'iva_pendiente_acreditar', 'cxp']);
    for (const food of ['no_deducible', 'gasto', 'split_85']) {
      const answers = { gasto_vs_activo: 'activo_fijo', food_service_kind: food };
      expect(answerWithoutEntry(answers, { ...equipment, answeredOnNothing: ['food_service_kind'] }), food).toBeNull();
    }
    // The same two answers with an amount for each: one purchase with no entry under «hold».
    expect(answerWithoutEntry({ gasto_vs_activo: 'activo_fijo', food_service_kind: 'no_deducible' }, equipment)).toMatchObject({ why: 'combination' });
  });

  it('nothing is held when every answer has its line, or there is no answer', () => {
    expect(answerWithoutEntry({ efectivo_no_deducible: 'gasto', combustible_efectivo: 'gasto' }, expenseEntry)).toBeNull();
    expect(answerWithoutEntry({ gasto_vs_activo: 'activo_fijo' }, judged(['activo_fijo', 'cxp']))).toBeNull();
    // «gasto» asks for no change: an asset paid by a CFDI whose cash payment form is wrong is still the asset's entry.
    expect(answerWithoutEntry({ gasto_vs_activo: 'activo_fijo', efectivo_no_deducible: 'gasto' }, judged(['activo_fijo', 'cxp']))).toBeNull();
    expect(answerWithoutEntry({ efectivo_no_deducible: 'gasto', gasto_vs_activo: 'activo_fijo' }, expenseEntry))
      .toMatchObject({ decision: 'gasto_vs_activo', role: 'activo_fijo', why: 'not_followed' });
    expect(answerWithoutEntry({}, expenseEntry)).toBeNull();
    // A value the decision does not offer names no role: the verb refuses it before it is stored.
    expect(answerWithoutEntry({ efectivo_no_deducible: 'deducible' }, expenseEntry)).toBeNull();
  });
});

// MNE-001-1004 (#1073): every answer of a CFDI counts, not only the first one in the order of DECISIONS.
describe('what the answers of one CFDI ask together', () => {
  it('answers that agree give one role, whatever their order', () => {
    expect(answeredRole({ gasto_vs_activo: 'gasto', efectivo_no_deducible: 'no_deducible' })).toEqual({ role: 'gasto_no_deducible' });
    expect(answeredRole({ efectivo_no_deducible: 'no_deducible', gasto_vs_activo: 'gasto' })).toEqual({ role: 'gasto_no_deducible' });
    expect(answeredRole({ efectivo_no_deducible: 'gasto', gasto_vs_activo: 'activo_fijo' })).toEqual({ role: 'activo_fijo' });
    expect(answeredRole({ efectivo_no_deducible: 'no_deducible', combustible_efectivo: 'no_deducible' })).toEqual({ role: 'gasto_no_deducible' });
    expect(answeredRole({ efectivo_no_deducible: 'gasto', combustible_efectivo: 'gasto' })).toEqual({ role: 'gasto' });
    expect(answeredRole({})).toEqual({ role: null });
  });

  it('only the decisions answered per document count: the firm\'s panel answers are not among them', () => {
    expect(answeredRole({ consumo_restaurante: 'no_deducible', ieps_acreditable: 'acreditable' })).toEqual({ role: null });
    expect(answeredRole({ gasto_vs_activo: 'activo_fijo', ieps_acreditable: 'acreditable' })).toEqual({ role: 'activo_fijo' });
  });

  it('«gasto» to a decision that offered the role another answer chose contradicts it: a combination, with no key', () => {
    expect(answeredRole({ efectivo_no_deducible: 'gasto', combustible_efectivo: 'no_deducible' })).toEqual({
      combination: 'efectivo_no_deducible = gasto, combustible_efectivo = no_deducible',
    });
    expect(answeredRole({ efectivo_no_deducible: 'no_deducible', combustible_efectivo: 'gasto' })).toEqual({
      combination: 'efectivo_no_deducible = no_deducible, combustible_efectivo = gasto',
    });
  });

  it('decision review #1511: «not fuel for vehicles» defers to the general cash limit and contradicts nothing', () => {
    expect(answeredRole({ efectivo_no_deducible: 'no_deducible', combustible_efectivo: 'not_vehicle_fuel' })).toEqual({
      role: 'gasto_no_deducible',
    });
    expect(answeredRole({ efectivo_no_deducible: 'gasto', combustible_efectivo: 'not_vehicle_fuel' })).toEqual({ role: 'gasto' });
    expect(answeredRole({ combustible_efectivo: 'not_vehicle_fuel' })).toEqual({ role: 'gasto' });
  });

  it('decision review #1511: the label of «not fuel for vehicles» is its catalog key\'s English text, with a Spanish twin', () => {
    const option = getDecision('combustible_efectivo')?.options.find((o) => o.value === 'not_vehicle_fuel');
    expect(option?.labelKey).toBe('inbox.decision.combustible_efectivo.not_vehicle_fuel');
    expect(EN[option!.labelKey!]).toBe(option?.label);
    expect(ES[option!.labelKey!]).toBe('No es combustible para vehículos: aplica el límite general de efectivo');
  });

  it('an asset or an inventory answered non-deductible follows capitalized_purchase_not_deductible, and holds by default', () => {
    const asset = { gasto_vs_activo: 'activo_fijo', efectivo_no_deducible: 'no_deducible' };
    const held = { combination: 'gasto_vs_activo = activo_fijo, efectivo_no_deducible = no_deducible', panelKey: 'capitalized_purchase_not_deductible' };
    expect(answeredRole(asset)).toEqual(held);
    expect(answeredRole(asset, 'hold')).toEqual(held);
    expect(answeredRole(asset, 'not_a_value')).toEqual(held);
    expect(answeredRole(asset, 'vat_to_non_deductible_expense')).toEqual({ role: 'activo_fijo', vatToNonDeductible: true });
    expect(answeredRole({ gasto_vs_activo: 'inventario', combustible_efectivo: 'no_deducible' }, 'vat_to_non_deductible_expense'))
      .toEqual({ role: 'inventario', vatToNonDeductible: true });
  });

  it('any other two roles have no entry: a combination, with no key', () => {
    expect(answeredRole({ gasto_vs_activo: 'activo_fijo', anticipo_o_gasto: 'anticipo' }, 'vat_to_non_deductible_expense')).toEqual({
      combination: 'gasto_vs_activo = activo_fijo, anticipo_o_gasto = anticipo',
    });
    expect(answeredRole({ efectivo_no_deducible: 'no_deducible', por_cuenta_terceros: 'cxc_tercero' })).toEqual({
      combination: 'efectivo_no_deducible = no_deducible, por_cuenta_terceros = cxc_tercero',
    });
  });

  it('the door holds a combination naming every answer, and the key when the key decides', () => {
    const entry = { lineRoles: new Set(['activo_fijo', 'iva_pendiente_acreditar', 'cxp']), openedOffRoleAccount: {} };
    const asset = { gasto_vs_activo: 'activo_fijo', efectivo_no_deducible: 'no_deducible' };
    expect(answerWithoutEntry(asset, entry)).toEqual({
      why: 'combination',
      answers: 'gasto_vs_activo = activo_fijo, efectivo_no_deducible = no_deducible',
      panelKey: 'capitalized_purchase_not_deductible',
    });
    expect(answerWithoutEntry({ efectivo_no_deducible: 'gasto', combustible_efectivo: 'no_deducible' }, entry)).toEqual({
      why: 'combination', answers: 'efectivo_no_deducible = gasto, combustible_efectivo = no_deducible',
    });
    // Under the key's answer the entry carries both roles, and nothing is held.
    const followed = { lineRoles: new Set(['activo_fijo', 'gasto_no_deducible', 'cxp']), openedOffRoleAccount: {}, capitalizedNotDeductible: 'vat_to_non_deductible_expense' };
    expect(answerWithoutEntry(asset, followed)).toBeNull();
    // A purchase with no IVA has no line of IVA to send to 6900: the asset's entry follows both answers.
    expect(answerWithoutEntry(asset, { ...followed, lineRoles: new Set(['activo_fijo', 'cxp']) })).toBeNull();
  });
});
