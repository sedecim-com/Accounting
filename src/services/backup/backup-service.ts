import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import pg from 'pg';
import { config } from '../../config/index.js';
import { ValidationError, textIn, type KeyedText } from '../../utils/errors.js';
import { collationOf, createDatabaseSortingAsCi } from '../../database/ci-collation.js';
import { readKeyToSeal, type ManifestEncryption, type VaultForRestore } from './backup-key.js';
import { PgArchive, dumpSealed, type Ended } from './pg-archive.js';
import {
  compareContents,
  contentsHeld,
  contentsOf,
  howItEnded,
  type ContentKind,
  type Contents,
  type Missing,
} from './restore-outcome.js';
import { SEALED_FILE_ALGORITHM, isSealed, unsealedRefusal } from './sealed-file.js';

// ============================================================
// RESPALDO Y RESTAURACIÓN (S3)
//
// POR QUÉ ES CONDICIÓN DE ENTREGA, y no una comodidad. Este sistema hizo su
// mayor no editable a propósito: desde la 041 un asiento posteado no admite
// UPDATE ni DELETE, y desde la 033 la bitácora sólo agrega. Esa
// inmutabilidad es lo que hace confiables los libros — y es exactamente lo
// que impide repararlos a mano cuando algo sale mal. La 041 llega a
// prescribir «bórrala entera y vuelve a migrar» como única salida ante un
// mayor inservible, es decir: la vía de recuperación que el propio esquema
// nombra ES la restauración. Hasta hoy no existía ni una línea sobre ella en
// todo el árbol.
//
// UN RESPALDO NO PROBADO NO ES UN RESPALDO. Por eso `verificar` no mira el
// archivo: lo RESTAURA en una base de usar y tirar y le corre los chequeos
// del mayor. Un volcado que no se puede restaurar no es un respaldo, es un
// archivo grande; y uno que restaura un mayor descuadrado es peor, porque
// promete lo que no tiene.
//
// LO QUE ESTE RESPALDO **NO** CUBRE, dicho aquí y en el manifiesto porque
// callarlo sería la clase de promesa que esta casa persigue: el material
// criptográfico vive FUERA de la base.
//
// That material is the vault (its folder and its key file, or the secrets
// manager) and ENCRYPTION_KEY. Without the vault a restored dump only has the
// reference of each stored credential; without ENCRYPTION_KEY the bank
// accounts and CLABEs are unreadable ciphertext. Backing them up is the
// operator's, so the manifest says it every time and names the vault backend
// and the key a restore needs (MNE-001-969).
//
// The backup file is sealed with the operator's key, BACKUP_KEY_FILE
// (MNE-001-653): sealed-file.ts documents the format, pg-archive.ts keeps
// pg_dump and pg_restore on pipes. Without the key no backup is written, and
// none that it sealed can be opened. A dump made before that still restores
// when the person says so (`--allow-unsealed`, decided by the owner on 23
// December 2026), and the result says it with `sealed: false`.
// ============================================================

/**
 * EL ALCANCE DEL VOLCADO, dicho por el propio artefacto.
 *
 * El manifiesto declaraba con cuidado lo que el archivo NO lleva y no decía
 * NADA de a quién pertenece lo que sí lleva. Un respaldo que no dice de quién
 * es no se puede custodiar: no se sabe a quién avisar si se pierde, ni bajo qué
 * acuerdo de tratamiento de datos vive, ni si puede salir de la máquina.
 *
 * Este volcado es de la INSTALACIÓN ENTERA —pg_dump no filtra filas— y por eso
 * lleva la cuenta de inquilinos: `inquilinos: 7` en la cabecera de un archivo
 * es la advertencia que ninguna prosa consigue, y es lo que distingue este
 * artefacto de una exportación por inquilino
 * (src/services/backup/exportacion-inquilino.ts).
 */
export interface AlcanceDelVolcado {
  tipo: 'instalacion-completa';
  /** Cuántos despachos van SIN REDACTAR dentro. */
  inquilinos: number;
}

export interface Manifiesto {
  /**
   * Versión del formato del manifiesto, para que un lector futuro sepa leerlo.
   * CONTRACT: 2 since MNE-001-653, where the file is sealed and `pg_restore`
   * does not read it by itself; 1 has no `encryption`.
   */
  formato: 1 | 2;
  /** Present in version 2. */
  encryption?: ManifestEncryption;
  creado: string;
  /** De quién es lo que el archivo lleva. Se escribe SIEMPRE. */
  alcance: AlcanceDelVolcado;
  /** La última migración aplicada: sin esto, restaurar es adivinar contra qué código. */
  esquema: { ultimaMigracion: string; migracionesAplicadas: number };
  base: string;
  archivo: string;
  bytes: number;
  /** SHA-256 del volcado: detecta corrupción silenciosa en el almacenamiento. */
  sha256: string;
  /**
   * How many objects the backup holds, for the restore to be compared with
   * (MNE-001-975). Absent in older manifests, and when the schema changed while
   * the dump ran: then the file's own table of contents answers.
   */
  contents?: Contents;
  /** Lo que el volcado NO lleva. Se escribe SIEMPRE. */
  noIncluye: string[];
  /** Absent in the manifests written before MNE-001-969. */
  vault?: VaultForRestore;
  verificacion?: {
    fecha: string;
    restauro: boolean;
    hallazgos: number;
    detalle: string;
  };
}

