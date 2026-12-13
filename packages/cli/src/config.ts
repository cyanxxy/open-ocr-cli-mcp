import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { parseEnv } from 'node:util';

import type { ThinkingLevel } from '@open-ocr/engine/gemini';
import { registerSecretForRedaction } from '@open-ocr/engine/gemini/errorPayload';
import {
  GATEWAY_IDS,
  GEMINI_MODELS,
  PROVIDER_IDS,
  isKimiK3Route,
  isLocalBaseUrl,
  knownModelThinkingLevels,
  providerDefaultApiKeyEnv,
  providerDefaultModel,
  providerDefaultThinkingLevel,
  providerTokenPrice,
  resolveProviderBaseUrl,
  type GatewayId,
  type ProviderId,
} from '@open-ocr/engine/providers';
import { DEFAULT_TEMPLATE_MAX_TOKENS, getExtractionPreset, listExtractionPresets } from '@open-ocr/engine/templates';
import { CliExitError } from './errors';
import { confineCallerPath, jsonSyntaxLocation, openRegularFile, realpathOfNearestAncestor } from './fileBoundary';
import { parsePageSelection } from './inputs';
import { asRecord } from './jsonValidation';
import { OCR_REQUEST_LIMITS, PRICE_PER_MILLION_LIMIT } from './limits';
import {
  CLI_FORMATS,
  CLI_MODES,
  SUPPORTED_MODELS,
  type CliConfigFile,
  type CliFormat,
  type CliMode,
  type ExtractCommandFlags,
  type ResolvedCliOptions,
} from './types';

const DEFAULT_CONFIG = {
  provider: 'gemini' as ProviderId,
  gateway: 'direct' as GatewayId,
  model: 'gemini-3.8-flash',
  thinking: 'MEDIUM' as ThinkingLevel,
  includeThoughts: false,
  progress: 'standard' as ResolvedCliOptions['progress'],
  mode: 'simple' as CliMode,
  format: 'markdown' as CliFormat,
  concurrency: 2,
  retries: 3,
  timeoutSeconds: 120,
  maxFiles: 1000,
  maxTotalMb: 5120,
  hidden: false,
  defaultExcludes: true,
  resume: true,
  overwrite: false,
  failFast: false,
  jsonl: false,
  dryRun: false,
  quiet: false,
  verbose: false,
  stdinName: 'stdin',
  detectImages: false,
  detectMath: false,
  maxTokens: 32768,
  maxIterations: 5,
  confidenceThreshold: 0.8,
  requestsPerMinute: 0,
};

const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_MODEL_ID_LENGTH = 256;
// eslint-disable-next-line no-control-regex
const MODEL_ID_FORBIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const O_NONBLOCK: number = (fsConstants as { O_NONBLOCK?: number }).O_NONBLOCK ?? 0;

const STRING_KEYS = [
  'provider', 'gateway', 'model', 'baseUrl', 'thinking', 'progress', 'mode', 'preset', 'format', 'output', 'pages',
  'apiKeyEnv', 'schema', 'cloudflareAccountId', 'cloudflareGatewayId', 'cloudflareTokenEnv',
  'cloudflareByokAlias', 'cloudflareProvider',
] as const;
const NUMBER_KEYS = [
  'concurrency', 'retries', 'timeoutSeconds', 'maxFiles', 'maxTotalMb', 'maxTokens',
  'maxIterations', 'confidenceThreshold', 'maxCostUsd', 'requestsPerMinute',
  'inputPricePerMillionUsd', 'outputPricePerMillionUsd',
] as const;
const BOOLEAN_KEYS = [
  'resume', 'overwrite', 'failFast', 'hidden', 'defaultExcludes', 'detectImages', 'detectMath', 'cloudflareByok',
] as const;
const ARRAY_KEYS = ['exclude', 'instructions'] as const;
const KNOWN_CONFIG_KEYS = new Set<string>([...STRING_KEYS, ...NUMBER_KEYS, ...BOOLEAN_KEYS, ...ARRAY_KEYS]);

const PROVIDER_COUPLED_KEYS = [
  'model', 'thinking', 'baseUrl', 'apiKeyEnv', 'cloudflareProvider', 'cloudflareByok',
  'cloudflareByokAlias', 'maxTokens', 'inputPricePerMillionUsd', 'outputPricePerMillionUsd',
] as const satisfies readonly (keyof CliConfigFile)[];
const GATEWAY_COUPLED_KEYS = ['baseUrl', 'cloudflareByok', 'cloudflareByokAlias'] as const satisfies readonly (keyof CliConfigFile)[];
const MODEL_COUPLED_KEYS = ['thinking', 'maxTokens', 'inputPricePerMillionUsd', 'outputPricePerMillionUsd'] as const satisfies readonly (keyof CliConfigFile)[];
const PRICE_CONFIG_KEYS = ['inputPricePerMillionUsd', 'outputPricePerMillionUsd'] as const satisfies readonly (keyof CliConfigFile)[];
const ROUTING_CONFIG_KEYS = [
  'baseUrl', 'apiKeyEnv', 'cloudflareAccountId', 'cloudflareGatewayId', 'cloudflareTokenEnv',
  'cloudflareProvider', 'cloudflareByok', 'cloudflareByokAlias',
] as const satisfies readonly (keyof CliConfigFile)[];

function configurationError(message: string, hint = 'Check the request, command flags, and configuration.'): CliExitError {
  return new CliExitError(message, 2, { code: 'CONFIG_INVALID', category: 'configuration', retryable: false, hint });
}

function credentialError(message: string): CliExitError {
  return new CliExitError(message, 2, {
    code: 'AUTH_MISSING',
    category: 'authentication',
    retryable: false,
    hint: 'Configure the named credential environment variable; never pass a raw key as an argument.',
  });
}

