import type { Command } from 'commander';
import { inquilinoDeLaSesion } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { archiveUser, createUser, listUsers, resolveUserTenant } from '../services/user/user-service.js';
import { changeEntityAccess, showUser, storeRightsAsLists, type AccessibleEntity, type EntityAccessResult, type KeptAs, type StoredRightsResult } from '../services/user/entity-access.js';
import { COMODIN } from '../auth/roles.js';
import type { Palette } from './palette.js';
import {
  declareRisk,
  gateMutation,
  legible,
  render,
  withOutput,
  withSelection,
  exitCodeFor,
  globalsOf,
  usageError,
  describeCommand,
  optionByKey,
  argumentByKey,
} from './kernel/index.js';
import { t } from '../i18n/index.js';

// ============================================================
// mnemosine user  (#326 · MNE-001-086, #1306 · MNE-001-1403)
//
// The logins of a firm, managed without a terminal. The wizard
// (`init --section users`) reads the password with hidden echo, so a script
// could not create a user at all.
//
// SECURITY: there is no `--password <value>` and there never will be: argv is
// visible to every local account in `ps` and lands in shell history. The
// password comes from stdin (`--password-stdin`), from MNEMOSINE_USER_PASSWORD,
// or, on a real terminal, from a prompt with echo off. It is never printed.
//
// No leaf is the agent's: a login is an access decision, which is a person's.
// `user access` also names that person: whoever gives or takes an entity is
// resolved as in every other write (the session, or `--user`) and needs
// `users:manage`.
// ============================================================

/** The variable a provisioning script sets instead of piping the password. */
export const PASSWORD_ENV = 'MNEMOSINE_USER_PASSWORD';

const EXAMPLES = {
  list: `
Examples:
  mnemosine user list
  mnemosine user list --status archived --json
`,
  create: `
Examples:
  # From a script, the password piped on stdin: printf '%s' "$PASSWORD" | …
  mnemosine user create --email ana@example.com --role contador --password-stdin
  # Or with MNEMOSINE_USER_PASSWORD set in the environment.
  mnemosine user create --email ana@example.com --role viewer
`,
  archive: `
Examples:
  mnemosine user archive ana@example.com --reason "left the firm"
`,
};

const USER_STATES = ['active', 'archived'] as const;

export interface UserCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  /**
   * Hidden-echo prompt for a real terminal; injectable for tests. It must
   * write to stderr, so `--json` on stdout stays parseable.
   */
  readSecret: (prompt: string) => Promise<string | null>;
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
  env?: NodeJS.ProcessEnv;
}

/** Everything piped in, minus the one line ending `echo` or a heredoc adds. */
export async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString('utf-8').replace(/\r?\n$/, '');
}

/**
 * The password, from exactly one source. Two sources at once is refused
 * rather than resolved by precedence: the operator meant one of them and we
 * cannot know which.
 */
export async function readPassword(opts: { passwordStdin?: boolean }, deps: UserCommandDeps): Promise<string> {
  const env = deps.env ?? process.env;
  const stdin = deps.stdin ?? process.stdin;
  const fromEnv = env[PASSWORD_ENV];
  if (opts.passwordStdin && fromEnv !== undefined) {
    throw usageError({ key: 'platform.user.password.two_sources', params: { variable: PASSWORD_ENV } });
  }
  if (opts.passwordStdin) {
    // On a terminal, reading stdin in cooked mode echoes every character
    // typed (#326). --password-stdin is the script's door; a person at a
    // terminal gets the hidden prompt by leaving the flag out.
    if (stdin.isTTY) {
      throw usageError({ key: 'platform.user.password.stdin_is_terminal' });
    }
    return readAll(stdin);
  }
  if (fromEnv !== undefined) {
    // Not inherited by anything this process spawns afterwards.
    delete env[PASSWORD_ENV];
    return fromEnv;
  }
  if (stdin.isTTY) {
    const typed = await deps.readSecret(`  ${t('platform.user.password.prompt')} `);
    if (typed === null) throw usageError({ key: 'platform.user.password.cancelled' });
    return typed;
  }
  throw usageError({ key: 'platform.user.password.missing', params: { variable: PASSWORD_ENV } });
}

