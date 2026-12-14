import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  X,
  RefreshCw,
  Receipt,
  AlertCircle,
  Loader2,
  Sparkles,
  Clock,
  Layers,
  Cpu,
} from 'lucide-react';
import type { AiModelOption } from '../types/ai';
import type { SpendOperation, UserSpendResponse } from '../types/spend';
import {
  applyRecoveryFactorNanos,
  formatCount,
  formatLocalTimestamp,
  formatRecoveryBufferPercent,
  formatSpendOperationLabel,
  formatSpendUsdFromNanos,
  formatTurnStatusLabel,
  formatUtcDayLabel,
  formatUtcMonthLabel,
  resolveModelDisplayName,
} from '../utils/spendFormat';

export interface SpendDetailsModalProps {
  isOpen: boolean;
  onClose: () => void;
  spend: UserSpendResponse | null;
  models: AiModelOption[];
  isLoading?: boolean;
  loadError?: string | null;
  onRefresh?: () => void;
}

type SpendTab = 'overview' | 'models' | 'activity';
type HistoryView = 'monthly' | 'daily';

const INITIAL_RECENT_TURNS = 25;
const RECENT_TURNS_STEP = 25;
const DAILY_HISTORY_LIMIT = 14;

export const SpendDetailsModal: React.FC<SpendDetailsModalProps> = ({
  isOpen,
  onClose,
  spend,
  models,
  isLoading = false,
  loadError = null,
  onRefresh,
}) => {
  const [activeTab, setActiveTab] = useState<SpendTab>('overview');
  const [historyView, setHistoryView] = useState<HistoryView>('monthly');
  const [visibleTurns, setVisibleTurns] = useState<number>(INITIAL_RECENT_TURNS);

  const tabIdPrefix = useId();
  const wasOpenRef = useRef(false);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<{ focus?: () => void } | null>(null);

  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      const active =
        typeof document !== 'undefined'
          ? (document.activeElement as { focus?: () => void } | null)
          : null;
      previousFocusRef.current = active && typeof active.focus === 'function' ? active : null;
      setActiveTab('overview');
      setHistoryView('monthly');
      setVisibleTurns(INITIAL_RECENT_TURNS);
      if (closeButtonRef.current && typeof closeButtonRef.current.focus === 'function') {
        closeButtonRef.current.focus();
      }
    } else if (!isOpen && wasOpenRef.current) {
      if (previousFocusRef.current && typeof previousFocusRef.current.focus === 'function') {
        previousFocusRef.current.focus();
      }
      previousFocusRef.current = null;
    }
    wasOpenRef.current = isOpen;
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  const currentUtcIso = new Date().toISOString();
  const currentUtcMonth = currentUtcIso.slice(0, 7);
  const currentUtcDay = currentUtcIso.slice(0, 10);

  const recoveryFactor = spend?.billing.recoveryFactor;
  const bufferPercent = useMemo(
    () => (recoveryFactor ? formatRecoveryBufferPercent(recoveryFactor) : null),
    [recoveryFactor]
  );

  const monthSummary = useMemo(() => {
    if (!spend || !recoveryFactor) return { nanos: 0, turns: 0 };
    const bucket = spend.byMonth[currentUtcMonth];
    if (!bucket) return { nanos: 0, turns: 0 };
    return {
      nanos: applyRecoveryFactorNanos(bucket.totalCostNanos, recoveryFactor),
      turns: bucket.turns,
    };
  }, [spend, recoveryFactor, currentUtcMonth]);

  const daySummary = useMemo(() => {
    if (!spend || !recoveryFactor) return { nanos: 0, turns: 0 };
    const bucket = spend.byDay[currentUtcDay];
    if (!bucket) return { nanos: 0, turns: 0 };
    return {
      nanos: applyRecoveryFactorNanos(bucket.totalCostNanos, recoveryFactor),
      turns: bucket.turns,
    };
  }, [spend, recoveryFactor, currentUtcDay]);

  const operationRows = useMemo(() => {
    if (!spend || !recoveryFactor) return [];
    return Object.entries(spend.byOperation)
      .filter((entry): entry is [SpendOperation, NonNullable<(typeof entry)[1]>] => Boolean(entry[1]))
      .map(([op, bucket]) => ({
        key: op,
        label: formatSpendOperationLabel(op),
        turns: bucket.turns,
        aiCalls: bucket.aiCalls,
        bufferedNanos: applyRecoveryFactorNanos(bucket.totalCostNanos, recoveryFactor),
      }))
      .sort((a, b) => b.bufferedNanos - a.bufferedNanos || b.turns - a.turns);
  }, [spend, recoveryFactor]);

  const monthlyRows = useMemo(() => {
    if (!spend || !recoveryFactor) return [];
    return Object.entries(spend.byMonth)
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([monthKey, bucket]) => ({
        key: monthKey,
        label: formatUtcMonthLabel(monthKey),
        turns: bucket.turns,
        bufferedNanos: applyRecoveryFactorNanos(bucket.totalCostNanos, recoveryFactor),
      }));
  }, [spend, recoveryFactor]);

  const dailyRows = useMemo(() => {
    if (!spend || !recoveryFactor) return [];
    return Object.entries(spend.byDay)
      .sort(([a], [b]) => b.localeCompare(a))
      .slice(0, DAILY_HISTORY_LIMIT)
      .map(([dayKey, bucket]) => ({
        key: dayKey,
        label: formatUtcDayLabel(dayKey),
        turns: bucket.turns,
        bufferedNanos: applyRecoveryFactorNanos(bucket.totalCostNanos, recoveryFactor),
      }));
  }, [spend, recoveryFactor]);

  const modelRows = useMemo(() => {
    if (!spend || !recoveryFactor) return [];
    return Object.entries(spend.byModel)
      .map(([modelKey, bucket]) => ({
        key: modelKey,
        name: resolveModelDisplayName(modelKey, models),
        aiCalls: bucket.aiCalls,
        inputTokens: bucket.inputTokens,
        outputTokens: bucket.outputTokens,
        cachedTokens: bucket.cacheReadInputTokens + bucket.cacheWriteInputTokens,
        bufferedNanos: applyRecoveryFactorNanos(bucket.totalCostNanos, recoveryFactor),
      }))
      .sort((a, b) => b.bufferedNanos - a.bufferedNanos || b.aiCalls - a.aiCalls);
  }, [spend, recoveryFactor, models]);

  if (!isOpen) return null;

  const billedTotalNanos = spend?.billing.billedTotalCostNanos ?? 0;
  const activeHistoryRows = historyView === 'monthly' ? monthlyRows : dailyRows;
  const maxHistoryNanos = activeHistoryRows.reduce(
    (max, row) => Math.max(max, row.bufferedNanos),
    0
  );
  const shownTurns = spend ? spend.recentTurns.slice(0, visibleTurns) : [];
  const hasMoreTurns = Boolean(spend && spend.recentTurns.length > visibleTurns);

  const pillars = spend
    ? [
        {
          id: 'ai',
          label: 'AI Models',
          detail: `${formatCount(spend.totals.aiCalls)} ${
            spend.totals.aiCalls === 1 ? 'call' : 'calls'
          } · ${formatCount(spend.totals.inputTokens + spend.totals.outputTokens)} tokens`,
          nanos: spend.totals.aiCostNanos,
          barClass: 'bg-sky-500',
        },
        {
          id: 'tools',
          label: 'Places & Web Search',
          detail: `${formatCount(spend.totals.googlePlacesCalls)} Places · ${formatCount(
            spend.totals.braveSearchCalls
          )} Web searches`,
          nanos: spend.totals.toolCostNanos,
          barClass: 'bg-teal-400',
        },
        {
          id: 'infra',
          label: 'Cloud Infrastructure',
          detail: 'Serverless compute, storage, and content delivery (AWS)',
          nanos: spend.totals.infraCostNanos,
          barClass: 'bg-indigo-400',
        },
        {
          id: 'buffer',
          label:
            bufferPercent && bufferPercent !== '0%'
              ? `Fee & Overhead Buffer (+${bufferPercent})`
              : 'Fee & Overhead Buffer',
          detail: 'Covers provider top-up fees, payment processing, and platform overhead',
          nanos: spend.billing.bufferCostNanos,
          barClass: 'bg-amber-400',
        },
      ]
    : [];

  const modalContent = (
    <div
      className="fixed inset-0 z-[2200] flex items-center justify-center bg-slate-950/85 p-3 sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Usage & Spend"
        className="w-full max-w-3xl max-h-[86vh] flex flex-col bg-slate-900 border border-slate-700/80 rounded-2xl shadow-2xl overflow-hidden text-slate-100"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-sky-500/15 border border-sky-500/30 flex items-center justify-center shrink-0">
              <Receipt className="w-4 h-4 text-sky-400" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-bold text-white leading-tight">Usage &amp; Spend</h2>
              <p className="text-xs text-slate-400 truncate">
                {spend
                  ? `${spend.userEmail} · ${
                      spend.updatedAt
                        ? `Updated ${formatLocalTimestamp(spend.updatedAt)}`
                        : 'No recorded activity yet'
                    }`
                  : 'Account usage and cost summary'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {onRefresh && (
              <button
                type="button"
                aria-label="Refresh usage and spend"
                title="Refresh"
                onClick={onRefresh}
                disabled={isLoading}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 border border-slate-700 transition-colors cursor-pointer disabled:opacity-50"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin text-sky-400' : ''}`}
                  aria-hidden="true"
                />
                <span>Refresh</span>
              </button>
            )}
            <button
              ref={closeButtonRef}
              type="button"
              aria-label="Close usage and spend"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {loadError && (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-rose-950/60 border border-rose-700/60 text-xs text-rose-200"
            >
              <div className="flex items-center gap-2 min-w-0">
                <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" aria-hidden="true" />
                <span>Could not load your usage and spend ({loadError}).</span>
              </div>
              {onRefresh && (
                <button
                  type="button"
                  onClick={onRefresh}
                  disabled={isLoading}
                  className="px-2.5 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-100 font-medium shrink-0 cursor-pointer disabled:opacity-50"
                >
                  Retry
                </button>
              )}
            </div>
          )}

          {isLoading && !spend ? (
            <div
              role="status"
              className="py-10 flex items-center justify-center gap-2 text-xs text-slate-300"
            >
              <Loader2 className="w-4 h-4 text-sky-400 animate-spin" aria-hidden="true" />
              <span>Loading your usage and spend...</span>
            </div>
          ) : spend ? (
            <>
              {/* KPI Summary Strip */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div className="p-3.5 rounded-xl bg-sky-950/30 border border-sky-500/40 space-y-1">
                  <div className="text-[11px] font-semibold text-sky-300 uppercase tracking-wider">
                    Lifetime Total
                  </div>
                  <div className="text-xl font-bold font-mono text-white">
                    {formatSpendUsdFromNanos(spend.billing.billedTotalCostNanos)}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    {bufferPercent && bufferPercent !== '0%'
                      ? `Includes ${bufferPercent} fee & overhead buffer`
                      : 'Base usage rates'}
                  </div>
                </div>

                <div className="p-3.5 rounded-xl bg-slate-800/60 border border-slate-700/80 space-y-1">
                  <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                    This Month
                  </div>
                  <div className="text-xl font-bold font-mono text-white">
                    {formatSpendUsdFromNanos(monthSummary.nanos)}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    {formatUtcMonthLabel(currentUtcMonth)} &bull;{' '}
                    {formatCount(monthSummary.turns)}{' '}
                    {monthSummary.turns === 1 ? 'turn' : 'turns'}
                  </div>
                </div>

                <div className="p-3.5 rounded-xl bg-slate-800/60 border border-slate-700/80 space-y-1">
                  <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                    Today
                  </div>
                  <div className="text-xl font-bold font-mono text-white">
                    {formatSpendUsdFromNanos(daySummary.nanos)}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    Today (UTC) &bull; {formatCount(daySummary.turns)}{' '}
                    {daySummary.turns === 1 ? 'turn' : 'turns'}
                  </div>
                </div>
              </div>

              {spend.totals.turns === 0 ? (
                <div className="p-6 rounded-xl bg-slate-800/45 border border-slate-800 text-center space-y-1.5">
                  <Sparkles className="w-5 h-5 text-sky-400 mx-auto" aria-hidden="true" />
                  <p className="text-sm font-semibold text-white">No recorded usage yet</p>
                  <p className="text-xs text-slate-400 max-w-md mx-auto leading-relaxed">
                    Route Scout conversations, AI waypoint alerts, day titles, and saved routes
                    will appear here automatically.
                  </p>
                </div>
              ) : (
                <>
                  {/* Cost Pillar Breakdown */}
                  <section
                    aria-label="Lifetime cost breakdown"
                    className="p-3.5 rounded-xl bg-slate-800/45 border border-slate-800 space-y-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                        Cost Breakdown (Lifetime)
                      </h3>
                      <span className="text-xs font-mono text-slate-300">
                        {formatCount(spend.totals.turns)}{' '}
                        {spend.totals.turns === 1 ? 'turn' : 'turns'}
                      </span>
                    </div>

                    {/* Stacked Proportion Bar */}
                    <div
                      aria-hidden="true"
                      className="h-2.5 w-full rounded-full overflow-hidden bg-slate-900 border border-slate-800 flex"
                    >
                      {billedTotalNanos > 0 &&
                        pillars.map((pillar) => {
                          if (pillar.nanos <= 0) return null;
                          const pct = (pillar.nanos / billedTotalNanos) * 100;
                          return (
                            <div
                              key={pillar.id}
                              style={{ width: `${pct}%`, minWidth: '4px' }}
                              className={pillar.barClass}
                            />
                          );
                        })}
                    </div>

                    <div className="divide-y divide-slate-800/80">
                      {pillars.map((pillar) => (
                        <div
                          key={pillar.id}
                          className="py-2 first:pt-0.5 flex items-center justify-between gap-3 text-xs"
                        >
                          <div className="flex items-start gap-2 min-w-0">
                            <span
                              aria-hidden="true"
                              className={`w-2.5 h-2.5 rounded-full shrink-0 mt-1 ${pillar.barClass}`}
                            />
                            <div className="min-w-0">
                              <div className="font-medium text-slate-100">{pillar.label}</div>
                              <div className="text-[11px] text-slate-400">{pillar.detail}</div>
                            </div>
                          </div>
                          <span className="font-mono font-semibold text-slate-200 shrink-0">
                            {formatSpendUsdFromNanos(pillar.nanos)}
                          </span>
                        </div>
                      ))}
                      <div className="pt-2 flex items-center justify-between gap-3 text-xs">
                        <span className="font-semibold text-white">All-in Lifetime Total</span>
                        <span className="font-mono font-bold text-sky-300">
                          {formatSpendUsdFromNanos(billedTotalNanos)}
                        </span>
                      </div>
                    </div>

                    {spend.totals.unmeteredAiCalls > 0 && (
                      <div className="flex items-start gap-2 px-3 py-2 rounded-lg bg-amber-950/50 border border-amber-700/50 text-[11px] text-amber-200">
                        <AlertCircle
                          className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5"
                          aria-hidden="true"
                        />
                        <span>
                          {formatCount(spend.totals.unmeteredAiCalls)} interrupted AI{' '}
                          {spend.totals.unmeteredAiCalls === 1 ? 'request' : 'requests'} ended
                          before final usage metadata arrived, so actual provider cost may be
                          slightly higher.
                        </span>
                      </div>
                    )}
                  </section>

                  {/* Tabbed Breakdown Section */}
                  <section className="space-y-3">
                    <div
                      role="tablist"
                      aria-label="Spend breakdown views"
                      className="flex items-center gap-1 bg-slate-800/80 p-1 rounded-xl text-xs w-fit"
                    >
                      {(
                        [
                          { id: 'overview', label: 'Overview', icon: Layers },
                          { id: 'models', label: 'By Model', icon: Cpu },
                          { id: 'activity', label: 'Recent Activity', icon: Clock },
                        ] as const
                      ).map((tab) => {
                        const Icon = tab.icon;
                        const selected = activeTab === tab.id;
                        return (
                          <button
                            key={tab.id}
                            id={`${tabIdPrefix}-tab-${tab.id}`}
                            role="tab"
                            type="button"
                            aria-selected={selected}
                            aria-controls={`${tabIdPrefix}-panel-${tab.id}`}
                            onClick={() => setActiveTab(tab.id)}
                            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition-colors cursor-pointer ${
                              selected
                                ? 'bg-sky-600 text-white'
                                : 'text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            <Icon className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>{tab.label}</span>
                          </button>
                        );
                      })}
                    </div>

                    <div
                      id={`${tabIdPrefix}-panel-${activeTab}`}
                      role="tabpanel"
                      aria-labelledby={`${tabIdPrefix}-tab-${activeTab}`}
                      className="rounded-xl bg-slate-800/40 border border-slate-800 p-3.5"
                    >
                      {activeTab === 'overview' && (
                        <div className="space-y-4">
                          {/* By Feature */}
                          <div className="space-y-2">
                            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                              By Feature
                            </h4>
                            <div className="divide-y divide-slate-800/80">
                              {operationRows.map((row) => (
                                <div
                                  key={row.key}
                                  className="py-2 first:pt-0 last:pb-0 flex items-center justify-between gap-3 text-xs"
                                >
                                  <div className="min-w-0">
                                    <span className="font-medium text-white">{row.label}</span>
                                    <span className="text-slate-400 ml-2 text-[11px]">
                                      {formatCount(row.turns)}{' '}
                                      {row.turns === 1 ? 'turn' : 'turns'}
                                      {row.aiCalls > 0
                                        ? ` · ${formatCount(row.aiCalls)} AI ${
                                            row.aiCalls === 1 ? 'call' : 'calls'
                                          }`
                                        : ''}
                                    </span>
                                  </div>
                                  <span className="font-mono font-semibold text-slate-200 shrink-0">
                                    {formatSpendUsdFromNanos(row.bufferedNanos)}
                                  </span>
                                </div>
                              ))}
                            </div>
                          </div>

                          {/* History */}
                          <div className="space-y-2 pt-2 border-t border-slate-800">
                            <div className="flex items-center justify-between gap-2">
                              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                                History
                              </h4>
                              <div className="flex items-center gap-1 bg-slate-900/90 p-0.5 rounded-lg text-[11px]">
                                <button
                                  type="button"
                                  aria-pressed={historyView === 'monthly'}
                                  onClick={() => setHistoryView('monthly')}
                                  className={`px-2 py-0.5 rounded-md cursor-pointer transition-colors ${
                                    historyView === 'monthly'
                                      ? 'bg-sky-600 text-white font-medium'
                                      : 'text-slate-400 hover:text-slate-200'
                                  }`}
                                >
                                  Monthly
                                </button>
                                <button
                                  type="button"
                                  aria-pressed={historyView === 'daily'}
                                  onClick={() => setHistoryView('daily')}
                                  className={`px-2 py-0.5 rounded-md cursor-pointer transition-colors ${
                                    historyView === 'daily'
                                      ? 'bg-sky-600 text-white font-medium'
                                      : 'text-slate-400 hover:text-slate-200'
                                  }`}
                                >
                                  Daily (14d)
                                </button>
                              </div>
                            </div>

                            {activeHistoryRows.length === 0 ? (
                              <p className="text-xs text-slate-400 py-2">
                                No history entries recorded yet.
                              </p>
                            ) : (
                              <div className="space-y-2">
                                {activeHistoryRows.map((row) => {
                                  const barPct =
                                    maxHistoryNanos > 0
                                      ? Math.max(2, (row.bufferedNanos / maxHistoryNanos) * 100)
                                      : 0;
                                  return (
                                    <div key={row.key} className="space-y-1 text-xs">
                                      <div className="flex items-center justify-between gap-2">
                                        <span className="text-slate-200 font-medium">
                                          {row.label}
                                          <span className="text-slate-400 font-normal ml-2 text-[11px]">
                                            {formatCount(row.turns)}{' '}
                                            {row.turns === 1 ? 'turn' : 'turns'}
                                          </span>
                                        </span>
                                        <span className="font-mono text-slate-200">
                                          {formatSpendUsdFromNanos(row.bufferedNanos)}
                                        </span>
                                      </div>
                                      <div className="h-1.5 rounded-full bg-slate-900 overflow-hidden">
                                        <div
                                          style={{ width: `${barPct}%` }}
                                          className="h-full rounded-full bg-sky-500/80"
                                        />
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        </div>
                      )}

                      {activeTab === 'models' && (
                        <div>
                          {modelRows.length === 0 ? (
                            <p className="text-xs text-slate-400 py-3 text-center">
                              No model-specific usage recorded yet.
                            </p>
                          ) : (
                            <div className="divide-y divide-slate-800/80">
                              {modelRows.map((row) => (
                                <div
                                  key={row.key}
                                  className="py-2.5 first:pt-0 last:pb-0 flex items-center justify-between gap-3 text-xs"
                                >
                                  <div className="min-w-0 space-y-0.5">
                                    <div className="font-semibold text-white truncate">
                                      {row.name}
                                    </div>
                                    <div className="text-[11px] text-slate-400">
                                      {formatCount(row.aiCalls)}{' '}
                                      {row.aiCalls === 1 ? 'call' : 'calls'} &bull;{' '}
                                      {formatCount(row.inputTokens)} in /{' '}
                                      {formatCount(row.outputTokens)} out
                                      {row.cachedTokens > 0
                                        ? ` · ${formatCount(row.cachedTokens)} cached`
                                        : ''}
                                    </div>
                                  </div>
                                  <span className="font-mono font-semibold text-slate-200 shrink-0">
                                    {formatSpendUsdFromNanos(row.bufferedNanos)}
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {activeTab === 'activity' && (
                        <div className="space-y-3">
                          {shownTurns.length === 0 ? (
                            <p className="text-xs text-slate-400 py-3 text-center">
                              No recent activity entries yet.
                            </p>
                          ) : (
                            <div className="divide-y divide-slate-800/80 max-h-72 overflow-y-auto pr-1">
                              {shownTurns.map((turn) => {
                                const bufferedTurnNanos = recoveryFactor
                                  ? applyRecoveryFactorNanos(turn.totalCostNanos, recoveryFactor)
                                  : turn.totalCostNanos;
                                const statusLabel = formatTurnStatusLabel(turn.status);
                                const statusClass =
                                  turn.status === 'success'
                                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                                    : turn.status === 'error'
                                    ? 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                                    : turn.status === 'aborted'
                                    ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                                    : 'bg-slate-700/40 text-slate-300 border-slate-600/50';

                                return (
                                  <div
                                    key={turn.turnId}
                                    className="py-2.5 first:pt-0 last:pb-0 flex items-start justify-between gap-3 text-xs"
                                  >
                                    <div className="min-w-0 space-y-1">
                                      <div className="flex items-center gap-1.5 flex-wrap">
                                        <span className="font-medium text-white">
                                          {formatSpendOperationLabel(turn.operation)}
                                        </span>
                                        {turn.modelId && (
                                          <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-[10px] text-cyan-200">
                                            {resolveModelDisplayName(turn.modelId, models)}
                                          </span>
                                        )}
                                        {turn.googlePlacesCalls > 0 && (
                                          <span className="px-1.5 py-0.5 rounded bg-teal-950/70 border border-teal-700/60 text-[10px] text-teal-300">
                                            {turn.googlePlacesCalls} Places
                                          </span>
                                        )}
                                        {turn.braveSearchCalls > 0 && (
                                          <span className="px-1.5 py-0.5 rounded bg-sky-950/70 border border-sky-700/60 text-[10px] text-sky-300">
                                            {turn.braveSearchCalls} Web
                                          </span>
                                        )}
                                        <span
                                          className={`px-1.5 py-0.5 rounded border text-[10px] font-medium ${statusClass}`}
                                        >
                                          {statusLabel}
                                        </span>
                                      </div>
                                      <div className="text-[11px] text-slate-400">
                                        {formatLocalTimestamp(turn.timestamp)}
                                      </div>
                                    </div>
                                    <span className="font-mono font-semibold text-slate-200 shrink-0">
                                      {formatSpendUsdFromNanos(bufferedTurnNanos)}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {hasMoreTurns && (
                            <div className="flex justify-center pt-1">
                              <button
                                type="button"
                                onClick={() =>
                                  setVisibleTurns((prev) =>
                                    Math.min(spend.recentTurns.length, prev + RECENT_TURNS_STEP)
                                  )
                                }
                                className="px-3 py-1.5 rounded-xl text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 cursor-pointer"
                              >
                                Show more ({spend.recentTurns.length - visibleTurns} remaining)
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </section>
                </>
              )}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );

  if (
    typeof document !== 'undefined' &&
    document.body &&
    typeof document.createElement === 'function'
  ) {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
};
