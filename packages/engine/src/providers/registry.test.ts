import { describe, expect, it } from 'vitest';

import {
  estimateProviderRequestCostUsd,
  GEMINI_MODELS,
  isKimiK3Route,
  isLocalBaseUrl,
  knownModelThinkingLevels,
  providerDefaultThinkingLevel,
  providerProfile,
  providerRequestHeaders,
  providerTokenPrice,
  resolveProviderBaseUrl,
} from './registry';
import { createProviderExecutionContext } from './runtime';
import type { ProviderRuntimeConfig } from './types';

describe('provider registry routing', () => {
  it('keeps current OCR defaults and model-specific reasoning contracts aligned across routes', () => {
    expect(providerProfile('gemini').defaultModel).toBe('gemini-3.8-flash');
    expect(providerProfile('openrouter').defaultModel).toBe('google/gemini-3.8-flash');
    expect(providerProfile('muse').defaultModel).toBe('muse-spark-1.3');
    expect(providerProfile('muse').models.some((model) => model.endsWith('-contributor'))).toBe(false);
    for (const model of ['gemini-3.8-flash', 'gemini-4-argon']) {
      expect(knownModelThinkingLevels('gemini', model)).toEqual(['LOW', 'MEDIUM', 'HIGH']);
      expect(knownModelThinkingLevels('openrouter', `google/${model}:nitro`)).toEqual(['LOW', 'MEDIUM', 'HIGH']);
    }
    expect(providerDefaultThinkingLevel('openrouter', 'google/gemini-3.5-flash-lite')).toBe('MINIMAL');
    expect(knownModelThinkingLevels('muse', 'muse-spark-1.3')).toContain('MAX');
    expect(knownModelThinkingLevels('muse', 'muse-spark-1.3-contributor')).not.toContain('MAX');
    expect(knownModelThinkingLevels('openrouter', 'openai/gpt-6.1-sol')).not.toContain('MINIMAL');
    for (const [provider, model] of [
      ['kimi', 'kimi-k3'], ['kimi', 'kimi-k3.1-pro'], ['kimi', 'kimi-k3.1-pro-highspeed'],
      ['openrouter', 'moonshotai/kimi-k3.1-pro'],
    ] as const) {
      expect(knownModelThinkingLevels(provider, model)).toEqual(['LOW', 'HIGH', 'MAX']);
      expect(providerDefaultThinkingLevel(provider, model)).toBe('MAX');
    }
    expect(knownModelThinkingLevels('muse', 'muse-wonder-1.0')).toContain('MAX');
    expect(knownModelThinkingLevels('openrouter', 'meta/muse-wonder')).toContain('MINIMAL');
    expect(providerDefaultThinkingLevel('openrouter', 'anthropic/claude-opus-5.5')).toBe('HIGH');
    expect(providerDefaultThinkingLevel('openrouter', 'anthropic/claude-haiku-5.5')).toBe('MEDIUM');
    expect(knownModelThinkingLevels('openrouter', 'x-ai/grok-4.7')).toEqual(['LOW', 'MEDIUM', 'HIGH', 'XHIGH']);
    expect(providerDefaultThinkingLevel('openrouter', 'x-ai/grok-4.7')).toBe('HIGH');
    expect(knownModelThinkingLevels('openrouter', 'mistralai/mistral-medium-3-5')).toEqual(['HIGH']);
    expect(knownModelThinkingLevels('openrouter', 'some/unlisted-model')).toBeUndefined();
  });

  it('lists only current OpenRouter routes with reasoning contracts and prices', () => {
    for (const model of providerProfile('openrouter').models) {
      expect(knownModelThinkingLevels('openrouter', model), model).toBeDefined();
      expect(providerTokenPrice({ provider: 'openrouter', model }, 0), model).toBeDefined();
    }
    expect(providerProfile('kimi').models.some((model) => model.startsWith('kimi-k2'))).toBe(false);
  });

  it('recognizes IPv6 loopback without classifying other IPv6 hosts as local', () => {
    expect(isLocalBaseUrl('http://[::1]:11434/v1')).toBe(true);
    expect(isLocalBaseUrl('https://[2001:db8::1]/v1')).toBe(false);
    expect(isLocalBaseUrl('https://localhost.example.test/v1')).toBe(false);
  });
  it('recognizes Kimi K3 through direct, revisioned, and OpenRouter variant routes', () => {
    expect(isKimiK3Route('kimi', 'kimi-k3')).toBe(true);
    expect(isKimiK3Route('kimi', 'kimi-k3-preview')).toBe(true);
    expect(isKimiK3Route('openrouter', 'moonshotai/kimi-k3')).toBe(true);
    expect(isKimiK3Route('openrouter', 'moonshotai/kimi-k3:exacto')).toBe(true);
    expect(isKimiK3Route('openrouter', 'moonshotai/kimi-k2.7-code')).toBe(false);
  });

  it('uses native Cloudflare routes for Gemini and OpenRouter', () => {
    expect(resolveProviderBaseUrl({
      provider: 'gemini',
      gateway: 'cloudflare',
      cloudflareAccountId: 'a/b',
      cloudflareGatewayId: 'g one',
    })).toBe('https://gateway.ai.cloudflare.com/v1/a%2Fb/g%20one/google-ai-studio');
    expect(resolveProviderBaseUrl({
      provider: 'openrouter',
      gateway: 'cloudflare',
      cloudflareAccountId: 'account',
      cloudflareGatewayId: 'gateway',
    })).toBe('https://gateway.ai.cloudflare.com/v1/account/gateway/openrouter');
  });

  it('advertises only image MIME types accepted by each known transport and this CLI', () => {
    expect(providerProfile('gemini').inputImageMimeTypes).toEqual([
      'image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif',
    ]);
    expect(providerProfile('kimi').inputImageMimeTypes).toEqual([
      'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/heic', 'image/heif',
    ]);
    expect(providerProfile('muse').inputImageMimeTypes).toEqual([
      'image/png', 'image/jpeg', 'image/webp', 'image/gif',
    ]);
    expect(providerProfile('muse').capabilities.pdfs).toBe(true);
    expect(providerProfile('openrouter').inputImageMimeTypes).toEqual([
      'image/png', 'image/jpeg', 'image/webp', 'image/gif',
    ]);
    expect(providerProfile('openai-compatible').inputImageMimeTypes).toBeUndefined();
  });

  it('requires an explicit custom-provider slug for other gateway profiles', () => {
    expect(() => resolveProviderBaseUrl({
      provider: 'kimi',
      gateway: 'cloudflare',
      cloudflareAccountId: 'account',
      cloudflareGatewayId: 'gateway',
    })).toThrow('cloudflareProvider');
  });

  it('provides only verifiable built-in prices and keeps Kimi cache rates', () => {
    expect(providerTokenPrice({ provider: 'muse', model: 'muse-spark-1.3' }, 0)).toEqual({
      inputPerMillionUsd: 1.25,
      cachedInputPerMillionUsd: 0.15,
      outputPerMillionUsd: 4.25,
    });
    expect(providerTokenPrice({ provider: 'kimi', model: 'kimi-k3.1-pro' }, 0)).toEqual({
      inputPerMillionUsd: 2,
      cachedInputPerMillionUsd: 0.2,
      outputPerMillionUsd: 10,
    });
    expect(providerTokenPrice({ provider: 'kimi', model: 'kimi-k3.1-pro-highspeed' }, 0)).toEqual({
      inputPerMillionUsd: 4,
      cachedInputPerMillionUsd: 0.2,
      outputPerMillionUsd: 20,
    });
    expect(providerTokenPrice({ provider: 'kimi', model: 'kimi-k2.6' }, 0)).toBeUndefined();
    expect(providerTokenPrice({ provider: 'muse', model: 'muse-wonder-1.0' }, 0)).toEqual({
      inputPerMillionUsd: 4,
      cachedInputPerMillionUsd: 0.2,
      outputPerMillionUsd: 20,
    });
    expect(estimateProviderRequestCostUsd(
      { provider: 'kimi', model: 'kimi-k3.1-pro' },
      1_000_000,
      100_000,
      0,
      250_000,
    )).toBe(2.55);
  });

  it('applies scheduled Gemini price changes at the published UTC boundary', () => {
    const flash = { provider: 'gemini', model: 'gemini-3.8-flash' } as const;
    expect(providerTokenPrice(flash, 0, Date.UTC(2026, 11, 31, 23, 59, 59))).toEqual({
      inputPerMillionUsd: 0.75, cachedInputPerMillionUsd: 0.075, outputPerMillionUsd: 3.75,
    });
    expect(providerTokenPrice(flash, 0, Date.UTC(2027, 0, 1))).toEqual({
      inputPerMillionUsd: 1.5, cachedInputPerMillionUsd: 0.15, outputPerMillionUsd: 7.5,
    });
    const argon = { provider: 'gemini', model: 'gemini-4-argon' } as const;
    expect(providerTokenPrice(argon, 1_000_000, Date.UTC(2026, 10, 30, 23, 59, 59))).toEqual({
      inputPerMillionUsd: 2, cachedInputPerMillionUsd: 0.1, outputPerMillionUsd: 10,
    });
    expect(providerTokenPrice(argon, 0, Date.UTC(2026, 11, 1))).toEqual({
      inputPerMillionUsd: 4, cachedInputPerMillionUsd: 0.2, outputPerMillionUsd: 20,
    });
    expect(providerTokenPrice({ provider: 'gemini', model: 'gemini-3.5-flash-lite' }, 0)).toEqual({
      inputPerMillionUsd: 0.3, cachedInputPerMillionUsd: 0.03, outputPerMillionUsd: 2.5,
    });
  });

  it('uses route-specific prices and never assumes billing for a generic endpoint', () => {
    expect(providerTokenPrice({ provider: 'openrouter', model: 'moonshotai/kimi-k3' }, 0)).toEqual({
      inputPerMillionUsd: 3, cachedInputPerMillionUsd: 0.3, outputPerMillionUsd: 15,
    });
    expect(providerTokenPrice({ provider: 'openrouter', model: 'anthropic/claude-sonnet-5.5' }, 0)).toEqual({
      inputPerMillionUsd: 2, cachedInputPerMillionUsd: 0.1, outputPerMillionUsd: 10,
    });
    expect(providerTokenPrice({ provider: 'openrouter', model: 'anthropic/claude-haiku-5.5' }, 100_000)).toEqual({
      inputPerMillionUsd: 0.5, cachedInputPerMillionUsd: 0.05, outputPerMillionUsd: 2.5,
    });
    expect(providerTokenPrice({ provider: 'muse', model: 'muse-spark-1.3-contributor' }, 0)).toEqual({
      inputPerMillionUsd: 0.1, cachedInputPerMillionUsd: 0.002, outputPerMillionUsd: 0.2,
    });
    expect(providerTokenPrice({ provider: 'openai-compatible', model: 'gemini-3.8-flash' }, 0)).toBeUndefined();
    expect(providerTokenPrice({ provider: 'kimi', model: 'gemini-3.8-flash' }, 0)).toBeUndefined();
    expect(providerTokenPrice({ provider: 'openrouter', model: 'openai/gpt-6.1-sol' }, 272_000)).toEqual({
      inputPerMillionUsd: 4, cachedInputPerMillionUsd: 0.2, outputPerMillionUsd: 15,
    });
  });
});

