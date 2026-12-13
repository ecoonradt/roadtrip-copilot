import type { AiModelOption } from '../types/ai';
import type {
  ScoutSessionSpend,
  SpendOperation,
  TurnSpendSnapshot,
  TurnStatus,
} from '../types/spend';

interface ParsedRecoveryFactor {
  numerator: bigint;
  denominator: bigint;
}

export function parseRecoveryFactor(recoveryFactor: string): ParsedRecoveryFactor {
  if (typeof recoveryFactor !== 'string' || recoveryFactor.trim() === '') {
    throw new Error('Recovery factor must not be empty');
  }
  const trimmed = recoveryFactor.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    throw new Error(`Invalid recovery factor: ${recoveryFactor}`);
  }
  const [wholeRaw, fractionRaw = ''] = trimmed.split('.');
  if (fractionRaw.length > 9) {
    throw new Error(`Recovery factor supports at most 9 decimal places: ${recoveryFactor}`);
  }
  const denominator = 10n ** BigInt(fractionRaw.length);
  const numerator = BigInt(wholeRaw) * denominator + (fractionRaw ? BigInt(fractionRaw) : 0n);
  if (numerator < denominator) {
    throw new Error(`Recovery factor must be at least 1.0: ${recoveryFactor}`);
  }
  return { numerator, denominator };
}

function roundHalfUpDivide(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator / 2n) / denominator;
}

export function applyRecoveryFactorNanos(rawNanos: number, recoveryFactor: string): number {
  if (!Number.isInteger(rawNanos) || rawNanos < 0 || !Number.isSafeInteger(rawNanos)) {
    throw new Error(`Spend amount must be a non-negative safe integer: ${rawNanos}`);
  }
  const { numerator, denominator } = parseRecoveryFactor(recoveryFactor);
  const buffered = roundHalfUpDivide(BigInt(rawNanos) * numerator, denominator);
  const num = Number(buffered);
  if (!Number.isSafeInteger(num)) {
    throw new Error(`Buffered spend amount exceeds safe integer range: ${buffered}`);
  }
  return num;
}

export function calculateBufferNanos(rawNanos: number, recoveryFactor: string): number {
  return applyRecoveryFactorNanos(rawNanos, recoveryFactor) - rawNanos;
}

export function formatRecoveryBufferPercent(recoveryFactor: string): string {
  const { numerator, denominator } = parseRecoveryFactor(recoveryFactor);
  const scaled = (numerator - denominator) * 100n;
  const whole = scaled / denominator;
  const remainder = scaled % denominator;
  if (remainder === 0n) {
    return `${whole.toString()}%`;
  }
  const fractionDigits = denominator.toString().length - 1;
  const frac = remainder.toString().padStart(fractionDigits, '0').replace(/0+$/, '');
  return `${whole.toString()}.${frac}%`;
}

export function formatSpendUsdFromNanos(nanos: number): string {
  if (!Number.isInteger(nanos) || nanos < 0 || !Number.isSafeInteger(nanos)) {
    throw new Error(`Spend amount must be a non-negative safe integer: ${nanos}`);
  }
  if (nanos === 0) {
    return '$0.00';
  }
  const nanosBig = BigInt(nanos);
  const tenThousandths = (nanosBig + 50_000n) / 100_000n;
  if (tenThousandths === 0n) {
    return '<$0.0001';
  }
  if (tenThousandths < 100n) {
    return `$0.${tenThousandths.toString().padStart(4, '0')}`;
  }
  const cents = (nanosBig + 5_000_000n) / 10_000_000n;
  const dollars = cents / 100n;
  const remCents = (cents % 100n).toString().padStart(2, '0');
  const dollarsFormatted = dollars.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `$${dollarsFormatted}.${remCents}`;
}

