import { SSMClient, GetParametersCommand } from '@aws-sdk/client-ssm';
import type {
  AiModelOption,
  AiConversationMessage,
  ToolDeclaration,
  GenerateOptions,
  GenerateStreamWithToolsResult,
} from '../../../types/ai.js';
import type { ScoutStreamEvent } from '../../../types/scout.js';
import type { AiHarnessAdapter } from '../aiService.js';
import { InvalidModelError } from '../aiService.js';
import { MalformedAiResponseError } from '../schemaParser.js';
import {
  MAX_TOOL_ITERATIONS,
  MAX_TOOLS_PER_ITERATION,
  SCOUT_MAX_TOKENS,
  TOOL_BUDGET_REACHED_NUDGE,
  MISSING_CARDS_RECOMMENDATION_RE,
  MISSING_CARDS_NUDGE,
  sanitizeModelResponse,
  sanitizeToolErrorMessage,
  buildScoutToolProtocol,
  formatScoutToolLabel,
} from '../toolHelpers.js';
import { parseDecimalUsdStringToNanos, toSafeNumberNanos } from '../../spendMath.js';
import {
  DEFAULT_OPENROUTER_SCOUT_MODEL_ID,
  DEFAULT_OPENROUTER_COPYWRITER_MODEL_ID,
  DEFAULT_ENABLED_OPENROUTER_MODEL_IDS,
  OpenRouterCatalogCache,
  OpenRouterUnavailableError,
} from './openrouterCatalog.js';

export {
  DEFAULT_OPENROUTER_SCOUT_MODEL_ID,
  DEFAULT_OPENROUTER_COPYWRITER_MODEL_ID,
  DEFAULT_ENABLED_OPENROUTER_MODEL_IDS,
  OpenRouterUnavailableError,
};

const DEFAULT_OPENROUTER_SSM_PARAM = '/roadtrip-copilot/openrouter-api-key';
const CONFIG_CACHE_TTL_MS = 5 * 60 * 1000;
const LOAD_RETRY_COOLDOWN_MS = 30 * 1000;
const DEFAULT_GENERATE_MAX_TOKENS = 16384;

export interface OpenRouterAdapterOptions {
  apiKey?: string;
  apiKeySsmParam?: string;
  ssmClient?: SSMClient;
  region?: string;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  scoutModelId?: string;
  defaultScoutModelId?: string;
  copywriterModelId?: string;
  defaultCopywriterModelId?: string;
  excludedModelIds?: Iterable<string>;
  availableModels?: AiModelOption[];
  available?: boolean;
  catalogTtlMs?: number;
}

interface OpenRouterUsagePayload {
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  cost?: unknown;
  prompt_tokens_details?: {
    cached_tokens?: unknown;
  } | null;
}

interface OpenRouterToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

type OpenRouterChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: OpenRouterToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