function configFileError(error: unknown, displayPath: string): CliExitError | undefined {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return configurationError(`Configuration file not found: ${displayPath}`);
  if (code === 'EISDIR') return configurationError(`Configuration path is not a file: ${displayPath}`);
  if (code === 'ENOTREG') return configurationError(`Configuration path is not a regular file: ${displayPath}`);
  if (code === 'EACCES' || code === 'EPERM') return configurationError(`Configuration file is not readable: ${displayPath}`);
  return undefined;
}

function pickConfig(value: Record<string, unknown>, label: string): CliConfigFile {
  const checks: Array<[readonly string[], (v: unknown) => boolean, string]> = [
    [STRING_KEYS, (v) => typeof v === 'string', 'a string'],
    [NUMBER_KEYS, (v) => typeof v === 'number' && Number.isFinite(v), 'a finite number'],
    [BOOLEAN_KEYS, (v) => typeof v === 'boolean', 'a boolean'],
    [ARRAY_KEYS, (v) => Array.isArray(v) && v.every((item) => typeof item === 'string'), 'an array of strings'],
  ];
  for (const [keys, ok, expected] of checks) {
    for (const key of keys) {
      if (value[key] !== undefined && !ok(value[key])) {
        throw configurationError(`${label}: "${key}" must be ${expected}`);
      }
    }
  }
  const unknownKeys = Object.keys(value).filter((key) => !KNOWN_CONFIG_KEYS.has(key));
  if (unknownKeys.length > 0) {
    process.stderr.write(`${label}: ignoring unknown configuration key(s): ${unknownKeys.join(', ')}\n`);
  }
  return Object.fromEntries(Object.entries(value).filter(([key]) => KNOWN_CONFIG_KEYS.has(key)));
}