const NO_INCLUYE = [
  'ESTE VOLCADO NO ESTÁ ACOTADO A NINGÚN INQUILINO: lleva los datos SIN REDACTAR de todos los ' +
    'que haya en la instalación (ver `alcance.inquilinos`). Para el archivo de UN despacho, ' +
    '`mnemosine backup export --tenant <id>`.',
  'La bóveda: su carpeta cifrada (VAULT_DIR) y su archivo de llave (VAULT_KEY_FILE), o el gestor ' +
    'de secretos. Sin ella, las credenciales guardadas no se pueden usar tras restaurar; `vault` nombra ' +
    'el backend y la llave que hacen falta. Copia la carpeta con cada respaldo y guarda la llave aparte.',
  'ENCRYPTION_KEY del entorno: sin ella, los datos bancarios cifrados quedan ilegibles.',
  'The key that opens this file (BACKUP_KEY_FILE): `encryption.keyId` says which one. Without it this backup ' +
    'cannot be opened and there is no other way in; keep its copies off this machine and apart from the backups.',
  'Los archivos XML/PDF que vivan fuera de la base (rutas en cfdi_xml_url / pdf_url).',
  'El archivado continuo (WAL/PITR) del motor: esto es un volcado lógico puntual, ' +
    'no un punto de recuperación arbitrario.',
];

export const SUFIJO = '.dump';
export const SUFIJO_MANIFIESTO = '.manifiesto.json';

/**
 * QUIÉN PUEDE RESPALDAR, y por qué no es una pregunta de permisos ordinaria.
 *
 * Descubierto CONSTRUYENDO esto: `pg_dump` como `mnemosine_owner` FALLA a
 * mitad del volcado —
 *
 *   ERROR: query would be affected by row-level security policy for table
 *   "account_balances"
 *
 * — porque toda tabla acotada lleva FORCE ROW LEVEL SECURITY y el dueño
 * también queda sujeto. Es la MISMA clase que dejaba el DML de migración en
 * cero filas, ahora sobre la vía de recuperación: el endurecimiento que
 * protege los datos impedía respaldarlos.
 *
 * Un respaldo tiene que ver TODAS las filas por definición, así que lo toma un
 * rol con BYPASSRLS (o superusuario) — BACKUP_DATABASE_URL. No se hereda del
 * migrador a propósito: son dos privilegios distintos y mezclarlos daría al
 * corredor de migraciones la capacidad de leerlo todo, que es justo lo que
 * NOBYPASSRLS le quita.
 *
 * DE AHÍ SALE EL ROL, NO LA BASE. Esa variable responde a «con qué privilegio
 * se vuelca», nunca a «qué se vuelca»; lo que se vuelca es la base que sirve la
 * aplicación. Tomar también su nombre de base era un defecto con la peor forma
 * posible: apuntada a un rol de respaldo cuya URL nombra otra base —la suya por
 * defecto, `postgres`, la que sea— el volcado salía de la base EQUIVOCADA con
 * todas las señales de salud intactas: manifiesto escrito, sha256 correcto,
 * migraciones contadas, `verify` restaurando sin un error. Un archivo que se
 * comporta como respaldo y no lo es, que es justo la mentira que este módulo
 * existe para no contar.
 *
 * El nombre sale de DATABASE_URL y sólo de ella, LEÍDA DEL ENTORNO. No de
 * `config.database.url`, que nunca está vacía: cae a un literal que nombra
 * `accounting_core` —el POSTGRES_DB de docker/docker-compose.yml, o sea una
 * base que en una máquina de desarrollo EXISTE—, así que confiar en ella
 * reintroduciría el mismo volcado sano y equivocado por la puerta de al lado,
 * disparado ahora por una variable ausente en vez de por una presente. Y
 * `.env.example` trae `DATABASE_URL=` vacía, que es exactamente ese caso.
 *
 * Y sin DATABASE_URL en el entorno NO se falla cerrado: se cae al nombre que la
 * PROPIA credencial trae. Ahí no hay mentira que evitar —el operador nombró esa
 * base explícitamente y es la que recibe—, y negarse rompería una instalación
 * que hoy respalda bien. Lo que el defecto tenía de grave era volcar una base
 * que NADIE nombró; sólo se rechaza cuando ninguna de las dos nombra ninguna.
 */
