import process from 'node:process';

import { PROVIDER_IDS, PROVIDER_PROFILES, type GatewayId } from '@open-ocr/engine/providers';
import { listExtractionPresets } from '@open-ocr/engine/templates';
import { cliThinkingLevels, defaultCliThinkingLevel, loadCliConfig, localEnvironment } from './config';
import { asCliExitError } from './errors';
import {
  THINKING_LABELS,
  isPromptAbort,
  promptModel,
  promptProvider,
  promptRequired,
  promptSelect,
  terminalPrompter,
  type CliPrompter,
  type PromptChoice,
} from './prompter';
import type { CliConfigFile } from './types';

export type InteractivePrompter = CliPrompter;

interface InteractiveRuntime {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  config?: CliConfigFile;
  prompter?: InteractivePrompter;
  writeOutput?: (text: string) => void;
}

type InteractiveThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
type InteractiveCommand = 'extract' | 'web' | 'inspect' | 'init' | 'providers' | 'models' | 'presets' | 'doctor' | 'status' | 'help' | 'exit';

const COMMAND_CHOICES: ReadonlyArray<PromptChoice<InteractiveCommand>> = [
  { value: 'extract', label: 'Extract files, images, or PDFs' },
  { value: 'web', label: 'Extract content from public URLs' },
  { value: 'inspect', label: 'Inspect local images or PDFs without API calls' },
  { value: 'init', label: 'Configure a provider and credentials' },
  { value: 'providers', label: 'List supported providers' },
  { value: 'models', label: 'List recommended models' },
  { value: 'presets', label: 'List structured extraction presets' },
  { value: 'doctor', label: 'Check local configuration' },
  { value: 'status', label: 'Inspect a previous batch' },
  { value: 'help', label: 'Show command help' },
  { value: 'exit', label: 'Exit' },
];

const configuredChoice = <T extends string>(candidate: string | undefined, choices: readonly T[], fallback: T): T =>
  (candidate && choices.includes(candidate as T) ? (candidate as T) : fallback);

const splitCsv = (value: string): string[] => value.split(',').map((e) => e.trim()).filter(Boolean);

async function providerArguments(
  prompter: InteractivePrompter,
  writeOutput: (text: string) => void,
  env: NodeJS.ProcessEnv,
  config: CliConfigFile,
): Promise<string[]> {
  const configuredProvider = configuredChoice(config.provider, PROVIDER_IDS, 'gemini');
  const defaultProvider = configuredChoice(env.OPEN_OCR_PROVIDER, PROVIDER_IDS, configuredProvider);
  const provider = await promptProvider(prompter, writeOutput, defaultProvider);
  const providerMatches = provider === configuredProvider;
  const envMatches = provider === defaultProvider;

  const configuredGateway = configuredChoice(config.gateway, ['direct', 'cloudflare'] as const, 'direct');
  const defaultGateway = configuredChoice(env.OPEN_OCR_GATEWAY, ['direct', 'cloudflare'] as const, configuredGateway);
  const gateway = await promptSelect<GatewayId>(
    prompter, writeOutput, 'Gateway',
    [{ value: 'direct', label: 'Direct provider API (direct)' }, { value: 'cloudflare', label: 'Cloudflare AI Gateway (cloudflare)' }],
    defaultGateway,
  );

  const envModel = envMatches ? env.OPEN_OCR_MODEL : undefined;
  const configuredModel = providerMatches ? config.model : undefined;
  const preferredModel = envModel ?? configuredModel ?? PROVIDER_PROFILES[provider].defaultModel;
  const model = await promptModel(prompter, writeOutput, provider, preferredModel);

  const modelMatches = providerMatches && (!config.model || config.model === model);
  const envThinking = envMatches && model === (envModel ?? configuredModel ?? PROVIDER_PROFILES[provider].defaultModel) ? env.OPEN_OCR_THINKING : undefined;
  const configuredThinking = (envThinking ?? (modelMatches ? config.thinking : undefined))?.toLowerCase();
  const thinkingLevels = cliThinkingLevels(provider, model);
  const thinkingValues = thinkingLevels.map((v) => v.toLowerCase() as InteractiveThinkingLevel);
  const defaultThinking = defaultCliThinkingLevel(provider, model).toLowerCase() as InteractiveThinkingLevel;
  const thinking = await promptSelect<InteractiveThinkingLevel>(
    prompter, writeOutput, 'Thinking level',
    thinkingLevels.map((level) => ({ value: level.toLowerCase() as InteractiveThinkingLevel, label: THINKING_LABELS[level] })),
    configuredChoice(configuredThinking, thinkingValues, defaultThinking),
  );

  const defaultKeyEnv = PROVIDER_PROFILES[provider].defaultApiKeyEnv;
  const apiKeyEnv = await promptRequired(prompter, writeOutput, 'API key environment variable', providerMatches ? config.apiKeyEnv ?? defaultKeyEnv : defaultKeyEnv);
  const thinkingChosen = configuredThinking !== undefined || thinking !== defaultThinking;
  const args = [
    '--provider', provider, '--gateway', gateway, '--model', model,
    ...(thinkingChosen ? ['--thinking', thinking] : []),
    '--api-key-env', apiKeyEnv,
  ];
  if (provider === 'openai-compatible') {
    const baseUrl = await promptRequired(prompter, writeOutput, 'Provider API base URL', providerMatches ? config.baseUrl ?? PROVIDER_PROFILES[provider].defaultBaseUrl : PROVIDER_PROFILES[provider].defaultBaseUrl);
    args.push('--base-url', baseUrl);
  }
  if (gateway === 'cloudflare') {
    const accountId = await promptRequired(prompter, writeOutput, 'Cloudflare account ID', env.CLOUDFLARE_ACCOUNT_ID ?? config.cloudflareAccountId ?? '');
    const gatewayId = await promptRequired(prompter, writeOutput, 'Cloudflare AI Gateway ID', env.CLOUDFLARE_AI_GATEWAY_ID ?? config.cloudflareGatewayId ?? '');
    const gatewayTokenEnv = await promptRequired(prompter, writeOutput, 'Cloudflare token environment variable', config.cloudflareTokenEnv ?? 'CLOUDFLARE_AI_GATEWAY_TOKEN');
    args.push('--cloudflare-account-id', accountId, '--cloudflare-gateway-id', gatewayId, '--cloudflare-token-env', gatewayTokenEnv);
    if (provider !== 'gemini' && provider !== 'openrouter') {
      const cfProvider = await promptRequired(prompter, writeOutput, 'Cloudflare custom-provider slug', providerMatches ? config.cloudflareProvider ?? provider : provider);
      args.push('--cloudflare-provider', cfProvider);
    }
    const defaultByok = providerMatches && configuredGateway === 'cloudflare' && config.cloudflareByok === true;
    if (await prompter.confirm('Use a provider key stored in Cloudflare?', defaultByok)) {
      args.push('--cloudflare-byok');
      const alias = (await prompter.ask('Cloudflare stored-key alias (blank for default)', defaultByok ? config.cloudflareByokAlias ?? '' : '')).trim();
      if (alias) args.push('--cloudflare-byok-alias', alias);
    }
  }
  return args;
}

