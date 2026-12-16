// Runs a fixer over the eval dataset and scores each case (#13):
// (a) resolved, (b) build safe, (c) scoped, (e) cost and latency, and with
// --judge (d) an LLM judge (#15). Prints a summary table and writes a JSON
// report.
//
//   npm run evals -- --reference          harness self-check: every case should pass
//   npm run evals -- --rescore <report>   re-score a saved run for free
//   npm run evals -- --judge              also score fixes with the judge (LLM_MODE applies)
//   npm run evals -- --replay             run proposeFix on recorded responses, for free
//   npm run evals -- --case <id> ...      only these cases
//   npm run evals -- --tag smoke          only cases with this tag (the smoke tier)
//   npm run evals -- --max-spend <usd>    stop at this spend, reported as incomplete (#17)
//   npm run evals -- --out <path>         where to write the report
//
// The judge is opt-in because it calls the model: in the default replay mode
// it needs recordings in LLM_RECORDINGS_DIR, and live or record mode spends
// money. A rescore drops the recorded judge scores unless --judge is given.
//
// Without --reference or --rescore it runs the live fixer, which calls
// proposeFix from @curbcut/agent (#9). LLM_MODE picks live, record or replay
// (the default outside production); see live.ts. --replay forces replay,
// for the judge too, whatever LLM_MODE says. Needs Chromium:
// `npx playwright install chromium`.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { PatchProposal, type EvalResult, type EvalScores } from '@curbcut/core';
import { createPatch } from 'diff';
import { z } from 'zod';
import { validateDataset, type LoadedCase } from '../dataset/dataset.ts';
import { scoreBuilds, type BuildCheck } from '../scorers/build.ts';
import { judgeFix, judgeInput } from '../scorers/judge.ts';
import { scanPages, scoreResolved, type Page } from '../scorers/resolved.ts';
import { scoreScoped } from '../scorers/scoped.ts';
import { referenceFixer, rescoreFixer, type Fixer } from './fixers.ts';
import type { UsageLedger } from '@curbcut/agent';
import { createCallGuard, createEvalLLM, type EvalLLM } from './llm.ts';
import type { LiveFixer } from './live.ts';
import { applyDiff } from './patch.ts';
import {
  JUDGE_PASS_SCORE,
  RunReport,
  passed,
  summaryLines,
  totals,
  type CaseRecord,
  type RunMode,
} from './report.ts';

const evalsRoot = fileURLToPath(new URL('../../', import.meta.url));
// npm runs workspace scripts from the package; paths on the command line are
// relative to where it was run.
const cwd = process.env.INIT_CWD ?? process.cwd();
const { values } = parseArgs({
  options: {
    reference: { type: 'boolean', default: false },
    rescore: { type: 'string' },
    judge: { type: 'boolean', default: false },
    replay: { type: 'boolean', default: false },
    case: { type: 'string', multiple: true },
    tag: { type: 'string' },
    'max-spend': { type: 'string' },
    out: { type: 'string' },
  },
});

let mode: RunMode;
let fixer: Fixer;
/** The live fixer's ledger, which the judge shares so one guard sees all the run's spend. */
let liveLedger: UsageLedger | undefined;
let llmMode: LiveFixer['llmMode'] | undefined;
if ([values.reference, values.rescore !== undefined, values.replay].filter(Boolean).length > 1) {
  console.error('Use only one of --reference, --rescore and --replay.');
  process.exit(2);
} else if (values.reference) {
  mode = 'reference';
  fixer = referenceFixer;
} else if (values.rescore) {
  mode = 'rescore';
  try {
    fixer = rescoreFixer(resolve(cwd, values.rescore));
  } catch (e) {
    console.error(`Can't rescore ${values.rescore}: ${(e as Error).message}`);
    process.exit(2);
  }
} else {
  mode = 'live';
  // Imported only here, so --reference and --rescore never load agent code.
  const { liveFixer } = await import('./live.ts');
  try {
    const live = await liveFixer({
      runId: `eval-${new Date().toISOString()}`,
      recordingsDir: join(evalsRoot, 'recordings'),
      mode: values.replay ? 'replay' : undefined,
    });
    const spend =
      live.priorSpendUsd === undefined
        ? ''
        : `, $${live.priorSpendUsd.toFixed(2)} spent this month before this run`;
    console.log(
      `Live fixer: ${live.model}, prompt ${live.promptVersion}, LLM_MODE=${live.llmMode}${spend}`,
    );
    fixer = live;
    liveLedger = live.ledger;
    llmMode = live.llmMode;
  } catch (e) {
    console.error(`Can't start the live fixer: ${(e as Error).message}`);
    process.exit(2);
  }
}

