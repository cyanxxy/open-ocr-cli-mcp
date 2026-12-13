import { isRecord } from './shared';

export type OcrUnitTest =
  | { id: string; type: 'present' | 'absent'; text: string; maxDiffs?: number; caseSensitive?: boolean; firstN?: number; lastN?: number }
  | { id: string; type: 'order'; before: string; after: string; maxDiffs?: number }
  | { id: string; type: 'table'; cell: string; maxDiffs?: number; up?: string; down?: string; left?: string; right?: string; topHeading?: string; leftHeading?: string };

export interface OcrUnitTestResult {
  id: string;
  passed: boolean;
}

const TYPOGRAPHY: Record<string, string> = {
  '‘': "'", '’': "'", '‚': "'", '“': '"', '”': '"', '„': '"', '＿': '_',
  '–': '-', '—': '-', '‑': '-', '‒': '-', '−': '-', 'µ': 'μ',
};

export function normalizeUnitTestText(value: string): string {
  let text = value
    .replace(/<br\/?>/gu, ' ')
    .replace(/\*\*(.*?)\*\*/gu, '$1')
    .replace(/__(.*?)__/gu, '$1')
    .replace(/<\/?[bi]>/gu, '')
    .replace(/(\*\*|__)(.*?)\1/gu, '$2')
    .replace(/(\*|_)(.*?)\1/gu, '$2')
    .replace(/\s+/gu, ' ')
    .normalize('NFC');
  for (const [fancy, plain] of Object.entries(TYPOGRAPHY)) text = text.split(fancy).join(plain);
  return text;
}

function substringDistances(needle: string, haystack: string): Int32Array {
  const m = needle.length;
  let prev = new Int32Array(m + 1);
  let cur = new Int32Array(m + 1);
  for (let i = 0; i <= m; i += 1) prev[i] = i;
  const ends = new Int32Array(haystack.length + 1);
  ends[0] = m;
  for (let j = 1; j <= haystack.length; j += 1) {
    cur[0] = 0;
    const ch = haystack[j - 1];
    for (let i = 1; i <= m; i += 1) {
      cur[i] = Math.min(prev[i - 1] + (needle[i - 1] === ch ? 0 : 1), prev[i] + 1, cur[i - 1] + 1);
    }
    ends[j] = cur[m];
    [prev, cur] = [cur, prev];
  }
  return ends;
}

const reverse = (s: string): string => [...s].reverse().join('');

function matchStarts(needle: string, haystack: string, limit: number): number[] {
  const ends = substringDistances(reverse(needle), reverse(haystack));
  const starts: number[] = [];
  for (let j = 1; j < ends.length; j += 1) if (ends[j] <= limit) starts.push(haystack.length - j);
  return starts;
}