async function outputStyleArgs(prompter: InteractivePrompter, writeOutput: (text: string) => void): Promise<string[]> {
  const style = await promptSelect(prompter, writeOutput, 'Output style', [
    { value: 'text', label: 'Human-readable text' },
    { value: 'json', label: 'Machine-readable JSON' },
  ], 'text');
  return style === 'json' ? ['--json'] : [];
}

async function optionalMaxCost(prompter: InteractivePrompter, writeOutput: (text: string) => void, def: number | undefined): Promise<string> {
  for (;;) {
    const value = (await prompter.ask('Maximum estimated cost in USD (blank for none)', def === undefined ? '' : String(def))).trim();
    if (!value) return '';
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0.000001 && parsed <= 1_000_000) return value;
    writeOutput('Maximum cost must be between 0.000001 and 1000000 USD, or blank.\n');
  }
}

async function extractArguments(prompter: InteractivePrompter, writeOutput: (text: string) => void, env: NodeJS.ProcessEnv, config: CliConfigFile): Promise<string[]> {
  const inputs = splitCsv(await promptRequired(prompter, writeOutput, 'Input files, directories, or globs (comma-separated)'));
  const providerArgs = await providerArguments(prompter, writeOutput, env, config);
  const mode = await promptSelect(prompter, writeOutput, 'OCR mode', [
    { value: 'simple', label: 'Simple OCR' },
    { value: 'template', label: 'Structured preset extraction' },
    { value: 'agentic', label: 'Agentic iterative extraction' },
  ], configuredChoice(config.mode ?? (config.preset ? 'template' : undefined), ['simple', 'template', 'agentic'] as const, 'simple'));
  const args = ['extract', ...inputs, ...providerArgs, '--mode', mode];
  if (mode === 'template') {
    const presets = listExtractionPresets();
    const preset = await promptSelect(
      prompter, writeOutput, 'Preset',
      presets.map((p) => ({ value: p.id, label: `${p.label} — ${p.description}` })),
      presets.find((p) => p.id === config.preset)?.id ?? presets[0].id,
    );
    args.push('--preset', preset);
  }
  const format = await promptSelect(prompter, writeOutput, 'Artifact format', [
    { value: 'markdown', label: 'Markdown' },
    { value: 'json', label: 'JSON' },
    ...(mode === 'template' ? [{ value: 'csv' as const, label: 'CSV' }] : []),
    { value: 'all', label: 'All formats' },
  ], configuredChoice(mode !== 'template' && config.format === 'csv' ? undefined : config.format, ['markdown', 'json', 'csv', 'all'] as const, mode === 'template' ? 'json' : 'markdown'));
  args.push('--format', format);
  const output = (await prompter.ask('Output path (blank for default)', config.output ?? '')).trim();
  if (output) args.push('--output', output);
  const maxCost = await optionalMaxCost(prompter, writeOutput, config.maxCostUsd);
  if (maxCost) args.push('--max-cost', maxCost);
  if (await prompter.confirm('Validate only without calling the provider?', false)) args.push('--dry-run');
  return args;
}