// Set up the judge before any work, so a missing key or recordings directory
// fails now rather than after the fixer has run.
let llm: EvalLLM | undefined;
if (values.judge) {
  try {
    llm = createEvalLLM({ ledger: liveLedger, mode: values.replay ? 'replay' : undefined });
  } catch (e) {
    console.error(`Can't run the judge: ${(e as Error).message}`);
    process.exit(2);
  }
}

const { manifest, cases: allCases, errors } = validateDataset(join(evalsRoot, 'dataset'));
if (!manifest || errors.length > 0) {
  console.error(`The dataset is invalid; run npm run evals:validate.\n  ${errors.join('\n  ')}`);
  process.exit(1);
}
const datasetVersion = manifest.datasetVersion;
const unknown = (values.case ?? []).filter((id) => !allCases.some((c) => c.case.id === id));
if (unknown.length > 0) {
  console.error(`Unknown case(s): ${unknown.join(', ')}`);
  process.exit(2);
}
const cases = allCases
  .filter((c) => !values.case || values.case.includes(c.case.id))
  .filter((c) => !values.tag || c.case.tags.includes(values.tag));
if (cases.length === 0) {
  console.error(`No cases match${values.tag ? ` the tag ${values.tag}` : ''}.`);
  process.exit(2);
}
// A tier's cost cap (#17): no new case starts once the run has spent this
// much. Checked between cases, so a run can pass it by one case's spend.
// It counts the fixer's spend: --judge runs after every fix and isn't capped.
const maxSpend = values['max-spend'] === undefined ? undefined : Number(values['max-spend']);
// `Number('')` is 0, so an empty value has to be caught by hand.
if (maxSpend !== undefined && (values['max-spend']!.trim() === '' || !(maxSpend >= 0))) {
  console.error(`--max-spend must be a number of dollars, not ${values['max-spend']}`);
  process.exit(2);
}
let incomplete: RunReport['incomplete'];

/** A case on its way through the scorers. */
type Work = {
  loaded: LoadedCase;
  input: string;
  costUsd: number;
  spentUsd: number;
  latencyMs: number;
  notes: string[];
  proposal?: PatchProposal;
  error?: string;
  /** Set when the proposal is a fix whose diff applied. */
  patched?: string;
  scores: EvalScores;
  /** The judge's calls at current prices, replayed or not, so runs compare. */
  judgeCostUsd: number;
  /** What the judge's calls actually spent: 0 when replayed. */
  judgeSpentUsd: number;
};

// 1. Propose. Cases run one at a time so latency isn't skewed by contention.
const work: Work[] = [];
/** Cases with no recording: under --replay, the recordings are stale (#17). */
const replayMisses: string[] = [];
for (const loaded of cases) {
  const spent = work.reduce((sum, w) => sum + w.spentUsd, 0);
  if (maxSpend !== undefined && spent >= maxSpend) {
    incomplete = {
      reason: `stopped at the $${maxSpend.toFixed(2)} cost cap, $${spent.toFixed(4)} spent`,
      casesRun: work.length,
      casesPlanned: cases.length,
    };
    break;
  }
  const { case: c, dir } = loaded;
  const input = readFileSync(join(dir, 'input', c.filePath), 'utf8');
  const w: Work = {
    loaded,
    input,
    costUsd: 0,
    spentUsd: 0,
    latencyMs: 0,
    notes: [],
    scores: {},
    judgeCostUsd: 0,
    judgeSpentUsd: 0,
  };
  const started = performance.now();
  try {
    const r = await fixer.propose(c, input, dir, datasetVersion);
    w.costUsd = r.costUsd;
    w.spentUsd = r.spentUsd;
    w.latencyMs = r.latencyMs ?? Math.round(performance.now() - started);
    if ('error' in r) {
      w.error = r.error;
      if (r.replayMiss) replayMisses.push(c.id);
    } else {
      const parsed = PatchProposal.safeParse(r.proposal);
      if (parsed.success) w.proposal = parsed.data;
      else w.error = `proposal does not match PatchProposal:\n${z.prettifyError(parsed.error)}`;
    }
  } catch (e) {
    w.latencyMs = Math.round(performance.now() - started);
    w.error = (e as Error).message || String(e);
  }
  work.push(w);
}

