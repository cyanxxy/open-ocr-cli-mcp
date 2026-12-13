import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {
  applyThinkingConfig,
  getGenAIClient,
  recordGeminiUsage,
  type GeminiModel,
} from '@open-ocr/engine/gemini';
import {
  GATEWAY_IDS,
  GEMINI_MODELS,
  PROVIDER_IDS,
  createChatCompletion,
  createProviderExecutionContext,
  geminiRequestApiKey,
  knownModelThinkingLevels,
  providerDefaultApiKeyEnv,
  providerDefaultBaseUrl,
  providerDefaultModel,
  providerRequestHeaders,
  providerTokenPrice,
  resolveProviderBaseUrl,
  waitForProviderRequestSlot,
  type GatewayId,
  type ProviderId,
  type ProviderRuntimeConfig,
} from '@open-ocr/engine/providers';
import {
  cliThinkingLevels,
  credentialSetupGuidance,
  defaultCliThinkingLevel,
  mergeConfigLayers,
  readUserConfig,
  userHomeDirectory,
} from './config';
import { asCliExitError, CliExitError } from './errors';
import {
  THINKING_LABELS,
  isPromptAbort,
  promptModel,
  promptProvider,
  promptSelect,
  terminalPrompter,
  type CliPrompter,
} from './prompter';
import type { CliConfigFile } from './types';

export const CREDENTIAL_PROBE_TIMEOUT_MS = 60_000;
export type InitPrompter = CliPrompter;

export interface InitFlags {
  global?: boolean;
  force?: boolean;
  yes?: boolean;
  skipValidation?: boolean;
  provider?: ProviderId;
  gateway?: GatewayId;
  model?: string;
}

export interface InitResult {
  configPath: string;
  written: boolean;
  credentialStatus: 'valid' | 'missing' | 'skipped';
  apiKeyEnvironmentVariable: string;
  provider: ProviderId;
  gateway: GatewayId;
}

interface InitRuntime {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdinIsTTY?: boolean;
  stderrIsTTY?: boolean;
  prompter?: InitPrompter;
  validateCredentials?: (apiKey: string, model: string) => Promise<void>;
  writeOutput?: (text: string) => void;
  homeDirectory?: string;
}

const pathExists = (filePath: string): Promise<boolean> =>
  fs.access(filePath, fsConstants.F_OK).then(() => true, () => false);

function choice<T extends string>(value: string, allowed: readonly T[], label: string): T {
  if (!allowed.includes(value as T)) throw new Error(`${label} must be one of: ${allowed.join(', ')}`);
  return value as T;
}

function integer(value: string, label: string, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new Error(`${label} must be an integer from ${min} to ${max}`);
  return parsed;
}

function optionalPositiveNumber(value: string, label: string, max: number): number | undefined {
  if (!value.trim()) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > max) throw new Error(`${label} must be greater than zero and at most ${max}`);
  return parsed;
}

async function writeConfigAtomically(configPath: string, config: CliConfigFile): Promise<void> {
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  const temp = `${configPath}.${process.pid}.tmp`;
  try {
    await fs.writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temp, configPath);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function validateProviderCredentials(
  config: ProviderRuntimeConfig,
  timeoutMs = CREDENTIAL_PROBE_TIMEOUT_MS,
): Promise<void> {
  const runtime = config.runtime ?? createProviderExecutionContext();
  runtime.configureUsagePricing(config);
  const probeThinkingLevel = cliThinkingLevels(config.provider, config.model)[0] ?? defaultCliThinkingLevel(config.provider, config.model);
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    if (config.provider === 'gemini') {
      const client = getGenAIClient(geminiRequestApiKey(config), {
        baseUrl: config.gateway === 'cloudflare' ? config.baseUrl : undefined,
        headers: config.gateway === 'cloudflare' ? providerRequestHeaders(config) : undefined,
      });
      await waitForProviderRequestSlot(signal, runtime);
      const response = await client.models.generateContent({
        model: config.model,
        contents: 'Reply with OK.',
        config: applyThinkingConfig({ maxOutputTokens: 1024, abortSignal: signal }, config.model as GeminiModel, { level: probeThinkingLevel }),
      });
      recordGeminiUsage(response, config.model as GeminiModel, runtime);
      return;
    }
    await createChatCompletion({ ...config, runtime, thinkingConfig: { level: probeThinkingLevel } }, {
      messages: [{ role: 'user', content: 'Reply with OK.' }],
      maxTokens: 1024,
      signal,
    });
  } catch (error) {
    if (!signal.aborted) throw error;
    const seconds = Math.ceil(timeoutMs / 1000);
    throw new CliExitError(
      `The ${config.provider} endpoint did not answer the credential check within ${seconds} second${seconds === 1 ? '' : 's'}`,
      1,
      { cause: error, code: 'TIMEOUT', category: 'limit', retryable: true, hint: 'Check that the configured endpoint is reachable and responding, then retry.' },
    );
  }
}

