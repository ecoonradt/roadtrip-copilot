import type { AiModelOption } from '../types/ai';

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

/**
 * Groups AI models with an optional curated "Recommended" section first (ordered by
 * `recommendedRank`), followed by remaining models grouped alphabetically by provider
 * and sorted naturally by model name.
 */
export function groupModelsByProvider(models: readonly AiModelOption[]): ProviderModelGroup[] {
  const recommendedModels = models
    .filter((m) => m.recommended)
    .sort((a, b) => {
      const rankDiff =
        (a.recommendedRank ?? Number.MAX_SAFE_INTEGER) -
        (b.recommendedRank ?? Number.MAX_SAFE_INTEGER);
      if (rankDiff !== 0) return rankDiff;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
    });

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
