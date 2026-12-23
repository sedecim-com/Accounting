import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// MNE-001-769 (#1308) · What the Anexo 20 says of the time and zone of a CFDI's
// Fecha enters the corpus from the SAT documents, with the day they were read,
// without anyone quoting it from memory. MNE-001-768 wrote what the two CFDIs do
// with it and the time-zone law it read.

const docs = path.resolve(__dirname, '../../src/ai/docs');

function section(): string {
  const manual = fs.readFileSync(path.join(docs, 'mexico-cfdi.md'), 'utf8');
  const start = manual.indexOf('## The Fecha of a CFDI: local time of the place of issue (Anexo 20)');
  expect(start, 'mexico-cfdi.md has the section').toBeGreaterThanOrEqual(0);
  const next = manual.indexOf('\n## ', start + 3);
  return manual.slice(start, next === -1 ? undefined : next);
}

describe('the Fecha of a CFDI in the corpus (MNE-001-769)', () => {
  it('names the SAT documents, their hashes and the day they were read', () => {
    const s = section();
    expect(s).toContain('omawww.sat.gob.mx/tramitesyservicios/Paginas/documentos/Anexo_20_Guia_de_llenado_CFDI.pdf');
    expect(s).toContain('70e0c92df44b4f36975e4a0a5b1f0609f83c62deb029eda440fe4df6e2265a25');
    expect(s).toContain('catCFDI_V_4_20261204.xls');
    expect(s).toContain('f3a5a8c2758890414ab71720957f433f5619c3029b3ba6907535916bda02bf76');
    expect(s).toMatch(/read on 2026-12-17/);
  });

  it('quotes the guide on Fecha and on LugarExpedicion', () => {
    const s = section();
    expect(s).toContain('debe corresponder con la hora local donde se expide el comprobante');
    expect(s).toContain('Se debe registrar el código postal del lugar de expedición del comprobante');
  });

  it('quotes how the zone comes from the postal code, with the catalog zones', () => {
    const s = section();
    expect(s).toContain(
      'huso horario correspondiente al Código Postal registrado en el campo LugarExpedicion, conforme al catálogo “CodigoPostal” del Anexo 20'
    );
    for (const zone of [
      'Tiempo del Centro',
      'Tiempo del Pacífico',
      'Tiempo del Noroeste',
      'Tiempo del Sureste',
      'Tiempo del Centro en Frontera',
    ]) {
      expect(s).toContain(zone);
    }
  });

  it('says that both CFDIs follow it since MNE-001-768, with no zone given in silence', () => {
    const s = section();
    expect(s).toContain('src/services/sat/cfdi40/place-of-issue-clock.ts');
    expect(s).toMatch(/Both CFDIs it writes, the income one and the payroll one/);
    expect(s).toMatch(/never takes another zone in silence/);
  });

  it('quotes the time-zone law on the five municipalities of Chihuahua, which reads as the catalog does', () => {
    const s = section();
    expect(s).toContain('https://www.diputados.gob.mx/LeyesBiblio/pdf/LHHEUM.pdf');
    expect(s).toContain('se aplica el meridiano 105 grados al oeste de Greenwich');
  });
});
