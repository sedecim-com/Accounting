// Callback the CLI passes down so the user sees which tool the agent is
// calling (and with what input) while the loop runs.
export type ToolObserver = (toolName: string, input: unknown) => void;

export interface AskUserPrompt {
  question: string;
  context?: string;
  options?: string[];
}

/**
 * Interactive channel to the human: resolves with their answer, or null when
 * nobody is available (one-shot/batch mode, EOF, or declined). Provided by
 * the CLI in chat mode; absent elsewhere.
 */
export type AskUserFn = (prompt: AskUserPrompt) => Promise<string | null>;

export interface DraftCreatedInfo {
  draftId: string;
  confidence: number;
  totalDebits: string;
  totalCredits: string;
}

/**
 * What a draft keeps about the turn that proposed it (MNE-001-1263): ids and
 * key names, and nothing of what they say. Stored as it is in ai_drafts.consulted.
 */
export interface Consulted {
  /** Ids of the precedents (ai_questions). */
  precedents: string[];
  /** Panel keys returned in full: question, options and the note of the firm. */
  policy_keys: string[];
  /** Panel keys returned only in the compact list, with their status and value. */
  policy_keys_listed: string[];
}

/**
 * What the tools returned to the model in ONE turn. ToolObserver gets the name
 * and the input before the tool runs, so it cannot say what came back: each tool
 * that reads a precedent or the panel adds here what it returned.
 *
 * A session opens a new one for each turn. A tool takes the one of its turn when
 * it starts: an answer that arrives after its turn was cancelled lands in that
 * turn and never in the next.
 */
export class TurnReads {
  private readonly precedents = new Set<string>();
  private readonly inFull = new Set<string>();
  private readonly listed = new Set<string>();
  private atRequest: Consulted | undefined;

  addPrecedents(ids: Iterable<string>): void {
    for (const id of ids) this.precedents.add(id);
  }

  addPolicies(keys: Iterable<string>, shown: 'in_full' | 'listed'): void {
    for (const key of keys) (shown === 'in_full' ? this.inFull : this.listed).add(key);
  }

  /**
   * For a loop that runs the calls of one model message one after another: a
   * draft among them was written before the answer of the others came back.
   */
  beginRequest(): void {
    this.atRequest = this.now();
  }

  /** What had reached the model when it asked for the call that is running. */
  consulted(): Consulted {
    return this.atRequest ?? this.now();
  }

  private now(): Consulted {
    return {
      precedents: [...this.precedents],
      policy_keys: [...this.inFull],
      policy_keys_listed: [...this.listed].filter((key) => !this.inFull.has(key)),
    };
  }
}

/** Dependencies threaded from the session into the tool set. */
export interface ToolDeps {
  model: string;
  observe?: ToolObserver;
  /** Records the user turn that motivated each draft/question (audit). */
  userRequestRef?: { current?: string };
  /** The reads of the turn in course. Without it a draft says they were not kept. */
  readsRef?: { current: TurnReads };
  askUser?: AskUserFn;
  /**
   * Harness hook: fires when the agent successfully creates a draft. The
   * ingest pipeline uses it to decide auto-post by thresholds.
   */
  onDraftCreated?: (info: DraftCreatedInfo) => void;
  /** The CFDI pre-registration a draft is born bound to (#318); system-set, never model input. */
  draftOrigin?: () => string | undefined;
  /** The resumed session this provider does not receive; `session_search` leaves it out and says so (MNE-001-392). */
  withheldSession?: () => string | undefined;
}
