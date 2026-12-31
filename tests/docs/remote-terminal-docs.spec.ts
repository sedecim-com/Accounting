import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMODIN, PERMISSIONS, ROLES, type RoleName } from '../../src/auth/roles.js';
import { EXIT_TO_STATUS } from '../../src/cli/kernel/index.js';

/**
 * MNE-001-691, MNE-001-692 (#1380) · PRD-004 says what the terminal owes to a
 * person who is not on the machine of the database, SD-004 says how it is
 * built, and later tasks quote both by number.
 *
 * What is held here is the part a reader cannot see while reading: that each
 * document keeps its template, that a requirement can be tested and has the
 * piece that meets it, that a decision of the owner is written as decided and
 * with its place, that a list has as many names as it says, and that a promise
 * names what holds it up: the code, the field, the file or the article. No
 * figure is compared with the live program: each carries the commit it was
 * measured at, and a new command must not turn an approved document red.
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

/** A part of a document: from the one heading that starts with `title` to the next heading, of any level. */
function part(text: string, title: string): string {
  const parts = text.split(/^(?=#{2,3} )/m).filter((piece) => piece.replace(/^#+ /, '').startsWith(title));
  return parts.length === 1 ? parts[0] : '';
}

/** The headings with nothing of their own under them: another heading follows at once. */
const bare = (text: string): string[] =>
  [...`${text}\n## `.matchAll(/^#{2,3} (.+)\n\s*(?=#{2,3} )/gm)].map(([, title]) => title);

/** The numbered rule `n` of a part. */
const rule = (text: string, n: number): string =>
  text.split(/^(?=\d+\. )/m).find((piece) => piece.startsWith(`${n}. `)) ?? '';

/** The paragraph or the bullet of `text` that carries `mark`. */
const passage = (text: string, mark: string): string =>
  text.split(/\n{2,}|\n(?=- )/).find((piece) => piece.includes(mark)) ?? '';

/** What `text` lacks of `wanted`: nothing, when it says it all. */
const lacks = (text: string, wanted: readonly string[]): string[] => wanted.filter((one) => !text.includes(one));

const numbered = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => `${prefix}-${String(i + 1).padStart(2, '0')}`);

/** The names a cell gives as code: `a`, `b`. */
const names = (cell: string): string[] => [...cell.matchAll(/`([^`]+)`/g)].map(([, name]) => name);

/** The documents that `text` links by a relative path, without their anchor. */
const linked = (text: string): string[] =>
  [...text.matchAll(/\]\((\.{1,2}\/[^)#]+|[\w-]+\.md)(?:#[^)]*)?\)/g)].map(([, target]) => target);

const PRD_FILE = 'docs/prd/PRD-004-terminal-remota.md';
const SD_FILE = 'docs/design/SD-004-terminal-remota.md';
const PRD = read(PRD_FILE);
const SD = read(SD_FILE);
const README = read('docs/prd/README.md');
const FUNCTIONAL = rows(section(PRD, '4. '), /^RF-\d+$/);
const NON_FUNCTIONAL = rows(section(PRD, '5. '), /^RNF-\d+$/);
/** The criterion of a functional requirement, or the target of the other kind. */
const owed = (id: string): string => [...FUNCTIONAL, ...NON_FUNCTIONAL].find(([one]) => one === id)?.at(-1) ?? '';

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

  it('keeps the parts of each section, and none is empty', () => {
    expect(headings(PRD, '###')).toEqual([
      '1.1 Qué existe hoy',
      '1.2 Cuántos comandos viajan',
      '1.3 Tres cosas que se llaman «gateway»',
      '6.1 Lo que una sola petición no puede llevar',
      '7.1 Informe de contexto',
      '7.2 El diseño que se recomienda',
      '7.3 De qué depende',
      '8.1 Decisiones del dueño, ya tomadas',
      '8.2 Los puntos que se aprueban con este documento',
      '8.3 Supuestos',
      '8.4 Riesgos',
    ]);
    expect(bare(PRD)).toEqual(['7. Reutilización y dependencias de plataforma', '8. Supuestos, riesgos y preguntas abiertas']);
  });

  it('leaves an agent with an identity of its own out of this delivery', () => {
    const agent = passage(section(PRD, '3. '), 'RF-40');
    expect(lacks(agent, ['identidad propia', 'fuera de esta entrega'])).toEqual([]);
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

  it('leaves the owner each open point with its recommendation', () => {
    const open = rows(section(PRD, '8. '), /^P-\d$/);
    expect(open.map(([id]) => id)).toEqual(['P-1', 'P-2', 'P-3', 'P-4']);
    for (const [id, , recommendation, blocks] of open) {
      expect(recommendation.length, id).toBeGreaterThan(20);
      expect(blocks, `${id} says which Must it blocks`).toMatch(id === 'P-4' ? /^RF-13/ : /^Ninguno/);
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

/** What one choice of the design says: from its heading to the next one. */
const choice = (id: string): string => part(SD, `${id} · `);

describe('SD-004 · how the remote terminal is built', () => {
  const pieces = rows(section(SD, '1. '), /^C\d+$/).map(([id]) => id);
  const map = rows(section(SD, 'Anexo A'), /^`/);
  const staying = rows(section(SD, 'Anexo B'), /^(?!Por qué|-|\*\*).+/);
  const served = map.flatMap(([, , commands]) => names(commands));
  const local = staying.flatMap(([, , , commands]) => names(commands));
  const asks = new Map(map.flatMap(([permissions, , commands]) => names(commands).map((command) => [command, names(permissions)])));
  /** What a request does not carry, and what to do instead: the only table of S3 with two columns. */
  const refusals = rows(choice('S3'), /^`/).filter((row) => row.length === 2);
  const failing = part(SD, 'Qué pasa cuando algo falla');
  const personal = part(SD, 'Datos personales');

  it('keeps the ten points of the template, in order, and its two annexes', () => {
    expect(headings(SD, '##')).toEqual([
      '1. Límite del repositorio',
      '2. Contratos',
      '3. Modelo de datos y migraciones',
      '4. Flujos',
      '5. Fallas',
      '6. Seguridad y datos personales',
      '7. Observabilidad',
      '8. Despliegue',
      '9. Alternativas y la decisión',
      '10. Trazabilidad',
      'Anexo A. Qué permiso pide cada comando',
      'Anexo B. Los comandos que se quedan',
    ]);
  });

  it('keeps the parts that carry no number, and none is empty', () => {
    expect(headings(SD, '###').filter((title) => !/^(S\d+|Flujo \d) · /.test(title))).toEqual([
      'Lo que cambia y lo que se consume',
      'Qué pasa cuando algo falla',
      'Datos personales',
      'Lo que no se toca',
      'El orden de la compuerta de seguridad',
      'El clúster de Sedecim (1.2)',
    ]);
    expect(bare(SD)).toEqual([
      '2. Contratos',
      '3. Modelo de datos y migraciones',
      '4. Flujos',
      '5. Fallas',
      '6. Seguridad y datos personales',
      '7. Observabilidad',
      '8. Despliegue',
    ]);
  });

  it('defines each choice and each rule once, where its index says', () => {
    const index = rows(SD.split(/^## /m)[0], /^(S\d+|\([a-z]\))$/);
    const choices = Array.from({ length: 17 }, (_, i) => `S${i + 1}`);
    const rules = [...'abcdefg'].map((letter) => `(${letter})`);
    expect(index.map(([id]) => id)).toEqual([...choices, ...rules]);
    for (const [id, , where] of index) {
      if (id.startsWith('S')) {
        const holders = SD.split(/^(?=## )/m).filter((piece) => piece.includes(`\n### ${id} · `));
        expect(holders, `${id} is defined once`).toHaveLength(1);
        expect(choice(id).length, `${id} says something`).toBeGreaterThan(200);
        expect(where, `the index places ${id}`).toContain(`§${/^## (\d+)\./.exec(holders[0])?.[1]}`);
      } else {
        expect(SD.split(`\n**${id} `), `${id} is defined once`).toHaveLength(2);
        expect(choice(where), `${id} is in ${where}`).toContain(`\n**${id} `);
      }
    }
  });

  it('gives each requirement a piece, and leaves no piece without a requirement', () => {
    const traced = rows(section(SD, '10. '), /^(RF|RNF)-\d+$/);
    expect(traced.map(([id]) => id)).toEqual([...FUNCTIONAL, ...NON_FUNCTIONAL].map(([id]) => id));
    expect(pieces).toEqual(Array.from({ length: pieces.length }, (_, i) => `C${i + 1}`));
    const used = traced.map(([id, by]) => [id, by.match(/C\d+/g) ?? []] as const);
    for (const [id, by] of used) {
      expect(by.length, id).toBeGreaterThan(0);
      for (const piece of by) expect(pieces, `${id} names ${piece}`).toContain(piece);
    }
    const serving = new Set(used.flatMap(([, by]) => by));
    expect(pieces.filter((piece) => !serving.has(piece)), 'pieces without a requirement').toEqual([]);
  });

  it('tells the flow of every Must requirement', () => {
    const flows = headings(section(SD, '4. '), '###').join(' ');
    const must = FUNCTIONAL.filter(([, , priority]) => priority === 'Must').map(([id]) => id);
    expect(must.length).toBeGreaterThan(0);
    expect(must.filter((id) => !flows.includes(id))).toEqual([]);
  });

  it('asks each command it serves for permissions that exist, and lists each command once', () => {
    expect(map.length).toBeGreaterThan(0);
    for (const [permissions, count, commands] of map) {
      for (const permission of names(permissions)) expect(PERMISSIONS, permissions).toContain(permission);
      expect(names(commands), `${permissions} says ${count}`).toHaveLength(Number(count));
    }
    const all = [...served, ...local];
    expect(all.filter((command, i) => all.indexOf(command) !== i), 'named twice').toEqual([]);
    const { commands } = JSON.parse(read('docs/command-manifest.json')) as { commands: { path: string }[] };
    const known = new Set(commands.map(({ path: name }) => name));
    expect(all.filter((command) => !known.has(command)), 'not a command: write the name it has now').toEqual([]);
  });

  it('says why each of the others stays, and the two lists are the ones the PRD counts', () => {
    for (const [why, says, count, commands] of staying) {
      expect(why.length, commands).toBeGreaterThan(10);
      expect(says, why).toMatch(/RS-\d|P-1|código/);
      expect(names(commands), `${why} says ${count}`).toHaveLength(Number(count));
    }
    const [total] = rows(PRD, /^\*\*Total\*\*$/).map((row) => row.slice(1).map((cell) => Number(cell.replace(/\*/g, ''))));
    expect([served.length + local.length, served.length, local.length]).toEqual(total);
  });

  it('leaves the two open points to the owner, as proposals', () => {
    expect(choice('S9')).toMatch(/P-2/);
    expect(choice('S11')).toMatch(/P-1/);
    const proposed = staying.filter(([, says]) => says === 'P-1').flatMap(([, , , commands]) => names(commands));
    const [open] = rows(section(PRD, '8. '), /^P-1$/);
    expect(open[1]).toContain(`Los ${proposed.length} comandos`);
  });

  it('counts for each role what the map lets it run, and what P-2 leaves out', () => {
    const lacking = (role: RoleName, permissions: string[]): string[] => {
      const own: readonly string[] = ROLES[role].permissions;
      return own.includes(COMODIN) ? [] : permissions.filter((permission) => !own.includes(permission));
    };
    const asked = map.flatMap(([permissions, , commands]) => names(commands).map(() => names(permissions)));
    const reach = (role: RoleName): number => asked.filter((permissions) => lacking(role, permissions).length === 0).length;
    const roles = Object.keys(ROLES) as RoleName[];
    const table = new Map(rows(choice('S9'), /^`\w+`$/).map(([role, count, words]) => [names(role)[0], { count, words }]));
    expect([...table].map(([role, { count }]) => [role, Number(count)]).sort())
      .toEqual(roles.map((role) => [role, reach(role)]).sort());
    const asking = (permission: string): number => asked.filter((permissions) => permissions.includes(permission)).length;
    expect(table.get('auditor')?.words).toContain(`la nómina (${asking('payroll:read')})`);

    const kinds = [/:void$/, /^payroll:/, /^settings:/, /./];
    const left = asked.map((permissions) => lacking('contador', permissions)).filter((permissions) => permissions.length > 0);
    const kindOf = (permissions: string[]): number => kinds.findIndex((kind) => permissions.some((one) => kind.test(one)));
    const parts = [...choice('S9').matchAll(/^- \*\*.+ \((\d+)\):\*\*/gm)].map(([, count]) => Number(count));
    expect(parts).toEqual(kinds.map((_, i) => left.filter((permissions) => kindOf(permissions) === i).length));
    expect(choice('S9')).toContain(`Alcanza ${reach('contador')} comandos y no alcanza ${left.length}:`);
    expect(rows(section(PRD, '8. '), /^P-2$/)[0].join(' ')).toContain(`${reach('contador')} de los ${served.length}`);
  });

  it('asks a payroll permission of each command that prints pay for each worker', () => {
    const paying = ['isn calculate', 'isr annual-adjustment calculate', 'payslip list', 'payslip show', 'ptu allocate', 'w2 reconcile'];
    expect(paying.filter((command) => !asks.get(command)?.some((permission) => permission.startsWith('payroll:')))).toEqual([]);
    const accrued = rows(choice('S9'), /^`closing explain benefits-accrued`$/).map(([, adds]) => names(adds));
    expect(accrued).toEqual([['payroll:read']]);
  });

  it('does what the person confirmed, or nothing: what the command chose travels with the act', () => {
    const promise = passage(choice('S13'), '`resolved`');
    expect(lacks(promise, ['la entidad', 'la credencial', 'la cuenta bancaria', 'el día', 'el periodo', 'los documentos', 'sale con 6'])).toEqual([]);
    for (const id of ['S3', 'S4']) expect(choice(id), `${id} has the field`).toContain('- **`resolved`**');
    expect(choice('S6')).toContain('`MNEMOSINE_RUN_RESOLVED`');
    expect(owed('RF-07')).toMatch(/\(c\)[^)]*\bsale con el código 6\b/);
  });

  it('runs an act on the ledger or outside only with an approval that the server checks, and says which acts', () => {
    const table = rows(choice('S17'), /^(Dejan|Autorizan|Firman) /);
    expect(table).toHaveLength(3);
    for (const [why, count, commands] of table) expect(names(commands), `${why} says ${count}`).toHaveLength(Number(count));
    const named = table.flatMap(([, , commands]) => names(commands));
    expect(named.filter((command) => !served.includes(command)), 'a command that is served').toEqual([]);
    const count = (kind: RegExp): number => Number(rows(PRD, kind)[0][2]);
    const undoable = count(/^Escritura$/);
    const byClass = count(/^Irreversible$/) + count(/^Externo$/);
    const approved = byClass + named.length;
    expect(choice('S17')).toContain(`${approved} de las ${byClass + undoable} escrituras`);
    expect(choice('S17')).toContain(`Las ${byClass} irreversibles o externas`);
    for (const id of ['S13', 'S17']) expect(choice(id), id).toContain(`otras ${undoable - named.length} escrituras`);
    expect(rule(choice('S13'), 1)).toContain(`Los ${approved} actos`);
    expect(rule(choice('S12'), 7)).toContain('403');
  });

  it('ties an approval to one act, one person and a sign-in made after the rehearsal', () => {
    const steps = [1, 2, 3, 4, 5, 6, 7].map((n) => rule(choice('S17'), n));
    expect(lacks(steps[0], ['la persona', 'la entidad', '`resolved`', '10 minutos', 'una sola vez'])).toEqual([]);
    expect(lacks(steps[1], ['`nonce`', '`auth_time`', '`prompt=login`'])).toEqual([]);
    expect(lacks(steps[3], ['403', 'no corre nada', 'no es anterior al ensayo', 'diga lo que diga el cliente'])).toEqual([]);
    expect(lacks(steps[5], ['409', 'no corre nada'])).toEqual([]);
    expect(lacks(steps[6], ['antes que el acto', 'el acto no corre'])).toEqual([]);
    expect(passage(choice('S14'), '`cli_approval`')).toContain('Nunca el token');
    expect(choice('S3')).toContain('| `Approval-Proof` |');
    expect(rows(failing, /^Falta la aprobación/).join(' ')).toContain('No corrió nada');
    for (const letter of ['(a)', '(b)', '(c)', '(d)', '(e)', '(f)']) expect(owed('RF-13')).toContain(letter);
    expect(owed('RF-07'), 'a flag is not an approval').toMatch(/\(b\)[^)]*también con `--yes`/);
  });

  it('ties an approval to what is written, and compares it in the transaction that writes', () => {
    expect(passage(choice('S4'), '**`resolved`**')).toContain('`content`');
    expect(rule(choice('S17'), 1)).toContain('la huella del contenido que enseñó');
    const compared = passage(choice('S13'), '**El acto la calcula otra vez');
    expect(lacks(compared, ['en la misma transacción que escribe', 'ya bloqueados', 'es un conflicto', 'no se postea nada', 'sale con 6'])).toEqual([]);
    expect(lacks(passage(choice('S13'), '**El ensayo enseña el contenido entero'), ['su cuenta, su cargo, su abono', 'sale al mundo'])).toEqual([]);
    const proof = passage(choice('S13'), 'Los casos que la cierran');
    expect(lacks(proof, ['antes de repetir el ensayo', 'entre ese ensayo y la escritura', 'sigue en borrador', 'una sola vez'])).toEqual([]);
    expect(choice('S17'), 'no gap is left as accepted').not.toContain('lo detienen sólo');
    expect(owed('RF-13')).toMatch(/\(d\)[^(]*el importe de un renglón[^(]*entre el último ensayo y la escritura[^(]*una sola vez/);
  });

  it('writes every document of an act or none, in one transaction', () => {
    const whole = passage(choice('S13'), '**Un acto de varios documentos');
    expect(lacks(whole, ['los bloquea todos', 'los compara todos', 'en una sola transacción', 'no se escribe ninguno', 'no tienen ruta'])).toEqual([]);
    expect(lacks(whole, ['batch post', 'draft approve', 'bill inbox run'].map((command) => `\`${command}\``))).toEqual([]);
    expect(lacks(passage(choice('S13'), '**Si varios documentos salen al mundo'), ['antes de que salga el primero', 'otra aprobación', 'nunca es un 6'])).toEqual([]);
    const proof = passage(choice('S13'), 'tiene dos casos más');
    expect(lacks(proof, ['cambia sólo el segundo', 'los dos siguen en borrador', 'ninguna póliza ni saldo movido', 'una sola vez'])).toEqual([]);
    expect(rule(choice('S12'), 4), 'the ending that is not kept wrote nothing').toContain('entra completo o no entra');
    expect(choice('S7'), 'no act of the 75 stops halfway').not.toContain('como `bill inbox run`, que guarda');
    expect(owed('RF-13')).toMatch(/\(e\)[^(]*varios documentos[^(]*no se escribe ninguno/);
    expect(rows(section(PRD, '8. '), /^P-4$/).join(' ')).toContain('entran todos o ninguno');
  });

  it('spends an approval before the rehearsal is run again, whatever comes after', () => {
    const spent = rule(choice('S17'), 5);
    expect(lacks(spent, ['una sola operación', '403', 'con un 409', 'el servidor caído', 'un 503 no se lo quitan'])).toEqual([]);
    expect(rule(choice('S17'), 7), 'it is not spent later').not.toContain('se gasta');
    expect(lacks(passage(choice('S17'), '**Una aprobación que ya se negó'), ['409', 'vuelve a 100', '403', 'Sigue en borrador'])).toEqual([]);
    expect(lacks(passage(choice('S17'), '**Dos envíos a la vez'), ['corre uno', '403', 'una sola póliza'])).toEqual([]);
    expect(part(SD, 'Flujo 2 · ')).toMatch(/la gasta\. Después repite el ensayo/);
    expect(part(SD, 'El clúster de Sedecim')).toContain('las aprobaciones pendientes');
    expect(owed('RF-13')).toMatch(/\(c\)[^(]*aunque la primera no haya hecho nada[^(]*corre uno solo/);
  });

  it('offers no approval of a rehearsal that was not shown whole', () => {
    expect(lacks(rule(choice('S17'), 1), ['no va cortada', '`truncated`', 'sin número no hay nada que aprobar'])).toEqual([]);
    expect(rule(choice('S17'), 6)).toContain('no cupo entero');
    expect(passage(choice('S4'), '- **`approval`**')).toContain('no cupo entero');
    expect(passage(choice('S4'), '- **`truncated`**')).toContain('no se puede aprobar');
    expect(rows(choice('S7'), /^Salida$/).join(' ')).toContain('no se puede aprobar');
    expect(lacks(passage(choice('S17'), '**Un ensayo en el límite'), ['20 MB exactos', 'un byte más', 'un archivo que no cupo', '403'])).toEqual([]);
    expect(rows(failing, /^El ensayo no cabe entero/).join(' ')).toContain('sin `approval`');
    expect(owed('RF-13')).toMatch(/\(f\)[^(]*no ofrece aprobación/);
  });

  it('never serves as a read the option of a read that asks the SAT and writes', () => {
    const refused = refusals.filter(([what]) => what === '`cfdi status show --refresh`');
    expect(refused).toHaveLength(1);
    expect(lacks(refused[0][1], ['`cfdi status show <uuid> --refresh`', 'en la máquina del servidor'])).toEqual([]);
    const why = passage(choice('S3'), 'con `--refresh` ya no lo es');
    expect(lacks(why, ['no llega al SAT ni cambia una fila', 'C10', 'cada una de sus opciones'])).toEqual([]);
    expect(owed('RF-10')).toContain('ninguna llama a un servicio de fuera ni cambia un dato');
  });

  it('counts the refusals of its table as the text does', () => {
    const words = ['siete', 'ocho', 'nueve', 'diez', 'once', 'doce'];
    expect(choice('S3')).toContain(`Estos ${words[refusals.length - 7]} casos`);
  });

  it('calls the sweep of the SAT a sweep: its limits, its permission, and that it may not reach one CFDI', () => {
    const [[, remedy]] = refusals.filter(([what]) => what === '`cfdi status show --refresh`');
    expect(remedy, 'the sweep is not the remedy for one CFDI').toMatch(/`cfdi status sync --live` no la sustituye/);
    const sweep = passage(choice('S3'), 'es un barrido de toda la entidad');
    const limits = ['`cfdi status sync --live`', '24 horas', '`--stale-hours`', 'primero los que nunca se han consultado', '100', '`--limit`'];
    expect(lacks(sweep, limits)).toEqual([]);
    expect(lacks(sweep, ['hace una hora', 'hace 25 horas', '`settings:manage`', 'aprobación'])).toEqual([]);
    expect(asks.get('cfdi status sync'), 'the permission the text gives').toEqual(['settings:manage']);
  });

  it('serves as a write the check of a batch, which writes: nobody who only reads moves a batch', () => {
    expect(asks.get('batch check')).toEqual(['journal_entries:create']);
    for (const command of ['batch show', 'batch list']) expect(asks.get(command), command).toEqual(['journal_entries:read']);
    for (const role of ['viewer', 'auditor', 'revisor'] as const) {
      expect(ROLES[role].permissions as readonly string[], role).not.toContain('journal_entries:create');
    }
    const why = passage(choice('S9'), '**Un comando que escribe no se sirve como lectura');
    expect(lacks(why, ['`batch check`', '`staged`', '`checked`', 'bitácora'])).toEqual([]);
    const served = passage(choice('S9'), '**Se sirve como escritura');
    expect(lacks(served, ['`journal_entries:create`', 'S12', 'S14', 'sin la aprobación de S17', 'vuelve a juzgar cada fila'])).toEqual([]);
    const declared = passage(choice('S9'), '**Su declaración cambia antes de que tenga ruta');
    expect(lacks(declared, ['MNE-001-705', 'no tiene ruta', 'un agente'])).toEqual([]);
    const reader = passage(choice('S9'), '**Quien sólo lee no mueve un lote');
    expect(lacks(reader, ['403', 'todas sus filas válidas', 'una inválida', 'su estado', 'su cuenta', '`batch show`', '`batch list`'])).toEqual([]);
    const allowed = passage(choice('S9'), '**Quien tiene el permiso');
    expect(lacks(allowed, ['la misma llave', 'no un conflicto', 'sale con 4', 'sigue en `staged`'])).toEqual([]);
    expect(owed('RF-02')).toMatch(/\(d\)[^(]*válido o con una fila inválida[^(]*`batch check`[^(]*403[^(]*queda como estaba/);
    expect(rows(choice('S17'), /^(Dejan|Autorizan|Firman) /).flatMap(([, , commands]) => names(commands))).not.toContain('batch check');
  });

  it('counts the reads and the writes in every place as the PRD does', () => {
    const count = (kind: RegExp): number => Number(rows(PRD, kind)[0][2]);
    const reads = count(/^Lectura$/);
    const undoable = count(/^Escritura$/);
    const writes = undoable + count(/^Irreversible$/) + count(/^Externo$/);
    const said = (text: string, what: RegExp): number[] => [...text.matchAll(what)].map(([, n]) => Number(n));
    const allReads = said(`${SD}\n${PRD}`, /\b(?:las|Las) (\d{3}) lecturas\b/g);
    expect(allReads.length).toBeGreaterThanOrEqual(3);
    expect(allReads.filter((n) => n !== reads), 'reads').toEqual([]);
    expect(said(SD, /de las (\d+) con una opción así/g), 'the only one of the reads').toEqual([reads]);
    const allWrites = said(SD, /\blas (\d{3}) escrituras\b/g);
    expect(allWrites.length).toBeGreaterThanOrEqual(2);
    expect(allWrites.filter((n) => n !== writes), 'writes').toEqual([]);
    expect(rule(choice('S12'), 2)).toContain(`las ${undoable} que se deshacen`);
    expect(choice('S13')).toContain(`Las ${undoable} escrituras que se deshacen`);
    const keys = /(\d+) lo hacen[^.]*\. Otros (\d+) no la necesitan, (\d+) la rechazan y (\d+) no la ofrecen/.exec(rule(choice('S12'), 5)) ?? [];
    expect(keys.slice(1).reduce((sum, n) => sum + Number(n), 0), 'what each write does with a key').toBe(writes);
    const [, open, , drafts] = /Lo están (\d+) de las (\d+): las \d+ lecturas y las (\d+) escrituras/.exec(choice('S1')) ?? [];
    expect(Number(open), 'open to an agent').toBe(reads + Number(drafts));
    const [, agent, person] = /(\d+) están abiertas a un agente\. Las otras (\d+) no/.exec(choice('S17')) ?? [];
    expect(agent).toBe(drafts);
    const [, others] = /otras (\d+) escrituras/.exec(choice('S17')) ?? [];
    expect(Number(agent) + Number(person)).toBe(Number(others));
  });

  it('compares the two doors from the same state, never from what the first run left', () => {
    const suite = passage(part(SD, 'Flujo 1 · '), 'La suite de conformidad (C10)');
    expect(lacks(suite, ['su propia copia de la misma base', 'nunca de la que dejó la otra', 'las dos copias siguen como la original', '`batch check`'])).toEqual([]);
    expect(owed('RF-10')).toMatch(/dos copias iguales de una base[^.]*sin partir de lo que dejó la otra[^.]*las dos copias quedan como estaban/);
  });

  it('says what a read leaves behind, and that a row of the trail counts as a change', () => {
    expect(passage(choice('S3'), '**Se siguieron las')).toContain('`a8e72caa`');
    expect(passage(choice('S3'), '`sat cred status`')).toContain('la bóveda');
    expect(choice('S3')).toContain('el archivo de `-o`');
    const trail = passage(choice('S3'), 'sólo anotara que alguien miró');
    expect(lacks(trail, ['ninguna lectura lo deja', 'la pone en rojo'])).toEqual([]);
    expect(choice('S3'), 'the trail is not left out').not.toContain('fuera de la bitácora');
  });

  it('refuses the option that posts part of a batch, before it is rehearsed', () => {
    const [[, remedy]] = [...refusals.filter(([what]) => what === '`batch post --partial`'), ['', '']];
    expect(lacks(remedy, ['Corregir', 'quitarlas', 'importar', 'en la máquina del servidor'])).toEqual([]);
    const why = passage(choice('S3'), '**`batch post --partial`');
    expect(lacks(why, ['termina con 4', 'también en el ensayo', 'aunque todas las filas sean válidas', 'el lote sigue como estaba'])).toEqual([]);
    expect(lacks(why, ['dos filas válidas', 'sin `--partial`', 'termina con 0', 'las dos pólizas', 'una sola vez']), 'the contrast').toEqual([]);
    expect(section(PRD, '6. ')).toContain('`batch post --partial`');
  });

  it('approves no rehearsal that ends with another code than 0, and names the acts that write all the same', () => {
    expect(rule(choice('S17'), 1)).toContain('Si termina con 0');
    const closed = passage(choice('S17'), '**Un ensayo que no termina con 0 no se aprueba');
    expect(lacks(closed, ['Ningún otro código', 'ni el 4', 'no corre a distancia', 'en la máquina del servidor'])).toEqual([]);
    const partial = rows(choice('S17'), /^`(bank|closing|pay)/);
    const acts = partial.flatMap(([commands]) => names(commands));
    expect(acts).toEqual(['bank fee post', 'bank interest post', 'closing run', 'pay-run approve', 'payroll accrue']);
    expect(acts.filter((command) => !served.includes(command))).toEqual([]);
    for (const row of partial) expect(row.filter((cell) => cell.length < 10), row[0]).toEqual([]);
    expect(passage(choice('S4'), '- **`approval`**')).toContain('no terminó con 0');
    expect(rows(failing, /^El ensayo no termina con 0/).join(' ')).toContain('sin `approval`');
    expect(owed('RF-13')).toMatch(/\(g\)[^(]*no termina con 0[^(]*no ofrece aprobación[^(]*no corre a distancia/);
  });

  it('names every act that saves document by document today, so that none is served halfway', () => {
    const whole = passage(choice('S13'), '**Un acto de varios documentos');
    const today = ['depreciation post', 'prepaid run', 'deferred-revenue run', 'rep reconcile', 'closing run'];
    expect(lacks(whole, today.map((command) => `\`${command}\``))).toEqual([]);
    expect(today.filter((command) => !served.includes(command))).toEqual([]);
  });

  it('says what an approval does not prove, and what is left for later', () => {
    const limits = ['No prueba que fuera ella', 'No prueba que leyó', 'No dice quién está detrás', 'RF-40', 'escritas a mano'];
    expect(lacks(choice('S17'), limits)).toEqual([]);
    expect(passage(section(PRD, '3. '), 'RF-40')).toContain('RF-13');
    expect(passage(choice('S15'), 'un programa use la sesión')).toContain('segundo factor');
  });

  it('binds a yes to the credential that was shown: another active one is a conflict and nothing is revoked', () => {
    expect(passage(choice('S4'), '**`resolved`**')).toContain('`credential`');
    const bound = passage(choice('S13'), '`revokeCredential`');
    expect(lacks(bound, ['en esa misma búsqueda', 'es un conflicto', 'ninguna se revoca', '`withCredential`'])).toEqual([]);
    expect(owed('RF-07')).toMatch(/\(c\)[^)]*otra entidad, otra credencial/);
    expect(part(SD, 'Lo que no se toca'), 'the owner approves those lines apart').toContain('aprobar este documento no las aprueba');
    const chosen = rows(choice('S13'), /^(La|El|Los) /);
    expect(chosen.flatMap(([, commands]) => names(commands)).filter((name) => !name.startsWith('--'))
      .map((name) => name.replace(/ --.*$/, '')).filter((command) => !served.includes(command)), 'a command that is served').toEqual([]);
    expect(names(chosen.find(([what]) => what.startsWith('La e.firma'))?.[1] ?? '')).toContain('sat cred revoke');
  });

  it('asks for a lost answer, and never runs the act again on its own', () => {
    for (const id of ['S3', 'S12', 'S13']) expect(choice(id), id).toContain('`Idempotency-Replay-Only`');
    expect(lacks(choice('S13'), ['412', '401', '409', '502', '503', '`--idempotency-key <llave>`'])).toEqual([]);
    expect(passage(choice('S12'), '`--idempotency-key`'), 'every write takes a typed key').toContain('las 196 aceptan');
    for (const text of [rule(choice('S12'), 3), passage(choice('S13'), '`--idempotency-key <llave>`')]) {
      expect(text, 'a key belongs to its command').toContain('otra petición del mismo comando');
    }
    expect(lacks(owed('RF-05'), ['cuya respuesta guardó el servidor', 'lo decide una persona']), 'a crash leaves no key').toEqual([]);
    expect(rows(section(SD, '1. '), /^C8$/).join(' '), 'the piece of RF-05 on that side').toContain('una respuesta perdida');
    const lost = rows(failing, /^(La conexión se corta|La respuesta se pierde|El servidor (se apaga|cae))/);
    expect(lost).toHaveLength(4);
    for (const [what, , terminal] of lost) {
      expect(terminal, what).toContain('S13');
      expect(terminal, what).not.toMatch(/^Repite|corren? otra vez/);
    }
  });

  it('compares what a rehearsal chose and would write, never the identifier of what does not exist yet', () => {
    const provisional = passage(choice('S13'), 'Lo que todavía no existe');
    const wanted = ['`batch post --dry-run --json`', '`posteadas[].entry_id`', '`batch reverse --dry-run --json`', '`espejos[].espejo_id`', 'el folio y la hora', 'provisionales', 'por su lugar en el acto', 'con su identificador de verdad'];
    expect(lacks(provisional, wanted), 'S13').toEqual([]);
    expect(passage(choice('S13'), 'los avisos del ensayo'), 'a new notice is seen').toContain('por su clave');
    expect(passage(choice('S4'), '**`resolved`**')).toContain('sin los identificadores provisionales');
    expect(lacks(rule(choice('S17'), 6), ['terminó con 0', 'su `resolved` es el mismo', 'huella', '409']), 'S17 step 6').toEqual([]);
    for (const text of [rule(choice('S17'), 1), rule(part(SD, 'Flujo 2 · '), 5)]) {
      expect(text).toContain('`resolved`');
      expect(text, 'what was printed is not compared').not.toContain('lo que el ensayo dijo');
    }
    const printed = passage(choice('S17'), 'No se compara lo impreso');
    expect(lacks(printed, ['`stdout`', 'está en la huella o está declarado provisional', 'los 75', 'dos veces sobre los mismos datos', 'la misma huella', 'los de verdad vienen en la respuesta del acto'])).toEqual([]);
  });

  it('closes a batch that did not change with one application, and one that changed with none', () => {
    const batch = passage(choice('S17'), 'Un lote que no cambió');
    const wanted = ['dos filas válidas', 'otros `entry_id` y la misma huella', 'cada una posteada una sola vez', '`batch reverse`', '`espejo_id`', 'un solo espejo', 'el importe o la cuenta de la segunda fila', '409', 'no se postea ninguna', 'sale con 6'];
    expect(lacks(batch, wanted)).toEqual([]);
    expect(owed('RF-13')).toMatch(/\(d\)[^(]*una sola vez, aunque el ensayo repetido dé otro identificador a lo que todavía no existe/);
  });

  it('asks the record of the command before a person repeats, without running the act', () => {
    const asking = rule(choice('S12'), 9);
    const wanted = ['`Idempotency-Replay-Only`', '21', 'en este orden', 'no admite escrituras', '`mirarLlave` y `conLlave`', 'no ensaya ni hace el acto', '412', 'no pide aprobación', 'no deja renglón en la bitácora', '503'];
    expect(lacks(asking, wanted), 'S12 rule 9').toEqual([]);
    expect(lacks(passage(choice('S13'), 'Una respuesta perdida'), ['los 21 que contestan de ahí', 'S12, regla 9'])).toEqual([]);
    const byHand = passage(choice('S13'), '`--idempotency-key <llave>`');
    expect(lacks(byHand, ['la terminal pregunta primero', 'un ensayo nuevo, que no lleva la llave', 'no ofrece aprobación', 'no se escribe nada'])).toEqual([]);
    const own = passage(failing, '21 de los 31');
    expect(lacks(own, ['Contestan a la pregunta', 'no al ensayo', '`batch post`', '`pay-run approve`']), 'their rehearsal refuses').toEqual([]);
    expect(rows(failing, /^El servidor cae/).join(' ')).toContain('mira el registro del comando');
    expect(passage(choice('S14'), 'no dejan renglón')).toContain('las consultas de una llave');
    expect(owed('RF-05')).toMatch(/\(d\)[^(]*el comando dejó su resultado en su propio registro, sin correr el acto otra vez/);
  });

  it('says what a person receives and how many times it was written, for each thing a crash may leave', () => {
    const left = rows(failing, /^(El acto y |Nada$)/);
    expect(left.map(([what]) => what.split(',')[0])).toEqual([
      'El acto y la respuesta que guardó el servidor', 'El acto y sólo el registro del comando', 'El acto y ningún registro', 'Nada',
    ]);
    for (const [what, answer, times] of left) {
      expect(answer, what).toMatch(/Esa respuesta|salida 0|412/);
      expect(times, what).toMatch(/^(Una|Ninguna)\b/);
    }
    expect(passage(failing, 'Los cuatro son casos de prueba')).toContain('por separado');
  });

  it('keeps under its key the answer of an act that waits for a person, as that of one that is done', () => {
    expect(rule(choice('S12'), 4)).toContain('con 0 o con 11');
    expect(rows(failing, /^La respuesta se pierde/).join(' ')).toContain('con 0 o con 11');
  });

  it('never keeps an ending that a yes would change: there nothing was written', () => {
    const same = rule(choice('S12'), 3);
    expect(lacks(same, ['`yes` y `resolved` no cuentan']), 'the send with a yes is the same request').toEqual([]);
    const never = ['Dos finales no se guardan nunca', 'el 10', 'el 6', '`resolved`', 'no se escribió nada', 'S13'];
    expect(lacks(rule(choice('S12'), 4), never), 'S12 rule 4').toEqual([]);
    expect(rows(failing, /^La conexión se corta/).join(' ')).toContain('salvo los dos que no se guardan (S12)');
    expect(owed('RF-05')).toMatch(/\(b\)[^(]*salvo la que no hizo nada porque le faltaba un sí o porque ya no era lo confirmado/);
  });

  it('asks no question where no service outside is called', () => {
    const quiet = passage(choice('S13'), 'Sin `--live`');
    const calling = ['cfdi status sync', 'fx rate download', 'outbox run', 'sat download check', 'sat download create', 'sat package download'];
    expect(lacks(quiet, calling.map((command) => `\`${command}\``))).toEqual([]);
    expect(rule(choice('S12'), 7)).toContain('`--live`');
    expect(owed('RF-07'), 'an act, and not each command of its class').toContain('(a) Dado un acto');
  });

  it('says where to look when the end of an act is not known, and who does not answer from its own record', () => {
    const silent = [
      'bill inbox run', 'close', 'depreciation post', 'entry post', 'entry reverse', 'entry void', 'onboard',
      'pay-run deposit generate', 'period lock', 'period reopen',
    ];
    expect(lacks(failing, silent.map((command) => `\`${command}\``))).toEqual([]);
    const sending = [choice('S7'), choice('S13'), failing].flatMap((text) => text.split('\n')).filter((line) => line.includes('`audit list`'));
    for (const line of sending) {
      expect(names(line).filter((name) => name !== 'audit list' && served.includes(name)), line).not.toEqual([]);
    }
    expect(choice('S7')).toMatch(/dónde mirar/);
    expect(part(SD, 'Flujo 3 · '), 'a file lost with its answer').toMatch(/`pay-run deposit generate`[^\n]*`--replace/);
  });

  it('asks for no entity where the command uses none', () => {
    const shared = ['legal-parameter list', 'inpc list', 'inpc check', 'isn rate list', 'fx rate list', 'fx rate show', 'fx rate download'];
    expect(lacks(rule(choice('S10'), 2), shared.map((command) => `\`${command}\``))).toEqual([]);
  });

  it('says that nobody reaches a new entity until it is given', () => {
    for (const id of ['S10', 'S15']) expect(choice(id), id).toContain('`entity create`');
  });

  it('asks for the archived entity itself before it is found, and says nothing of one that is out of reach', () => {
    const target = rule(choice('S10'), 6);
    const wanted = ['`entity restore`', 'antes de resolver el nombre', 'en la que la cambia', 'que una que no existe', '404', '`id`', 'RFC', 'ambiguo'];
    expect(lacks(target, wanted)).toEqual([]);
    expect(owed('RF-02')).toMatch(/\(c\)[^(]*todas las entidades activas y no una archivada[^(]*sigue archivada/);
  });

  it('keeps what was typed out of the command line of the process and out of the log', () => {
    const channel = passage(choice('S6'), 'línea del hijo');
    expect(lacks(channel, ['canal privado', 'siempre la misma', 'ni en el registro', 'otro programa'])).toEqual([]);
    expect(lacks(owed('RNF-08'), ['marca sintética', 'lista de procesos', 'otro usuario', 'registro del servidor'])).toEqual([]);
  });

  it('gives a key to the person who signed, and tells another person nothing', () => {
    expect(rule(choice('S12'), 3), 'who signed is part of the request').toContain('la misma persona');
    const owner = rule(choice('S12'), 8);
    const wanted = ['`id` de su usuario', 'renovar la sesión no la cambia', '409', 'ni de quién es la llave', 'No corre nada', 'Los 31 comandos'];
    expect(lacks(owner, wanted)).toEqual([]);
    expect(rows(failing, /la usó otra persona$/).join(' ')).toContain('el mismo en los dos casos');
    expect(owed('RF-05')).toMatch(/\(e\)[^(]*otra manda lo mismo[^(]*no corre nada[^(]*renovado su sesión/);
  });

  it('says which prevails where the plan asks for permissions that the map does not create', () => {
    const [open] = rows(section(PRD, '8. '), /^P-3$/);
    for (const text of [open.join(' '), passage(choice('S9'), '(P-3)')]) {
      expect(lacks(text, ['MNE-001-705', '#1383', 'prevalece', '`docs/PROCESS.md` §5'])).toEqual([]);
    }
    expect(rule(choice('S9'), 7)).toContain('No se crea ningún permiso');
  });

  it('names the two reads that do not answer the same bytes, in the design and in the requirement', () => {
    for (const text of [choice('S4'), owed('RF-10')]) expect(lacks(text, ['`entity list`', '`entity show`'])).toEqual([]);
  });

  it('names the two commands that change with the signature', () => {
    const [[, , signing]] = rows(section(SD, '1. '), /^C4$/);
    expect(passage(choice('S14'), '`audit list`')).toContain('MNE-001-707');
    expect(passage(choice('S8'), '`entity create`')).toContain('MNE-001-707');
    expect(lacks(signing, ['`src/cli/audit-command.ts`', '`src/cli/entity-command.ts`'])).toEqual([]);
  });

  it('gives the process whole paths, and a language when nobody chose one', () => {
    const paths = ['DATABASE_SSL_CA', 'NODE_EXTRA_CA_CERTS', 'VAULT_DIR', 'VAULT_KEY_FILE'];
    expect(lacks(passage(choice('S6'), 'ruta completa'), paths.map((name) => `\`${name}\``))).toEqual([]);
    const [language] = rows(choice('S6'), /^De la pasarela$/).filter(([, variables]) => names(variables).includes('MNEMOSINE_LOCALE'));
    expect(language[2]).toContain('el de la entidad de la petición');
  });

  it('gives the stored answers a term, the same one in each place', () => {
    const [, term] = /\b(\d+) días\b/.exec(rule(choice('S12'), 6)) ?? [];
    expect(Number(term)).toBeGreaterThan(0);
    for (const text of [choice('S16'), personal, owed('RNF-06')]) expect(text).toContain(`${term} días`);
    expect(lacks(owed('RF-05'), ['sin los bytes', 'RNF-06']), 'what a repeated key brings back').toEqual([]);
  });

  it('cites who says which measures, and makes them steps before it is switched on', () => {
    expect(lacks(personal, ['Reglamento', 'artículo 61', 'artículo 62', 'SSN', 'segundo factor', '4557', '5708'])).toEqual([]);
    expect(lacks(choice('S15'), ['Antes de encenderla', 'análisis de riesgos', 'segundo factor'])).toEqual([]);
  });

  it('tells a write from a read in the trail, and the people of the firm from a system that somebody else runs', () => {
    expect(passage(personal, 'artículo 19')).toMatch(/De una escritura[\s\S]*De una lectura/);
    expect(lacks(passage(personal, 'otra empresa'), ['artículo 51', 'artículos 35 y 36'])).toEqual([]);
    expect(owed('RNF-06'), 'the ending that leaves no row').toContain('salvo');
    expect(rows(section(PRD, '2. '), /^Firma$/).join(' '), 'the metric is that target').toContain('RNF-06');
  });

  it('gives no output the name of an official document that it is not', () => {
    for (const [file, text] of [[PRD_FILE, PRD], [SD_FILE, SD]]) expect(text, file).not.toMatch(/cédula del SUA/i);
  });

  it('names one by one the variables that reach the process, each on one side', () => {
    const sides = rows(choice('S6'), /^(Del servidor|De la pasarela|Nunca entra)$/);
    const on = (side: string): string[] => sides.filter(([first]) => first === side).flatMap(([, cell]) => names(cell));
    for (const side of ['Del servidor', 'De la pasarela', 'Nunca entra']) expect(on(side).length, side).toBeGreaterThan(0);
    const all = [...on('Del servidor'), ...on('De la pasarela'), ...on('Nunca entra')];
    expect(all.filter((name) => !/^[A-Z][A-Z0-9_]*$/.test(name)), 'a pattern is not a name').toEqual([]);
    expect(all.filter((name, i) => all.indexOf(name) !== i), 'named twice').toEqual([]);
  });

  it('gives each exit code one status, the one of the kernel where the kernel has it', () => {
    const table = rows(choice('S5'), /^\d+$/);
    expect(table.map(([code]) => Number(code))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 130]);
    for (const [code, status] of table) {
      const fixed = (EXIT_TO_STATUS as Record<string, number | undefined>)[code];
      if (fixed !== undefined) expect(Number(status), `exit ${code}`).toBe(fixed);
    }
  });

  it('is linked from the PRD and from the page of the cycle, and no relative link is broken', () => {
    expect(README).toContain('](../design/SD-004-terminal-remota.md)');
    expect(PRD).toContain('](../design/SD-004-terminal-remota.md)');
    expect(SD).toContain('](../prd/PRD-004-terminal-remota.md)');
    for (const [file, text] of [[PRD_FILE, PRD], [SD_FILE, SD]]) {
      const broken = linked(text).filter((target) => !fs.existsSync(path.join(ROOT, path.dirname(file), target)));
      expect(broken, file).toEqual([]);
    }
  });
});