function urlAdmin(): string {
  const credencial =
    process.env.BACKUP_DATABASE_URL ?? config.database.migrationUrl ?? config.database.url;
  if (!credencial) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.backup.no_url' });
  }
  // Del entorno, no de config: config.database.url cae a un literal.
  const servida = process.env.DATABASE_URL;
  const base = (servida ? nombreDeBase(servida) : '') || nombreDeBase(credencial);
  if (!base) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.backup.no_database_named' });
  }
  return urlConBase(credencial, base);
}

export interface Capacidad {
  puede: boolean;
  rol: string;
  /** `BYPASSRLS` as it is, or a key. */
  motivo: string | KeyedText;
}

/** ¿Este rol puede volcar la base ENTERA, o RLS le esconderá filas? */
export async function puedeRespaldar(url: string): Promise<Capacidad> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const r = await client.query<{ rol: string; superusuario: boolean; salta: boolean }>(
      `SELECT current_user AS rol, rolsuper AS superusuario, rolbypassrls AS salta
         FROM pg_roles WHERE rolname = current_user`
    );
    const f = r.rows[0];
    if (!f) return { puede: false, rol: '(desconocido)', motivo: { key: 'platform.backup.role.unreadable' } };
    if (f.superusuario) return { puede: true, rol: f.rol, motivo: { key: 'platform.backup.role.superuser' } };
    if (f.salta) return { puede: true, rol: f.rol, motivo: 'BYPASSRLS' };
    return {
      puede: false,
      rol: f.rol,
      motivo: { key: 'platform.backup.role.limited', params: { role: f.rol } },
    };
  } finally {
    await client.end();
  }
}

function nombreDeBase(url: string): string {
  return new URL(url).pathname.replace(/^\//, '');
}

/**
 * La conexión de respaldo NUNCA viaja en argv.
 *
 * Es la única credencial del sistema que no está sujeta a RLS —con ella se leen
 * todas las filas de todos los inquilinos sin fijar `app.current_tenant`—, y los
 * argumentos de un proceso los lee cualquier usuario del anfitrión con
 * `ps -eo args`: otro usuario del host, un proceso vecino del mismo contenedor,
 * un job que comparte runner. El entorno de un hijo no: en Linux
 * /proc/PID/environ es 0600 del dueño.
 *
 * Así que la base se nombra con `--dbname <nombre>` —un nombre no es un
 * secreto— y host, usuario y contraseña se pasan por el entorno del hijo, que
 * es lo que libpq lee cuando no se le da cadena de conexión.
 */
function entornoDe(url: string): { base: string; env: NodeJS.ProcessEnv } {
  const u = new URL(url);
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (u.hostname) env.PGHOST = decodeURIComponent(u.hostname);
  if (u.port) env.PGPORT = u.port;
  if (u.username) env.PGUSER = decodeURIComponent(u.username);
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  const sslmode = u.searchParams.get('sslmode');
  if (sslmode) env.PGSSLMODE = sslmode;
  return { base: nombreDeBase(url), env };
}

/**
 * Por qué murió un hijo, SIN contarlo con su `message`.
 *
 * Node pone en `e.message` de un execFile fallido la línea literal
 * `Command failed: <argv completo>`. Si el proceso muere por señal —OOM-killer,
 * `timeout` del job, evicción del contenedor— no alcanza a escribir en stderr,
 * el `stderr` queda vacío, y un `stderr || message` cae en esa línea y publica
 * la cadena de conexión entera al terminal y al log del job, donde se conserva.
 * Es el mismo motivo por el que existe `sanitizeDbError` en status-command.ts:
 * de un fallo se cuenta la causa, nunca el texto crudo.
 */
function porQueMurio(e: { stderr?: string; code?: string | number | null; signal?: string | null }): string | KeyedText {
  const dicho = e.stderr?.trim();
  if (dicho) return dicho;
  if (e.signal) return { key: 'platform.backup.ended.signal', params: { signal: e.signal } };
  return { key: 'platform.backup.ended.silent', params: { code: String(e.code ?? 'unknown') } };
}

function urlConBase(url: string, base: string): string {
  const u = new URL(url);
  u.pathname = `/${base}`;
  return u.toString();
}

async function sha256De(archivo: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(archivo);
    stream.on('data', (d) => hash.update(d));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Cuántos despachos van dentro. No es adorno: es el número que convierte
 * «respaldo» en «archivo con los datos sin redactar de siete clientes», que es
 * lo que este artefacto es de verdad y lo que decide cómo se custodia.
 */
async function contarInquilinos(url: string): Promise<number> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const r = await client.query<{ n: string }>('SELECT count(*)::text AS n FROM public.tenants');
    return Number(r.rows[0]?.n ?? 0);
  } finally {
    await client.end();
  }
}

