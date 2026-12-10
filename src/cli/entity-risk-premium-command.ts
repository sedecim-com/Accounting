import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { addRiskPremium, listRiskPremiums, RISK_PREMIUM_KINDS } from '../services/payroll/mx/risk-premium.js';
import {
  argumentByKey,
  declareRisk,
  describeCommand,
  globalsOf,
  optionByKey,
  render,
  resolveActiveEntity,
  withContext,
  withLimit,
  withOutput,
} from './kernel/index.js';
import { t } from '../i18n/index.js';
import type { Palette } from './palette.js';

// ============================================================
// entity risk-premium add | list (MNE-001-927, #1076)
//
// The work-risk premium of the entity's IMSS employer registration, with its
// window: the one each contribution day of a pay run pays (LSS arts. 72-74;
// RACERF art. 32). `add` inserts one premium; a correction is another `add`,
// the one recorded last is in force. A determination or an IMSS
// rectification states its premium and runs 1 March to the last day of the
// next February; a class mean names its class, whose premium is the law's
// table, and its last day. The window is `--since`/`--until`, the dictionary's
// date bounds (`--from`/`--to` are banned spellings, R6). Agent ✗: it sets what every paycheck is charged.
// ============================================================

interface RiskPremiumOpts {
  tenant?: string;
  user?: string;
  kind: string;
  since: string;
  premium?: string;
  class?: string;
  until?: string;
  source: string;
  reason?: string;
  json?: boolean;
}

export interface RiskPremiumKit {
  run: (fn: () => Promise<void>) => Promise<void>;
  palette: Palette;
  home?: string;
}

export function registerEntityRiskPremium(entity: Command, kit: RiskPremiumKit): void {
  const family = describeCommand(entity.command('risk-premium').alias('prima-riesgo'), 'help.entity.risk_premium.description');

  const add = describeCommand(family.command('add').alias('agregar'), 'help.entity.risk_premium.add.description');
  argumentByKey(add, '<idOrName>', 'help.entity.risk_premium.argument.id_or_name');
  withContext(add);
  optionByKey(add, '--kind <kind>', 'help.entity.risk_premium.add.option.kind', {
    mandatory: true,
    params: { kinds: RISK_PREMIUM_KINDS.join(' | ') },
  });
  optionByKey(add, '--since <date>', 'help.entity.risk_premium.add.option.since', { mandatory: true });
  optionByKey(add, '--premium <percent>', 'help.entity.risk_premium.add.option.premium');
  optionByKey(add, '--class <class>', 'help.entity.risk_premium.add.option.class');
  optionByKey(add, '--until <date>', 'help.entity.risk_premium.add.option.until');
  optionByKey(add, '--source <text>', 'help.entity.risk_premium.add.option.source', { mandatory: true });
  optionByKey(add, '--reason <text>', 'help.entity.risk_premium.add.option.reason');
  optionByKey(add, '--json', 'help.entity.risk_premium.add.option.json');
  declareRisk(add, { risk: 'escritura', agent: false, writes: 'imss_risk_premiums (insert only); no journal entry' });
  add.addHelpText('after', () => `\n${t('help.entity.risk_premium.add.footer')}\n`);
  add.action((idOrName: string, _opts: unknown, command: Command) =>
    kit.run(async () => {
      const opts = globalsOf<RiskPremiumOpts>(command);
      bootstrapTenant(opts.tenant);
      const { ctx } = await resolveActiveEntity({ entity: idOrName }, { home: kit.home });
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const row = await addRiskPremium(
        { tenantId: ctx.tenantId, entityId: ctx.entityId },
        { kind: opts.kind, premium: opts.premium, riskClass: opts.class, from: opts.since, to: opts.until, source: opts.source },
        { userId: reviewer.userId, reason: opts.reason }
      );
      if (opts.json) {
        render([{ ...row }], { json: true });
        return;
      }
      process.stdout.write(
        `${kit.palette.green('✔')} ${t('platform.entity.risk_premium.added', {
          name: kit.palette.bold(ctx.entityName), premium: row.premium_percent, registration: row.employer_registration,
          kind: row.kind, from: row.effective_from, to: row.effective_to,
        })}\n`
      );
    })
  );

  const list = describeCommand(family.command('list').alias('listar'), 'help.entity.risk_premium.list.description');
  argumentByKey(list, '<idOrName>', 'help.entity.risk_premium.argument.id_or_name');
  withOutput(withLimit(withContext(list)));
  declareRisk(list, { risk: 'lectura', agent: true });
  list.addHelpText('after', () => `\n${t('help.entity.risk_premium.list.footer')}\n`);
  list.action((idOrName: string, _opts: unknown, command: Command) =>
    kit.run(async () => {
      const opts = globalsOf<{ tenant?: string; json?: boolean; format?: string; limit?: number }>(command);
      bootstrapTenant(opts.tenant);
      const { ctx } = await resolveActiveEntity({ entity: idOrName }, { home: kit.home });
      const rows = await listRiskPremiums({ tenantId: ctx.tenantId, entityId: ctx.entityId });
      if (rows.length === 0 && !opts.json) {
        process.stdout.write(`${kit.palette.dim(t('platform.entity.risk_premium.none', { name: ctx.entityName }))}\n`);
        return;
      }
      const shown = rows.slice(0, opts.limit ?? rows.length);
      render(shown.map((r) => ({ ...r })), { ...opts, total: rows.length, idField: 'id' });
    })
  );
}