/** An entity as a person reads it: its name and tax id, or the bare id when it is none of the firm. */
function entityName(e: AccessibleEntity): string {
  return e.name === null ? e.id : `${e.name}${e.tax_id ? ` (${e.tax_id})` : ''}`;
}

/** The entities of a sentence, each archived one marked: its access is given by its exact id only. */
const names = (entities: readonly AccessibleEntity[]): string =>
  entities
    .map((e) => (e.name === null || e.is_active ? entityName(e) : `${entityName(e)} (${t('platform.user.show.entity_archived')})`))
    .join(', ');

/** A sentence that names the role, the permissions or both. */
const whichRights = (columns: readonly string[]): string => (columns.length > 1 ? 'both' : columns[0]);

/**
 * What of a person's rights is kept in a form that not every check reads, and the command that
 * changes it: those checks refuse something `user show` lists, and the API lets it through.
 */
export function keptLines(email: string, kept: KeptAs, entities: readonly AccessibleEntity[]): string[] {
  const rights = (form: string) => (['roles', 'permissions'] as const).filter((column) => kept[column] === form);
  const [asText, unreadable] = [rights('text'), rights('unreadable')];
  const spelled = entities.filter((e) => kept.other_spelling.includes(e.id));
  return [
    // Writing again the ones that cannot be read writes both, so the other way out is not offered beside it.
    ...(unreadable.length > 0 ? [t('platform.user.show.kept.rights_unreadable', { which: whichRights(unreadable) })] : []),
    ...(asText.length > 0 && unreadable.length === 0
      ? [kept.reserved_role ? t('platform.user.show.kept.rights_reserved', { email }) : t('platform.user.show.kept.rights', { which: whichRights(asText), email })]
      : []),
    ...(kept.entities === 'text' && entities.length > 0 ? [t('platform.user.show.kept.entities_text', { email, entities: names(entities) })] : []),
    ...(kept.entities === 'unreadable' ? [t('platform.user.show.kept.entities_unreadable', { email })] : []),
    ...(spelled.length > 0 ? [t('platform.user.show.kept.other_spelling', { email, entities: names(spelled), ids: spelled.map((e) => e.id).join(' ') })] : []),
  ];
}

/** What storing somebody's role and permissions as lists did, or would do. */
export function storedRightsLines(result: StoredRightsResult, dryRun: boolean): string[] {
  const { email, roles, permissions } = result;
  if (!result.changed) return [t('platform.user.access.rights.unchanged', { email })];
  const none = t('platform.user.show.none');
  return [
    t(`platform.user.access.rights.${dryRun ? 'planned' : 'done'}`, { email, which: whichRights(result.stored) }),
    t('platform.user.access.rights.content', { roles: roles.join(', ') || none, permissions: permissions.join(', ') || none }),
  ];
}

/** What a change of access did, or would do, line by line. */
export function accessLines(action: 'add' | 'remove', result: EntityAccessResult, dryRun: boolean): string[] {
  const { email, before, after } = result;
  const outcome = !result.changed ? 'unchanged' : dryRun ? 'planned' : 'done';
  const respelled = new Set(result.respelled.map((e) => e.id));
  const moved = result.entities.filter((e) => !respelled.has(e.id));
  const lines: string[] = [];
  if (result.emptied) lines.push(t(`platform.user.access.emptied.${dryRun ? 'planned' : 'done'}`, { email }));
  else if (moved.length > 0 || respelled.size === 0) {
    lines.push(t(`platform.user.access.${action}.${outcome}`, { email, count: moved.length, entities: names(moved) }));
  }
  if (respelled.size > 0) {
    lines.push(t(`platform.user.access.respelled.${dryRun ? 'planned' : 'done'}`, { email, count: respelled.size, entities: names(result.respelled) }));
  }
  if (after.length === 0) lines.push(t('platform.user.access.none_left', { email }));
  else lines.push(t('platform.user.access.total', { count: after.length, entities: names(after) }));
  if (after.length > 0 && before[0]?.id !== after[0].id) {
    lines.push(
      before.length === 0
        ? t('platform.user.access.default_set', { entity: entityName(after[0]) })
        : t('platform.user.access.default_moved', { entity: entityName(after[0]), before: entityName(before[0]) })
    );
  }
  if (action === 'add' && result.lacksPermissions && result.keptAs.permissions !== 'unreadable') lines.push(t('platform.user.access.no_permissions', { email }));
  return [...lines, ...keptLines(email, result.keptAs, after)];
}

