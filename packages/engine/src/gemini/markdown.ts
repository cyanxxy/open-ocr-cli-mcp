/** CommonMark fence-aware Markdown parsing and normalization helpers. */

import type { ExtractedContent } from './types';

export interface FenceOpener {
  char: '`' | '~';
  length: number;
  info: string;
}

export interface FencedBlock {
  language: string;
  content: string;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u;
const LEADING_REASONING = /^\s*<(think|thinking|reasoning)>[\s\S]*?<\/\1>/iu;
const TRAILING_REASONING = /<(think|thinking|reasoning)>(?:(?!<\1>)[\s\S])*?<\/\1>\s*$/iu;
const ATX_HEADING = /^ {0,3}(#{1,6})(?=[ \t]|$)(.*)$/u;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/u;
const NON_PARAGRAPH_START = /^(?: {4}|\t| {0,3}(?:[-*+]\s|\d{1,9}[.)]\s|>|\||#{1,6}(?:\s|$)|`{3}|~{3}|<))/u;

export function parseFenceOpener(line: string): FenceOpener | undefined {
  const match = FENCE_OPEN.exec(line);
  if (!match) return undefined;
  const [, run, rawInfo] = match;
  const info = rawInfo.trim();
  if (run[0] === '`' && info.includes('`')) return undefined;
  return { char: run[0] as FenceOpener['char'], length: run.length, info };
}

export function closesFence(line: string, opener: FenceOpener): boolean {
  const match = FENCE_CLOSE.exec(line);
  return Boolean(match && match[1][0] === opener.char && match[1].length >= opener.length);
}

export function fenceLanguage(opener: FenceOpener): string {
  return opener.info.split(/\s+/u)[0]?.toLowerCase() ?? '';
}

export function fencedBlocks(text: string): FencedBlock[] {
  const blocks: FencedBlock[] = [];
  let opener: FenceOpener | undefined;
  let body: string[] = [];
  for (const line of text.split('\n')) {
    if (!opener) {
      opener = parseFenceOpener(line);
      body = [];
    } else if (closesFence(line, opener)) {
      blocks.push({ language: fenceLanguage(opener), content: body.join('\n') });
      opener = undefined;
    } else {
      body.push(line);
    }
  }
  if (opener) blocks.push({ language: fenceLanguage(opener), content: body.join('\n') });
  return blocks;
}

export function stripReasoningBlocks(text: string): string {
  let result = text;
  for (const pattern of [LEADING_REASONING, TRAILING_REASONING]) {
    for (let guard = 0; guard < 16; guard += 1) {
      const next = result.replace(pattern, '');
      if (next === result) break;
      result = next;
    }
  }
  return result;
}

function trimTrailingBlankLines(text: string): string {
  let cut = text.length;
  for (;;) {
    let scan = cut;
    while (scan > 0 && (text[scan - 1] === ' ' || text[scan - 1] === '\t')) scan -= 1;
    if (scan === 0 || text[scan - 1] !== '\n') break;
    cut = scan - 1;
  }
  return text.slice(0, cut);
}

export function normalizeModelMarkdown(text: string): string {
  const lf = text.replace(/\r\n?/gu, '\n');
  return trimTrailingBlankLines(stripReasoningBlocks(lf).replace(/^(?:[ \t]*\n)+/u, ''))
    .replace(/^[ \t]+$/u, '');
}

function trimBlankEdges(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start += 1;
  while (end > start && lines[end - 1].trim() === '') end -= 1;
  return lines.slice(start, end);
}

type Section = ExtractedContent['sections'][number];

export function markdownToSections(markdown: string): Pick<ExtractedContent, 'title' | 'sections'> {
  const sections: Section[] = [];
  let title: string | undefined;
  let current: { heading?: string; level?: number; content: string[] } = { content: [] };
  let fence: FenceOpener | undefined;

  const commit = (): void => {
    const content = trimBlankEdges(current.content);
    if (current.heading !== undefined || content.some((line) => line.trim() !== '')) {
      sections.push({
        ...(current.heading !== undefined ? { heading: current.heading } : {}),
        ...(current.level !== undefined ? { level: current.level } : {}),
        content,
      });
    }
  };

  const startSection = (heading: string, level: number): void => {
    if (
      level === 1 && title === undefined && sections.length === 0
      && current.heading === undefined && current.content.every((line) => line.trim() === '')
    ) {
      title = heading;
      current = { content: [] };
      return;
    }
    commit();
    current = { heading, level, content: [] };
  };

  for (const line of markdown.split('\n')) {
    if (fence) {
      current.content.push(line);
      if (closesFence(line, fence)) fence = undefined;
      continue;
    }
    const opener = parseFenceOpener(line);
    if (opener) {
      fence = opener;
      current.content.push(line);
      continue;
    }
    const atx = ATX_HEADING.exec(line);
    if (atx) {
      const heading = atx[2].replace(/[ \t]+#+[ \t]*$/u, '').replace(/^[ \t]*#+[ \t]*$/u, '').trim();
      startSection(heading, atx[1].length);
      continue;
    }
    const setext = SETEXT_UNDERLINE.exec(line);
    if (setext) {
      const prev = current.content.at(-1);
      const before = current.content.at(-2);
      if (
        prev !== undefined && prev.trim() !== '' && !NON_PARAGRAPH_START.test(prev)
        && (before === undefined || before.trim() === '')
      ) {
        current.content.pop();
        startSection(prev.trim(), setext[1][0] === '=' ? 1 : 2);
        continue;
      }
    }
    current.content.push(line);
  }
  commit();
  return { ...(title !== undefined ? { title } : {}), sections };
}

export function sectionsToMarkdown(content: Pick<ExtractedContent, 'title' | 'sections' | 'content'>): string {
  const blocks: string[] = [];
  if (content.title?.trim()) blocks.push(`# ${content.title.trim()}`);
  for (const section of content.sections) {
    const level = Math.min(6, Math.max(1, Math.trunc(section.level ?? 2)));
    if (section.heading?.trim()) blocks.push(`${'#'.repeat(level)} ${section.heading.trim()}`);
    const body = trimBlankEdges(section.content.flatMap((line) => line.replace(/\r\n?/gu, '\n').split('\n')));
    if (body.length > 0) blocks.push(body.join('\n'));
  }
  if (blocks.length === 0 && content.content?.trim()) blocks.push(content.content.trim());
  return blocks.join('\n\n');
}
