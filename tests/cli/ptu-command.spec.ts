import { afterEach, describe, expect, it } from 'vitest';
import { parsePtuAccrue, parsePtuAllocate, parsePtuClose } from '../../src/cli/ptu-command.js';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { resetLanguage } from '../../src/i18n/index.js';
import { describedIn, expectEveryKeyInFormat, expectSpanishHelp, node, unkeyedInFamilies } from './helpers/help-by-key.js';

// MNE-001-298 (#111) · `mnemosine ptu close`: the family is born with keys,
// its leaf is a write the agent cannot call, and every flag is refused before
// any query.

afterEach(() => resetLanguage());

const OK = {
  year: '2026', accumulableIncome: '5000000', authorizedDeductions: '3800000.5',
  nonDeductibleExemptPay: '094000', source: ' annual computation 2026 ',
};

describe('mnemosine ptu close, help by key', () => {
  it('the lane finds no description without key, and every key is in the family format', () => {
    expect(unkeyedInFamilies(['ptu'])).toEqual([]);
    expectEveryKeyInFormat(describedIn(node('ptu')), 'ptu');
  });

  it('the leaf shows its description and its --source in Spanish', () => {
    expectSpanishHelp('ptu close', 'help.ptu.close.description');
    expectSpanishHelp('ptu close', 'help.ptu.close.option.source');
  });

  it('the leaf shows --capped-amount and --cap-source in Spanish (MNE-001-889)', () => {
    expectSpanishHelp('ptu close', 'help.ptu.close.option.capped_amount');
    expectSpanishHelp('ptu close', 'help.ptu.close.option.cap_source');
  });

  it('the leaf is a write the agent cannot call', () => {
    expect(riskOf(node('ptu close'))).toMatchObject({ risk: 'escritura', agentAllowed: false });
  });
});

describe('parsePtuClose', () => {
  it('normalizes the three figures to four decimals and trims the source', () => {
    expect(parsePtuClose(OK)).toEqual({
      year: 2026,
      figures: {
        accumulableIncome: '5000000.0000', authorizedDeductions: '3800000.5000',
        nonDeductibleExemptPay: '94000.0000', source: 'annual computation 2026',
      },
    });
  });

  it.each([
    [{ year: '26' }, '--year "26" is not valid'],
    [{ accumulableIncome: '-1' }, '--accumulable-income "-1" is not valid'],
    [{ authorizedDeductions: '1,000' }, '--authorized-deductions "1,000" is not valid'],
    [{ nonDeductibleExemptPay: '1.23456' }, '--non-deductible-exempt-pay "1.23456" is not valid'],
    [{ source: '  ' }, 'Missing --source'],
  ])('refuses %o in words', (change, message) => {
    expect(() => parsePtuClose({ ...OK, ...change })).toThrow(message);
  });
});

// MNE-001-889 (#1419) · the figure capped by LFT art. 127 fr. VIII enters with
// its source, to the cent, or not at all; every refusal is made before any query.
describe('parsePtuClose, the capped figure', () => {
  it('without --capped-amount there is no cap, as before', () => {
    expect(parsePtuClose(OK).cap).toBeUndefined();
  });

  it('takes the capped figure to the cent and trims its source', () => {
    expect(parsePtuClose({ ...OK, cappedAmount: '080000', capSource: ' PTU distribution sheet 2026 ' }).cap).toEqual({
      amount: '80000.00', source: 'PTU distribution sheet 2026',
    });
    expect(parsePtuClose({ ...OK, cappedAmount: '79999.5', capSource: 'sheet' }).cap?.amount).toBe('79999.50');
  });

  it.each([
    [{ cappedAmount: '80000.001', capSource: 'sheet' }, '--capped-amount "80000.001" is not valid'],
    [{ cappedAmount: '-1', capSource: 'sheet' }, '--capped-amount "-1" is not valid'],
    [{ cappedAmount: '80000' }, 'Missing --cap-source'],
    [{ cappedAmount: '80000', capSource: '   ' }, 'Missing --cap-source'],
    [{ capSource: 'sheet' }, '--cap-source needs --capped-amount'],
  ])('refuses %o in words', (change, message) => {
    expect(() => parsePtuClose({ ...OK, ...change })).toThrow(message);
  });
});