export async function runInit(flags: InitFlags, runtime: InitRuntime = {}): Promise<InitResult> {
  const cwd = runtime.cwd ?? process.cwd();
  const env = runtime.env ?? process.env;
  const writeOutput = runtime.writeOutput ?? ((text: string) => process.stdout.write(text));
  const ownsPrompter = runtime.prompter === undefined;
  if (ownsPrompter && !flags.yes && (!(runtime.stdinIsTTY ?? process.stdin.isTTY) || !(runtime.stderrIsTTY ?? process.stderr.isTTY))) {
    throw asCliExitError(new Error('Interactive init requires a terminal (TTY); pass --yes for non-interactive setup'), 2);
  }
  const prompter = runtime.prompter ?? terminalPrompter();
  const home = runtime.homeDirectory ?? userHomeDirectory();
  const configPath = flags.global ? path.join(home, '.config', 'open-ocr-cli', 'config.json') : path.join(cwd, '.open-ocr-cli.json');
  const projectScoped = !flags.global;

  if (projectScoped && flags.gateway !== undefined && flags.gateway !== 'direct') {
    throw new CliExitError('Gateway routing cannot be stored in a project configuration', 2, {
      code: 'CONFIG_INVALID', category: 'configuration', retryable: false,
      hint: 'Run `open-ocr-cli init --global` to configure a gateway in your user configuration.',
    });
  }

  try {
    if (await pathExists(configPath) && !flags.force) {
      if (flags.yes || !(await prompter.confirm(`Configuration exists at ${configPath}. Replace it?`, false))) {
        writeOutput(`Configuration already exists at ${configPath}; kept it unchanged. Use --force to replace it.\n`);
        return { configPath, written: false, credentialStatus: 'skipped', apiKeyEnvironmentVariable: 'GEMINI_API_KEY', provider: 'gemini', gateway: 'direct' };
      }
    }

    const ask = async (q: string, def: string): Promise<string> => (flags.yes ? def : prompter.ask(q, def));
    const provider = flags.provider !== undefined
      ? choice<ProviderId>(flags.provider, PROVIDER_IDS, 'Provider')
      : flags.yes ? 'gemini' : await promptProvider(prompter, writeOutput, 'gemini');
    const gateway = flags.gateway !== undefined
      ? choice<GatewayId>(flags.gateway, GATEWAY_IDS, 'Gateway')
      : flags.yes || projectScoped ? 'direct' : await promptSelect<GatewayId>(
          prompter, writeOutput, 'Gateway',
          [{ value: 'direct', label: 'Direct provider API (direct)' }, { value: 'cloudflare', label: 'Cloudflare AI Gateway (cloudflare)' }],
          'direct', (v) => v.toLowerCase(),
        );

    const defaultModel = providerDefaultModel(provider);
    if (!defaultModel && flags.yes && !flags.model) throw new Error('--model is required with --yes for the openai-compatible provider');
    const model = flags.model ?? (flags.yes
      ? await ask('Default model', defaultModel ?? 'your-model')
      : await promptModel(prompter, writeOutput, provider, defaultModel, 'Default model', 'Default model ID'));
    if (!model.trim()) throw new Error('Default model cannot be empty');
    if (provider === 'gemini' && !GEMINI_MODELS.includes(model as GeminiModel)) {
      throw new Error(`Default model must be one of: ${GEMINI_MODELS.join(', ')}`);
    }

    const thinkingOptions = cliThinkingLevels(provider, model);
    const defaultThinking = defaultCliThinkingLevel(provider, model);
    const thinking = flags.yes ? defaultThinking : await promptSelect(
      prompter, writeOutput, 'Thinking level',
      thinkingOptions.map((level) => ({ value: level, label: THINKING_LABELS[level] })),
      defaultThinking, (v) => v.toUpperCase(),
    );

    const concurrency = integer(await ask('Concurrent documents', '2'), 'Concurrency', 1, 16);
    const requestsPerMinute = integer(await ask('Provider requests per minute (0 for unlimited)', '0'), 'Requests per minute', 0, 60_000);
    const maxCostUsd = optionalPositiveNumber(flags.yes ? '' : await prompter.ask('Maximum estimated batch cost in USD (blank for none)', ''), 'Maximum cost', 1_000_000);
    const needsCustomPrice = maxCostUsd !== undefined && provider !== 'openrouter' && providerTokenPrice({ provider, model }, 0) === undefined;
    const inputPricePerMillionUsd = needsCustomPrice ? optionalPositiveNumber(await ask('Input price per million tokens in USD', ''), 'Input price', 1_000_000) : undefined;
    const outputPricePerMillionUsd = needsCustomPrice ? optionalPositiveNumber(await ask('Output price per million tokens in USD', ''), 'Output price', 1_000_000) : undefined;
    if (needsCustomPrice && (inputPricePerMillionUsd === undefined || outputPricePerMillionUsd === undefined)) {
      throw new Error('A maximum cost for this provider requires both input and output token prices');
    }

    const apiKeyEnv = projectScoped ? providerDefaultApiKeyEnv(provider) : await ask('API key environment variable', providerDefaultApiKeyEnv(provider));
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(apiKeyEnv)) throw new Error('API key environment variable must be a valid environment-variable name');

    const baseUrl = gateway === 'direct' && !projectScoped ? await ask('Provider API base URL', providerDefaultBaseUrl(provider)) : undefined;
    const cloudflareAccountId = gateway === 'cloudflare' ? await ask('Cloudflare account ID', env.CLOUDFLARE_ACCOUNT_ID ?? '') : undefined;
    const cloudflareGatewayId = gateway === 'cloudflare' ? await ask('Cloudflare AI Gateway ID', env.CLOUDFLARE_AI_GATEWAY_ID ?? '') : undefined;
    const cloudflareTokenEnv = gateway === 'cloudflare' ? await ask('Cloudflare gateway token environment variable', 'CLOUDFLARE_AI_GATEWAY_TOKEN') : undefined;
    const cloudflareByok = gateway === 'cloudflare' ? (flags.yes ? false : await prompter.confirm('Use a provider key stored in Cloudflare?', false)) : false;
    const cloudflareByokAlias = cloudflareByok ? await ask('Cloudflare stored-key alias (blank for default)', '') : undefined;
    const cloudflareProvider = gateway === 'cloudflare' && provider !== 'gemini' && provider !== 'openrouter'
      ? await ask('Cloudflare custom-provider slug', provider) : undefined;
    if (gateway === 'cloudflare' && (!cloudflareAccountId || !cloudflareGatewayId)) {
      throw new Error('Cloudflare account ID and AI Gateway ID are required');
    }

    const omitUnchosenThinking = flags.yes === true && provider === 'openrouter' && knownModelThinkingLevels(provider, model) === undefined;
    const config: CliConfigFile = {
      provider, gateway, model,
      ...(omitUnchosenThinking ? {} : { thinking }),
      concurrency, requestsPerMinute,
      ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
      ...(inputPricePerMillionUsd !== undefined ? { inputPricePerMillionUsd } : {}),
      ...(outputPricePerMillionUsd !== undefined ? { outputPricePerMillionUsd } : {}),
      retries: 3, timeoutSeconds: 120, resume: true, format: 'markdown',
      ...(projectScoped ? {} : { apiKeyEnv }),
      ...(baseUrl ? { baseUrl } : {}),
      ...(cloudflareAccountId ? { cloudflareAccountId } : {}),
      ...(cloudflareGatewayId ? { cloudflareGatewayId } : {}),
      ...(cloudflareTokenEnv ? { cloudflareTokenEnv } : {}),
      ...(cloudflareByok ? { cloudflareByok: true } : {}),
      ...(cloudflareByokAlias ? { cloudflareByokAlias } : {}),
      ...(cloudflareProvider ? { cloudflareProvider } : {}),
    };

    let credentialStatus: InitResult['credentialStatus'] = 'skipped';
    const apiKey = env[apiKeyEnv]?.trim() ?? '';
    const gatewayToken = cloudflareTokenEnv ? env[cloudflareTokenEnv]?.trim() : undefined;
    const credEnvVar = cloudflareByok && cloudflareTokenEnv ? cloudflareTokenEnv : apiKeyEnv;
    if (!flags.skipValidation) {
      if (cloudflareByok ? !gatewayToken : !apiKey) credentialStatus = 'missing';
      else {
        const resolvedBaseUrl = resolveProviderBaseUrl({ provider, gateway, baseUrl, cloudflareAccountId, cloudflareGatewayId, cloudflareProvider });
        if (runtime.validateCredentials) await runtime.validateCredentials(apiKey, model);
        else {
          await validateProviderCredentials({
            provider, gateway, apiKey, apiKeyEnv, model, baseUrl: resolvedBaseUrl, thinkingConfig: { level: thinking },
            gatewayToken, gatewayTokenEnv: cloudflareTokenEnv, cloudflareAccountId, cloudflareGatewayId,
            cloudflareByok, cloudflareByokAlias, cloudflareProvider,
            runtime: createProviderExecutionContext(),
          });
        }
        credentialStatus = 'valid';
      }
    }

    await writeConfigAtomically(configPath, config);
    writeOutput(`Created ${configPath}\n`);
    if (projectScoped) {
      const userPath = path.join(home, '.config', 'open-ocr-cli', 'config.json');
      const effective = mergeConfigLayers(await readUserConfig(home).catch(() => ({})), config);
      const inherited = [
        ...(effective.baseUrl !== undefined ? [`endpoint ${effective.baseUrl}`] : []),
        ...(effective.apiKeyEnv !== undefined ? [`key variable ${effective.apiKeyEnv}`] : []),
      ];
      writeOutput(inherited.length > 0
        ? `Project configuration keeps provider ${provider}, so it uses the ${inherited.join(' and ')} from ${userPath}; run \`open-ocr-cli init --global\` to change them.\n`
        : `Project configuration uses the ${provider} default endpoint and ${apiKeyEnv}; run \`open-ocr-cli init --global\` to set a custom endpoint, key variable, or gateway.\n`);
    }
    if (credentialStatus === 'valid') writeOutput(`${credEnvVar}: credential validated\n`);
    else if (credentialStatus === 'missing') {
      writeOutput(`${credEnvVar}: not set; credential validation skipped\n${credentialSetupGuidance(credEnvVar, cwd, cloudflareByok ? 'Cloudflare AI Gateway' : provider)}\n`);
    } else writeOutput('Credential validation skipped\n');

    return { configPath, written: true, credentialStatus, apiKeyEnvironmentVariable: credEnvVar, provider, gateway };
  } catch (error) {
    if (isPromptAbort(error)) throw asCliExitError(error, 130);
    throw error;
  } finally {
    if (ownsPrompter) prompter.close();
  }
}
