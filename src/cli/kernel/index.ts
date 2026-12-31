// ============================================================
// CLI KERNEL
// The shared machinery every command is built from: the flag
// vocabulary, the output contract, the exit-code contract, the
// risk declaration that drives safety and agent permission, the
// active-entity context, and the closed verb list.
//
// Commands import from here and nowhere else for these concerns.
// That is what makes the consistency test (tests/cli/kernel/
// consistency.spec.ts) able to hold the surface together while
// many hands edit it.
// ============================================================

export {
  ExitCode,
  checkExitCode,
  batchExitCode,
  type ExitCodeValue,
} from './exit.js';

export {
  render,
  emit,
  legible,
  noteTruncation,
  refuseEmptyDestination,
  resetOutputTargets,
  resolveFormat,
  fieldNames,
  dateOnly,
  formatMoneyMx,
  FORMATS,
  SCHEMA_VERSION,
  ERROR_SCHEMA_NAME,
  ERROR_SCHEMA_VERSION,
  type Format,
  type Row,
  type RenderOptions,
} from './output.js';

export {
  withContext,
  withOutput,
  withSelection,
  withLimit,
  parsePositiveInt,
  withTime,
  withStrict,
  withForce,
  withNote,
  withReadFlags,
  globalsOf,
  FLAG_DICTIONARY,
  BANNED_FLAGS,
  RETIRED_OPTION_PREFIX,
} from './flags.js';

export {
  declareRisk,
  gateMutation,
  riskOf,
  allDeclarations,
  resetDeclarations,
  type Risk,
  type RiskDeclaration,
  type ResolvedRisk,
} from './risk.js';

export {
  resolveActiveEntity,
  entityOfOutput,
  typedOutputOption,
  requireExplicitEntity,
  useEntity,
  readState,
  writeState,
  clearActiveEntity,
  statePath,
  cachedEntityLocale,
  refreshEntityLanguage,
  followEntityLanguage,
  followCreatedEntity,
  type EntityResolution,
} from './entity-context.js';

export { VERBS, isVerb, OBJECTLESS_COMMANDS, LEGACY_PLURALS } from './vocabulary.js';

// I7 · El cromo traducido. Se re-exporta desde aquí por la misma razón que todo
// lo de arriba: quien registra un comando importa del kernel y de ningún otro
// sitio. `kernel/flags.ts` y `kernel/risk.ts` sí importan './help.js' directo —
// son vecinos dentro del kernel, y pasar por el índice sería un ciclo.
export {
  installHelpChrome,
  describeCommand,
  describeLastOption,
  describeOption,
  optionByKey,
  describeArgument,
  argumentByKey,
  helpKeyOf,
  englishOf,
  localizeCommanderError,
  commanderRefusal,
  type OptionByKeyOptions,
  type ArgumentByKeyOptions,
} from './help.js';

export { type KeyedMessage, type KeyedLine } from './exit.js';
export * from './cli-error.js';
export { renderKeyed } from './render-keyed.js';
export {
  outputFlagsOf,
  setErrorOutput,
  machineErrorOutput,
  resetErrorOutput,
  errorEnvelope,
  writeErrorEnvelope,
  type ErrorEnvelope,
  type ToldError,
} from './error-envelope.js';

import { ExitCode, type ExitCodeValue } from './exit.js';
import { CliError } from './cli-error.js';

/**
 * HTTP status → exit code, for the domain errors the service layer throws
 * (`AppError` and its subclasses in utils/errors.ts carry a `statusCode`).
 * The services were written for the REST surface and speak in status codes;
 * the CLI has its own contract, and this is the one place the two meet.
 * Duck-typed on `statusCode` so the kernel keeps no dependency on the
 * error hierarchy — and so any future error carrying one maps too.
 *
 * CONTRACT: exported, with its inverse EXIT_TO_STATUS, for the remote gateway
 * (#952). Frozen because exitCodeFor reads it: an importer that could write a
 * row would change the exit code of every command.
 */
export const STATUS_TO_EXIT: Readonly<Record<number, ExitCodeValue>> = Object.freeze({
  400: ExitCode.USAGE,
  401: ExitCode.PERMISSION,
  403: ExitCode.PERMISSION,
  404: ExitCode.NOT_FOUND,
  409: ExitCode.CONFLICT,
  422: ExitCode.VALIDATION,
  423: ExitCode.BLOCKED,
  // The external pair. 502/503/504 were mapped from the first day and no
  // error in the tree ever carried them, so the row was decoration: every
  // dead PAC, timed-out bank and unreachable Contalink left by the generic
  // 1. `ExternalServiceError` (502) is what finally walks through here.
  502: ExitCode.EXTERNAL_FAILED,
  503: ExitCode.EXTERNAL_FAILED,
  504: ExitCode.EXTERNAL_FAILED,
  // 424 Failed Dependency: the service answered and said NO. This is the
  // only door to 9, and 9 exists to stop a cron from blind-retrying a
  // refusal forever (a repeated SAT 5002 burns that period's request
  // budget permanently). `ExternalRejectedError` carries it.
  424: ExitCode.EXTERNAL_REJECTED,
});

/**
 * Exit code → HTTP status: the inverse of STATUS_TO_EXIT, which a gateway
 * needs to answer a command run on a server. It has one row per code that
 * some status produces, and `STATUS_TO_EXIT[EXIT_TO_STATUS[c]] === c` for
 * every row (tests/cli/kernel/exit-http-table.spec.ts). The codes no status
 * produces (0, 1, 10, 11, 130) have no row; the gateway decides those.
 *
 * NOTE: where several statuses share a code, the inverse picks one.
 * - 7 → 403, not 401. Exit 7 means a known person was refused (RLS, role,
 *   entity access, approval policy), which is 403. 401 means the request
 *   carries no valid identity, and per the owner's RS-2 answer on #952 the
 *   Sedecim gateway identifies the person before mnemosine sees the request.
 *   A 401 also owes a WWW-Authenticate header that an exit code cannot supply.
 * - 8 → 502, not 503 or 504. `ExternalServiceError` carries 502, and it is
 *   the only error in the tree that reaches this row, so the round trip of the
 *   status a service actually throws is exact. 503 would say the server itself
 *   is unavailable, and 504 claims a timeout that the exit code does not record.
 */
export const EXIT_TO_STATUS: Readonly<Partial<Record<ExitCodeValue, number>>> = Object.freeze({
  [ExitCode.USAGE]: 400,
  [ExitCode.NOT_FOUND]: 404,
  [ExitCode.VALIDATION]: 422,
  [ExitCode.BLOCKED]: 423,
  [ExitCode.CONFLICT]: 409,
  [ExitCode.PERMISSION]: 403,
  [ExitCode.EXTERNAL_FAILED]: 502,
  [ExitCode.EXTERNAL_REJECTED]: 424,
});

/**
 * The exit code an error should produce. A CliError carries its own; a domain
 * error is mapped from its status; anything else is an unmapped failure and
 * gets the generic code. Kept here so no command has to remember the mapping.
 */
export function exitCodeFor(err: unknown): ExitCodeValue {
  if (err instanceof CliError) return err.exitCode;
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  if (typeof status === 'number' && STATUS_TO_EXIT[status]) return STATUS_TO_EXIT[status];
  return ExitCode.FAILURE;
}
