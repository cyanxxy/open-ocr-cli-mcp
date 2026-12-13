import { scoreFields, scoreOcrText, scoreTableCells, type EvalMetricName, type EvalMetricScores } from './evalMetrics';
import { scoreOcrUnitTests, type OcrUnitTest } from './evalUnitTests';
import type { PresetRunResult } from './gemini/types';
import { isRecord } from './shared';

export type EvalMode = 'simple' | 'template' | 'agentic';
export type EvalSuiteName = 'canary' | 'full' | 'benchmark';

export type EvalAssertion =
  | { type: 'contains'; target: 'markdown' | 'csv'; value: string }
  | { type: 'not_contains'; target: 'markdown' | 'csv'; value: string }
  | { type: 'json_field_equals'; path: string; expected: string | number | boolean | null }
  | { type: 'json_field_exists'; path: string }
  | { type: 'json_field_number_min'; path: string; min: number }
  | { type: 'table_min_rows'; minRows: number; path?: string }
  | { type: 'metric_min'; metric: EvalMetricName; value: number }
  | { type: 'metric_max'; metric: EvalMetricName; value: number }
  | { type: 'pass_rate_weight'; value: number }
  | { type: 'overall_score_min'; value: number };

export interface EvalReference {
  textPath?: string;
  jsonPath?: string;
  unitTestsPath?: string;
  referenceFieldsPath?: string;
  predictedFieldsPath?: string;
  referenceRowsPath?: string;
  predictedRowsPath?: string;
  criticalFields?: string[];
}

export interface EvalGroundTruth {
  text?: string;
  json?: Record<string, unknown> | null;
  unitTests?: OcrUnitTest[];
}

export interface EvalCase {
  id: string;
  mode: EvalMode;
  inputPath: string;
  presetId?: string;
  agentConfig?: { maxIterations?: number; confidenceThreshold?: number };
  reference?: EvalReference;
  expectedAssertions: EvalAssertion[];
  tags: string[];
  suites: EvalSuiteName[];
}

export interface EvalFailure {
  id: string;
  message: string;
  failedAssertions: string[];
  runtimeError?: string;
}

export interface EvalBreakdown {
  totalCases: number;
  passCount: number;
  passRate: number;
  metrics: EvalMetricScores;
  averageDurationMs?: number;
  averageTotalTokens?: number;
  totalEstimatedCostUsd?: number;
}

export interface EvalMetricStatistics {
  mean: number;
  min: number;
  max: number;
  standardDeviation: number;
  samples: number;
}

export interface EvalRunSummary {
  provider?: string;
  gateway?: string;
  model: string;
  suite?: EvalSuiteName;
  totalCases: number;
  passCount: number;
  passRate: number;
  weightedScore: number;
  metrics?: EvalMetricScores;
  metricStatistics?: Partial<Record<EvalMetricName, EvalMetricStatistics>>;
  modeBreakdown?: Record<string, EvalBreakdown>;
  tagBreakdown?: Record<string, EvalBreakdown>;
  caseResults?: EvalCaseResult[];
  failures: EvalFailure[];
  runAt: string;
  status?: 'success' | 'failed' | 'pending';
  notes?: string[];
}

export interface EvalExecutionMetadata {
  durationMs: number;
  repeatIndex?: number;
  iterations?: number;
  toolCalls?: number;
  apiRequests?: number;
  inputTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
  estimatedCostUsd?: number;
  runtimeError?: string;
}

export interface EvalCaseResult {
  id: string;
  passed: boolean;
  weight: number;
  failedAssertions: string[];
  mode?: EvalMode;
  tags?: string[];
  metrics?: EvalMetricScores;
  execution?: EvalExecutionMetadata;
}

export interface EvalRunOutput {
  markdown: string;
  csv?: string;
  json?: unknown;
}

export interface EvalSuiteConfig {
  suiteAssertions?: Array<Extract<EvalAssertion, { type: 'overall_score_min' }>>;
}

