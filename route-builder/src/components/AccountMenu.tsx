import React, { useEffect, useId, useRef, useState } from 'react';
import { ChevronRight, LogOut, Receipt, Settings } from 'lucide-react';
import type { AuthUser } from '../types/auth';
import type { UserSpendResponse } from '../types/spend';
import { formatSpendUsdFromNanos } from '../utils/spendFormat';

interface AccountMenuProps {
  user: AuthUser;
  onLogout?: () => void;
  onOpenSettings?: () => void;
  spend?: UserSpendResponse | null;
  isLoadingSpend?: boolean;
  spendLoadError?: string | null;
  onRetrySpend?: () => void;
  onOpenSpendDetails?: () => void;
  onOpenMenu?: () => void;
}

export const AccountMenu: React.FC<AccountMenuProps> = ({
  user,
  onLogout,
  onOpenSettings,
  spend,
  isLoadingSpend = false,
  spendLoadError = null,
  onRetrySpend,
  onOpenSpendDetails,
  onOpenMenu,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [failedPicture, setFailedPicture] = useState<string | null>(null);
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const spendButtonRef = useRef<HTMLButtonElement>(null);
  const retrySpendRef = useRef<HTMLButtonElement>(null);
  const settingsRef = useRef<HTMLButtonElement>(null);
  const signOutRef = useRef<HTMLButtonElement>(null);

  const nameParts = user.name.trim().split(/\s+/).filter(Boolean);
  const initials = (nameParts.length > 1
    ? `${nameParts[0].charAt(0)}${nameParts[nameParts.length - 1].charAt(0)}`
    : (nameParts[0] || user.email).charAt(0)
  ).toUpperCase();

  const showSpendSection = Boolean(
    onOpenSpendDetails || spend !== undefined || isLoadingSpend || spendLoadError
  );

  useEffect(() => {
    if (!isOpen) return;
    (
      spendButtonRef.current ||
      retrySpendRef.current ||
      settingsRef.current ||
      signOutRef.current ||
      panelRef.current
    )?.focus();
    if (typeof document === 'undefined') return;

    const ownerDocument = document;
    const closeOutside = (event: Event) => {
      if (!rootRef.current?.contains(event.target as Node | null)) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setIsOpen(false);
        triggerRef.current?.focus();
      }
    };

    ownerDocument.addEventListener('pointerdown', closeOutside);
    ownerDocument.addEventListener('focusin', closeOutside);
    ownerDocument.addEventListener('keydown', handleKeyDown);
    return () => {
      ownerDocument.removeEventListener('pointerdown', closeOutside);
      ownerDocument.removeEventListener('focusin', closeOutside);
      ownerDocument.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  const formattedTotalSpend = spend
    ? formatSpendUsdFromNanos(spend.billing.billedTotalCostNanos)
    : isLoadingSpend
    ? 'Loading...'
    : '—';

  return (
    <div ref={rootRef} className="relative shrink-0 pl-1.5 border-l border-slate-800">
      <button
        ref={triggerRef}
        type="button"
        aria-label="Account"
        title="Account"
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        aria-controls={panelId}
        onClick={() => {
          const next = !isOpen;
          setIsOpen(next);
          if (next) {
            onOpenMenu?.();
          }
        }}
        className="w-8 h-8 rounded-full bg-slate-700 border border-slate-600 text-xs font-semibold text-slate-100 flex items-center justify-center cursor-pointer hover:border-sky-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900"
      >
        <span aria-hidden="true">
          {user.picture && user.picture !== failedPicture ? (
            <img
              src={user.picture}
              alt=""
              onError={() => setFailedPicture(user.picture || null)}
              className="w-7 h-7 rounded-full object-cover"
            />
          ) : initials}
        </span>
      </button>

      {isOpen && (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label="Account"
          tabIndex={-1}
          className="absolute right-0 top-full mt-2 w-72 max-w-[calc(100vw-2rem)] p-3 bg-slate-900 border border-slate-700 rounded-xl shadow-2xl z-50 whitespace-normal focus:outline-none"
        >
          <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
            {user.name && <p className="text-sm font-semibold text-white">{user.name}</p>}
            <p className="text-xs text-slate-400">{user.email}</p>
          </div>

          {showSpendSection && (
            spendLoadError ? (
              <div className="mt-3 p-2.5 rounded-lg bg-rose-950/50 border border-rose-700/60 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-rose-200 flex items-center gap-1.5">
                    <Receipt className="w-3.5 h-3.5 text-rose-400 shrink-0" aria-hidden="true" />
                    Total Spend
                  </span>
                  <span className="text-[11px] text-rose-300">Unable to load</span>
                </div>
                {onRetrySpend && (
                  <button
                    ref={retrySpendRef}
                    type="button"
                    aria-label="Retry loading spend"
                    onClick={() => onRetrySpend()}
                    className="w-full px-2 py-1 rounded-md bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-xs font-medium text-rose-100 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                  >
                    Retry
                  </button>
                )}
              </div>
            ) : onOpenSpendDetails ? (
              <button
                ref={spendButtonRef}
                type="button"
                aria-label="Total Spend"
                title="View detailed usage and spend"
                onClick={() => {
                  setIsOpen(false);
                  onOpenSpendDetails();
                }}
                className="mt-3 w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-slate-800/90 hover:bg-slate-700 border border-slate-700/70 text-sm text-slate-200 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <Receipt className="w-4 h-4 text-sky-400 shrink-0" aria-hidden="true" />
                  <span className="text-xs font-medium text-slate-300">Total Spend</span>
                </span>
                <span className="flex items-center gap-1 shrink-0">
                  <span className="text-xs font-mono font-semibold text-white">
                    {formattedTotalSpend}
                  </span>
                  <ChevronRight className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
                </span>
              </button>
            ) : (
              <div className="mt-3 w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-slate-800/60 border border-slate-700/60 text-sm text-slate-200">
                <span className="flex items-center gap-2 min-w-0">
                  <Receipt className="w-4 h-4 text-sky-400 shrink-0" aria-hidden="true" />
                  <span className="text-xs font-medium text-slate-300">Total Spend</span>
                </span>
                <span className="text-xs font-mono font-semibold text-white">
                  {formattedTotalSpend}
                </span>
              </div>
            )
          )}

          {onOpenSettings && (
            <button
              ref={settingsRef}
              type="button"
              aria-label="Settings"
              title="Settings"
              onClick={() => {
                setIsOpen(false);
                onOpenSettings();
              }}
              className={`${showSpendSection ? 'mt-2' : 'mt-3'} w-full flex items-center gap-2 px-2.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-sm text-slate-200 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400`}
            >
              <Settings className="w-4 h-4" aria-hidden="true" />
              Settings
            </button>
          )}
          {onLogout && (
            <button
              ref={signOutRef}
              type="button"
              aria-label="Sign out"
              title="Sign out"
              onClick={() => {
                setIsOpen(false);
                triggerRef.current?.focus();
                onLogout();
              }}
              className={`${onOpenSettings || showSpendSection ? 'mt-2' : 'mt-3'} w-full flex items-center gap-2 px-2.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-sm text-slate-200 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400`}
            >
              <LogOut className="w-4 h-4" aria-hidden="true" />
              Sign out
            </button>
          )}
        </div>
      )}
    </div>
  );
};