export function formatCount(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return Math.round(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

const OPERATION_LABELS: Record<SpendOperation, string> = {
  scout_chat: 'Route Scout',
  copilot_alert: 'Waypoint Alerts',
  copilot_batch_alerts: 'Batch Alerts',
  copilot_day_title: 'Day Titles',
  itinerary_storage: 'Route Storage',
};

export function formatSpendOperationLabel(operation: SpendOperation): string {
  return OPERATION_LABELS[operation] ?? 'Other Activity';
}

const TURN_STATUS_LABELS: Record<TurnStatus, string> = {
  success: 'Completed',
  error: 'Error',
  aborted: 'Cancelled',
};

export function formatTurnStatusLabel(status: TurnStatus): string {
  return TURN_STATUS_LABELS[status] ?? 'Completed';
}

function stripModelVendorPrefix(modelKeyOrId: string): string {
  const slashIdx = modelKeyOrId.indexOf('/');
  const colonIdx = modelKeyOrId.indexOf(':');
  if (colonIdx > 0 && (slashIdx === -1 || colonIdx < slashIdx)) {
    return modelKeyOrId.slice(colonIdx + 1);
  }
  return modelKeyOrId;
}

export function resolveModelDisplayName(
  modelKeyOrId: string,
  catalog: AiModelOption[] = []
): string {
  const trimmed = modelKeyOrId.trim();
  if (!trimmed) return 'AI Model';
  const bareId = stripModelVendorPrefix(trimmed);
  const match = catalog.find((m) => m.id === trimmed || m.id === bareId);
  if (match) return match.name;

  const withoutVariant = bareId.split(':')[0] ?? bareId;
  const afterSlash = withoutVariant.includes('/')
    ? withoutVariant.slice(withoutVariant.indexOf('/') + 1)
    : withoutVariant;
  const cleaned = afterSlash.replace(/^~+/, '').trim();
  if (!cleaned) return 'AI Model';

  return cleaned
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => {
      if (/^gpt$/i.test(part)) return 'GPT';
      if (/^\d+(?:\.\d+)*$/.test(part)) return part;
      return `${part.charAt(0).toUpperCase()}${part.slice(1)}`;
    })
    .join(' ');
}

export function accumulateScoutSessionSpend(
  prev: ScoutSessionSpend | undefined,
  turn: TurnSpendSnapshot
): ScoutSessionSpend {
  const base = prev ?? {
    turns: 0,
    aiCalls: 0,
    unmeteredAiCalls: 0,
    googlePlacesCalls: 0,
    braveSearchCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    aiCostNanos: 0,
    toolCostNanos: 0,
    infraCostNanos: 0,
    rawTotalCostNanos: 0,
    bufferCostNanos: 0,
    billedTotalCostNanos: 0,
    recoveryFactor: turn.recoveryFactor,
  };

  return {
    turns: base.turns + 1,
    aiCalls: base.aiCalls + turn.aiCalls,
    unmeteredAiCalls: base.unmeteredAiCalls + turn.unmeteredAiCalls,
    googlePlacesCalls: base.googlePlacesCalls + turn.googlePlacesCalls,
    braveSearchCalls: base.braveSearchCalls + turn.braveSearchCalls,
    inputTokens: base.inputTokens + turn.inputTokens,
    outputTokens: base.outputTokens + turn.outputTokens,
    aiCostNanos: base.aiCostNanos + turn.aiCostNanos,
    toolCostNanos: base.toolCostNanos + turn.toolCostNanos,
    infraCostNanos: base.infraCostNanos + turn.infraCostNanos,
    rawTotalCostNanos: base.rawTotalCostNanos + turn.rawTotalCostNanos,
    bufferCostNanos: base.bufferCostNanos + turn.bufferCostNanos,
    billedTotalCostNanos: base.billedTotalCostNanos + turn.billedTotalCostNanos,
    recoveryFactor: turn.recoveryFactor || base.recoveryFactor,
  };
}

const UTC_MONTH_FORMATTER = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});

const UTC_DAY_FORMATTER = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
});

const LOCAL_TIMESTAMP_FORMATTER = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

export function formatUtcMonthLabel(monthKey: string): string {
  const match = monthKey.match(/^(\d{4})-(\d{2})$/);
  if (!match) return monthKey;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) return monthKey;
  return UTC_MONTH_FORMATTER.format(new Date(Date.UTC(year, month - 1, 1)));
}

export function formatUtcDayLabel(dayKey: string): string {
  const match = dayKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return dayKey;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return dayKey;
  }
  return UTC_DAY_FORMATTER.format(dt);
}

export function formatLocalTimestamp(iso: string): string {
  if (!iso) return '';
  const parsedMs = Date.parse(iso);
  if (!Number.isFinite(parsedMs)) return iso;
  return LOCAL_TIMESTAMP_FORMATTER.format(new Date(parsedMs));
}