const EVAL_METRICS = new Set<string>([
  'cer', 'normalized_cer', 'wer', 'normalized_edit_similarity', 'text_coverage', 'unsupported_text_rate',
  'field_precision', 'field_recall', 'field_f1', 'critical_field_exact_match', 'table_cell_f1', 'unit_test_pass_rate',
]);

function isAllowedAssertion(a: unknown): a is EvalAssertion {
  if (!isRecord(a) || typeof a.type !== 'string') return false;
  switch (a.type) {
    case 'contains':
    case 'not_contains': return (a.target === 'markdown' || a.target === 'csv') && typeof a.value === 'string';
    case 'json_field_equals': return typeof a.path === 'string' && 'expected' in a;
    case 'json_field_exists': return typeof a.path === 'string';
    case 'json_field_number_min': return typeof a.path === 'string' && typeof a.min === 'number';
    case 'table_min_rows': return typeof a.minRows === 'number' && (a.path === undefined || typeof a.path === 'string');
    case 'metric_min':
    case 'metric_max': return typeof a.metric === 'string' && EVAL_METRICS.has(a.metric) && typeof a.value === 'number';
    case 'pass_rate_weight':
    case 'overall_score_min': return typeof a.value === 'number';
    default: return false;
  }
}

const REFERENCE_STRING_KEYS = [
  'textPath', 'jsonPath', 'unitTestsPath', 'referenceFieldsPath', 'predictedFieldsPath', 'referenceRowsPath', 'predictedRowsPath',
] as const;

function validateReference(value: unknown, caseId: string): EvalReference | undefined {
  if (value == null) return undefined;
  if (!isRecord(value)) throw new Error(`Eval case "${caseId}" reference must be an object.`);
  for (const key of REFERENCE_STRING_KEYS) {
    if (value[key] != null && typeof value[key] !== 'string') throw new Error(`Eval case "${caseId}" reference.${key} must be a string.`);
  }
  if (value.criticalFields != null && (!Array.isArray(value.criticalFields) || !value.criticalFields.every((e) => typeof e === 'string'))) {
    throw new Error(`Eval case "${caseId}" reference.criticalFields must contain strings.`);
  }
  return {
    textPath: typeof value.textPath === 'string' ? value.textPath : undefined,
    jsonPath: typeof value.jsonPath === 'string' ? value.jsonPath : undefined,
    unitTestsPath: typeof value.unitTestsPath === 'string' ? value.unitTestsPath : undefined,
    referenceFieldsPath: typeof value.referenceFieldsPath === 'string' ? value.referenceFieldsPath : undefined,
    predictedFieldsPath: typeof value.predictedFieldsPath === 'string' ? value.predictedFieldsPath : undefined,
    referenceRowsPath: typeof value.referenceRowsPath === 'string' ? value.referenceRowsPath : undefined,
    predictedRowsPath: typeof value.predictedRowsPath === 'string' ? value.predictedRowsPath : undefined,
    criticalFields: Array.isArray(value.criticalFields) ? value.criticalFields.filter((e): e is string => typeof e === 'string') : undefined,
  };
}