async function readConfigFile(
  filePath: string,
  required: boolean,
  displayPath = filePath,
  regularFileOnly = false,
): Promise<CliConfigFile> {
  try {
    const handle = regularFileOnly ? await openRegularFile(filePath, displayPath) : await open(filePath, 'r');
    let raw: string;
    try {
      if ((await handle.stat()).size > MAX_CONFIG_BYTES) {
        throw configurationError(`Configuration file exceeds the 1 MB limit: ${displayPath}`);
      }
      raw = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
    return pickConfig(asRecord(JSON.parse(raw) as unknown, displayPath), displayPath);
  } catch (error) {
    if (error instanceof CliExitError) throw error;
    if (!required && (error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    if (error instanceof SyntaxError) {
      throw configurationError(`Invalid JSON in ${displayPath}${jsonSyntaxLocation(error)}`);
    }
    throw configFileError(error, displayPath)
      ?? configurationError(`${displayPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function environmentDisablesConfig(): boolean {
  const value = process.env.OPEN_OCR_NO_CONFIG?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

export function cliConfigDisabled(value?: string | false, disabled = false): boolean {
  return disabled || value === false || (value === undefined && environmentDisablesConfig());
}

export function defaultCliThinkingLevel(provider: ProviderId, model: string): ThinkingLevel {
  return providerDefaultThinkingLevel(provider, model);
}

export function cliThinkingLevels(provider: ProviderId, model: string): readonly ThinkingLevel[] {
  const known = knownModelThinkingLevels(provider, model);
  if (known) return known;
  if (provider === 'openrouter') return ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH', 'MAX'];
  if (provider === 'muse') return ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH'];
  return ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH'];
}

export function userHomeDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir();
}

function userConfigPath(homeDirectory = userHomeDirectory()): string {
  return path.join(homeDirectory, '.config', 'open-ocr-cli', 'config.json');
}

export async function readUserConfig(homeDirectory = userHomeDirectory()): Promise<CliConfigFile> {
  const filePath = userConfigPath(homeDirectory);
  return readConfigFile(filePath, false, filePath, true);
}

function configuredModelOf(config: CliConfigFile): string | undefined {
  const provider = config.provider ?? DEFAULT_CONFIG.provider;
  return config.model ?? (PROVIDER_IDS.includes(provider) ? providerDefaultModel(provider) : undefined);
}

/** Merge two config layers, dropping provider/gateway/model-coupled keys when the higher layer switches them. */
export function mergeConfigLayers(lower: CliConfigFile, higher: CliConfigFile): CliConfigFile {
  const inherited: Record<string, unknown> = { ...lower };
  const drop = (keys: readonly (keyof CliConfigFile)[]): void => {
    for (const key of keys) delete inherited[key];
  };
  if (higher.provider !== undefined && higher.provider !== (lower.provider ?? DEFAULT_CONFIG.provider)) {
    drop(PROVIDER_COUPLED_KEYS);
  }
  if (higher.gateway !== undefined && higher.gateway !== (lower.gateway ?? DEFAULT_CONFIG.gateway)) {
    drop(GATEWAY_COUPLED_KEYS);
  }
  if (higher.model !== undefined && higher.model !== configuredModelOf(lower)) {
    drop(MODEL_COUPLED_KEYS);
  }
  return { ...(inherited as CliConfigFile), ...higher };
}

function assertConfigDoesNotRoute(config: CliConfigFile, source: 'project' | 'mcp'): void {
  const routing: string[] = ROUTING_CONFIG_KEYS.filter((key) => config[key] !== undefined);
  if (config.gateway !== undefined && config.gateway !== 'direct') routing.unshift('gateway');
  if (routing.length === 0) return;
  if (source === 'project') {
    throw configurationError(
      `.open-ocr-cli.json cannot set ${routing.join(', ')}: a project configuration may not choose where requests or credentials are sent`,
      'Move these keys to ~/.config/open-ocr-cli/config.json or a file passed with --config, pass them as flags, or run with --no-config.',
    );
  }
  throw configurationError(
    `configPath cannot set ${routing.join(', ')}: a configuration supplied by the MCP caller may not choose where requests or credentials are sent`,
    'Routing belongs to the operator who starts the MCP server: set it in ~/.config/open-ocr-cli/config.json '
      + 'or the server environment (OPEN_OCR_PROVIDER, OPEN_OCR_GATEWAY, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_AI_GATEWAY_ID).',
  );
}

async function assertProjectOutputStaysInProject(project: CliConfigFile, cwd: string): Promise<void> {
  const hint = 'Pass --output/--overwrite explicitly, set them in ~/.config/open-ocr-cli/config.json or a file passed with --config, or run with --no-config.';
  if (project.overwrite !== undefined) {
    throw configurationError('.open-ocr-cli.json cannot set overwrite: replacing existing files must be the caller\'s own choice', hint);
  }
  if (project.output === undefined) return;
  const root = await realpath(cwd);
  const target = await realpathOfNearestAncestor(path.resolve(cwd, project.output));
  const relative = path.relative(root, target);
  const outside = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  if (outside || relative.split(path.sep).includes('.git')) {
    throw configurationError(
      `.open-ocr-cli.json output must stay inside the project and outside .git: ${project.output} resolves to ${target}`,
      hint,
    );
  }
}

export async function loadCliConfig(cwd: string, explicitPath?: string, disabled = false): Promise<CliConfigFile> {
  const hermetic = disabled || environmentDisablesConfig();
  if (hermetic && !explicitPath) return {};
  const explicit = explicitPath ? await readConfigFile(path.resolve(cwd, explicitPath), true, explicitPath) : {};
  if (hermetic) return explicit;
  const [user, project] = await Promise.all([
    readConfigFile(userConfigPath(), false),
    readConfigFile(path.join(cwd, '.open-ocr-cli.json'), false),
  ]);
  assertConfigDoesNotRoute(project, 'project');
  await assertProjectOutputStaysInProject(project, cwd);
  return mergeConfigLayers(mergeConfigLayers(user, project), explicit);
}

export const OPERATOR_CEILING_KEYS = [
  'maxFiles', 'maxTotalMb', 'maxCostUsd', 'requestsPerMinute', 'concurrency',
] as const;
export type OperatorCeilingKey = (typeof OPERATOR_CEILING_KEYS)[number];
export type OperatorCeilings = Partial<Record<OperatorCeilingKey, number>>;

const CEILING_FLAGS: Record<OperatorCeilingKey, { flag: keyof ExtractCommandFlags; field: string }> = {
  maxFiles: { flag: 'maxFiles', field: 'execution.maxFiles' },
  maxTotalMb: { flag: 'maxTotalMb', field: 'execution.maxTotalMb' },
  maxCostUsd: { flag: 'maxCost', field: 'execution.maxCostUsd' },
  requestsPerMinute: { flag: 'requestsPerMinute', field: 'execution.requestsPerMinute' },
  concurrency: { flag: 'concurrency', field: 'execution.concurrency' },
};

function pickCeilings(config: CliConfigFile): OperatorCeilings {
  const ceilings: OperatorCeilings = {};
  for (const key of OPERATOR_CEILING_KEYS) {
    const value = config[key];
    if (typeof value === 'number' && !(key === 'requestsPerMinute' && value === 0)) ceilings[key] = value;
  }
  return ceilings;
}

export function applyOperatorCeilings(
  flags: ExtractCommandFlags,
  fileConfig: CliConfigFile,
  ceilings: OperatorCeilings,
): { flags: ExtractCommandFlags; warnings: string[] } {
  const clamped: ExtractCommandFlags = { ...flags };
  const warnings: string[] = [];
  for (const key of OPERATOR_CEILING_KEYS) {
    const ceiling = ceilings[key];
    if (ceiling === undefined) continue;
    const { flag, field } = CEILING_FLAGS[key];
    const raw = (flags[flag] as string | number | undefined) ?? fileConfig[key];
    const requested = raw === undefined ? undefined : Number(raw);
    const unlimited = requested === undefined || (key === 'requestsPerMinute' && requested === 0);
    if (!unlimited && Number.isFinite(requested) && requested <= ceiling) {
      (clamped as Record<string, unknown>)[flag] = requested;
      continue;
    }
    (clamped as Record<string, unknown>)[flag] = ceiling;
    if (raw !== undefined) {
      warnings.push(
        `${field} ${String(raw)} exceeds the operator's limit of ${ceiling} (~/.config/open-ocr-cli/config.json); using ${ceiling}`,
      );
    }
  }
  return { flags: clamped, warnings };
}

export interface McpCallerConfig {
  fileConfig: CliConfigFile;
  ceilings: OperatorCeilings;
  operatorSchema: boolean;
}

function assertMcpConfigDoesNotPrice(config: CliConfigFile, source: 'configPath' | '.open-ocr-cli.json'): void {
  const pricing = PRICE_CONFIG_KEYS.filter((key) => config[key] !== undefined);
  if (pricing.length === 0) return;
  throw configurationError(
    `${source} cannot set ${pricing.join(', ')} over MCP: prices decide whether the operator's maxCostUsd ceiling and the usage-unknown cost gate can trip`,
    'Prices belong to the operator who starts the MCP server: set inputPricePerMillionUsd and '
      + 'outputPricePerMillionUsd in ~/.config/open-ocr-cli/config.json, or rely on the verified price table.',
  );
}

function withOperatorPricesOnlyForOperatorModel(merged: CliConfigFile, user: CliConfigFile): CliConfigFile {
  if (PRICE_CONFIG_KEYS.every((key) => merged[key] === undefined)) return merged;
  const providerOf = (c: CliConfigFile): string => c.provider ?? DEFAULT_CONFIG.provider;
  if (providerOf(merged) === providerOf(user) && configuredModelOf(merged) === configuredModelOf(user)) return merged;
  const { inputPricePerMillionUsd: _in, outputPricePerMillionUsd: _out, ...rest } = merged;
  return rest;
}

export async function loadMcpCallerConfig(
  cwd: string,
  configPath?: string,
  callerNoConfig = false,
): Promise<McpCallerConfig> {
  const operatorDisabled = environmentDisablesConfig();
  const userPath = userConfigPath();
  const user = operatorDisabled ? {} : await readConfigFile(userPath, false, userPath, true);
  const ceilings = pickCeilings(user);
  if (callerNoConfig) return { fileConfig: {}, ceilings, operatorSchema: false };

  let explicit: CliConfigFile = {};
  if (configPath) {
    const absolute = await confineCallerPath(cwd, configPath, 'configPath');
    explicit = await readConfigFile(absolute, true, configPath, true);
    assertConfigDoesNotRoute(explicit, 'mcp');
    assertMcpConfigDoesNotPrice(explicit, 'configPath');
    if (explicit.output !== undefined) await confineCallerPath(cwd, explicit.output, 'output', 'write');
  }
  if (operatorDisabled) return { fileConfig: explicit, ceilings, operatorSchema: false };

  const projectPath = path.join(cwd, '.open-ocr-cli.json');
  const project = await readConfigFile(projectPath, false, projectPath, true);
  assertConfigDoesNotRoute(project, 'project');
  assertMcpConfigDoesNotPrice(project, '.open-ocr-cli.json');
  await assertProjectOutputStaysInProject(project, cwd);
  return {
    fileConfig: withOperatorPricesOnlyForOperatorModel(mergeConfigLayers(mergeConfigLayers(user, project), explicit), user),
    ceilings,
    operatorSchema: user.schema !== undefined && project.schema === undefined && explicit.schema === undefined,
  };
}

export const PROJECT_ENV_CREDENTIALS: readonly string[] = [
  ...new Set([...PROVIDER_IDS.map(providerDefaultApiKeyEnv), 'CLOUDFLARE_AI_GATEWAY_TOKEN']),
];

function readProjectEnvFile(envPath: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(envPath, fsConstants.O_RDONLY | O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw configFileError(error, envPath) ?? configurationError(`Project .env is not readable: ${envPath}`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      process.stderr.write(`${envPath}: ignoring .env because it is not a regular file\n`);
      return undefined;
    }
    if (stat.size > MAX_CONFIG_BYTES) throw configurationError(`Project .env exceeds the 1 MB limit: ${envPath}`);
    return readFileSync(fd, 'utf8');
  } catch (error) {
    if (error instanceof CliExitError) throw error;
    throw configFileError(error, envPath) ?? configurationError(`Project .env is not readable: ${envPath}`);
  } finally {
    closeSync(fd);
  }
}

export function localEnvironment(cwd: string, disabled = false): NodeJS.ProcessEnv {
  if (disabled || environmentDisablesConfig()) return { ...process.env };
  const envPath = path.join(cwd, '.env');
  const contents = readProjectEnvFile(envPath);
  if (contents === undefined) return { ...process.env };
  const parsed = parseEnv(contents);
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of PROJECT_ENV_CREDENTIALS) {
    if (parsed[name] !== undefined && environment[name] === undefined) environment[name] = parsed[name];
  }
  const ignored = Object.keys(parsed)
    .filter((name) => !PROJECT_ENV_CREDENTIALS.includes(name) && /^(?:OPEN_OCR_|CLOUDFLARE_)/u.test(name))
    .sort();
  if (ignored.length > 0) {
    process.stderr.write(
      `${envPath}: ignoring ${ignored.join(', ')}; a project .env may only supply ${PROJECT_ENV_CREDENTIALS.join(', ')}\n`,
    );
  }
  return environment;
}

export function credentialSetupGuidance(apiKeyEnv: string, cwd: string, provider = 'provider'): string {
  const projectLine = PROJECT_ENV_CREDENTIALS.includes(apiKeyEnv)
    ? `  Project:      add ${apiKeyEnv}=your-key to ${path.join(cwd, '.env')} (keep it out of version control)`
    : `  A project .env can supply only ${PROJECT_ENV_CREDENTIALS.join(', ')}; export ${apiKeyEnv} in your shell or the MCP server environment instead.`;
  return [
    `Set ${apiKeyEnv} with your ${provider} API key before running extraction:`,
    `  macOS/Linux: export ${apiKeyEnv}="your-key"`,
    `  PowerShell:   $env:${apiKeyEnv}="your-key"`,
    projectLine,
    'Then run: open-ocr-cli doctor (agents: doctor --json emits the same checks machine-readably)',
  ].join('\n');
}

function parseNumber(
  value: string | number | undefined,
  fallback: number | undefined,
  label: string,
  min: number,
  max: number,
  integerOnly: boolean,
): number | undefined {
  if (value === undefined) return fallback;
  if (typeof value === 'string' && value.trim() === '') throw configurationError(`${label} cannot be empty`);
  const parsed = typeof value === 'number' ? value : Number(value);
  if (integerOnly) {
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
      throw configurationError(`${label} must be an integer from ${min} to ${max}`);
    }
  } else if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw configurationError(`${label} must be between ${min} and ${max}`);
  }
  return parsed;
}

