import { describe, expect, it } from 'vitest';
import { compareRuns } from './compare';
import { ok, record, report } from './fixtures';
import { checkGates, COMMENT_MARKER, gateLines, prComment } from './gates';

/** Ten fix cases, `passing` of them passing, plus `noChange` no-change cases that pass. */
const run = (passing: number, noChange = 0) =>
  report([
    ...Array.from({ length: 10 }, (_, i) =>
      record(`f${i}`, i < passing ? {} : { scores: { ...ok, resolved: false }, pass: false }),
    ),
    ...Array.from({ length: noChange }, (_, i) =>
      record(`n${i}`, { expected: 'no_change_needed' }),
    ),
  ]);
const gate = (check: ReturnType<typeof checkGates>, name: string) =>
  check.gates.find((g) => g.name === name)!;

describe('checkGates', () => {
  it('passes a run that meets every threshold', () => {
    const check = checkGates(run(9, 10));
    expect(check.verdict).toBe('pass');
    expect(gate(check, 'Pass rate').ok).toBe(true);
    expect(gate(check, 'No-change accuracy').ok).toBe(true);
  });

  it('fails below the pass rate', () => {
    const check = checkGates(run(6));
    expect(gate(check, 'Pass rate')).toMatchObject({ ok: false, actual: '60.0% (6/10)' });
    expect(check.verdict).toBe('fail');
  });

  it('fails on any build break', () => {
    const r = report([record('a', { scores: { ...ok, buildSafe: false }, pass: false })]);
    expect(gate(checkGates(r), 'Build breaks').ok).toBe(false);
  });

  it('fails no-change accuracy under 90%', () => {
    const r = report([
      ...Array.from({ length: 9 }, (_, i) => record(`n${i}`, { expected: 'no_change_needed' })),
      record('bad', { expected: 'no_change_needed', outcome: 'fix', pass: false }),
      record('bad2', { expected: 'no_change_needed', outcome: 'fix', pass: false }),
    ]);
    expect(gate(checkGates(r), 'No-change accuracy').ok).toBe(false);
  });

  it('judges no-change accuracy only when there are no-change cases', () => {
    expect(gate(checkGates(run(10)), 'No-change accuracy').ok).toBeNull();
  });

  it('fails a drop of more than 5 points against main, and allows 5', () => {
    const main = run(10);
    expect(
      gate(checkGates(run(9), { comparison: compareRuns(main, run(9)) }), 'Drop versus main'),
    ).toMatchObject({ ok: false, actual: '-10.0 pts' });
    const twenty = (passing: number) =>
      report(
        Array.from({ length: 20 }, (_, i) =>
          record(`c${i}`, i < passing ? {} : { scores: { ...ok, resolved: false }, pass: false }),
        ),
      );
    const check = checkGates(twenty(19), { comparison: compareRuns(twenty(20), twenty(19)) });
    expect(gate(check, 'Drop versus main')).toMatchObject({ ok: true, actual: '-5.0 pts' });
  });

  it('has nothing to judge for the drop without a main run', () => {
    expect(gate(checkGates(run(10)), 'Drop versus main')).toMatchObject({
      ok: null,
      actual: 'no main run to compare',
    });
  });

  it('only warns when spend passes the cap', () => {
    const check = checkGates(report([record('a')], { spentUsd: 1.5 }), { maxSpendUsd: 1 });
    expect(gate(check, 'Spend')).toMatchObject({ ok: false, blocks: false });
    expect(check.verdict).toBe('pass');
  });

  it('reports a run stopped at its cap as incomplete, not failed (#17)', () => {
    const r = report([record('a', { scores: { ...ok, buildSafe: false }, pass: false })], {
      incomplete: { reason: 'stopped at the $1.00 cost cap', casesRun: 1, casesPlanned: 15 },
    });
    expect(checkGates(r).verdict).toBe('incomplete');
  });
});

describe('gateLines', () => {
  it('prints the verdict and each gate', () => {
    const lines = gateLines(checkGates(run(6)));
    expect(lines[0]).toBe('Eval gates: FAIL');
    expect(lines.find((l) => l.includes('Pass rate'))).toContain('FAIL');
  });
});

describe('prComment', () => {
  it('shows the verdict, the gates and the diff by category against main', () => {
    const main = report([record('a', { category: 'forms' }), record('b', { category: 'aria' })]);
    const head = report([
      record('a', { category: 'forms' }),
      record('b', { category: 'aria', scores: { ...ok, resolved: false }, pass: false }),
    ]);
    const comparison = compareRuns(main, head);
    const body = prComment(head, checkGates(head, { comparison }), {
      comparison,
      baseLabel: 'main (abc1234)',
      tier: 'smoke',
    });
    expect(body.startsWith(COMMENT_MARKER)).toBe(true);
    expect(body).toContain('## Evals (smoke tier): failed');
    expect(body).toContain('| Drop versus main | ≤ 5 pts | -50.0 pts | ❌ blocks merge |');
    expect(body).toContain('| aria | 1/1 | 0/1 | -100.0 pts |');
    expect(body).toContain('- **regressed** `b`: (a) resolved: true -> false');
  });

  it('says when there is no main run, and when a run is incomplete', () => {
    const head = report([record('a')], {
      incomplete: { reason: 'stopped at the $1.00 cost cap', casesRun: 1, casesPlanned: 15 },
    });
    const body = prComment(head, checkGates(head));
    expect(body).toContain('## Evals: incomplete');
    expect(body).toContain('**Incomplete:** 1 of 15 cases ran');
    expect(body).toContain('No run on main to compare against yet.');
  });
});