// MNE-001-943 (#1419) · `mnemosine ptu allocate`: a reading the agent may
// call, with each worker in one role at most, refused before any query.
describe('mnemosine ptu allocate', () => {
  it('shows its description and its options in Spanish, and is a reading the agent can call', () => {
    expectSpanishHelp('ptu allocate', 'help.ptu.allocate.description');
    expectSpanishHelp('ptu allocate', 'help.ptu.allocate.option.confidence');
    expectSpanishHelp('ptu allocate', 'help.ptu.allocate.option.position_average');
    expect(riskOf(node('ptu allocate'))).toMatchObject({ risk: 'lectura', agentAllowed: true });
  });

  it('reads the year and one role per worker named', () => {
    const { year, roles } = parsePtuAllocate({ year: '2026', excluded: 'E001, ', eventual: 'E014,E015', confidence: ' K1 ' });
    expect(year).toBe(2026);
    expect([...roles]).toEqual([['E001', 'excluded'], ['E014', 'eventual'], ['E015', 'eventual'], ['K1', 'confidence']]);
    expect(parsePtuAllocate({ year: '2026' }).roles.size).toBe(0);
  });

  it('reads the average PTU of the position per worker, to the cent, and zero (MNE-001-1352)', () => {
    const { positionAverages } = parsePtuAllocate({ year: '2026', positionAverage: 'E014=055000, E015=0,K=1=12.5,' });
    expect([...positionAverages]).toEqual([['E014', '55000.00'], ['E015', '0.00'], ['K=1', '12.50']]);
    expect(parsePtuAllocate({ year: '2026' }).positionAverages.size).toBe(0);
  });

  it.each([
    [{ year: '26' }, '--year "26" is not valid'],
    [{ year: '2026', excluded: 'E001', confidence: 'E001' }, 'Worker E001 is named twice'],
    ...['E014', '=5', 'E014=', 'E014=-1', 'E014=1.234', 'E014=1,E014=2'].map((positionAverage): [Record<string, string>, string] => [
      { year: '2026', positionAverage }, `--position-average "${positionAverage.split(',').pop()}" is not valid`,
    ]),
  ])('refuses %o in words', (opts, message) => {
    expect(() => parsePtuAllocate(opts)).toThrow(message);
  });
});

// MNE-001-943 (#1419) · `ptu run` pays the sheet and `ptu void` undoes it: neither is the agent's.
describe('mnemosine ptu run and ptu void, help by key', () => {
  it('the leaves show their description and argument in Spanish, and --unclaimed too', () => {
    for (const leaf of ['run', 'void'] as const) {
      expectSpanishHelp(`ptu ${leaf}`, `help.ptu.${leaf}.description`);
      expectSpanishHelp(`ptu ${leaf}`, `help.ptu.${leaf}.argument.pay_run`);
    }
    expectSpanishHelp('ptu run', 'help.ptu.run.option.unclaimed');
    expectSpanishHelp('ptu run', 'help.ptu.allocate.option.position_average');
  });

  it('the run is a write, the void is irreversible and asks for a reason, and the agent calls neither', () => {
    expect(riskOf(node('ptu run'))).toMatchObject({ risk: 'escritura', agentAllowed: false });
    expect(riskOf(node('ptu void'))).toMatchObject({ risk: 'irreversible', agentAllowed: false });
    expect(node('ptu void').options.map((o) => o.long)).toEqual(expect.arrayContaining(['--reason', '--dry-run', '--yes']));
  });
});

// MNE-001-849 (#111) · `mnemosine ptu accrue`: the month and the firm's
// estimate of the year's PTU, refused in words before any query; the leaf is
// a write the agent cannot call, because the estimate is the firm's.
describe('mnemosine ptu accrue, help by key', () => {
  it('the leaf shows its description, --period and --estimated-ptu in Spanish', () => {
    expectSpanishHelp('ptu accrue', 'help.ptu.accrue.description');
    expectSpanishHelp('ptu accrue', 'help.ptu.accrue.option.period');
    expectSpanishHelp('ptu accrue', 'help.ptu.accrue.option.estimated_ptu');
  });

  it('the leaf is a write the agent cannot call', () => {
    expect(riskOf(node('ptu accrue'))).toMatchObject({ risk: 'escritura', agentAllowed: false });
  });
});

describe('parsePtuAccrue', () => {
  it('takes the month and the estimate to the cent', () => {
    expect(parsePtuAccrue({ period: '2026-03', estimatedPtu: '096000' })).toEqual({ year: 2026, month: 3, estimatedPtu: '96000.00' });
    expect(parsePtuAccrue({ period: '2026-12', estimatedPtu: '95999.5' })).toEqual({ year: 2026, month: 12, estimatedPtu: '95999.50' });
  });

  it.each([
    [{ period: undefined }, '--period "" is not valid'],
    [{ period: '2026-13' }, '--period "2026-13" is not valid'],
    [{ period: '2026-00' }, '--period "2026-00" is not valid'],
    [{ period: '2026-3' }, '--period "2026-3" is not valid'],
    [{ period: '1999-12' }, '--period "1999-12" is not valid'],
    [{ estimatedPtu: undefined }, '--estimated-ptu "" is not valid'],
    [{ estimatedPtu: '-1' }, '--estimated-ptu "-1" is not valid'],
    [{ estimatedPtu: '96,000' }, '--estimated-ptu "96,000" is not valid'],
    [{ estimatedPtu: '96000.001' }, '--estimated-ptu "96000.001" is not valid'],
  ])('refuses %o in words', (change, message) => {
    expect(() => parsePtuAccrue({ period: '2026-03', estimatedPtu: '96000', ...change })).toThrow(message);
  });
});
