import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CliExitError } from './errors';
import { inspectBatchStatus, MAX_STATUS_SCAN_DIRECTORIES, renderBatchStatus } from './status';
import { BatchOutputLock, processStartIdentity } from './output';

let directory: string;

const usage = {
  requests: 2,
  inputTokens: 100,
  outputTokens: 20,
  thoughtTokens: 0,
  toolTokens: 0,
  cachedTokens: 0,
  totalTokens: 120,
  estimatedCostUsd: 0.001,
};

interface SummaryResult {
  status: 'succeeded' | 'partial' | 'failed' | 'skipped';
  skipReason?: 'validated' | 'resumed' | 'cancelled' | 'cost-limit' | 'fail-fast';
}

function batchSummary(results: SummaryResult[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    startedAt: '2026-07-15T00:00:00.000Z',
    completedAt: '2026-07-15T00:01:00.000Z',
    durationMs: 60_000,
    total: results.length,
    succeeded: results.filter((result) => result.status === 'succeeded').length,
    partial: results.filter((result) => result.status === 'partial').length,
    failed: results.filter((result) => result.status === 'failed').length,
    skipped: results.filter((result) => result.status === 'skipped').length,
    mode: 'simple',
    // Required: every summary the CLI writes carries the provider route, and
    // status no longer guesses gemini/direct when it is absent.
    provider: 'gemini',
    gateway: 'direct',
    model: 'gemini-3.8-flash',
    usage,
    costLimitReached: false,
    results,
    ...overrides,
  };
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'open-ocr-status-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('CLI batch status', () => {
  it('reports an audit cut short by the directory limit instead of calling the batch healthy', async () => {
    const entries: Record<string, unknown> = {};
    for (let index = 0; index <= MAX_STATUS_SCAN_DIRECTORIES; index += 1) {
      const folder = path.join(directory, 'docs', `d${index}`);
      await mkdir(folder, { recursive: true });
      const artifact = path.join(folder, 'page.md');
      await writeFile(artifact, '# page');
      entries[path.join(directory, 'src', `d${index}.png`)] = {
        fingerprint: `f${index}`, status: 'succeeded', outputFiles: [artifact], completedAt: '2026-07-15T00:00:00.000Z',
      };
    }
    await writeFile(path.join(directory, '.open-ocr-manifest.json'), JSON.stringify({ version: 1, entries }));
    const report = await inspectBatchStatus(directory, directory);
    // The output directory (batch metadata) is audited too, so two of the
    // MAX + 2 candidate directories fall past the limit.
    expect(report.unscannedDirectories).toBe(2);
    expect(report.healthy).toBe(false);
    expect(renderBatchStatus(report)).toContain('Audit incomplete: 2 artifact directories');
  }, 60_000);

  it('audits manifest artifacts and renders actionable failures', async () => {
    const source = path.join(directory, 'invoice.pdf');
    const presentOutput = path.join(directory, 'invoice.md');
    const missingOutput = path.join(directory, 'invoice.json');
    await writeFile(source, '%PDF');
    await writeFile(presentOutput, '# Invoice');
    await writeFile(path.join(directory, '.open-ocr-manifest.json'), JSON.stringify({
      version: 1,
      entries: {
        [source]: {
          fingerprint: 'abc',
          status: 'partial',
          outputFiles: [presentOutput, missingOutput],
          completedAt: '2026-07-15T00:00:00.000Z',
          error: 'confidence threshold not reached',
        },
      },
    }));

    const report = await inspectBatchStatus('.', directory);
    expect(report).toMatchObject({
      healthy: false,
      counts: { total: 1, partial: 1, failed: 0, missingArtifacts: 1, missingSources: 0 },
    });
    expect(report.entries[0].missingOutputFiles).toEqual([missingOutput]);
    expect(renderBatchStatus(report)).toContain('attention required');
    expect(renderBatchStatus(report)).toContain('confidence threshold not reached');
  });

  it('uses the summary when no manifest is available', async () => {
    await writeFile(path.join(directory, 'batch-summary.json'), JSON.stringify(batchSummary([
      { status: 'succeeded' },
      { status: 'succeeded' },
    ])));
    const report = await inspectBatchStatus('.', directory);
    expect(report).toMatchObject({ healthy: true, summaryPresent: true, manifestPresent: false });
    expect(renderBatchStatus(report)).toContain('120 tokens');
    expect(renderBatchStatus(report)).toContain('gemini/gemini-3.8-flash via direct');
  });

  it('reports a directory at an artifact path as missing output', async () => {
    const outputFile = path.join(directory, 'invoice.md');
    await mkdir(outputFile);
    await writeFile(path.join(directory, '.open-ocr-manifest.json'), JSON.stringify({
      version: 1,
      entries: {
        '<stdin>': {
          fingerprint: 'abc',
          status: 'succeeded',
          outputFiles: [outputFile],
          completedAt: '2026-07-15T00:00:00.000Z',
        },
      },
    }));
    const report = await inspectBatchStatus('.', directory);
    expect(report.healthy).toBe(false);
    expect(report.counts.missingArtifacts).toBe(1);
    expect(report.entries[0].missingOutputFiles).toEqual([outputFile]);
  });

  it('reports the provider and gateway for provider-neutral summaries', async () => {
    await writeFile(path.join(directory, 'batch-summary.json'), JSON.stringify(batchSummary([
      { status: 'succeeded' },
    ], {
      provider: 'openrouter',
      gateway: 'cloudflare',
      model: 'moonshotai/kimi-k2.6',
    })));
    const report = await inspectBatchStatus('.', directory);
    expect(report.lastRun).toMatchObject({
      provider: 'openrouter',
      gateway: 'cloudflare',
      model: 'moonshotai/kimi-k2.6',
    });
    expect(renderBatchStatus(report)).toContain('openrouter/moonshotai/kimi-k2.6 via cloudflare');
  });

  it('prefers last-run totals and marks cost-limited batches unhealthy', async () => {
    const source = path.join(directory, 'invoice.pdf');
    const output = path.join(directory, 'invoice.md');
    await writeFile(source, '%PDF');
    await writeFile(output, '# Invoice');
    await writeFile(path.join(directory, '.open-ocr-manifest.json'), JSON.stringify({
      version: 1,
      entries: {
        [source]: {
          fingerprint: 'abc',
          status: 'succeeded',
          outputFiles: [output],
          completedAt: '2026-07-15T00:00:30.000Z',
        },
      },
    }));
    await writeFile(path.join(directory, 'batch-summary.json'), JSON.stringify(batchSummary([
      { status: 'succeeded' },
      { status: 'skipped', skipReason: 'cost-limit' },
    ], { costLimitReached: true })));

    const report = await inspectBatchStatus('.', directory);
    expect(report).toMatchObject({
      healthy: false,
      counts: { total: 2, succeeded: 1, failed: 0, skipped: 1 },
      lastRun: { costLimitReached: true, incomplete: true },
    });
    expect(renderBatchStatus(report)).toContain('stopped at its estimated cost limit');
  });

  it('treats a clean all-resumed run as healthy', async () => {
    await writeFile(path.join(directory, 'batch-summary.json'), JSON.stringify(batchSummary([
      { status: 'skipped', skipReason: 'resumed' },
      { status: 'skipped', skipReason: 'resumed' },
    ])));
    const report = await inspectBatchStatus('.', directory);
    expect(report).toMatchObject({
      healthy: true,
      counts: { total: 2, succeeded: 0, skipped: 2 },
      lastRun: { incomplete: false },
    });
  });

  it('reports archived sources as drift without failing healthy artifacts', async () => {
    const source = path.join(directory, 'archived.pdf');
    const output = path.join(directory, 'archived.md');
    await writeFile(output, '# Preserved output');
    await writeFile(path.join(directory, '.open-ocr-manifest.json'), JSON.stringify({
      version: 1,
      entries: {
        [source]: {
          fingerprint: 'abc',
          status: 'succeeded',
          outputFiles: [output],
          completedAt: '2026-07-15T00:00:00.000Z',
        },
      },
    }));

    const report = await inspectBatchStatus('.', directory);
    expect(report).toMatchObject({
      healthy: true,
      sourceDrift: true,
      counts: { missingSources: 1, missingArtifacts: 0 },
    });
    expect(renderBatchStatus(report)).toContain('Source drift (artifacts remain auditable)');
    expect(renderBatchStatus(report)).toContain('Status: healthy');
  });

  it('reports an owned output directory as in progress instead of healthy', async () => {
    await writeFile(path.join(directory, 'batch-summary.json'), JSON.stringify(batchSummary([
      { status: 'succeeded' },
    ])));
    const lock = await BatchOutputLock.acquire(directory);
    try {
      const report = await inspectBatchStatus('.', directory);
      expect(report).toMatchObject({
        healthy: false,
        activeLock: { ownerValid: true, pid: process.pid },
      });
      expect(report.activeLock?.state).toBe('live');
      expect(renderBatchStatus(report)).toContain('Status: batch in progress');
    } finally {
      await lock.release();
    }
  });

  it('tells a stale lock (dead or reused PID) apart from a live one', async () => {
    await writeFile(path.join(directory, 'batch-summary.json'), JSON.stringify(batchSummary([
      { status: 'succeeded' },
    ])));
    // PID 1 is always alive; a mismatched start identity in the current platform's scheme marks it as reused.
    const pidOneStart = processStartIdentity(1);
    await writeFile(path.join(directory, '.open-ocr.lock'), JSON.stringify({
      version: 1,
      token: 'stale',
      pid: 1,
      hostname: hostname(),
      startedAt: '2026-07-15T00:00:00.000Z',
      processStart: pidOneStart?.startsWith('ps-utc:') ? 'ps-utc:1' : 'linux:not-this-boot:1',
    }));
    const report = await inspectBatchStatus('.', directory);
    if (pidOneStart !== undefined) {
      expect(report.activeLock?.state).toBe('stale');
      expect(renderBatchStatus(report)).toContain('Status: interrupted (stale lock)');
    }
    expect(report.healthy).toBe(false);
  });

  it('reports interrupted claims, untracked artifacts, stray temp files, and cumulative usage', async () => {
    const source = path.join(directory, 'a.png');
    await writeFile(source, 'x');
    const owned = path.join(directory, 'a.md');
    const previous = path.join(directory, 'a.json');
    await writeFile(owned, '# a');
    await writeFile(previous, '{}');
    // A sibling the batch could have written (a format switch) that no entry owns.
    await writeFile(path.join(directory, 'a.csv'), 'x');
    // Unrelated files beside the batch are not this batch's business.
    await writeFile(path.join(directory, 'stray.md'), '# not ours');
    await writeFile(path.join(directory, 'a.md.123-0f8fad5b-d9cb-469f-a165-70867728950e.tmp'), 'partial');
    await writeFile(path.join(directory, '.open-ocr-manifest.json'), JSON.stringify({
      version: 1,
      entries: {
        [source]: {
          fingerprint: 'abc',
          fingerprintVersion: 2,
          status: 'pending',
          outputFiles: [],
          ownedFiles: [owned, previous],
          completedAt: '2026-07-15T00:00:00.000Z',
        },
      },
      usage: { ...usage, requests: 5, estimatedCostUsd: 0.25 },
    }));
    await writeFile(path.join(directory, 'batch-summary.json'), JSON.stringify(batchSummary([
      { status: 'succeeded' },
    ])));

    const report = await inspectBatchStatus('.', directory);
    expect(report.untrackedArtifacts).toEqual([path.join(directory, 'a.csv')]);
    expect(report.strayTempFiles).toEqual([
      path.join(directory, 'a.md.123-0f8fad5b-d9cb-469f-a165-70867728950e.tmp'),
    ]);
    expect(report.counts).toMatchObject({ interrupted: 1, untrackedArtifacts: 1, strayTempFiles: 1 });
    expect(report.cumulativeUsage).toMatchObject({ requests: 5, estimatedCostUsd: 0.25 });
    expect(report.healthy).toBe(false);
    const rendered = renderBatchStatus(report);
    expect(rendered).toContain('Interrupted: 1 document(s)');
    expect(rendered).toContain('Untracked files: 1');
    expect(rendered).toContain('Leftover temp files: 1');
    expect(rendered).toContain('Usage (last run): 120 tokens, 2 requests');
    expect(rendered).toContain('Usage (all runs): 120 tokens, 5 requests, estimated $0.250000');
  });

  it('ignores unrelated files in a shared output directory (-o .) and never walks node_modules or .git', async () => {
    const source = path.join(directory, 'scans', 'a.png');
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, 'x');
    const artifact = path.join(directory, 'scans', 'a.md');
    await writeFile(artifact, '# a');
    await writeFile(path.join(directory, 'README.md'), '# project');
    await writeFile(path.join(directory, 'package.json'), '{}');
    await writeFile(path.join(directory, 'scans', 'notes.csv'), 'x');
    await writeFile(path.join(directory, 'scans', 'other.md.123-0f8fad5b-d9cb-469f-a165-70867728950e.tmp'), 'x');
    for (const tree of ['node_modules/pkg', '.git/info', 'docs/deep/er']) {
      await mkdir(path.join(directory, tree), { recursive: true });
      await writeFile(path.join(directory, tree, 'readme.md'), '# x');
      await writeFile(path.join(directory, tree, 'a.json'), '{}');
    }
    await writeFile(path.join(directory, '.open-ocr-manifest.json'), JSON.stringify({
      version: 1,
      entries: {
        [source]: {
          fingerprint: 'abc',
          fingerprintVersion: 2,
          status: 'succeeded',
          outputFiles: [artifact],
          ownedFiles: [artifact, path.join(directory, 'scans', 'a.json'), path.join(directory, 'scans', 'a.csv')],
          completedAt: '2026-07-15T00:00:00.000Z',
        },
      },
    }));
    await writeFile(path.join(directory, 'batch-summary.json'), JSON.stringify(batchSummary([{ status: 'succeeded' }])));

    const report = await inspectBatchStatus('.', directory);
    expect(report.untrackedArtifacts).toEqual([]);
    expect(report.strayTempFiles).toEqual([]);
    expect(report.healthy).toBe(true);
    expect(renderBatchStatus(report)).toContain('Status: healthy');
  });

  it('still reports leftovers of the batch metadata and of recorded artifacts in nested directories', async () => {
    const source = path.join(directory, 'a.png');
    await writeFile(source, 'x');
    const artifact = path.join(directory, 'nested', 'deeper', 'a.md');
    await mkdir(path.dirname(artifact), { recursive: true });
    await writeFile(artifact, '# a');
    const tx = '123-0f8fad5b-d9cb-469f-a165-70867728950e';
    await writeFile(`${artifact}.${tx}.bak`, '# old');
    await writeFile(path.join(directory, 'nested', 'deeper', `a.json.${tx}.tmp`), '{');
    await writeFile(path.join(directory, `batch-summary.json.${tx}.tmp`), '{');
    await writeFile(path.join(directory, '.open-ocr-manifest.json'), JSON.stringify({
      version: 1,
      entries: {
        [source]: {
          fingerprint: 'abc',
          fingerprintVersion: 2,
          status: 'succeeded',
          outputFiles: [artifact],
          completedAt: '2026-07-15T00:00:00.000Z',
        },
      },
    }));
    const report = await inspectBatchStatus('.', directory);
    expect(report.strayTempFiles).toEqual([
      path.join(directory, `batch-summary.json.${tx}.tmp`),
      path.join(directory, 'nested', 'deeper', `a.json.${tx}.tmp`),
      `${artifact}.${tx}.bak`,
    ].sort((left, right) => left.localeCompare(right)));
    expect(report.healthy).toBe(false);
  });

  it('does not promise cleanup of leftovers while a batch holds the lock', async () => {
    const lock = await BatchOutputLock.acquire(directory);
    try {
      await writeFile(path.join(directory, '.open-ocr-manifest.json.123-0f8fad5b-d9cb-469f-a165-70867728950e.tmp'), '{');
      const rendered = renderBatchStatus(await inspectBatchStatus('.', directory));
      expect(rendered).toContain('Leftover temp files: 1 (a batch is running here; they may be its in-progress writes)');
      expect(rendered).not.toContain('cleans them up');
    } finally {
      await lock.release();
    }
  });

  it('rejects summaries missing health-critical fields', async () => {
    const invalid = batchSummary([{ status: 'succeeded' }]);
    delete invalid.costLimitReached;
    await writeFile(path.join(directory, 'batch-summary.json'), JSON.stringify(invalid));
    await expect(inspectBatchStatus('.', directory)).rejects.toThrow('Invalid batch summary');
  });

  it('rejects impossible accounting and unsupported execution metadata', async () => {
    const invalidUsage = batchSummary([{ status: 'succeeded' }]);
    invalidUsage.usage = { ...usage, totalTokens: -1 };
    await writeFile(path.join(directory, 'batch-summary.json'), JSON.stringify(invalidUsage));
    await expect(inspectBatchStatus('.', directory)).rejects.toThrow('Invalid batch summary');

    const invalidModel = batchSummary([{ status: 'succeeded' }], { provider: 'gemini', model: ' ' });
    await writeFile(path.join(directory, 'batch-summary.json'), JSON.stringify(invalidModel));
    await expect(inspectBatchStatus('.', directory)).rejects.toThrow('Invalid batch summary');
  });

  it('reports a summary recorded with a Gemini model this release no longer offers', async () => {
    // gemini-3.7-flash was accepted by 4.2.0 and dropped in 4.3.0. The summary
    // is a record of that run, so status reports it rather than refusing it.
    const retired = batchSummary([{ status: 'succeeded' }], { provider: 'gemini', model: 'gemini-3.7-flash' });
    await writeFile(path.join(directory, 'batch-summary.json'), JSON.stringify(retired));
    const report = await inspectBatchStatus('.', directory);
    expect(report.lastRun).toMatchObject({ provider: 'gemini', model: 'gemini-3.7-flash' });
    const rendered = renderBatchStatus(report);
    expect(rendered).toContain('with gemini/gemini-3.7-flash via');
    expect(rendered).toContain('gemini-3.7-flash is no longer offered by this release');
  });

  it('names the unreadable manifest to delete instead of sending the batch to a fresh directory', async () => {
    const manifestPath = path.join(directory, '.open-ocr-manifest.json');
    await writeFile(manifestPath, '');
    const failure = await inspectBatchStatus('.', directory).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'INPUT_INVALID' });
    expect((failure as Error).message).toContain(`Invalid JSON in ${manifestPath}`);
    const hint = (failure as { hint?: string }).hint ?? '';
    expect(hint).toContain(manifestPath);
    expect(hint).toContain('--overwrite');
    expect(hint).not.toContain('fresh output directory');
  });

  it('rejects directories without batch metadata', async () => {
    await expect(inspectBatchStatus('.', directory)).rejects.toThrow('No Open OCR batch metadata');
  });

  it.each([
    [
      'a 2.x summary that predates the required provider metadata',
      async () => {
        const legacy = batchSummary([{ status: 'succeeded' }]);
        delete legacy.provider;
        delete legacy.gateway;
        await writeFile(path.join(directory, 'batch-summary.json'), JSON.stringify(legacy));
      },
    ],
    [
      'a summary that is not JSON',
      async () => { await writeFile(path.join(directory, 'batch-summary.json'), 'not json'); },
    ],
    [
      'a summary that is not an object',
      async () => { await writeFile(path.join(directory, 'batch-summary.json'), '[]'); },
    ],
    [
      'a manifest entry with an unknown status',
      async () => {
        await writeFile(path.join(directory, '.open-ocr-manifest.json'), JSON.stringify({
          version: 1,
          entries: {
            '/a/b.png': {
              fingerprint: 'x',
              status: 'bogus',
              completedAt: '2026-01-01T00:00:00.000Z',
              outputFiles: ['/a/b.md'],
            },
          },
        }));
      },
    ],
  ])('reports %s as unreadable batch metadata, not a flag problem', async (_label, seed) => {
    await seed();
    // The taxonomy is what an agent acts on: this is a stale or foreign
    // directory, so the recovery is a fresh output directory. Classifying it as
    // CONFIG_INVALID sent the caller to re-read their own flags, which cannot
    // fix a file on disk.
    const error = await inspectBatchStatus('.', directory).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(CliExitError);
    expect(error).toMatchObject({
      code: 'INPUT_INVALID',
      category: 'input',
      retryable: false,
      exitCode: 2,
    });
    expect((error as CliExitError).hint).toContain('fresh output directory');
  });
});
