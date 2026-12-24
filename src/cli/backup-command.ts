import * as readline from 'node:readline/promises';
import * as path from 'node:path';
import type { Command } from 'commander';
import {
  crearRespaldo,
  listarRespaldos,
  verificarRespaldo,
  restaurarRespaldo,
  type ResultadoRestauracion,
} from '../services/backup/backup-service.js';
import {
  exportarInquilino,
  listarExportaciones,
  type Alcance,
  type ResultadoExportacion,
} from '../services/backup/exportacion-inquilino.js';
import { isSealed, unsealedRefusal } from '../services/backup/sealed-file.js';
import { decryptExport } from '../services/backup/decrypt-export.js';
import { enterTenant, currentTenant } from '../database/connection.js';
import { resolveEntity } from '../ai/context.js';
import type { Palette } from './palette.js';
import {
  argumentByKey,
  declareRisk,
  describeCommand,
  gateMutation,
  optionByKey,
  render,
  withOutput,
  withSelection,
  withContext,
  globalsOf,
  usageError,
  abortedByUser,
  exitCodeFor,
  checkExitCode,
} from './kernel/index.js';
import { confirmarConReintento, noEntendi, yesNoPrompt } from './kernel/confirmacion.js';
import { getLanguage, t, type MessageParams, type TranslationKey } from '../i18n/index.js';
import { textIn } from '../utils/errors.js';

// ============================================================
// mnemosine backup · respaldo
//
// POR QUÉ ESTE COMANDO ES CONDICIÓN DE ENTREGA. El mayor de este sistema es
// inmutable a propósito: un asiento posteado no admite UPDATE ni DELETE
// (041), la bitácora sólo agrega (033). Esa inmutabilidad es lo que hace
// confiables los libros — y es exactamente lo que impide repararlos a mano.
// La 041 llega a prescribir «bórrala entera y vuelve a migrar» como única
// salida ante un mayor inservible: la vía de recuperación que el esquema
// nombra ES la restauración, y hasta S3 no existía ni una línea sobre ella.
//
// UN RESPALDO NO PROBADO NO ES UN RESPALDO. `verify` hace lo barato por
// omisión —hash contra manifiesto, versión de esquema— y lo dice cuando eso
// es todo lo que hizo. Con `--restore` ENSAYA la restauración en una base de
// usar y tirar y le corre los chequeos del mayor. Sólo eso demuestra algo.
//
// DOS ARTEFACTOS, DOS NOMBRES. `create` vuelca la INSTALACIÓN entera con
// pg_dump: es restaurable y es la vía ante desastre, y por eso su manifiesto
// dice ahora cuántos inquilinos SIN REDACTAR lleva dentro. `export` saca UN
// inquilino (o una de sus entidades) leyendo por RLS: está acotado y es
// consistente, pero NO se puede volver a meter, así que no se llama respaldo
// en ninguna de las tres superficies —CLI, manifiesto y catálogo—.
//
// The files of `create` and `export` are sealed with the operator's key,
// BACKUP_KEY_FILE (MNE-001-653, MNE-001-654): `verify --restore` and `restore`
// open a backup with the same one, and `decrypt` an export. A dump made before
// that still restores with `--allow-unsealed`, and a warning comes first.
//
// `verify` is IA ✗ as a whole (MNE-001-975): with `--restore` it creates and
// fills a database, and what the agent may run cannot depend on an option
// (kernel/risk.ts). `list` tells it whether each file still matches its hash.
//
// `create`, `export` y `decrypt` son IA ✗ por la regla (f) del catálogo: los
// tres materializan datos sin redactar. `restore` es irreversible y crea una base
// NUEVA siempre — restaurar encima de una viva destruiría justo lo que se
// intenta salvar.
// ============================================================

export interface BackupCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  confirm?: (question: string) => Promise<boolean>;
}

