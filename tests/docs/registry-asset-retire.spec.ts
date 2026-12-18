import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { celdasDe } from '../../scripts/catalogo-estado.js';
import { VERBS } from '../../src/cli/kernel/vocabulary.js';

// ============================================================
// MNE-001-1012 · `asset retire` is a closed-list verb since MNE-001-880, and
// the command registry kept folding `retire` into `archive` for every noun.
// The registry outranks the section files, so a reader who trusts it would
// rewrite a shipped leaf. These checks hold the registry (both languages) and
// the catalog's `asset status set` row to what the binary already does.
// ============================================================

const ROOT = path.join(__dirname, '..', '..');
const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf-8');

const REGISTRIES = ['docs/cli-command-registry.md', 'docs/cli-command-registry.es.md'];

/** The one line of `text` that starts with `prefix`. */
function lineStarting(text: string, prefix: string): string {
  const lines = text.split('\n').filter((l) => l.startsWith(prefix));
  expect(lines, `one line starting with ${prefix}`).toHaveLength(1);
  return lines[0];
}

describe.each(REGISTRIES)('%s names `asset retire` where it folds `retire`', (file) => {
  const text = read(file);

  it('`retire` is in the closed list, so the registry may not fold it unconditionally', () => {
    expect(VERBS.retire).toBe('retirar');
  });

  it('the §1.3 `archive` row says the asset keeps its own verb', () => {
    expect(lineStarting(text, '| `archive` |')).toContain('`asset retire`');
  });

  it('the §1.5 rewrite `retire` → `archive` names the asset as its exception', () => {
    expect(lineStarting(text, '`deactivate`, `retire` → `archive`')).toContain('`asset retire`');
  });

  it('ruling 45 no longer says `retire` is outside §1', () => {
    const ruling = lineStarting(text, '| 45 |');
    expect(ruling).toContain('`asset retire`');
    expect(ruling).not.toMatch(/both verbs are outside §1|ambos verbos quedan fuera de §1/);
  });

  it('ruling 34 keeps `memory retire` → `memory archive` and names the asset as the exception', () => {
    expect(lineStarting(text, '| 34 |')).toContain('`asset retire`');
  });
});

describe('docs/cli-command-catalog.md · the `asset status set` row', () => {
  const row = lineStarting(read('docs/cli-command-catalog.md'), '| `mnemosine asset status set ');
  const what = celdasDe(row)[2] ?? '';

  it('says which command writes `inactive` and `disposed`', () => {
    expect(what).toContain('`asset retire`');
    expect(what).toContain('`asset dispose`');
  });

  it('names the statuses left to it', () => {
    expect(what).toContain('`fully_depreciated`');
    expect(what).toContain('`held_for_sale`');
  });
});