interface OpenRouterToolSpec {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

function raceWithAbort<T>(promise: Promise<T>, abortSignal?: AbortSignal): Promise<T> {
  if (!abortSignal) return promise;
  if (abortSignal.aborted) {
    return Promise.reject(new Error('Request aborted'));
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('Request aborted'));
    abortSignal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        abortSignal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        abortSignal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function normalizeMessages(
  fallbackPrompt: string,
  conversation?: AiConversationMessage[]
): OpenRouterChatMessage[] {
  if (!Array.isArray(conversation) || conversation.length === 0) {
    return [{ role: 'user', content: fallbackPrompt }];
  }

  const normalized: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const msg of conversation) {
    const text = typeof msg.content === 'string' ? msg.content.trim() : '';
    if (!text) continue;
    const prev = normalized[normalized.length - 1];
    if (prev && prev.role === msg.role) {
      prev.content = `${prev.content}\n\n${text}`;
    } else {
      normalized.push({ role: msg.role, content: text });
    }
  }

  if (normalized.length === 0) {
    return [{ role: 'user', content: fallbackPrompt }];
  }

  if (normalized[0].role !== 'user') {
    normalized.unshift({
      role: 'user',
      content: 'Review my active road trip itinerary.',
    });
  }

  return normalized;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

function parseCostNanos(usage: OpenRouterUsagePayload | undefined): {
  costNanos: number;
  usageComplete: boolean;
} {
  if (!usage || typeof usage.cost !== 'number' || !Number.isFinite(usage.cost) || usage.cost < 0) {
    return { costNanos: 0, usageComplete: false };
  }
  try {
    const nanos = toSafeNumberNanos(parseDecimalUsdStringToNanos(usage.cost.toFixed(12)));
    return { costNanos: nanos, usageComplete: true };
  } catch {
    return { costNanos: 0, usageComplete: false };
  }
}

function extractErrorDetail(bodyText: string, status: number): string {
  const trimmed = bodyText.trim();
  if (!trimmed) {
    return `HTTP ${status}`;
  }
  try {
    const parsed = JSON.parse(trimmed) as { error?: { message?: unknown } | unknown };
    if (
      parsed &&
      typeof parsed.error === 'object' &&
      parsed.error !== null &&
      typeof (parsed.error as { message?: unknown }).message === 'string'
    ) {
      return sanitizeToolErrorMessage((parsed.error as { message: string }).message);
    }
    if (typeof parsed?.error === 'string') {
      return sanitizeToolErrorMessage(parsed.error);
    }
  } catch {
    // Fall through to plain text
  }
  return sanitizeToolErrorMessage(trimmed.slice(0, 300));
}

export class OpenRouterHarnessAdapter implements AiHarnessAdapter {
  readonly id = 'openrouter';
  readonly name = 'OpenRouter';
  public readonly defaultScoutModelId: string;
  public readonly defaultCopywriterModelId: string;

  private readonly options: OpenRouterAdapterOptions;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly catalogCache: OpenRouterCatalogCache;
  private readonly seedAvailableModels: AiModelOption[] | null;

  private ssmClient?: SSMClient;
  private cachedApiKey: string | null = null;
  private apiKeyLoadedAt = 0;
  private apiKeyFailedAt = 0;
  private apiKeyLoadPromise: Promise<string> | null = null;

  constructor(options: OpenRouterAdapterOptions = {}) {
    this.options = options;
    this.baseUrl = (options.baseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;

    const envExclusions = (process.env.OPENROUTER_EXCLUDED_MODEL_IDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const optExclusions = options.excludedModelIds
      ? Array.from(options.excludedModelIds)
          .map((s) => (typeof s === 'string' ? s.trim() : ''))
          .filter(Boolean)
      : [];
    const excludedModelIds = new Set([...envExclusions, ...optExclusions]);

    this.catalogCache = new OpenRouterCatalogCache({
      baseUrl: this.baseUrl,
      fetchImpl: this.fetchImpl,
      ttlMs: options.catalogTtlMs,
      excludedModelIds,
    });

    this.seedAvailableModels = options.availableModels ? [...options.availableModels] : null;

    const rawScout =
      options.scoutModelId?.trim() ||
      options.defaultScoutModelId?.trim() ||
      process.env.OPENROUTER_SCOUT_MODEL_ID?.trim() ||
      DEFAULT_OPENROUTER_SCOUT_MODEL_ID;
    this.defaultScoutModelId = rawScout;

    const rawCopywriter =
      options.copywriterModelId?.trim() ||
      options.defaultCopywriterModelId?.trim() ||
      process.env.OPENROUTER_COPYWRITER_MODEL_ID?.trim() ||
      DEFAULT_OPENROUTER_COPYWRITER_MODEL_ID;
    this.defaultCopywriterModelId = rawCopywriter;
  }

  private getSsmClient(): SSMClient {
    if (this.options.ssmClient) return this.options.ssmClient;
    if (!this.ssmClient) {
      const region = this.options.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
      this.ssmClient = new SSMClient(region ? { region } : {});
    }
    return this.ssmClient;
  }

  private getHttpReferer(): string {
    return process.env.PUBLIC_BASE_URL?.trim() || 'https://roadtrip-copilot.local';
  }

  public async resolveApiKey(apiKeyOverride?: string, abortSignal?: AbortSignal): Promise<string> {
    if (abortSignal?.aborted) {
      throw new Error('Request aborted');
    }
    if (this.options.available === false) {
      throw new OpenRouterUnavailableError('OpenRouter is disabled');
    }

    const direct = apiKeyOverride?.trim() || this.options.apiKey?.trim() || process.env.OPENROUTER_API_KEY?.trim();
    if (direct) {
      return direct;
    }

    const now = Date.now();
    if (this.cachedApiKey && now - this.apiKeyLoadedAt < CONFIG_CACHE_TTL_MS) {
      return this.cachedApiKey;
    }

    if (this.apiKeyFailedAt && now - this.apiKeyFailedAt < LOAD_RETRY_COOLDOWN_MS) {
      throw new OpenRouterUnavailableError(
        'OpenRouter API key is not configured or failed to load (in retry cooldown)'
      );
    }

    if (!this.apiKeyLoadPromise) {
      const paramName =
        this.options.apiKeySsmParam ??
        process.env.OPENROUTER_API_KEY_SSM_PARAM ??
        DEFAULT_OPENROUTER_SSM_PARAM;

      const loadPromise = (async () => {
        await Promise.resolve();
        try {
          const client = this.getSsmClient();
          const res = await client.send(
            new GetParametersCommand({
              Names: [paramName],
              WithDecryption: true,
            })
          );
          const val = res.Parameters?.find((p) => p.Name === paramName)?.Value?.trim();
          if (!val) {
            this.apiKeyFailedAt = Date.now();
            throw new OpenRouterUnavailableError(
              'OpenRouter API key is not configured in environment or SSM Parameter Store'
            );
          }
          this.cachedApiKey = val;
          this.apiKeyLoadedAt = Date.now();
          this.apiKeyFailedAt = 0;
          return val;
        } catch (err: unknown) {
          this.apiKeyFailedAt = Date.now();
          if (err instanceof OpenRouterUnavailableError) {
            throw err;
          }
          const rawMessage = err instanceof Error ? err.message : String(err);
          throw new OpenRouterUnavailableError(
            `Failed to load OpenRouter API key from SSM: ${sanitizeToolErrorMessage(rawMessage)}`
          );
        }
      })();

      this.apiKeyLoadPromise = loadPromise;
      void loadPromise
        .finally(() => {
          if (this.apiKeyLoadPromise === loadPromise) {
            this.apiKeyLoadPromise = null;
          }
        })
        .catch(() => {
          // Handled by awaiting callers
        });
    }

    return raceWithAbort(this.apiKeyLoadPromise, abortSignal);
  }

  async isAvailable(apiKey?: string): Promise<boolean> {
    if (this.options.available === false) {
      return false;
    }
    try {
      const resolved = await this.resolveApiKey(apiKey);
      return resolved.length > 0;
    } catch {
      return false;
    }
  }

  async getAvailableModels(): Promise<AiModelOption[]> {
    if (this.seedAvailableModels) {
      return [...this.seedAvailableModels];
    }
    return this.catalogCache.getModels();
  }

  getModelCatalog(): {
    models: AiModelOption[];
    defaultScoutModelId: string;
    defaultCopywriterModelId: string;
    defaultEnabledModelIds: string[];
  } {
    const models = this.seedAvailableModels
      ? [...this.seedAvailableModels]
      : this.catalogCache.getCachedModelsSync();
    const byId = new Map(models.map((m) => [m.id, m]));
    const curatedPresent = DEFAULT_ENABLED_OPENROUTER_MODEL_IDS.filter((id) =>
      byId.has(id)
    );
    const defaultEnabledSet = new Set(curatedPresent);
    if (byId.has(this.defaultScoutModelId)) {
      defaultEnabledSet.add(this.defaultScoutModelId);
    }
    if (byId.has(this.defaultCopywriterModelId)) {
      defaultEnabledSet.add(this.defaultCopywriterModelId);
    }

    const fallbackSlice = [...models]
      .sort((a, b) => Number(Boolean(b.recommended)) - Number(Boolean(a.recommended)))
      .slice(0, 12)
      .map((m) => m.id);
    const defaultEnabledModelIds =
      defaultEnabledSet.size > 0
        ? Array.from(defaultEnabledSet)
        : fallbackSlice;

    const isScoutEligible = (m: AiModelOption | undefined): boolean =>
      Boolean(m && (m.role === 'scout' || m.role === 'both') && m.supportsTools !== false);
    const isCopywriterEligible = (m: AiModelOption | undefined): boolean =>
      Boolean(m && (m.role === 'copywriter' || m.role === 'both'));

    let effectiveScoutDefault = this.defaultScoutModelId;
    let effectiveCopywriterDefault = this.defaultCopywriterModelId;
    if (models.length > 0) {
      if (!isScoutEligible(byId.get(effectiveScoutDefault))) {
        const fromEnabled = defaultEnabledModelIds
          .map((id) => byId.get(id))
          .find((m) => isScoutEligible(m));
        const fromCatalog = models.find((m) => isScoutEligible(m));
        effectiveScoutDefault = fromEnabled?.id ?? fromCatalog?.id ?? '';
      }
      if (!isCopywriterEligible(byId.get(effectiveCopywriterDefault))) {
        const fromEnabled = defaultEnabledModelIds
          .map((id) => byId.get(id))
          .find((m) => isCopywriterEligible(m));
        const fromCatalog = models.find((m) => isCopywriterEligible(m));
        effectiveCopywriterDefault = fromEnabled?.id ?? fromCatalog?.id ?? '';
      }
    }

    return {
      models,
      defaultScoutModelId: effectiveScoutDefault,
      defaultCopywriterModelId: effectiveCopywriterDefault,
      defaultEnabledModelIds,
    };
  }

  async validateModelId(
    modelId: string,
    role?: 'scout' | 'copywriter'
  ): Promise<string> {
    const trimmed = typeof modelId === 'string' ? modelId.trim() : '';
    if (!trimmed) {
      throw new InvalidModelError('Model ID must not be empty');
    }

    const models = await this.getAvailableModels();
    const matched = models.find((m) => m.id === trimmed);
    if (!matched) {
      throw new InvalidModelError(
        `Model "${trimmed}" is not available in the OpenRouter catalog`
      );
    }

    if (role === 'scout' && (matched.role === 'copywriter' || matched.supportsTools === false)) {
      throw new InvalidModelError(
        `Model "${matched.id}" does not support tool calling required for Route Scout`
      );
    }

    return matched.id;
  }

  decorateScoutPrompt(domainPrompt: string): string {
    return domainPrompt;
  }

  sanitizeResponse(rawText: string): string {
    return sanitizeModelResponse(rawText);
  }

  private async emitUsage(
    onUsage: GenerateOptions['onUsage'],
    modelId: string,
    usage: OpenRouterUsagePayload | undefined,
    completeOverride?: boolean
  ): Promise<void> {
    if (!onUsage) return;
    const { costNanos, usageComplete } =
      completeOverride === false
        ? { costNanos: 0, usageComplete: false }
        : parseCostNanos(usage);

    try {
      await onUsage({
        providerId: this.id,
        modelId,
        inputTokens: usageComplete ? nonNegativeInt(usage?.prompt_tokens) : 0,
        outputTokens: usageComplete ? nonNegativeInt(usage?.completion_tokens) : 0,
        cacheReadInputTokens: usageComplete
          ? nonNegativeInt(usage?.prompt_tokens_details?.cached_tokens)
          : 0,
        cacheWriteInputTokens: 0,
        costNanos,
        usageComplete,
      });
    } catch {
      // Never let accounting callback errors fail or mask AI responses
    }
  }

  async generate(prompt: string, options?: GenerateOptions): Promise<string> {
    const apiKey = await this.resolveApiKey(options?.apiKey, options?.abortSignal);
    const activeModelId = options?.modelId || this.defaultCopywriterModelId;

    const messages: OpenRouterChatMessage[] = [];
    if (options?.systemPrompt?.trim()) {
      messages.push({ role: 'system', content: options.systemPrompt.trim() });
    }
    messages.push(...normalizeMessages(prompt, options?.messages));

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': this.getHttpReferer(),
          'X-Title': 'Roadtrip Co-Pilot',
        },
        body: JSON.stringify({
          model: activeModelId,
          messages,
          max_tokens: DEFAULT_GENERATE_MAX_TOKENS,
          stream: false,
        }),
        signal: options?.abortSignal,
      });
    } catch (err: unknown) {
      await this.emitUsage(options?.onUsage, activeModelId, undefined, false);
      throw err;
    }

    if (!res.ok) {
      const detail = extractErrorDetail(await res.text().catch(() => ''), res.status);
      await this.emitUsage(options?.onUsage, activeModelId, undefined, false);
      if (
        res.status >= 500 ||
        res.status === 429 ||
        res.status === 401 ||
        res.status === 402 ||
        res.status === 403
      ) {
        throw new OpenRouterUnavailableError(`OpenRouter request failed (${res.status}): ${detail}`);
      }
      throw new Error(`OpenRouter request failed (${res.status}): ${detail}`);
    }

    let data: {
      choices?: Array<{
        finish_reason?: string | null;
        message?: { content?: unknown };
      }>;
      usage?: OpenRouterUsagePayload;
    };
    try {
      data = (await res.json()) as {
        choices?: Array<{
          finish_reason?: string | null;
          message?: { content?: unknown };
        }>;
        usage?: OpenRouterUsagePayload;
      };
    } catch {
      await this.emitUsage(options?.onUsage, activeModelId, undefined, false);
      throw new MalformedAiResponseError('OpenRouter returned a malformed JSON response');
    }

    await this.emitUsage(options?.onUsage, activeModelId, data.usage);

    const choice = data.choices?.[0];
    const finishReason = choice?.finish_reason ?? null;
    if (finishReason === 'length') {
      throw new MalformedAiResponseError(
        'Model response was truncated: maximum token allowance reached (length)'
      );
    }
    if (finishReason === 'content_filter') {
      throw new MalformedAiResponseError(
        'Model response was filtered by content policy (finish_reason: "content_filter")'
      );
    }

    const rawText = typeof choice?.message?.content === 'string' ? choice.message.content : '';
    const cleaned = sanitizeModelResponse(rawText);
    if (!cleaned) {
      throw new MalformedAiResponseError('OpenRouter returned an empty response');
    }
    return cleaned;
  }