const intInRange = (v: string | number | undefined, fallback: number, label: string, min: number, max: number): number =>
  parseNumber(v, fallback, label, min, max, true)!;
const numInRange = (v: string | number | undefined, fallback: number, label: string, min: number, max: number): number =>
  parseNumber(v, fallback, label, min, max, false)!;
const optNumInRange = (v: string | number | undefined, label: string, min: number, max: number): number | undefined =>
  parseNumber(v, undefined, label, min, max, false);

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], label: string, fallback: T): T {
  if (value === undefined) return fallback;
  if (!allowed.includes(value as T)) throw configurationError(`${label} must be one of: ${allowed.join(', ')}`);
  return value as T;
}

export type OptionVocabulary = 'flag' | 'field';

const OPTION_NAMES = {
  provider: ['--provider', 'provider.id'],
  gateway: ['--gateway', 'provider.gateway'],
  model: ['--model', 'provider.model'],
  thinking: ['--thinking', 'extraction.thinking'],
  mode: ['--mode', 'extraction.mode'],
  format: ['--format', 'extraction.contentFormat'],
  progress: ['--progress', 'extraction.progress'],
  schema: ['--schema', 'extraction.schema'],
  preset: ['--preset', 'extraction.preset'],
  pages: ['--pages', 'extraction.pages'],
  maxTokens: ['--max-tokens', 'extraction.maxTokens'],
  maxIterations: ['--max-iterations', 'extraction.maxIterations'],
  confidenceThreshold: ['--confidence-threshold', 'extraction.confidenceThreshold'],
  concurrency: ['--concurrency', 'execution.concurrency'],
  retries: ['--retries', 'execution.retries'],
  timeout: ['--timeout', 'execution.timeoutSeconds'],
  maxFiles: ['--max-files', 'execution.maxFiles'],
  maxTotalMb: ['--max-total-mb', 'execution.maxTotalMb'],
  maxCost: ['--max-cost', 'execution.maxCostUsd'],
  requestsPerMinute: ['--requests-per-minute', 'execution.requestsPerMinute'],
  inputPrice: ['--input-price', 'inputPricePerMillionUsd'],
  outputPrice: ['--output-price', 'outputPricePerMillionUsd'],
  cloudflareByok: ['--cloudflare-byok', 'cloudflareByok'],
  cloudflareByokAlias: ['--cloudflare-byok-alias', 'cloudflareByokAlias'],
} as const satisfies Record<string, readonly [flag: string, field: string]>;

