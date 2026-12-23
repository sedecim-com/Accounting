import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import pg from 'pg';
import { config } from '../../config/index.js';
import { ValidationError } from '../../utils/errors.js';
import { collationOf, createDatabaseSortingAsCi } from '../../database/ci-collation.js';
import { vaultBackendName } from '../vault/index.js';
import { VaultKeyError, readKeyFile, type VaultKeyRefusal } from '../vault/key-file.js';

const ejecutar = promisify(execFile);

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

/**
 * The vault a restore needs to open the stored credentials, by name
 * (MNE-001-969): the one of the environment that took the backup.
 * SECURITY: the id of the key, which reveals nothing; never vault material.
 */
export interface VaultForRestore {
  /** VAULT_BACKEND in force; null when production names none. */
  backend: string | null;
  /** Id of the `local-file` key; null for any other backend, or when the key was refused. */
  keyId: string | null;
  /** Why the key file was refused. The books are backed up all the same. */
  keyRefused?: VaultKeyRefusal;
}

export interface Manifiesto {
  /** Versión del formato del manifiesto, para que un lector futuro sepa leerlo. */
  formato: 1;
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
    throw new ValidationError('No hay URL de base de datos configurada para respaldar.');
  }
  // Del entorno, no de config: config.database.url cae a un literal.
  const servida = process.env.DATABASE_URL;
  const base = (servida ? nombreDeBase(servida) : '') || nombreDeBase(credencial);
  if (!base) {
    throw new ValidationError(
      'Ninguna URL nombra una base que respaldar: DATABASE_URL dice QUÉ se vuelca y ' +
        'BACKUP_DATABASE_URL con qué privilegio, y ninguna de las dos trae nombre de base.'
    );
  }
  return urlConBase(credencial, base);
}