export function validateEvalCase(input: unknown): EvalCase {
  if (!isRecord(input)) throw new Error('Eval case must be an object.');
  if (typeof input.id !== 'string' || !input.id.trim()) throw new Error('Eval case id is required.');
  const mode = input.mode === 'simple' || input.mode === 'template' || input.mode === 'agentic' ? input.mode : null;
  if (!mode) throw new Error(`Eval case "${input.id}" must use mode "simple", "template", or "agentic".`);
  if (typeof input.inputPath !== 'string' || !input.inputPath.trim()) throw new Error(`Eval case "${input.id}" is missing inputPath.`);
  if (mode === 'template' && (typeof input.presetId !== 'string' || !input.presetId.trim())) {
    throw new Error(`Template eval case "${input.id}" must provide presetId.`);
  }
  if (mode === 'agentic' && input.agentConfig != null) {
    if (!isRecord(input.agentConfig)) throw new Error(`Agentic eval case "${input.id}" must use an object for agentConfig.`);
    const { maxIterations, confidenceThreshold } = input.agentConfig;
    if (maxIterations != null && (typeof maxIterations !== 'number' || maxIterations < 1)) {
      throw new Error(`Agentic eval case "${input.id}" must use a positive number for agentConfig.maxIterations.`);
    }
    if (confidenceThreshold != null && (typeof confidenceThreshold !== 'number' || confidenceThreshold < 0 || confidenceThreshold > 1)) {
      throw new Error(`Agentic eval case "${input.id}" must use a 0-1 number for agentConfig.confidenceThreshold.`);
    }
  }
  if (!Array.isArray(input.expectedAssertions) || input.expectedAssertions.length === 0) {
    throw new Error(`Eval case "${input.id}" must include at least one assertion.`);
  }
  if (!input.expectedAssertions.every(isAllowedAssertion)) throw new Error(`Eval case "${input.id}" includes an invalid assertion.`);
  if (!Array.isArray(input.tags) || !input.tags.every((t) => typeof t === 'string')) {
    throw new Error(`Eval case "${input.id}" must provide string tags.`);
  }
  const suitesInput = input.suites ?? ['canary', 'full'];
  if (!Array.isArray(suitesInput) || !suitesInput.every((s) => s === 'canary' || s === 'full' || s === 'benchmark')) {
    throw new Error(`Eval case "${input.id}" includes an invalid suite.`);
  }
  return {
    id: input.id,
    mode,
    inputPath: input.inputPath,
    presetId: typeof input.presetId === 'string' ? input.presetId : undefined,
    agentConfig: isRecord(input.agentConfig) ? {
      maxIterations: typeof input.agentConfig.maxIterations === 'number' ? input.agentConfig.maxIterations : undefined,
      confidenceThreshold: typeof input.agentConfig.confidenceThreshold === 'number' ? input.agentConfig.confidenceThreshold : undefined,
    } : undefined,
    reference: validateReference(input.reference, input.id),
    expectedAssertions: input.expectedAssertions,
    tags: input.tags,
    suites: suitesInput as EvalSuiteName[],
  };
}

export function validateEvalSuiteConfig(input: unknown): EvalSuiteConfig {
  if (input == null) return {};
  if (!isRecord(input)) throw new Error('Eval suite config must be an object.');
  if (input.suiteAssertions == null) return {};
  if (!Array.isArray(input.suiteAssertions) || !input.suiteAssertions.every(isAllowedAssertion)) {
    throw new Error('Eval suite config contains invalid suiteAssertions.');
  }
  return {
    suiteAssertions: input.suiteAssertions.filter(
      (a): a is Extract<EvalAssertion, { type: 'overall_score_min' }> => a.type === 'overall_score_min',
    ),
  };
}

export function getEvalCaseWeight(evalCase: EvalCase): number {
  return evalCase.expectedAssertions.find(
    (a): a is Extract<EvalAssertion, { type: 'pass_rate_weight' }> => a.type === 'pass_rate_weight',
  )?.value ?? 1;
}

export function getValueAtPath(input: unknown, path: string): { found: true; value: unknown } | { found: false; value: undefined } {
  if (!path) return { found: true, value: input };
  let cur: unknown = input;
  for (const seg of path.split('.')) {
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return { found: false, value: undefined };
      cur = cur[idx];
    } else if (isRecord(cur) && seg in cur) {
      cur = cur[seg];
    } else {
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: cur };
}

