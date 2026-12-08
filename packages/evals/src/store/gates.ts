// The merge gates for an eval run, and the PR comment that reports them (#17).
// Pure, like compare.ts: the CI job calls them through gate-run.ts. The
// thresholds are the plan's starting values ("Eval design", Thresholds), to be
// tuned after the first full run in M2.
import type { RunReport } from '../runner/report.ts';
import { formatDelta, formatValue, type RunComparison } from './compare.ts';

export const THRESHOLDS = {
  /** Overall pass rate: 70% in M2, 85% by M5. */
  passRate: 0.7,
  /** The most the pass rate may drop against the latest main run, in points. */
  maxDropPoints: 5,
  /** Patches that break tsc, ESLint or the case's test. */
  maxBuildBreaks: 0,
  noChangeAccuracy: 0.9,
} as const;

export interface Gate {
  name: string;
  threshold: string;
  actual: string;
  /** Null when there's nothing to judge: no main run, no no-change cases, no cap. */
  ok: boolean | null;
  /** A blocking gate fails the check; the others only warn. */
  blocks: boolean;
}

/**
 * - `pass`: every blocking gate passed, or had nothing to judge.
 * - `fail`: a blocking gate failed.
 * - `incomplete`: the run stopped at its cost cap. It's reported, not failed,
 *   because the cases it skipped might have passed (plan, tiers).
 */
export type Verdict = 'pass' | 'fail' | 'incomplete';

export interface GateCheck {
  verdict: Verdict;
  gates: Gate[];
}

const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

/**
 * Checks `head` against the plan's gates. `comparison` is head against the
 * latest main run, for the drop gate; without one that gate has nothing to
 * judge. `maxSpendUsd` is the tier's cost cap, for the cost warning.
 */
export function checkGates(
  head: RunReport,
  { comparison, maxSpendUsd }: { comparison?: RunComparison; maxSpendUsd?: number } = {},
): GateCheck {
  const t = head.totals;
  const noChange = t.byExpected.no_change_needed;
  const drop = comparison?.metrics.find((m) => m.name === 'pass rate')?.delta ?? null;
  const spent = head.spentUsd;

  const gates: Gate[] = [
    {
      name: 'Pass rate',
      threshold: `≥ ${pct(THRESHOLDS.passRate)}`,
      actual: t.cases === 0 ? 'no cases' : `${pct(t.passRate)} (${t.passed}/${t.cases})`,
      ok: t.cases === 0 ? null : t.passRate >= THRESHOLDS.passRate,
      blocks: true,
    },
    {
      name: 'Drop versus main',
      threshold: `≤ ${THRESHOLDS.maxDropPoints} pts`,
      actual: drop === null ? 'no main run to compare' : formatDelta('rate', drop) || '0',
      ok: drop === null ? null : drop >= -THRESHOLDS.maxDropPoints,
      blocks: true,
    },
    {
      name: 'Build breaks',
      threshold: String(THRESHOLDS.maxBuildBreaks),
      actual: String(t.buildBreaks),
      ok: t.buildBreaks <= THRESHOLDS.maxBuildBreaks,
      blocks: true,
    },
    {
      name: 'No-change accuracy',
      threshold: `≥ ${pct(THRESHOLDS.noChangeAccuracy)}`,
      actual:
        !noChange || noChange.cases === 0
          ? 'no no-change cases'
          : `${pct(noChange.passed / noChange.cases)} (${noChange.passed}/${noChange.cases})`,
      ok:
        !noChange || noChange.cases === 0
          ? null
          : noChange.passed / noChange.cases >= THRESHOLDS.noChangeAccuracy,
      blocks: true,
    },
    {
      name: 'Spend',
      threshold: maxSpendUsd === undefined ? 'no cap' : `≤ $${maxSpendUsd.toFixed(2)} per run`,
      actual: spent === undefined ? 'not recorded' : `$${spent.toFixed(4)}`,
      ok: maxSpendUsd === undefined || spent === undefined ? null : spent <= maxSpendUsd,
      blocks: false,
    },
    {
      name: 'p95 latency',
      threshold: 'tracked',
      actual: `${t.latencyMs.p95}ms`,
      ok: null,
      blocks: false,
    },
  ];

  const verdict: Verdict = head.incomplete
    ? 'incomplete'
    : gates.some((g) => g.blocks && g.ok === false)
      ? 'fail'
      : 'pass';
  return { verdict, gates };
}