export interface Capacidad {
  puede: boolean;
  rol: string;
  motivo: string;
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
    if (!f) return { puede: false, rol: '(desconocido)', motivo: 'no se pudo leer el rol actual' };
    if (f.superusuario) return { puede: true, rol: f.rol, motivo: 'superusuario' };
    if (f.salta) return { puede: true, rol: f.rol, motivo: 'BYPASSRLS' };
    return {
      puede: false,
      rol: f.rol,
      motivo:
        `el rol "${f.rol}" está sujeto a las políticas de aislamiento (FORCE ROW LEVEL SECURITY), ` +
        'así que pg_dump fallaría a mitad del volcado — y un respaldo parcial es peor que ninguno, ' +
        'porque parece uno.\n' +
        'Apunta BACKUP_DATABASE_URL a un rol con BYPASSRLS (o superusuario): un respaldo tiene que ' +
        'ver todas las filas por definición. No se hereda del migrador a propósito.',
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
function porQueMurio(e: { stderr?: string; code?: string | number; signal?: string }): string {
  const dicho = e.stderr?.trim();
  if (dicho) return dicho;
  if (e.signal) return `terminó por la señal ${e.signal} sin alcanzar a explicarse`;
  return `terminó con código ${e.code ?? 'desconocido'} y sin decir nada por stderr`;
}

function urlConBase(url: string, base: string): string {
  const u = new URL(url);
  u.pathname = `/${base}`;
  return u.toString();
}

function vaultForRestore(): VaultForRestore {
  const backend = vaultBackendName();
  if (backend !== 'local-file') return { backend: backend || null, keyId: null };
  try {
    // A variable that is not set reads as a path that is not absolute.
    const key = readKeyFile({ keyFile: process.env.VAULT_KEY_FILE ?? '', dataDir: process.env.VAULT_DIR ?? '' });
    key.wipe();
    return { backend, keyId: key.keyId };
  } catch (err) {
    if (!(err instanceof VaultKeyError)) throw err;
    return { backend, keyId: null, keyRefused: err.reason };
  }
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
 * El volcado, en formato `custom` de Postgres: comprimido, restaurable con
 * pg_restore y —lo que importa— restaurable SELECTIVAMENTE, que es lo que
 * hace falta cuando lo que se perdió es una tabla y no la base entera.
 */
export async function crearRespaldo(opts: OpcionesRespaldo): Promise<ResultadoRespaldo> {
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

  try {
    const { base: aVolcar, env } = entornoDe(url);
    await ejecutar(
      'pg_dump',
      ['--format=custom', '--no-owner', '--no-privileges', '--file', archivo, '--dbname', aVolcar],
      { maxBuffer: 1024 * 1024 * 64, env }
    );
  } catch (err) {
    const e = err as { stderr?: string; code?: string; signal?: string; message: string };
    if (e.code === 'ENOENT') {
      throw new ValidationError(
        'pg_dump no está en el PATH: el respaldo lo hace la herramienta de Postgres, no este proceso. ' +
          'Instala el cliente de PostgreSQL (postgresql-client) y vuelve a intentarlo.'
      );
    }
    // El .dump a medias no se queda: un archivo truncado con nombre de respaldo
    // es justo la mentira que este módulo existe para no contar.
    fs.rmSync(archivo, { force: true });
    throw new ValidationError(`pg_dump falló: ${porQueMurio(e)}`);
  }

  const manifiesto: Manifiesto = {
    formato: 1,
    creado: new Date().toISOString(),
    alcance: { tipo: 'instalacion-completa', inquilinos },
    esquema,
    base,
    archivo: path.basename(archivo),
    bytes: fs.statSync(archivo).size,
    sha256: await sha256De(archivo),
    noIncluye: NO_INCLUYE,
    vault: vaultForRestore(),
  };
  const manifiestoEn = `${archivo}${SUFIJO_MANIFIESTO}`;
  fs.writeFileSync(manifiestoEn, JSON.stringify(manifiesto, null, 2) + '\n');
  return { archivo, manifiestoEn, manifiesto };
}

export interface Respaldo {
  archivo: string;
  manifiesto: Manifiesto | null;
  /** El manifiesto existe y su sha256 casa con el archivo de hoy. */
  integro: boolean | null;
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
    salida.push({ archivo, manifiesto, integro });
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
async function textOptionsOf(file: string): Promise<string> {
  // A file pg_restore cannot read is reported by the restore itself, below.
  const script = await ejecutar('pg_restore', ['--create', '--schema=mnemosine_none', '--file=-', file])
    .then((r) => r.stdout)
    .catch(() => '');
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
async function createDatabaseLikeSource(admin: pg.Client, name: string, file: string): Promise<TextOrder> {
  const source = await textOptionsOf(file);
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

export interface ResultadoVerificacion {
  archivo: string;
  /** El volcado se restauró de punta a punta en una base nueva. */
  restauro: boolean;
  /** sha256 del manifiesto contra el archivo de hoy. */
  integro: boolean | null;
  /** Hallazgos de los chequeos del mayor sobre lo restaurado, por entidad. */
  hallazgos: { entidad: string; check: string; severity: string; referencia: string; detalle: string }[];
  entidadesRevisadas: number;
  detalle: string;
}

/**
 * LA VERIFICACIÓN QUE IMPORTA: restaura de verdad y le corre los chequeos.
 *
 * Se restaura en una base efímera con nombre propio y se destruye siempre —
 * también si algo revienta a mitad. Nunca toca la base de origen.
 */
export async function verificarRespaldo(archivo: string): Promise<ResultadoVerificacion> {
  if (!fs.existsSync(archivo)) {
    throw new ValidationError(`No existe el respaldo: ${archivo}`);
  }
  const url = urlAdmin();
  const rutaManifiesto = `${archivo}${SUFIJO_MANIFIESTO}`;
  let integro: boolean | null = null;
  if (fs.existsSync(rutaManifiesto)) {
    const m = JSON.parse(fs.readFileSync(rutaManifiesto, 'utf-8')) as Manifiesto;
    integro = m.sha256 === (await sha256De(archivo));
  }

  const efimera = `mnemosine_verif_${crypto.randomBytes(4).toString('hex')}`;
  const raiz = new pg.Client({ connectionString: urlConBase(url, 'postgres') });
  await raiz.connect();
  let restauro = false;
  let detalle = '';
  const hallazgos: ResultadoVerificacion['hallazgos'] = [];
  let entidadesRevisadas = 0;

  try {
    await createDatabaseLikeSource(raiz, efimera, archivo);
    try {
      await ejecutar('pg_restore', ['--no-owner', '--no-privileges', '--dbname', efimera, archivo], {
        maxBuffer: 1024 * 1024 * 64,
        env: entornoDe(url).env,
      });
      restauro = true;
    } catch (err) {
      // pg_restore avisa por stderr de cosas benignas (roles ausentes) y sale
      // distinto de cero; lo que decide es si la base quedó utilizable, y eso
      // se comprueba consultándola, no leyendo su bitácora.
      const e = err as { stderr?: string; code?: string | number; signal?: string };
      detalle = porQueMurio(e).split('\n').slice(-3).join(' · ');
    }

    // ¿Quedó utilizable? Se le pregunta a la base, no al proceso.
    const restaurada = new pg.Client({ connectionString: urlConBase(url, efimera) });
    await restaurada.connect();
    try {
      const entidades = await restaurada.query<{ id: string; name: string }>(
        `SELECT id, name FROM legal_entities ORDER BY name`
      );
      restauro = true;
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
  } finally {
    await raiz
      .query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${efimera}'`)
      .catch(() => undefined);
    await raiz.query(`DROP DATABASE IF EXISTS ${efimera}`).catch(() => undefined);
    await raiz.end();
  }

  const resultado: ResultadoVerificacion = {
    archivo,
    restauro,
    integro,
    hallazgos,
    entidadesRevisadas,
    detalle:
      detalle ||
      (restauro
        ? `restaurado y revisado: ${entidadesRevisadas} entidad(es), ${hallazgos.length} hallazgo(s)`
        : 'no se pudo restaurar'),
  };

  // La verificación se anota EN el manifiesto: un respaldo verificado hace
  // meses y uno verificado hoy no valen lo mismo, y sin fecha no se
  // distinguen.
  if (fs.existsSync(rutaManifiesto)) {
    const m = JSON.parse(fs.readFileSync(rutaManifiesto, 'utf-8')) as Manifiesto;
    m.verificacion = {
      fecha: new Date().toISOString(),
      restauro,
      hallazgos: hallazgos.length,
      detalle: resultado.detalle,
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
  textOrder: TextOrder;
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
  destino: string
): Promise<ResultadoRestauracion> {
  if (!fs.existsSync(archivo)) throw new ValidationError(`No existe el respaldo: ${archivo}`);
  if (!/^[a-z_][a-z0-9_]*$/.test(destino)) {
    throw new ValidationError(
      `Nombre de base inválido: "${destino}". Sólo minúsculas, dígitos y guión bajo.`
    );
  }
  const url = urlAdmin();
  const raiz = new pg.Client({ connectionString: urlConBase(url, 'postgres') });
  await raiz.connect();
  let textOrder: TextOrder;
  let role: { name: string; bootstrap: boolean };
  try {
    const existe = await raiz.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [destino]);
    if (existe.rows.length > 0) {
      throw new ValidationError(
        `La base "${destino}" ya existe. La restauración crea una base NUEVA a propósito: ` +
          'sobrescribir una viva destruiría lo que se intenta salvar. Elige otro nombre.'
      );
    }
    const who = await raiz.query<{ name: string; bootstrap: boolean }>(
      `SELECT rolname AS name, oid = 10 AS bootstrap FROM pg_roles WHERE rolname = current_user`
    );
    role = who.rows[0];
    textOrder = await createDatabaseLikeSource(raiz, destino, archivo);
  } finally {
    await raiz.end();
  }
  let aviso = '';
  await ejecutar('pg_restore', ['--no-owner', '--no-privileges', '--dbname', destino, archivo], {
    maxBuffer: 1024 * 1024 * 64,
    env: entornoDe(url).env,
  }).catch((err: { stderr?: string; code?: string | number; signal?: string }) => {
    // pg_restore avisa de cosas benignas (roles ausentes) y sale distinto de
    // cero, así que su código NO decide. Se guarda para poder contarlo si
    // resulta que además falló de verdad.
    aviso = porQueMurio(err);
  });

  // LO QUE DECIDE ES LA BASE, NO EL PROCESO — y hasta que se preguntó, no se
  // preguntaba: el catch de arriba imprimía «Avisos» y la función devolvía
  // `creada: true` pasara lo que pasara. Un archivo que pg_restore rechaza
  // entero dejaba una base VACÍA y el CLI imprimía «✔ restaurado» con salida 0.
  // Dejó de ser teórico cuando `backup export` empezó a escribir un segundo
  // tipo de archivo en el mismo directorio y a publicarlo en la misma columna
  // de `backup list`: copiar el nombre de `list` y pegarlo en `restore` es el
  // gesto natural, y terminaba en un falso éxito.
  const restaurada = new pg.Client({ connectionString: urlConBase(url, destino) });
  await restaurada.connect();
  let tablas = 0;
  try {
    const r = await restaurada.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM information_schema.tables WHERE table_schema = 'public'`
    );
    tablas = Number(r.rows[0]?.n ?? 0);
  } finally {
    await restaurada.end();
  }

  if (tablas === 0) {
    // La base a medio nacer no se queda: con el nombre que el operador pidió,
    // se leería mañana como una restauración buena.
    const limpieza = new pg.Client({ connectionString: urlConBase(url, 'postgres') });
    await limpieza.connect();
    try {
      await limpieza.query(`DROP DATABASE IF EXISTS ${destino}`);
    } finally {
      await limpieza.end();
    }
    throw new ValidationError(
      `pg_restore no restauró nada: "${destino}" quedó sin una sola tabla, así que se eliminó. ` +
        (aviso ? `Lo que dijo pg_restore: ${aviso}. ` : '') +
        'Si el archivo es una exportación por inquilino (.ndjson), `backup restore` no la lee: ' +
        'es una exportación, no un respaldo, y su propio manifiesto lo declara con `restaurable: false`.'
    );
  }

  if (aviso) process.stderr.write(`Avisos de pg_restore: ${aviso}\n`);
  return {
    archivo,
    destino,
    creada: true,
    restoredAs: role.name,
    textOrder,
    nextSteps: restoreNextSteps(destino, role.name, role.bootstrap),
  };
}