interface CommonOpts {
  tenant?: string;
  entity?: string;
  target?: string;
  json?: boolean;
  quiet?: boolean;
  format?: string;
  fields?: string | boolean;
  output?: string;
  limit?: number;
  strict?: boolean;
  status?: string[];
  all?: boolean;
  offset?: number;
  restore?: boolean;
  yes?: boolean;
  dryRun?: boolean;
  reason?: string;
  idempotencyKey?: string;
  allowUnsealed?: boolean;
}

const DESTINO_OMISION = './respaldos';

/** How each kind of object a backup holds is called. */
const CONTENTS = {
  tables: 'platform.backup.contents.tables',
  policies: 'platform.backup.contents.policies',
  keys: 'platform.backup.contents.keys',
  checks: 'platform.backup.contents.checks',
  triggers: 'platform.backup.contents.triggers',
} as const satisfies Record<ResultadoRestauracion['notCompared'][number], TranslationKey>;

const megabytes = (bytes: number): string => (bytes / 1024 / 1024).toFixed(1);

/**
 * What `backup export` prints, built apart from the action (MNE-001-223) so
 * that it can be read without a database: the summary of the file on stdout,
 * and on stderr what the file is not and what it carries.
 */
export function exportReport(r: ResultadoExportacion, p: Palette): { out: string; err: string } {
  const m = r.manifiesto;
  const owner =
    r.owner.entity === undefined
      ? r.owner.tenant
      : t('platform.backup.export.entity_of', { entity: r.owner.entity, tenant: r.owner.tenant });
  const out =
    `${p.green('✔')} ${p.bold(path.basename(r.archivo))} ` +
    p.dim(
      `${t('platform.backup.export.size', { mb: megabytes(m.bytes), rows: m.totalFilas, tables: m.tablas.length })}\n`
    ) +
    p.dim(`  ${t('platform.backup.export.scope_line', { scope: m.alcance.tipo, owner })}\n`) +
    p.dim(`  ${t('platform.backup.export.read_as', { role: m.leidoComo.rol })}\n`) +
    p.dim(`  ${t('platform.backup.manifest_line', { file: path.basename(r.manifiestoEn) })}\n`);
  const err =
    (m.encryption ? p.yellow(`  ${t('platform.backup.export.sealed', { id: m.encryption.keyId })}\n`) : '') +
    p.yellow(`  ${t('platform.backup.export.not_a_backup')}\n`) +
    p.dim(`  ${t('platform.backup.export.disaster_hint')}\n`) +
    (m.fueraDeAlcance.length > 0
      ? p.dim(`  ${t('platform.backup.export.out_of_scope', { count: m.fueraDeAlcance.length })}\n`)
      : '') +
    p.dim(`  ${t('platform.backup.export.unredacted')}\n`);
  return { out, err };
}

/**
 * What `backup restore` prints (MNE-001-1218): where it restored, with which
 * text order, and what is left before the program can use that database. A
 * command goes alone on its line, to be copied whole.
 */
export function restoreReport(r: ResultadoRestauracion, p: Palette): string {
  const database = r.destino;
  const { fromDump, source, refusal, collation } = r.textOrder;
  const order = fromDump
    ? p.dim(`  ${t('platform.backup.restore.text_order_kept', { order: source })}\n`)
    : p.yellow(
        `  ${
          refusal === null
            ? t('platform.backup.restore.text_order_unknown', { collation })
            : t('platform.backup.restore.text_order_refused', { order: source, collation, reason: refusal })
        }\n`
      );
  const text = {
    roles: () => t('platform.backup.restore.step_roles'),
    owner: () => t('platform.backup.restore.step_owner', { role: r.restoredAs }),
    env: (variables: string[]) => t('platform.backup.restore.step_env', { database, variables: variables.join(', ') }),
    isolation: () => t('platform.backup.restore.step_isolation'),
    doctor: () => t('platform.backup.restore.step_doctor'),
    'restore-as-backup-role': () =>
      t('platform.backup.restore.step_backup_role', { database, role: r.restoredAs }),
  };
  const steps = r.nextSteps.map(
    (s, i) =>
      `  ${i + 1}. ${text[s.step](s.variables ?? [])}\n` + (s.run === null ? '' : `${p.bold(s.run)}\n`)
  );
  return (
    `${p.green('✔')} ${t('platform.backup.restore.done', { database: p.bold(database) })}\n` +
    order +
    p.dim(`  ${t('platform.backup.restore.previous_intact')}\n`) +
    p.dim(`  ${t('platform.backup.restore.check_first', { file: path.basename(r.archivo) + (r.sealed ? '' : ' --allow-unsealed') })}\n`) +
    p.yellow(`  ${t('platform.backup.restore.not_ready', { database })}\n`) +
    steps.join('')
  );
}

