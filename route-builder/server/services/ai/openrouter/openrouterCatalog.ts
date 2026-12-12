import type { AiModelOption, AiModelPricing } from '../../../types/ai.js';

export const DEFAULT_OPENROUTER_SCOUT_MODEL_ID = 'google/gemini-4-hydrogen';
export const DEFAULT_OPENROUTER_COPYWRITER_MODEL_ID = 'anthropic/claude-haiku-5.5';

export const DEFAULT_ENABLED_OPENROUTER_MODEL_IDS: readonly string[] = [
  'google/gemini-4-hydrogen',
  'anthropic/claude-haiku-5.5',
  '~anthropic/claude-sonnet-latest',
  '~openai/gpt-sol-latest',
  '~x-ai/grok-latest',
  '~deepseek/deepseek-flash-latest',
  '~google/gemini-hydrogen-latest',
  '~anthropic/claude-haiku-latest',
  '~google/gemini-flash-latest',
  '~openai/gpt-luna-latest',
  '~moonshotai/kimi-pro-latest',
];

export interface RecommendedOpenRouterTier {
  rank: number;
  badge: string;
  modelId: string;
}

export const RECOMMENDED_OPENROUTER_TIERS: readonly RecommendedOpenRouterTier[] = [
  { rank: 1, badge: 'Best Overall', modelId: 'google/gemini-4-hydrogen' },
  { rank: 2, badge: 'Deep Planning', modelId: '~anthropic/claude-sonnet-latest' },
  { rank: 3, badge: 'Strong Reasoning', modelId: '~openai/gpt-sol-latest' },
  { rank: 4, badge: 'Fast & Capable', modelId: '~x-ai/grok-latest' },
  { rank: 5, badge: 'Best Value', modelId: '~deepseek/deepseek-flash-latest' },
  { rank: 6, badge: 'Fast Copywriter', modelId: 'anthropic/claude-haiku-5.5' },
];

export const OPENROUTER_CATALOG_TTL_MS = 15 * 60 * 1000;
export const OPENROUTER_CATALOG_TIMEOUT_MS = 15_000;

export class OpenRouterUnavailableError extends Error {
  readonly statusCode = 503;

  constructor(message: string) {
    super(message);
    this.name = 'OpenRouterUnavailableError';
  }
}

export interface OpenRouterRawModel {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  context_length?: unknown;
  architecture?: {
    modality?: unknown;
    input_modalities?: unknown;
    output_modalities?: unknown;
  } | null;
  pricing?: {
    prompt?: unknown;
    completion?: unknown;
    input_cache_read?: unknown;
    request?: unknown;
  } | null;
  supported_parameters?: unknown;
}

const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = Object.freeze({
  google: 'Google',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  'x-ai': 'xAI',
  deepseek: 'DeepSeek',
  moonshotai: 'Moonshot AI',
  'meta-llama': 'Meta',
  mistralai: 'Mistral AI',
  qwen: 'Qwen',
  amazon: 'Amazon',
  cohere: 'Cohere',
  perplexity: 'Perplexity',
  'z-ai': 'Zhipu AI',
  minimax: 'MiniMax',
  nvidia: 'NVIDIA',
  unbiased: 'Unbiased',
});

const VENDOR_PREFIX_ALIASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'x-ai': ['spacexsi', 'spacex', 'xai', 'x.ai'],
  'z-ai': ['z.ai', 'zai', 'zhipu'],
  moonshotai: ['moonshot'],
  mistralai: ['mistral'],
  'meta-llama': ['meta'],
});