async function estadoDelEsquema(url: string): Promise<Manifiesto['esquema']> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const r = await client.query<{ ultima: string | null; n: string }>(
      `SELECT max(filename) AS ultima, count(*)::text AS n FROM public.migrations`
    );
    return {
      ultimaMigracion: r.rows[0]?.ultima ?? '(ninguna)',
      migracionesAplicadas: Number(r.rows[0]?.n ?? 0),
    };
  } finally {
    await client.end();
  }
}

export interface OpcionesRespaldo {
  /** Directorio destino. Se crea si no existe. */
  destino: string;
  /** Sólo para pruebas: fija el nombre en vez de derivarlo del reloj. */
  nombre?: string;
}

export interface ResultadoRespaldo {
  archivo: string;
  manifiestoEn: string;
  manifiesto: Manifiesto;
}

/**
 * El volcado, en formato `custom` de Postgres: comprimido y restaurable con
 * pg_restore. It is sealed as pg_dump writes it, and its name appears only when
 * it is whole; `backup restore` opens it. What was lost may be one table and
 * not the whole database: it is copied from the restored one.
 */
export async function crearRespaldo(opts: OpcionesRespaldo): Promise<ResultadoRespaldo> {
  const { key, vault } = readKeyToSeal(opts.destino);
  try {
    const url = urlAdmin();
    const base = nombreDeBase(url);
    fs.mkdirSync(opts.destino, { recursive: true });

    const sello = opts.nombre ?? new Date().toISOString().replace(/[:.]/g, '-');
    const archivo = path.join(opts.destino, `${base}-${sello}${SUFIJO}`);

    // Se comprueba ANTES de escribir un archivo: un volcado a medias con
    // nombre de respaldo es exactamente la mentira que este comando no puede
    // permitirse.
    const capacidad = await puedeRespaldar(url);
    if (!capacidad.puede) throw new ValidationError(capacidad.motivo);

    const esquema = await estadoDelEsquema(url);
    const inquilinos = await contarInquilinos(url);
    const contents = await contentsOf(url);

    const { base: aVolcar, env } = entornoDe(url);
    const written = await dumpSealed(
      ['--format=custom', '--no-owner', '--no-privileges', '--dbname', aVolcar],
      env,
      {
        target: archivo,
        key,
        refusal: (e) =>
          new ValidationError(
            e.code === 'ENOENT'
              ? { key: 'error.VALIDATION_ERROR.backup.pg_dump_missing' }
              : {
                  key: 'error.VALIDATION_ERROR.backup.pg_dump_failed',
                  lists: { reason: { join: '', items: [porQueMurio(e)] } },
                }
          ),
      }
    );

    // pg_dump reads its own snapshot, so these numbers are only its own if the
    // schema was the same before and after.
    const after = await contentsOf(url).catch(() => null);
    const unchanged = JSON.stringify(after) === JSON.stringify(contents);

    const manifiesto: Manifiesto = {
      formato: 2,
      encryption: { algorithm: SEALED_FILE_ALGORITHM, keyId: key.keyId },
      creado: new Date().toISOString(),
      alcance: { tipo: 'instalacion-completa', inquilinos },
      esquema,
      base,
      archivo: path.basename(archivo),
      bytes: written.bytes,
      sha256: written.sha256,
      ...(unchanged ? { contents } : {}),
      noIncluye: NO_INCLUYE,
      vault,
    };
    const manifiestoEn = `${archivo}${SUFIJO_MANIFIESTO}`;
    try {
      fs.writeFileSync(manifiestoEn, JSON.stringify(manifiesto, null, 2) + '\n', { mode: 0o600 });
    } catch (err) {
      // The command failed, so neither file stays to be taken for a backup.
      fs.rmSync(manifiestoEn, { force: true });
      fs.rmSync(archivo, { force: true });
      throw err;
    }
    return { archivo, manifiestoEn, manifiesto };
  } finally {
    key.wipe();
  }
}

export interface Respaldo {
  archivo: string;
  manifiesto: Manifiesto | null;
  /** El manifiesto existe y su sha256 casa con el archivo de hoy. */
  integro: boolean | null;
  /** Whether the file is sealed, read from the file and not from its manifest; null when it cannot be read. */
  sealed: boolean | null;
}

/** The manifest beside a backup; null without one that can be read. */
function readManifest(file: string): Partial<Manifiesto> | null {
  try {
    return JSON.parse(fs.readFileSync(`${file}${SUFIJO_MANIFIESTO}`, 'utf-8')) as Partial<Manifiesto> | null;
  } catch {
    // A backup that lost its manifest still restores: the file says what it is.
    return null;
  }
}

export interface RestoreOptions {
  /** The person knows where a file with no seal comes from, and wants it restored. */
  allowUnsealed?: boolean;
}

/**
 * Opens a backup for pg_restore, held to what its manifest says of it. The
 * caller closes it. A file with no seal is refused here, before a database
 * exists, unless the person allowed it; one in the place of a sealed one, always.
 */
