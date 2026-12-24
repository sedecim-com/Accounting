/**
 * Verifica —y genera el censo de— la completitud de docs/HISTORY.md.
 *
 *   npx tsx scripts/historial-estado.ts            escribe el bloque en el documento
 *   npx tsx scripts/historial-estado.ts --check    sale con 1 si el historial se quedó atrás de `develop`
 *
 * POR QUÉ EXISTE
 *
 * `docs/HISTORY.md` nace de una lección concreta, escrita en su propia cabecera:
 * el artefacto «Plan de cierre» narraba un Sprint 1 y un Sprint 2 cuyos hashes
 * NO EXISTEN en `main`. El documento se reconstruyó verificando contra el árbol,
 * y quedó bien. Y después le pasó exactamente lo mismo, por la misma vía: nadie
 * lo volvió a mirar. Medido el 2026-09-08, decía que el **PR #53 estaba
 * abierto** —llevaba fusionado desde el 2026-09-07— y no nombraba los **16 PRs**
 * fusionados después. Un historial de entrega que se equivoca sobre lo que se
 * entregó no es un historial: es el artefacto que él mismo advierte que no hay
 * que creerse.
 *
 * La reparación no puede ser volver a reconstruirlo a mano, porque eso es lo
 * que ya se hizo una vez y caducó en dos días. Es la misma disciplina que
 * `catalogo-estado.ts`: la mitad DERIVABLE la cuenta la máquina y la mitad
 * JUZGABLE se sigue escribiendo a mano.
 *
 *   · Derivable — qué PRs entraron a `develop`, que es donde entra el trabajo
 *     (ADR-0008). Lo dice `git log --first-parent`, sin red y sin la API. Esto
 *     es lo que aquí se exige.
 *   · Juzgable — a qué sprint pertenece cada uno, qué tramos incluye, qué nota
 *     merece. Eso no es mecánico y aquí no se toca.
 *
 * O sea: esto NO comprueba que el historial sea bueno. Comprueba que no le
 * FALTE nada, que es el modo exacto en que se estropeó — y con una semana de
 * gracia, para que exigirlo no rompa el trabajo ajeno (ver DIAS_DE_GRACIA).
 *
 * SOBRE `release` Y SOBRE `main` TAMBIÉN (MNE-001-965)
 *
 * Una versión llega a `main` dentro de dos fusiones de promoción, `develop` →
 * `release` y `release` → `main`, así que el primer padre de `main` son esas
 * fusiones y nada de lo que traen: el recorrido saldría en verde sin haber
 * mirado un solo PR de la versión. En una fusión de promoción se camina también
 * el SEGUNDO padre. En la de un PR de trabajo no: sus commits son del PR.
 *
 * POR QUÉ FALLA CUANDO NO PUEDE MIRAR
 *
 * `actions/checkout` clona a profundidad 1 por omisión: `git log` devolvería un
 * solo commit y este guardián saldría en VERDE sin haber comprobado nada. Es el
 * mismo falso verde que tenía `doctor` antes del T1b —contaba sin contexto de
 * inquilino y firmaba el cero— y se trata igual: si el clon es superficial, esto
 * es un ERROR, no un salto. El trabajo de CI que lo invoca pide `fetch-depth: 0`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { exitWhenDrained } from './lib/exit-when-drained.js';

const RAIZ = path.resolve(__dirname, '..');
const DOC = path.join(RAIZ, 'docs', 'HISTORY.md');
const INICIO = '<!-- HISTORIAL-GENERADO:INICIO -->';
const FIN = '<!-- HISTORIAL-GENERADO:FIN -->';

/**
 * Cuánto puede ir el documento por detrás de `develop` sin que esto falle.
 *
 * NO es indulgencia: es lo que impide que esta compuerta acople entre sí a los
 * PRs abiertos. CI corre sobre `refs/pull/N/merge`, o sea sobre la punta de
 * `develop`: si se exigiera que TODO PR fusionado apareciera ya en el documento,
 * cada fusión pondría en rojo los demás PRs vivos —había DIECIOCHO el día que
 * esto se escribió— hasta que alguien añadiera la fila. Una compuerta que rompe
 * el trabajo ajeno se acaba desactivando, y entonces no hay compuerta.
 *
 * Con la gracia, el documento puede ir detrás de la ráfaga del día y sigue sin
 * poder PUDRIRSE: lo que lleva más de una semana fusionado sin fila es rojo. La
 * deuda tiene techo, igual que la de manuales sin revisar en
 * `corpus-manifiesto.ts`.
 */
