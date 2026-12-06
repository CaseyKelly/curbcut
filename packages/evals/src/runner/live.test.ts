import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { MODELS, createMemoryLedger, createProvider, proposeFix } from '@curbcut/agent';
import { PatchProposal } from '@curbcut/core';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { validateDataset } from '../dataset/dataset';
import { liveFixer } from './live';

const root = new URL('../../dataset/', import.meta.url).pathname;
const { manifest, cases } = validateDataset(root);
const { case: c, dir } = cases.find((x) => x.case.id === 'area-alt-store-map')!;
const input = readFileSync(join(dir, 'input', c.filePath), 'utf8');

/** An answer whose edit never matches, so both attempts fail. */
const badAnswer = {
  outcome: 'fix',
  edits: [{ find: 'not in the file', replace: 'x' }],
  question: '',
  explanation: 'e',
  confidence: 0.5,
};
/** The case's expected fix: alt text on the area that lacks it. */
const goodAnswer = {
  ...badAnswer,
  edits: [
    {
      find: 'href="/departments/garden-tools" />',
      replace: 'href="/departments/garden-tools" alt="Garden tools" />',
    },
  ],
  confidence: 0.9,
};
const reply = (answer: object = badAnswer): Anthropic.Message =>
  ({
    id: 'm',
    type: 'message',
    role: 'assistant',
    model: MODELS.sonnet,
    content: [{ type: 'text', text: JSON.stringify(answer), citations: null }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    stop_details: null,
    container: null,
    usage: { input_tokens: 2_000, output_tokens: 300 },
  }) as Anthropic.Message;

describe('liveFixer', () => {
  const recordings = mkdtempSync(join(tmpdir(), 'live-fixer-'));
  afterAll(() => rmSync(recordings, { recursive: true, force: true }));
  afterEach(() => vi.unstubAllEnvs());

  it('prices a replayed failure from its recorded calls, with nothing spent', async () => {
    // Record a case that fails after its repair attempt: two calls.
    const recorder = createProvider({
      ledger: createMemoryLedger(),
      mode: 'record',
      recordingsDir: recordings,
      send: () => Promise.resolve(reply()),
    });
    const recorded = await proposeFix(
      { provider: recorder },
      { path: c.filePath, content: input },
      c.issue,
      { runId: 'r' },
    ).catch((e: unknown) => e);
    expect(recorded).toBeInstanceOf(Error);

    vi.stubEnv('LLM_MODE', 'replay');
    vi.stubEnv('DATABASE_URL', '');
    const fixer = await liveFixer({ runId: 'eval', recordingsDir: recordings });
    expect(fixer.llmMode).toBe('replay');
    const r = await fixer.propose(c, input, dir, manifest!.datasetVersion);
    expect(r).toMatchObject({ error: expect.stringContaining('repair') as string, spentUsd: 0 });
    // Two Sonnet calls of 2,000 in and 300 out at $2/$10 per million.
    expect(r.costUsd).toBeCloseTo(2 * (0.004 + 0.003));
  });

  it('serves a recorded fix through a forced replay, with nothing spent (#13)', async () => {
    // Record through the provider's real record path, with a stub in place of the API.
    const dir2 = mkdtempSync(join(tmpdir(), 'live-fixer-hit-'));
    try {
      const recorder = createProvider({
        ledger: createMemoryLedger(),
        mode: 'record',
        recordingsDir: dir2,
        send: () => Promise.resolve(reply(goodAnswer)),
      });
      await proposeFix({ provider: recorder }, { path: c.filePath, content: input }, c.issue, {
        runId: 'r',
      });

      // Replay as the runner's --replay does: LLM_MODE says live, and there's no key.
      vi.stubEnv('LLM_MODE', 'live');
      vi.stubEnv('ANTHROPIC_API_KEY', '');
      vi.stubEnv('DATABASE_URL', '');
      const fixer = await liveFixer({ runId: 'eval', recordingsDir: dir2, mode: 'replay' });
      const r = await fixer.propose(c, input, dir, manifest!.datasetVersion);
      if ('error' in r) throw new Error(r.error);
      const proposal = PatchProposal.parse(r.proposal);
      if (proposal.outcome !== 'fix') throw new Error(`expected a fix, got ${proposal.outcome}`);
      expect(proposal.filePath).toBe(c.filePath);
      expect(proposal.diff).toContain('alt="Garden tools"');
      expect(r.spentUsd).toBe(0);
      // One Sonnet call of 2,000 in and 300 out, priced from the recording.
      expect(r.costUsd).toBeCloseTo(0.004 + 0.003);
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  it('replays when asked to, whatever LLM_MODE says (#13)', async () => {
    // Live mode would need an API key and spend money; a forced replay needs neither.
    vi.stubEnv('LLM_MODE', 'live');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('DATABASE_URL', '');
    const empty = mkdtempSync(join(tmpdir(), 'live-fixer-empty-'));
    try {
      const fixer = await liveFixer({ runId: 'eval', recordingsDir: empty, mode: 'replay' });
      expect(fixer.llmMode).toBe('replay');
      expect(fixer.priorSpendUsd).toBeUndefined();
      // No recording: the case fails without reaching the API.
      const r = await fixer.propose(c, input, dir, manifest!.datasetVersion);
      expect(r).toMatchObject({
        error: expect.stringContaining('No recorded LLM response') as string,
        costUsd: 0,
        replayMiss: true,
      });
      expect(r.spentUsd).toBe(0);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