async function openArchive(file: string, { allowUnsealed = false }: RestoreOptions): Promise<PgArchive> {
  const archive = await PgArchive.open(file, readManifest(file)?.encryption !== undefined);
  if (archive.sealed || allowUnsealed) return archive;
  await archive.close();
  throw unsealedRefusal(file);
}

export async function listarRespaldos(directorio: string): Promise<Respaldo[]> {
  if (!fs.existsSync(directorio)) return [];
  const salida: Respaldo[] = [];
  for (const nombre of fs.readdirSync(directorio).sort().reverse()) {
    if (!nombre.endsWith(SUFIJO)) continue;
    const archivo = path.join(directorio, nombre);
    const rutaManifiesto = `${archivo}${SUFIJO_MANIFIESTO}`;
    let manifiesto: Manifiesto | null = null;
    let integro: boolean | null = null;
    if (fs.existsSync(rutaManifiesto)) {
      try {
        manifiesto = JSON.parse(fs.readFileSync(rutaManifiesto, 'utf-8')) as Manifiesto;
        integro = manifiesto.sha256 === (await sha256De(archivo));
      } catch {
        manifiesto = null;
      }
    }
    salida.push({ archivo, manifiesto, integro, sealed: await isSealed(archivo) });
  }
  return salida;
}

/** The options of CREATE DATABASE that decide how text is stored and sorted. */
const TEXT_OPTION =
  /\b(?:ENCODING|LOCALE_PROVIDER|LOCALE|LC_COLLATE|LC_CTYPE|ICU_LOCALE|ICU_RULES|BUILTIN_LOCALE) = (?:'(?:[^']|'')*'|\w+)/g;

/**
 * The encoding and collation of the database a dump came from, as options of
 * CREATE DATABASE; '' when the file does not say.
 *
 * THE DUMP ITSELF SAYS IT. pg_dump always writes in the archive the CREATE
 * DATABASE of its source, and pg_restore prints it with --create. So it is also
 * known for a backup older than this code, or one that lost its manifest, and
 * the source, which may be gone, is not asked. The schema named here does not
 * exist: that leaves the script with the database entry alone. The options are
 * picked one by one, not the whole statement, because it names the source.
 */
async function textOptionsOf(archive: PgArchive): Promise<string> {
  // A file pg_restore cannot read is reported by the restore itself, below.
  const listed = await archive.restore(['--create', '--schema=mnemosine_none', '--file=-'], process.env);
  const script = listed.code === 0 ? listed.stdout : '';
  const statement = /^CREATE DATABASE .* WITH TEMPLATE = template0 (.*);$/m.exec(script)?.[1] ?? '';
  return (statement.match(TEXT_OPTION) ?? []).join(' ');
}

export interface TextOrder {
  /** Whether the new database has the encoding and collation of the dump's source. */
  fromDump: boolean;
  /** Those of the source, as options of CREATE DATABASE; '' when the dump does not say. */
  source: string;
  /** What this server answered when it could not create a database like that. */
  refusal: string | null;
  /** The collation the new database has. */
  collation: string;
}

/**
 * Creates `name` with the encoding and collation of the dump's source. A
 * server without that collation still gets the database, with the text order a
 * deployment declares (MNE-001-786) or the closest it has: a list in another
 * order is better than no recovery, and the caller says so.
 */
async function createDatabaseLikeSource(admin: pg.Client, name: string, archive: PgArchive): Promise<TextOrder> {
  const source = await textOptionsOf(archive);
  let refusal: string | null = null;
  if (source) {
    try {
      // template0, because a copy of template1 must keep template1's collation.
      await admin.query(`CREATE DATABASE ${name} TEMPLATE template0 ${source}`);
    } catch (err) {
      // An error of another kind (no CREATEDB) comes back from the statement below.
      refusal = (err as Error).message;
    }
    if (refusal === null) {
      return { fromDump: true, source, refusal, collation: (await collationOf(admin, name)).name };
    }
  }
  const born = await createDatabaseSortingAsCi(admin, name, `CREATE DATABASE ${name}`);
  return { fromDump: false, source, refusal, collation: born.name };
}

/**
 * Restores the archive into `database`, which is new, and says how that ended
 * and what is missing. Both commands judge a restore with this and nothing else.
 */
async function restoreInto(archive: PgArchive, url: string, database: string): Promise<{
  ended: Ended;
  outcome: ReturnType<typeof howItEnded>;
  missing: Missing[];
  notCompared: ContentKind[];
}> {
  const ended = await archive.restore(['--no-owner', '--no-privileges', '--dbname', database], entornoDe(url).env);
  const outcome = howItEnded(ended);
  // What stopped half-way is not compared: it already failed.
  if (outcome.outcome === 'cut-short') return { ended, outcome, missing: [], notCompared: [] };
  const held = await contentsHeld(archive, readManifest(archive.file)?.contents);
  return { ended, outcome, ...compareContents(held, await contentsOf(urlConBase(url, database))) };
}

