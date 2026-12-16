import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, ChevronUp } from 'lucide-react';
import type { AiModelOption } from '../types/ai';
import { formatModelPriceSummary, groupModelsByProvider } from '../utils/aiModels';

export interface ScoutModelPickerProps {
  models: AiModelOption[];
  selectedModelId?: string;
  defaultModelId?: string;
  disabled?: boolean;
  onSelectModel?: (modelId: string) => void;
}

export const ScoutModelPicker: React.FC<ScoutModelPickerProps> = ({
  models,
  selectedModelId,
  defaultModelId,
  disabled = false,
  onSelectModel,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const listboxId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pendingFocusIdxRef = useRef<number | null>(null);

  const effectiveOpen = isOpen && !disabled && models.length > 0;

  const selectedModel = useMemo(
    () => (selectedModelId ? models.find((m) => m.id === selectedModelId) : undefined),
    [models, selectedModelId]
  );
  const defaultModelName = useMemo(
    () => (defaultModelId ? models.find((m) => m.id === defaultModelId)?.name : undefined),
    [models, defaultModelId]
  );
  const isModelOverridden = Boolean(
    selectedModel && defaultModelId && selectedModel.id !== defaultModelId
  );

  const groupedWithOffsets = useMemo(() => {
    const groups = groupModelsByProvider(models, { includeRecommended: false });
    let offset = 0;
    return groups.map((group) => {
      const entry = { ...group, startIndex: offset };
      offset += group.models.length;
      return entry;
    });
  }, [models]);

  const flatModels = useMemo(
    () => groupedWithOffsets.flatMap((group) => group.models),
    [groupedWithOffsets]
  );

  useEffect(() => {
    if (!effectiveOpen || typeof document === 'undefined') return;
    const ownerDocument = document;

    const handleOutside = (event: Event) => {
      if (!rootRef.current?.contains(event.target as Node | null)) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setIsOpen(false);
        triggerRef.current?.focus();
      }
    };

    ownerDocument.addEventListener('pointerdown', handleOutside);
    ownerDocument.addEventListener('focusin', handleOutside);
    ownerDocument.addEventListener('keydown', handleKeyDown);
    return () => {
      ownerDocument.removeEventListener('pointerdown', handleOutside);
      ownerDocument.removeEventListener('focusin', handleOutside);
      ownerDocument.removeEventListener('keydown', handleKeyDown);
    };
  }, [effectiveOpen]);

  useEffect(() => {
    if (!effectiveOpen || pendingFocusIdxRef.current === null) return;
    const idx = pendingFocusIdxRef.current;
    pendingFocusIdxRef.current = null;
    if (flatModels.length > 0) {
      const bounded = (idx + flatModels.length) % flatModels.length;
      optionRefs.current[bounded]?.focus();
    }
  }, [effectiveOpen, flatModels.length]);

  const handleSelect = (modelId: string) => {
    setIsOpen(false);
    onSelectModel?.(modelId);
    triggerRef.current?.focus();
  };

  const focusOptionAt = (index: number) => {
    if (flatModels.length === 0) return;
    const bounded = (index + flatModels.length) % flatModels.length;
    optionRefs.current[bounded]?.focus();
  };

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled || models.length === 0) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!effectiveOpen) {
        const selectedIdx = selectedModel
          ? flatModels.findIndex((m) => m.id === selectedModel.id)
          : 0;
        pendingFocusIdxRef.current = selectedIdx >= 0 ? selectedIdx : 0;
        setIsOpen(true);
      } else {
        focusOptionAt(event.key === 'ArrowDown' ? 0 : flatModels.length - 1);
      }
    }
  };

  const handleOptionKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number
  ) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusOptionAt(index + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusOptionAt(index - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusOptionAt(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusOptionAt(flatModels.length - 1);
    }
  };

  const triggerLabel = selectedModel ? selectedModel.name : 'Select model...';

  const triggerTitle =
    isModelOverridden && defaultModelName
      ? `Session override (default: ${defaultModelName})`
      : selectedModel
      ? `Default Route Scout model: ${selectedModel.name} (${formatModelPriceSummary(selectedModel)})`
      : 'Select Route Scout model';

  return (
    <div ref={rootRef} className="min-w-0 max-w-full flex-1 flex">
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-label="Route Scout AI Model"
        aria-expanded={effectiveOpen}
        aria-haspopup="listbox"
        aria-controls={listboxId}
        disabled={disabled}
        title={triggerTitle}
        onClick={() => setIsOpen((prev) => !prev)}
        onKeyDown={handleTriggerKeyDown}
        className={`min-w-0 max-w-full inline-flex items-center gap-1.5 bg-slate-900/50 hover:bg-slate-700/60 border border-slate-700/60 rounded-lg px-2 py-1 text-[11px] font-medium focus:outline-none focus-visible:ring-1 focus-visible:ring-cyan-400 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors ${
          selectedModel ? 'text-cyan-300' : 'text-slate-400'
        }`}
      >
        <span className="truncate">{triggerLabel}</span>
        <ChevronUp
          aria-hidden="true"
          className={`w-3 h-3 text-slate-400 shrink-0 transition-transform ${
            effectiveOpen ? 'rotate-180 text-cyan-300' : ''
          }`}
        />
      </button>

      {effectiveOpen && (
        <div
          id={listboxId}
          role="listbox"
          aria-label="Route Scout AI Model options"
          className="absolute bottom-full left-2.5 right-2.5 mb-1 z-50 rounded-xl border border-slate-700 bg-slate-900/95 backdrop-blur-md shadow-2xl overflow-hidden"
        >
          <div className="max-h-[min(320px,50vh)] overflow-y-auto py-1 divide-y divide-slate-800/70">
            {groupedWithOffsets.map((group) => (
              <div key={group.provider} className="py-1 first:pt-0.5 last:pb-0.5">
                <div className="px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  {group.provider}
                </div>
                {group.models.map((model, idx) => {
                  const isSelected = selectedModel?.id === model.id;
                  const optionIdx = group.startIndex + idx;

                  return (
                    <button
                      key={model.id}
                      ref={(el) => {
                        optionRefs.current[optionIdx] = el;
                      }}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      data-model-id={model.id}
                      title={model.description ? `${model.name} — ${model.description}` : model.name}
                      onClick={() => handleSelect(model.id)}
                      onKeyDown={(e) => handleOptionKeyDown(e, optionIdx)}
                      className={`w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 transition-colors cursor-pointer focus:outline-none focus-visible:bg-slate-800 ${
                        isSelected
                          ? 'bg-cyan-950/50 hover:bg-cyan-950/70'
                          : 'hover:bg-slate-800/80'
                      }`}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        <span className="w-3.5 shrink-0 flex items-center justify-center">
                          {isSelected && (
                            <Check className="w-3.5 h-3.5 text-cyan-400" aria-hidden="true" />
                          )}
                        </span>
                        <span className="text-xs font-medium text-white truncate">{model.name}</span>
                      </span>
                      <span className="font-mono text-[11px] text-emerald-300 shrink-0">
                        {formatModelPriceSummary(model)}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
