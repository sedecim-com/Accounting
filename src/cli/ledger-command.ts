import type { Command } from 'commander';
import { t } from '../i18n/index.js';
import { bootstrapTenant } from '../ai/context.js';
import {
  runLedgerChecks,
  listStaleDrafts,
  LEDGER_CHECK_NAMES,
} from '../services/accounting/ledger-checks.js';
import { getAuxiliaryView } from '../services/reporting/report-service.js';
import {
  getAccountBalanceByPeriod,
  resolveAccount,
} from '../services/accounting/account-service.js';
import { censusSubcentWithParents, draftSubcentAdjustment } from '../services/accounting/subcent-census.js';
import { resolveReviewer } from '../ai/draft-service.js';
import type { Palette } from './palette.js';
import { periodBalanceView } from './period-balance.js';
import {
  declareRisk,
  render,
  withContext,
  withOutput,
  withSelection,
  withStrict,
  resolveActiveEntity,
  usageError,
  exitCodeFor,
  checkExitCode,
  describeCommand,
  optionByKey,
  type Row,
} from './kernel/index.js';

// ============================================================
// mnemosine ledger
//
// El mayor como sustantivo de primera clase: verificar su integridad
// (checks nombrados y enumerables, modelo hledger), listar lo que lo
// atora (borradores viejos), y leerlo en las dos formas que un
// contador pide — el auxiliar inicial→movimientos→final (la forma XC
// del SAT) y el saldo descompuesto por periodo.
//
// TODO es lectura y TODO está abierto al agente: el mayor se consulta,
// jamás se escribe desde aquí — escribir es asunto de entry post y de
// nadie más. El saldo descompuesto comparte servicio con `account
// balance show` a propósito: dos puertas, UNA aritmética.
//
// One leaf writes, and it writes a DRAFT (MNE-001-863): `ledger subcent
// correct` leaves the adjusting entry of the fractions `ledger subcent list`
// names, for a person to post with `entry post`. They are two leaves because
// permission never depends on a flag (kernel/risk.ts): the census is the
// agent's to read, the draft is a person's to ask for.
// ============================================================

export interface LedgerCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface CommonOpts {
  entity?: string;
  tenant?: string;
  format?: string;
  json?: boolean;
  fields?: string | boolean;
  quiet?: boolean;
  output?: string;
  limit?: number;
  offset?: number;
  all?: boolean;
}

// ============================================================
// EJEMPLOS · invocaciones copiables, con datos mexicanos
//
// `--period` de esta familia es el NOMBRE del periodo fiscal (o un fragmento
// suyo), no el selector de `report`: los nombres se acuñan en inglés
// ("July 2026", fiscal-calendar-service.ts). El auxiliar es la forma que pide
// el XC del Anexo 24, y por eso su ejemplo lo saca en CSV.
// Prosa en inglés (idioma del nodo), datos mexicanos.
// ============================================================
const EJEMPLOS = {
  check: `
Examples:
  # The blocking checks; exit 4 if anything is found.
  mnemosine ledger check
  # One named check, scoped to a single account and period.
  mnemosine ledger check --check balance --account 1120 --period 2026-07
  # Every check, with warnings blocking too.
  mnemosine ledger check --check balance,audit-trail,continuity,year-sweep --strict
`,
  staleDraftList: `
Examples:
  # Drafts sitting unposted for more than 30 days.
  mnemosine ledger stale-draft list
  # Older than a week and dated into one period, as CSV.
  mnemosine ledger stale-draft list --days 7 --period 2026-07 --format csv
`,
  auxiliaryShow: `
Examples:
  # One account, one period: beginning balance, every movement, ending balance.
  mnemosine ledger auxiliary show --account 1120 --period 2026-07
  # The payables account in the same shape, as CSV for the auditor.
  mnemosine ledger auxiliary show --account 2110 --period 2026-07 --format csv
`,
  balanceShow: `
Examples:
  # One account decomposed by period, with each period's status.
  mnemosine ledger balance show --account 1111
  # Only the period that contains a date.
  mnemosine ledger balance show --account 1111 --as-of 2026-07-31
`,
} as const;

