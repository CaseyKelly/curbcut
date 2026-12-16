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
      gate(checkGates(run(9), { comparison: compareRuns(main, run(9)) }), 'Drop versus base'),
    ).toMatchObject({ ok: false, actual: '-10.0 pts' });
    const twenty = (passing: number) =>
      report(
        Array.from({ length: 20 }, (_, i) =>
          record(`c${i}`, i < passing ? {} : { scores: { ...ok, resolved: false }, pass: false }),
        ),
      );
    const check = checkGates(twenty(19), { comparison: compareRuns(twenty(20), twenty(19)) });
    expect(gate(check, 'Drop versus base')).toMatchObject({ ok: true, actual: '-5.0 pts' });
  });

  it('has nothing to judge for the drop without a base run', () => {
    expect(gate(checkGates(run(10)), 'Drop versus base')).toMatchObject({
      ok: null,
      actual: 'no base run to compare',
    });
  });

  it('has nothing to judge for the drop when no cases are shared', () => {
    const other = report([record('x')]);
    const check = checkGates(run(10), { comparison: compareRuns(other, run(10)) });
    expect(gate(check, 'Drop versus base')).toMatchObject({
      ok: null,
      actual: 'no cases in common with the base',
    });
  });

  it('shows no drop as 0', () => {
    const check = checkGates(run(10), { comparison: compareRuns(run(10), run(10)) });
    expect(gate(check, 'Drop versus base')).toMatchObject({ ok: true, actual: '0' });
  });

  it('only warns when spend passes the cap', () => {
    const check = checkGates(report([record('a')], { spentUsd: 1.5 }), { maxSpendUsd: 1 });
    expect(gate(check, 'Spend')).toMatchObject({ ok: false, blocks: false });
    expect(check.verdict).toBe('pass');
  });

  const capped = { reason: 'stopped at the $1.00 cost cap', casesRun: 10, casesPlanned: 15 };

  it('reports a capped run as incomplete, with its rate gates only warning (#17)', () => {
    const check = checkGates(report(run(6).cases, { incomplete: capped }));
    expect(gate(check, 'Pass rate')).toMatchObject({ ok: false, blocks: false });
    expect(check.verdict).toBe('incomplete');
  });

  it('still fails a capped run on a build break (#17)', () => {
    const r = report([record('a', { scores: { ...ok, buildSafe: false }, pass: false })], {
      incomplete: capped,
    });
    const check = checkGates(r);
    expect(gate(check, 'Build breaks')).toMatchObject({ ok: false, blocks: true });
    expect(check.verdict).toBe('fail');
  });

  it('fails a run with no cases, capped or not (#17)', () => {
    const none = report([], { incomplete: { ...capped, casesRun: 0 } });
    expect(gate(checkGates(none), 'Pass rate')).toMatchObject({
      ok: false,
      blocks: true,
      actual: 'no cases ran',
    });
    expect(checkGates(none).verdict).toBe('fail');
    expect(checkGates(report([])).verdict).toBe('fail');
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
    expect(body).toContain('| Drop versus base | ≤ 5 pts | -50.0 pts | ❌ blocks merge |');
    expect(body).toContain('### Against main (abc1234)');
    expect(body).toContain('| Metric | Base | This PR | Change |');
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