/**
 * The last lines of what pg_restore said, and the signal that ended it: with a
 * harmless warning on stderr, the words alone would hide why it stopped.
 */
function lastWords(ended: Ended): string | KeyedText {
  const why = porQueMurio(ended);
  if (typeof why !== 'string') return why;
  const said = why.split('\n').slice(-3).join(' · ');
  return ended.signal ? { key: 'platform.backup.ended.signal_said', params: { signal: ended.signal, said } } : said;
}

/** What a restore that is not whole left out, in one sentence. */
function notWhole(missing: Missing[], errors: string[]): KeyedText {
  return {
    key: 'platform.backup.restore.incomplete',
    params: { counted: missing.length > 0 ? 'yes' : 'no', said: errors.length > 0 ? 'yes' : 'no' },
    lists: {
      missing: {
        join: ', ',
        items: missing.map((m) => ({
          key: `platform.backup.restore.missing.${m.kind}`,
          params: { restored: m.restored, expected: m.expected },
        })),
      },
      errors: { join: ' · ', items: errors.slice(0, 3) },
    },
  };
}

export interface ResultadoVerificacion {
  archivo: string;
  /** El volcado se restauró de punta a punta en una base nueva, y con todo lo que el respaldo dice llevar. */
  restauro: boolean;
  /** Objects the backup holds and the restored database does not have. */
  missing: Missing[];
  /** What neither the manifest nor the file says how many it holds, so nobody compared it. */
  notCompared: ContentKind[];
  /** sha256 del manifiesto contra el archivo de hoy. */
  integro: boolean | null;
  /** Hallazgos de los chequeos del mayor sobre lo restaurado, por entidad. */
  hallazgos: { entidad: string; check: string; severity: string; referencia: string; detalle: KeyedText }[];
  entidadesRevisadas: number;
  /** The words of pg_restore as they are, or a key. */
  detalle: string | KeyedText;
  /** Whether the file is sealed with the operator's key; the command says it when it is not. */
  sealed: boolean;
}

/**
 * LA VERIFICACIÓN QUE IMPORTA: restaura de verdad y le corre los chequeos.
 *
 * Se restaura en una base efímera con nombre propio y se destruye siempre —
 * también si algo revienta a mitad. Nunca toca la base de origen.
 */
export async function verificarRespaldo(archivo: string, options: RestoreOptions = {}): Promise<ResultadoVerificacion> {
  if (!fs.existsSync(archivo)) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.backup.not_found', params: { file: archivo } });
  }
  // It does not open without its key, or altered: that is said before a database exists.
  const archive = await openArchive(archivo, options);
  try {
    return await verifyArchive(archive);
  } finally {
    await archive.close();
  }
}