function formatAssertionFailure(a: EvalAssertion): string {
  switch (a.type) {
    case 'contains': return `Expected ${a.target} to contain "${a.value}".`;
    case 'not_contains': return `Expected ${a.target} to omit "${a.value}".`;
    case 'json_field_equals': return `Expected JSON path "${a.path}" to equal ${JSON.stringify(a.expected)}.`;
    case 'json_field_exists': return `Expected JSON path "${a.path}" to exist.`;
    case 'json_field_number_min': return `Expected JSON path "${a.path}" to be at least ${a.min}.`;
    case 'table_min_rows': return `Expected table at "${a.path ?? 'rows'}" to have at least ${a.minRows} rows.`;
    case 'metric_min': return `Expected metric "${a.metric}" to be at least ${a.value}.`;
    case 'metric_max': return `Expected metric "${a.metric}" to be at most ${a.value}.`;
    case 'overall_score_min': return `Expected overall weighted score to be at least ${a.value}.`;
    case 'pass_rate_weight': return '';
  }
}

export function evaluateEvalCase(
  evalCase: EvalCase,
  output: EvalRunOutput,
  groundTruth?: EvalGroundTruth,
  execution?: EvalExecutionMetadata,
): EvalCaseResult {
  const metrics: EvalMetricScores = {};
  if (typeof groundTruth?.text === 'string') Object.assign(metrics, scoreOcrText(groundTruth.text, output.markdown));
  if (groundTruth?.unitTests?.length) metrics.unit_test_pass_rate = scoreOcrUnitTests(groundTruth.unitTests, output.markdown).passRate;
  if (groundTruth?.json && evalCase.reference?.jsonPath) {
    const refF = getValueAtPath(groundTruth.json, evalCase.reference.referenceFieldsPath ?? 'fields');
    const predF = getValueAtPath(output.json, evalCase.reference.predictedFieldsPath ?? 'fields');
    if (refF.found && predF.found) Object.assign(metrics, scoreFields(refF.value, predF.value, { criticalFields: evalCase.reference.criticalFields }));
    const refR = getValueAtPath(groundTruth.json, evalCase.reference.referenceRowsPath ?? 'rows');
    const predR = getValueAtPath(output.json, evalCase.reference.predictedRowsPath ?? 'rows');
    if (refR.found && predR.found) Object.assign(metrics, scoreTableCells(refR.value, predR.value));
  }

  const failures: string[] = [];
  for (const a of evalCase.expectedAssertions) {
    let failed = false;
    if (a.type === 'contains') failed = !(output[a.target] || '').includes(a.value);
    else if (a.type === 'not_contains') failed = (output[a.target] || '').includes(a.value);
    else if (a.type === 'json_field_equals') { const r = getValueAtPath(output.json, a.path); failed = !r.found || r.value !== a.expected; }
    else if (a.type === 'json_field_exists') { const r = getValueAtPath(output.json, a.path); failed = !r.found || r.value === null || r.value === ''; }
    else if (a.type === 'json_field_number_min') { const r = getValueAtPath(output.json, a.path); failed = !r.found || typeof r.value !== 'number' || r.value < a.min; }
    else if (a.type === 'table_min_rows') { const r = getValueAtPath(output.json, a.path ?? 'rows'); failed = !r.found || !Array.isArray(r.value) || r.value.length < a.minRows; }
    else if (a.type === 'metric_min') failed = metrics[a.metric] == null || (metrics[a.metric] ?? 0) < a.value;
    else if (a.type === 'metric_max') failed = metrics[a.metric] == null || (metrics[a.metric] ?? Number.POSITIVE_INFINITY) > a.value;
    if (failed) failures.push(formatAssertionFailure(a));
  }
  if (execution?.runtimeError) failures.push(`Eval runner error: ${execution.runtimeError}`);

  return {
    id: evalCase.id, passed: failures.length === 0, weight: getEvalCaseWeight(evalCase),
    failedAssertions: failures, mode: evalCase.mode, tags: evalCase.tags, metrics, execution,
  };
}