const DIAS_DE_GRACIA = 7;

/**
 * Un PR que llegó a `develop`, o una promoción, tal como lo cuenta el propio árbol.
 *
 * `commit` es el commit de PRIMER PADRE que lo introdujo — el squash, o el
 * commit de fusión. No es el commit de la rama: la rama puede tener veinte y
 * aquí sólo interesa el punto por el que entró.
 */
export interface Entrada {
  sha: string;
  commit: string;
  fecha: string;
  pr: number | null;
  asunto: string;
}

/**
 * `git`, siempre en UTC.
 *
 * El documento fecha en UTC —lo dice su propia prosa, «02:50Z del 2026-09-03»—
 * y es lo que devuelve `gh` en `mergedAt`. `git log --date=short` da la zona de
 * quien escribió el commit: aquí, UTC−6, que corre de día doce merges de los
 * diecisiete últimos. Sin fijar TZ el censo generado contradiría a la tabla
 * escrita a mano justo en la mitad de las filas.
 */
function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd: RAIZ,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, TZ: 'UTC' },
  });
}

/**
 * El número de PR que un commit de primer padre declara, en las DOS formas que
 * este repositorio usa de verdad:
 *
 *   `… (#55)`                              — squash (el modo de la mayoría)
 *   `Merge pull request #53 from …`        — fusión con commit propio
 *
 * Un commit sin ninguna de las dos es un commit DIRECTO a `main`: los trece de
 * la línea base, antes de que existiera el flujo por PR. No es un error.
 */