async function verifyArchive(archive: PgArchive): Promise<ResultadoVerificacion> {
  const url = urlAdmin();
  const rutaManifiesto = `${archive.file}${SUFIJO_MANIFIESTO}`;
  let integro: boolean | null = null;
  if (fs.existsSync(rutaManifiesto)) {
    const m = JSON.parse(fs.readFileSync(rutaManifiesto, 'utf-8')) as Manifiesto;
    integro = m.sha256 === (await sha256De(archive.file));
  }

  const efimera = `mnemosine_verif_${crypto.randomBytes(4).toString('hex')}`;
  const raiz = new pg.Client({ connectionString: urlConBase(url, 'postgres') });
  await raiz.connect();
  /** Why it did not restore; null when it did. */
  let failure: string | KeyedText | null = null;
  /** What pg_restore said of a restore that is good. */
  let notice: string | KeyedText | null = null;
  let saidByPgRestore = false;
  let missing: Missing[] = [];
  let notCompared: ContentKind[] = [];
  const hallazgos: ResultadoVerificacion['hallazgos'] = [];
  let entidadesRevisadas = 0;

  try {
    await createDatabaseLikeSource(raiz, efimera, archive);
    const restore = await restoreInto(archive, url, efimera);
    ({ missing, notCompared } = restore);
    const { outcome, ended } = restore;
    saidByPgRestore = ended.code !== 0;
    if (outcome.outcome === 'cut-short') {
      failure = lastWords(ended);
    } else if (outcome.outcome === 'with-errors' || missing.length > 0) {
      failure = notWhole(missing, outcome.outcome === 'with-errors' ? outcome.errors : []);
    } else if (ended.code !== 0) {
      notice = lastWords(ended);
    }

    // The ledger is only checked in a database that has it whole.
    if (failure === null) {
      const restaurada = new pg.Client({ connectionString: urlConBase(url, efimera) });
      await restaurada.connect();
      try {
        const entidades = await restaurada.query<{ id: string; name: string }>(
          `SELECT id, name FROM legal_entities ORDER BY name`
        );
        entidadesRevisadas = entidades.rows.length;

        // Los chequeos del mayor corren contra LA BASE RESTAURADA: se apunta el
        // pool de la aplicación a ella durante la comprobación. Es el único
        // modo de que «el respaldo sirve» signifique lo que dice.
        const anterior = process.env.DATABASE_URL;
        process.env.DATABASE_URL = urlConBase(url, efimera);
        try {
          const { cerrarPoolPorRespaldo, runLedgerChecksEn } = await import('./ledger-en-base.js');
          for (const e of entidades.rows) {
            const encontrados = await runLedgerChecksEn(urlConBase(url, efimera), e.id);
            for (const f of encontrados) {
              hallazgos.push({
                entidad: e.name, check: f.check, severity: f.severity,
                referencia: f.referencia, detalle: f.detalle,
              });
            }
          }
          await cerrarPoolPorRespaldo();
        } finally {
          if (anterior === undefined) delete process.env.DATABASE_URL;
          else process.env.DATABASE_URL = anterior;
        }
      } finally {
        await restaurada.end();
      }
    }
  } finally {
    await raiz
      .query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${efimera}'`)
      .catch(() => undefined);
    await raiz.query(`DROP DATABASE IF EXISTS ${efimera}`).catch(() => undefined);
    await raiz.end();
  }

  const resultado: ResultadoVerificacion = {
    archivo: archive.file,
    restauro: failure === null,
    missing,
    notCompared,
    integro,
    hallazgos,
    entidadesRevisadas,
    sealed: archive.sealed,
    detalle: failure ?? notice ?? {
      key: 'platform.backup.verify.reviewed',
      params: { entities: entidadesRevisadas, findings: hallazgos.length },
    },
  };

  // La verificación se anota EN el manifiesto: un respaldo verificado hace
  // meses y uno verificado hoy no valen lo mismo, y sin fecha no se
  // distinguen.
  if (fs.existsSync(rutaManifiesto)) {
    const m = JSON.parse(fs.readFileSync(rutaManifiesto, 'utf-8')) as Manifiesto;
    m.verificacion = {
      fecha: new Date().toISOString(),
      restauro: resultado.restauro,
      hallazgos: hallazgos.length,
      // The manifest keeps the outcome and its counts; what pg_restore printed
      // goes to the operator. It is stored, so it keeps the language it has
      // always had, Spanish, whoever verifies.
      detalle: saidByPgRestore
        ? 'pg_restore printed messages: run backup verify --restore to read them'
        : textIn(resultado.detalle, 'es'),
    };
    fs.writeFileSync(rutaManifiesto, JSON.stringify(m, null, 2) + '\n');
  }
  return resultado;
}

export interface ResultadoRestauracion {
  archivo: string;
  destino: string;
  creada: boolean;
  /** The role that restored, and so owns everything in the new database. */
  restoredAs: string;
  /** Whether the file is sealed with the operator's key; the command says it when it is not. */
  sealed: boolean;
  textOrder: TextOrder;
  /** What neither the manifest nor the file says how many it holds, so nobody compared it. */
  notCompared: ContentKind[];
  /** What pg_restore said although the restore is good; null when it said nothing. */
  notice: string | KeyedText | null;
  /** What is left before the program can use the database, in this order. */
  nextSteps: RestoreStep[];
}

export interface RestoreStep {
  step: 'roles' | 'owner' | 'env' | 'isolation' | 'doctor' | 'restore-as-backup-role';
  /** The command to run, or null when the step is not a command. */
  run: string | null;
  /** For `env`: the variables that must name the new database. */
  variables?: string[];
}

/**
 * What a restore cannot do by itself (MNE-001-1218). The backup role is neither
 * a superuser nor a member of mnemosine_owner, on purpose, so it cannot give
 * away what it creates: the PostgreSQL administrator does it, with these
 * commands.
 *
 * - `roles` goes first because on a new server it is what creates
 *   mnemosine_owner. The passwords reach psql through a pipe, never in argv, and
 *   `:?` stops the command when one is missing: the script SETS both, so an
 *   empty one would cut off the installation that is running.
 * - `owner` is REASSIGN and not only that script, which does not move types. It
 *   also moves the database, given back to the administrator, and the dump
 *   carries no permissions, so it withdraws again the one that migration 031
 *   withdraws from PUBLIC.
 * - `isolation` is the last step of `npm run migrate`, even with nothing pending.
 */
