import process from 'node:process';

import type { ThinkingLevel } from '@open-ocr/engine/gemini';
import { PROVIDER_IDS, PROVIDER_PROFILES, type ProviderId } from '@open-ocr/engine/providers';

export interface PromptChoice<T extends string> {
  value: T;
  label: string;
  hint?: string;
}

export interface CliPrompter {
  ask(question: string, defaultValue: string): Promise<string>;
  confirm(question: string, defaultValue: boolean): Promise<boolean>;
  choose?<T extends string>(
    question: string,
    choices: ReadonlyArray<PromptChoice<T>>,
    defaultValue: T,
  ): Promise<T>;
  close(): void;
}

export const THINKING_LABELS: Record<ThinkingLevel, string> = {
  MINIMAL: 'MINIMAL — fastest, least reasoning',
  LOW: 'LOW — light reasoning',
  MEDIUM: 'MEDIUM — balanced (recommended)',
  HIGH: 'HIGH — strong reasoning',
  XHIGH: 'XHIGH — extra-high model-dependent reasoning',
  MAX: 'MAX — maximum reasoning effort',
};

export async function promptSelect<T extends string>(
  prompter: CliPrompter,
  writeOutput: (text: string) => void,
  question: string,
  choices: ReadonlyArray<PromptChoice<T>>,
  defaultValue: T,
  normalize: (value: string) => string = (value) => value,
): Promise<T> {
  const defaultIndex = choices.findIndex((c) => c.value === defaultValue);
  if (defaultIndex < 0) throw new Error(`Invalid default ${question.toLowerCase()}: ${defaultValue}`);
  if (prompter.choose) return prompter.choose(question, choices, defaultValue);

  writeOutput(`${question}:\n`);
  choices.forEach((c, idx) => {
    writeOutput(`  ${idx + 1}. ${c.label}${c.value === defaultValue ? ' (default)' : ''}\n`);
  });
  for (;;) {
    const answer = await prompter.ask(`Choose ${question.toLowerCase()} by number or value`, String(defaultIndex + 1));
    const normalized = normalize(answer.trim());
    if (/^\d+$/u.test(normalized)) {
      const selected = choices[Number(normalized) - 1];
      if (selected) return selected.value;
    }
    const selected = choices.find((c) => c.value === normalized || c.value.toLowerCase() === normalized.toLowerCase());
    if (selected) return selected.value;
    writeOutput(`Invalid ${question.toLowerCase()} "${answer}". Enter 1-${choices.length} or a listed value.\n`);
  }
}

export async function promptRequired(
  prompter: CliPrompter,
  writeOutput: (text: string) => void,
  question: string,
  defaultValue = '',
): Promise<string> {
  for (;;) {
    const answer = (await prompter.ask(question, defaultValue)).trim();
    if (answer) return answer;
    writeOutput(`${question} is required.\n`);
  }
}

export function promptProvider(
  prompter: CliPrompter,
  writeOutput: (text: string) => void,
  defaultProvider: ProviderId = 'gemini',
): Promise<ProviderId> {
  return promptSelect(
    prompter,
    writeOutput,
    'Provider',
    PROVIDER_IDS.map((id) => ({ value: id, label: `${PROVIDER_PROFILES[id].label} (${id})` })),
    defaultProvider,
    (value) => value.toLowerCase(),
  );
}

const CUSTOM_MODEL_CHOICE = '__custom_model__';

export async function promptModel(
  prompter: CliPrompter,
  writeOutput: (text: string) => void,
  provider: ProviderId,
  preferredModel: string | undefined,
  question = 'Model',
  requiredLabel = 'Model ID',
): Promise<string> {
  const profile = PROVIDER_PROFILES[provider];
  if (profile.models.length === 0) return promptRequired(prompter, writeOutput, requiredLabel, preferredModel ?? '');
  const choices: Array<PromptChoice<string>> = profile.models.map((m) => ({ value: m, label: m }));
  if (preferredModel && preferredModel !== CUSTOM_MODEL_CHOICE && !profile.models.includes(preferredModel) && provider !== 'gemini') {
    choices.unshift({ value: preferredModel, label: `${preferredModel} (configured)` });
  }
  if (provider !== 'gemini') choices.push({ value: CUSTOM_MODEL_CHOICE, label: 'Enter a custom model ID' });
  const defaultModel = preferredModel && choices.some((c) => c.value === preferredModel)
    ? preferredModel
    : profile.defaultModel ?? profile.models[0];
  const selected = await promptSelect(prompter, writeOutput, question, choices, defaultModel);
  return selected === CUSTOM_MODEL_CHOICE ? promptRequired(prompter, writeOutput, 'Custom model ID') : selected;
}

type ClackModule = typeof import('@clack/prompts');
let cachedClack: Promise<ClackModule> | undefined;
const loadClack = (): Promise<ClackModule> => (cachedClack ??= import('@clack/prompts'));

function promptAbortError(): Error & { code: string } {
  return Object.assign(new Error('Aborted with Ctrl+C'), { name: 'AbortError', code: 'ABORT_ERR' });
}

/** Interactive terminal prompts (lazy-loads @clack/prompts on first use). */
export function terminalPrompter(): CliPrompter {
  const unwrap = <T>(clack: ClackModule, value: T | symbol): T => {
    if (clack.isCancel(value)) throw promptAbortError();
    return value;
  };
  return {
    async ask(question: string, defaultValue: string): Promise<string> {
      const clack = await loadClack();
      return unwrap(clack, await clack.text({
        message: question,
        output: process.stderr,
        ...(defaultValue.length > 0 ? { placeholder: defaultValue, defaultValue } : {}),
      }));
    },
    async confirm(question: string, defaultValue: boolean): Promise<boolean> {
      const clack = await loadClack();
      return unwrap(clack, await clack.confirm({ message: question, initialValue: defaultValue, output: process.stderr }));
    },
    async choose<T extends string>(question: string, choices: ReadonlyArray<PromptChoice<T>>, defaultValue: T): Promise<T> {
      const clack = await loadClack();
      return unwrap(clack, await clack.select<string>({
        message: question,
        options: choices.map((e) => ({ value: e.value, label: e.label, ...(e.hint ? { hint: e.hint } : {}) })),
        initialValue: defaultValue,
        showInstructions: true,
        output: process.stderr,
      })) as T;
    },
    close(): void { /* Clack restores terminal state after each prompt. */ },
  };
}

export function isPromptAbort(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ABORT_ERR' || error.name === 'AbortError' || error.message === 'Aborted with Ctrl+C';
}
