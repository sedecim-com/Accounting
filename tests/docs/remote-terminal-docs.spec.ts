import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * MNE-001-691 (#1380) · PRD-004 says what the terminal owes to a person who is
 * not on the machine of the database, and later tasks quote it by number.
 *
 * What is held here is the part a reader cannot see while reading: that the
 * document keeps the template, that each requirement can be tested, that a
 * decision of the owner is written as decided and with its place, and that the
 * figures add up. No figure is compared with the live program: each carries the
 * commit it was measured at, and a new command must not turn an approved
 * document red.
 */

const ROOT = path.resolve(__dirname, '..', '..');

/** A document that is missing reads as empty, so each case fails by its own name. */
function read(file: string): string {
  const full = path.join(ROOT, file);
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf-8') : '';
}

/** The cells of a table row. The splitter of scripts/catalogo-estado.ts builds the whole program when imported. */
const cells = (row: string): string[] =>
  row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim());

/** The table rows of `text` whose first cell matches. */
const rows = (text: string, first: RegExp): string[][] =>
  text.split('\n').filter((line) => line.startsWith('|')).map(cells).filter(([cell]) => first.test(cell));

const headings = (text: string, level: string): string[] =>
  text.split('\n').filter((line) => line.startsWith(`${level} `)).map((line) => line.slice(level.length + 1));

/** From the heading that starts with `title` to the next one of its level. */
function section(text: string, title: string): string {
  const parts = text.split(/^(?=## )/m).filter((part) => part.startsWith(`## ${title}`));
  return parts.length === 1 ? parts[0] : '';
}

const numbered = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => `${prefix}-${String(i + 1).padStart(2, '0')}`);

const PRD = read('docs/prd/PRD-004-terminal-remota.md');
const README = read('docs/prd/README.md');
const FUNCTIONAL = rows(section(PRD, '4. '), /^RF-\d+$/);
const NON_FUNCTIONAL = rows(section(PRD, '5. '), /^RNF-\d+$/);

describe('PRD-004 · what the remote terminal owes', () => {
  it('keeps the nine headings of the template, in order', () => {
    expect(headings(PRD, '##')).toEqual([
      '1. Problema y objetivo',
      '2. Métricas de éxito',
      '3. Usuarios y roles',
      '4. Requisitos funcionales',
      '5. Requisitos no funcionales',
      '6. Dentro y fuera de alcance',
      '7. Reutilización y dependencias de plataforma',
      '8. Supuestos, riesgos y preguntas abiertas',
      '9. Aprobaciones',
    ]);
  });

  it('gives each requirement a number of its own, a priority and a case that can be run', () => {
    expect(FUNCTIONAL.length).toBeGreaterThan(0);
    expect(FUNCTIONAL.map(([id]) => id)).toEqual(numbered('RF', FUNCTIONAL.length));
    for (const [id, , priority, criterion] of FUNCTIONAL) {
      expect(['Must', 'Should', 'Could'], id).toContain(priority);
      expect(criterion, id).toMatch(/\bDad[oa]s?\b[\s\S]*\bcuando\b[\s\S]*\bentonces\b/);
    }
  });

  it('gives each non-functional requirement a target with a number in it', () => {
    expect(NON_FUNCTIONAL.length).toBeGreaterThan(0);
    expect(NON_FUNCTIONAL.map(([id]) => id)).toEqual(numbered('RNF', NON_FUNCTIONAL.length));
    for (const [id, , target] of NON_FUNCTIONAL) expect(target, id).toMatch(/\d/);
  });

  it('records the nine decisions and the move of 12 December as decided, each with its place', () => {
    const { tasks } = JSON.parse(read('docs/backlog/PRD-001.json')) as {
      tasks: { id: string; type?: string; status: string }[];
    };
    const decided = rows(section(PRD, '8. '), /^RS-\d$/);
    expect(decided.map(([id]) => id)).toEqual(['RS-1', 'RS-2', 'RS-3', 'RS-4', 'RS-5', 'RS-6', 'RS-7', 'RS-8']);
    decided.forEach((row, i) => {
      const task = `MNE-001-${683 + i}`;
      expect(row.join(' '), row[0]).toContain(task);
      expect(row.join(' '), row[0]).toContain('7194459710');
      expect(row.join(' '), `${row[0]} is an answer, not a question`).not.toContain('?');
      expect(tasks.find(({ id }) => id === task), task).toMatchObject({ type: 'decision', status: 'done' });
    });
    expect(rows(section(PRD, '8. '), /^Pregunta 13/).join(' ')).toContain('7645496632');
    expect(rows(section(PRD, '8. '), /^Pregunta Q1/).join(' ')).toContain('7645363556');
  });

  it('leaves the owner two points, each with its recommendation', () => {
    const open = rows(section(PRD, '8. '), /^P-\d$/);
    expect(open.map(([id]) => id)).toEqual(['P-1', 'P-2']);
    for (const [id, , recommendation, blocks] of open) {
      expect(recommendation.length, id).toBeGreaterThan(20);
      expect(blocks, `${id} blocks no Must`).toMatch(/^Ninguno/);
    }
  });

  it('tells apart the three things that are called gateway', () => {
    const table = rows(PRD, /^\*\*(El servidor del tablero|La pasarela de la terminal|El gateway de Sedecim)\*\*$/);
    expect(table).toHaveLength(3);
    expect(table[0].join(' ')).toContain('`src/gateway/`');
    expect(table[1].join(' ')).toContain('`/v1/cli`');
    expect(table[2].join(' ')).toMatch(/otro repositorio/i);
  });

  it('says at which commit its figures were measured, and they add up', () => {
    expect(PRD).toContain('36218a34');
    const counts = rows(PRD, /^(Lectura|Escritura|Irreversible|Externo|\*\*Total\*\*)$/)
      .map((row) => row.slice(1).map((cell) => Number(cell.replace(/\*/g, ''))));
    expect(counts).toHaveLength(5);
    const total = counts.pop();
    expect(total).toEqual([0, 1, 2].map((i) => counts.reduce((sum, row) => sum + row[i], 0)));
    for (const [all, served, local] of [...counts, total ?? []]) expect(served + local).toBe(all);
  });

  it('is linked from the page of the cycle', () => {
    expect(README).toContain('](PRD-004-terminal-remota.md)');
  });
});