function indelRatio(left: string, right: string): number {
  if (!left && !right) return 1;
  let prev = new Int32Array(right.length + 1);
  let cur = new Int32Array(right.length + 1);
  for (let i = 1; i <= left.length; i += 1) {
    for (let j = 1; j <= right.length; j += 1) {
      cur[j] = left[i - 1] === right[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    [prev, cur] = [cur, prev];
  }
  return (2 * prev[right.length]) / (left.length + right.length);
}

type CellId = string;
interface TableData {
  cellText: Map<CellId, string>;
  headingCells: Set<CellId>;
  up: Map<CellId, Set<CellId>>;
  down: Map<CellId, Set<CellId>>;
  left: Map<CellId, Set<CellId>>;
  right: Map<CellId, Set<CellId>>;
}
interface CellSpec { text: string; rowspan: number; colspan: number; heading: boolean }

function buildTable(rows: CellSpec[][]): TableData | undefined {
  const cellText = new Map<CellId, string>();
  const headingCells = new Set<CellId>();
  const meta = new Map<CellId, { row: number; col: number; rowspan: number; colspan: number }>();
  const occupancy: Array<Array<CellId | undefined>> = [];
  const activeSpans: Array<{ id: CellId; remaining: number } | undefined> = [];

  rows.forEach((cells, rowIdx) => {
    const entries: Array<CellId | undefined> = [];
    let col = 0;
    let specIdx = 0;
    while (specIdx < cells.length || col < activeSpans.length) {
      const active = activeSpans[col];
      if (active) {
        entries.push(active.id);
        activeSpans[col] = active.remaining > 1 ? { id: active.id, remaining: active.remaining - 1 } : undefined;
        col += 1;
        continue;
      }
      if (specIdx >= cells.length) { entries.push(undefined); col += 1; continue; }
      const spec = cells[specIdx++];
      const id = `${rowIdx},${col}`;
      cellText.set(id, spec.text);
      if (spec.heading) headingCells.add(id);
      meta.set(id, { row: rowIdx, col, rowspan: spec.rowspan, colspan: spec.colspan });
      for (let off = 0; off < spec.colspan; off += 1) {
        entries.push(id);
        activeSpans[col + off] = spec.rowspan > 1 ? { id, remaining: spec.rowspan - 1 } : undefined;
      }
      col += spec.colspan;
    }
    occupancy.push(entries);
  });
  while (activeSpans.some(Boolean)) {
    occupancy.push(activeSpans.map((active, col) => {
      if (!active) return undefined;
      activeSpans[col] = active.remaining > 1 ? { id: active.id, remaining: active.remaining - 1 } : undefined;
      return active.id;
    }));
  }
  if (cellText.size === 0) return undefined;
  const populated = occupancy.flatMap((row) => row.flatMap((v, idx) => (v ? [idx] : [])));
  if (populated.length === 0) return undefined;
  const width = Math.max(...populated) + 1;
  for (const row of occupancy) row.length = width;
  const height = occupancy.length;

  const rel = (): Map<CellId, Set<CellId>> => new Map([...cellText.keys()].map((id) => [id, new Set<CellId>()]));
  const table: TableData = { cellText, headingCells, up: rel(), down: rel(), left: rel(), right: rel() };
  const addFirst = (target: Set<CellId>, id: CellId, list: Array<CellId | undefined>): void => {
    const n = list.find((v) => v !== undefined && v !== id);
    if (n) target.add(n);
  };
  for (const [id, c] of meta) {
    const rowEnd = c.row + c.rowspan - 1;
    const colEnd = c.col + c.colspan - 1;
    for (let r = c.row; r <= rowEnd && r < height; r += 1) {
      addFirst(table.right.get(id)!, id, occupancy[r].slice(colEnd + 1));
      addFirst(table.left.get(id)!, id, occupancy[r].slice(0, c.col).reverse());
    }
    for (let col = c.col; col <= colEnd && col < width; col += 1) {
      addFirst(table.down.get(id)!, id, occupancy.slice(rowEnd + 1).map((row) => row[col]));
      addFirst(table.up.get(id)!, id, occupancy.slice(0, c.row).reverse().map((row) => row[col]));
    }
  }
  return table;
}

function walkHeadings(table: TableData, start: CellId, relation: Map<CellId, Set<CellId>>): Set<CellId> {
  const headings = new Set<CellId>();
  const ends = new Set<CellId>();
  const visited = new Set<CellId>();
  const pending = [start];
  while (pending.length > 0) {
    const cur = pending.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    if (table.headingCells.has(cur)) headings.add(cur);
    const next = relation.get(cur);
    if (!next || next.size === 0) ends.add(cur);
    else pending.push(...next);
  }
  headings.delete(start);
  ends.delete(start);
  return headings.size > 0 ? headings : ends;
}

function parseMarkdownTables(content: string): TableData[] {
  const tables: TableData[] = [];
  let block: string[] = [];
  const flush = (): void => {
    if (block.length >= 2) {
      const sep = block.findIndex((l) => { const s = l.replaceAll('|', '').trim(); return s !== '' && /^[- :]+$/u.test(s); });
      const rows = block
        .filter((l, i) => i !== sep && !(l.trim() && /^[- :|]+$/u.test(l)))
        .map((l) => {
          const cells = l.split('|').map((c) => c.trim());
          if (cells[0] === '') cells.shift();
          if (cells.at(-1) === '') cells.pop();
          return cells;
        })
        .filter((cells) => cells.length > 0);
      const table = buildTable(rows.map((cells, r) => cells.map((text, c) => ({ text, rowspan: 1, colspan: 1, heading: r === 0 || c === 0 }))));
      if (table) tables.push(table);
    }
    block = [];
  };
  for (const line of content.trim().split('\n')) {
    if (line.includes('|')) block.push(line);
    else flush();
  }
  flush();
  return tables;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function stripTags(html: string): string {
  let text = '';
  let tag: string | undefined;
  for (const ch of html) {
    if (tag === undefined) {
      if (ch === '<') tag = '';
      else text += ch;
    } else if (ch === '>') {
      if (/^br\s*\/?$/iu.test(tag)) text += '\n';
      tag = undefined;
    } else {
      tag += ch;
    }
  }
  return text;
}

function decodeCodePoint(digits: string, radix: number): string {
  const cp = Number.parseInt(digits, radix);
  return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)
    ? String.fromCodePoint(cp)
    : '\ufffd';
}

function htmlText(html: string): string {
  return stripTags(html)
    .replace(/&(#\d+|#x[\da-f]+|\w+);/giu, (entity, code: string) => {
      if (code.startsWith('#x') || code.startsWith('#X')) return decodeCodePoint(code.slice(2), 16);
      if (code.startsWith('#')) return decodeCodePoint(code.slice(1), 10);
      return ENTITIES[code.toLowerCase()] ?? entity;
    })
    .trim();
}

function spanAttribute(attributes: string, name: string, rowsRemaining: number): number {
  const match = new RegExp(`${name}\\s*=\\s*["']?\\s*(\\d+)`, 'iu').exec(attributes);
  if (!match) return 1;
  const value = Number.parseInt(match[1], 10);
  if (value === 0 && name === 'rowspan') return Math.max(1, rowsRemaining);
  return Math.max(1, value || 1);
}

function parseHtmlTables(content: string): TableData[] {
  const tables: TableData[] = [];
  for (const [, tableHtml] of content.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/giu)) {
    const rowMatches = [...tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/giu)];
    const rows = rowMatches.map((rowMatch, rowIdx) => {
      const before = tableHtml.slice(0, rowMatch.index);
      const inHead = before.lastIndexOf('<thead') > before.lastIndexOf('</thead');
      return [...rowMatch[1].matchAll(/<(th|td)\b([^>]*)>([\s\S]*?)<\/\1>/giu)].map(([, tag, attrs, inner]) => ({
        text: htmlText(inner),
        rowspan: spanAttribute(attrs, 'rowspan', rowMatches.length - rowIdx),
        colspan: spanAttribute(attrs, 'colspan', 1),
        heading: tag.toLowerCase() === 'th' || inHead,
      }));
    });
    const table = buildTable(rows);
    if (table) tables.push(table);
  }
  return tables;
}