  async generateStreamWithTools(
    prompt: string,
    tools: ToolDeclaration[],
    dispatcher: (name: string, args: Record<string, unknown>) => Promise<unknown>,
    onChunk: (event: ScoutStreamEvent) => void,
    options?: GenerateOptions
  ): Promise<GenerateStreamWithToolsResult> {
    const apiKey = await this.resolveApiKey(options?.apiKey, options?.abortSignal);
    const activeModelId = options?.modelId || this.defaultScoutModelId;

    const toolProtocol = buildScoutToolProtocol(tools);
    const combinedSystem = options?.systemPrompt
      ? toolProtocol
        ? `${options.systemPrompt}\n\n${toolProtocol}`
        : options.systemPrompt
      : toolProtocol || undefined;

    const openRouterTools: OpenRouterToolSpec[] = tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }));

    const conversationMessages: OpenRouterChatMessage[] = [
      ...(combinedSystem ? [{ role: 'system' as const, content: combinedSystem }] : []),
      ...normalizeMessages(prompt, options?.messages),
    ];

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let fallbackIntermediateText = '';
    let resetNextDelta = false;
    let usedGroundingTool = false;
    let usedProposeTool = false;
    let nudgedForMissingCards = false;
    const hasProposeTool = tools.some((t) => t.name === 'propose_waypoint_actions');

    for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration++) {
      if (options?.abortSignal?.aborted) {
        throw new Error('Request aborted');
      }

      let turnRawText = '';
      let emittedVisibleLen = 0;
      let emittedReasoningThought = false;
      let finishReason: string | null = null;
      let iterationUsage: OpenRouterUsagePayload | undefined;
      let usageEmittedForIteration = false;
      const toolCallMap = new Map<number, { id: string; name: string; argumentsJson: string }>();

      try {
        const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': this.getHttpReferer(),
            'X-Title': 'Roadtrip Co-Pilot',
          },
          body: JSON.stringify({
            model: activeModelId,
            messages: conversationMessages,
            ...(openRouterTools.length > 0 ? { tools: openRouterTools } : {}),
            max_tokens: SCOUT_MAX_TOKENS,
            stream: true,
            stream_options: { include_usage: true },
          }),
          signal: options?.abortSignal,
        });

        if (!res.ok) {
          const detail = extractErrorDetail(await res.text().catch(() => ''), res.status);
          if (
            res.status >= 500 ||
            res.status === 429 ||
            res.status === 401 ||
            res.status === 402 ||
            res.status === 403
          ) {
            throw new OpenRouterUnavailableError(`OpenRouter stream failed (${res.status}): ${detail}`);
          }
          throw new Error(`OpenRouter stream failed (${res.status}): ${detail}`);
        }

        if (!res.body) {
          throw new Error('No stream body returned from OpenRouter');
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let lineBuffer = '';
        let receivedDone = false;
        let streamDone = false;

        const processLine = (rawLine: string) => {
          const line = rawLine.replace(/\r$/, '');
          if (!line || line.startsWith(':')) {
            return;
          }
          if (!line.startsWith('data:')) {
            return;
          }
          const payload = line.slice(5).trim();
          if (!payload) return;
          if (payload === '[DONE]') {
            receivedDone = true;
            return;
          }

          let parsed: {
            error?: { message?: unknown };
            choices?: Array<{
              finish_reason?: string | null;
              delta?: {
                content?: unknown;
                reasoning?: unknown;
                reasoning_content?: unknown;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
            }>;
            usage?: OpenRouterUsagePayload;
          };

          try {
            parsed = JSON.parse(payload);
          } catch {
            return;
          }

          if (parsed.error?.message) {
            throw new Error(`OpenRouter stream error: ${String(parsed.error.message)}`);
          }

          if (parsed.usage) {
            iterationUsage = parsed.usage;
          }

          const choice = parsed.choices?.[0];
          if (choice?.finish_reason) {
            finishReason = choice.finish_reason;
          }

          const delta = choice?.delta;
          if (!delta) return;

          const reasoningDelta =
            typeof delta.reasoning === 'string'
              ? delta.reasoning
              : typeof delta.reasoning_content === 'string'
              ? delta.reasoning_content
              : '';
          if (reasoningDelta && !emittedReasoningThought) {
            emittedReasoningThought = true;
            onChunk({ event: 'thought', data: { text: 'Reasoning through route options...' } });
          }

          if (typeof delta.content === 'string' && delta.content.length > 0) {
            turnRawText += delta.content;
            const visibleSoFar = turnRawText
              .replace(/<(?:thinking|think)>[\s\S]*?<\/(?:thinking|think)>/gi, '')
              .replace(/<\/(?:thinking|think)>/gi, '')
              .replace(/<(?:thinking|think)>[\s\S]*$/i, '')
              .replace(/<\/?(?:t(?:h(?:i(?:n(?:k(?:i(?:n(?:g)?)?)?)?)?)?)?)?$/i, '');
            if (visibleSoFar.length > emittedVisibleLen) {
              const newDelta = visibleSoFar.slice(emittedVisibleLen);
              const shouldReset = emittedVisibleLen === 0 && resetNextDelta;
              emittedVisibleLen = visibleSoFar.length;
              if (shouldReset) {
                resetNextDelta = false;
              }
              onChunk({
                event: 'delta',
                data: shouldReset ? { text: newDelta, reset: true } : { text: newDelta },
              });
            }
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = typeof tc.index === 'number' ? tc.index : 0;
              const existing = toolCallMap.get(idx) ?? {
                id: tc.id || `call_${iteration}_${idx}`,
                name: '',
                argumentsJson: '',
              };
              if (tc.id) existing.id = tc.id;
              if (tc.function?.name && !existing.name) existing.name = tc.function.name;
              if (typeof tc.function?.arguments === 'string') {
                existing.argumentsJson += tc.function.arguments;
              }
              toolCallMap.set(idx, existing);
            }
          }
        };

        try {
          while (!receivedDone) {
            if (options?.abortSignal?.aborted) {
              throw new Error('Request aborted');
            }
            const { value, done } = await reader.read();
            if (done) {
              streamDone = true;
              const tail = decoder.decode();
              if (tail) lineBuffer += tail;
              if (lineBuffer.trim()) {
                for (const rem of lineBuffer.split('\n')) {
                  processLine(rem);
                }
              }
              break;
            }
            lineBuffer += decoder.decode(value, { stream: true });
            const lines = lineBuffer.split('\n');
            lineBuffer = lines.pop() ?? '';
            for (const line of lines) {
              processLine(line);
              if (receivedDone) break;
            }
          }
        } finally {
          if (!streamDone) {
            await reader.cancel().catch(() => {});
          }
          reader.releaseLock();
        }

        if (iterationUsage) {
          totalInputTokens += nonNegativeInt(iterationUsage.prompt_tokens);
          totalOutputTokens += nonNegativeInt(iterationUsage.completion_tokens);
          usageEmittedForIteration = true;
          await this.emitUsage(options?.onUsage, activeModelId, iterationUsage);
        } else {
          usageEmittedForIteration = true;
          await this.emitUsage(options?.onUsage, activeModelId, undefined, false);
        }
      } catch (streamErr: unknown) {
        if (!usageEmittedForIteration) {
          usageEmittedForIteration = true;
          await this.emitUsage(options?.onUsage, activeModelId, undefined, false);
        }
        throw streamErr;
      }

      const fullVisibleTurnText = turnRawText
        .replace(/<(?:thinking|think)>[\s\S]*?<\/(?:thinking|think)>/gi, '')
        .replace(/<\/(?:thinking|think)>/gi, '')
        .replace(/<(?:thinking|think)>[\s\S]*$/i, '');
      if (fullVisibleTurnText.length > emittedVisibleLen) {
        const trailingDelta = fullVisibleTurnText.slice(emittedVisibleLen);
        const shouldReset = emittedVisibleLen === 0 && resetNextDelta;
        emittedVisibleLen = fullVisibleTurnText.length;
        if (shouldReset) {
          resetNextDelta = false;
        }
        onChunk({
          event: 'delta',
          data: shouldReset ? { text: trailingDelta, reset: true } : { text: trailingDelta },
        });
      }

      const cleanedTurnText = sanitizeModelResponse(turnRawText);
      const pendingTools = Array.from(toolCallMap.entries())
        .sort(([a], [b]) => a - b)
        .map(([, tc]) => tc);

      const wantsTools =
        finishReason === 'tool_calls' ||
        (pendingTools.length > 0 && finishReason !== 'length' && finishReason !== 'content_filter');

      if (wantsTools) {
        if (pendingTools.length === 0) {
          throw new MalformedAiResponseError(
            'Model signaled tool_calls but emitted no executable tool calls'
          );
        }
        if (pendingTools.length > MAX_TOOLS_PER_ITERATION) {
          throw new Error(
            `Model requested too many parallel tool calls (${pendingTools.length} > ${MAX_TOOLS_PER_ITERATION})`
          );
        }
        if (iteration === MAX_TOOL_ITERATIONS - 1) {
          throw new Error(`Route Scout exceeded maximum tool iterations (${MAX_TOOL_ITERATIONS})`);
        }

        if (cleanedTurnText) {
          fallbackIntermediateText += (fallbackIntermediateText ? '\n\n' : '') + cleanedTurnText;
        }
        if (emittedVisibleLen > 0) {
          resetNextDelta = true;
        }

        const preparedTools = pendingTools.map((t) => {
          let parsedInput: Record<string, unknown> = {};
          let parseError: string | undefined;
          const trimmedArgs = t.argumentsJson.trim();
          if (trimmedArgs) {
            try {
              const rawParsed: unknown = JSON.parse(trimmedArgs);
              if (typeof rawParsed === 'object' && rawParsed !== null && !Array.isArray(rawParsed)) {
                parsedInput = rawParsed as Record<string, unknown>;
              } else {
                parseError = `Tool input for "${t.name}" must be a JSON object`;
              }
            } catch {
              parseError = `Tool input for "${t.name}" was malformed JSON`;
            }
          }
          return { ...t, parsedInput, parseError };
        });

        conversationMessages.push({
          role: 'assistant',
          content: cleanedTurnText || null,
          tool_calls: preparedTools.map((t) => ({
            id: t.id,
            type: 'function',
            function: {
              name: t.name,
              arguments: t.argumentsJson || '{}',
            },
          })),
        });

        const toolResultMessages = await Promise.all(
          preparedTools.map(async (t) => {
            onChunk({
              event: 'activity',
              data: {
                id: t.id,
                type: t.name === 'search_web' ? 'search' : 'tool',
                label: formatScoutToolLabel(t.name, t.parsedInput, false),
                state: 'active',
              },
            });

            const t0 = Date.now();
            let resultValue: unknown = undefined;
            let isErr = false;

            if (t.parseError) {
              isErr = true;
              resultValue = { error: t.parseError };
            } else {
              try {
                resultValue = await dispatcher(t.name, t.parsedInput);
                if (options?.abortSignal?.aborted) {
                  throw new Error('Request aborted');
                }
              } catch (dispatchErr: unknown) {
                if (
                  options?.abortSignal?.aborted ||
                  (dispatchErr instanceof Error && dispatchErr.message === 'Request aborted')
                ) {
                  throw new Error('Request aborted');
                }
                isErr = true;
                const rawErrMsg =
                  dispatchErr instanceof Error ? dispatchErr.message : String(dispatchErr);
                resultValue = { error: sanitizeToolErrorMessage(rawErrMsg) };
              }
            }

            const durationSeconds = Number(((Date.now() - t0) / 1000).toFixed(1));
            if (!isErr) {
              if (
                t.name === 'resolve_and_standardize_place' ||
                t.name === 'snap_to_highway_corridor'
              ) {
                usedGroundingTool = true;
              } else if (t.name === 'propose_waypoint_actions') {
                usedProposeTool = true;
              }
            }

            onChunk({
              event: 'activity',
              data: {
                id: t.id,
                type: t.name === 'search_web' ? 'search' : 'tool',
                label: formatScoutToolLabel(t.name, t.parsedInput, true),
                state: isErr ? 'error' : 'done',
                durationSeconds,
              },
            });

            const jsonPayload: Record<string, unknown> =
              typeof resultValue === 'object' && resultValue !== null && !Array.isArray(resultValue)
                ? (resultValue as Record<string, unknown>)
                : { result: resultValue };

            return {
              role: 'tool' as const,
              tool_call_id: t.id,
              content: JSON.stringify(jsonPayload),
            };
          })
        );

        conversationMessages.push(...toolResultMessages);

        if (iteration === MAX_TOOL_ITERATIONS - 2) {
          conversationMessages.push({
            role: 'user',
            content: TOOL_BUDGET_REACHED_NUDGE,
          });
        }
      } else if (finishReason === 'stop' || (finishReason === null && cleanedTurnText)) {
        if (
          hasProposeTool &&
          !usedProposeTool &&
          !nudgedForMissingCards &&
          usedGroundingTool &&
          iteration < MAX_TOOL_ITERATIONS - 1 &&
          cleanedTurnText &&
          !/```(?:json:suggestions|json)\b/i.test(cleanedTurnText) &&
          MISSING_CARDS_RECOMMENDATION_RE.test(cleanedTurnText)
        ) {
          nudgedForMissingCards = true;
          resetNextDelta = true;
          fallbackIntermediateText = cleanedTurnText;
          onChunk({ event: 'thought', data: { text: 'Preparing waypoint suggestion cards...' } });
          conversationMessages.push({ role: 'assistant', content: cleanedTurnText });
          conversationMessages.push({ role: 'user', content: MISSING_CARDS_NUDGE });
          continue;
        }

        const finalText = sanitizeModelResponse(cleanedTurnText || fallbackIntermediateText);
        if (!finalText) {
          throw new MalformedAiResponseError('AI provider returned an empty response');
        }
        return {
          text: finalText,
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
        };
      } else if (finishReason === 'length') {
        throw new MalformedAiResponseError(
          'Model response was truncated: maximum token allowance reached (length)'
        );
      } else if (finishReason === 'content_filter') {
        throw new MalformedAiResponseError(
          'Model response was filtered by content policy (finish_reason: "content_filter")'
        );
      } else {
        throw new MalformedAiResponseError(
          finishReason
            ? `Model stopped unexpectedly with reason: "${finishReason}"`
            : 'Model stream ended unexpectedly without a terminal message'
        );
      }
    }

    throw new Error(`Route Scout exceeded maximum tool iterations (${MAX_TOOL_ITERATIONS})`);
  }
}
