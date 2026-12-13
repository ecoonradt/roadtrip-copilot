import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  X,
  Search,
  Settings,
  RotateCcw,
  Check,
  Loader2,
  AlertCircle,
  Sparkles,
  Wrench,
  ChevronDown,
  ChevronRight,
  Receipt,
} from 'lucide-react';
import type { AiModelOption } from '../types/ai';
import { groupModelsByProvider } from '../utils/aiModels';

export type ModelSortOption = 'recommended' | 'price-asc' | 'price-desc' | 'name-asc';
export type ModelFilterTab = 'all' | 'enabled' | 'scout';

const INITIAL_VISIBLE_MODELS = 60;
const VISIBLE_MODELS_STEP = 60;
const APP_RECOMMENDATIONS_SECTION = 'App Recommendations';

export interface SettingsModalSavePayload {
  enabledModelIds: string[];
  scoutModelId: string;
  copywriterModelId: string;
}

export interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  models: AiModelOption[];
  enabledModelIds: string[];
  defaultEnabledModelIds?: string[];
  defaultScoutModelId?: string;
  defaultCopywriterModelId?: string;
  serverDefaultScoutModelId?: string;
  serverDefaultCopywriterModelId?: string;
  onSave: (payload: SettingsModalSavePayload) => Promise<void> | void;
  aiAvailable?: boolean;
  aiMessage?: string;
  isLoading?: boolean;
  loadError?: string | null;
  onRetryLoad?: () => void;
  onOpenSpendDetails?: () => void;
}

function isScoutEligibleModel(model: AiModelOption): boolean {
  return model.role === 'scout' || model.role === 'both';
}

function isCopywriterEligibleModel(model: AiModelOption): boolean {
  return model.role === 'copywriter' || model.role === 'both';
}

function resolveEligibleDefault(
  preferredId: string | undefined,
  serverFallbackId: string | undefined,
  eligibleModels: AiModelOption[]
): string {
  if (preferredId && eligibleModels.some((m) => m.id === preferredId)) {
    return preferredId;
  }
  if (serverFallbackId && eligibleModels.some((m) => m.id === serverFallbackId)) {
    return serverFallbackId;
  }
  return eligibleModels[0]?.id ?? '';
}

interface SectionBaselineState {
  enabledIds: Set<string>;
  scoutModelId: string;
  copywriterModelId: string;
}

