import { describe, it, expect } from 'vitest';

// ============================================================
// ENTRY FLOW — pure helpers of the state-aware bare invocation.
// mnemosine.ts guards program.parseAsync behind require.main, so
// importing it here loads the command tree without launching the
// CLI (and without touching the database: the pool is lazy).
// The REPL itself is not unit-testable; these helpers carry the
// decisions the flows depend on:
//   - isAffirmative: the Hermes-style 'Run setup now? [Y/n]' gate
//   - repairCommandFor: categorized failure → exact next command
//   - shouldShowBanner: rich chrome only where it belongs
// ============================================================

import {
  isAffirmative,
  repairCommandFor,
  shouldShowBanner,
  rejectionReasonFrom,
  createProvenanceTracker,
} from '../../src/cli/mnemosine.js';
import { missingCredentialHint } from '../../src/cli/provider-readiness.js';
import { KEY_URLS } from '../../src/ai/providers/credential-state.js';
import { BUILTIN_PROFILES } from '../../src/ai/providers/config.js';
import { LANGUAGES, resetLanguage, setLanguage } from '../../src/i18n/index.js';

describe('isAffirmative', () => {
  it('empty input takes the announced default (Y)', () => {
    expect(isAffirmative('')).toBe(true);
    expect(isAffirmative('   ')).toBe(true);
  });

  it('empty input takes the default when the default is No', () => {
    expect(isAffirmative('', false)).toBe(false);
  });

  it('accepts English and Spanish affirmatives, case-insensitive', () => {
    for (const yes of ['y', 'Y', 'yes', 'YES', 's', 'si', 'sí', ' Sí ']) {
      expect(isAffirmative(yes), `expected "${yes}" to be affirmative`).toBe(true);
    }
  });

  it('anything else is a No', () => {
    for (const no of ['n', 'no', 'q', 'nope', 'x', 'yess']) {
      expect(isAffirmative(no), `expected "${no}" to be negative`).toBe(false);
    }
  });

  it('EOF (null) is always No — never launch a wizard on a closed stdin', () => {
    expect(isAffirmative(null)).toBe(false);
    expect(isAffirmative(null, true)).toBe(false);
  });
});

describe('repairCommandFor', () => {
  it('database problems point at doctor and DATABASE_URL', () => {
    expect(repairCommandFor('database unreachable: connection refused')).toContain('mnemosine doctor');
    expect(repairCommandFor('database unreachable: connection refused')).toContain('DATABASE_URL');
    expect(repairCommandFor('database unreachable: timed out after 3000ms')).toContain('mnemosine doctor');
  });

  it('missing entities point at the identity section', () => {
    expect(repairCommandFor('no legal entities registered')).toBe('mnemosine init --section identity');
  });

  it('provider problems point at the ai section', () => {
    expect(repairCommandFor('AI provider not configured')).toBe('mnemosine init --section ai');
  });

  it('unknown reasons never dead-end: generic doctor', () => {
    expect(repairCommandFor('setup check failed: boom')).toBe('mnemosine doctor');
    expect(repairCommandFor('')).toBe('mnemosine doctor');
  });

  it('with the database down, the database repair wins over other hints', () => {
    // Other diagnoses are unreliable while the DB is unreachable.
    expect(repairCommandFor('database unreachable: cannot list entities')).toContain('doctor');
  });
});

describe('shouldShowBanner', () => {
  const on = {};
  it('shows on a plain interactive terminal', () => {
    expect(shouldShowBanner(on, {}, true)).toBe(true);
  });

  it('never on a non-TTY (piped stdout stays clean)', () => {
    expect(shouldShowBanner(on, {}, false)).toBe(false);
  });

  it('--no-banner wins', () => {
    expect(shouldShowBanner({ banner: false }, {}, true)).toBe(false);
  });

  it('MNEMOSINE_NO_BANNER=1 wins; other values do not', () => {
    expect(shouldShowBanner(on, { MNEMOSINE_NO_BANNER: '1' }, true)).toBe(false);
    expect(shouldShowBanner(on, { MNEMOSINE_NO_BANNER: '0' }, true)).toBe(true);
    expect(shouldShowBanner(on, { MNEMOSINE_NO_BANNER: undefined }, true)).toBe(true);
  });
});

describe('rejectionReasonFrom', () => {
  it('EOF (null) aborts — never a silent rejection with a fabricated reason', () => {
    expect(rejectionReasonFrom(null)).toEqual({ abort: true });
  });

  it('an explicitly entered empty line defaults to "No reason"', () => {
    expect(rejectionReasonFrom('')).toEqual({ abort: false, reason: 'No reason' });
    expect(rejectionReasonFrom('   ')).toEqual({ abort: false, reason: 'No reason' });
  });

  it('carries a typed reason through, trimmed', () => {
    expect(rejectionReasonFrom('  duplicate invoice  ')).toEqual({
      abort: false,
      reason: 'duplicate invoice',
    });
  });
});

describe('createProvenanceTracker', () => {
  const track = (startsAs?: { name: string; model: string }) => {
    const committed: Array<{ name: string; model: string }> = [];
    const tracker = createProvenanceTracker((p) => committed.push(p));
    if (startsAs) tracker.startsAs(startsAs);
    return { committed, completes: (provider: string, model: string) => tracker.onTurnComplete({ provider, model, host: 'x.example', address: 'a' }), tracker };
  };

  it('writes who answered a completed turn, once, and again only when it changes', () => {
    const { committed, completes } = track({ name: 'claude', model: 'm-a' });
    completes('claude', 'm-a');
    expect(committed).toEqual([]);
    completes('hermes', 'm-b');
    completes('hermes', 'm-b');
    expect(committed).toEqual([{ name: 'hermes', model: 'm-b' }]);
    completes('hermes', 'm-c');
    completes('claude', 'm-a');
    expect(committed.slice(1)).toEqual([{ name: 'hermes', model: 'm-c' }, { name: 'claude', model: 'm-a' }]);
  });

  it('a turn that does not say who answered writes nothing, and a row nobody read is written', () => {
    const { committed, completes, tracker } = track();
    tracker.onTurnComplete(undefined);
    expect(committed).toEqual([]);
    completes('claude', 'm-a');
    expect(committed).toEqual([{ name: 'claude', model: 'm-a' }]);
  });
});

// MNE-001-444: a broken startup's provider reason is the readiness hint, in the
// user's language; its repair line must still be `mnemosine init --section ai`.
describe('repairCommandFor — the readiness hint of a missing credential', () => {
  it('maps to the ai section for every built-in profile, in both languages', () => {
    const profiles = Object.entries(BUILTIN_PROFILES).filter(([, p]) => p.api_key_env);
    try {
      for (const language of LANGUAGES) {
        setLanguage(language);
        for (const [name, profile] of profiles) {
          const variable = profile.api_key_env!;
          const missing = { source: { kind: 'missing' as const, variable, where: KEY_URLS[variable] ?? null }, ready: false, folderEnv: null, folderRouting: [], label: '' };
          const refused = { source: { kind: 'refused' as const, variable: 'JWT_SECRET' }, ready: false, folderEnv: null, folderRouting: [], label: '' };
          for (const state of [missing, refused]) {
            const reason = missingCredentialHint(name, profile, state)!;
            expect(repairCommandFor(reason), `${language} ${name}: ${reason}`).toBe('mnemosine init --section ai');
          }
        }
      }
    } finally {
      resetLanguage();
    }
  });
});
