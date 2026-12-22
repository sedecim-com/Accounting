import { describe, it, expect } from 'vitest';
import type { LineaLeida } from '../../../src/services/banking/parsers/tipos.js';
import {
  planCorrections,
  type StoredCorrectionTarget,
} from '../../../src/services/banking/statement-corrections.js';
import { ConflictError, textIn } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-1155 (#124) · a bank's correction (OFX CORRECTACTION REPLACE or
// DELETE, naming with CORRECTFITID the FITID it corrects) replaces or deletes
// that movement instead of entering as one more line. The plan is pure: the
// stored rows it may touch come in as a map, read by one scoped query.
// ============================================================

function line(fitid: string, amount: string, correction?: LineaLeida['correction'], at = 1): LineaLeida {
  return {
    fecha: '2026-12-03',
    importe: amount,
    descripcion: `MOVEMENT ${fitid}`,
    referencia: fitid,
    ...(correction ? { correction } : {}),
    crudo: { __line: at },
  };
}

function stored(fitid: string, flags: Partial<StoredCorrectionTarget> = {}): [string, StoredCorrectionTarget] {
  return [
    fitid,
    {
      id: `row-${fitid}`,
      fitid,
      statementId: 'stmt-earlier',
      amount: '-45.0000',
      date: '2026-12-01',
      description: `MOVEMENT ${fitid}`,
      reconciled: false,
      history: false,
      ...flags,
    },
  ];
}

function refused(run: () => unknown): ConflictError {
  try {
    run();
  } catch (e) {
    expect(e).toBeInstanceOf(ConflictError);
    return e as ConflictError;
  }
  throw new Error('expected a refusal');
}

describe('planCorrections · in the same file', () => {
  it('a movement and its REPLACE leave ONE movement, with the corrected amount', () => {
    const plan = planCorrections(
      [line('D1', '1000.00'), line('P1', '-45.00', undefined, 20), line('P2', '-54.00', { action: 'REPLACE', target: 'P1' }, 27)],
      new Map()
    );
    expect(plan.lines.map((l) => [l.referencia, l.importe])).toEqual([
      ['D1', '1000.00'],
      ['P2', '-54.00'],
    ]);
    expect(plan.stored).toEqual([]);
    expect(plan.warnings).toHaveLength(1);
    expect(textIn(plan.warnings[0], 'en')).toMatch(/^Line 27: .*P1/);
  });

  it('a movement and its DELETE leave neither, wherever the correction comes in the file', () => {
    const plan = planCorrections(
      [line('Q1X', '-30.00', { action: 'DELETE', target: 'Q1' }), line('Q1', '-30.00'), line('D1', '1000.00')],
      new Map()
    );
    expect(plan.lines.map((l) => l.referencia)).toEqual(['D1']);
    expect(plan.warnings).toHaveLength(1);
  });
});

describe('planCorrections · a movement already stored', () => {
  it('a REPLACE or DELETE of an unreconciled stored movement leaves the file and is applied to its row', () => {
    const replace = line('D2', '1100.00', { action: 'REPLACE', target: 'D1' }, 12);
    const remove = line('Q1X', '-30.00', { action: 'DELETE', target: 'Q1' }, 19);
    const plan = planCorrections([replace, line('N1', '-10.00'), remove], new Map([stored('D1'), stored('Q1')]));
    expect(plan.lines.map((l) => l.referencia)).toEqual(['N1']);
    expect(plan.stored.map((s) => [s.line, s.action, s.target.id, s.replacement.referencia])).toEqual([
      [12, 'REPLACE', 'row-D1', 'D2'],
      [19, 'DELETE', 'row-Q1', 'Q1X'],
    ]);
    expect(plan.warnings.map((w) => textIn(w, 'en')).join(' ')).toMatch(/stmt-earlier/);
  });

  it('refuses by key, naming the FITID, when the movement it corrects is reconciled', () => {
    const e = refused(() =>
      planCorrections(
        [line('C2', '-210.00', { action: 'REPLACE', target: 'C1' }, 8)],
        new Map([stored('C1', { reconciled: true })])
      )
    );
    expect(e.messageKey).toMatchObject({
      key: 'error.RESOURCE_ALREADY_EXISTS.bank_ofx.correction_reconciled',
      params: { line: 8, action: 'REPLACE', fitid: 'C1', statement: 'stmt-earlier', reason: 'reconciled' },
    });
    expect(e.message).toMatch(/C1/);
  });

  it('refuses the DELETE of a movement an undone match still points at; a REPLACE of it applies', () => {
    const history = new Map([stored('C1', { history: true })]);
    const e = refused(() => planCorrections([line('C9', '-200.00', { action: 'DELETE', target: 'C1' })], history));
    expect(e.messageKey?.params).toMatchObject({ fitid: 'C1', reason: 'history' });
    const plan = planCorrections([line('C2', '-210.00', { action: 'REPLACE', target: 'C1' })], history);
    expect(plan.stored).toHaveLength(1);
  });

  it('a correction whose own FITID is already stored was applied before: it stays a plain line and the original does not come back', () => {
    const plan = planCorrections(
      [line('P1', '-45.00'), line('P2', '-54.00', { action: 'REPLACE', target: 'P1' })],
      new Map([stored('P2')])
    );
    expect(plan.lines.map((l) => l.referencia)).toEqual(['P2']);
    expect(plan.stored).toEqual([]);
  });
});

describe('planCorrections · a FITID that is nowhere', () => {
  it('warns: a REPLACE enters as a movement of its own, a DELETE does not enter', () => {
    const plan = planCorrections(
      [line('Z2', '-12.00', { action: 'REPLACE', target: 'Z1' }, 5), line('Y2', '-3.00', { action: 'DELETE', target: 'Y1' }, 9)],
      new Map()
    );
    expect(plan.lines.map((l) => l.referencia)).toEqual(['Z2']);
    expect(plan.warnings).toHaveLength(2);
    expect(textIn(plan.warnings[0], 'en')).toMatch(/^Line 5: .*Z1/);
    expect(textIn(plan.warnings[1], 'en')).toMatch(/^Line 9: .*Y1/);
  });
});
