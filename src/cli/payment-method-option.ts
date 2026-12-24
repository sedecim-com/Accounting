import * as readline from 'node:readline/promises';
import { t } from '../i18n/index.js';
import { usageError } from './kernel/index.js';

// ============================================================
// `--method` OF A COMMAND THAT RECORDS MONEY (MNE-001-1333)
//
// It has no default: how the money moved is a fact only the person knows, and
// it moves the VAT. Missing, it is asked in an interactive terminal, with no
// answer marked; with --json, or with no terminal, it is refused as a missing
// mandatory option, listing the methods.
// ============================================================

/** Test seam: what the person types, null when the terminal closes. */
export type AskText = (question: string) => Promise<string | null>;

/** The method the person stated, by name or by its number in the list. Runs before anything is read. */
export async function statedMethod(
  opts: { method?: string; json?: boolean }, methods: readonly string[], ask?: AskText
): Promise<string> {
  const list = methods.join(', ');
  const read = (typed: string): string | undefined => {
    const said = typed.trim().toLowerCase();
    return methods.find((m, i) => m === said || String(i + 1) === said);
  };
  if (opts.method !== undefined) {
    const method = methods.find((m) => m === opts.method);
    if (method === undefined) throw usageError({ key: 'payment.method.unknown', params: { value: opts.method, methods: list } });
    return method;
  }
  if (opts.json === true || (ask === undefined && !process.stdin.isTTY)) {
    throw usageError({ key: 'payment.method.missing', params: { methods: list } });
  }
  const question = t('payment.method.question', { methods: methods.map((m, i) => `  ${i + 1}) ${m}`).join('\n') });
  const answer = await (ask ?? askTerminal)(`${question} `);
  // Enter alone, or a closed terminal, states nothing.
  if (answer === null || answer.trim() === '') throw usageError({ key: 'payment.method.missing', params: { methods: list } });
  const method = read(answer);
  if (method === undefined) throw usageError({ key: 'payment.method.unknown', params: { value: answer.trim(), methods: list } });
  return method;
}

async function askTerminal(question: string): Promise<string | null> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(question).catch(() => null);
  } finally {
    rl.close();
  }
}