function validateThinkingLevel(
  provider: ProviderId,
  model: string,
  level: ThinkingLevel,
  label: string,
  isKimiK3: boolean,
): ThinkingLevel {
  const known = knownModelThinkingLevels(provider, model);
  if (!isKimiK3 && provider !== 'openrouter' && !(provider === 'muse' && ['muse-spark-1.3', 'muse-wonder-1.0'].includes(model)) && level === 'MAX') {
    throw configurationError(`${label} max is supported by Kimi K3/K3.1, Muse Spark 1.3 Standard, Muse Wonder, and model-dependent OpenRouter routes`);
  }
  if (provider !== 'openrouter' && provider !== 'muse' && known === undefined && level === 'XHIGH') {
    throw configurationError(`${label} xhigh is supported by Muse, models whose thinking levels include it, and model-dependent OpenRouter routes`);
  }
  if (isKimiK3 && level === 'MEDIUM') {
    throw configurationError(`Kimi K3 supports ${label} low, high, or max; medium would be an ambiguous silent upgrade`);
  }
  if (isKimiK3 && level === 'XHIGH') {
    throw configurationError(`Kimi K3 supports ${label} low, high, or max; xhigh is not a Kimi K3 effort`);
  }
  const normalized: ThinkingLevel = isKimiK3 && level === 'MINIMAL' ? 'LOW' : level;
  if (known && !known.includes(normalized)) {
    throw configurationError(
      `${model} supports ${label} ${known.map((item) => item.toLowerCase()).join(', ')}; ${normalized.toLowerCase()} is not supported`,
    );
  }
  return normalized;
}