export function formatOpenRouterProvider(modelId: string): string {
  const slashIdx = modelId.indexOf('/');
  const rawPrefix = (slashIdx > 0 ? modelId.slice(0, slashIdx) : 'other').toLowerCase();
  const prefix = rawPrefix.replace(/^~+/, '') || 'other';
  const mapped = PROVIDER_DISPLAY_NAMES[prefix];
  if (mapped) return mapped;
  return prefix
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function cleanDisplayName(rawName: unknown, modelId: string, provider: string): string {
  const fallback = modelId.includes('/') ? modelId.slice(modelId.indexOf('/') + 1) : modelId;
  if (typeof rawName !== 'string' || !rawName.trim()) {
    return fallback;
  }
  const trimmed = rawName.trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0 && colonIdx < 24) {
    const prefix = trimmed.slice(0, colonIdx).trim().toLowerCase();
    const rawSlugPrefix = (modelId.split('/')[0] ?? '').toLowerCase();
    const canonicalSlugPrefix = rawSlugPrefix.replace(/^~+/, '');
    const extraAliases = VENDOR_PREFIX_ALIASES[canonicalSlugPrefix] ?? [];
    if (
      prefix === provider.toLowerCase() ||
      prefix === rawSlugPrefix ||
      prefix === canonicalSlugPrefix ||
      extraAliases.includes(prefix)
    ) {
      const rest = trimmed.slice(colonIdx + 1).trim();
      if (rest) return rest;
    }
  }
  return trimmed;
}

function parsePerTokenUsdToPerMillion(rawValue: unknown): number | undefined {
  if (typeof rawValue !== 'string' && typeof rawValue !== 'number') {
    return undefined;
  }
  if (typeof rawValue === 'string' && rawValue.trim() === '') {
    return undefined;
  }
  const num = typeof rawValue === 'number' ? rawValue : Number(rawValue.trim());
  if (!Number.isFinite(num) || num < 0) {
    return undefined;
  }
  return Math.round(num * 1_000_000 * 1_000_000) / 1_000_000;
}

function extractModelPricing(rawPricing: OpenRouterRawModel['pricing']): AiModelPricing | undefined {
  if (!rawPricing || typeof rawPricing !== 'object') {
    return undefined;
  }
  const inputPerMillionUsd = parsePerTokenUsdToPerMillion(rawPricing.prompt);
  const outputPerMillionUsd = parsePerTokenUsdToPerMillion(rawPricing.completion);
  if (inputPerMillionUsd === undefined || outputPerMillionUsd === undefined) {
    return undefined;
  }
  const cacheReadPerMillionUsd = parsePerTokenUsdToPerMillion(rawPricing.input_cache_read);
  return {
    inputPerMillionUsd,
    outputPerMillionUsd,
    ...(cacheReadPerMillionUsd !== undefined ? { cacheReadPerMillionUsd } : {}),
  };
}

export function sortOpenRouterModels(models: readonly AiModelOption[]): AiModelOption[] {
  return [...models].sort((a, b) => {
    const providerCmp = a.provider.localeCompare(b.provider, undefined, {
      sensitivity: 'base',
      numeric: true,
    });
    if (providerCmp !== 0) return providerCmp;

    const nameCmp = a.name.localeCompare(b.name, undefined, {
      sensitivity: 'base',
      numeric: true,
    });
    if (nameCmp !== 0) return nameCmp;

    return a.id.localeCompare(b.id, undefined, { sensitivity: 'base', numeric: true });
  });
}

export function annotateRecommendedOpenRouterModels(
  models: readonly AiModelOption[]
): AiModelOption[] {
  const tierById = new Map<string, RecommendedOpenRouterTier>(
    RECOMMENDED_OPENROUTER_TIERS.map((tier) => [tier.modelId, tier])
  );

  return models.map((model) => {
    const tier = tierById.get(model.id);
    if (!tier) return model;
    return {
      ...model,
      recommended: true,
      recommendedRank: tier.rank,
      recommendedBadge: tier.badge,
    };
  });
}

