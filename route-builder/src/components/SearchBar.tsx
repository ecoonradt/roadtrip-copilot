import React, { useState, useEffect, useRef } from 'react';
import { Search, Loader2, MapPin, X } from 'lucide-react';
import { autocompletePlaces, fetchPlaceDetails } from '../services/api';
import type { GeocodeResult, PlaceAutocompleteSuggestion } from '../types/routing';

interface SearchBarProps {
  onSelectLocation: (result: GeocodeResult) => void;
  placeholder?: string;
  className?: string;
}

function createSessionToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `places_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export const SearchBar = React.forwardRef<HTMLInputElement, SearchBarProps>(({
  onSelectLocation,
  placeholder = "Search place or address (e.g. Flagstaff, AZ)...",
  className = "w-full max-w-md",
}, ref) => {
  const [query, setQuery] = useState('');
  const [suggestions, setSuggestions] = useState<PlaceAutocompleteSuggestion[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isSelecting, setIsSelecting] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const internalInputRef = useRef<HTMLInputElement>(null);
  const sessionTokenRef = useRef<string | null>(null);
  const searchSeqRef = useRef<number>(0);

  React.useImperativeHandle(ref, () => internalInputRef.current as HTMLInputElement);

  // Close dropdown on click outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Debounced Google Places Autocomplete search
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed || trimmed.length < 2) {
      searchSeqRef.current += 1;
      setSuggestions([]);
      setIsOpen(false);
      setIsLoading(false);
      setError(null);
      if (!trimmed) {
        sessionTokenRef.current = null;
      }
      return;
    }

    const seq = ++searchSeqRef.current;
    const timer = setTimeout(async () => {
      if (!sessionTokenRef.current) {
        sessionTokenRef.current = createSessionToken();
      }
      setIsLoading(true);
      setError(null);
      try {
        const data = await autocompletePlaces(trimmed, sessionTokenRef.current);
        if (seq !== searchSeqRef.current) return;
        setSuggestions(data);
        setIsOpen(true);
      } catch (err: unknown) {
        if (seq !== searchSeqRef.current) return;
        const msg = err instanceof Error ? err.message : 'Search failed';
        setError(msg);
        setSuggestions([]);
        setIsOpen(true);
      } finally {
        if (seq === searchSeqRef.current) {
          setIsLoading(false);
        }
      }
    }, 300);

    return () => clearTimeout(timer);
  }, [query]);

  const handleSelect = async (suggestion: PlaceAutocompleteSuggestion) => {
    if (isSelecting) return;
    const token = sessionTokenRef.current ?? undefined;
    setIsSelecting(true);
    setError(null);
    try {
      const details = await fetchPlaceDetails(suggestion.placeId, token);
      sessionTokenRef.current = null;
      onSelectLocation({
        ...details,
        name: details.name || suggestion.mainText,
        placeName: details.placeName || suggestion.mainText,
        category: details.category || suggestion.category,
      });
      setQuery('');
      setSuggestions([]);
      setIsOpen(false);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to load place details';
      setError(msg);
      setIsOpen(true);
    } finally {
      setIsSelecting(false);
    }
  };

  const handleClear = () => {
    searchSeqRef.current += 1;
    sessionTokenRef.current = null;
    setQuery('');
    setSuggestions([]);
    setIsOpen(false);
    setError(null);
  };

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      <div className="relative flex items-center shadow-md rounded-xl overflow-hidden bg-slate-800/95 border border-slate-700/80 backdrop-blur-md focus-within:border-sky-500/80 focus-within:ring-1 focus-within:ring-sky-500/30 transition-all">
        <div className="pl-3.5 text-slate-400">
          {isLoading || isSelecting ? (
            <Loader2 className="w-4 h-4 animate-spin text-sky-400" />
          ) : (
            <Search className="w-4 h-4 text-slate-400" />
          )}
        </div>
        <input
          ref={internalInputRef}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={placeholder}
          disabled={isSelecting}
          className="w-full py-2 px-3 bg-transparent text-xs text-slate-100 placeholder-slate-400 focus:outline-none disabled:opacity-60"
        />
        {query && (
          <button
            type="button"
            onClick={handleClear}
            disabled={isSelecting}
            className="pr-3 text-slate-400 hover:text-slate-200 transition-colors disabled:opacity-50"
            title="Clear search"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {/* Results dropdown */}
      {isOpen && (
        <div className="absolute z-[1050] left-0 right-0 mt-1.5 bg-slate-900 border border-slate-700 rounded-xl shadow-2xl overflow-hidden max-h-72 overflow-y-auto">
          {error && (
            <div className="p-3 text-xs text-rose-400 bg-rose-950 border-b border-rose-900/60">
              {error}
            </div>
          )}

          {suggestions.length === 0 && !error && !isLoading && (
            <div className="p-3.5 text-xs text-slate-400 text-center bg-slate-900">
              No matching locations found
            </div>
          )}

          {suggestions.map((item) => (
            <button
              key={item.placeId}
              type="button"
              onClick={() => void handleSelect(item)}
              disabled={isSelecting}
              className="w-full text-left px-3.5 py-2.5 bg-slate-900 hover:bg-slate-800 border-b border-slate-800 last:border-0 flex items-start gap-2.5 transition-colors group cursor-pointer disabled:opacity-60"
            >
              <MapPin className="w-4 h-4 text-sky-400 mt-0.5 shrink-0 group-hover:scale-110 transition-transform" />
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold text-slate-100 truncate">
                  {item.mainText}
                </div>
                {item.secondaryText && (
                  <div className="text-[11px] text-slate-400 truncate">
                    {item.secondaryText}
                  </div>
                )}
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
});

SearchBar.displayName = 'SearchBar';