export function prDe(asunto: string): number | null {
  const fusion = /^Merge pull request #(\d+)\b/.exec(asunto);
  if (fusion) return Number(fusion[1]);
  const squash = /\(#(\d+)\)\s*$/.exec(asunto);
  if (squash) return Number(squash[1]);
  return null;
}

/**
 * FIRST-PARENT SQUASHES WHOSE SUBJECT LOST ITS `(#N)`, keyed by full SHA.
 *
 * A squash title is typed by hand at merge time, and once it is on the base
 * branch it is a record: it is not rewritten. When one goes in without its
 * number, `prDe` reads it as a direct commit, the census counts one direct
 * commit too many, and the PR it carried never shows up as merged. This list
 * names the PR such a commit carried, by its SHA, so the census stays true
 * without touching the history.
 *
 * - `d1b08fee…`: PR #896 (MNE-001-448), squash-merged on 2026-11-23 with the
 *   placeholder subject «PLACEHOLDER» by the coordinator's mistake.
 *
 * An entry is added only for a commit already on the base branch; a PR in
 * review fixes its own title instead.
 */
export const SQUASH_WITHOUT_PR_NUMBER: ReadonlyMap<string, number> = new Map([
  ['d1b08fee202fbf2bf1e282ac75f1f996787364a1', 896],
]);

/**
 * COMMITS PUSHED STRAIGHT TO AN INTEGRATION BRANCH, by full SHA.
 *
 * `claude/next-1-1` gathers the PRs of 1.1 until 1.0 is tagged (ADR-0008), and
 * it enters `develop` in one merge commit. These four were pushed to it without
 * a PR. While the branch is the base of open PRs they sit on its first-parent
 * line, under PRs already merged, and the census read them as four more direct
 * commits to `main`. They never reached `main`, so they are not counted.
 *
 * It is a list and not a rule on purpose: any other commit without a number is
 * still counted, which is how a squash that lost its `(#N)` gets noticed.
 */
export const PUSHED_TO_AN_INTEGRATION_BRANCH: ReadonlySet<string> = new Set([
  'ac36c205dc0142b92b5740a44b3fa7c427f424fd',
  '67b4b60237b5a381ed31e0e5b8a4341aa29b07c8',
  '57b0786601949331ed43c72a12f6b1ddb36c493b',
  'c1c69e8b3bed49854ed79da622820359f7c4c61a',
]);

/** How many commits went straight to `main`: no PR of their own, and not one of the list above. */
export function directCommits(entries: readonly { sha: string; pr: number | null }[]): number {
  return entries.filter((e) => e.pr === null && !PUSHED_TO_AN_INTEGRATION_BRANCH.has(e.sha)).length;
}

/** The PR a first-parent commit carried: its subject first, then the list above. */
export function prOfCommit(sha: string, asunto: string): number | null {
  return prDe(asunto) ?? SQUASH_WITHOUT_PR_NUMBER.get(sha) ?? null;
}

/**
 * Los commits donde un clon superficial CORTA la historia.
 *
 * `--is-shallow-repository` a secas no sirve como predicado: un árbol de
 * trabajo normal puede ser superficial y aun así tener completa la línea de
 * primer padre de `main`, porque el corte cayó en una rama fusionada. Medido en
 * este repositorio: hay dos cortes, uno de ellos ancestro de HEAD, y el
 * recorrido de primer padre llega igualmente hasta el commit raíz. Fallar por
 * eso sería un guardián que grita donde no hay nada.
 */
function cortesSuperficiales(): Set<string> {
  if (git('rev-parse', '--is-shallow-repository').trim() !== 'true') return new Set();
  const comun = git('rev-parse', '--git-common-dir').trim();
  const archivo = path.resolve(RAIZ, comun, 'shallow');
  if (!fs.existsSync(archivo)) return new Set();
  return new Set(
    fs
      .readFileSync(archivo, 'utf-8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '')
  );
}

/** A commit of the walk, with the parents that say whether it brought a promotion. */
interface WalkedCommit extends Entrada {
  parents: string[];
}

/** The first-parent lines of `starts`, each commit once. One `git` call, however many starts. */
function firstParentLines(starts: string[]): WalkedCommit[] {
  return git(
    'log',
    '--first-parent',
    '--format=%H%x09%h%x09%P%x09%cd%x09%s',
    '--date=format-local:%Y-%m-%d',
    ...starts
  )
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => {
      const [sha, commit, parents, fecha, ...resto] = l.split('\t');
      const asunto = resto.join('\t');
      return { sha, commit, parents: parents.split(' ').filter(Boolean), fecha, pr: prOfCommit(sha, asunto), asunto };
    });
}

/**
 * Whether a two-parent commit promotes a branch (ADR-0008): develop into
 * release, or release into main.
 *
 * GitHub's own subject names the head branch, and then the name decides. A
 * subject that names no head is a hand-typed title or the `Merge X into Y` that
 * GitHub makes for `refs/pull/N/merge`: there the second parent decides, because
 * the tip of an integration branch is itself a commit where a PR landed and the
 * tip of a work branch is not. So the promotion PR is judged in its own CI run,
 * before the merge, and a retitled promotion does not go unread.
 */
export function isPromotion(subject: string, secondParentPr: number | null): boolean {
  const head = /^Merge pull request #\d+ from [^/\s]+\/(\S+)/.exec(subject)?.[1];
  if (head !== undefined) return head === 'develop' || head === 'release';
  return secondParentPr !== null;
}

/** The second parents of the promotions in a line: where the promoted branch stood. */
function promotedTips(line: WalkedCommit[]): string[] {
  const merges = line.filter((e) => e.parents.length > 1);
  if (merges.length === 0) return [];
  const tips = git('log', '--no-walk=unsorted', '--format=%H%x09%s', ...merges.map((e) => e.parents[1]));
  const prAtTip = new Map(
    tips
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => {
        const [sha, ...subject] = l.split('\t');
        return [sha, prOfCommit(sha, subject.join('\t'))];
      })
  );
  return merges
    .filter((e) => isPromotion(e.asunto, prAtTip.get(e.parents[1]) ?? null))
    .map((e) => e.parents[1]);
}

