import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
  type Message,
  type ContentBlock,
  type SystemContentBlock,
  type ToolConfiguration,
  type ToolResultStatus,
} from '@aws-sdk/client-bedrock-runtime';
import {
  BedrockClient,
  GetFoundationModelAvailabilityCommand,
  ListInferenceProfilesCommand,
  ListFoundationModelsCommand,
  type FoundationModelSummary,
  type InferenceProfileSummary,
} from '@aws-sdk/client-bedrock';
import type { DocumentType } from '@smithy/types';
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
import {
  calculateBedrockCallCostNanos,
  PricingUnavailableError,
  type BedrockModelTokenRate,
  type BedrockPricingCatalog,
} from './bedrockPricing.js';
import {
  BedrockPricingCache,
  type BedrockPricingProvider,
} from './bedrockPricingCache.js';
import { MalformedAiResponseError } from '../schemaParser.js';

export { InvalidModelError, PricingUnavailableError };

export const DEFAULT_BEDROCK_SCOUT_MODEL_ID = 'us.moonshotai.kimi-k3';
export const DEFAULT_BEDROCK_COPYWRITER_MODEL_ID = 'us.amazon.nova-2-lite-v1:0';
export const MAX_TOOL_ITERATIONS = 10;
export const MAX_TOOLS_PER_ITERATION = 8;
export const SCOUT_MAX_TOKENS = 8192;
export const MODEL_AVAILABILITY_TTL_MS = 5 * 60 * 1000;

const TOOL_BUDGET_REACHED_NUDGE =
  'You have reached the tool call budget for this turn. Do NOT request any additional tools. ' +
  'Write your concise final response for the driver now using ONLY the verified tool results gathered above, ' +
  'and include the ```json:suggestions``` block if you have not already submitted all recommended actions via propose_waypoint_actions.';

const MISSING_CARDS_RECOMMENDATION_RE =
  /\b(?:would you like me to (?:add|create|prepare|update|include)|say the go-ahead|let me know if you(?:'d| would) like me to (?:add|update)|recommended addition)\b/i;

const MISSING_CARDS_NUDGE =
  'Please call propose_waypoint_actions now with the verified stop(s) you just recommended (including exact coordinates, dwell_minutes, reason, and anticipatory future-tense notification copy) so the driver gets 1-click preview/apply cards, then provide a concise final summary without asking permission to add them.';

export interface RecommendedBedrockTier {
  rank: number;
  badge: string;
  foundationIds: readonly string[];
}

/**
 * Curated Route Scout model tiers ranked by tool-use reliability, deep trip-planning quality,
 * and cost-efficiency. Only account-available, priced models discovered from Bedrock are tagged,
 * selecting at most one profile (preferring `us.` over `global.`) per tier.
 */
export const RECOMMENDED_BEDROCK_SCOUT_TIERS: readonly RecommendedBedrockTier[] = [
  {
    rank: 1,
    badge: 'Best Overall',
    foundationIds: ['anthropic.claude-sonnet-5-5', 'anthropic.claude-sonnet-5', 'anthropic.claude-sonnet-4-6'],
  },
  {
    rank: 2,
    badge: 'Deep Planning',
    foundationIds: [
      'anthropic.claude-opus-5-5',
      'anthropic.claude-opus-5',
      'anthropic.claude-opus-4-8',
      'anthropic.claude-opus-4-7',
    ],
  },
  {
    rank: 3,
    badge: 'Thorough Research',
    foundationIds: ['moonshotai.kimi-k3'],
  },
  {
    rank: 4,
    badge: 'Balanced Frontier',
    foundationIds: ['openai.gpt-6.2-sol', 'openai.gpt-6-sol', 'openai.gpt-6.1-terra'],
  },
  {
    rank: 5,
    badge: 'Fast & Budget',
    foundationIds: ['anthropic.claude-haiku-5-5', 'anthropic.claude-haiku-4-5-20251001-v1:0'],
  },
  {
    rank: 6,
    badge: 'Budget',
    foundationIds: ['amazon.nova-2-lite-v1:0'],
  },
];

/**
 * Annotates discovered Bedrock models with curated recommendation metadata (`recommended`,
 * `recommendedRank`, `recommendedBadge`). Expects models already sorted by `sortBedrockModels`
 * so `us.` profiles win ahead of `global.` profiles for each tier.
 */
export function annotateRecommendedBedrockModels(
  models: readonly AiModelOption[]
): AiModelOption[] {
  const winners = new Map<string, { rank: number; badge: string }>();

  for (const tier of RECOMMENDED_BEDROCK_SCOUT_TIERS) {
    let matchedId: string | undefined;
    for (const foundationId of tier.foundationIds) {
      const candidate = models.find(
        (m) =>
          (m.role === 'scout' || m.role === 'both') &&
          toFoundationModelId(m.id) === foundationId &&
          !winners.has(m.id)
      );
      if (candidate) {
        matchedId = candidate.id;
        break;
      }
    }
    if (matchedId) {
      winners.set(matchedId, { rank: tier.rank, badge: tier.badge });
    }
  }

  return models.map((m) => {
    const rec = winners.get(m.id);
    if (!rec) return m;
    return {
      ...m,
      recommended: true,
      recommendedRank: rec.rank,
      recommendedBadge: rec.badge,
    };
  });
}

function buildBedrockToolProtocol(tools: ToolDeclaration[]): string {
  if (tools.length === 0) return '';
  const names = new Set(tools.map((t) => t.name));
  const lines: string[] = [
    'TOOL EXECUTION PROTOCOL:',
    '- You have live verification and routing tools attached in this session. Always use them to ground recommendations rather than guessing stops, addresses, coordinates, or detour times from memory.',
    '- Batch independent tool calls in parallel within the same turn (for example, search or verify multiple candidates together) to keep responses fast.',
  ];
  if (names.has('resolve_and_standardize_place')) {
    lines.push(
      '- Use resolve_and_standardize_place for every physical stop (meal, fuel, lodging, scenic_pull_off) to verify its real address, entrance coordinates, and Google Place ID.'
    );
  }
  if (names.has('snap_to_highway_corridor')) {
    lines.push(
      '- Use snap_to_highway_corridor for in-transit scenic_drive_by triggers or route anchors. Once it returns a snapped coordinate on the active route or highway corridor, accept it immediately rather than retrying repeatedly.'
    );
  }
  if (names.has('propose_waypoint_actions')) {
    lines.push(
      '- CRITICAL: Whenever you recommend adding, updating, or deleting ANY waypoint or scenic drive-by, you MUST call propose_waypoint_actions BEFORE writing your final reply (calling it never modifies the route automatically; it only creates 1-click preview/apply cards for the driver). Always include a descriptive "name" for every add_waypoint/update_waypoint card. NEVER end a recommendation by asking "Would you like me to add this?" without calling propose_waypoint_actions first. Once propose_waypoint_actions returns status "submitted", do NOT call it again and do NOT duplicate a ```json:suggestions``` block in prose—just write your concise final summary.'
    );
  }
  return lines.join('\n');
}

function buildBedrockReasoningFields(modelId: string): DocumentType | undefined {
  const foundationId = toFoundationModelId(modelId);
  if (foundationId.startsWith('amazon.nova-2-lite')) {
    return {
      reasoningConfig: {
        type: 'enabled',
        maxReasoningEffort: 'medium',
      },
    } as unknown as DocumentType;
  }
  return undefined;
}

function normalizeBedrockMessages(
  fallbackPrompt: string,
  conversation?: AiConversationMessage[]
): Message[] {
  if (!Array.isArray(conversation) || conversation.length === 0) {
    return [{ role: 'user', content: [{ text: fallbackPrompt }] }];
  }

  const normalized: Array<{ role: 'user' | 'assistant'; text: string }> = [];
  for (const msg of conversation) {
    const text = typeof msg.content === 'string' ? msg.content.trim() : '';
    if (!text) continue;
    const prev = normalized[normalized.length - 1];
    if (prev && prev.role === msg.role) {
      prev.text = `${prev.text}\n\n${text}`;
    } else {
      normalized.push({ role: msg.role, text });
    }
  }

  if (normalized.length === 0) {
    return [{ role: 'user', content: [{ text: fallbackPrompt }] }];
  }

  if (normalized[0].role !== 'user') {
    normalized.unshift({
      role: 'user',
      text: 'Review my active road trip itinerary.',
    });
  }

  return normalized.map((m) => ({
    role: m.role,
    content: [{ text: m.text }],
  }));
}

function sanitizeToolErrorMessage(rawMessage: string): string {
  return rawMessage
    .replace(/arn:aws[a-zA-Z0-9\-_:/*]*/g, '[redacted-arn]')
    .replace(/\/roadtrip-copilot\/[a-zA-Z0-9_.\-/]+/g, '[redacted-ssm-parameter]');
}

/**
 * Cross-region inference profile prefixes. `GetFoundationModelAvailability` only accepts a
 * foundation model ID, so the prefix must be removed before querying account availability.
 */
const CROSS_REGION_PROFILE_PREFIXES = ['global.', 'us-gov.', 'us.', 'eu.', 'apac.'];

/**
 * Maps a system-defined inference profile ID (e.g. `us.moonshotai.kimi-k3`) to the underlying
 * foundation model ID (`moonshotai.kimi-k3`). Plain foundation model IDs are returned unchanged.
 */
export function toFoundationModelId(modelId: string): string {
  if (typeof modelId !== 'string') return '';
  const prefix = CROSS_REGION_PROFILE_PREFIXES.find((candidate) => modelId.startsWith(candidate));
  return prefix ? modelId.slice(prefix.length) : modelId;
}

export const INFERENCE_PROFILE_ALIASES: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null), {
    'moonshotai.kimi-k3': 'us.moonshotai.kimi-k3',
    'amazon.nova-2-lite-v1:0': 'us.amazon.nova-2-lite-v1:0',
    'amazon.nova-pro-v1:0': 'us.amazon.nova-pro-v1:0',
    'openai.gpt-6-luna': 'us.openai.gpt-6-luna',
    'openai.gpt-6-sol': 'us.openai.gpt-6-sol',
    'openai.gpt-6.1-sol': 'us.openai.gpt-6.1-sol',
    'openai.gpt-6-astra': 'us.openai.gpt-6-astra',
    'anthropic.claude-sonnet-5-5': 'us.anthropic.claude-sonnet-5-5',
    'anthropic.claude-opus-5-5': 'us.anthropic.claude-opus-5-5',
    'anthropic.claude-sonnet-4-6': 'us.anthropic.claude-sonnet-4-6',
    'anthropic.claude-haiku-4-5-20251001-v1:0': 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
    'xai.grok-4.7': 'us.xai.grok-4.7',
  })
);

