import { describe, it, expect } from 'vitest';

import { EXIT_TO_STATUS, STATUS_TO_EXIT, exitCodeFor, ExitCode, type ExitCodeValue } from '../../../src/cli/kernel/index.js';

// MNE-001-702 (#952, stage 1). The status → exit table is what the CLI uses to
// exit on a domain error; its inverse is what a gateway uses to answer a
// command's exit code with an HTTP status. These cases hold the two together.

const ALL_CODES = Object.values(ExitCode) as ExitCodeValue[];

describe('exit code ↔ HTTP status table', () => {
  it('every exit code with a status goes back to itself (round trip)', () => {
    const image = new Set(Object.values(STATUS_TO_EXIT));
    expect(Object.keys(EXIT_TO_STATUS).map(Number).sort((a, b) => a - b)).toEqual(
      [...image].sort((a, b) => a - b)
    );
    for (const code of image) {
      const status = EXIT_TO_STATUS[code];
      expect(status, `exit ${code}`).toBeDefined();
      expect(STATUS_TO_EXIT[status as number], `exit ${code} → ${status}`).toBe(code);
    }
  });

  it('the codes that no status produces have no inverse', () => {
    const withoutStatus = ALL_CODES.filter((c) => EXIT_TO_STATUS[c] === undefined);
    expect(withoutStatus.sort((a, b) => a - b)).toEqual([
      ExitCode.OK,
      ExitCode.FAILURE,
      ExitCode.ABORTED,
      ExitCode.NEEDS_HUMAN,
      ExitCode.INTERRUPTED,
    ]);
  });

  it('the statuses that share a code invert to the chosen one: 403 and 502', () => {
    expect(STATUS_TO_EXIT[401]).toBe(ExitCode.PERMISSION);
    expect(STATUS_TO_EXIT[403]).toBe(ExitCode.PERMISSION);
    expect(EXIT_TO_STATUS[ExitCode.PERMISSION]).toBe(403);
    for (const s of [502, 503, 504]) expect(STATUS_TO_EXIT[s]).toBe(ExitCode.EXTERNAL_FAILED);
    expect(EXIT_TO_STATUS[ExitCode.EXTERNAL_FAILED]).toBe(502);
  });

  it('pins the whole inverse', () => {
    expect(EXIT_TO_STATUS).toEqual({
      [ExitCode.USAGE]: 400,
      [ExitCode.NOT_FOUND]: 404,
      [ExitCode.VALIDATION]: 422,
      [ExitCode.BLOCKED]: 423,
      [ExitCode.CONFLICT]: 409,
      [ExitCode.PERMISSION]: 403,
      [ExitCode.EXTERNAL_FAILED]: 502,
      [ExitCode.EXTERNAL_REJECTED]: 424,
    });
  });

  it('both tables are frozen, so an importer cannot change what exitCodeFor returns', () => {
    expect(STATUS_TO_EXIT).toBeTypeOf('object');
    expect(EXIT_TO_STATUS).toBeTypeOf('object');
    expect(Object.isFrozen(STATUS_TO_EXIT)).toBe(true);
    expect(Object.isFrozen(EXIT_TO_STATUS)).toBe(true);
  });

  it('exitCodeFor keeps its behaviour, status by status', () => {
    const expected: Array<[number, ExitCodeValue]> = [
      [400, ExitCode.USAGE],
      [401, ExitCode.PERMISSION],
      [403, ExitCode.PERMISSION],
      [404, ExitCode.NOT_FOUND],
      [409, ExitCode.CONFLICT],
      [422, ExitCode.VALIDATION],
      [423, ExitCode.BLOCKED],
      [424, ExitCode.EXTERNAL_REJECTED],
      [502, ExitCode.EXTERNAL_FAILED],
      [503, ExitCode.EXTERNAL_FAILED],
      [504, ExitCode.EXTERNAL_FAILED],
      [500, ExitCode.FAILURE],
      [200, ExitCode.FAILURE],
    ];
    for (const [statusCode, code] of expected) expect(exitCodeFor({ statusCode }), `${statusCode}`).toBe(code);
    expect(exitCodeFor({ statusCode: '404' })).toBe(ExitCode.FAILURE);
    expect(exitCodeFor(null)).toBe(ExitCode.FAILURE);
    expect(exitCodeFor(new Error('x'))).toBe(ExitCode.FAILURE);
  });
});