/**
 * La columna vertebral de `develop`, vista desde cualquiera de las tres ramas.
 *
 * Se camina desde HEAD a propósito: en CI el checkout es `refs/pull/N/merge`,
 * cuyo primer padre es la punta de la base. Así el guardián exige exactamente lo
 * ya fusionado y nunca el PR en curso, que todavía no es historia.
 *
 * Each round of promotions costs one more `git log`, not one per promotion: from
 * `main` that is two rounds (release, develop), and from `develop` none.
 */
function columnaVertebral(): Entrada[] {
  const line = firstParentLines(['HEAD']);
  const seen = new Set(line.map((e) => e.sha));
  const promoted: WalkedCommit[] = [];
  let tips = promotedTips(line).filter((sha) => !seen.has(sha));
  while (tips.length > 0) {
    const fresh = firstParentLines(tips).filter((e) => !seen.has(e.sha));
    for (const e of fresh) seen.add(e.sha);
    promoted.push(...fresh);
    tips = promotedTips(fresh).filter((sha) => !seen.has(sha));
  }

  // LO QUE DE VERDAD IMPORTA: que el recorrido llegue al principio.
  //
  // Si el commit donde muere una de las líneas ES un borde de corte, la
  // historia está truncada justo por donde este guardián cuenta, y entonces no
  // puede saber qué PRs faltan. `actions/checkout` clona a profundidad 1 por
  // omisión, así que ése es el caso normal en CI si nadie pide lo contrario: el
  // recorrido daría UN commit y el documento saldría en verde sin comprobarse.
  // No se salta: se falla. Es el mismo falso verde que tenía `doctor` antes del
  // T1b, que contaba sin contexto de inquilino y firmaba el cero.
  //
  // Git lists a cut commit without parents, so only the ends need asking.
  const ends = [...line, ...promoted].filter((e) => e.parents.length === 0);
  const truncated = ends.find((e) => cortesSuperficiales().has(e.sha));
  if (truncated !== undefined) {
    throw new Error(
      `La historia está TRUNCADA: el recorrido de primer padre muere en ${truncated.commit} ` +
        '(un borde de clon superficial),\n' +
        `así que sólo se ven ${seen.size} commit(s) y no se puede saber qué PRs faltan.\n` +
        'Este guardián no se salta cuando no puede mirar — eso sería el falso verde que viene a\n' +
        'impedir. Pide `fetch-depth: 0` en el paso de actions/checkout.'
    );
  }
  // Only the tip of HEAD's own line can hold work in progress; what a
  // promotion brought is merged history from its first commit.
  return [...soloHistoria(line), ...promoted];
}

/** Los PRs que el documento nombra, por su enlace — que es como los escribe. */
export function prsNombrados(md: string): Set<number> {
  const encontrados = new Set<number>();
  for (const m of md.matchAll(/\/pull\/(\d+)\b/g)) encontrados.add(Number(m[1]));
  return encontrados;
}

export interface Censo {
  /** PRs que el DOCUMENTO nombra. Derivado del documento, no del árbol. */
  nombrados: number;
  /** El número más alto que nombra. También del documento. */
  ultimoPr: number | null;
  /** Commits directos a `main`, de antes del flujo por PR. Constante histórica. */
  directos: number;
  /** Fusionados, sin fila, y ya fuera de la gracia. Esto es lo que falla. */
  atrasados: Entrada[];
  /** Fusionados, sin fila, todavía dentro de la gracia. Sólo se informa. */
  recientes: Entrada[];
}

/** Días entre dos fechas `YYYY-MM-DD`, que es el formato en que aquí viajan. */
export function diasEntre(desde: string, hasta: string): number {
  return Math.round((Date.parse(hasta) - Date.parse(desde)) / 86_400_000);
}

