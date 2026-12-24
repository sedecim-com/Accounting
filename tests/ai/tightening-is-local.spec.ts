import { describe, it, expect, vi, beforeEach } from 'vitest';

const { getPolicyMock, fileValuesMock } = vi.hoisted(() => ({ getPolicyMock: vi.fn(), fileValuesMock: vi.fn() }));
vi.mock('../../src/services/policy/policy-service.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getPolicy: (...a: unknown[]) => getPolicyMock(...a) as unknown,
}));
vi.mock('../../src/ai/providers/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  ingestFileValues: (...a: unknown[]) => fileValuesMock(...a) as unknown,
}));

import { resolverUmbralesConPanel } from '../../src/ai/ingest-thresholds.js';
import { thresholdsNotCountedWarning } from '../../src/cli/mnemosine.js';

/**
 * MNE-001-1338 (#1517): tightening belongs to anyone and loosening to the
 * panel, for the default of the cap and for the minimum confidence too.
 */

const CTX = { tenantId: 't-1', entityId: 'e-1' };

beforeEach(() => {
  fileValuesMock.mockReset().mockReturnValue({});
  // The panel is on and its cap has no answer: the default of 10,000 governs.
  getPolicyMock.mockReset().mockImplementation((_ctx: unknown, key: string) =>
    Promise.resolve(
      key === 'ingest_auto_post'
        ? { key, value: 'on', defined: true, link: 'entity' }
        : { key, value: '10000', defined: false, link: 'universal_default', currency: 'MXN' }
    )
  );
});

describe('the cap nobody answered', () => {
  it.each(['file', 'flag'])('a %s that asks for a higher one does not raise it', async (layer) => {
    if (layer === 'file') fileValuesMock.mockReturnValue({ maxAmount: 45000 });
    const r = await resolverUmbralesConPanel(layer === 'flag' ? { maxAmount: 45000 } : {}, CTX);
    expect(r.maxAmount).toBe(10000);
    expect(r.fuentes?.maxAmount).toBe('omision');
    expect(r.notCounted).toEqual([
      { setting: 'maxAmount', source: layer === 'file' ? 'archivo' : 'bandera', asked: 45000, governs: 10000 },
    ]);
  });

  it('a flag looser than the file does not undo what the file tightened', async () => {
    fileValuesMock.mockReturnValue({ maxAmount: 3000 });
    const r = await resolverUmbralesConPanel({ maxAmount: 6000 }, CTX);
    expect(r.maxAmount).toBe(3000);
    expect(r.fuentes?.maxAmount).toBe('archivo');
    expect(r.notCounted).toEqual([{ setting: 'maxAmount', source: 'bandera', asked: 6000, governs: 3000 }]);
  });
});

describe('the minimum confidence', () => {
  it.each(['file', 'flag'])('a %s with 0.80 does not lower it', async (layer) => {
    if (layer === 'file') fileValuesMock.mockReturnValue({ minConfidence: 0.8 });
    const r = await resolverUmbralesConPanel(layer === 'flag' ? { minConfidence: 0.8 } : {}, CTX);
    expect(r.minConfidence).toBe(0.95);
    expect(r.fuentes?.minConfidence).toBe('omision');
    expect(r.notCounted).toEqual([
      { setting: 'minConfidence', source: layer === 'file' ? 'archivo' : 'bandera', asked: 0.8, governs: 0.95 },
    ]);
  });

  it.each(['file', 'flag'])('a %s with 0.99 raises it', async (layer) => {
    if (layer === 'file') fileValuesMock.mockReturnValue({ minConfidence: 0.99 });
    const r = await resolverUmbralesConPanel(layer === 'flag' ? { minConfidence: 0.99 } : {}, CTX);
    expect(r.minConfidence).toBe(0.99);
    expect(r.fuentes?.minConfidence).toBe(layer === 'file' ? 'archivo' : 'bandera');
    expect(r.notCounted).toEqual([]);
  });
});

describe('what did not count is said', () => {
  const plain = { yellow: (s: string) => s, dim: (s: string) => s };

  it('names the source, what it asked for and what governs', async () => {
    fileValuesMock.mockReturnValue({ maxAmount: 45000 });
    const r = await resolverUmbralesConPanel({ minConfidence: 0.8 }, CTX);
    const said = thresholdsNotCountedWarning(plain, r);
    expect(said).toMatch(/mnemosine\.config\.json/);
    expect(said).toMatch(/45,?000/);
    expect(said).toMatch(/10,?000/);
    expect(said).toMatch(/--min-confidence/);
    expect(said).toMatch(/0\.8\b/);
    expect(said).toMatch(/0\.95/);
  });

  it('says nothing when everything counted', async () => {
    expect(thresholdsNotCountedWarning(plain, await resolverUmbralesConPanel({}, CTX))).toBeNull();
  });
});
