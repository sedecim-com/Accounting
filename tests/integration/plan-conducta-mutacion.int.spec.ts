import { describe, it, expect, beforeAll, afterEach, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import pg from 'pg';
import { collationOf, type DatabaseCollation } from '../../src/database/ci-collation.js';
import { PRUEBAS_DE_CONDUCTA } from '../../src/plan/conducta.js';
import { copyTree, type TreeCopy } from './helpers/tree-copy.js';

// ============================================================
// S4a · LOS ESPEJOS DEL CRITERIO QUE EJECUTA
//
// El arnés en memoria (tests/plan/mutacion.spec.ts) no sirve aquí, y la razón
// es la tesis entera del tramo: `conFuenteMutada` sustituye el texto que un
// REGEX inspecciona, y un criterio de conducta no inspecciona texto — corre
// código. Para saber si muerde hay que cambiar el código que Postgres acaba
// ejecutando, o sea el ARCHIVO.
//
// Tres decisiones, con su precio dicho:
//
//   · SE ESCRIBE EN DISCO. Es la única forma de que la mutación llegue al
//     camino real.
//   · SE RE-CORRE EN UN PROCESO NUEVO. El padre ya tiene report-service y
//     scope cargados; reescribir el archivo no recarga un módulo. El hijo
//     nace con el árbol mutado y con su propia base efímera.
//   · CORRE EN LA SUITE DE INTEGRACIÓN, que es `singleFork` y
//     `fileParallelism: false`.
//
// MNE-001-1182 (#1291): the disk is a throwaway copy of the tree
// (helpers/tree-copy.ts), never src/ itself, as s4a-ataque does since
// MNE-001-1049. Writing into src/ meant that a second suite running in the
// same worktree imported the mutant, and a run killed before its `finally`
// left it there (the descarga-masiva.ts and opening-balance.ts mutants
// reported on #1291 came from here). Every child starts from the
// copy, script path and cwd; the real files are only read, and the last test
// asserts they ended as they began. tests/integration/src-guard.ts fails any
// spec file that leaves src/ changed.
//
// Lo que se exige de cada mutante es lo mismo que en el arnés viejo: que el
// criterio pase a `falla`. NO se exige que falle por la cifra y no por una
// excepción — un asiento que deja de cuadrar también es rojo, y clasificarlo
// como «no se pudo medir» es justo el agujero que criterioDeConducta cierra.
// ============================================================

const RAIZ = path.resolve(__dirname, '..', '..');

/** The real text of each file a mirror touches, keyed by its path from the root. Only read. */
const originales = new Map<string, string>();
for (const p of PRUEBAS_DE_CONDUCTA) {
  const touched = [
    ...p.mutantes.map((m) => m.archivo),
    ...(p.legitimateRefactors ?? []).flatMap((r) => r.edits.map((e) => e.file)),
  ];
  for (const file of touched) {
    if (!originales.has(file)) originales.set(file, fs.readFileSync(path.join(RAIZ, file), 'utf-8'));
  }
}

let copia: TreeCopy;
beforeAll(() => {
  copia = copyTree(RAIZ);
});
afterEach(() => copia.restore());
afterAll(() => copia.remove());

/** The real file must keep its text while its mutant sits in the copy. */
function expectRealIntact(file: string): void {
  expect(fs.readFileSync(path.join(RAIZ, file), 'utf-8'), `${file} changed in the real tree`).toBe(originales.get(file));
}

interface Veredicto {
  resultados?: Record<string, { estado: string; detalle: string }>;
  motivo?: string;
  collation?: DatabaseCollation;
}

/** Corre el escenario completo en un hijo y devuelve sus veredictos. */
function correrEscenario(): Veredicto {
  const salida = path.join(os.tmpdir(), `conducta-espejo-${crypto.randomBytes(6).toString('hex')}.json`);
  const r = spawnSync('npx', ['tsx', path.join(copia.root, 'src', 'plan', 'conducta.ts'), `--salida=${salida}`], {
    cwd: copia.root,
    encoding: 'utf-8',
    timeout: 240_000,
  });
  if (!fs.existsSync(salida)) {
    const cola = (r.stderr || r.stdout || '').trim().split('\n').slice(-4).join(' · ');
    return { motivo: `el hijo no dejó veredicto (código ${r.status ?? '?'}): ${cola}` };
  }
  const v = JSON.parse(fs.readFileSync(salida, 'utf-8')) as Veredicto;
  fs.unlinkSync(salida);
  return v;
}

const casos = PRUEBAS_DE_CONDUCTA.flatMap((p) =>
  p.mutantes.map((m) => ({ etiqueta: `${p.id} · ${m.archivo}: ${m.porque}`, id: p.id, mutante: m }))
);

const refactors = PRUEBAS_DE_CONDUCTA.flatMap((p) =>
  (p.legitimateRefactors ?? []).map((refactor) => ({ etiqueta: `${p.id} · ${refactor.why}`, id: p.id, refactor }))
);

describe('los espejos del criterio que EJECUTA', () => {
  it('el escenario sin mutar deja todos en verde', async () => {
    // La línea base. Sin ella, un mutante «mata» un criterio que ya estaba
    // rojo por otra cosa —una base que no monta, un catálogo que cambió— y el
    // arnés certificaría una mordida que no existe.
    const v = correrEscenario();
    expect(v.motivo, `el escenario no pudo montarse: ${v.motivo ?? ''}`).toBeUndefined();
    for (const p of PRUEBAS_DE_CONDUCTA) {
      expect(v.resultados?.[p.id]?.estado, `${p.id}: ${v.resultados?.[p.id]?.detalle ?? 'sin veredicto'}`).toBe('ok');
    }

    // MNE-001-785: the disposable database sorts text as this suite's own does.
    // Both are born through createDatabaseSortingAsCi, on the same server, and
    // the child reads its collation from pg_database, never from the request.
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    try {
      const suite = await collationOf(db, new URL(process.env.DATABASE_URL!).pathname.slice(1));
      expect(v.collation, 'the disposable database does not sort as the suite\'s').toEqual(suite);
      expect(['ci', 'stand-in'], `it sorts as ${suite.name}`).toContain(suite.order);
    } finally {
      await db.end();
    }
  }, 240_000);

  it.each(casos)(
    'el mutante lo pone en rojo — $etiqueta',
    ({ id, mutante }: (typeof casos)[number]) => {
      const original = originales.get(mutante.archivo)!;
      if (mutante.a === null) {
        copia.unlink(mutante.archivo);
      } else {
        const mutado = original.replace(mutante.de, mutante.a);
        expect(mutado, `la mutación no cambió ${mutante.archivo}`).not.toBe(original);
        copia.write(mutante.archivo, mutado);
      }
      expectRealIntact(mutante.archivo);

      const v = correrEscenario();
      expect(v.motivo, `el escenario no pudo montarse: ${v.motivo ?? ''}`).toBeUndefined();
      const r = v.resultados?.[id];
      expect(
        r?.estado,
        `MUTANTE VIVO en «${id}»\n` +
          `  ${mutante.archivo}: «${mutante.de}» → «${mutante.a}»\n` +
          `  porque: ${mutante.porque}\n` +
          `  el criterio dijo: ${r?.detalle ?? 'nada'}\n` +
          '  El escenario no llega al sitio que el mutante toca: siémbralo más cerca.'
      ).toBe('falla');
    },
    240_000
  );

  // The other half of a mirror (#215): a refactor that keeps the defence must
  // keep the criterion green. A criterion that goes red on the repair it asks
  // for gets replaced, not obeyed — which is how the old E2.1 regex ended.
  it.each(refactors)(
    'a legitimate refactor keeps it green — $etiqueta',
    ({ id, refactor }: (typeof refactors)[number]) => {
      for (const edit of refactor.edits) {
        const current = copia.read(edit.file);
        const edited = current.replace(edit.from, edit.to);
        expect(edited, `the refactor did not change ${edit.file}`).not.toBe(current);
        copia.write(edit.file, edited);
        expectRealIntact(edit.file);
      }

      const v = correrEscenario();
      expect(v.motivo, `el escenario no pudo montarse: ${v.motivo ?? ''}`).toBeUndefined();
      const r = v.resultados?.[id];
      expect(
        r?.estado,
        `«${id}» went red on a legitimate refactor (${refactor.why}): ${r?.detalle ?? 'nothing'}`
      ).toBe('ok');
    },
    240_000
  );

  it('el árbol real queda intacto tras mutar', () => {
    for (const [file, texto] of originales) {
      expect(fs.readFileSync(path.join(RAIZ, file), 'utf-8'), `${file} quedó mutado en disco`).toBe(texto);
    }
  });
});