/**
 * Quita de la punta lo que todavía NO ES HISTORIA.
 *
 * En CI el checkout es `refs/pull/N/merge`: GitHub fabrica un commit de fusión
 * cuyo asunto no declara ningún PR, y en local la punta son los commits de la
 * rama en la que se trabaja, que tampoco lo declaran. Sin quitarlos se cuentan
 * como «commits directos a `main`» y el censo sale con un 14 donde el árbol
 * tiene 13 — que fue exactamente lo que puso en rojo la primera ejecución de
 * esta compuerta en CI, con el documento correcto.
 *
 * Se corta sólo el PREFIJO de la punta: los trece directos de verdad están en
 * la RAÍZ de la historia, no en la punta, así que no los toca.
 */
export function soloHistoria(entradas: Entrada[]): Entrada[] {
  const primera = entradas.findIndex((e) => e.pr !== null);
  return primera < 0 ? [] : entradas.slice(primera);
}

/**
 * Reparte los PRs sin fila entre los que ya son deuda y los que aún no.
 *
 * Puro a propósito: la regla de gracia es lo único de este guardián que puede
 * dar un veredicto distinto según CUÁNDO se pregunte, así que se prueba con
 * fechas puestas a mano y no contra el árbol —que envejecería la prueba y la
 * volvería roja sola dentro de una semana.
 *
 * Sin `hoy` no hay con qué medir la gracia, y entonces TODOS son deuda: es la
 * misma regla de la casa, no se firma en verde lo que no se pudo mirar.
 */
export function clasificarAtraso(
  sinFila: Entrada[],
  hoy: string | null
): { atrasados: Entrada[]; recientes: Entrada[] } {
  if (hoy === null) return { atrasados: sinFila, recientes: [] };
  const atrasados = sinFila.filter((e) => diasEntre(e.fecha, hoy) > DIAS_DE_GRACIA);
  const recientes = sinFila.filter((e) => diasEntre(e.fecha, hoy) <= DIAS_DE_GRACIA);
  return { atrasados, recientes };
}

export function medir(md: string): Censo {
  const vertebral = columnaVertebral();
  const conPr = vertebral.filter((e) => e.pr !== null);
  const nombrados = prsNombrados(md);

  // «HOY» ES EL RELOJ, Y LA PRIMERA VERSIÓN SE EQUIVOCÓ AQUÍ.
  //
  // Medía la gracia contra la fecha del commit más reciente del ÁRBOL, buscando
  // un veredicto reproducible. El agujero lo encontró la revisión: si el PR sin
  // fila ES el commit más reciente, su antigüedad vale 0 — y sigue valiendo 0
  // dentro de seis meses sin actividad. La compuerta prometía fallar a los
  // siete días de fusionado y nunca fallaría para justo el que más importa, el
  // último.
  //
  // Con el reloj sí avanza. Lo que motivó la otra elección —que el bloque
  // publicado saliera igual en la rama y en el `refs/pull/N/merge` de CI— ya no
  // depende de esto: el bloque se deriva del DOCUMENTO y no del recorrido. Y la
  // asimetría sigue jugando a favor: el recorrido de una rama ve menos PRs que
  // el de CI, así que la compuerta es más indulgente en la rama, nunca al
  // revés. La reproducibilidad de las PRUEBAS se conserva porque quien decide
  // —`clasificarAtraso`— recibe la fecha, no la busca.
  const hoy = new Date().toISOString().slice(0, 10);

  const { atrasados, recientes } = clasificarAtraso(
    conPr.filter((e) => !nombrados.has(e.pr as number)),
    hoy
  );

  // EL BLOQUE PUBLICADO SE DERIVA DEL DOCUMENTO, NO DEL RECORRIDO.
  //
  // Y es una corrección con causa: una rama atrasada no tiene los PRs que
  // entraron a `develop` después de nacer ella — pero el `refs/pull/N/merge`
  // que CI construye sí, porque allí su primer padre es la punta. Un censo
  // que contara el recorrido daría un número en la rama y otro en CI, y
  // `--check` se pondría rojo por un bloque «desfasado» que estaba bien.
  //
  // Lo que sí depende del árbol —quién se atrasó y cuánto— vive en el veredicto
  // y no en el bloque, y sólo puede ser MÁS indulgente en la rama que en CI:
  // nunca al revés, así que no fabrica rojos.
  return {
    nombrados: nombrados.size,
    ultimoPr: nombrados.size > 0 ? Math.max(...nombrados) : null,
    directos: directCommits(vertebral),
    atrasados,
    recientes,
  };
}