/** Whose export it is: by name when its manifest has names, by id since they are only inside the file. */
function exportScope(a: Alcance): string {
  const owner = a.tipo === 'entidad' ? (a.entityNombre ?? a.entityId) : (a.tenantNombre ?? a.tenantId);
  return `${a.tipo}: ${owner}`;
}

/**
 * A prose cell of `backup list` (MNE-001-223). The ROW stores the English
 * catalogue, because --json and csv are read by scripts and must not change
 * with the locale; `labels` remembers how the table says it in the user's
 * language, for the kernel's `labelled` hook.
 */
function englishCell(labels: Map<string, string>, key: TranslationKey, params: MessageParams = {}): string {
  const english = t(key, params, 'en');
  labels.set(english, t(key, params));
  return english;
}

export function registerBackupCommand(program: Command, deps: BackupCommandDeps): void {
  const backup = describeCommand(program.command('backup').alias('respaldo'), 'help.backup.description');
  const targetDir = { dir: DESTINO_OMISION };

  const run = async (fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  /** The notice for a file made before backups were sealed: it needs care of its own. */
  const notSealed = (sealed: boolean | null): void => {
    if (sealed === false) process.stderr.write(deps.palette.yellow(`  ${t('platform.backup.not_sealed')}\n`));
  };

  /**
   * Before anything is asked or started: a file with no seal is refused, or, when
   * the person allowed it, goes on after the warning. The service refuses it too.
   */
  const checkSeal = async (file: string, opts: CommonOpts): Promise<void> => {
    if ((await isSealed(file)) !== false) return;
    if (!opts.allowUnsealed) throw unsealedRefusal(file);
    process.stderr.write(deps.palette.yellow(`  ${t('platform.backup.restore.unsealed', { file: path.basename(file) })}\n`));
    notSealed(false);
  };

  /** What a restore could not be compared on, when the backup does not say it. */
  const notCompared = (kinds: ResultadoRestauracion['notCompared']): void => {
    if (kinds.length === 0) return;
    const names = kinds.map((kind) => t(CONTENTS[kind])).join(', ');
    process.stderr.write(deps.palette.yellow(`  ${t('platform.backup.restore.not_compared', { kinds: names })}\n`));
  };

  const confirmOrAbort = async (
    opts: CommonOpts,
    question: { key: TranslationKey; params: Record<string, string | number> }
  ): Promise<void> => {
    if (opts.yes) return;
    if (deps.confirm) {
      if (await deps.confirm(t(question.key, question.params))) return;
      throw abortedByUser();
    }
    if (!process.stdin.isTTY) {
      throw abortedByUser({
        key: 'platform.backup.restore.no_terminal',
        params: { question: { key: question.key, params: question.params } },
      });
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    try {
      const veredicto = await confirmarConReintento(
        (p) => rl.question(p).catch(() => null),
        yesNoPrompt(t(question.key, question.params))
      );
      if (veredicto.si) return;
      throw abortedByUser(
        veredicto.incomprendida !== undefined
          ? { key: 'bank.confirm.taken_as_no', params: { reason: noEntendi(veredicto.incomprendida) } }
          : undefined
      );
    } finally {
      rl.close();
    }
  };

  // ---- backup create ------------------------------------------------
  //
  // LO QUE ESTE COMANDO ES: el volcado de la INSTALACIÓN ENTERA con pg_dump —
  // la vía de recuperación ante desastre, y por eso su comportamiento no
  // cambia.
  //
  // LO QUE DEJÓ DE FINGIR: publicaba `-t/--tenant` («tenant (firm) whose data
  // to scope to») y `-e/--entity` porque llamaba a `withContext`, y los
  // ignoraba — pg_dump no filtra filas. Con un UUID de inquilino inexistente
  // el archivo pesaba EXACTAMENTE lo mismo y traía los datos de los dos
  // despachos de la prueba. Ahora esas dos banderas responden, y lo que
  // responden es a dónde ir: `mnemosine backup export`. Se declaran a
  // propósito en vez de borrarse —«unknown option» no enseña nada a quien ya
  // las tiene escritas en un script— y `--tenant` se comprueba TAMBIÉN en la
  // raíz, porque Commander entrega la opción larga repetida al programa padre
  // y no al subcomando (kernel/flags.ts lo documenta).
  const create = describeCommand(backup.command('create').alias('crear'), 'help.backup.create.description');
  optionByKey(create, '-t, --tenant <id>', 'help.backup.create.option.tenant');
  optionByKey(create, '-e, --entity <idOrName>', 'help.backup.create.option.entity');
  optionByKey(create, '--target <dir>', 'help.backup.create.option.target', { params: targetDir });
  optionByKey(create, '--json', 'help.backup.create.option.json');
  // Lectura para la base (no la modifica), pero IA ✗ por la regla (f) del
  // catálogo: produce un volcado SIN REDACTAR de todos los inquilinos.
  declareRisk(create, { risk: 'lectura', agent: false });
  create.action((opts: CommonOpts) =>
    run(async () => {
      const acotado =
        opts.tenant !== undefined ||
        opts.entity !== undefined ||
        program.getOptionValueSource('tenant') === 'cli';
      if (acotado) {
        throw usageError({ key: 'platform.backup.create.not_scoped' });
      }
      const destino = opts.target ?? DESTINO_OMISION;
      const r = await crearRespaldo({ destino });
      const p = deps.palette;

      if (opts.json) {
        render([{ archivo: r.archivo, manifiesto: r.manifiestoEn, bytes: r.manifiesto.bytes, sha256: r.manifiesto.sha256, alcance: r.manifiesto.alcance.tipo, inquilinos: r.manifiesto.alcance.inquilinos, keyId: r.manifiesto.encryption?.keyId ?? null }], { json: true });
        return;
      }
      const schema = t('platform.backup.schema_of', { schema: r.manifiesto.esquema.ultimaMigracion });
      process.stdout.write(
        `${p.green('✔')} ${p.bold(path.basename(r.archivo))} ` +
          p.dim(`(${megabytes(r.manifiesto.bytes)} MB · ${schema})\n`) +
          p.dim(`  ${t('platform.backup.manifest_line', { file: path.basename(r.manifiestoEn) })}\n`)
      );
      // Which key opens it goes first: without that key there is no backup.
      const { encryption } = r.manifiesto;
      if (encryption) process.stderr.write(p.yellow(`  ${t('platform.backup.create.sealed', { id: encryption.keyId })}\n`));
      // DE QUIÉN ES ESTE ARCHIVO, en voz alta y antes que nada. El manifiesto
      // declaraba con cuidado lo que el volcado NO lleva y callaba a quién
      // pertenece lo que sí lleva; un respaldo que no dice de quién es no se
      // puede custodiar.
      process.stderr.write(
        p.yellow(`  ${t('platform.backup.create.unredacted', { tenants: r.manifiesto.alcance.inquilinos })}\n`) +
          p.dim(`  ${t('platform.backup.create.one_tenant_hint')}\n`) +
          p.yellow(`  ${t('platform.backup.create.no_crypto')}\n`) +
          p.dim(`  ${t('platform.backup.create.crypto_detail')}\n`) +
          p.dim(`  ${t('platform.backup.create.untested_hint')}\n`)
      );
    })
  );

  // ---- backup export ------------------------------------------------
  //
  // SE LLAMA `export` Y NO `create --tenant`, y el nombre ES la decisión.
  //
  // El catálogo prometía «un respaldo lógico consistente del tenant (o de una
  // entidad)». La mitad de la promesa —consistente, acotado, con manifiesto—
  // se cumple aquí. La otra mitad, RESTAURABLE, no: `users.password_hash` sale
  // redactado y es NOT NULL, el orden de dependencias por clave foránea no está
  // resuelto, y `account_balances` volvería a calcularse con los disparadores
  // del mayor. Un artefacto que no se puede volver a meter NO es un respaldo,
  // así que no se llama así en ningún sitio: ni aquí, ni en el manifiesto
  // (`restaurable: false`), ni en el catálogo. Una exportación honesta y bien
  // nombrada vale más que un «respaldo» que no restaura.
  //
  // `export` es el verbo que §1 ya tiene para «sacar datos internos», y el
  // sustantivo sigue siendo `backup`·`respaldo`, que plataforma posee (§5
  // regla 41).
  const exportar = describeCommand(backup.command('export').alias('exportar'), 'help.backup.export.description');
  optionByKey(exportar, '-t, --tenant <id>', 'help.backup.export.option.tenant');
  optionByKey(exportar, '-e, --entity <idOrName>', 'help.backup.export.option.entity');
  optionByKey(exportar, '--target <dir>', 'help.backup.export.option.target', { params: targetDir });
  optionByKey(exportar, '--json', 'help.backup.export.option.json');
  // IA ✗ por la misma regla (f) del catálogo: materializa los datos sin
  // redactar de un despacho entero, RFC de terceros incluidos.
  declareRisk(exportar, { risk: 'lectura', agent: false });
  exportar.action((opts: CommonOpts, command: Command) =>
    run(async () => {
      const p = deps.palette;
      // De los globales: Commander entrega `--tenant` al programa PADRE y `-t`
      // al subcomando, así que leer `opts.tenant` a secas perdería la mitad de
      // las invocaciones. Es exactamente el aviso de kernel/flags.ts.
      const tenantId =
        (globalsOf<{ tenant?: string }>(command).tenant ?? currentTenant() ?? '').trim();
      if (!tenantId) {
        throw usageError({ key: 'platform.backup.export.tenant_required' });
      }
      // El contexto se fija ANTES de resolver la entidad: sin esto, resolver un
      // nombre buscaría en los libros de todos los despachos.
      enterTenant(tenantId);

      const entityId = opts.entity ? (await resolveEntity(opts.entity)).entityId : undefined;
      const destino = opts.target ?? DESTINO_OMISION;
      const r = await exportarInquilino({ tenantId, entityId, destino });
      const m = r.manifiesto;

      if (opts.json) {
        render(
          [
            {
              archivo: r.archivo,
              manifiesto: r.manifiestoEn,
              alcance: m.alcance.tipo,
              tenant: m.alcance.tenantId,
              entidad: m.alcance.entityId ?? '',
              bytes: m.bytes,
              sha256: m.sha256,
              filas: m.totalFilas,
              restaurable: m.restaurable,
              keyId: m.encryption?.keyId ?? null,
            },
          ],
          { json: true }
        );
        return;
      }

      const report = exportReport(r, p);
      process.stdout.write(report.out);
      process.stderr.write(report.err);
    })
  );

  // ---- backup decrypt -----------------------------------------------
  //
  // The way to open an export, which nothing restores (MNE-001-654). It opens
  // no database: whoever receives an export may not have one.
  const decrypt = describeCommand(backup.command('decrypt').alias('descifrar'), 'help.backup.decrypt.description');
  argumentByKey(decrypt, '<file>', 'help.backup.decrypt.argument.file');
  optionByKey(decrypt, '-o, --output <path>', 'help.backup.decrypt.option.output', { mandatory: true });
  optionByKey(decrypt, '--json', 'help.backup.decrypt.option.json');
  declareRisk(decrypt, {
    risk: 'escritura',
    agent: false,
    remote: 'local-only',
    fileInputs: ['file'],
    fileOutputs: ['output'],
    writes: 'a new file on this machine with the content of the export, mode 0600; never over an existing one; no database row',
  });
  decrypt.addHelpText('after', () => `\n${t('help.backup.decrypt.footer')}\n`);
  decrypt.action((file: string, opts: CommonOpts) =>
    run(async () => {
      gateMutation(decrypt, opts as unknown as Record<string, unknown>);
      const p = deps.palette;
      const r = await decryptExport(file, opts.output as string);
      if (opts.json) {
        render([{ ...r }], { json: true });
        return;
      }
      process.stdout.write(`${p.green('✔')} ${t('platform.backup.decrypt.done', { file: p.bold(r.output), mb: megabytes(r.bytes) })}\n`);
      process.stderr.write(p.yellow(`  ${t('platform.backup.decrypt.open_copy')}\n`));
    })
  );

  // ---- backup list --------------------------------------------------
  const list = describeCommand(backup.command('list').alias('listar'), 'help.backup.list.description');
  withOutput(withSelection(withContext(list)));
  optionByKey(list, '--target <dir>', 'help.backup.list.option.target', { params: targetDir });
  declareRisk(list, { risk: 'lectura', agent: true });
  list.action((opts: CommonOpts) =>
    run(async () => {
      // El grupo de selección trae --status para toda lista; un archivo de
      // respaldo no tiene ciclo de vida, así que se rechaza en vez de
      // ignorarse (mismo trato que `invoice series list`).
      if (opts.status?.length) {
        throw usageError({ key: 'platform.backup.list.no_status' });
      }
      // Y el mismo trato para las banderas de acotación, por la misma razón que
      // en `create`: se publicaban y se ignoraban. Aquí engaña MÁS que allí,
      // porque la columna «alcance» que esta lista estrena hace que parezcan un
      // filtro que existe — pedir el inquilino B listaría lo de A. Filtrar el
      // inventario por alcance no está hecho; decirlo es lo que separa un
      // límite utilizable de uno silencioso.
      if (
        opts.tenant !== undefined ||
        opts.entity !== undefined ||
        program.getOptionValueSource('tenant') === 'cli'
      ) {
        throw usageError({ key: 'platform.backup.list.not_scoped' });
      }
      const directorio = opts.target ?? DESTINO_OMISION;
      const respaldos = await listarRespaldos(directorio);
      // La columna «alcance» era una promesa escrita del catálogo —«fecha,
      // alcance (tenant o entidad), tamaño…»— que no se podía cumplir mientras
      // el único artefacto fuese el volcado entero: todos habrían dicho lo
      // mismo. Con la exportación por inquilino la columna distingue de verdad,
      // así que el inventario mira los dos tipos de archivo del directorio.
      const exportaciones = await listarExportaciones(directorio);
      const labels = new Map<string, string>();
      const cell = (key: TranslationKey, params?: MessageParams): string => englishCell(labels, key, params);
      const intact = (v: boolean | null): string => (v === null ? '?' : v ? cell('platform.backup.list.intact_yes') : 'NO');
      const encryption = (sealed: boolean | null): string =>
        sealed === null ? '?' : cell(sealed ? 'platform.backup.list.encrypted' : 'platform.backup.list.readable');
      const filas = [
        ...respaldos.map((r) => {
          const tenants = r.manifiesto?.alcance?.inquilinos;
          return {
            archivo: path.basename(r.archivo),
            creado: r.manifiesto?.creado ?? '',
            alcance: r.manifiesto
              ? tenants === undefined
                ? cell('platform.backup.list.scope_installation_unknown')
                : cell('platform.backup.list.scope_installation', { tenants })
              : cell('platform.backup.no_manifest'),
            esquema: r.manifiesto?.esquema.ultimaMigracion ?? cell('platform.backup.no_manifest'),
            mb: r.manifiesto ? megabytes(r.manifiesto.bytes) : '',
            integro: intact(r.integro),
            encryption: encryption(r.sealed),
            verificado: r.manifiesto?.verificacion
              ? r.manifiesto.verificacion.restauro
                ? cell('platform.backup.list.verified_on', {
                    date: r.manifiesto.verificacion.fecha.slice(0, 10),
                    findings: r.manifiesto.verificacion.hallazgos,
                  })
                : cell('platform.backup.list.verify_failed', { date: r.manifiesto.verificacion.fecha.slice(0, 10) })
              : cell('platform.backup.list.never_verified'),
          };
        }),
        ...exportaciones.map((x) => ({
          archivo: path.basename(x.archivo),
          creado: x.manifiesto?.creado ?? '',
          alcance: x.manifiesto
            ? exportScope(x.manifiesto.alcance)
            : cell('platform.backup.no_manifest'),
          esquema: x.manifiesto?.esquema.ultimaMigracion ?? cell('platform.backup.no_manifest'),
          mb: x.manifiesto ? megabytes(x.manifiesto.bytes) : '',
          integro: intact(x.integro),
          encryption: encryption(x.sealed),
          // Una exportación no tiene ensayo de restauración que anotar, y
          // escribir «nunca» aquí insinuaría que podría tenerlo.
          verificado: cell('platform.backup.list.export_not_verified'),
        })),
      ].sort((a, b) => b.creado.localeCompare(a.creado));
      const label = (v: string): string => labels.get(v) ?? v;
      render(filas, {
        ...opts,
        total: filas.length,
        idField: 'archivo',
        fields: opts.fields ?? 'archivo,creado,alcance,esquema,mb,integro,encryption,verificado',
        labelled: { alcance: label, esquema: label, integro: label, encryption: label, verificado: label },
      });
    })
  );

  // ---- backup verify ------------------------------------------------
  const verify = describeCommand(backup.command('verify').alias('comprobar'), 'help.backup.verify.description');
  argumentByKey(verify, '<file>', 'help.backup.verify.argument.file');
  withOutput(withContext(verify));
  optionByKey(verify, '--restore', 'help.backup.verify.option.restore');
  optionByKey(verify, '--strict', 'help.backup.verify.option.strict');
  optionByKey(verify, '--allow-unsealed', 'help.backup.verify.option.allow_unsealed');
  declareRisk(verify, { risk: 'lectura', agent: false });
  verify.action((archivo: string, opts: CommonOpts) =>
    run(async () => {
      const p = deps.palette;

      if (!opts.restore) {
        if (opts.allowUnsealed) throw usageError({ key: 'platform.backup.verify.allow_unsealed_alone' });
        // Lo barato, y se DICE que es lo barato.
        const dir = path.dirname(archivo);
        const encontrado = (await listarRespaldos(dir)).find(
          (r) => path.basename(r.archivo) === path.basename(archivo)
        );
        if (!encontrado) throw usageError({ key: 'platform.backup.verify.not_found', params: { file: archivo } });
        const ok = encontrado.integro === true;
        if (opts.json) {
          render([{ archivo, integro: ok, esquema: encontrado.manifiesto?.esquema.ultimaMigracion ?? null, ensayo: false, sealed: encontrado.sealed }], { json: true });
        } else {
          const schema = t('platform.backup.schema_of', {
            schema: encontrado.manifiesto?.esquema.ultimaMigracion ?? t('platform.backup.no_manifest'),
          });
          process.stdout.write(
            (ok
              ? `${p.green('✔')} ${t('platform.backup.verify.hash_ok')}`
              : `${p.red('✘')} ${t('platform.backup.verify.hash_mismatch')}`) + p.dim(` · ${schema}\n`)
          );
          notSealed(encontrado.sealed);
          process.stderr.write(
            p.yellow(`  ${t('platform.backup.verify.not_proof')}`) +
              p.dim(` ${t('platform.backup.verify.repeat_with_restore')}\n`)
          );
        }
        if (!ok) await deps.shutdown(4);
        return;
      }

      await checkSeal(archivo, opts);
      const r = await verificarRespaldo(archivo, { allowUnsealed: opts.allowUnsealed === true });
      const bloqueantes = r.hallazgos.filter((h) => h.severity === 'blocking').length;

      if (opts.json) {
        render([{ archivo, restauro: r.restauro, integro: r.integro, entidades: r.entidadesRevisadas, hallazgos: r.hallazgos.length, bloqueantes, sealed: r.sealed, missing: r.missing, notCompared: r.notCompared, detail: textIn(r.detalle, 'en') }], { json: true });
      } else {
        process.stdout.write(
          (r.restauro
            ? `${p.green('✔')} ${t('platform.backup.verify.restored')}`
            : `${p.red('✘')} ${t('platform.backup.verify.not_restored')}`) +
            p.dim(
              ` · ${t('platform.backup.verify.counts', { entities: r.entidadesRevisadas, findings: r.hallazgos.length })}\n`
            )
        );
        for (const h of r.hallazgos.slice(0, 10)) {
          process.stdout.write(`  ${p.red('✘')} ${h.entidad} · ${h.check} · ${h.referencia ?? ''} ${p.dim(textIn(h.detalle, getLanguage()))}\n`);
        }
        if (r.integro === false) {
          process.stdout.write(p.red(`  ✘ ${t('platform.backup.verify.hash_mismatch')}\n`));
        }
        process.stdout.write(p.dim(`  ${textIn(r.detalle, getLanguage())}\n`));
        notCompared(r.notCompared);
      }

      const code = checkExitCode(
        { blocking: r.restauro && r.integro !== false ? bloqueantes : 1, warning: r.hallazgos.length - bloqueantes },
        { strict: opts.strict === true }
      );
      if (code !== 0) await deps.shutdown(code);
    })
  );

  // ---- backup restore -----------------------------------------------
  const restore = describeCommand(backup.command('restore').alias('restaurar'), 'help.backup.restore.description');
  argumentByKey(restore, '<file>', 'help.backup.restore.argument.file');
  withContext(restore);
  optionByKey(restore, '--target <database>', 'help.backup.restore.option.target', { mandatory: true });
  optionByKey(restore, '--json', 'help.backup.restore.option.json');
  optionByKey(restore, '--allow-unsealed', 'help.backup.restore.option.allow_unsealed');
  declareRisk(restore, {
    risk: 'irreversible',
    llave: { sinLlave: { key: 'platform.backup.restore.retry_restores' } },
    agent: false,
    writes: 'creates a new database and fills it with the dump',
  });
  restore.action((archivo: string, opts: CommonOpts) =>
    run(async () => {
      const { dryRun } = gateMutation(restore, opts as unknown as Record<string, unknown>);
      const p = deps.palette;
      const destino = opts.target as string;
      await checkSeal(archivo, opts);

      if (dryRun) {
        process.stdout.write(
          `${p.bold(t('platform.backup.restore.would_restore', { file: path.basename(archivo), database: destino }))}\n` +
            p.dim(`  ${t('platform.backup.restore.nothing_written')}\n`)
        );
        return;
      }
      await confirmOrAbort(opts, {
        key: 'platform.backup.restore.confirm',
        params: { database: destino, file: path.basename(archivo) },
      });
      const r = await restaurarRespaldo(archivo, destino, { allowUnsealed: opts.allowUnsealed === true });
      if (r.notice !== null) {
        const said = textIn(r.notice, getLanguage());
        process.stderr.write(`${t('platform.backup.restore.pg_restore_notice', { notice: said })}\n`);
      }
      if (opts.json) {
        // readyToUse is always false: no restore leaves a database in service.
        // The notice went to stderr, as always.
        const { notice: _notice, ...document } = r;
        render([{ ...document, readyToUse: false }], { json: true });
        return;
      }
      process.stdout.write(restoreReport(r, p));
      notCompared(r.notCompared);
    })
  );
}