describe('Gemini 4 models and thinking table (checked 2026-11-21)', () => {
  const expected: Record<(typeof GEMINI_MODELS)[number], { levels: string[]; defaultLevel: string }> = {
    'gemini-3.8-flash': { levels: ['LOW', 'MEDIUM', 'HIGH'], defaultLevel: 'MEDIUM' },
    'gemini-4-argon': { levels: ['LOW', 'MEDIUM', 'HIGH'], defaultLevel: 'MEDIUM' },
    'gemini-4-carbon': { levels: ['LOW', 'MEDIUM', 'HIGH'], defaultLevel: 'MEDIUM' },
    'gemini-4-hydrogen': { levels: ['LOW', 'MEDIUM', 'HIGH', 'XHIGH'], defaultLevel: 'HIGH' },
    'gemini-4-neon': { levels: ['LOW', 'MEDIUM', 'HIGH', 'XHIGH'], defaultLevel: 'HIGH' },
    'gemini-3.5-flash-lite': { levels: ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH'], defaultLevel: 'MINIMAL' },
  };

  it('keeps 3.8 Flash as the default and selects every current Gemini 4 model', () => {
    expect(GEMINI_MODELS[0]).toBe('gemini-3.8-flash');
    expect(GEMINI_MODELS).toEqual(expect.arrayContaining(['gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon']));
  });

  it.each(GEMINI_MODELS)('has an explicit thinking contract for %s on direct and OpenRouter routes', (model) => {
    expect(knownModelThinkingLevels('gemini', model)).toEqual(expected[model].levels);
    expect(providerDefaultThinkingLevel('gemini', model)).toBe(expected[model].defaultLevel);
    expect(knownModelThinkingLevels('openrouter', `google/${model}`)).toEqual(expected[model].levels);
    expect(providerDefaultThinkingLevel('openrouter', `google/${model}:nitro`)).toBe(expected[model].defaultLevel);
    expect(providerTokenPrice({ provider: 'gemini', model }, 0)).toBeDefined();
  });

  it('fails closed for a Gemini model outside the table', () => {
    expect(knownModelThinkingLevels('gemini', 'gemini-4-unlisted')).toBeUndefined();
    expect(knownModelThinkingLevels('openrouter', 'google/gemini-4-unlisted')).toBeUndefined();
  });

  it('prices Gemini 4 Carbon, Hydrogen and Neon, including Carbon\'s 2026-12-01 change', () => {
    const carbon = { provider: 'gemini', model: 'gemini-4-carbon' } as const;
    expect(providerTokenPrice(carbon, 0, Date.UTC(2026, 10, 30, 23, 59, 59))).toEqual({
      inputPerMillionUsd: 2, cachedInputPerMillionUsd: 0.1, outputPerMillionUsd: 10,
    });
    expect(providerTokenPrice(carbon, 0, Date.UTC(2026, 11, 1))).toEqual({
      inputPerMillionUsd: 4, cachedInputPerMillionUsd: 0.2, outputPerMillionUsd: 20,
    });
    expect(providerTokenPrice({ provider: 'gemini', model: 'gemini-4-hydrogen' }, 0)).toEqual({
      inputPerMillionUsd: 1.5, cachedInputPerMillionUsd: 0.075, outputPerMillionUsd: 7.5,
    });
    expect(providerTokenPrice({ provider: 'gemini', model: 'gemini-4-neon' }, 0)).toEqual({
      inputPerMillionUsd: 3, cachedInputPerMillionUsd: 0.15, outputPerMillionUsd: 15,
    });
  });
});

describe('Claude Fable 5.2 on OpenRouter', () => {
  it('is suggested beside Fable 5.1 with Fable\'s effort contract and Anthropic list price', () => {
    const models = providerProfile('openrouter').models;
    expect(models).toContain('anthropic/claude-fable-5.2');
    expect(models).toContain('anthropic/claude-fable-5.1');
    expect(knownModelThinkingLevels('openrouter', 'anthropic/claude-fable-5.2')).toEqual(['LOW', 'MEDIUM', 'HIGH', 'XHIGH', 'MAX']);
    expect(providerDefaultThinkingLevel('openrouter', 'anthropic/claude-fable-5.2')).toBe('HIGH');
    expect(providerTokenPrice({ provider: 'openrouter', model: 'anthropic/claude-fable-5.2' }, 0)).toEqual({
      inputPerMillionUsd: 8, cachedInputPerMillionUsd: 0.2, outputPerMillionUsd: 40,
    });
  });
});

describe('provider catalog facts (re-verified 2026-11-01)', () => {
  it('defaults Kimi to the K3.1 Pro flagship and keeps K3 selectable', () => {
    // platform.kimi.ai/docs/models.md: K3.1 Pro is the flagship, K3 the
    // "previous-generation flagship"; K3.1 Pro is also cheaper.
    const kimi = providerProfile('kimi');
    expect(kimi.defaultModel).toBe('kimi-k3.1-pro');
    expect(kimi.models[0]).toBe('kimi-k3.1-pro');
    expect(kimi.models).toContain('kimi-k3');
    expect(providerTokenPrice({ provider: 'kimi', model: 'kimi-k3.1-pro' }, 0)).toEqual({
      inputPerMillionUsd: 2, cachedInputPerMillionUsd: 0.2, outputPerMillionUsd: 10,
    });
    // platform.kimi.ai/docs/guide/use-kimi-vision-model.md lists HEIC/HEIF.
    expect(kimi.inputImageMimeTypes).toEqual(expect.arrayContaining(['image/heic', 'image/heif']));
  });

  it('prices OpenRouter google/gemini-3.8-flash at the OpenRouter catalog rate, not Google\'s', () => {
    const now = Date.UTC(2026, 10, 1);
    expect(providerTokenPrice({ provider: 'openrouter', model: 'google/gemini-3.8-flash' }, 0, now)).toEqual({
      inputPerMillionUsd: 0.825, cachedInputPerMillionUsd: 0.0825, outputPerMillionUsd: 4.125,
    });
    expect(providerTokenPrice({ provider: 'openrouter', model: 'google/gemini-3.8-flash' }, 0, Date.UTC(2027, 0, 1)))
      .toEqual({ inputPerMillionUsd: 1.65, cachedInputPerMillionUsd: 0.165, outputPerMillionUsd: 8.25 });
    // Google direct keeps Google's list price.
    expect(providerTokenPrice({ provider: 'gemini', model: 'gemini-3.8-flash' }, 0, now)).toEqual({
      inputPerMillionUsd: 0.75, cachedInputPerMillionUsd: 0.075, outputPerMillionUsd: 3.75,
    });
    // Routes whose catalog headline already matches the upstream list price.
    expect(providerTokenPrice({ provider: 'openrouter', model: 'google/gemini-4-argon' }, 0, now)).toEqual({
      inputPerMillionUsd: 2, cachedInputPerMillionUsd: 0.1, outputPerMillionUsd: 10,
    });
    expect(providerTokenPrice({ provider: 'openrouter', model: 'meta/muse-spark-1.3' }, 0, now)).toEqual({
      inputPerMillionUsd: 1.25, cachedInputPerMillionUsd: 0.15, outputPerMillionUsd: 4.25,
    });
  });

  it('sends OpenRouter app attribution with X-OpenRouter-Title and HTTP-Referer', () => {
    const headers = providerRequestHeaders({
      provider: 'openrouter',
      gateway: 'direct',
      apiKey: 'k',
      apiKeyEnv: 'OPENROUTER_API_KEY',
      model: 'google/gemini-3.8-flash',
      baseUrl: 'https://openrouter.ai/api/v1',
      runtime: createProviderExecutionContext(),
    } satisfies ProviderRuntimeConfig);
    expect(headers).toMatchObject({
      'HTTP-Referer': 'https://github.com/cyanxxy/open-ocr-cli-mcp',
      'X-OpenRouter-Title': 'Open OCR CLI & MCP',
    });
    expect(headers).not.toHaveProperty('X-Title');
  });

  it('never reads Object.prototype properties during price or reasoning lookup', () => {
    for (const protoKey of ['constructor', 'toString', '__proto__', 'valueOf']) {
      expect(providerTokenPrice({ provider: 'openrouter', model: protoKey }, 1_000)).toBeUndefined();
      expect(estimateProviderRequestCostUsd({ provider: 'openrouter', model: protoKey }, 1_000, 1_000, 0)).toBe(0);
      expect(knownModelThinkingLevels('openrouter', protoKey)).toBeUndefined();
    }
  });
});