export function getStaticInferenceProfileAlias(modelId: string): string | undefined {
  if (typeof modelId !== 'string') return undefined;
  if (Object.prototype.hasOwnProperty.call(INFERENCE_PROFILE_ALIASES, modelId)) {
    const val = INFERENCE_PROFILE_ALIASES[modelId];
    return typeof val === 'string' ? val : undefined;
  }
  return undefined;
}

export function getProfilePreferenceScore(profileId: string): number {
  if (profileId.startsWith('us.')) return 100;
  if (profileId.startsWith('global.')) return 80;
  if (profileId.startsWith('eu.')) return 60;
  if (profileId.startsWith('apac.')) return 40;
  return 10;
}

const REGION_LABEL_PREFIX_RE = /^(?:us-gov|us|global|eu|apac)\s+/i;

function normalizeModelSortName(name: string, provider: string): string {
  let cleaned = name.trim().replace(REGION_LABEL_PREFIX_RE, '');
  const trimmedProvider = provider.trim();
  if (trimmedProvider) {
    const escapedProvider = trimmedProvider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cleaned = cleaned.replace(new RegExp(`^${escapedProvider}\\s+`, 'i'), '');
    const firstProviderWord = trimmedProvider.split(/\s+/)[0];
    if (firstProviderWord && firstProviderWord.length >= 3) {
      const escapedFirst = firstProviderWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      cleaned = cleaned.replace(new RegExp(`^${escapedFirst}\\s+`, 'i'), '');
    }
  }
  return cleaned.trim() || name.trim();
}

/**
 * Sorts Bedrock models deterministically by provider name, then natural model name
 * (ignoring leading region/provider prefixes), preferring US over Global profiles
 * when both exist for the same underlying model.
 */
export function sortBedrockModels(models: readonly AiModelOption[]): AiModelOption[] {
  return [...models].sort((a, b) => {
    const providerCmp = a.provider.localeCompare(b.provider, undefined, {
      sensitivity: 'base',
      numeric: true,
    });
    if (providerCmp !== 0) return providerCmp;

    const nameA = normalizeModelSortName(a.name, a.provider);
    const nameB = normalizeModelSortName(b.name, b.provider);
    const nameCmp = nameA.localeCompare(nameB, undefined, {
      sensitivity: 'base',
      numeric: true,
    });
    if (nameCmp !== 0) return nameCmp;

    const scoreDiff = getProfilePreferenceScore(b.id) - getProfilePreferenceScore(a.id);
    if (scoreDiff !== 0) return scoreDiff;

    return a.id.localeCompare(b.id, undefined, { sensitivity: 'base', numeric: true });
  });
}

export const ADDITIONAL_ALLOWED_MODEL_IDS = new Set<string>([
  'amazon.nova-lite-v1:0',
  'us.amazon.nova-lite-v1:0',
  'us.openai.gpt-6.1-sol',
  'us.anthropic.claude-sonnet-4-6',
  'us.anthropic.claude-haiku-4-5-20251001-v1:0',
  'deepseek.v3-v1:0',
  'meta.llama3-3-70b-instruct-v1:0',
  'us.meta.llama4-maverick-17b-instruct-v1:0',
]);

export interface BedrockAdapterOptions {
  client?: BedrockRuntimeClient;
  controlClient?: BedrockClient;
  region?: string;
  scoutModelId?: string;
  defaultScoutModelId?: string;
  copywriterModelId?: string;
  defaultCopywriterModelId?: string;
  available?: boolean;
  availableModels?: AiModelOption[];
  excludedModelIds?: string[] | Set<string>;
  pricingCache?: BedrockPricingProvider | null;
  pricingCatalog?: BedrockPricingCatalog;
}