export function restoreNextSteps(database: string, role: string, bootstrap: boolean): RestoreStep[] {
  // PostgreSQL refuses REASSIGN OWNED BY the superuser the cluster was born with.
  if (bootstrap) return [{ step: 'restore-as-backup-role', run: null }];
  const owner = /^[a-z_][a-z0-9_]*$/.test(role) ? role : pg.escapeIdentifier(role);
  return [
    {
      step: 'roles',
      run:
        `{ printf '\\\\set app_pw %s\\n\\\\set owner_pw %s\\n' "\${APP_PW:?}" "\${OWNER_PW:?}"; ` +
        `cat scripts/provision-roles.sql; } | psql -X -d ${database}`,
    },
    {
      step: 'owner',
      run:
        `psql -X -d ${database} -v ON_ERROR_STOP=1 -c 'REASSIGN OWNED BY ${owner} TO mnemosine_owner' ` +
        `-c 'ALTER DATABASE ${database} OWNER TO CURRENT_USER' ` +
        `-c 'REVOKE ALL ON FUNCTION refresh_reporting_views(TEXT[], BOOLEAN) FROM PUBLIC'`,
    },
    { step: 'env', run: null, variables: ['DATABASE_URL', 'MIGRATION_DATABASE_URL'] },
    { step: 'isolation', run: 'npm run migrate' },
    { step: 'doctor', run: 'mnemosine doctor' },
  ];
}

/**
 * Restaura EN UNA BASE NUEVA, siempre. Nunca sobre una existente.
 *
 * Sobrescribir una base viva es la clase de acto que no se puede deshacer y
 * que, mal ejecutado, destruye justo lo que se quería salvar. Aquí se
 * restaura al lado, y el cambio de destino —apuntar la aplicación a la base
 * nueva— es un acto deliberado del operador, con la base vieja todavía
 * intacta por si la restauración no era lo que creía.
 *
 * What it leaves is not ready to use yet: `nextSteps` says what is left.
 */
export async function restaurarRespaldo(
  archivo: string,
  destino: string,
  options: RestoreOptions = {}
): Promise<ResultadoRestauracion> {
  if (!fs.existsSync(archivo)) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.backup.not_found', params: { file: archivo } });
  }
  if (!/^[a-z_][a-z0-9_]*$/.test(destino)) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.backup.database_name_invalid', params: { database: destino } });
  }
  const archive = await openArchive(archivo, options);
  try {
    return await restoreArchive(archive, destino);
  } finally {
    await archive.close();
  }
}

async function restoreArchive(archive: PgArchive, database: string): Promise<ResultadoRestauracion> {
  const url = urlAdmin();
  const raiz = new pg.Client({ connectionString: urlConBase(url, 'postgres') });
  await raiz.connect();
  let textOrder: TextOrder;
  let role: { name: string; bootstrap: boolean };
  try {
    const existe = await raiz.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [database]);
    if (existe.rows.length > 0) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.backup.database_exists', params: { database } });
    }
    const who = await raiz.query<{ name: string; bootstrap: boolean }>(
      `SELECT rolname AS name, oid = 10 AS bootstrap FROM pg_roles WHERE rolname = current_user`
    );
    role = who.rows[0];
    textOrder = await createDatabaseLikeSource(raiz, database, archive);
  } finally {
    await raiz.end();
  }
  // La base a medio nacer no se queda: con el nombre que el operador pidió,
  // se leería mañana como una restauración buena.
  const discard = async (): Promise<void> => {
    const limpieza = new pg.Client({ connectionString: urlConBase(url, 'postgres') });
    await limpieza.connect();
    try {
      // FORCE, because the server may not know yet that a killed pg_restore left.
      await limpieza.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    } finally {
      await limpieza.end();
    }
  };

  let restore: Awaited<ReturnType<typeof restoreInto>>;
  try {
    restore = await restoreInto(archive, url, database);
  } catch (err) {
    // The file stopped being readable half-way: what is in the database is a part.
    await discard();
    throw err;
  }
  const { ended, outcome, missing, notCompared } = restore;
  const notice = ended.code === 0 ? null : porQueMurio(ended);

  // Un archivo que pg_restore rechaza entero deja una base VACÍA. Se dice
  // aparte, porque lo habitual es haberle dado una exportación: `backup export`
  // la escribe en el mismo directorio y `backup list` la publica en la misma
  // columna.
  const { tables } = await contentsOf(urlConBase(url, database));
  if (tables === 0) {
    await discard();
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.backup.nothing_restored',
      params: { database, said: notice === null ? 'no' : 'yes' },
      lists: { reason: { join: '', items: notice === null ? [] : [notice] } },
    });
  }
  if (outcome.outcome === 'cut-short') {
    await discard();
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.backup.restore_cut_short',
      params: { database },
      lists: { reason: { join: '', items: [lastWords(ended)] } },
    });
  }
  if (outcome.outcome === 'with-errors' || missing.length > 0) {
    // This one is kept: pg_restore reached the end, trying again gives the same,
    // and what did come out may be the only copy that can be read. The error
    // names it, so that nobody takes it for a good one.
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.backup.restore_not_whole',
      params: { database },
      lists: {
        reason: { join: '', items: [notWhole(missing, outcome.outcome === 'with-errors' ? outcome.errors : [])] },
      },
    });
  }

  return {
    archivo: archive.file,
    destino: database,
    creada: true,
    restoredAs: role.name,
    sealed: archive.sealed,
    textOrder,
    notCompared,
    notice,
    nextSteps: restoreNextSteps(database, role.name, role.bootstrap),
  };
}