export function registerLedgerCommand(program: Command, deps: LedgerCommandDeps): void {
  const ledger = describeCommand(program.command('ledger').alias('mayor'), 'help.ledger.description');

  const note = (m: string) => process.stderr.write(deps.palette.dim(`${m}\n`));

  const run = async (fn: () => Promise<number | void>): Promise<void> => {
    try {
      const code = await fn();
      await deps.shutdown(code ?? 0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  const entityOf = async (opts: CommonOpts) => {
    bootstrapTenant(opts.tenant);
    const { ctx } = await resolveActiveEntity(
      { entity: opts.entity },
      { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
    );
    return ctx;
  };

  // ---- ledger check ------------------------------------------------
  const check = describeCommand(ledger.command('check').alias('verificar'), 'help.ledger.check.description');
  withOutput(withStrict(withContext(check)));
  optionByKey(check, '--check <names>', 'help.ledger.check.option.check', {
    params: { checks: LEDGER_CHECK_NAMES.join(', ') },
  });
  optionByKey(check, '--account <code>', 'help.ledger.check.option.account');
  optionByKey(check, '--period <expr>', 'help.ledger.check.option.period');
  declareRisk(check, { risk: 'lectura', agent: true });
  check.addHelpText('after', EJEMPLOS.check);
  check.action((opts: CommonOpts & { check?: string; account?: string; period?: string; strict?: boolean }) =>
    run(async () => {
      if (opts.check === '') {
        process.stdout.write(`${t('ledger.account.map.check.available', { checks: LEDGER_CHECK_NAMES.join(', ') })}\n`);
        return;
      }
      const nombres = opts.check?.split(',').map((c) => c.trim()).filter(Boolean);
      const ctx = await entityOf(opts);
      const findings = await runLedgerChecks(ctx.entityId, nombres, {
        account: opts.account,
        period: opts.period,
      });
      // A finding with a catalogue key is painted in the reader's language here, at the edge.
      const shown = findings.map(({ detail_key, detail_params, ...f }) =>
        detail_key ? { ...f, detalle: t(detail_key, detail_params) } : f
      );
      render(shown, { ...opts, idField: 'referencia' });
      const blocking = findings.filter((f) => f.severity === 'blocking').length;
      const warning = findings.filter((f) => f.severity === 'warning').length;
      process.stderr.write(
        findings.length === 0
          ? deps.palette.green(
              `${t('ledger.ledger.check.passes', {
                checks: nombres?.length ? nombres.join(', ') : t('ledger.ledger.check.blocking_checks'),
              })}\n`
            )
          : deps.palette.yellow(`${t('ledger.ledger.check.findings', { blocking, warning })}\n`)
      );
      return checkExitCode({ blocking, warning }, { strict: opts.strict });
    })
  );

  // ---- ledger stale-draft list ------------------------------------
  const staleDraft = describeCommand(
    ledger.command('stale-draft').alias('borrador-viejo'),
    'help.ledger.stale_draft.description'
  );
  const staleList = describeCommand(
    staleDraft.command('list').alias('listar'),
    'help.ledger.stale_draft.list.description'
  );
  withOutput(withSelection(withContext(staleList)));
  optionByKey(staleList, '--days <n>', 'help.ledger.stale_draft.list.option.days', { defaultValue: '30' });
  optionByKey(staleList, '--period <expr>', 'help.ledger.stale_draft.list.option.period');
  declareRisk(staleList, { risk: 'lectura', agent: true });
  staleList.addHelpText('after', EJEMPLOS.staleDraftList);
  staleList.action((opts: CommonOpts & { days: string; period?: string }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const dias = parseInt(opts.days, 10);
      if (!Number.isFinite(dias) || dias < 0) throw usageError({ key: 'ledger.ledger.stale_draft.days_unreadable', params: { value: opts.days } });
      const rows = await listStaleDrafts(ctx.entityId, { days: dias, period: opts.period });
      render(rows as unknown as Row[], { ...opts, idField: 'entry_number' });
      if (rows.length > 0) {
        note(t('ledger.ledger.stale_draft.found', { count: rows.length, days: dias }));
      }
    })
  );

  // ---- ledger subcent list | correct (MNE-001-863) ----------------
  const subcent = describeCommand(ledger.command('subcent').alias('subcentavo'), 'help.ledger.subcent.description');
  const subcentList = describeCommand(subcent.command('list').alias('listar'), 'help.ledger.subcent.list.description');
  withOutput(withSelection(withContext(subcentList)));
  declareRisk(subcentList, { risk: 'lectura', agent: true });
  subcentList.addHelpText('after', () => `\n${t('help.ledger.subcent.list.footer')}\n`);
  subcentList.action((opts: CommonOpts) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const { accounts, parents } = await censusSubcentWithParents(ctx.entityId);
      // `stored`, not `balance`: the table prints a column named as money with two decimals, and
      // these are the four the ledger holds.
      const rows: Row[] = accounts.map(({ account_code, account_name, balance, fraction, unsquared_months }) => ({
        account_code, account_name, stored: balance, fraction, unsquared_months: unsquared_months.join(', '),
      }));
      // MNE-001-1026: a parent holds no fraction of its own to take out, only months the file refuses.
      for (const p of parents) {
        rows.push({ account_code: p.account_code, account_name: p.account_name, stored: null, fraction: null, unsquared_months: p.unsquared_months.join(', ') });
      }
      render(rows, { ...opts, idField: 'account_code' });
      note(t(accounts.length === 0 ? 'ledger.ledger.subcent.none' : 'ledger.ledger.subcent.found', { count: accounts.length }));
      if (parents.length > 0) note(t('ledger.ledger.subcent.parents', { count: parents.length }));
    })
  );

  const subcentCorrect = describeCommand(
    subcent.command('correct').alias('corregir'),
    'help.ledger.subcent.correct.description'
  );
  withOutput(withContext(subcentCorrect));
  // Not the agent's: the entry moves posted money, and a person asks for it and posts it.
  declareRisk(subcentCorrect, { risk: 'escritura', writes: 'one adjusting draft entry, never a posted one' });
  subcentCorrect.addHelpText('after', () => `\n${t('help.ledger.subcent.correct.footer')}\n`);
  subcentCorrect.action((opts: CommonOpts & { user?: string }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const { entry, period, date } = await draftSubcentAdjustment({ tenantId: ctx.tenantId, entityId: ctx.entityId }, reviewer.userId);
      const drafted = {
        entry_number: entry.entry_number,
        entry_date: date,
        period,
        lines: entry.lines?.length ?? 0,
      };
      if (opts.json) {
        render([drafted], { json: true, idField: 'entry_number' });
        return;
      }
      process.stdout.write(
        `${t('ledger.ledger.subcent.drafted', { entry: drafted.entry_number, date: drafted.entry_date, period, count: drafted.lines })}\n`
      );
    })
  );

  // ---- ledger auxiliary show --------------------------------------
  const auxiliary = describeCommand(ledger.command('auxiliary').alias('auxiliar'), 'help.ledger.auxiliary.description');
  const auxShow = describeCommand(auxiliary.command('show').alias('ver'), 'help.ledger.auxiliary.show.description');
  withOutput(withSelection(withContext(auxShow)));
  optionByKey(auxShow, '--account <code>', 'help.ledger.auxiliary.show.option.account', { mandatory: true });
  optionByKey(auxShow, '--period <expr>', 'help.ledger.auxiliary.show.option.period', { mandatory: true });
  declareRisk(auxShow, { risk: 'lectura', agent: true });
  auxShow.addHelpText('after', EJEMPLOS.auxiliaryShow);
  auxShow.action((opts: CommonOpts & { account: string; period: string }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const aux = await getAuxiliaryView(ctx.entityId, opts.account, opts.period, {
        limit: opts.all ? undefined : opts.limit,
        offset: opts.offset,
      });
      // The opening balance is the ledger's; whoever signs the Anexo 24 needs to
      // know when it can still change, and the reason is always the period before.
      const notFinal = aux.periodo_anterior
        ? t('ledger.ledger.auxiliary.not_final', {
            period: aux.periodo_anterior.period_name,
            status: aux.periodo_anterior.status,
          })
        : t('ledger.ledger.auxiliary.no_previous');
      note(
        t('ledger.ledger.auxiliary.heading', {
          code: aux.account_code,
          name: aux.account_name,
          period: aux.period_name,
          status: aux.period_status,
          beginning: aux.inicial,
          unreliable: aux.inicial_confiable ? '' : ` (${notFinal})`,
        })
      );
      if (aux.arrastre_distinto) {
        note(deps.palette.yellow(t('ledger.balance.carry_differs', { period: aux.period_name, ...aux.arrastre_distinto })));
      }
      render(aux.movimientos as unknown as Row[], {
        ...opts,
        total: aux.total_movimientos,
        idField: 'entry_number',
      });
      note(
        t('ledger.ledger.auxiliary.totals', { debits: aux.cargos, credits: aux.abonos, ending: aux.final }) +
          (aux.final !== aux.final_calculado
            ? deps.palette.yellow(t('ledger.ledger.auxiliary.drift', { computed: aux.final_calculado }))
            : '')
      );
    })
  );

  // ---- ledger balance show ----------------------------------------
  const balance = describeCommand(ledger.command('balance').alias('saldo'), 'help.ledger.balance.description');
  const balShow = describeCommand(balance.command('show').alias('ver'), 'help.ledger.balance.show.description');
  withOutput(withContext(balShow));
  optionByKey(balShow, '--account <code>', 'help.ledger.balance.show.option.account', { mandatory: true });
  optionByKey(balShow, '--as-of <date>', 'help.ledger.balance.show.option.as_of');
  optionByKey(balShow, '--period <expr>', 'help.ledger.balance.show.option.period');
  optionByKey(balShow, '--dim <name>', 'help.ledger.balance.show.option.dim');
  declareRisk(balShow, { risk: 'lectura', agent: true });
  balShow.addHelpText('after', EJEMPLOS.balanceShow);
  balShow.action((opts: CommonOpts & { account: string; asOf?: string; period?: string; dim?: string }) =>
    run(async () => {
      if (opts.dim) {
        throw usageError({ key: 'ledger.ledger.balance.dim_unavailable' });
      }
      const ctx = await entityOf(opts);
      const cuenta = await resolveAccount(ctx.entityId, opts.account);
      const rows = await getAccountBalanceByPeriod(ctx.entityId, cuenta.id, {
        period: opts.period,
        asOf: opts.asOf,
      });
      const view = periodBalanceView(rows);
      view.notes.forEach((n) => note(n));
      render(view.rows, { ...opts, idField: 'period_name' });
    })
  );
}
