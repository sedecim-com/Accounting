import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// ============================================================
// MNE-001-786 (#1293) · the order of text a deployment declares
//
// What doctor answers for each way a database can be born, in both languages,
// and the two places that name the collation outside the code: the compose
// file, which must create its cluster with it, and docs/RUNBOOK.md, which
// declares it. A real database of another collation is in
// tests/integration/mne-001-786-deployment-collation.int.spec.ts.
// ============================================================

const db = vi.hoisted(() => ({ row: {} as Record<string, unknown> }));
vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn(() => Promise.resolve({ rows: [db.row] })),
  withTenant: vi.fn(),
}));

import { checkTextOrder } from '../../src/ai/doctor-service.js';
import { CI_COLLATION, CI_COLLATION_STAND_IN } from '../../src/database/ci-collation.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';

const read = (rel: string): string => fs.readFileSync(path.resolve(rel), 'utf8');
const libc = (name: string, linguistic: boolean) => ({ libc: name, provider: 'c', locale: null, linguistic });
const icu = (locale: string) => ({ libc: 'C.UTF-8', provider: 'i', locale, linguistic: true });

async function both(row: Record<string, unknown>) {
  db.row = row;
  const en = await checkTextOrder();
  setLanguage('es');
  const es = await checkTextOrder();
  resetLanguage();
  return { en, es };
}
afterEach(() => resetLanguage());

describe('MNE-001-786 · doctor on the order of text', () => {
  it.each(['en_US.utf8', 'en_US.UTF-8'])('%s, sorting as its name says, is the declared one', async (name) => {
    const { en, es } = await both(libc(name, true));
    expect([en.level, en.fix, es.level, es.fix]).toEqual(['ok', undefined, 'ok', undefined]);
    expect(en.detail).toBe(`sorts text as ${name}, the declared collation`);
    expect(es.detail).toBe(`ordena el texto con ${name}, la colación declarada`);
  });

  it('the ICU stand-in is accepted, and says where it differs', async () => {
    const { en, es } = await both(icu(CI_COLLATION_STAND_IN));
    expect([en.level, en.fix]).toEqual(['ok', undefined]);
    expect(en.detail).toBe(
      `sorts text with the ICU stand-in of ${CI_COLLATION} (${CI_COLLATION_STAND_IN}): the same order, except between strings with the same letters and digits`
    );
    expect(es.detail).toBe(
      `ordena el texto con el sustituto ICU de ${CI_COLLATION} (${CI_COLLATION_STAND_IN}): el mismo orden, salvo entre textos con las mismas letras y cifras`
    );
  });

  it.each([
    ['C.UTF-8', libc('C.UTF-8', false)],
    ['icu:en-US', icu('en-US')],
    ['es_MX.utf8', libc('es_MX.utf8', true)],
  ])('%s is another collation: a warning with the remedy, never a failure', async (name, row) => {
    const { en, es } = await both(row);
    expect([en.level, es.level]).toEqual(['warn', 'warn']);
    expect(en.detail).toBe(`sorts text as ${name}, and a deployment declares ${CI_COLLATION}: lists ordered by text can come out in another order`);
    expect(es.detail).toBe(`ordena el texto con ${name}, y un despliegue declara ${CI_COLLATION}: las listas ordenadas por texto pueden salir en otro orden`);
    for (const r of [en, es]) {
      expect(r.fix).toContain(`TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE '${CI_COLLATION_STAND_IN}'`);
      expect(r.fix).toContain('docs/RUNBOOK.md');
    }
  });

  // datcollate alone cannot tell this one: the alpine image sets
  // LANG=en_US.utf8 too, over a C library without that order.
  it('a database that says en_US.utf8 and sorts by byte is warned about, by what it does', async () => {
    const { en, es } = await both(libc('en_US.utf8', false));
    expect([en.level, es.level]).toEqual(['warn', 'warn']);
    expect(en.detail).toBe('says en_US.utf8 but sorts text by byte: the C library of its system has no such order');
    expect(es.detail).toBe('dice en_US.utf8 pero ordena el texto por bytes: la biblioteca C de su sistema no trae ese orden');
    expect(en.fix).toContain('ICU_LOCALE');
  });
});

describe('MNE-001-786 · where a deployment names it', () => {
  it('docker-compose.yml creates its cluster with the stand-in, by name', () => {
    expect(read('docker/docker-compose.yml')).toContain(
      `- POSTGRES_INITDB_ARGS=--locale-provider=icu --icu-locale=${CI_COLLATION_STAND_IN}\n`
    );
  });

  it('docs/RUNBOOK.md declares the same two names, under the heading doctor points to', async () => {
    const section = read('docs/RUNBOOK.md').split(/^## /m).find((s) => s.startsWith('El orden del texto de la base'));
    expect(section).toContain(`\`${CI_COLLATION}\``);
    expect(section).toContain(CI_COLLATION_STAND_IN);
    const { es } = await both(libc('C.UTF-8', false));
    expect(es.fix).toContain('«El orden del texto de la base»');
  });
});
