// Checks a run against the merge gates and writes the PR comment (#17).
//
//   npm run evals:gate -- <report.json> [--base <report.json|run id|main>]
//                         [--max-spend <usd>] [--tier <name>] [--comment <out.md>]
//
// --base is the run to compare against for the drop gate and the score diff:
// a report file, a stored run's id, or `main` for the latest main run with the
// report's dataset version (needs DATABASE_URL). Without it, the drop gate
// has nothing to judge. Exits 1 when a blocking gate fails (a capped run
// still fails on a build break or when no cases ran), 0 when the run passes
// or is incomplete (stopped at its cost cap), 2 on bad arguments.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { Db } from '@curbcut/db';
import { RunReport } from '../runner/report.ts';
import { compareRuns, type RunComparison } from './compare.ts';
import { checkGates, gateLines, prComment } from './gates.ts';

const cwd = process.env.INIT_CWD ?? process.cwd();
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    base: { type: 'string' },
    'max-spend': { type: 'string' },
    tier: { type: 'string' },
    comment: { type: 'string' },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

if (positionals.length !== 1) {
  fail(
    'Usage: evals:gate <report.json> [--base <report|run id|main>] [--max-spend <usd>] [--tier <name>] [--comment <out.md>]',
  );
}
const maxSpendUsd = values['max-spend'] === undefined ? undefined : Number(values['max-spend']);
// `Number('')` is 0, so an empty value has to be caught by hand.
if (maxSpendUsd !== undefined && (values['max-spend']!.trim() === '' || !(maxSpendUsd >= 0))) {
  fail(`--max-spend must be a number of dollars, not ${values['max-spend']}`);
}

function readReport(arg: string): RunReport {
  try {
    return RunReport.parse(JSON.parse(readFileSync(resolve(cwd, arg), 'utf8')));
  } catch (e) {
    fail(`Can't read ${arg}: ${(e as Error).message}`);
  }
}

const head = readReport(positionals[0]!);

/** The base run and its label, from a file or the database. */
async function loadBase(arg: string): Promise<{ label: string; report: RunReport } | undefined> {
  if (existsSync(resolve(cwd, arg))) return { label: basename(arg), report: readReport(arg) };
  if (!process.env.DATABASE_URL) {
    fail(`No report file called ${arg}, and DATABASE_URL isn't set to look up a stored run.`);
  }
  // Imported only here, so a file-to-file check never needs a database.
  const { createDb } = await import('@curbcut/db');
  const { latestRun, loadRun } = await import('./runs.ts');
  const db: Db = createDb();
  try {
    if (arg === 'main') {
      const run = await latestRun(db, head.datasetVersion);
      return run && { label: `main (${run.gitSha.slice(0, 7)})`, report: run.report };
    }
    const run = await loadRun(db, arg);
    if (!run) fail(`No report file or stored run called ${arg}`);
    return {
      label: `run ${arg.slice(0, 8)} (${run.branch} @ ${run.gitSha.slice(0, 7)})`,
      report: run.report,
    };
  } finally {
    await db.$client.end();
  }
}

const base = values.base ? await loadBase(values.base) : undefined;
let comparison: RunComparison | undefined;
if (base) {
  try {
    comparison = compareRuns(base.report, head);
  } catch (e) {
    fail(`Can't compare: ${(e as Error).message}`);
  }
}

const check = checkGates(head, { comparison, maxSpendUsd });
console.log(gateLines(check).join('\n'));
if (values.base && !base) console.log(`No run on main for dataset v${head.datasetVersion} yet.`);
if (values.comment) {
  const body = prComment(head, check, { comparison, baseLabel: base?.label, tier: values.tier });
  writeFileSync(resolve(cwd, values.comment), `${body}\n`);
}
process.exit(check.verdict === 'fail' ? 1 : 0);
