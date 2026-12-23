import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn());
vi.mock('../../../src/database/connection.js', () => ({ query }));

import * as service from '../../../src/services/webhooks/webhook-service.js';
import { AppError } from '../../../src/utils/errors.js';
import { program } from '../../../src/cli/mnemosine.js';
import { t } from '../../../src/i18n/index.js';

// ============================================================
// #1316: NEITHER WEBHOOK SURFACE PROMISES WHAT THE CODE DOES NOT DO
//
// Outbound: 31 event names were accepted and three have an emitter, so a
// subscription to `invoice.paid` was created with a 201 and never fired.
// Inbound: the help said a token wakes a reader agent, and no caller wires
// the reader (`deps.runReaderTurn` in routes/ai-webhooks.ts).
// ============================================================

const URL_OK = 'https://hooks.example.com/events';
const FIRED = ['payroll.run.calculated', 'payroll.run.approved', 'payroll.run.paid'];

/** Every .ts file under src/. */
function sources(dir = path.join(__dirname, '..', '..', '..', 'src')): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return sources(full);
    return e.name.endsWith('.ts') ? [full] : [];
  });
}

async function refusal(events: string[]): Promise<AppError> {
  const err = await service.createWebhook('tenant', URL_OK, events).then(
    () => null,
    (e: unknown) => e
  );
  expect(err, `a subscription to ${events.join(', ')} was accepted`).toBeInstanceOf(AppError);
  return err as AppError;
}

beforeEach(() => {
  query.mockReset();
  query.mockResolvedValue({ rows: [{ id: 'w' }], rowCount: 1 });
});

describe('subscribing to an outgoing event (#1316)', () => {
  it.each(service.WEBHOOK_EVENTS.filter((e) => !FIRED.includes(e)))(
    '%s, which no code emits, is refused by key and nothing is stored',
    async (event) => {
      const err = await refusal([event]);
      expect(err.statusCode).toBe(422);
      expect(err.messageKey?.key).toBe('webhooks.subscription.event_never_sent');
      expect(query).not.toHaveBeenCalled();
    }
  );

  it('the refusal names the events asked for in vain and the ones that fire, in both languages', async () => {
    const err = await refusal(['payroll.run.paid', 'invoice.paid', 'cfdi.stamped']);
    for (const language of ['en', 'es'] as const) {
      const text = err.localized(language);
      for (const name of ['invoice.paid', 'cfdi.stamped', ...FIRED]) expect(text).toContain(name);
    }
    expect(err.localized('es')).not.toBe(err.localized('en'));
    expect(err.details).toEqual({ never_sent: ['invoice.paid', 'cfdi.stamped'], sent: FIRED });
  });

  it('the events that fire are accepted', async () => {
    await service.createWebhook('tenant', URL_OK, FIRED);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toContain(FIRED);
  });

  it('the list of events that fire is the one the code emits, no more and no less', () => {
    const emitted = new Set<string>();
    for (const file of sources()) {
      for (const m of fs.readFileSync(file, 'utf8').matchAll(/\bdispatchEvent\(\s*[^,()]+,\s*([^,]+),/g)) {
        const literal = /^'([^']+)'$/.exec(m[1].trim());
        // The definition itself reads `event: string`; anything else that is
        // not a literal would escape this census, so it fails here.
        if (!literal) expect(m[1].trim(), file).toBe('event: string');
        else emitted.add(literal[1]);
      }
    }
    // `test.ping` belongs to POST /v1/webhooks/:id/test, which delivers nothing:
    // it is not in WEBHOOK_EVENTS, so no subscription can carry it.
    emitted.delete('test.ping');
    expect([...emitted].sort()).toEqual([...service.EMITTED_WEBHOOK_EVENTS].sort());
    expect([...service.EMITTED_WEBHOOK_EVENTS]).toEqual(FIRED);
  });
});

describe('the help of `mnemosine webhooks` (#1316)', () => {
  const help = (language: 'en' | 'es'): string => t('help.webhooks.description', {}, language);

  it('says a delivery is recorded and nothing else happens, in both languages', () => {
    expect(help('en')).toMatch(/recorded and nothing else happens/);
    expect(help('en')).not.toMatch(/\bthat wake\b/);
    expect(help('es')).toMatch(/se registra y no pasa nada más/);
    expect(help('es')).not.toMatch(/que despiertan/);
  });

  it('is the text of the command and of the reference the agent reads', () => {
    const flat = (s: string): string => s.replace(/\s+/g, ' ');
    const command = program.commands.find((c) => c.name() === 'webhooks');
    expect(command?.description()).toBe(help('en'));
    const reference = fs.readFileSync(
      path.join(__dirname, '..', '..', '..', 'src', 'ai', 'docs', 'cli-reference.md'),
      'utf8'
    );
    const section = flat(reference.split('\n## `mnemosine webhooks`')[1]?.split('\n## ')[0] ?? '');
    expect(section).toContain(help('en'));
    expect(section).not.toContain('wake a restricted reader');
  });

  it('stays true: no caller hands the inbound router a reader', () => {
    const wired = sources().filter((f) => /createAiWebhooksRouter\(\s*\{/.test(fs.readFileSync(f, 'utf8')));
    expect(wired, 'the reader is wired: say so in help.webhooks.description').toEqual([]);
  });
});