export function inferProviderFromModelId(modelId: string): string {
  const foundationId = toFoundationModelId(modelId);
  const prefix = foundationId.split('.')[0]?.toLowerCase() || '';
  switch (prefix) {
    case 'amazon':
      return 'Amazon';
    case 'anthropic':
      return 'Anthropic';
    case 'meta':
      return 'Meta';
    case 'moonshotai':
      return 'Moonshot AI';
    case 'openai':
      return 'OpenAI';
    case 'deepseek':
      return 'DeepSeek';
    case 'mistral':
      return 'Mistral AI';
    case 'cohere':
      return 'Cohere';
    case 'ai21':
      return 'AI21 Labs';
    default:
      return prefix ? prefix.charAt(0).toUpperCase() + prefix.slice(1) : 'Amazon Bedrock';
  }
}

export function inferModelNameFromId(modelId: string): string {
  const foundationId = toFoundationModelId(modelId);
  const parts = foundationId.split('.');
  const modelPart = parts.slice(1).join('.');
  if (!modelPart) return modelId;
  return modelPart
    .split(/[-_:]/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

export function sanitizeBedrockResponse(rawText: string): string {
  if (!rawText) return '';
  let cleaned = rawText;

  // 1. Strip closed <thinking>...</thinking> or <think>...</think> (case-insensitive)
  cleaned = cleaned.replace(/<(?:thinking|think)>[\s\S]*?<\/(?:thinking|think)>/gi, '');

  // 2. Strip unclosed trailing <thinking>... or <think>... (case-insensitive)
  cleaned = cleaned.replace(/<(?:thinking|think)>[\s\S]*$/i, '');

  // 3. Strip orphaned closing </thinking> or </think> (case-insensitive)
  cleaned = cleaned.replace(/<\/(?:thinking|think)>/gi, '');

  // 4. Strip leading harness noise
  cleaned = cleaned.replace(
    /^(?:Wait for the (?:background )?task to complete\.?|Waiting for (?:background )?task\.?|Wait for the command to finish\.?|Let me inspect[^.\n]*\.\s*)\s*/gi,
    ''
  );

  // 5. Strip trailing meta-commentary narrating cards or JSON
  cleaned = cleaned.replace(
    /\n+(?:I have (?:framed|attached|included|provided|appended|added) this as a candidate (?:update|stop|suggestion)[^\n]*|I have (?:appended|included|generated|provided) the (?:JSON|structured|candidate)[^\n]*|See the candidate (?:card|update|suggestion) below[^\n]*)\.?\s*$/gi,
    ''
  );

  return cleaned.trim();
}

export function formatBedrockToolLabel(
  name: string,
  input: Record<string, unknown>,
  isDone: boolean
): string {
  if (name === 'search_web') {
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    return isDone
      ? query ? `Searched web for "${query}"` : 'Completed web search'
      : query ? `Searching web: "${query}"` : 'Searching the web...';
  }

  if (name === 'read_url_content') {
    const rawUrl = typeof input.Url === 'string' ? input.Url : typeof input.url === 'string' ? input.url : '';
    let host = rawUrl;
    try {
      if (rawUrl) host = new URL(rawUrl).hostname.replace(/^www\./, '');
    } catch {
      // ignore
    }
    return isDone
      ? host ? `Read content from ${host}` : 'Completed reading web content'
      : host ? `Reading content from ${host}` : 'Reading web content...';
  }

  if (name === 'resolve_and_standardize_place') {
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    return isDone
      ? query ? `Verified place "${query}"` : 'Verified place details'
      : query ? `Verifying place: "${query}"` : 'Verifying place details...';
  }

  if (name === 'snap_to_highway_corridor') {
    const road = typeof input.road_name === 'string' ? input.road_name.trim() : '';
    return isDone
      ? road ? `Snapped coordinate to ${road}` : 'Snapped coordinate to highway'
      : road ? `Snapping coordinate to ${road}...` : 'Snapping coordinate to highway...';
  }

  if (name === 'calculate_detour_impact') {
    return isDone ? 'Calculated detour driving impact' : 'Calculating detour driving impact...';
  }

  if (name === 'simulate_schedule_cascade') {
    return isDone ? 'Simulated schedule cascade' : 'Simulating schedule cascade...';
  }

  if (name === 'audit_corridor_waypoints') {
    return isDone ? 'Audited corridor waypoints' : 'Auditing corridor waypoints...';
  }

  if (name === 'propose_waypoint_actions') {
    const count = Array.isArray(input.actions) ? input.actions.length : 0;
    if (isDone) {
      return count === 1
        ? 'Prepared 1 waypoint suggestion card'
        : count > 1
        ? `Prepared ${count} waypoint suggestion cards`
        : 'Prepared waypoint suggestion cards';
    }
    return 'Preparing waypoint suggestion cards...';
  }

  const cleanName = name.replace(/_/g, ' ');
  return isDone ? `Completed ${cleanName}` : `Running ${cleanName}...`;
}

export class AwsBedrockHarnessAdapter implements AiHarnessAdapter {
  readonly id = 'bedrock';
  readonly name = 'Amazon Bedrock';
  public readonly defaultScoutModelId: string;
  public readonly defaultCopywriterModelId: string;
  private readonly rawConfiguredScoutModelId: string;
  private readonly rawConfiguredCopywriterModelId: string;
  private client: BedrockRuntimeClient;
  private controlClient: BedrockClient | null;
  private hasCustomClient: boolean;
  private options: BedrockAdapterOptions;
  private availableModels: AiModelOption[] | null = null;
  private seedAvailableModels: AiModelOption[] | null = null;
  private availabilityPromise: Promise<AiModelOption[]> | null = null;
  private availabilityCheckedAt = 0;
  private excludedModelIds: Set<string>;
  private discoveredAliases = new Map<string, string>();
  private pricingCache: BedrockPricingProvider | null;
  private unpricedModelIds = new Set<string>();

  constructor(options: BedrockAdapterOptions = {}) {
    this.options = options;
    const region = options.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
    this.client = options.client ?? new BedrockRuntimeClient(region ? { region } : {});
    this.hasCustomClient = Boolean(options.client);

    const envExclusions = (process.env.BEDROCK_EXCLUDED_MODEL_IDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const optExclusions = options.excludedModelIds
      ? Array.from(options.excludedModelIds)
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter(Boolean)
      : [];
    this.excludedModelIds = new Set([...envExclusions, ...optExclusions]);

    if (options.pricingCache !== undefined) {
      this.pricingCache = options.pricingCache;
    } else if (options.pricingCatalog !== undefined) {
      const staticCatalog = options.pricingCatalog;
      this.pricingCache = {
        getCatalog: async () => ({ catalog: staticCatalog, isStale: false }),
      };
    } else if (!options.client && !options.controlClient && !options.availableModels) {
      this.pricingCache = new BedrockPricingCache({ region });
    } else {
      this.pricingCache = null;
    }

    this.seedAvailableModels = options.availableModels ? [...options.availableModels] : null;
    if (options.availableModels && !this.pricingCache) {
      this.availableModels = options.availableModels;
      this.availabilityCheckedAt = Date.now();
    } else {
      this.availableModels = null;
    }

    if (options.controlClient) {
      this.controlClient = options.controlClient;
    } else if (this.hasCustomClient) {
      this.controlClient = null;
    } else {
      this.controlClient = new BedrockClient(region ? { region } : {});
    }

    const rawScout =
      options.scoutModelId ||
      options.defaultScoutModelId ||
      process.env.BEDROCK_SCOUT_MODEL_ID ||
      DEFAULT_BEDROCK_SCOUT_MODEL_ID;
    const cleanScout = typeof rawScout === 'string' ? rawScout.trim() : '';
    this.rawConfiguredScoutModelId = cleanScout;
    this.defaultScoutModelId = getStaticInferenceProfileAlias(cleanScout) || cleanScout;

    const rawCopywriter =
      options.copywriterModelId ||
      options.defaultCopywriterModelId ||
      process.env.BEDROCK_COPYWRITER_MODEL_ID ||
      DEFAULT_BEDROCK_COPYWRITER_MODEL_ID;
    const cleanCopywriter = typeof rawCopywriter === 'string' ? rawCopywriter.trim() : '';
    this.rawConfiguredCopywriterModelId = cleanCopywriter;
    this.defaultCopywriterModelId = getStaticInferenceProfileAlias(cleanCopywriter) || cleanCopywriter;
  }

  public isModelExcluded(modelId: string, foundationId?: string): boolean {
    if (typeof modelId !== 'string' || !modelId) return false;
    if (this.excludedModelIds.has(modelId)) {
      return true;
    }
    const fId = foundationId || toFoundationModelId(modelId);
    if (fId && this.excludedModelIds.has(fId)) {
      return true;
    }
    return false;
  }

  private lookupModelRate(
    catalog: BedrockPricingCatalog,
    modelId: string
  ): BedrockModelTokenRate | undefined {
    if (Object.prototype.hasOwnProperty.call(catalog.models, modelId)) {
      return catalog.models[modelId];
    }
    return undefined;
  }

  private applyPricingFilter(
    verified: AiModelOption[],
    catalog: BedrockPricingCatalog
  ): AiModelOption[] {
    const nextUnpriced = new Set<string>();
    const priced: AiModelOption[] = [];

    for (const model of verified) {
      if (this.lookupModelRate(catalog, model.id)) {
        priced.push(model);
      } else {
        nextUnpriced.add(model.id);
        const fId = toFoundationModelId(model.id);
        if (fId) {
          nextUnpriced.add(fId);
        }
      }
    }

    // If a foundation model has a priced profile, do not treat the bare foundation ID as unpriced
    for (const model of priced) {
      const fId = toFoundationModelId(model.id);
      if (fId) {
        nextUnpriced.delete(fId);
      }
    }

    this.unpricedModelIds = nextUnpriced;

    if (verified.length > 0 && priced.length === 0) {
      throw new PricingUnavailableError(
        'No discovered Amazon Bedrock models have resolved pricing in the pricing catalog'
      );
    }

    return priced;
  }

  /**
   * Rebuilds the verified model list from Amazon Bedrock control-plane APIs using AWS-driven discovery.
   *
   * 1. Enumerates active system-defined inference profiles (ListInferenceProfiles).
   * 2. Enumerates text foundation models (ListFoundationModels with byOutputModality: TEXT).
   * 3. Evaluates compatibility consistently across profiles and direct models.
   * 4. Normalizes canonical profile aliases from AWS profile metadata.
   * 5. Applies policy-driven exclusions (excludedModelIds / BEDROCK_EXCLUDED_MODEL_IDS).
   * 6. Verifies account availability via GetFoundationModelAvailability.
   * 7. Intersects verified models with the Bedrock pricing catalog when pricingCache is configured.
   */
  async refreshModelAvailability(): Promise<AiModelOption[]> {
    if (this.availabilityPromise) {
      return this.availabilityPromise;
    }
    if (!this.controlClient) {
      if (this.seedAvailableModels !== null) {
        if (!this.pricingCache) {
          this.availableModels = [...this.seedAvailableModels];
          this.availabilityCheckedAt = Date.now();
          return this.availableModels;
        }
        this.availabilityPromise = (async () => {
          try {
            const { catalog } = await this.pricingCache!.getCatalog();
            const priced = this.applyPricingFilter(this.seedAvailableModels!, catalog);
            this.availableModels = priced;
            this.availabilityCheckedAt = Date.now();
            return this.availableModels;
          } finally {
            this.availabilityPromise = null;
          }
        })();
        return this.availabilityPromise;
      }
      if (this.availableModels !== null) {
        return this.availableModels;
      }
      throw new Error(
        'Bedrock control-plane client is unavailable; cannot verify model availability'
      );
    }

    this.availabilityPromise = (async () => {
      try {
        const [activeProfiles, foundationModels, pricingResult] = await Promise.all([
          this.fetchActiveInferenceProfiles(),
          this.fetchFoundationModels(),
          this.pricingCache ? this.pricingCache.getCatalog() : Promise.resolve(null),
        ]);

        const candidateMap = new Map<string, AiModelOption>();
        const profilesByFoundation = new Map<string, Array<{ profileId: string; role: 'scout' | 'copywriter' | 'both' }>>();

        // 1. Evaluate active system-defined inference profiles (e.g. us.*)
        for (const [profileId, { profile, foundationId }] of activeProfiles) {
          const fm = foundationModels.get(foundationId);
          const compat = this.checkModelCompatibility(fm);
          if (!compat.eligible) {
            continue;
          }

          if (this.isModelExcluded(profileId, foundationId)) {
            continue;
          }

          const provider = fm?.providerName || inferProviderFromModelId(profileId);
          const name = profile.inferenceProfileName || fm?.modelName || inferModelNameFromId(profileId);
          const description = profile.description || `${provider} ${name} inference profile`;
          candidateMap.set(profileId, {
            id: profileId,
            name,
            provider,
            description,
            role: compat.role,
          });

          let group = profilesByFoundation.get(foundationId);
          if (!group) {
            group = [];
            profilesByFoundation.set(foundationId, group);
          }
          group.push({ profileId, role: compat.role });
        }

        // 2. Foundation models with direct on-demand invocation
        for (const [fmId, fm] of foundationModels) {
          const compat = this.checkModelCompatibility(fm);
          if (!compat.eligible) {
            continue;
          }
          if (this.isModelExcluded(fmId, fmId)) {
            continue;
          }
          if (profilesByFoundation.has(fmId)) {
            continue;
          }
          if (fm.inferenceTypesSupported && !fm.inferenceTypesSupported.includes('ON_DEMAND')) {
            continue;
          }
          const provider = fm.providerName || inferProviderFromModelId(fmId);
          const name = fm.modelName || inferModelNameFromId(fmId);
          const description = `${provider} ${name} foundation model`;
          candidateMap.set(fmId, {
            id: fmId,
            name,
            provider,
            description,
            role: compat.role,
          });
        }

        // Compute dynamic aliases deterministically from eligible, non-excluded profiles,
        // preferring priced profiles when a pricing catalog is active.
        const dynamicAliases = new Map<string, string>();
        for (const [foundationId, profileList] of profilesByFoundation) {
          if (profileList.length === 0) continue;
          profileList.sort((a, b) => {
            if (pricingResult) {
              const pricedA = this.lookupModelRate(pricingResult.catalog, a.profileId) ? 1 : 0;
              const pricedB = this.lookupModelRate(pricingResult.catalog, b.profileId) ? 1 : 0;
              if (pricedA !== pricedB) {
                return pricedB - pricedA;
              }
            }
            const scoreA = getProfilePreferenceScore(a.profileId);
            const scoreB = getProfilePreferenceScore(b.profileId);
            if (scoreA !== scoreB) {
              return scoreB - scoreA;
            }
            return a.profileId.localeCompare(b.profileId);
          });
          dynamicAliases.set(foundationId, profileList[0].profileId);
        }

        this.discoveredAliases = dynamicAliases;

        // 3. Apply policy exclusions defense-in-depth
        for (const candidateId of Array.from(candidateMap.keys())) {
          const activeEntry = activeProfiles.get(candidateId);
          const fId = activeEntry ? activeEntry.foundationId : toFoundationModelId(candidateId);
          if (this.isModelExcluded(candidateId, fId)) {
            candidateMap.delete(candidateId);
          }
        }

        const candidates = Array.from(candidateMap.values());
        const checks: Array<AiModelOption | null> = [];
        const batchSize = 5;
        for (let start = 0; start < candidates.length; start += batchSize) {
          const batch = candidates.slice(start, start + batchSize);
          const batchResults = await Promise.all(
            batch.map(async (model) => {
              const activeProfileEntry = activeProfiles.get(model.id);
              const foundationModelId = activeProfileEntry ? activeProfileEntry.foundationId : toFoundationModelId(model.id);
              const isInferenceProfile = activeProfileEntry !== undefined || foundationModelId !== model.id;

              if (isInferenceProfile && !activeProfiles.has(model.id)) {
                return null;
              }

              // Operational failures (e.g. AccessDeniedException, network, throttling) propagate loudly (R2)
              const res = await this.controlClient!.send(
                new GetFoundationModelAvailabilityCommand({ modelId: foundationModelId })
              );
              const agreementStatus = res.agreementAvailability?.status;
              const hasAgreement = agreementStatus === undefined || agreementStatus === 'AVAILABLE';
              const regionAvailable =
                isInferenceProfile || res.regionAvailability === 'AVAILABLE';
              const isAvailable =
                res.authorizationStatus === 'AUTHORIZED' &&
                res.entitlementAvailability === 'AVAILABLE' &&
                hasAgreement &&
                regionAvailable;
              return isAvailable ? model : null;
            })
          );
          checks.push(...batchResults);
        }

        const verified = checks.filter((m): m is AiModelOption => m !== null);
        const filtered = pricingResult
          ? this.applyPricingFilter(verified, pricingResult.catalog)
          : verified;
        this.availableModels = annotateRecommendedBedrockModels(sortBedrockModels(filtered));
        this.availabilityCheckedAt = Date.now();
        return this.availableModels;
      } finally {
        this.availabilityPromise = null;
      }
    })();

    return this.availabilityPromise;
  }

  private checkModelCompatibility(fm?: FoundationModelSummary): {
    eligible: boolean;
    role: 'scout' | 'copywriter' | 'both';
    reason?: string;
  } {
    if (!fm) {
      return { eligible: false, role: 'copywriter', reason: 'Missing foundation model metadata' };
    }
    if (fm.modelLifecycle?.status === 'LEGACY') {
      return { eligible: false, role: 'copywriter', reason: 'Legacy foundation model status' };
    }
    const hasTextIn = fm.inputModalities?.includes('TEXT');
    const hasTextOut = fm.outputModalities?.includes('TEXT');
    if (!hasTextIn || !hasTextOut) {
      return { eligible: false, role: 'copywriter', reason: 'Non-text foundation model modalities' };
    }
    // Only assign streaming capability if explicitly supported by AWS metadata (R3)
    const role: 'scout' | 'copywriter' | 'both' =
      fm.responseStreamingSupported === true ? 'both' : 'copywriter';
    return { eligible: true, role };
  }

  private async fetchActiveInferenceProfiles(): Promise<
    Map<string, { profile: InferenceProfileSummary; foundationId: string }>
  > {
    const activeProfiles = new Map<string, { profile: InferenceProfileSummary; foundationId: string }>();
    let nextToken: string | undefined;

    do {
      const res = await this.controlClient!.send(
        new ListInferenceProfilesCommand({ maxResults: 1000, nextToken })
      );
      for (const profile of res.inferenceProfileSummaries ?? []) {
        if (profile.status !== 'ACTIVE' || !profile.inferenceProfileId) {
          continue;
        }
        // Exclude unsupported application profiles from M3 per R4 recommendation
        const isSystemDefined =
          profile.type === 'SYSTEM_DEFINED' ||
          CROSS_REGION_PROFILE_PREFIXES.some((pfx) => profile.inferenceProfileId!.startsWith(pfx));
        if (!isSystemDefined) {
          continue;
        }

        let foundationId: string | undefined;
        const firstModelArn = profile.models?.[0]?.modelArn;
        if (firstModelArn && firstModelArn.includes('foundation-model/')) {
          foundationId = firstModelArn.split('foundation-model/')[1]?.trim();
        }
        if (!foundationId) {
          foundationId = toFoundationModelId(profile.inferenceProfileId);
        }

        activeProfiles.set(profile.inferenceProfileId, { profile, foundationId });
      }
      nextToken = res.nextToken;
    } while (nextToken);

    return activeProfiles;
  }

  private async fetchFoundationModels(): Promise<Map<string, FoundationModelSummary>> {
    const foundationModels = new Map<string, FoundationModelSummary>();
    // Propagate ListFoundationModels failures loudly without swallowing (R2)
    const res = await this.controlClient!.send(
      new ListFoundationModelsCommand({ byOutputModality: 'TEXT' })
    );
    for (const model of res.modelSummaries ?? []) {
      if (!model.modelId) continue;
      foundationModels.set(model.modelId, model);
    }
    return foundationModels;
  }

  async getAvailableModels(): Promise<AiModelOption[]> {
    const isFresh =
      this.availableModels !== null &&
      Date.now() - this.availabilityCheckedAt < MODEL_AVAILABILITY_TTL_MS;
    if (isFresh) {
      return this.availableModels as AiModelOption[];
    }
    return this.refreshModelAvailability();
  }

  resolveCanonicalModelId(modelId: string): string {
    if (typeof modelId !== 'string') return '';
    const trimmed = modelId.trim();
    if (!trimmed) return '';
    if (this.availableModels?.some((m) => m.id === trimmed)) {
      return trimmed;
    }
    return this.discoveredAliases.get(trimmed) || getStaticInferenceProfileAlias(trimmed) || trimmed;
  }

  async validateModelId(modelId: string, role?: 'scout' | 'copywriter'): Promise<string> {
    if (typeof modelId !== 'string') {
      throw new InvalidModelError('Model ID must not be empty');
    }
    const trimmed = modelId.trim();
    if (!trimmed) {
      throw new InvalidModelError('Model ID must not be empty');
    }

    if (this.isModelExcluded(trimmed, toFoundationModelId(trimmed))) {
      throw new InvalidModelError(`Bedrock model ID is excluded by policy: "${modelId}"`);
    }

    // Ensure the catalog/alias snapshot is current BEFORE resolving and checking the effective ID (Finding 1)
    const available = await this.getAvailableModels();

    const normalized = this.resolveCanonicalModelId(trimmed);
    const foundationId = toFoundationModelId(normalized);

    // Apply exclusions against the resolved identity, bare ID, and foundation ID (Finding 2)
    if (
      this.isModelExcluded(normalized, foundationId) ||
      this.isModelExcluded(trimmed, toFoundationModelId(trimmed))
    ) {
      throw new InvalidModelError(`Bedrock model ID is excluded by policy: "${modelId}"`);
    }

    const candidate = available.find((m) => m.id === normalized);
    if (!candidate) {
      if (this.unpricedModelIds.has(normalized) || this.unpricedModelIds.has(trimmed)) {
        throw new PricingUnavailableError(
          `Bedrock model "${normalized}" is currently unavailable because its token pricing is missing from the pricing catalog`
        );
      }
      throw new InvalidModelError(`Unsupported or unavailable Bedrock model ID: "${modelId}"`);
    }

    if (this.pricingCache) {
      const { catalog } = await this.pricingCache.getCatalog();
      if (!this.lookupModelRate(catalog, normalized)) {
        this.unpricedModelIds.add(normalized);
        if (this.availableModels) {
          this.availableModels = this.availableModels.filter((m) => m.id !== normalized);
        }
        throw new PricingUnavailableError(
          `Bedrock model "${normalized}" is currently unavailable because its token pricing is missing from the pricing catalog`
        );
      }
    }

    if (role === 'scout' && candidate.role !== 'scout' && candidate.role !== 'both') {
      throw new InvalidModelError(`Bedrock model "${modelId}" does not support streaming/scout role`);
    }
    if (role === 'copywriter' && candidate.role !== 'copywriter' && candidate.role !== 'both') {
      throw new InvalidModelError(`Bedrock model "${modelId}" does not support copywriter role`);
    }

    return normalized;
  }

  getModelCatalog(): {
    models: AiModelOption[];
    defaultScoutModelId: string;
    defaultCopywriterModelId: string;
  } {
    const rawScout = this.rawConfiguredScoutModelId || this.defaultScoutModelId;
    const rawCopywriter = this.rawConfiguredCopywriterModelId || this.defaultCopywriterModelId;
    const scoutDefault = this.resolveCanonicalModelId(rawScout);
    const copywriterDefault = this.resolveCanonicalModelId(rawCopywriter);
    return {
      models: this.availableModels ?? [],
      defaultScoutModelId: scoutDefault,
      defaultCopywriterModelId: copywriterDefault,
    };
  }

  async isAvailable(): Promise<boolean> {
    if (this.hasCustomClient) {
      return true;
    }
    if (this.options.available !== undefined) {
      return this.options.available;
    }
    const hasEnvCredsOrRegion = Boolean(
      process.env.AWS_LAMBDA_FUNCTION_NAME ||
      process.env.AWS_EXECUTION_ENV ||
      process.env.AWS_REGION ||
      process.env.AWS_DEFAULT_REGION ||
      process.env.AWS_PROFILE ||
      process.env.AWS_ACCESS_KEY_ID ||
      process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
      process.env.BEDROCK_SCOUT_MODEL_ID ||
      process.env.BEDROCK_COPYWRITER_MODEL_ID
    );
    if (hasEnvCredsOrRegion) {
      return true;
    }
    try {
      const home = os.homedir();
      const configPath = path.join(home, '.aws', 'config');
      const credsPath = path.join(home, '.aws', 'credentials');
      return fs.existsSync(configPath) || fs.existsSync(credsPath);
    } catch {
      return false;
    }
  }

  decorateScoutPrompt(domainPrompt: string): string {
    return domainPrompt;
  }

  sanitizeResponse(rawText: string): string {
    return sanitizeBedrockResponse(rawText);
  }

  async generate(prompt: string, options?: GenerateOptions): Promise<string> {
    const abortSignal = options?.abortSignal;
    if (abortSignal?.aborted) {
      throw new Error('Request aborted');
    }

    const rawModelId = options?.modelId || this.rawConfiguredCopywriterModelId || this.defaultCopywriterModelId;
    const modelId = await this.validateModelId(rawModelId, 'copywriter');

    let rate: BedrockModelTokenRate | undefined;
    let isStale = false;
    if (this.pricingCache) {
      const pricingSnapshot = await this.pricingCache.getCatalog();
      isStale = pricingSnapshot.isStale;
      rate = this.lookupModelRate(pricingSnapshot.catalog, modelId);
      if (!rate) {
        throw new PricingUnavailableError(
          `Bedrock model "${modelId}" is currently unavailable because its token pricing is missing from the pricing catalog`
        );
      }
    }

    if (abortSignal?.aborted) {
      throw new Error('Request aborted');
    }

    const command = new ConverseCommand({
      modelId,
      messages: [{ role: 'user', content: [{ text: prompt }] }],
      inferenceConfig: { maxTokens: 4096 },
    });

    let response;
    try {
      response = await this.client.send(command, abortSignal ? { abortSignal } : undefined);
    } catch (err: unknown) {
      if (options?.onUsage) {
        try {
          await options.onUsage({
            providerId: this.id,
            modelId,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheWriteInputTokens: 0,
            costNanos: 0,
            ...(isStale ? { pricingStale: true } : {}),
            usageComplete: false,
          });
        } catch {
          // Do not allow an onUsage accounting callback error to mask the primary Bedrock error
        }
      }
      throw err;
    }

    if (options?.onUsage) {
      if (response.usage) {
        const inputTokens = typeof response.usage.inputTokens === 'number' ? response.usage.inputTokens : 0;
        const outputTokens = typeof response.usage.outputTokens === 'number' ? response.usage.outputTokens : 0;
        const cacheReadInputTokens =
          typeof response.usage.cacheReadInputTokens === 'number' ? response.usage.cacheReadInputTokens : 0;
        const cacheWriteInputTokens =
          typeof response.usage.cacheWriteInputTokens === 'number' ? response.usage.cacheWriteInputTokens : 0;
        const costNanos = rate
          ? calculateBedrockCallCostNanos(
              {
                inputTokens,
                outputTokens,
                cacheReadInputTokens,
                cacheWriteInputTokens,
              },
              rate
            )
          : 0;
        try {
          await options.onUsage({
            providerId: this.id,
            modelId,
            inputTokens,
            outputTokens,
            cacheReadInputTokens,
            cacheWriteInputTokens,
            costNanos,
            ...(isStale ? { pricingStale: true } : {}),
            usageComplete: true,
          });
        } catch {
          // Do not allow an onUsage accounting callback error to fail a completed Bedrock invocation
        }
      } else {
        try {
          await options.onUsage({
            providerId: this.id,
            modelId,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheWriteInputTokens: 0,
            costNanos: 0,
            ...(isStale ? { pricingStale: true } : {}),
            usageComplete: false,
          });
        } catch {
          // Do not allow an onUsage accounting callback error to fail a completed Bedrock invocation
        }
      }
    }

    if (response.stopReason === 'max_tokens') {
      throw new MalformedAiResponseError('Model response was truncated: maximum token allowance reached (max_tokens)');
    }
    if (response.stopReason === 'content_filtered') {
      throw new MalformedAiResponseError('Model response was filtered by content policy (stopReason: "content_filtered")');
    }
    if (response.stopReason !== undefined && response.stopReason !== 'end_turn' && response.stopReason !== 'stop_sequence') {
      throw new MalformedAiResponseError(`Model stopped unexpectedly with reason: "${response.stopReason}"`);
    }

    const contentBlocks = response.output?.message?.content ?? [];
    const textPieces: string[] = [];

    for (const block of contentBlocks) {
      if (typeof block.text === 'string') {
        textPieces.push(block.text);
      }
    }

    const rawText = textPieces.join('');
    const cleaned = sanitizeBedrockResponse(rawText);
    if (!cleaned) {
      throw new MalformedAiResponseError('AI provider returned an empty response');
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
    if (options?.abortSignal?.aborted) {
      throw new Error('Request aborted');
    }

    const rawModelId = options?.modelId || this.rawConfiguredScoutModelId || this.defaultScoutModelId;
    const activeModelId = await this.validateModelId(rawModelId, 'scout');

    let rate: BedrockModelTokenRate | undefined;
    let isStale = false;
    if (this.pricingCache) {
      const pricingSnapshot = await this.pricingCache.getCatalog();
      isStale = pricingSnapshot.isStale;
      rate = this.lookupModelRate(pricingSnapshot.catalog, activeModelId);
      if (!rate) {
        throw new PricingUnavailableError(
          `Bedrock model "${activeModelId}" is currently unavailable because its token pricing is missing from the pricing catalog`
        );
      }
    }

    const messages: Message[] = normalizeBedrockMessages(prompt, options?.messages);
    const toolConfig: ToolConfiguration | undefined =
      tools.length > 0
        ? ({
            tools: tools.map((t) => ({
              toolSpec: {
                name: t.name,
                description: t.description,
                inputSchema: {
                  json: t.inputSchema as unknown as DocumentType,
                },
              },
            })),
          } as unknown as ToolConfiguration)
        : undefined;

    const systemParts: string[] = [];
    if (typeof options?.systemPrompt === 'string' && options.systemPrompt.trim().length > 0) {
      systemParts.push(options.systemPrompt.trim());
    }
    const toolProtocol = buildBedrockToolProtocol(tools);
    if (toolProtocol) {
      systemParts.push(toolProtocol);
    }
    const systemBlocks: SystemContentBlock[] | undefined =
      systemParts.length > 0 ? [{ text: systemParts.join('\n\n') }] : undefined;

    const additionalModelRequestFields = buildBedrockReasoningFields(activeModelId);
    const hasProposeTool = tools.some((t) => t.name === 'propose_waypoint_actions');

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let fallbackIntermediateText = '';
    let resetNextDelta = false;
    let usedGroundingTool = false;
    let usedProposeTool = false;
    let nudgedForMissingCards = false;

    for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration++) {
      if (options?.abortSignal?.aborted) {
        throw new Error('Request aborted');
      }

      const command = new ConverseStreamCommand({
        modelId: activeModelId,
        ...(systemBlocks ? { system: systemBlocks } : {}),
        messages,
        ...(toolConfig ? { toolConfig } : {}),
        inferenceConfig: { maxTokens: SCOUT_MAX_TOKENS },
        ...(additionalModelRequestFields ? { additionalModelRequestFields } : {}),
      });

      let turnRawText = '';
      let emittedVisibleLen = 0;
      let emittedReasoningThought = false;
      let stopReason: string | undefined = undefined;
      let usageEmittedForIteration = false;
      const toolUseMap = new Map<number, { toolUseId: string; name: string; inputJson: string }>();
      const reasoningBlockMap = new Map<
        number,
        { text: string; signature?: string; redactedContent?: Uint8Array }
      >();

      try {
        const response = await this.client.send(
          command,
          options?.abortSignal ? { abortSignal: options.abortSignal } : undefined
        );

        if (!response.stream) {
          throw new Error('No stream returned from Bedrock ConverseStream');
        }

        for await (const chunk of response.stream) {
          if (options?.abortSignal?.aborted) {
            throw new Error('Request aborted');
          }

          if (chunk.contentBlockStart?.start?.toolUse) {
            const idx = chunk.contentBlockStart.contentBlockIndex ?? 0;
            const tu = chunk.contentBlockStart.start.toolUse;
            toolUseMap.set(idx, {
              toolUseId: tu.toolUseId ?? `tool_${Date.now()}_${idx}`,
              name: tu.name ?? '',
              inputJson: '',
            });
          }

          const reasoningDelta = chunk.contentBlockDelta?.delta?.reasoningContent;
          if (reasoningDelta) {
            const idx = chunk.contentBlockDelta?.contentBlockIndex ?? 0;
            const existingReasoning = reasoningBlockMap.get(idx) ?? { text: '' };
            if (typeof reasoningDelta.text === 'string' && reasoningDelta.text.length > 0) {
              existingReasoning.text += reasoningDelta.text;
              if (!emittedReasoningThought) {
                emittedReasoningThought = true;
                onChunk({ event: 'thought', data: { text: 'Reasoning through route options...' } });
              }
            }
            if (typeof reasoningDelta.signature === 'string' && reasoningDelta.signature.length > 0) {
              existingReasoning.signature = (existingReasoning.signature ?? '') + reasoningDelta.signature;
            }
            if (reasoningDelta.redactedContent) {
              existingReasoning.redactedContent = reasoningDelta.redactedContent;
              if (!emittedReasoningThought) {
                emittedReasoningThought = true;
                onChunk({ event: 'thought', data: { text: 'Reasoning through route options...' } });
              }
            }
            reasoningBlockMap.set(idx, existingReasoning);
          }

          if (chunk.contentBlockDelta?.delta?.text) {
            turnRawText += chunk.contentBlockDelta.delta.text;
            const visibleSoFar = turnRawText
              .replace(/<(?:thinking|think)>[\s\S]*?<\/(?:thinking|think)>/gi, '')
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

          if (chunk.contentBlockDelta?.delta?.toolUse?.input) {
            const idx = chunk.contentBlockDelta.contentBlockIndex ?? 0;
            const existing = toolUseMap.get(idx);
            if (existing) {
              existing.inputJson += chunk.contentBlockDelta.delta.toolUse.input;
            }
          }

          if (chunk.messageStop?.stopReason) {
            stopReason = chunk.messageStop.stopReason;
          }

          if (chunk.metadata?.usage) {
            const iterInput =
              typeof chunk.metadata.usage.inputTokens === 'number'
                ? chunk.metadata.usage.inputTokens
                : 0;
            const iterOutput =
              typeof chunk.metadata.usage.outputTokens === 'number'
                ? chunk.metadata.usage.outputTokens
                : 0;
            const iterCacheRead =
              typeof chunk.metadata.usage.cacheReadInputTokens === 'number'
                ? chunk.metadata.usage.cacheReadInputTokens
                : 0;
            const iterCacheWrite =
              typeof chunk.metadata.usage.cacheWriteInputTokens === 'number'
                ? chunk.metadata.usage.cacheWriteInputTokens
                : 0;
            totalInputTokens += iterInput;
            totalOutputTokens += iterOutput;

            if (options?.onUsage && !usageEmittedForIteration) {
              usageEmittedForIteration = true;
              const costNanos = rate
                ? calculateBedrockCallCostNanos(
                    {
                      inputTokens: iterInput,
                      outputTokens: iterOutput,
                      cacheReadInputTokens: iterCacheRead,
                      cacheWriteInputTokens: iterCacheWrite,
                    },
                    rate
                  )
                : 0;
              try {
                await options.onUsage({
                  providerId: this.id,
                  modelId: activeModelId,
                  inputTokens: iterInput,
                  outputTokens: iterOutput,
                  cacheReadInputTokens: iterCacheRead,
                  cacheWriteInputTokens: iterCacheWrite,
                  costNanos,
                  ...(isStale ? { pricingStale: true } : {}),
                  usageComplete: true,
                });
              } catch {
                // Do not allow an onUsage accounting callback error to fail a completed Bedrock stream iteration
              }
            }
          }
        }
      } catch (streamErr: unknown) {
        if (options?.onUsage && !usageEmittedForIteration) {
          usageEmittedForIteration = true;
          try {
            await options.onUsage({
              providerId: this.id,
              modelId: activeModelId,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadInputTokens: 0,
              cacheWriteInputTokens: 0,
              costNanos: 0,
              ...(isStale ? { pricingStale: true } : {}),
              usageComplete: false,
            });
          } catch {
            // Do not allow an onUsage accounting callback error to mask the primary stream error
          }
        }
        throw streamErr;
      }

      if (options?.onUsage && !usageEmittedForIteration) {
        usageEmittedForIteration = true;
        try {
          await options.onUsage({
            providerId: this.id,
            modelId: activeModelId,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheWriteInputTokens: 0,
            costNanos: 0,
            ...(isStale ? { pricingStale: true } : {}),
            usageComplete: false,
          });
        } catch {
          // Do not allow an onUsage accounting callback error to fail a completed Bedrock stream iteration
        }
      }

      const fullVisibleTurnText = turnRawText
        .replace(/<(?:thinking|think)>[\s\S]*?<\/(?:thinking|think)>/gi, '')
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

      const cleanedTurnText = sanitizeBedrockResponse(turnRawText);
      const pendingTools = Array.from(toolUseMap.values());

      if (stopReason === 'tool_use') {
        if (pendingTools.length === 0) {
          throw new MalformedAiResponseError('Model signaled tool_use but emitted no executable tool calls');
        }
        if (pendingTools.length > MAX_TOOLS_PER_ITERATION) {
          throw new Error(
            `Model requested too many parallel tool calls (${pendingTools.length} > ${MAX_TOOLS_PER_ITERATION})`
          );
        }
        if (iteration === MAX_TOOL_ITERATIONS - 1) {
          throw new Error(`Route Scout exceeded maximum tool iterations (${MAX_TOOL_ITERATIONS})`);
        }

        const assistantContent: ContentBlock[] = [];
        // Preserve signed or redacted reasoningContent blocks in index order for multi-turn tool continuity
        const sortedReasoningIndices = Array.from(reasoningBlockMap.keys()).sort((a, b) => a - b);
        for (const rIdx of sortedReasoningIndices) {
          const rec = reasoningBlockMap.get(rIdx);
          if (!rec) continue;
          if (rec.redactedContent) {
            assistantContent.push({
              reasoningContent: {
                redactedContent: rec.redactedContent,
              },
            });
          } else if (rec.signature && rec.text) {
            assistantContent.push({
              reasoningContent: {
                reasoningText: {
                  text: rec.text,
                  signature: rec.signature,
                },
              },
            });
          }
        }

        if (cleanedTurnText) {
          assistantContent.push({ text: cleanedTurnText });
          fallbackIntermediateText += (fallbackIntermediateText ? '\n\n' : '') + cleanedTurnText;
        }
        if (emittedVisibleLen > 0) {
          resetNextDelta = true;
        }

        const preparedTools = pendingTools.map((t) => {
          let parsedInput: Record<string, unknown> = {};
          let parseError: string | undefined;
          const trimmedInput = t.inputJson.trim();
          if (trimmedInput) {
            try {
              const rawParsed: unknown = JSON.parse(trimmedInput);
              if (typeof rawParsed === 'object' && rawParsed !== null && !Array.isArray(rawParsed)) {
                parsedInput = rawParsed as Record<string, unknown>;
              } else {
                parseError = `Tool input for "${t.name}" must be a JSON object`;
              }
            } catch {
              parseError = `Tool input for "${t.name}" was malformed JSON`;
            }
          }
          assistantContent.push({
            toolUse: {
              toolUseId: t.toolUseId,
              name: t.name,
              input: parsedInput as unknown as DocumentType,
            },
          } as unknown as ContentBlock);
          return { ...t, parsedInput, parseError };
        });

        messages.push({ role: 'assistant', content: assistantContent });

        const toolResultBlocks: ContentBlock[] = (await Promise.all(
          preparedTools.map(async (t) => {
            const { parsedInput, parseError } = t;
            onChunk({
              event: 'activity',
              data: {
                id: t.toolUseId,
                type: t.name === 'search_web' ? 'search' : 'tool',
                label: formatBedrockToolLabel(t.name, parsedInput, false),
                state: 'active',
              },
            });
            const t0 = Date.now();
            let resultValue: unknown = undefined;
            let isErr = false;
            if (parseError) {
              isErr = true;
              resultValue = { error: parseError };
            } else {
              try {
                resultValue = await dispatcher(t.name, parsedInput);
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
                resultValue = {
                  error: sanitizeToolErrorMessage(rawErrMsg),
                };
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
                id: t.toolUseId,
                type: t.name === 'search_web' ? 'search' : 'tool',
                label: formatBedrockToolLabel(t.name, parsedInput, true),
                state: isErr ? 'error' : 'done',
                durationSeconds,
              },
            });
            const jsonPayload: Record<string, unknown> =
              typeof resultValue === 'object' && resultValue !== null && !Array.isArray(resultValue)
                ? (resultValue as Record<string, unknown>)
                : { result: resultValue };
            return {
              toolResult: {
                toolUseId: t.toolUseId,
                content: [{ json: jsonPayload as unknown as DocumentType }],
                status: (isErr ? 'error' : 'success') as ToolResultStatus,
              },
            };
          })
        )) as unknown as ContentBlock[];

        const userTurnContent: ContentBlock[] = [...toolResultBlocks];
        // On the final tool-execution round, instruct the model to synthesize its final answer
        // on the next iteration instead of requesting further tools.
        if (iteration === MAX_TOOL_ITERATIONS - 2) {
          userTurnContent.push({ text: TOOL_BUDGET_REACHED_NUDGE });
        }

        messages.push({ role: 'user', content: userTurnContent });
        // Continue next iteration of tool loop
      } else if (stopReason === 'end_turn' || stopReason === 'stop_sequence') {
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
          messages.push({ role: 'assistant', content: [{ text: cleanedTurnText }] });
          messages.push({ role: 'user', content: [{ text: MISSING_CARDS_NUDGE }] });
          continue;
        }
        const finalText = sanitizeBedrockResponse(cleanedTurnText || fallbackIntermediateText);
        if (!finalText) {
          throw new MalformedAiResponseError('AI provider returned an empty response');
        }
        return {
          text: finalText,
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
        };
      } else if (stopReason === 'max_tokens') {
        throw new MalformedAiResponseError('Model response was truncated: maximum token allowance reached (max_tokens)');
      } else if (stopReason === 'content_filtered') {
        throw new MalformedAiResponseError('Model response was filtered by content policy (stopReason: "content_filtered")');
      } else if (!stopReason) {
        throw new MalformedAiResponseError('Model stream ended unexpectedly without a terminal message');
      } else {
        throw new MalformedAiResponseError(`Model stopped unexpectedly with reason: "${stopReason}"`);
      }
    }

    throw new Error(`Route Scout exceeded maximum tool iterations (${MAX_TOOL_ITERATIONS})`);
  }
}