interface ListOpts {
  format?: string;
  json?: boolean;
  fields?: string | boolean;
  quiet?: boolean;
  output?: string;
  limit?: number;
  offset?: number;
  all?: boolean;
  status?: string[];
}

export function registerUserCommand(program: Command, deps: UserCommandDeps): void {
  // Help by key (#314): help.user.<leaf>.{description,option.<flag>,argument.<name>}.
  const user = describeCommand(program.command('user').alias('usuario'), 'help.user.description');

  const run = async (fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };
  const tenant = (): Promise<string> => resolveUserTenant(inquilinoDeLaSesion().tenantId);
  // Every leaf acts on ONE firm; the preAction hook reads -t into the session.
  const scoped = (cmd: Command): Command => optionByKey(cmd, '-t, --tenant <id>', 'cli.flag.tenant_scope');

  // ---- user list ---------------------------------------------------
  const list = describeCommand(user.command('list').alias('listar'), 'help.user.list.description');
  withOutput(withSelection(scoped(list)));
  // Emails of the firm's staff are not the agent's to read.
  declareRisk(list, { risk: 'lectura', agent: false });
  list.addHelpText('after', EXAMPLES.list);
  list.action((_opts: ListOpts, command: Command) =>
    run(async () => {
      const opts = globalsOf<ListOpts>(command);
      const wanted = opts.status?.map((s) => s.toLowerCase());
      const unknown = wanted?.filter((s) => !(USER_STATES as readonly string[]).includes(s)) ?? [];
      if (unknown.length > 0) {
        throw usageError({ key: 'platform.lifecycle.status_unknown', params: { unknown: unknown.join(', '), kind: 'user', first: USER_STATES[0], second: USER_STATES[1] } });
      }
      const all = (await listUsers(await tenant()))
        .map((u) => ({
          id: u.id,
          email: u.email,
          roles: u.roles.join(', '),
          status: u.is_active ? 'active' : 'archived',
          last_login_at: u.last_login_at,
          entities: u.entities,
        }))
        .filter((u) => !wanted || wanted.includes(u.status));
      const offset = opts.offset ?? 0;
      const limit = opts.all ? all.length : (opts.limit ?? all.length);
      render(all.slice(offset, offset + limit), { ...opts, total: all.length, idField: 'id' });
    })
  );

  // ---- user show ---------------------------------------------------
  const show = describeCommand(
    argumentByKey(user.command('show').alias('ver'), '<email>', 'help.user.show.argument.email'),
    'help.user.show.description'
  );
  withOutput(scoped(show));
  declareRisk(show, { risk: 'lectura', agent: false, remote: 'server', fileOutputs: ['output'] });
  show.addHelpText('after', () => `\n${t('help.user.show.footer')}\n`);
  show.action((email: string, _opts: unknown, command: Command) =>
    run(async () => {
      const opts = globalsOf<ListOpts>(command);
      const u = await showUser(await tenant(), email);
      const status = u.is_active ? 'active' : 'archived';
      if (!legible(opts)) {
        const { id, roles, permissions, last_login_at, entities, kept_as } = u;
        render([{ id, email: u.email, status, roles, permissions, last_login_at, entities, kept_as }], { ...opts, idField: 'id' });
        return;
      }
      const p = deps.palette;
      const none = t('platform.user.show.none');
      const permissions = u.permissions.includes(COMODIN) ? t('platform.user.show.every_permission') : u.permissions.join(', ') || none;
      const lines = [
        `${p.bold(u.email)} ${p.dim(`(${t('platform.user.show.status', { status })})`)}`,
        `  ${t('platform.user.show.role')}: ${u.roles.join(', ') || none}`,
        `  ${t('platform.user.show.permissions')}: ${permissions}`,
        `  ${t('platform.user.show.entities', { count: u.entities.length })}`,
        ...u.entities.map((e, i) => {
          const notes = [
            ...(i === 0 ? [t('platform.user.show.api_default')] : []),
            ...(e.name === null ? [t('platform.user.show.not_of_the_firm')] : e.is_active ? [] : [t('platform.user.show.entity_archived')]),
          ];
          return `    · ${entityName(e)}${e.name === null ? '' : ` ${p.dim(e.id)}`}${notes.length > 0 ? ` ${p.dim(`(${notes.join('; ')})`)}` : ''}`;
        }),
      ];
      process.stdout.write(`${lines.join('\n')}\n`);
      if (!u.is_active) return;
      const notices = keptLines(u.email, u.kept_as, u.entities);
      if (u.entities.length === 0 && u.kept_as.entities !== 'unreadable') notices.push(t('platform.user.no_entity_yet', { email: u.email }));
      for (const notice of notices) process.stderr.write(`${p.yellow(notice)}\n`);
    })
  );

  // ---- user access add | remove ------------------------------------
  const access = describeCommand(user.command('access').alias('acceso'), 'help.user.access.description');
  const accessLeaf = (action: 'add' | 'remove', alias: string): void => {
    const cmd = describeCommand(access.command(action).alias(alias), `help.user.access.${action}.description`);
    argumentByKey(cmd, '<email>', 'help.user.access.argument.email');
    argumentByKey(cmd, '[entity...]', 'help.user.access.argument.entity');
    scoped(cmd);
    optionByKey(cmd, '-u, --user <email>', 'cli.flag.user');
    optionByKey(cmd, '--all-entities', `help.user.access.${action}.option.all_entities`);
    if (action === 'add') optionByKey(cmd, '--stored-rights', 'help.user.access.add.option.stored_rights');
    optionByKey(cmd, '--reason <text>', 'cli.flag.reason');
    optionByKey(cmd, '--dry-run', 'cli.flag.dry_run');
    optionByKey(cmd, '--json', 'cli.flag.json');
    declareRisk(cmd, { risk: 'escritura', agent: false, writes: action === 'add' ? 'users.accessible_entities, users.roles, users.permissions, audit_log' : 'users.accessible_entities, audit_log', remote: 'server' });
    cmd.addHelpText('after', () => `\n${t(`help.user.access.${action}.footer`)}\n`);
    cmd.action((email: string, refs: string[], _opts: unknown, command: Command) =>
      run(async () => {
        const opts = globalsOf<{ allEntities?: boolean; storedRights?: boolean; reason?: string; dryRun?: boolean; user?: string; json?: boolean }>(command);
        const { dryRun, reason } = gateMutation(cmd, opts);
        if ([refs.length > 0, opts.allEntities === true, opts.storedRights === true].filter(Boolean).length !== 1) {
          throw usageError({ key: 'platform.user.access.which_entities' });
        }
        if (!dryRun && !reason?.trim()) throw usageError({ key: 'user.access.reason_required' });
        const tenantId = await tenant();
        const { userId } = await resolveReviewer(tenantId, opts.user);
        const p = deps.palette;
        const print = (changed: boolean, [headline, ...rest]: string[]): void => {
          process.stdout.write(`${changed && !dryRun ? `${p.green('✔')} ` : ''}${headline}\n`);
          for (const line of rest) process.stderr.write(`  ${p.dim(line)}\n`);
        };
        if (opts.storedRights) {
          const rights = await storeRightsAsLists({ tenantId, actorId: userId, email, reason, dryRun });
          if (opts.json) {
            const { changed, stored, roles, permissions } = rights;
            render([{ id: rights.id, email: rights.email, action, changed, dry_run: dryRun, stored, roles, permissions }], { json: true });
          } else print(rights.changed, storedRightsLines(rights, dryRun));
          return;
        }
        const result = await changeEntityAccess({
          tenantId, actorId: userId, email, action, entities: opts.allEntities ? 'all' : refs, reason, dryRun,
        });
        if (opts.json) {
          const ids = (list: readonly AccessibleEntity[]): string[] => list.map((e) => e.id);
          render(
            [{
              id: result.id, email: result.email, action, changed: result.changed, dry_run: dryRun,
              entities: ids(result.entities), respelled: ids(result.respelled), before: ids(result.before), after: ids(result.after), emptied: result.emptied,
              default_entity: result.after[0]?.id ?? null, lacks_permissions: result.lacksPermissions,
            }],
            { json: true }
          );
          return;
        }
        print(result.changed, accessLines(action, result, dryRun));
      })
    );
  };
  accessLeaf('add', 'agregar');
  accessLeaf('remove', 'quitar');

  // ---- user create -------------------------------------------------
  const create = describeCommand(user.command('create').alias('crear'), 'help.user.create.description');
  scoped(create);
  optionByKey(create, '--email <address>', 'help.user.create.option.email');
  optionByKey(create, '--role <name>', 'help.user.create.option.role');
  optionByKey(create, '--password-stdin', 'help.user.create.option.password_stdin');
  optionByKey(create, '--json', 'help.user.create.option.json');
  declareRisk(create, { risk: 'escritura', agent: false, writes: 'users, audit_log' });
  create.addHelpText('after', EXAMPLES.create);
  create.action((_opts: unknown, command: Command) =>
    run(async () => {
      const opts = globalsOf<{ email?: string; role?: string; passwordStdin?: boolean; json?: boolean }>(command);
      if (!opts.email) throw usageError({ key: 'platform.user.create.email_required' });
      if (!opts.role) throw usageError({ key: 'platform.user.create.role_required' });
      const tenantId = await tenant();
      const password = await readPassword(opts, deps);
      const result = await createUser({ tenantId, email: opts.email, role: opts.role, password });
      process.stderr.write(`${deps.palette.yellow(t('platform.user.no_entity_yet', { email: result.email }))}\n`);
      if (opts.json) {
        render([{ ...result, tenantId }], { json: true });
        return;
      }
      const p = deps.palette;
      process.stdout.write(`${p.green('✔')} ${p.bold(result.email)} ${p.dim(`(${result.role})`)}\n`);
    })
  );

  // ---- user archive ------------------------------------------------
  // `archive`, as the catalog names it (R4: the same operation as entity
  // archive, is_active = false). `disable` is the word of #326 and stays an alias.
  const archive = describeCommand(
    argumentByKey(user.command('archive').aliases(['archivar', 'disable', 'desactivar']), '<email>', 'help.user.archive.argument.email'),
    'help.user.archive.description'
  );
  scoped(archive);
  // --reason is declareRisk's: archive is an undo verb, so the reason is required.
  declareRisk(archive, { risk: 'escritura', agent: false, writes: 'users.is_active, audit_log' });
  archive.addHelpText('after', EXAMPLES.archive);
  archive.action((email: string, _opts: unknown, command: Command) =>
    run(async () => {
      const opts = globalsOf<{ reason?: string }>(command);
      const { reason } = gateMutation(archive, opts);
      const result = await archiveUser({ tenantId: await tenant(), email, reason: reason ?? '' });
      process.stdout.write(`${deps.palette.green('✔')} ${t('platform.archived', { name: result.email })}\n`);
    })
  );
}
