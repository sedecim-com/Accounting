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
  requireExplicitEntity,
  useEntity,
  readState,
  writeState,
  clearActiveEntity,
  statePath,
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
  type OptionByKeyOptions,
  type ArgumentByKeyOptions,
} from './help.js';

export { type KeyedMessage, type KeyedLine } from './exit.js';
export * from './cli-error.js';
export { renderKeyed } from './render-keyed.js';
export {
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
 */
const STATUS_TO_EXIT: Record<number, ExitCodeValue> = {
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
};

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
