import {
  debug,
  getInput,
  info,
  setFailed,
  setOutput,
  setSecret,
  summary,
  warning,
} from '@actions/core';
import { run } from './run.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  try {
    await run({
      getInput: (name) => getInput(name),
      setOutput: (name, value) => setOutput(name, value),
      setSecret: (value) => setSecret(value),
      info: (msg) => info(msg),
      warning: (msg) => warning(msg),
      setFailed: (msg) => setFailed(msg),
      writeSummary: async (md) => {
        try {
          await summary.addRaw(md, true).write();
        } catch (err) {
          // A missing GITHUB_STEP_SUMMARY must never fail the verification run.
          debug(`Could not write the job summary: ${err && err.message}`);
        }
      },
      sleep,
    });
  } catch (err) {
    setFailed(err instanceof Error ? err.message : String(err));
  }
}

main();