export function normalizeOpenRouterModels(
  rawModels: readonly OpenRouterRawModel[],
  excludedModelIds: ReadonlySet<string> = new Set()
): AiModelOption[] {
  const normalized: AiModelOption[] = [];
  const seenIds = new Set<string>();

  for (const raw of rawModels) {
    if (!raw || typeof raw.id !== 'string') continue;
    const id = raw.id.trim();
    if (!id || seenIds.has(id) || excludedModelIds.has(id)) continue;
    if (id.endsWith(':batch')) continue;

    const outputModalities = raw.architecture?.output_modalities;
    if (
      Array.isArray(outputModalities) &&
      outputModalities.length > 0 &&
      !outputModalities.includes('text')
    ) {
      continue;
    }

    const pricing = extractModelPricing(raw.pricing);
    if (!pricing) {
      continue;
    }

    const supportedParams = Array.isArray(raw.supported_parameters)
      ? raw.supported_parameters.filter((p): p is string => typeof p === 'string')
      : [];
    const supportsTools = supportedParams.includes('tools');
    const provider = formatOpenRouterProvider(id);
    const name = cleanDisplayName(raw.name, id, provider);
    const description =
      typeof raw.description === 'string' ? raw.description.trim() : '';
    const contextLength =
      typeof raw.context_length === 'number' &&
      Number.isFinite(raw.context_length) &&
      raw.context_length > 0
        ? Math.floor(raw.context_length)
        : undefined;

    seenIds.add(id);
    normalized.push({
      id,
      name,
      provider,
      description,
      role: supportsTools ? 'both' : 'copywriter',
      supportsTools,
      pricing,
      ...(contextLength !== undefined ? { contextLength } : {}),
    });
  }

  return annotateRecommendedOpenRouterModels(sortOpenRouterModels(normalized));
}

export interface OpenRouterCatalogCacheOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  ttlMs?: number;
  timeoutMs?: number;
  excludedModelIds?: ReadonlySet<string>;
}

export class OpenRouterCatalogCache {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly excludedModelIds: ReadonlySet<string>;
  private cachedModels: AiModelOption[] | null = null;
  private cachedAt = 0;
  private inFlight: Promise<AiModelOption[]> | null = null;

  constructor(options: OpenRouterCatalogCacheOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.ttlMs = options.ttlMs ?? OPENROUTER_CATALOG_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? OPENROUTER_CATALOG_TIMEOUT_MS;
    this.excludedModelIds = options.excludedModelIds ?? new Set();
  }

  public getCachedModelsSync(): AiModelOption[] {
    return this.cachedModels ? [...this.cachedModels] : [];
  }

  public async getModels(): Promise<AiModelOption[]> {
    const now = Date.now();
    if (this.cachedModels && now - this.cachedAt < this.ttlMs) {
      return [...this.cachedModels];
    }

    if (!this.inFlight) {
      const fetchPromise = this.fetchCatalog();
      this.inFlight = fetchPromise;
      void fetchPromise
        .finally(() => {
          if (this.inFlight === fetchPromise) {
            this.inFlight = null;
          }
        })
        .catch(() => {
          // Handled by awaiting callers
        });
    }

    return [...(await this.inFlight)];
  }

  private async fetchCatalog(): Promise<AiModelOption[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetchImpl(`${this.baseUrl}/models`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-Title': 'Roadtrip Co-Pilot',
        },
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new OpenRouterUnavailableError(
          `OpenRouter model catalog request failed with HTTP ${res.status}`
        );
      }

      const payload = (await res.json()) as { data?: unknown };
      if (!payload || !Array.isArray(payload.data)) {
        throw new OpenRouterUnavailableError(
          'OpenRouter model catalog returned an invalid payload'
        );
      }

      const models = normalizeOpenRouterModels(
        payload.data as OpenRouterRawModel[],
        this.excludedModelIds
      );
      if (models.length === 0) {
        throw new OpenRouterUnavailableError(
          'OpenRouter model catalog returned no eligible text models'
        );
      }

      this.cachedModels = models;
      this.cachedAt = Date.now();
      return models;
    } catch (err: unknown) {
      if (err instanceof OpenRouterUnavailableError) {
        throw err;
      }
      const message =
        controller.signal.aborted
          ? `OpenRouter model catalog request timed out after ${this.timeoutMs}ms`
          : err instanceof Error
          ? err.message
          : String(err);
      throw new OpenRouterUnavailableError(
        `Failed to load OpenRouter model catalog: ${message}`
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