export function render(c: Censo): string {
  const l: string[] = [INICIO];
  l.push('');
  l.push('**Censo, medido sobre el árbol** (`npm run historial:estado`):');
  l.push('');
  l.push(`- **${c.nombrados}** PRs registrados aquí.`);
  l.push(`- El más alto registrado es el **#${c.ultimoPr ?? '—'}**.`);
  l.push(
    `- **${c.directos}** commits directos a \`main\`, de antes del flujo por PR (la fila «—» del Sprint 1).`
  );
  l.push('');
  l.push(
    `CI lo verifica con \`--check\`, que falla cuando un PR lleva más de **${DIAS_DE_GRACIA} días** ` +
      'fusionado a `develop` sin aparecer aquí, también cuando mira `release` o `main`, donde el PR ' +
      'llega dentro de una fusión de promoción (ADR-0008). La gracia existe para que una fusión no ponga en rojo los demás ' +
      'PRs abiertos; el techo, para que el documento no pueda pudrirse.'
  );
  l.push('');
  l.push(FIN);
  return l.join('\n');
}

function main(argv: string[]): number {
  const md = fs.readFileSync(DOC, 'utf-8');
  let censo: Censo;
  try {
    censo = medir(md);
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    return 1;
  }
  const bloque = render(censo);

  const i = md.indexOf(INICIO);
  const j = md.indexOf(FIN);
  if (i < 0 || j < 0) {
    process.stderr.write(
      `El documento no tiene los marcadores ${INICIO} … ${FIN}. ` +
        'Insértalos donde deba ir el bloque generado.\n'
    );
    return 1;
  }
  const actual = md.slice(i, j + FIN.length);

  if (argv.includes('--check')) {
    // LA COMPLETITUD, ANTES QUE EL FORMATO.
    //
    // Un bloque regenerado no prueba nada si la tabla no nombra el PR: el censo
    // diría «16 registrados» y seguiría estando al día consigo mismo. Por eso
    // los atrasados fallan primero, y con nombre y apellido.
    if (censo.atrasados.length > 0) {
      process.stderr.write(
        `El historial no nombra ${censo.atrasados.length} PR(s) fusionados hace más de ` +
          `${DIAS_DE_GRACIA} días:\n` +
          censo.atrasados.map((e) => `  #${e.pr}  ${e.fecha}  ${e.commit}  ${e.asunto}`).join('\n') +
          '\n\nAñade su fila a docs/HISTORY.md —con sus tramos y su nota— y regenera el censo:\n' +
          '  npm run historial:estado\n'
      );
      return 1;
    }
    if (censo.recientes.length > 0) {
      // Dentro de la gracia: se dice en voz alta y NO se falla. Un aviso que
      // nadie ve es una deuda que nadie paga.
      process.stdout.write(
        `Aviso: ${censo.recientes.length} PR(s) fusionados sin fila todavía, dentro de los ` +
          `${DIAS_DE_GRACIA} días de gracia: ${censo.recientes.map((e) => `#${e.pr}`).join(', ')}\n`
      );
    }

    if (actual === bloque) {
      process.stdout.write('El historial de entrega está al día.\n');
      return 0;
    }
    process.stderr.write(
      'El censo del historial está desfasado respecto al árbol.\n' +
        'Regenéralo con:  npx tsx scripts/historial-estado.ts\n'
    );
    return 1;
  }

  fs.writeFileSync(DOC, md.slice(0, i) + bloque + md.slice(j + FIN.length));
  process.stdout.write(`Censo del historial regenerado en ${path.relative(RAIZ, DOC)}.\n`);
  return 0;
}

if (require.main === module) {
  exitWhenDrained(main(process.argv.slice(2)));
}
