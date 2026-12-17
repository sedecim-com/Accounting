import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// MNE-001-900 (#1308) · The RMF 2026 rules on electronic accounting, CFDI
// cancellation and the REP deadline enter the corpus from the DOF text, with
// the modifications published since, each figure with its source and the day
// it was read, so that MNE-001-899 and MNE-001-304 seed legal parameters from
// a text and not from memory.

const docs = path.resolve(__dirname, '../../src/ai/docs');

function section(): string {
  const manual = fs.readFileSync(path.join(docs, 'mexico-cfdi.md'), 'utf8');
  const start = manual.indexOf('## RMF 2026: electronic accounting, CFDI cancellation and the REP deadline');
  expect(start, 'mexico-cfdi.md has the section').toBeGreaterThanOrEqual(0);
  const next = manual.indexOf('\n## ', start + 3);
  return manual.slice(start, next === -1 ? undefined : next);
}

describe('the RMF 2026 rules in the corpus (MNE-001-900)', () => {
  it('names the DOF texts, the modifications checked and the day they were read', () => {
    const s = section();
    expect(s).toContain('https://dof.gob.mx/2025/SHCP/SHCP_281225_01.pdf');
    expect(s).toContain('https://dof.gob.mx/nota_detalle.php?codigo=5802597&fecha=30/10/2026');
    expect(s).toContain('https://www.diputados.gob.mx/LeyesBiblio/pdf/CFF.pdf');
    expect(s).toMatch(/read on 2026-12-17/);
    expect(s).toMatch(/first to fourth modifications/i);
  });

  it('quotes who sends electronic accounting, which files and when (2.8.1.5, 2.8.1.6, 2.8.1.8)', () => {
    const s = section();
    expect(s).toContain('deberán llevarla en sistemas electrónicos con la capacidad de generar archivos en formato XML');
    expect(s).toContain('se enviará por primera vez cuando se entregue la primera balanza de comprobación');
    expect(s).toContain('a más tardar en los primeros tres días del segundo mes posterior');
    expect(s).toContain('a más tardar en los primeros cinco días del segundo mes posterior');
    expect(s).toContain('se enviará a más tardar el día 20 de abril del año siguiente');
    expect(s).toContain('tendrán hasta el 31 de mayo del año inmediato posterior');
    expect(s).toContain('a más tardar el día 22 de mayo del año siguiente');
    expect(s).toMatch(/2\.8\.1\.8[^\n]*requerida la\s+información contable sobre sus pólizas/);
  });

  it('quotes the cancellation deadline, the acceptance, the cases without it and the reasons 01 to 04', () => {
    const s = section();
    expect(s).toContain('se podrán cancelar a más tardar en el mes en el cual se deba presentar la declaración anual');
    expect(s).toContain('a más tardar dentro de los tres días siguientes contados a partir de la recepción');
    expect(s).toContain('si transcurrido el plazo a que se refiere el párrafo anterior, no realiza manifestación alguna');
    expect(s).toContain('Los que amparen montos totales de hasta $1,000.00');
    expect(s).toContain('Cuando la cancelación se realice dentro del día hábil siguiente a su expedición.');
    for (const reason of [
      'Comprobante emitido con errores con relación',
      'Comprobante emitido con errores sin relación',
      'No se llevó a cabo la operación',
      'Operación nominativa relacionada en una factura global',
    ]) {
      expect(s).toContain(reason);
    }
    expect(s).toContain('91c4c4027e2106f4753db2849a58ff5e7c5ab2933d4e2c55cc8477e498a0d267');
  });

  it('quotes the REP deadline and says what the system does with each rule', () => {
    const s = section();
    expect(s).toContain(
      'deberá emitirse a más tardar al quinto día natural del mes inmediato siguiente al que corresponda el o los pagos recibidos'
    );
    expect(s).toMatch(/answers 501/);
    expect(s).toMatch(/does not measure the REP deadline/);
    expect(s).toMatch(/MNE-001-899/);
  });
});
