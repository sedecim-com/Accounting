import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDocsTools, docPartCount } from '../../src/ai/tools/docs-tools.js';

// MNE-001-961 (#1308) · The duties to record and to keep the books (CFF 28 and
// 30, RCFF 33, Código de Comercio 37 and 38) enter the corpus from their
// official text with the day it was read, beside what the system does about
// each one, so that the agent answers why a voucher is tied to its CFDI and
// its payment, which auxiliaries the law asks for and how long the books are
// kept, without quoting from memory.

const docs = path.resolve(__dirname, '../../src/ai/docs');
const HEADING = '## Bookkeeping and retention duties (CFF 28 and 30, RCFF 33, Código de Comercio 37 and 38)';

function section(): string {
  const manual = fs.readFileSync(path.join(docs, 'accounting.md'), 'utf8');
  const start = manual.indexOf(HEADING);
  expect(start, 'accounting.md has the section').toBeGreaterThanOrEqual(0);
  const next = manual.indexOf('\n## ', start + 3);
  return manual.slice(start, next === -1 ? undefined : next);
}

describe('the bookkeeping and retention duties in the corpus (MNE-001-961)', () => {
  it('names the three official texts, their last reform, their hashes and the day they were read', () => {
    const s = section();
    expect(s).toContain('https://www.diputados.gob.mx/LeyesBiblio/pdf/CFF.pdf');
    expect(s).toContain('be7427b20d3552775ab42018f8f87578078770095bf8cf46322c25e36ee3aa7d');
    expect(s).toContain('https://www.diputados.gob.mx/LeyesBiblio/regley/Reg_CFF.pdf');
    expect(s).toContain('649a06c9d35578dcf2626ce7961b8eca08e62c7fe97424ab97fce2c92cde4248');
    expect(s).toContain('https://www.diputados.gob.mx/LeyesBiblio/pdf/CCom.pdf');
    expect(s).toContain('b99bbf981434011b6351ef308922fea90f6f0f8777b113183cf1737840c5bbef');
    expect(s).toMatch(/read on 2026-12-17/);
  });

  it('quotes the duties: CFF 28 and 30, RCFF 33 A and B, Código de Comercio 37 and 38', () => {
    const s = section();
    expect(s).toContain('Los registros o asientos que integran la contabilidad se llevarán en medios electrónicos');
    expect(s).toContain('deberán conservarse durante un plazo de cinco años');
    expect(s).toContain('por todo el tiempo en el que subsista la sociedad o contrato de que se trate');
    expect(s).toContain('Los registros o asientos contables auxiliares, incluyendo el catálogo de cuentas');
    expect(s).toContain('a más tardar dentro de los cinco días siguientes a la realización de la operación');
    expect(s).toContain('de tal forma que pueda identificarse la forma de pago');
    expect(s).toContain('Plasmarse en idioma español y consignar los valores en moneda nacional.');
    expect(s).toContain('deberán llevarse en castellano, aunque el comerciante sea extranjero');
    expect(s).toContain('deberá conservarlos por un plazo mínimo de diez años');
  });

  it('says what the system does about each duty without promising what it does not do', () => {
    const s = section();
    expect(s).toMatch(/payment trace record/);
    expect(s).toMatch(/ledger auxiliary/);
    expect(s).toMatch(/audit list/);
    expect(s).toMatch(/MNE-001-322/);
    expect(s).toMatch(/MNE-001-173/);
    expect(s).toMatch(/no article 33-B/);
  });

  // The eval question: «how long must the books be kept, and why must each
  // voucher name its CFDI and its form of payment?» asked through the agent's
  // own tool. The answer has to be in what read_docs serves, not only on disk.
  it('answers the eval question through read_docs', async () => {
    const tool = buildDocsTools({ model: 'x' })[0];
    const parts: string[] = [];
    for (let part = 1; part <= docPartCount('accounting'); part++) {
      parts.push((await tool.run({ topic: 'accounting', part })) as string);
    }
    const served = parts.join('\n');
    expect(served).toContain(HEADING);
    expect(served).toContain('deberán conservarse durante un plazo de cinco años');
    expect(served).toContain('deberá conservarlos por un plazo mínimo de diez años');
    expect(served).toContain('de tal forma que pueda identificarse la forma de pago');
  });
});
