import { isRecord } from './shared';

export type EvalMetricName =
  | 'cer' | 'normalized_cer' | 'wer' | 'normalized_edit_similarity'
  | 'text_coverage' | 'unsupported_text_rate'
  | 'field_precision' | 'field_recall' | 'field_f1' | 'critical_field_exact_match'
  | 'table_cell_f1' | 'unit_test_pass_rate';

export type EvalMetricScores = Partial<Record<EvalMetricName, number>>;

export interface FieldMetricOptions {
  criticalFields?: string[];
}

const clampUnit = (value: number): number => Math.min(1, Math.max(0, value));

function levenshteinDistance<T>(reference: readonly T[], prediction: readonly T[]): number {
  if (reference.length === 0) return prediction.length;
  if (prediction.length === 0) return reference.length;
  let prev = Array.from({ length: prediction.length + 1 }, (_, i) => i);
  for (let r = 1; r <= reference.length; r += 1) {
    const cur = [r];
    for (let p = 1; p <= prediction.length; p += 1) {
      cur[p] = Math.min(cur[p - 1] + 1, prev[p] + 1, prev[p - 1] + (reference[r - 1] === prediction[p - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[prediction.length];
}

export function markdownToPlainText(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n?/gu, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gmu, '')
    .replace(/^\s{0,3}(?:[-*+] |\d+[.)] )/gmu, '')
    .replace(/^\s*>\s?/gmu, '')
    .replace(/[*_~`]/gu, '')
    .replace(/\r\n?/gu, '\n')
    .trim();
}

export function normalizeOcrText(value: string): string {
  return markdownToPlainText(value)
    .normalize('NFKC')
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/[\u201C\u201D]/gu, '"')
    .replace(/[\u2010-\u2015]/gu, '-')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLocaleLowerCase('en-US');
}

const tokenize = (value: string): string[] => {
  const n = normalizeOcrText(value);
  return n ? n.split(' ') : [];
};

function multisetOverlap(reference: readonly string[], prediction: readonly string[]): number {
  const counts = new Map<string, number>();
  for (const token of reference) counts.set(token, (counts.get(token) ?? 0) + 1);
  let overlap = 0;
  for (const token of prediction) {
    const remaining = counts.get(token) ?? 0;
    if (remaining > 0) { overlap += 1; counts.set(token, remaining - 1); }
  }
  return overlap;
}

export function scoreOcrText(referenceText: string, predictionMarkdown: string): EvalMetricScores {
  const strictRef = Array.from(markdownToPlainText(referenceText).normalize('NFC').trim());
  const strictPred = Array.from(markdownToPlainText(predictionMarkdown).normalize('NFC').trim());
  const normRef = Array.from(normalizeOcrText(referenceText));
  const normPred = Array.from(normalizeOcrText(predictionMarkdown));
  const refTokens = tokenize(referenceText);
  const predTokens = tokenize(predictionMarkdown);

  const strictDist = levenshteinDistance(strictRef, strictPred);
  const normDist = levenshteinDistance(normRef, normPred);
  const wordDist = levenshteinDistance(refTokens, predTokens);
  const overlap = multisetOverlap(refTokens, predTokens);
  const simDenom = Math.max(normRef.length, normPred.length, 1);

  return {
    cer: strictRef.length === 0 ? (strictPred.length === 0 ? 0 : 1) : strictDist / strictRef.length,
    normalized_cer: normRef.length === 0 ? (normPred.length === 0 ? 0 : 1) : normDist / normRef.length,
    wer: refTokens.length === 0 ? (predTokens.length === 0 ? 0 : 1) : wordDist / refTokens.length,
    normalized_edit_similarity: clampUnit(1 - normDist / simDenom),
    text_coverage: refTokens.length === 0 ? 1 : overlap / refTokens.length,
    unsupported_text_rate: predTokens.length === 0 ? 0 : 1 - overlap / predTokens.length,
  };
}

const unwrapField = (value: unknown): unknown => (isRecord(value) && 'value' in value ? value.value : value);

function isEmptyValue(value: unknown): boolean {
  const u = unwrapField(value);
  return u == null || (typeof u === 'string' && !u.trim()) || (Array.isArray(u) && u.length === 0);
}

function canonicalValue(value: unknown): string {
  const u = unwrapField(value);
  if (Array.isArray(u)) return u.map(canonicalValue).sort().join('|');
  if (isRecord(u)) {
    return Object.entries(u)
      .sort(([l], [r]) => l.localeCompare(r))
      .map(([k, v]) => `${normalizeOcrText(k)}:${canonicalValue(v)}`)
      .join('|');
  }
  if (typeof u === 'number' || typeof u === 'boolean') return String(u);
  if (typeof u === 'string') return normalizeOcrText(u);
  if (typeof u === 'bigint' || typeof u === 'symbol') return normalizeOcrText(String(u));
  return '';
}

export function scoreFields(
  referenceFields: unknown,
  predictionFields: unknown,
  options: FieldMetricOptions = {},
): EvalMetricScores {
  const ref = isRecord(referenceFields) ? referenceFields : {};
  const pred = isRecord(predictionFields) ? predictionFields : {};
  const refKeys = Object.keys(ref).filter((k) => !isEmptyValue(ref[k]));
  const predKeys = Object.keys(pred).filter((k) => !isEmptyValue(pred[k]));
  let tp = 0;
  let fp = 0;
  let fn = 0;

  for (const k of predKeys) {
    if (k in ref && canonicalValue(pred[k]) === canonicalValue(ref[k])) tp += 1;
    else fp += 1;
  }
  for (const k of refKeys) {
    if (!(k in pred) || canonicalValue(pred[k]) !== canonicalValue(ref[k])) fn += 1;
  }

  const precision = tp + fp === 0 ? (refKeys.length === 0 ? 1 : 0) : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const critical = options.criticalFields ?? [];
  const criticalMatches = critical.filter(
    (k) => k in ref && k in pred && canonicalValue(pred[k]) === canonicalValue(ref[k]),
  ).length;

  return {
    field_precision: precision,
    field_recall: recall,
    field_f1: f1,
    critical_field_exact_match: critical.length === 0 ? 1 : criticalMatches / critical.length,
  };
}

function tableCellTokens(rows: unknown): string[] {
  if (!Array.isArray(rows)) return [];
  const token = (col: string, val: unknown): string[] => {
    const c = canonicalValue(val);
    return c === '' ? [] : [`${col}:${c}`];
  };
  return rows.flatMap((row) => {
    if (Array.isArray(row)) return row.flatMap((v, idx) => token(String(idx), v));
    if (isRecord(row)) return Object.entries(row).flatMap(([k, v]) => token(normalizeOcrText(k), v));
    return [];
  });
}

export function scoreTableCells(referenceRows: unknown, predictionRows: unknown): EvalMetricScores {
  const refTokens = tableCellTokens(referenceRows);
  const predTokens = tableCellTokens(predictionRows);
  const overlap = multisetOverlap(refTokens, predTokens);
  const precision = predTokens.length === 0 ? (refTokens.length === 0 ? 1 : 0) : overlap / predTokens.length;
  const recall = refTokens.length === 0 ? 1 : overlap / refTokens.length;
  return { table_cell_f1: precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall) };
}
