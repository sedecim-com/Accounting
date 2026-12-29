#!/usr/bin/env node
// Compatibility shim: canonical CLI entrypoint moved to src/cli/mnemosyne.ts.
export * from './mnemosyne.js';
import { runCli } from './mnemosyne.js';

if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  void runCli();
}
