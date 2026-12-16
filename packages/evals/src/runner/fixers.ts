// What the runner scores. The live fixer, in live.ts, calls `proposeFix` from
// @curbcut/agent (#9). For checking the harness itself there are two fixers
// that cost nothing:
//
// - reference: answers every case with its expected outcome, and fix cases
//   with the diff from input/ to expected/. Every case should pass; if one
//   doesn't, the harness or the case is wrong, not the agent.
// - rescore: returns the proposals saved in an earlier run's JSON report, so a
//   change to the scorers or the harness can be checked for free. It never
//   runs agent code; the live fixer with `LLM_MODE=replay` does, on recorded
//   responses.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PatchProposal, type EvalCase } from '@curbcut/core';
import { createPatch } from 'diff';
import { RunReport } from './report.ts';

export type FixerResult = (
  | { proposal: unknown }
  /**
   * A failure the fixer can still give metrics for (a recorded error).
   * `replayMiss`: the case has no recording, so its recordings are stale (#17).
   */
  | { error: string; replayMiss?: true }
) & {
  /**
   * What the case costs at current prices, scorer (e). In replay it's the
   * recorded calls' price, so replayed and live runs compare (`recordedCostUsd`).
   */
  costUsd: number;
  /**
   * Money actually spent: 0 for replayed or recorded-and-reused calls. Only
   * this counts toward the monthly budget once the run is saved (#16).
   */
  spentUsd: number;
  /** Set when the fixer knows better than the runner's wall clock (rescore). */
  latencyMs?: number;
};

export interface Fixer {
  model: string;
  promptVersion: string;
  /** `dir` is the case folder; only the reference fixer may look past input/. */
  propose(c: EvalCase, input: string, dir: string, datasetVersion: number): Promise<FixerResult>;
}

export const referenceFixer: Fixer = {
  model: 'reference',
  promptVersion: 'expected',
  propose(c, input, dir) {
    let proposal: PatchProposal;
    const explanation = 'Reference answer from the dataset.';
    if (c.expectedOutcome === 'fix') {
      const expected = readFileSync(join(dir, 'expected', c.filePath), 'utf8');
      const diff = createPatch(c.filePath, input, expected);
      proposal = { outcome: 'fix', filePath: c.filePath, diff, explanation, confidence: 1 };
    } else if (c.expectedOutcome === 'unsure') {
      proposal = { outcome: 'unsure', question: 'Reference question.', explanation, confidence: 1 };
    } else {
      proposal = { outcome: 'no_change_needed', explanation, confidence: 1 };
    }
    return Promise.resolve({ proposal, costUsd: 0, spentUsd: 0 });
  },
};

/** Returns the proposals in a saved report. Throws if the report doesn't parse. */
export function rescoreFixer(reportPath: string): Fixer {
  const report = RunReport.parse(JSON.parse(readFileSync(reportPath, 'utf8')));
  const byCase = new Map(report.cases.map((r) => [r.result.caseId, r]));
  return {
    model: report.model,
    promptVersion: report.promptVersion,
    // In a promise executor, so a stale or missing recording rejects like a live failure would.
    propose: (c, _input, _dir, datasetVersion) =>
      new Promise((resolve) => {
        const r = byCase.get(c.id);
        if (!r) throw new Error(`no recording for this case in ${reportPath}`);
        const { result } = r;
        // The recorded cost stays comparable; nothing is spent again.
        const metrics = { costUsd: result.costUsd, spentUsd: 0, latencyMs: result.latencyMs };
        // A case that changed since the recording would score a stale answer.
        if (result.caseVersion !== c.version || result.datasetVersion !== datasetVersion) {
          throw new Error(
            `recorded against case v${result.caseVersion} of dataset v${result.datasetVersion}, ` +
              `now case v${c.version} of dataset v${datasetVersion}`,
          );
        }
        if (result.outcome === 'error') resolve({ error: result.error, ...metrics });
        else if (!r.proposal) resolve({ error: 'recording has no proposal', ...metrics });
        else resolve({ proposal: r.proposal, ...metrics });
      }),
  };
}