function metricStatistics(results: EvalCaseResult[]): Partial<Record<EvalMetricName, EvalMetricStatistics>> {
  const values = new Map<EvalMetricName, number[]>();
  for (const r of results) {
    for (const [name, value] of Object.entries(r.metrics ?? {}) as Array<[EvalMetricName, number]>) {
      let entries = values.get(name);
      if (!entries) { entries = []; values.set(name, entries); }
      entries.push(value);
    }
  }
  return Object.fromEntries([...values].map(([name, entries]) => {
    const mean = entries.reduce((s, v) => s + v, 0) / entries.length;
    const variance = entries.reduce((s, v) => s + (v - mean) ** 2, 0) / entries.length;
    return [name, { mean, min: Math.min(...entries), max: Math.max(...entries), standardDeviation: Math.sqrt(variance), samples: entries.length }];
  }));
}

const averageMetrics = (results: EvalCaseResult[]): EvalMetricScores =>
  Object.fromEntries(Object.entries(metricStatistics(results)).map(([name, stat]) => [name, stat?.mean]));

function buildBreakdown(results: EvalCaseResult[]): EvalBreakdown {
  const passCount = results.filter((r) => r.passed).length;
  const nums = (pick: (r: EvalCaseResult) => number | undefined): number[] =>
    results.map(pick).filter((v): v is number => typeof v === 'number');
  const durations = nums((r) => r.execution?.durationMs);
  const tokens = nums((r) => r.execution?.totalTokens);
  const costs = nums((r) => r.execution?.estimatedCostUsd);
  return {
    totalCases: results.length,
    passCount,
    passRate: results.length === 0 ? 0 : passCount / results.length,
    metrics: averageMetrics(results),
    averageDurationMs: durations.length ? durations.reduce((s, v) => s + v, 0) / durations.length : undefined,
    averageTotalTokens: tokens.length ? tokens.reduce((s, v) => s + v, 0) / tokens.length : undefined,
    totalEstimatedCostUsd: costs.length ? costs.reduce((s, v) => s + v, 0) : undefined,
  };
}

function groupBreakdowns(results: EvalCaseResult[], keys: (r: EvalCaseResult) => string[]): Record<string, EvalBreakdown> {
  const groups = new Map<string, EvalCaseResult[]>();
  for (const result of results) {
    for (const key of keys(result)) {
      let bucket = groups.get(key);
      if (!bucket) { bucket = []; groups.set(key, bucket); }
      bucket.push(result);
    }
  }
  return Object.fromEntries([...groups].sort(([l], [r]) => l.localeCompare(r)).map(([k, list]) => [k, buildBreakdown(list)]));
}

export function buildEvalSummary(
  model: string,
  caseResults: EvalCaseResult[],
  suiteConfig: EvalSuiteConfig = {},
  suite?: EvalSuiteName,
): EvalRunSummary {
  const totalWeight = caseResults.reduce((s, r) => s + r.weight, 0);
  const passingWeight = caseResults.reduce((s, r) => s + (r.passed ? r.weight : 0), 0);
  const passCount = caseResults.filter((r) => r.passed).length;
  const weightedScore = totalWeight > 0 ? passingWeight / totalWeight : (caseResults.length === 0 ? 0 : passCount / caseResults.length);
  const failures = caseResults.filter((r) => !r.passed).map((r) => ({
    id: r.id,
    message: `Case ${r.id} failed ${r.failedAssertions.length} assertion(s).`,
    failedAssertions: r.failedAssertions,
    runtimeError: r.execution?.runtimeError,
  }));
  const notes: string[] = [];
  const threshold = suiteConfig.suiteAssertions?.find((a) => a.type === 'overall_score_min');
  let status: EvalRunSummary['status'] = failures.length > 0 ? 'failed' : 'success';
  if (threshold && weightedScore < threshold.value) {
    status = 'failed';
    notes.push(`Weighted score ${weightedScore.toFixed(2)} is below required threshold ${threshold.value.toFixed(2)}.`);
  }
  return {
    model, suite, totalCases: caseResults.length, passCount,
    passRate: caseResults.length === 0 ? 0 : passCount / caseResults.length,
    weightedScore,
    metrics: averageMetrics(caseResults),
    metricStatistics: metricStatistics(caseResults),
    modeBreakdown: groupBreakdowns(caseResults, (r) => [r.mode ?? 'unknown']),
    tagBreakdown: groupBreakdowns(caseResults, (r) => r.tags ?? []),
    caseResults, failures,
    runAt: new Date().toISOString(),
    status,
    notes: notes.length > 0 ? notes : undefined,
  };
}