async function webArguments(prompter: InteractivePrompter, writeOutput: (text: string) => void, env: NodeJS.ProcessEnv, config: CliConfigFile): Promise<string[]> {
  const urls = splitCsv(await promptRequired(prompter, writeOutput, 'Public URLs (comma-separated)'));
  const providerArgs = await providerArguments(prompter, writeOutput, env, config);
  const analysis = await promptSelect(prompter, writeOutput, 'URL analysis mode', [
    { value: 'individual', label: 'Analyze each URL individually' },
    { value: 'combined', label: 'Combine all URLs into one result' },
    { value: 'comparison', label: 'Compare the URLs' },
  ], 'individual');
  const format = await promptSelect(prompter, writeOutput, 'Output format', [
    { value: 'markdown', label: 'Markdown' },
    { value: 'json', label: 'JSON' },
  ], configuredChoice(config.format, ['markdown', 'json'] as const, 'markdown'));
  const args = ['web', ...urls, ...providerArgs, '--analysis', analysis, '--format', format];
  const output = (await prompter.ask('Output file (blank for stdout)', config.output ?? '')).trim();
  if (output) args.push('--output', output);
  const maxCost = await optionalMaxCost(prompter, writeOutput, config.maxCostUsd);
  if (maxCost) args.push('--max-cost', maxCost);
  if (await prompter.confirm('Validate only without calling the provider?', false)) args.push('--dry-run');
  return args;
}

export async function promptInteractiveArguments(runtime: InteractiveRuntime = {}): Promise<string[] | undefined> {
  const cwd = runtime.cwd ?? process.cwd();
  const env = runtime.env ?? localEnvironment(cwd);
  const config = runtime.config ?? await loadCliConfig(cwd);
  const writeOutput = runtime.writeOutput ?? ((text: string) => process.stderr.write(text));
  const ownsPrompter = runtime.prompter === undefined;
  const prompter = runtime.prompter ?? terminalPrompter();
  try {
    writeOutput('\nOpen OCR CLI interactive mode\n\n');
    const command = await promptSelect(prompter, writeOutput, 'Command', COMMAND_CHOICES, 'extract');
    switch (command) {
      case 'extract': return await extractArguments(prompter, writeOutput, env, config);
      case 'web': return await webArguments(prompter, writeOutput, env, config);
      case 'inspect': {
        const inputs = splitCsv(await promptRequired(prompter, writeOutput, 'Input files, directories, or globs (comma-separated)'));
        return ['inspect', ...inputs, ...await outputStyleArgs(prompter, writeOutput)];
      }
      case 'init': return ['init'];
      case 'providers': return ['providers', ...await outputStyleArgs(prompter, writeOutput)];
      case 'models': {
        const def = configuredChoice(env.OPEN_OCR_PROVIDER, PROVIDER_IDS, configuredChoice(config.provider, PROVIDER_IDS, 'gemini'));
        return ['models', '--provider', await promptProvider(prompter, writeOutput, def), ...await outputStyleArgs(prompter, writeOutput)];
      }
      case 'presets': return ['presets', ...await outputStyleArgs(prompter, writeOutput)];
      case 'doctor': {
        const cfg = (await prompter.ask('Config path (blank for automatic discovery)', '')).trim();
        return ['doctor', ...(cfg ? ['--config', cfg] : []), ...await outputStyleArgs(prompter, writeOutput)];
      }
      case 'status': {
        const out = (await prompter.ask('Batch output directory', 'open-ocr-output')).trim();
        return ['status', out, ...await outputStyleArgs(prompter, writeOutput)];
      }
      case 'help': {
        const target = await promptSelect(prompter, writeOutput, 'Help topic', [
          { value: 'root', label: 'Main command overview' },
          ...COMMAND_CHOICES.filter((e) => e.value !== 'help' && e.value !== 'exit'),
        ], 'root');
        return target === 'root' ? ['--help'] : ['help', target];
      }
      case 'exit': return undefined;
    }
  } catch (error) {
    if (isPromptAbort(error)) throw asCliExitError(error, 130);
    throw error;
  } finally {
    if (ownsPrompter) prompter.close();
  }
}
