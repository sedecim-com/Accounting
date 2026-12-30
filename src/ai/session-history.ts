import {
  DEFAULT_KEEP_RECENT_TOKENS,
  estimateTokens,
  type CompactionConfig,
} from './compaction.js';
import type { TurnRecipient } from './providers/types.js';
import type { MessageRow } from './session-store.js';
import { envolverDatosDeTerceros, neutralizarMarcadores } from './untrusted.js';

// ============================================================
// THE HISTORY OF A RESUMED CHAT (MNE-001-392)
//
// `chat --continue` and `--resume` give the model what was said, as TEXT. The
// transcript keeps no wire format: a tool row holds only a preview of its
// result, so no tool call is replayed, and no reasoning block either (the
// store has none, and the newer Claude models refuse one that comes from
// another conversation).
//
// SECURITY: the previews carry third-party text. They travel in one whole
// fence at the end of the person's message, so they stand in front of the
// answer and never in the model's own voice. Every other replayed text loses
// its markers: a preview cut inside a fence, or an answer that quoted half of
// one, would leave it open and the rest would read as third-party data.
// ============================================================

/** One message of the earlier conversation, in no provider's format. */
export interface HistoryMessage {
  role: 'user' | 'assistant';
  text: string;
}

/** What a session is opened with to go on from another day. */
export interface SessionHistory {
  /** Oldest first. Starts with the person, and the two roles alternate. */
  messages: readonly HistoryMessage[];
  /** Last activity, already in the entity's time zone, for the model to read. */
  lastActive: string;
}

type TranscriptRow = Pick<MessageRow, 'role' | 'content' | 'tool_name' | 'tool_calls'>;

/**
 * Who received each turn of the transcript, once each. `null` stands for turns
 * that do not say it, recorded before the store kept it: nobody may be told
 * that they are going where they already were.
 */
export function recipientsOfTranscript(rows: readonly TranscriptRow[]): Array<TurnRecipient | null> {
  const found = new Map<string, TurnRecipient | null>();
  for (const row of rows) {
    if (row.role !== 'user') continue;
    const by = (row.tool_calls as { answered_by?: Partial<TurnRecipient> } | null)?.answered_by;
    const who = by?.provider && by.model ? { provider: by.provider, model: by.model, host: by.host, address: by.address } : null;
    found.set(JSON.stringify(who), who);
  }
  return [...found.values()];
}

/** Providers refuse an empty message, and a turn cut short has no answer. */
const NO_ANSWER = '(This turn ended without a written answer.)';
const NO_TEXT = '(Empty message.)';

const PREVIEWS_NOTE =
  '[What the tools returned in this turn: PARTIAL previews from the session log, each one may be cut.]';

/** The stored transcript as history, or undefined when nobody had asked anything yet. */
export function historyFromTranscript(
  rows: readonly TranscriptRow[],
  lastActive: string
): SessionHistory | undefined {
  const turns: Array<{ asked: string; previews: string[]; answers: string[] }> = [];
  for (const row of rows) {
    if (row.role === 'user') {
      turns.push({ asked: row.content, previews: [], answers: [] });
      continue;
    }
    const turn = turns.at(-1);
    if (!turn) continue; // The history starts with the person.
    if (row.role === 'tool') turn.previews.push(previewLine(row));
    else if (row.role === 'assistant') turn.answers.push(row.content);
  }
  if (turns.length === 0) return undefined;
  return {
    lastActive,
    messages: turns.flatMap(({ asked, previews, answers }): HistoryMessage[] => {
      const question = written(asked, NO_TEXT);
      return [
        {
          role: 'user',
          text: previews.length === 0
            ? question
            : `${question}\n\n${PREVIEWS_NOTE}\n${envolverDatosDeTerceros(previews.join('\n'))}`,
        },
        { role: 'assistant', text: written(answers.join('\n\n'), NO_ANSWER) },
      ];
    }),
  };
}

function previewLine(row: TranscriptRow): string {
  const input = (row.tool_calls as { input?: unknown } | null)?.input;
  return `${row.tool_name ?? 'tool'} ${JSON.stringify(input ?? {})} -> ${row.content}`;
}

const written = (text: string, otherwise: string): string =>
  text.trim() === '' ? otherwise : neutralizarMarcadores(text);

/** What a session receives of its history. */
export interface BoundedHistory {
  /**
   * When it was, that figures are read again and how many turns were left out.
   * It opens the first message. A compaction summarises that message, so the
   * runner puts the note in front of the summary too: what the summariser
   * keeps of it is up to a model.
   */
  note?: string;
  messages: HistoryMessage[];
}

/** The message a compaction leaves in place of what it summarised, with the note of a resumed chat in front. */
export const afterNote = (note: string | undefined, text: string): string => (note ? `${note}\n\n${text}` : text);

/**
 * What a session under `compaction` receives: the newest WHOLE turns that fit
 * in one threshold plus the recent tail, opened by a note to the model. So the
 * compaction the first turn may run summarises one threshold at most, in its
 * single call. With automatic compaction off, only the tail enters.
 *
 * Each runner asks with the compaction of ITS profile: the candidates of a
 * failover do not share a window.
 */
export function boundedHistory(
  history: SessionHistory | undefined,
  compaction: CompactionConfig
): BoundedHistory {
  if (!history || history.messages.length === 0) return { messages: [] };
  const bound =
    (compaction.thresholdTokens ?? 0) + (compaction.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS);
  const { messages } = history;

  let start = messages.length;
  let tokens = 0;
  // From the end, one turn at a time: a turn begins where the person speaks.
  for (let i = messages.length - 1; i >= 0; i--) {
    tokens += estimateTokens(messages[i].text.length);
    if (tokens > bound) break;
    if (messages[i].role === 'user') start = i;
  }

  const note = openingNote(history.lastActive, messages.slice(0, start).filter((m) => m.role === 'user').length);
  const kept = messages.slice(start);
  // Not even the last turn fits: the model is still told there was one.
  if (kept.length === 0) return { note, messages: [{ role: 'user', text: note }] };
  return { note, messages: [{ role: 'user', text: afterNote(note, kept[0].text) }, ...kept.slice(1)] };
}

function openingNote(lastActive: string, leftOut: number): string {
  return (
    `[RESUMED SESSION] This conversation was last active on ${lastActive}, and its earlier turns come ` +
    'from the session log, as text. You may say what was said in them, but the books may have changed: ' +
    'read a figure again before you use it.' +
    (leftOut === 0
      ? ''
      : ` ${leftOut} older ${leftOut === 1 ? 'turn was' : 'turns were'} left out for length; session_search finds them.`)
  );
}
