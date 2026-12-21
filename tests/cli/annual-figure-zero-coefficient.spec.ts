import { describe, expect, it } from 'vitest';
import { parseAnnualFigure } from '../../src/cli/annual-figure-command.js';
import { CliError } from '../../src/cli/kernel/cli-error.js';
import { ExitCode } from '../../src/cli/kernel/exit.js';

// ============================================================
// MNE-001-913 · `annual figure record --kind profit_coefficient --value 0`
// is refused by key, before any query. LISR art. 14 fr. I (Cámara de
// Diputados, «Última Reforma DOF 13-11-2026», read on 2026-12-18): «Cuando en
// el último ejercicio de doce meses no resulte coeficiente de utilidad
// conforme a lo dispuesto en esta fracción, se aplicará el correspondiente al
// último ejercicio de doce meses por el que se tenga dicho coeficiente, sin
// que ese ejercicio sea anterior en más de cinco años». A year without a
// coefficient is not captured as a zero: it is said with
// `--kind no_profit_coefficient` (decision review #1507).
// ============================================================

const RETURN_2025 = { kind: 'profit_coefficient', year: '2025', filedOn: '2026-03-20', source: 'operation 000111' };

const refusal = (value: string): CliError => {
  try {
    parseAnnualFigure({ ...RETURN_2025, value });
  } catch (e) {
    return e as CliError;
  }
  throw new Error(`--value ${value} was accepted`);
};

describe('annual figure record refuses a profit coefficient of zero', () => {
  it.each(['0', '0.0000', '000.0'])('--value %s is refused by key, as a rule of the return (exit 4)', (value) => {
    const err = refusal(value);
    expect(err).toBeInstanceOf(CliError);
    expect(err.key).toBe('annual.figure.coefficient_zero');
    expect(err.exitCode).toBe(ExitCode.VALIDATION);
    expect(err.localized('en')).toContain('--kind no_profit_coefficient');
    expect(err.localized('en')).toContain('Nothing was written');
    expect(err.localized('es')).toContain('un ejercicio sin coeficiente no se captura');
  });

  it('the smallest coefficient, zero pending losses and zero totals are still figures', () => {
    expect(parseAnnualFigure({ ...RETURN_2025, value: '0.0001' }).value).toBe('0.0001');
    expect(parseAnnualFigure({ ...RETURN_2025, kind: 'pending_tax_losses', value: '0', updatedThrough: '2025-12' }).value)
      .toBe('0.0000');
    expect(parseAnnualFigure({ ...RETURN_2025, kind: 'authorized_deductions', value: '0' }).value).toBe('0.0000');
  });
});