function formatPriceUsd(value: number): string {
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

function formatContextLength(contextLength?: number): string | null {
  if (!contextLength || contextLength <= 0) return null;
  if (contextLength >= 1_000_000) {
    const millions = contextLength / 1_000_000;
    return `${millions % 1 === 0 ? millions.toFixed(0) : millions.toFixed(1)}M ctx`;
  }
  return `${Math.round(contextLength / 1000)}K ctx`;
}

function blendedPriceScore(model: AiModelOption): number | null {
  if (!model.pricing) return null;
  // Standard blended token heuristic (3:1 input:output ratio) for cost sorting
  return model.pricing.inputPerMillionUsd * 0.75 + model.pricing.outputPerMillionUsd * 0.25;
}

function compareModelsAlphabetically(a: AiModelOption, b: AiModelOption): number {
  const nameCmp = a.name.localeCompare(b.name, undefined, {
    sensitivity: 'base',
    numeric: true,
  });
  if (nameCmp !== 0) return nameCmp;
  return a.id.localeCompare(b.id, undefined, { sensitivity: 'base', numeric: true });
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  isOpen,
  onClose,
  models,
  enabledModelIds,
  defaultEnabledModelIds,
  defaultScoutModelId,
  defaultCopywriterModelId,
  serverDefaultScoutModelId,
  serverDefaultCopywriterModelId,
  onSave,
  aiAvailable = true,
  aiMessage,
  isLoading = false,
  loadError,
  onRetryLoad,
  onOpenSpendDetails,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [filterTab, setFilterTab] = useState<ModelFilterTab>('all');
  const [providerFilter, setProviderFilter] = useState<string>('all');
  const [sortBy, setSortBy] = useState<ModelSortOption>('recommended');
  const [groupByProvider, setGroupByProvider] = useState<boolean>(true);
  const [visibleCount, setVisibleCount] = useState<number>(INITIAL_VISIBLE_MODELS);
  const [draftEnabledIds, setDraftEnabledIds] = useState<Set<string>>(() => new Set(enabledModelIds));
  const [draftScoutModelId, setDraftScoutModelId] = useState<string>(() => defaultScoutModelId ?? '');
  const [draftCopywriterModelId, setDraftCopywriterModelId] = useState<string>(
    () => defaultCopywriterModelId ?? ''
  );
  const [sectionBaseline, setSectionBaseline] = useState<SectionBaselineState>(() => ({
    enabledIds: new Set(enabledModelIds),
    scoutModelId: defaultScoutModelId ?? '',
    copywriterModelId: defaultCopywriterModelId ?? '',
  }));
  const [manualSectionToggles, setManualSectionToggles] = useState<Record<string, boolean>>({});
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);
  const prevLoadingRef = useRef<boolean>(isLoading);
  const prevLoadErrorRef = useRef<string | null | undefined>(loadError);
  const hasUserEditedRef = useRef<boolean>(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<{ focus?: () => void } | null>(null);

  useEffect(() => {
    const hydrateDraftFromProps = () => {
      const enabledSet = new Set(enabledModelIds);
      const enabledModels = models.filter((m) => enabledSet.has(m.id));
      const nextScout = resolveEligibleDefault(
        defaultScoutModelId,
        serverDefaultScoutModelId,
        enabledModels.filter(isScoutEligibleModel)
      );
      const nextCopywriter = resolveEligibleDefault(
        defaultCopywriterModelId,
        serverDefaultCopywriterModelId,
        enabledModels.filter(isCopywriterEligibleModel)
      );
      setDraftEnabledIds(enabledSet);
      setDraftScoutModelId(nextScout);
      setDraftCopywriterModelId(nextCopywriter);
      setSectionBaseline({
        enabledIds: new Set(enabledSet),
        scoutModelId: nextScout,
        copywriterModelId: nextCopywriter,
      });
      setManualSectionToggles({});
    };

    if (isOpen && !wasOpenRef.current) {
      const active =
        typeof document !== 'undefined'
          ? (document.activeElement as { focus?: () => void } | null)
          : null;
      previousFocusRef.current = active && typeof active.focus === 'function' ? active : null;
      hasUserEditedRef.current = false;
      hydrateDraftFromProps();
      setSaveError(null);
      setIsSaving(false);
      setSearchQuery('');
      setFilterTab('all');
      setProviderFilter('all');
      setSortBy('recommended');
      setGroupByProvider(true);
      setVisibleCount(INITIAL_VISIBLE_MODELS);
      const focusTarget = searchInputRef.current ?? closeButtonRef.current;
      if (focusTarget && typeof focusTarget.focus === 'function') {
        focusTarget.focus();
      }
    } else if (
      isOpen &&
      !isLoading &&
      !loadError &&
      !hasUserEditedRef.current &&
      (prevLoadingRef.current || Boolean(prevLoadErrorRef.current))
    ) {
      hydrateDraftFromProps();
    } else if (!isOpen && wasOpenRef.current) {
      if (previousFocusRef.current && typeof previousFocusRef.current.focus === 'function') {
        previousFocusRef.current.focus();
      }
      previousFocusRef.current = null;
    }
    wasOpenRef.current = isOpen;
    prevLoadingRef.current = isLoading;
    prevLoadErrorRef.current = loadError;
  }, [
    isOpen,
    models,
    enabledModelIds,
    defaultScoutModelId,
    defaultCopywriterModelId,
    serverDefaultScoutModelId,
    serverDefaultCopywriterModelId,
    isLoading,
    loadError,
  ]);

  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isSaving) {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isSaving, onClose]);

  const providers = useMemo(() => {
    const unique = new Set<string>();
    for (const m of models) {
      if (m.provider?.trim()) unique.add(m.provider.trim());
    }
    return Array.from(unique).sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })
    );
  }, [models]);

  const scoutEligibleCount = useMemo(
    () => models.filter((m) => m.role === 'scout' || m.role === 'both').length,
    [models]
  );

  const filteredModels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return models.filter((m) => {
      if (filterTab === 'enabled' && !draftEnabledIds.has(m.id)) {
        return false;
      }
      if (filterTab === 'scout' && m.role !== 'scout' && m.role !== 'both') {
        return false;
      }
      if (providerFilter !== 'all' && m.provider !== providerFilter) {
        return false;
      }
      if (q) {
        const hay = `${m.name} ${m.provider} ${m.id} ${m.description}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [models, searchQuery, filterTab, providerFilter, draftEnabledIds]);

  const sortedModels = useMemo(() => {
    const list = [...filteredModels];
    if (sortBy === 'recommended') {
      list.sort((a, b) => {
        const aRec = a.recommended ? (a.recommendedRank ?? 999) : 10_000;
        const bRec = b.recommended ? (b.recommendedRank ?? 999) : 10_000;
        if (aRec !== bRec) return aRec - bRec;
        return compareModelsAlphabetically(a, b);
      });
    } else if (sortBy === 'price-asc' || sortBy === 'price-desc') {
      list.sort((a, b) => {
        const pa = blendedPriceScore(a);
        const pb = blendedPriceScore(b);
        if (pa === null && pb === null) {
          return compareModelsAlphabetically(a, b);
        }
        if (pa === null) return 1;
        if (pb === null) return -1;
        const diff = sortBy === 'price-asc' ? pa - pb : pb - pa;
        if (diff !== 0) return diff;
        return compareModelsAlphabetically(a, b);
      });
    } else {
      list.sort(compareModelsAlphabetically);
    }
    return list;
  }, [filteredModels, sortBy]);

  useEffect(() => {
    setVisibleCount(INITIAL_VISIBLE_MODELS);
  }, [searchQuery, filterTab, providerFilter, sortBy]);

  const visibleModels = useMemo(
    () => (groupByProvider ? sortedModels : sortedModels.slice(0, visibleCount)),
    [groupByProvider, sortedModels, visibleCount]
  );

  const groupedSections = useMemo(() => {
    if (!groupByProvider) {
      return [{ provider: 'Models', models: visibleModels, isRecommendations: false }];
    }
    const sections: Array<{ provider: string; models: AiModelOption[]; isRecommendations: boolean }> = [];
    const byProvider = new Map<string, AiModelOption[]>();
    const recommendedModels: AiModelOption[] = [];
    const includeRecommendations =
      sortBy === 'recommended' && searchQuery.trim() === '' && providerFilter === 'all';

    for (const m of sortedModels) {
      if (includeRecommendations && m.recommended) {
        recommendedModels.push(m);
      }
      const prov = m.provider?.trim() || 'Other';
      const arr = byProvider.get(prov) ?? [];
      arr.push(m);
      byProvider.set(prov, arr);
    }

    if (recommendedModels.length > 0) {
      sections.push({
        provider: APP_RECOMMENDATIONS_SECTION,
        models: recommendedModels,
        isRecommendations: true,
      });
    }
    const sortedProviders = Array.from(byProvider.entries())
      .sort(([a], [b]) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }))
      .map(([provider, groupModels]) => ({
        provider,
        // Keep App Recommendations ranked, while each provider section stays alphabetical
        // so -latest aliases appear alongside their model family instead of floating to the top.
        models:
          sortBy === 'recommended'
            ? [...groupModels].sort(compareModelsAlphabetically)
            : groupModels,
        isRecommendations: false,
      }));
    sections.push(...sortedProviders);
    return sections;
  }, [groupByProvider, sortBy, searchQuery, providerFilter, sortedModels, visibleModels]);

  const enabledModels = useMemo(
    () => models.filter((m) => draftEnabledIds.has(m.id)),
    [models, draftEnabledIds]
  );
  const enabledScoutModels = useMemo(
    () => enabledModels.filter(isScoutEligibleModel),
    [enabledModels]
  );
  const enabledCopywriterModels = useMemo(
    () => enabledModels.filter(isCopywriterEligibleModel),
    [enabledModels]
  );
  const effectiveDraftScoutModelId = useMemo(
    () => resolveEligibleDefault(draftScoutModelId, serverDefaultScoutModelId, enabledScoutModels),
    [draftScoutModelId, serverDefaultScoutModelId, enabledScoutModels]
  );
  const effectiveDraftCopywriterModelId = useMemo(
    () =>
      resolveEligibleDefault(
        draftCopywriterModelId,
        serverDefaultCopywriterModelId,
        enabledCopywriterModels
      ),
    [draftCopywriterModelId, serverDefaultCopywriterModelId, enabledCopywriterModels]
  );

  const enabledSummary = useMemo(() => {
    const hasScout = enabledScoutModels.length > 0;
    const hasCopywriter = enabledCopywriterModels.length > 0;
    return {
      count: enabledModels.length,
      hasScout,
      hasCopywriter,
      isValid: enabledModels.length > 0 && hasScout && hasCopywriter,
    };
  }, [enabledModels.length, enabledScoutModels.length, enabledCopywriterModels.length]);

  const forceExpandSections =
    searchQuery.trim().length > 0 || providerFilter !== 'all' || filterTab === 'enabled';

  const toggleSection = (provider: string, currentlyExpanded: boolean) => {
    setManualSectionToggles((prev) => ({
      ...prev,
      [provider]: !currentlyExpanded,
    }));
  };

  const handleSortChange = (nextSort: ModelSortOption) => {
    setSortBy(nextSort);
    if (nextSort === 'price-asc' || nextSort === 'price-desc') {
      setGroupByProvider(false);
    } else {
      setGroupByProvider(true);
    }
  };

  const toggleModel = (modelId: string) => {
    if (isLoading || isSaving) return;
    hasUserEditedRef.current = true;
    setSaveError(null);
    const next = new Set(draftEnabledIds);
    if (next.has(modelId)) {
      next.delete(modelId);
    } else {
      next.add(modelId);
    }
    const nextEnabledModels = models.filter((m) => next.has(m.id));
    setDraftEnabledIds(next);
    setDraftScoutModelId((prev) =>
      resolveEligibleDefault(prev, serverDefaultScoutModelId, nextEnabledModels.filter(isScoutEligibleModel))
    );
    setDraftCopywriterModelId((prev) =>
      resolveEligibleDefault(
        prev,
        serverDefaultCopywriterModelId,
        nextEnabledModels.filter(isCopywriterEligibleModel)
      )
    );
  };

  const handleResetDefaults = () => {
    if (isLoading || isSaving) return;
    hasUserEditedRef.current = true;
    setSaveError(null);
    const fallbackIds =
      defaultEnabledModelIds && defaultEnabledModelIds.length > 0
        ? defaultEnabledModelIds
        : models.slice(0, 12).map((m) => m.id);
    const nextSet = new Set(fallbackIds);
    const fallbackModels = models.filter((m) => nextSet.has(m.id));
    const nextScout = resolveEligibleDefault(
      serverDefaultScoutModelId,
      undefined,
      fallbackModels.filter(isScoutEligibleModel)
    );
    const nextCopywriter = resolveEligibleDefault(
      serverDefaultCopywriterModelId,
      undefined,
      fallbackModels.filter(isCopywriterEligibleModel)
    );
    setDraftEnabledIds(nextSet);
    setDraftScoutModelId(nextScout);
    setDraftCopywriterModelId(nextCopywriter);
    setSectionBaseline({
      enabledIds: new Set(nextSet),
      scoutModelId: nextScout,
      copywriterModelId: nextCopywriter,
    });
    setManualSectionToggles({});
  };

  const handleSave = async () => {
    if (!enabledSummary.isValid || isSaving || isLoading) return;
    setIsSaving(true);
    setSaveError(null);
    try {
      const orderedIds = models
        .filter((m) => draftEnabledIds.has(m.id))
        .map((m) => m.id);
      await onSave({
        enabledModelIds: orderedIds,
        scoutModelId: effectiveDraftScoutModelId,
        copywriterModelId: effectiveDraftCopywriterModelId,
      });
      onClose();
    } catch (err: unknown) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save settings');
    } finally {
      setIsSaving(false);
    }
  };

  if (!isOpen) return null;

  const modalContent = (
    <div
      className="fixed inset-0 z-[2200] flex items-center justify-center bg-slate-950/85 p-3 sm:p-4"
      onClick={() => {
        if (!isSaving) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        className="w-full max-w-3xl max-h-[86vh] flex flex-col bg-slate-900 border border-slate-700/80 rounded-2xl shadow-2xl overflow-hidden text-slate-100"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-sky-500/15 border border-sky-500/30 flex items-center justify-center">
              <Settings className="w-4 h-4 text-sky-400" />
            </div>
            <div>
              <h2 className="text-base font-bold text-white leading-tight">Settings</h2>
              <p className="text-xs text-slate-400">
                Choose your default models and which models appear in Route Scout and alert copywriting pickers.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {onOpenSpendDetails && (
              <button
                type="button"
                aria-label="Usage & Spend"
                onClick={onOpenSpendDetails}
                disabled={isSaving}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 border border-slate-700 transition-colors cursor-pointer disabled:opacity-50"
              >
                <Receipt className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
                <span>Usage &amp; Spend</span>
              </button>
            )}
            <button
              ref={closeButtonRef}
              type="button"
              aria-label="Close settings"
              onClick={onClose}
              disabled={isSaving}
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Default Models Strip */}
        {aiAvailable && models.length > 0 && (
          <div className="px-5 py-3 bg-slate-900/95 border-b border-slate-800 grid grid-cols-1 sm:grid-cols-2 gap-2.5 shrink-0">
            <div className="space-y-1">
              <label
                htmlFor="settings-default-scout-model"
                className="block text-[11px] font-semibold text-slate-300"
              >
                Default Route Scout Model
              </label>
              <select
                id="settings-default-scout-model"
                aria-label="Default Route Scout Model"
                value={effectiveDraftScoutModelId}
                onChange={(e) => {
                  hasUserEditedRef.current = true;
                  setSaveError(null);
                  setDraftScoutModelId(e.target.value);
                }}
                disabled={isLoading || isSaving || Boolean(loadError) || enabledScoutModels.length === 0}
                className="w-full bg-slate-800 border border-slate-700 rounded-xl px-2.5 py-1.5 text-xs text-cyan-300 focus:outline-none focus:border-sky-500 cursor-pointer disabled:opacity-50"
              >
                {enabledScoutModels.length === 0 ? (
                  <option value="" className="bg-slate-900 text-slate-400">
                    Enable at least one Scout model below
                  </option>
                ) : (
                  groupModelsByProvider(enabledScoutModels).map((group) => (
                    <optgroup key={group.provider} label={group.provider} className="bg-slate-900 text-slate-400">
                      {group.models.map((m) => (
                        <option key={m.id} value={m.id} className="bg-slate-900 text-slate-100">
                          {m.recommendedBadge ? `${m.name} — ${m.recommendedBadge}` : m.name}
                        </option>
                      ))}
                    </optgroup>
                  ))
                )}
              </select>
            </div>

            <div className="space-y-1">
              <label
                htmlFor="settings-default-copywriter-model"
                className="block text-[11px] font-semibold text-slate-300"
              >
                Default Alerts &amp; Titles Model
              </label>
              <select
                id="settings-default-copywriter-model"
                aria-label="Default Alerts & Titles Model"
                value={effectiveDraftCopywriterModelId}
                onChange={(e) => {
                  hasUserEditedRef.current = true;
                  setSaveError(null);
                  setDraftCopywriterModelId(e.target.value);
                }}
                disabled={isLoading || isSaving || Boolean(loadError) || enabledCopywriterModels.length === 0}
                className="w-full bg-slate-800 border border-slate-700 rounded-xl px-2.5 py-1.5 text-xs text-amber-300 focus:outline-none focus:border-sky-500 cursor-pointer disabled:opacity-50"
              >
                {enabledCopywriterModels.length === 0 ? (
                  <option value="" className="bg-slate-900 text-slate-400">
                    Enable at least one Copywriter model below
                  </option>
                ) : (
                  groupModelsByProvider(enabledCopywriterModels).map((group) => (
                    <optgroup key={group.provider} label={group.provider} className="bg-slate-900 text-slate-400">
                      {group.models.map((m) => (
                        <option key={m.id} value={m.id} className="bg-slate-900 text-slate-100">
                          {m.recommendedBadge ? `${m.name} — ${m.recommendedBadge}` : m.name}
                        </option>
                      ))}
                    </optgroup>
                  ))
                )}
              </select>
              <p className="text-[10px] text-slate-400">
                Used by AI Alerts, Day Titles, and Stop Details by default
              </p>
            </div>
          </div>
        )}

        {/* Controls Bar */}
        <div className="px-5 py-3 bg-slate-900/70 border-b border-slate-800 space-y-2.5 shrink-0">
          <div className="flex flex-col sm:flex-row gap-2">
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                ref={searchInputRef}
                type="text"
                aria-label="Search models"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search by model name, provider, or ID..."
                className="w-full bg-slate-800 border border-slate-700 rounded-xl pl-8 pr-8 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-sky-500"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <select
                aria-label="Filter by provider"
                value={providerFilter}
                onChange={(e) => setProviderFilter(e.target.value)}
                className="bg-slate-800 border border-slate-700 rounded-xl px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-sky-500 cursor-pointer"
              >
                <option value="all">All Providers ({providers.length})</option>
                {providers.map((provider) => (
                  <option key={provider} value={provider}>
                    {provider}
                  </option>
                ))}
              </select>

              <select
                aria-label="Sort models"
                value={sortBy}
                onChange={(e) => handleSortChange(e.target.value as ModelSortOption)}
                className="bg-slate-800 border border-slate-700 rounded-xl px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-sky-500 cursor-pointer"
              >
                <option value="recommended">Sort: Recommended</option>
                <option value="price-asc">Price: Low to High</option>
                <option value="price-desc">Price: High to Low</option>
                <option value="name-asc">Name: A to Z</option>
              </select>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1 bg-slate-800/80 p-0.5 rounded-xl text-xs">
              <button
                type="button"
                onClick={() => setFilterTab('all')}
                className={`px-2.5 py-1 rounded-lg transition-colors cursor-pointer ${
                  filterTab === 'all'
                    ? 'bg-sky-600 text-white font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                All ({models.length})
              </button>
              <button
                type="button"
                onClick={() => setFilterTab('enabled')}
                className={`px-2.5 py-1 rounded-lg transition-colors cursor-pointer ${
                  filterTab === 'enabled'
                    ? 'bg-sky-600 text-white font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Enabled ({enabledSummary.count})
              </button>
              <button
                type="button"
                onClick={() => setFilterTab('scout')}
                className={`px-2.5 py-1 rounded-lg transition-colors cursor-pointer ${
                  filterTab === 'scout'
                    ? 'bg-sky-600 text-white font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Route Scout ({scoutEligibleCount})
              </button>
            </div>

            <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                aria-label="Group by provider"
                checked={groupByProvider}
                onChange={(e) => setGroupByProvider(e.target.checked)}
                className="rounded border-slate-600 bg-slate-800 text-sky-500 focus:ring-sky-500"
              />
              <span>Group by provider</span>
            </label>
          </div>
        </div>

        {/* Model List */}
        <div className="flex-1 overflow-y-auto px-5 py-3 space-y-4">
          {!aiAvailable || models.length === 0 ? (
            <div className="p-4 rounded-xl bg-slate-800/70 border border-slate-700 text-xs text-slate-300 flex items-start gap-2.5">
              <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold text-white">Model catalog unavailable</p>
                <p className="text-slate-400 mt-1">
                  {aiMessage || 'No AI models were returned by the backend.'}
                </p>
              </div>
            </div>
          ) : sortedModels.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-400">
              No models match the current search or filters.
            </div>
          ) : (
            groupedSections.map((section) => {
              const sectionEnabledCount = section.models.reduce(
                (acc, m) => (draftEnabledIds.has(m.id) ? acc + 1 : acc),
                0
              );
              const hasBaselineSelection = section.models.some(
                (m) =>
                  sectionBaseline.enabledIds.has(m.id) ||
                  m.id === sectionBaseline.scoutModelId ||
                  m.id === sectionBaseline.copywriterModelId
              );
              const isExpanded =
                !groupByProvider ||
                forceExpandSections ||
                (manualSectionToggles[section.provider] ?? hasBaselineSelection);

              return (
                <section
                  key={section.provider}
                  aria-label={section.provider}
                  className={`rounded-xl border overflow-hidden ${
                    section.isRecommendations
                      ? 'border-amber-500/25 bg-slate-900/70'
                      : 'border-slate-800 bg-slate-900/60'
                  }`}
                >
                  {groupByProvider && (
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      onClick={() => toggleSection(section.provider, isExpanded)}
                      className={`w-full flex items-center justify-between px-3.5 py-2.5 bg-slate-800/70 hover:bg-slate-800/95 transition-colors cursor-pointer text-left ${
                        isExpanded ? 'border-b border-slate-800' : ''
                      }`}
                    >
                      <span className="text-[11px] font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5 min-w-0">
                        {isExpanded ? (
                          <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                        )}
                        {section.isRecommendations && (
                          <Sparkles className="w-3 h-3 text-amber-400 shrink-0" />
                        )}
                        <span>{section.provider}</span>
                        {section.isRecommendations && (
                          <span className="text-[10px] font-normal normal-case tracking-normal text-slate-400 ml-1">
                            Curated picks
                          </span>
                        )}
                      </span>
                      <span className="flex items-center gap-2 text-[11px] text-slate-400 shrink-0">
                        {sectionEnabledCount > 0 && (
                          <span className="px-1.5 py-0.5 rounded bg-sky-500/15 text-[10px] font-medium text-sky-300 border border-sky-500/30">
                            {sectionEnabledCount} enabled
                          </span>
                        )}
                        <span className="text-slate-500 font-mono">{section.models.length}</span>
                      </span>
                    </button>
                  )}

                  {isExpanded && (
                    <div className="divide-y divide-slate-800/80">
                      {section.models.map((model) => {
                        const checked = draftEnabledIds.has(model.id);
                        const ctxLabel = formatContextLength(model.contextLength);
                        const isScoutCapable = model.role === 'scout' || model.role === 'both';
                        const isDefaultScout = model.id === effectiveDraftScoutModelId;
                        const isDefaultCopywriter = model.id === effectiveDraftCopywriterModelId;
                        const showProviderPill = !groupByProvider || section.isRecommendations;

                        return (
                          <label
                            key={`${section.provider}:${model.id}`}
                            className={`flex items-start gap-3 px-3.5 py-2.5 transition-colors cursor-pointer ${
                              checked
                                ? 'bg-sky-950/35 hover:bg-sky-950/50'
                                : 'hover:bg-slate-800/45'
                            }`}
                          >
                            <input
                              type="checkbox"
                              aria-label={`Enable ${model.name}`}
                              checked={checked}
                              onChange={() => toggleModel(model.id)}
                              disabled={isLoading || isSaving}
                              className="mt-0.5 rounded border-slate-600 bg-slate-800 text-sky-500 focus:ring-sky-500 cursor-pointer disabled:opacity-50"
                            />
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                                  <span className="text-xs font-semibold text-white">
                                    {model.name}
                                  </span>
                                  {showProviderPill && (
                                    <span className="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] text-slate-300 border border-slate-700/70">
                                      {model.provider}
                                    </span>
                                  )}
                                  {model.recommendedBadge && (
                                    <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-[10px] font-medium text-amber-300 border border-amber-500/30">
                                      {model.recommendedBadge}
                                    </span>
                                  )}
                                  {isDefaultScout && (
                                    <span className="px-1.5 py-0.5 rounded bg-cyan-500/15 text-[10px] font-medium text-cyan-300 border border-cyan-500/30">
                                      Default Scout
                                    </span>
                                  )}
                                  {isDefaultCopywriter && (
                                    <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-[10px] font-medium text-amber-300 border border-amber-500/30">
                                      Default Alerts
                                    </span>
                                  )}
                                </div>

                                <div className="flex items-center gap-2 text-[11px] shrink-0">
                                  <span
                                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] ${
                                      isScoutCapable
                                        ? 'bg-cyan-500/10 text-cyan-300 border border-cyan-500/20'
                                        : 'bg-slate-800 text-slate-400 border border-slate-700/60'
                                    }`}
                                  >
                                    {isScoutCapable && <Wrench className="w-2.5 h-2.5" />}
                                    {model.role === 'scout'
                                      ? 'Scout only'
                                      : isScoutCapable
                                      ? 'Scout & Copywriter'
                                      : 'Copywriter only'}
                                  </span>
                                  {ctxLabel && (
                                    <span className="text-slate-400 font-mono text-[10px]">
                                      {ctxLabel}
                                    </span>
                                  )}
                                  <span className="font-mono text-emerald-300 text-[11px]">
                                    {formatModelPriceSummary(model)}
                                  </span>
                                </div>
                              </div>

                              <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-slate-400">
                                <span className="truncate">
                                  {model.description || model.id}
                                </span>
                                <span className="font-mono text-[10px] text-slate-500 shrink-0 hidden sm:inline">
                                  {model.id}
                                </span>
                              </div>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </section>
              );
            })
          )}
          {!groupByProvider && sortedModels.length > visibleCount && (
            <div className="pt-2 pb-1 flex items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => setVisibleCount((prev) => prev + VISIBLE_MODELS_STEP)}
                className="px-3 py-1.5 rounded-xl text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 cursor-pointer"
              >
                Show more ({sortedModels.length - visibleCount} remaining)
              </button>
              <button
                type="button"
                onClick={() => setVisibleCount(sortedModels.length)}
                className="px-3 py-1.5 rounded-xl text-xs font-medium bg-slate-800/60 hover:bg-slate-700 text-slate-300 border border-slate-700/70 cursor-pointer"
              >
                Show all ({sortedModels.length})
              </button>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 bg-slate-900 border-t border-slate-800 space-y-2.5 shrink-0">
          {isLoading && (
            <div
              role="status"
              className="flex items-center gap-2 px-3 py-2 rounded-xl bg-slate-800/80 border border-slate-700 text-xs text-slate-300"
            >
              <Loader2 className="w-4 h-4 text-sky-400 animate-spin shrink-0" />
              <span>Loading your saved model settings...</span>
            </div>
          )}

          {loadError && (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-amber-950/60 border border-amber-700/60 text-xs text-amber-200"
            >
              <div className="flex items-center gap-2 min-w-0">
                <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
                <span>
                  Could not load your saved settings ({loadError}). Saving is paused so your saved list is not overwritten.
                </span>
              </div>
              {onRetryLoad && (
                <button
                  type="button"
                  onClick={onRetryLoad}
                  className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-100 font-medium shrink-0 cursor-pointer"
                >
                  Retry
                </button>
              )}
            </div>
          )}

          {!enabledSummary.isValid && models.length > 0 && (
            <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-amber-950/60 border border-amber-700/60 text-xs text-amber-200">
              <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
              <span>
                Select at least one Route Scout model (tool-capable) and one Copywriter model to save.
              </span>
            </div>
          )}

          {saveError && (
            <div
              role="alert"
              className="flex items-center gap-2 px-3 py-2 rounded-xl bg-rose-950/70 border border-rose-700/60 text-xs text-rose-200"
            >
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
              <span>{saveError}</span>
            </div>
          )}

          <div className="flex items-center justify-between gap-3 flex-wrap">
            <button
              type="button"
              onClick={handleResetDefaults}
              disabled={isSaving || isLoading || models.length === 0 || Boolean(loadError)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 border border-slate-700 cursor-pointer disabled:opacity-50"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Reset to defaults
            </button>

            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-400 mr-1">
                {enabledSummary.count} enabled
              </span>
              <button
                type="button"
                onClick={onClose}
                disabled={isSaving}
                className="px-3.5 py-1.5 rounded-xl text-xs font-medium text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 border border-slate-700 cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={!enabledSummary.isValid || isSaving || isLoading || models.length === 0 || Boolean(loadError)}
                className="flex items-center gap-1.5 px-4 py-1.5 rounded-xl text-xs font-semibold bg-sky-600 hover:bg-sky-500 text-white shadow-sm cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isSaving ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    Saving...
                  </>
                ) : (
                  <>
                    <Check className="w-3.5 h-3.5" />
                    Save changes
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined' && document.body && typeof document.createElement === 'function') {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
};
