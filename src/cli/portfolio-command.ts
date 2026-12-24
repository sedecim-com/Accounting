import type { Command } from 'commander';
import { hasPermission } from '../auth/roles.js';
import { t } from '../i18n/index.js';
import { listPortfolio, type PortfolioRow } from '../services/portfolio/portfolio-service.js';
import { ForbiddenError } from '../utils/errors.js';
import { terminalText } from '../utils/printable-text.js';
import { firmPerson } from './firm-person.js';
import type { Palette } from './palette.js';
import {
  ExitCode,
  declareRisk,
  describeCommand,
  exitCodeFor,
  legible,
  optionByKey,
  render,
  validationFailed,
  withOutput,
} from './kernel/index.js';

// ============================================================
// mnemosine portfolio (MNE-001-1264, #1348)
//
// The first screen of an accountant with several clients: one row per client
// they were granted, with its current period, the ended periods still open,
// and the drafts and questions that wait for a person.
//
// The rows are those of GET /v1/portfolio, read by the same function, so the
// terminal and the browser cannot give two figures. The tax id and the expiry
// of a credential are left out here as they are there.
//
// `--check` exits 4 when a client needs work, after printing the list. An
// archived client does not count: nobody can work on it until it is restored.
// ============================================================

export interface PortfolioCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
}

interface Opts {
  tenant?: string; user?: string; attention?: boolean; check?: boolean;
  format?: string; json?: boolean; fields?: string | boolean; quiet?: boolean; output?: string;
}

const COUNTS = ['ended_open_periods', 'pending_drafts', 'pending_questions'] as const;

const needsWork = (row: PortfolioRow): boolean => row.is_active && COUNTS.some((count) => row[count] > 0);

export function registerPortfolioCommand(program: Command, deps: PortfolioCommandDeps): void {
  const portfolio = describeCommand(program.command('portfolio').alias('cartera'), 'help.portfolio.description');
  withOutput(portfolio);
  optionByKey(portfolio, '-t, --tenant <id>', 'cli.flag.tenant_scope');
  optionByKey(portfolio, '-u, --user <email>', 'cli.flag.user');
  optionByKey(portfolio, '--attention', 'help.portfolio.option.attention');
  optionByKey(portfolio, '--check', 'help.portfolio.option.check');
  declareRisk(portfolio, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  portfolio.addHelpText('after', () => `\n${t('help.portfolio.footer')}\n`);
  portfolio.action(async (opts: Opts) => {
    try {
      const { email, permissions, caller } = await firmPerson(opts);
      // What GET /v1/portfolio asks for: nobody reads here a count they cannot read there.
      for (const permission of ['accounts:read', 'journal_entries:read']) {
        if (!hasPermission(permissions, permission)) {
          throw new ForbiddenError({ key: 'error.FORBIDDEN.portfolio', params: { email, permission } });
        }
      }
      const { rows, asOfDate } = await listPortfolio(caller);
      const waiting = rows.filter(needsWork);
      render(
        (opts.attention ? waiting : rows).map(({ current_period: period, entity_id, name, is_active, ...counts }) => ({
          entity_id, name, is_active,
          period: period?.name ?? '', period_status: period?.status ?? '', period_end: period?.end_date ?? '',
          ...counts,
        })),
        { ...opts, idField: 'entity_id', numeric: [...COUNTS] }
      );
      if (rows.length === 0) {
        process.stderr.write(`${deps.palette.yellow(t('portfolio.no_grants', { email: terminalText(email) }))}\n`);
      } else if (legible(opts)) {
        process.stderr.write(deps.palette.dim(`${t('portfolio.summary', { count: rows.length, waiting: waiting.length, day: asOfDate })}\n`));
      }
      if (opts.check && waiting.length > 0) {
        throw validationFailed(
          { key: 'portfolio.failed', params: { count: waiting.length } },
          { entities: waiting.map((row) => row.entity_id) }
        );
      }
      await deps.shutdown(ExitCode.OK);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  });
}