const mark = (g: Gate) =>
  g.ok === null ? '–' : g.ok ? '✅' : g.blocks ? '❌ blocks merge' : '⚠️ warning';

/** The gates as lines to print in the job log. */
export function gateLines({ verdict, gates }: GateCheck): string[] {
  const width = Math.max(...gates.map((g) => g.name.length));
  return [
    `Eval gates: ${verdict.toUpperCase()}`,
    ...gates.map(
      (g) =>
        `  ${g.name.padEnd(width)}  ${g.ok === null ? 'n/a ' : g.ok ? 'ok  ' : g.blocks ? 'FAIL' : 'warn'}  ${g.actual} (${g.threshold})`,
    ),
  ];
}

/** Marks the bot's comment so CI can find it and update it in place. */
export const COMMENT_MARKER = '<!-- curbcut-evals -->';

/**
 * The PR comment: the verdict, the gates, and the score diff against main by
 * metric, by category, and case by case. `baseLabel` names the main run.
 */
export function prComment(
  head: RunReport,
  check: GateCheck,
  {
    comparison,
    baseLabel = 'main',
    tier,
  }: { comparison?: RunComparison; baseLabel?: string; tier?: string } = {},
): string {
  const title = { pass: 'passed', fail: 'failed', incomplete: 'incomplete' }[check.verdict];
  const out = [
    COMMENT_MARKER,
    `## Evals${tier ? ` (${tier} tier)` : ''}: ${title}`,
    '',
    `Dataset v${head.datasetVersion}, model \`${head.model}\`, prompt \`${head.promptVersion}\`` +
      (head.llmMode ? `, \`LLM_MODE=${head.llmMode}\`` : '') +
      `: ${head.totals.cases} cases, ` +
      (head.spentUsd === undefined ? '' : `$${head.spentUsd.toFixed(4)} spent, `) +
      `$${head.totals.costUsd.toFixed(4)} at current prices.`,
  ];
  if (head.incomplete) {
    const { casesRun, casesPlanned, reason } = head.incomplete;
    out.push(
      '',
      `**Incomplete:** ${casesRun} of ${casesPlanned} cases ran (${reason}). The gates below cover only those cases and don't block merge.`,
    );
  }
  out.push(
    '',
    '| Gate | Threshold | This run | |',
    '| --- | --- | --- | --- |',
    ...check.gates.map((g) => `| ${g.name} | ${g.threshold} | ${g.actual} | ${mark(g)} |`),
  );

  if (!comparison) {
    out.push('', `No run on ${baseLabel} to compare against yet.`);
    return out.join('\n');
  }
  out.push(
    '',
    `### Against ${baseLabel}`,
    '',
    `${comparison.sharedCases} shared cases.` +
      (comparison.onlyInHead.length > 0 ? ` New here: ${comparison.onlyInHead.length}.` : ''),
    '',
    '| Metric | main | This PR | Change |',
    '| --- | ---: | ---: | ---: |',
    ...comparison.metrics.map(
      (m) =>
        `| ${m.name} | ${formatValue(m.unit, m.base)} | ${formatValue(m.unit, m.head)} | ${formatDelta(m.unit, m.delta)} |`,
    ),
    '',
    '| Category | main | This PR | Change |',
    '| --- | ---: | ---: | ---: |',
    ...comparison.categories.map(
      (k) =>
        `| ${k.category} | ${k.base.passed}/${k.base.cases} | ${k.head.passed}/${k.head.cases} | ${formatDelta('rate', k.delta)} |`,
    ),
  );
  if (comparison.cases.length === 0) {
    out.push('', 'No case changed.');
  } else {
    out.push(
      '',
      '<details><summary>Cases that changed</summary>',
      '',
      ...comparison.cases.map(
        (d) =>
          `- **${d.change}** \`${d.caseId}\`${d.details.length > 0 ? `: ${d.details.join('; ')}` : ''}`,
      ),
      '',
      '</details>',
    );
  }
  return out.join('\n');
}