const cellThreshold = (value: string, maxDiffs: number): number => Math.max(0.5, 1 - maxDiffs / (value.length || 1));

function runTableTest(test: Extract<OcrUnitTest, { type: 'table' }>, content: string): boolean {
  const maxDiffs = test.maxDiffs ?? 0;
  const cell = normalizeUnitTestText(test.cell);
  const relations: Array<[string | undefined, (t: TableData, id: CellId) => Set<CellId>]> = [
    [test.up, (t, id) => t.up.get(id)!],
    [test.down, (t, id) => t.down.get(id)!],
    [test.left, (t, id) => t.left.get(id)!],
    [test.right, (t, id) => t.right.get(id)!],
    [test.leftHeading, (t, id) => walkHeadings(t, id, t.left)],
    [test.topHeading, (t, id) => walkHeadings(t, id, t.up)],
  ];
  for (const table of [...parseMarkdownTables(content), ...parseHtmlTables(content)]) {
    for (const [id, text] of table.cellText) {
      if (indelRatio(cell, normalizeUnitTestText(text)) < cellThreshold(cell, maxDiffs)) continue;
      if (relations.every(([expected, neighbors]) => {
        if (!expected) return true;
        const target = normalizeUnitTestText(expected);
        return [...neighbors(table, id)].some((n) => indelRatio(target, normalizeUnitTestText(table.cellText.get(n) ?? '')) >= cellThreshold(target, maxDiffs));
      })) return true;
    }
  }
  return false;
}

export function runOcrUnitTest(test: OcrUnitTest, markdown: string): boolean {
  const maxDiffs = test.maxDiffs ?? 0;
  switch (test.type) {
    case 'present':
    case 'absent': {
      let query = normalizeUnitTestText(test.text);
      let content = normalizeUnitTestText(markdown);
      if (test.caseSensitive === false) { query = query.toLowerCase(); content = content.toLowerCase(); }
      if (test.firstN && test.lastN) content = content.slice(0, test.firstN) + content.slice(-test.lastN);
      else if (test.firstN) content = content.slice(0, test.firstN);
      else if (test.lastN) content = content.slice(-test.lastN);
      const dist = query ? substringDistances(query, content).reduce((b, d) => Math.min(b, d), query.length) : 0;
      const found = dist <= maxDiffs;
      return test.type === 'present' ? found : !found;
    }
    case 'order': {
      const content = normalizeUnitTestText(markdown);
      const before = matchStarts(normalizeUnitTestText(test.before), content, maxDiffs);
      const after = matchStarts(normalizeUnitTestText(test.after), content, maxDiffs);
      return before.length > 0 && after.length > 0 && Math.min(...before) < Math.max(...after);
    }
    case 'table':
      return runTableTest(test, markdown);
  }
}

export function scoreOcrUnitTests(tests: OcrUnitTest[], markdown: string): { passRate: number; results: OcrUnitTestResult[] } {
  const results = tests.map((test) => ({ id: test.id, passed: runOcrUnitTest(test, markdown) }));
  return { passRate: tests.length === 0 ? 0 : results.filter((r) => r.passed).length / tests.length, results };
}

export function isOcrUnitTest(value: unknown): value is OcrUnitTest {
  if (!isRecord(value)) return false;
  const optNum = (k: string): boolean => value[k] === undefined || (Number.isInteger(value[k]) && (value[k] as number) >= 0);
  const optStr = (k: string): boolean => value[k] === undefined || typeof value[k] === 'string';
  if (typeof value.id !== 'string' || !optNum('maxDiffs')) return false;
  if (value.type === 'present' || value.type === 'absent') {
    return typeof value.text === 'string' && value.text.trim() !== ''
      && (value.caseSensitive === undefined || typeof value.caseSensitive === 'boolean')
      && optNum('firstN') && optNum('lastN');
  }
  if (value.type === 'order') return typeof value.before === 'string' && typeof value.after === 'string';
  if (value.type === 'table') {
    return typeof value.cell === 'string' && ['up', 'down', 'left', 'right', 'topHeading', 'leftHeading'].every(optStr);
  }
  return false;
}
