import type { AiModelOption } from '../types/ai';

export function formatPriceUsd(value: number): string {
  if (value === 0) return '$0';
  if (value >= 0.01) return `$${value.toFixed(2)}`;
  if (value < 0.001) return '<$0.001';
  return `$${value.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')}`;
}

export function formatModelPriceSummary(model: AiModelOption): string {
  if (!model.pricing) return 'Price n/a';
  const { inputPerMillionUsd, outputPerMillionUsd } = model.pricing;
  if (inputPerMillionUsd === 0 && outputPerMillionUsd === 0) {
    return 'Free';
  }
  return `${formatPriceUsd(inputPerMillionUsd)} / ${formatPriceUsd(outputPerMillionUsd)} per 1M`;
}

export function formatContextLength(contextLength?: number): string | null {
  if (!contextLength || contextLength <= 0) return null;
  if (contextLength >= 1_000_000) {
    const millions = contextLength / 1_000_000;
    return `${millions % 1 === 0 ? millions.toFixed(0) : millions.toFixed(1)}M ctx`;
  }
  return `${Math.round(contextLength / 1000)}K ctx`;
}

export interface ProviderModelGroup {
  provider: string;
  models: AiModelOption[];
}

function normalizeSortName(name: string, provider: string): string {
  let cleaned = name.trim();
  const trimmedProvider = provider.trim();
  if (trimmedProvider) {
    const escapedProvider = trimmedProvider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cleaned = cleaned.replace(new RegExp(`^${escapedProvider}(?::|\\s)+`, 'i'), '');
    const firstWord = trimmedProvider.split(/\s+/)[0];
    if (firstWord && firstWord.length >= 3) {
      const escapedFirst = firstWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      cleaned = cleaned.replace(new RegExp(`^${escapedFirst}(?::|\\s)+`, 'i'), '');
    }
  }
  return cleaned.trim() || name.trim();
}

export interface GroupModelsOptions {
  /** Whether to place `recommended` models in a leading `"Recommended"` group (default `true`). */
  includeRecommended?: boolean;
}

/**
 * Groups AI models alphabetically by provider (and naturally by model name), optionally
 * placing curated `recommended` picks in a leading `"Recommended"` section first.
 */
export function groupModelsByProvider(
  models: readonly AiModelOption[],
  options: GroupModelsOptions = {}
): ProviderModelGroup[] {
  const includeRecommended = options.includeRecommended ?? true;
  const recommendedModels = includeRecommended
    ? models
        .filter((m) => m.recommended)
        .sort((a, b) => {
          const rankDiff =
            (a.recommendedRank ?? Number.MAX_SAFE_INTEGER) -
            (b.recommendedRank ?? Number.MAX_SAFE_INTEGER);
          if (rankDiff !== 0) return rankDiff;
          return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
        })
    : [];

  const recommendedIds = new Set(recommendedModels.map((m) => m.id));
  const byProvider = new Map<string, AiModelOption[]>();
  for (const model of models) {
    if (recommendedIds.has(model.id)) continue;
    const provider = model.provider?.trim() || 'Other';
    let list = byProvider.get(provider);
    if (!list) {
      list = [];
      byProvider.set(provider, list);
    }
    list.push(model);
  }

  const providerGroups: ProviderModelGroup[] = Array.from(byProvider.entries())
    .sort(([a], [b]) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }))
    .map(([provider, groupModels]) => ({
      provider,
      models: [...groupModels].sort((a, b) => {
        const nameCmp = normalizeSortName(a.name, provider).localeCompare(
          normalizeSortName(b.name, provider),
          undefined,
          { sensitivity: 'base', numeric: true }
        );
        if (nameCmp !== 0) return nameCmp;

        return a.id.localeCompare(b.id, undefined, { sensitivity: 'base', numeric: true });
      }),
    }));

  if (recommendedModels.length > 0) {
    return [{ provider: 'Recommended', models: recommendedModels }, ...providerGroups];
  }
  return providerGroups;
}