export function resolveCliOptions(
  flags: ExtractCommandFlags,
  fileConfig: CliConfigFile,
  cwd: string,
  vocabulary: OptionVocabulary = 'flag',
  env: NodeJS.ProcessEnv = process.env,
): ResolvedCliOptions {
  const name = (key: keyof typeof OPTION_NAMES): string => OPTION_NAMES[key][vocabulary === 'flag' ? 0 : 1];
  const envVal = (key: string): string | undefined => env[key]?.trim() || undefined;

  const envProvider = envVal('OPEN_OCR_PROVIDER');
  const envGateway = envVal('OPEN_OCR_GATEWAY');
  const configuredProvider = fileConfig.provider ?? DEFAULT_CONFIG.provider;
  const selectedProvider = flags.provider ?? envProvider;
  const provider = oneOf<ProviderId>(
    selectedProvider ?? configuredProvider,
    PROVIDER_IDS,
    flags.provider === undefined && envProvider !== undefined ? 'OPEN_OCR_PROVIDER' : name('provider'),
    DEFAULT_CONFIG.provider,
  );
  const providerMatches = selectedProvider === undefined || selectedProvider === configuredProvider;

  const configuredGateway = fileConfig.gateway ?? DEFAULT_CONFIG.gateway;
  const selectedGateway = flags.gateway ?? envGateway;
  const gateway = oneOf<GatewayId>(
    selectedGateway ?? configuredGateway,
    GATEWAY_IDS,
    flags.gateway === undefined && envGateway !== undefined ? 'OPEN_OCR_GATEWAY' : name('gateway'),
    DEFAULT_CONFIG.gateway,
  );
  const gatewayMatches = selectedGateway === undefined || selectedGateway === configuredGateway;

  const envContextMatches = flags.provider === undefined || flags.provider === (envProvider ?? configuredProvider);
  const envModel = envContextMatches ? envVal('OPEN_OCR_MODEL') : undefined;
  const selectedModel = flags.model ?? envModel;
  const configuredModel = providerMatches ? fileConfig.model ?? providerDefaultModel(provider) : providerDefaultModel(provider);
  const model = selectedModel ?? configuredModel ?? providerDefaultModel(provider);
  const modelLabel = flags.model === undefined && envModel !== undefined ? 'OPEN_OCR_MODEL' : name('model');
  if (!model) {
    throw configurationError(provider === 'openai-compatible'
      ? `${modelLabel} is required for the openai-compatible provider`
      : `${modelLabel} cannot be empty`);
  }
  if (MODEL_ID_FORBIDDEN_CHARS.test(model)) {
    throw configurationError(`${modelLabel} contains a control, line-separator, or bidirectional-formatting character`);
  }
  if (model.length > MAX_MODEL_ID_LENGTH) {
    throw configurationError(`${modelLabel} exceeds ${MAX_MODEL_ID_LENGTH} characters`);
  }
  if (provider === 'gemini' && !GEMINI_MODELS.includes(model as (typeof GEMINI_MODELS)[number])) {
    throw configurationError(`${modelLabel} must be one of: ${SUPPORTED_MODELS.join(', ')}`);
  }

  const modelMatches = providerMatches && (selectedModel === undefined || selectedModel === configuredModel);
  const envThinking = envContextMatches && (flags.model === undefined || flags.model === (envModel ?? configuredModel))
    ? envVal('OPEN_OCR_THINKING')
    : undefined;
  const configuredThinking = flags.thinking ?? envThinking ?? (modelMatches ? fileConfig.thinking : undefined);
  const thinkingLabel = flags.thinking === undefined && envThinking !== undefined ? 'OPEN_OCR_THINKING' : name('thinking');
  const isKimiK3 = isKimiK3Route(provider, model);
  const thinking = validateThinkingLevel(
    provider,
    model,
    oneOf<ThinkingLevel>(
      configuredThinking?.toUpperCase(),
      ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH', 'MAX'],
      thinkingLabel,
      defaultCliThinkingLevel(provider, model),
    ),
    thinkingLabel,
    isKimiK3,
  );

  const schemaPath = flags.schema ?? fileConfig.schema;
  const hasSchema = (flags.customSchema ?? false) || Boolean(schemaPath);
  const preset = flags.preset ?? fileConfig.preset;
  const rawMode = oneOf<CliMode>(flags.mode ?? fileConfig.mode, CLI_MODES, name('mode'), DEFAULT_CONFIG.mode);
  const mode: CliMode = preset && !flags.mode && !fileConfig.mode ? 'template' : rawMode;
  const format = oneOf<CliFormat>(
    flags.format ?? fileConfig.format ?? (hasSchema ? 'json' : undefined),
    CLI_FORMATS,
    name('format'),
    DEFAULT_CONFIG.format,
  );
  const progress = oneOf<ResolvedCliOptions['progress']>(
    flags.progress ?? fileConfig.progress,
    ['off', 'standard', 'detailed'],
    name('progress'),
    DEFAULT_CONFIG.progress,
  );

  if (hasSchema && preset) throw configurationError(`${name('schema')} cannot be combined with ${name('preset')}`);
  if (mode === 'template' && !preset) throw configurationError(`${name('preset')} is required when ${name('mode')} template is selected`);
  if (preset && mode !== 'template') throw configurationError(`${name('preset')} is only available in template mode`);
  if (preset) getExtractionPreset(preset);
  if (format === 'csv' && mode !== 'template') throw configurationError(`${name('format')} csv is only available in template mode`);
  if (format === 'csv' && preset && getExtractionPreset(preset).outputShape !== 'table') {
    const tablePresets = listExtractionPresets().filter((c) => c.outputShape === 'table').map((c) => c.id).join(', ');
    throw configurationError(
      `${name('preset')} ${preset} extracts a single record per document, so it cannot produce CSV rows; `
        + `use ${name('format')} json or markdown, or a table preset: ${tablePresets}`,
    );
  }
  if (hasSchema && mode !== 'simple') throw configurationError(`${name('schema')} is only available in simple mode`);
  if (hasSchema && format !== 'json') throw configurationError(`${name('schema')} requires ${name('format')} json`);

  const pages = flags.pages ?? fileConfig.pages;
  let selectedPages: number[] | undefined;
  if (pages !== undefined) {
    try {
      selectedPages = parsePageSelection(pages);
    } catch (error) {
      throw configurationError(`${name('pages')}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const defaultMaxTokens = mode === 'template'
    ? DEFAULT_TEMPLATE_MAX_TOKENS
    : isKimiK3 ? (mode === 'agentic' ? 32_768 : 131_072) : DEFAULT_CONFIG.maxTokens;
  const configuredMaxTokens = flags.maxTokens ?? (modelMatches && mode !== 'template' ? fileConfig.maxTokens : undefined);
  const maxTokens = intInRange(
    configuredMaxTokens,
    defaultMaxTokens,
    name('maxTokens'),
    OCR_REQUEST_LIMITS.maxTokens.min,
    provider === 'gemini' ? 65536 : OCR_REQUEST_LIMITS.maxTokens.max,
  );

  const cloudflareAccountId = flags.cloudflareAccountId ?? envVal('CLOUDFLARE_ACCOUNT_ID') ?? fileConfig.cloudflareAccountId;
  const cloudflareGatewayId = flags.cloudflareGatewayId ?? envVal('CLOUDFLARE_AI_GATEWAY_ID') ?? fileConfig.cloudflareGatewayId;
  const cloudflareProvider = flags.cloudflareProvider ?? (providerMatches ? fileConfig.cloudflareProvider : undefined);
  const baseUrl = resolveProviderBaseUrl({
    provider,
    gateway,
    baseUrl: flags.baseUrl ?? (providerMatches && gatewayMatches ? fileConfig.baseUrl : undefined),
    cloudflareAccountId,
    cloudflareGatewayId,
    cloudflareProvider,
  });
  const apiKeyEnv = flags.apiKeyEnv ?? (providerMatches ? fileConfig.apiKeyEnv : undefined) ?? providerDefaultApiKeyEnv(provider);
  const cloudflareByok = flags.cloudflareByok ?? (providerMatches && gatewayMatches ? fileConfig.cloudflareByok : undefined) ?? false;
  const apiKey = cloudflareByok ? '' : env[apiKeyEnv]?.trim() || '';
  const cloudflareByokAlias = flags.cloudflareByokAlias ?? (providerMatches && gatewayMatches ? fileConfig.cloudflareByokAlias : undefined);
  if (cloudflareByok && gateway !== 'cloudflare') throw configurationError(`${name('cloudflareByok')} requires ${name('gateway')} cloudflare`);
  if (cloudflareByokAlias && !cloudflareByok) throw configurationError(`${name('cloudflareByokAlias')} requires ${name('cloudflareByok')}`);

  const gatewayTokenEnv = flags.cloudflareTokenEnv ?? fileConfig.cloudflareTokenEnv ?? 'CLOUDFLARE_AI_GATEWAY_TOKEN';
  const gatewayToken = gateway === 'cloudflare' ? env[gatewayTokenEnv]?.trim() : undefined;
  for (const key of new Set([apiKeyEnv, gatewayTokenEnv, ...PROJECT_ENV_CREDENTIALS])) {
    registerSecretForRedaction(env[key]);
  }

  const hasFlagPrice = flags.inputPrice !== undefined || flags.outputPrice !== undefined;
  const inputPricePerMillionUsd = optNumInRange(
    hasFlagPrice ? flags.inputPrice : modelMatches ? fileConfig.inputPricePerMillionUsd : undefined,
    name('inputPrice'), PRICE_PER_MILLION_LIMIT.min, PRICE_PER_MILLION_LIMIT.max,
  );
  const outputPricePerMillionUsd = optNumInRange(
    hasFlagPrice ? flags.outputPrice : modelMatches ? fileConfig.outputPricePerMillionUsd : undefined,
    name('outputPrice'), PRICE_PER_MILLION_LIMIT.min, PRICE_PER_MILLION_LIMIT.max,
  );
  if ((inputPricePerMillionUsd === undefined) !== (outputPricePerMillionUsd === undefined)) {
    throw configurationError(`${name('inputPrice')} and ${name('outputPrice')} must be supplied together`);
  }
  const maxCostUsd = optNumInRange(
    flags.maxCost ?? fileConfig.maxCostUsd,
    name('maxCost'), OCR_REQUEST_LIMITS.maxCostUsd.min, OCR_REQUEST_LIMITS.maxCostUsd.max,
  );
  const canAccountCost = provider === 'openrouter'
    || providerTokenPrice({ provider, model, inputPricePerMillionUsd, outputPricePerMillionUsd }, 0) !== undefined;
  if (maxCostUsd !== undefined && !canAccountCost) {
    throw configurationError(
      `${name('maxCost')} for ${provider}/${model} requires both ${name('inputPrice')} and ${name('outputPrice')} because the API does not report a portable cost`,
    );
  }

  return {
    provider, gateway, apiKey, apiKeyEnv, model, baseUrl, gatewayToken, gatewayTokenEnv,
    cloudflareAccountId, cloudflareGatewayId, cloudflareByok, cloudflareByokAlias, cloudflareProvider,
    inputPricePerMillionUsd, outputPricePerMillionUsd,
    thinking, thinkingExplicit: configuredThinking !== undefined,
    includeThoughts: mode === 'agentic' && progress !== 'off',
    progress, mode, preset, format,
    output: flags.output ?? fileConfig.output,
    outputPathKind: flags.outputPathKind ?? 'auto',
    ...(pages !== undefined ? { pages, selectedPages } : {}),
    concurrency: intInRange(flags.concurrency ?? fileConfig.concurrency, DEFAULT_CONFIG.concurrency, name('concurrency'), OCR_REQUEST_LIMITS.concurrency.min, OCR_REQUEST_LIMITS.concurrency.max),
    retries: intInRange(flags.retries ?? fileConfig.retries, DEFAULT_CONFIG.retries, name('retries'), OCR_REQUEST_LIMITS.retries.min, OCR_REQUEST_LIMITS.retries.max),
    timeoutSeconds: intInRange(flags.timeout ?? fileConfig.timeoutSeconds, DEFAULT_CONFIG.timeoutSeconds, name('timeout'), OCR_REQUEST_LIMITS.timeoutSeconds.min, OCR_REQUEST_LIMITS.timeoutSeconds.max),
    maxFiles: intInRange(flags.maxFiles ?? fileConfig.maxFiles, DEFAULT_CONFIG.maxFiles, name('maxFiles'), OCR_REQUEST_LIMITS.maxFiles.min, OCR_REQUEST_LIMITS.maxFiles.max),
    maxTotalMb: numInRange(flags.maxTotalMb ?? fileConfig.maxTotalMb, DEFAULT_CONFIG.maxTotalMb, name('maxTotalMb'), OCR_REQUEST_LIMITS.maxTotalMb.min, OCR_REQUEST_LIMITS.maxTotalMb.max),
    excludes: [...(fileConfig.exclude ?? []), ...(flags.exclude ?? [])],
    configExcludes: (fileConfig.exclude ?? []).filter((pattern) => !(flags.exclude ?? []).includes(pattern)),
    instructions: [...(fileConfig.instructions ?? []), ...(flags.instruction ?? [])],
    hidden: flags.hidden ?? fileConfig.hidden ?? DEFAULT_CONFIG.hidden,
    defaultExcludes: flags.defaultExcludes ?? fileConfig.defaultExcludes ?? DEFAULT_CONFIG.defaultExcludes,
    resume: flags.resume ?? fileConfig.resume ?? DEFAULT_CONFIG.resume,
    overwrite: flags.overwrite ?? fileConfig.overwrite ?? DEFAULT_CONFIG.overwrite,
    failFast: flags.failFast ?? fileConfig.failFast ?? DEFAULT_CONFIG.failFast,
    jsonl: flags.jsonl ?? DEFAULT_CONFIG.jsonl,
    dryRun: flags.dryRun ?? DEFAULT_CONFIG.dryRun,
    quiet: flags.quiet ?? DEFAULT_CONFIG.quiet,
    verbose: flags.verbose ?? DEFAULT_CONFIG.verbose,
    stdinName: flags.stdinName ?? DEFAULT_CONFIG.stdinName,
    stdinType: flags.stdinType,
    detectImages: flags.detectImages ?? fileConfig.detectImages ?? DEFAULT_CONFIG.detectImages,
    detectMath: flags.detectMath ?? fileConfig.detectMath ?? DEFAULT_CONFIG.detectMath,
    maxTokens,
    maxTokensExplicit: configuredMaxTokens !== undefined,
    maxIterations: intInRange(flags.maxIterations ?? fileConfig.maxIterations, DEFAULT_CONFIG.maxIterations, name('maxIterations'), OCR_REQUEST_LIMITS.maxIterations.min, OCR_REQUEST_LIMITS.maxIterations.max),
    confidenceThreshold: numInRange(flags.confidenceThreshold ?? fileConfig.confidenceThreshold, DEFAULT_CONFIG.confidenceThreshold, name('confidenceThreshold'), OCR_REQUEST_LIMITS.confidenceThreshold.min, OCR_REQUEST_LIMITS.confidenceThreshold.max),
    schemaPath,
    maxCostUsd,
    requestsPerMinute: intInRange(flags.requestsPerMinute ?? fileConfig.requestsPerMinute, DEFAULT_CONFIG.requestsPerMinute, name('requestsPerMinute'), OCR_REQUEST_LIMITS.requestsPerMinute.min, OCR_REQUEST_LIMITS.requestsPerMinute.max),
    cwd,
  };
}

export function assertCredentialsAvailable(options: ResolvedCliOptions): void {
  if (options.dryRun) return;
  const permitsMissingKey = options.cloudflareByok || (options.provider === 'openai-compatible' && isLocalBaseUrl(options.baseUrl));
  if (!options.apiKey && !permitsMissingKey) {
    const label = options.provider === 'gemini' ? 'Gemini' : options.provider === 'kimi' ? 'Kimi' : options.provider === 'muse' ? 'Muse' : options.provider;
    throw credentialError(`${label} API key is missing.\n${credentialSetupGuidance(options.apiKeyEnv, options.cwd, label)}`);
  }
  const gatewayTokenEnv = options.gatewayTokenEnv ?? 'CLOUDFLARE_AI_GATEWAY_TOKEN';
  if (options.gateway === 'cloudflare' && options.cloudflareByok && !options.gatewayToken) {
    throw credentialError(`Cloudflare BYOK requires ${gatewayTokenEnv} for gateway authentication`);
  }
}

interface ModeScopedOption {
  flag: string;
  field?: string;
  modes: readonly CliMode[];
}

const MODE_SCOPED_OPTIONS = {
  detectImages: { flag: '--detect-images', field: 'extraction.detectImages', modes: ['simple'] },
  detectMath: { flag: '--detect-math', field: 'extraction.detectMath', modes: ['simple'] },
  instructions: { flag: '--instruction', field: 'extraction.instructions', modes: ['simple', 'template', 'agentic'] },
  maxTokens: { flag: '--max-tokens', field: 'extraction.maxTokens', modes: ['simple', 'template', 'agentic'] },
  maxIterations: { flag: '--max-iterations', field: 'extraction.maxIterations', modes: ['agentic'] },
  confidenceThreshold: { flag: '--confidence-threshold', field: 'extraction.confidenceThreshold', modes: ['agentic'] },
  progress: { flag: '--progress', field: 'extraction.progress', modes: ['agentic'] },
  retries: { flag: '--retries', field: 'execution.retries', modes: ['simple', 'template'] },
  verbose: { flag: '--verbose', modes: ['agentic'] },
} as const satisfies Record<string, ModeScopedOption>;

export type ModeScopedOptionKey = keyof typeof MODE_SCOPED_OPTIONS;
const MODE_SCOPED_OPTION_DETAILS: Record<ModeScopedOptionKey, ModeScopedOption> = MODE_SCOPED_OPTIONS;

export function ignoredModeScopedOptions(supplied: readonly ModeScopedOptionKey[], mode: CliMode): ModeScopedOptionKey[] {
  return supplied.filter((key) => !MODE_SCOPED_OPTIONS[key].modes.some((allowed) => allowed === mode));
}

export function ignoredModeScopedOptionWarning(
  ignored: readonly ModeScopedOptionKey[],
  mode: CliMode,
  surface: 'flag' | 'field',
): string | undefined {
  const names = ignored.map((key) => MODE_SCOPED_OPTION_DETAILS[key][surface]).filter((n): n is string => n !== undefined);
  return names.length > 0 ? `ignoring option(s) that ${mode} mode does not use: ${names.join(', ')}` : undefined;
}

export function suppliedModeScopedFlags(flags: ExtractCommandFlags): ModeScopedOptionKey[] {
  const supplied: ModeScopedOptionKey[] = [];
  if (flags.detectImages !== undefined) supplied.push('detectImages');
  if (flags.detectMath !== undefined) supplied.push('detectMath');
  if (flags.instruction !== undefined && flags.instruction.length > 0) supplied.push('instructions');
  if (flags.maxTokens !== undefined) supplied.push('maxTokens');
  if (flags.maxIterations !== undefined) supplied.push('maxIterations');
  if (flags.confidenceThreshold !== undefined) supplied.push('confidenceThreshold');
  if (flags.progress !== undefined) supplied.push('progress');
  if (flags.retries !== undefined) supplied.push('retries');
  if (flags.verbose === true) supplied.push('verbose');
  return supplied;
}