// 2. Apply fixes and score (c). A diff for the wrong file, or one that
// doesn't apply, fails (a), (b) and (c): there's no patched file to check.
for (const w of work) {
  const p = w.proposal;
  if (!p) continue;
  if (p.outcome !== 'fix') {
    w.scores.scoped = true;
    continue;
  }
  const c = w.loaded.case;
  const applied =
    p.filePath === c.filePath
      ? applyDiff(w.input, p.diff, c.filePath)
      : { ok: false as const, error: `diff patches ${p.filePath}, not ${c.filePath}` };
  if (!applied.ok) {
    w.scores = { resolved: false, buildSafe: false, scoped: false };
    w.notes.push(applied.error);
    continue;
  }
  w.patched = applied.text;
  const scoped = scoreScoped(c, w.input, applied.text);
  w.scores.scoped = scoped.pass;
  w.notes.push(...scoped.notes);
}

// 3. Score (b) and (a) on the patched files, in scratch space under the
// package so the harness resolves react from the workspace.
const patchedWork = work.filter((w) => w.patched !== undefined);
const scratchParent = join(evalsRoot, '.eval-tmp');
mkdirSync(scratchParent, { recursive: true });
const scratch = mkdtempSync(join(scratchParent, 'run-'));
let axeVersion: string | undefined;
try {
  const checks: BuildCheck[] = patchedWork.map((w) => {
    const c = w.loaded.case;
    const testPath = join(w.loaded.dir, 'test.tsx');
    return {
      key: c.id,
      filePath: c.filePath,
      input: w.input,
      patched: w.patched!,
      testPath: existsSync(testPath) ? testPath : undefined,
      targetRule: c.issue.ruleId,
    };
  });
  const builds = await scoreBuilds(join(scratch, 'build'), checks);

  const pages: Page[] = patchedWork.flatMap((w) => {
    const { id, filePath } = w.loaded.case;
    return [
      { key: `${id}/input`, filePath, source: w.input },
      { key: `${id}/patched`, filePath, source: w.patched! },
    ];
  });
  const scanned = pages.length > 0 ? await scanPages(join(scratch, 'pages'), pages) : undefined;
  axeVersion = scanned?.axeVersion;

  for (const w of patchedWork) {
    const c = w.loaded.case;
    const build = builds.get(c.id)!;
    w.scores.buildSafe = build.pass;
    w.notes.push(...build.notes);
    const resolved = scoreResolved(
      c.issue.ruleId,
      c.expectedOutcome,
      scanned!.scans.get(`${c.id}/input`)!,
      scanned!.scans.get(`${c.id}/patched`)!,
    );
    w.scores.resolved = resolved.pass;
    w.notes.push(...resolved.notes);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

// 4. Judge (d), with --judge: every fix case whose diff applied, so a judge
// score is there to trend even when (a) to (c) already failed it. A failed
// call is a note, and the case fails without a judge score. An account-wide
// error (the budget, the console spend limit) stops the calls for the rest.
let judgeStopped: string | undefined;
if (llm) {
  const guard = createCallGuard();
  try {
    for (const w of patchedWork) {
      const c = w.loaded.case;
      if (c.expectedOutcome !== 'fix' || w.proposal?.outcome !== 'fix') continue;
      if (guard.stopped) {
        w.notes.push('judge: not run, the judge stopped early (reason at the end)');
        continue;
      }
      const expectedPath = join(w.loaded.dir, 'expected', c.filePath);
      const referenceDiff = existsSync(expectedPath)
        ? createPatch(c.filePath, w.input, readFileSync(expectedPath, 'utf8'))
        : undefined;
      const input = judgeInput(c, w.input, w.proposal.diff, {
        explanation: w.proposal.explanation,
        referenceDiff,
      });
      try {
        const judged = await judgeFix(llm.provider, input, llm.context);
        guard.succeeded();
        w.scores.judge = judged.judgement;
        w.judgeCostUsd = judged.recordedCostUsd;
        w.judgeSpentUsd = judged.costUsd;
        if (judged.judgement.score < JUDGE_PASS_SCORE) {
          w.notes.push(`judge: ${judged.judgement.score}/5: ${judged.judgement.reason}`);
        }
      } catch (e) {
        guard.failed(e);
        w.notes.push(`judge: ${(e as Error).message || String(e)}`);
      }
    }
  } finally {
    await llm.close();
  }
  judgeStopped = guard.stopped;
}

// 5. Report.
const records: CaseRecord[] = work.map((w) => {
  const c = w.loaded.case;
  const base = {
    caseId: c.id,
    datasetVersion,
    caseVersion: c.version,
    costUsd: w.costUsd,
    latencyMs: w.latencyMs,
    model: fixer.model,
    promptVersion: fixer.promptVersion,
  };
  const result: EvalResult =
    w.proposal === undefined
      ? { ...base, outcome: 'error', error: w.error ?? 'no proposal' }
      : {
          ...base,
          outcome: w.proposal.outcome,
          outcomeCorrect: w.proposal.outcome === c.expectedOutcome,
          scores: w.scores,
        };
  const notes = result.outcome === 'error' ? [`error: ${result.error}`] : [...w.notes];
  if (result.outcome !== 'error' && !result.outcomeCorrect) {
    notes.unshift(`outcome: expected ${c.expectedOutcome}, got ${result.outcome}`);
  }
  return {
    result,
    expectedOutcome: c.expectedOutcome,
    category: c.category,
    pass: passed(c.expectedOutcome, result, { judged: values.judge }),
    proposal: w.proposal,
    notes,
    ...(w.judgeCostUsd > 0 && { judgeCostUsd: w.judgeCostUsd }),
  };
});

const createdAt = new Date().toISOString();
// Parsed here so a malformed report fails this run, not a later --rescore.
const report = RunReport.parse({
  createdAt,
  mode,
  datasetVersion,
  model: fixer.model,
  promptVersion: fixer.promptVersion,
  axeVersion,
  judged: values.judge,
  llmMode,
  // The fixer's and the judge's real spend: what the budget counts once saved.
  spentUsd: work.reduce((sum, w) => sum + w.spentUsd + w.judgeSpentUsd, 0),
  incomplete,
  totals: totals(records),
  cases: records,
});
const out = resolve(
  cwd,
  values.out ?? join(evalsRoot, 'reports', `${createdAt.replaceAll(/[:.]/g, '-')}-${mode}.json`),
);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);

console.log(summaryLines(report).join('\n'));
if (judgeStopped) console.log(`\nThe judge stopped early: ${judgeStopped}`);
const shown = relative(cwd, out);
console.log(`\nReport: ${shown.startsWith('..') ? out : shown}`);

// The reference fixer is a self-check: any failure is a harness or dataset bug.
if (mode === 'reference' && report.totals.passed < report.totals.cases) process.exit(1);
// CI's replay tier (#17): a case with no recording means a change to a prompt,
// the fix model or a case's input wasn't re-recorded. Scored failures don't
// fail this step; the threshold gates judge those.
if (values.replay && replayMisses.length > 0) {
  console.error(
    `\n${replayMisses.length} case(s) have no recording: ${replayMisses.join(', ')}.\n` +
      'Re-record in this PR: delete packages/evals/recordings, run LLM_MODE=record npm run evals, and commit what it writes.',
  );
  process.exit(1);
}
process.exit(0);