const PERCENT_METRICS = new Set<EvalMetricName>([
  'normalized_edit_similarity', 'text_coverage', 'field_precision', 'field_recall',
  'field_f1', 'critical_field_exact_match', 'table_cell_f1', 'unit_test_pass_rate',
]);

const formatMetric = (name: EvalMetricName, value: number): string =>
  (PERCENT_METRICS.has(name) ? `${(value * 100).toFixed(1)}%` : value.toFixed(3));

export function renderEvalSummaryMarkdown(summary: EvalRunSummary): string {
  const metricEntries = Object.entries(summary.metrics ?? {}) as Array<[EvalMetricName, number]>;
  const metricLines = metricEntries.length === 0
    ? ['- No ground-truth metrics were available.', '']
    : [
        '| Metric | Mean | Min | Max | Std dev | Samples |',
        '| --- | ---: | ---: | ---: | ---: | ---: |',
        ...metricEntries.map(([name, val]) => {
          const s = summary.metricStatistics?.[name];
          return `| ${name} | ${formatMetric(name, val)} | ${s ? formatMetric(name, s.min) : '-'} | ${s ? formatMetric(name, s.max) : '-'} | ${s?.standardDeviation.toFixed(3) ?? '-'} | ${s?.samples ?? '-'} |`;
        }),
        '',
      ];
  const lines = [
    '# AI Eval Report', '',
    ...(summary.provider ? [`- Provider: \`${summary.provider}\``] : []),
    ...(summary.gateway ? [`- Gateway: \`${summary.gateway}\``] : []),
    `- Model: \`${summary.model}\``, `- Suite: \`${summary.suite ?? 'full'}\``,
    `- Run at: ${summary.runAt}`, `- Status: ${summary.status ?? 'success'}`,
    `- Total cases: ${summary.totalCases}`, `- Passed: ${summary.passCount}`,
    `- Pass rate: ${(summary.passRate * 100).toFixed(1)}%`,
    `- Weighted assertion score: ${(summary.weightedScore * 100).toFixed(1)}%`,
    '', '## Quality metrics', '', ...metricLines,
    '## Mode breakdown', '',
    '| Mode | Cases | Pass rate | Normalized CER | Field F1 | Duration | Tokens | Est. cost |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...Object.entries(summary.modeBreakdown ?? {}).map(([mode, r]) =>
      `| ${mode} | ${r.totalCases} | ${(r.passRate * 100).toFixed(1)}% | ${r.metrics.normalized_cer?.toFixed(3) ?? '-'} | ${r.metrics.field_f1 == null ? '-' : `${(r.metrics.field_f1 * 100).toFixed(1)}%`} | ${r.averageDurationMs == null ? '-' : `${Math.round(r.averageDurationMs)} ms`} | ${r.averageTotalTokens == null ? '-' : Math.round(r.averageTotalTokens)} | ${r.totalEstimatedCostUsd == null ? '-' : `$${r.totalEstimatedCostUsd.toFixed(4)}`} |`,
    ),
    '',
  ];
  if (summary.notes?.length) lines.push('## Notes', '', ...summary.notes.map((n) => `- ${n}`), '');
  lines.push('## Failures', '');
  if (summary.failures.length === 0) lines.push('- None');
  else for (const f of summary.failures) lines.push(`### ${f.id}`, '', f.message, '', ...f.failedAssertions.map((e) => `- ${e}`), '');
  return `${lines.join('\n').trim()}\n`;
}

export const toEvalRunOutput = (result: PresetRunResult): EvalRunOutput => ({
  markdown: result.markdown, csv: result.csv, json: result.json,
});
