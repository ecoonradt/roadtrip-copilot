import React from 'react';
import * as renderer from 'react-test-renderer';
import type { ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpendDetailsModal } from './SpendDetailsModal';
import type { AiModelOption } from '../types/ai';
import type { SpendBreakdownBucket, SpendTurnRecord, UserSpendResponse } from '../types/spend';

vi.mock('react-dom', () => ({
  createPortal: (children: React.ReactNode) => children,
}));

const act = renderer.act;

function nodeText(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === 'string' ? child : nodeText(child)))
    .join('');
}

function makeBucket(overrides: Partial<SpendBreakdownBucket> = {}): SpendBreakdownBucket {
  return {
    turns: 0,
    aiCalls: 0,
    unmeteredAiCalls: 0,
    stalePricedAiCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    googlePlacesCalls: 0,
    braveSearchCalls: 0,
    lambdaDurationMs: 0,
    lambdaRequests: 0,
    s3GetOrHeadOps: 0,
    s3PutOrListOps: 0,
    s3DeleteOps: 0,
    cloudFrontRequests: 0,
    cloudFrontEgressBytes: 0,
    aiCostNanos: 0,
    toolCostNanos: 0,
    infraCostNanos: 0,
    totalCostNanos: 0,
    aiCostUsd: '0.000000',
    toolCostUsd: '0.000000',
    infraCostUsd: '0.000000',
    totalCostUsd: '0.000000',
    ...overrides,
  };
}

function makeTurn(index: number, overrides: Partial<SpendTurnRecord> = {}): SpendTurnRecord {
  const sec = String(index % 60).padStart(2, '0');
  return {
    turnId: `turn_${index}`,
    timestamp: `2026-12-13T10:15:${sec}.000Z`,
    operation: 'scout_chat',
    status: 'success',
    providerId: 'openrouter',
    modelId: 'openrouter:google/gemini-hydrogen-latest',
    aiCalls: 1,
    unmeteredAiCalls: 0,
    stalePricedAiCalls: 0,
    inputTokens: 1200,
    outputTokens: 300,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    googlePlacesCalls: 0,
    braveSearchCalls: 0,
    infra: {
      lambdaDurationMs: 250,
      lambdaRequests: 1,
      s3GetOrHeadOps: 1,
      s3PutOrListOps: 1,
      s3DeleteOps: 0,
      cloudFrontRequests: 1,
      cloudFrontEgressBytes: 512,
      costNanos: 1_000_000,
    },
    aiCostNanos: 5_000_000,
    toolCostNanos: 4_000_000,
    infraCostNanos: 1_000_000,
    totalCostNanos: 10_000_000,
    totalCostUsd: '0.010000',
    ...overrides,
  };
}

function makeSpend(overrides: Partial<UserSpendResponse> = {}): UserSpendResponse {
  const nowIso = new Date().toISOString();
  const utcMonth = nowIso.slice(0, 7);
  const utcDay = nowIso.slice(0, 10);
  return {
    schemaVersion: 1,
    userEmail: 'driver@example.com',
    updatedAt: nowIso,
    totals: makeBucket({
      turns: 4,
      aiCalls: 5,
      unmeteredAiCalls: 0,
      inputTokens: 10000,
      outputTokens: 2500,
      googlePlacesCalls: 3,
      braveSearchCalls: 2,
      aiCostNanos: 600_000_000,
      toolCostNanos: 300_000_000,
      infraCostNanos: 100_000_000,
      totalCostNanos: 1_000_000_000,
      aiCostUsd: '0.600000',
      toolCostUsd: '0.300000',
      infraCostUsd: '0.100000',
      totalCostUsd: '1.000000',
    }),
    byMonth: {
      [utcMonth]: makeBucket({
        turns: 3,
        totalCostNanos: 800_000_000,
      }),
      '2026-11': makeBucket({
        turns: 1,
        totalCostNanos: 200_000_000,
      }),
    },
    byDay: {
      [utcDay]: makeBucket({
        turns: 2,
        totalCostNanos: 500_000_000,
      }),
      '2026-12-01': makeBucket({
        turns: 1,
        totalCostNanos: 300_000_000,
      }),
    },
    byModel: {
      'openrouter:anthropic/claude-haiku-latest': makeBucket({
        turns: 2,
        aiCalls: 3,
        inputTokens: 4000,
        outputTokens: 1200,
        cacheReadInputTokens: 500,
        totalCostNanos: 600_000_000,
      }),
      'openrouter:google/gemini-hydrogen-latest': makeBucket({
        turns: 1,
        aiCalls: 2,
        inputTokens: 6000,
        outputTokens: 1300,
        totalCostNanos: 400_000_000,
      }),
    },
    byOperation: {
      scout_chat: makeBucket({ turns: 2, aiCalls: 2, totalCostNanos: 700_000_000 }),
      copilot_alert: makeBucket({ turns: 1, aiCalls: 2, totalCostNanos: 200_000_000 }),
      itinerary_storage: makeBucket({ turns: 1, aiCalls: 0, totalCostNanos: 100_000_000 }),
    },
    recentTurns: [
      makeTurn(1, {
        operation: 'scout_chat',
        status: 'success',
        modelId: 'google/gemini-hydrogen-latest',
        googlePlacesCalls: 2,
        braveSearchCalls: 1,
        totalCostNanos: 40_000_000,
      }),
      makeTurn(2, {
        operation: 'copilot_alert',
        status: 'error',
        modelId: 'anthropic/claude-haiku-latest',
        totalCostNanos: 10_000_000,
      }),
      makeTurn(3, {
        operation: 'itinerary_storage',
        status: 'aborted',
        providerId: undefined,
        modelId: undefined,
        aiCalls: 0,
        totalCostNanos: 1_000_000,
      }),
    ],
    billing: {
      recoveryFactor: '1.30',
      rawTotalCostNanos: 1_000_000_000,
      rawTotalCostUsd: '1.000000',
      bufferCostNanos: 300_000_000,
      bufferCostUsd: '0.300000',
      billedTotalCostNanos: 1_300_000_000,
      billedTotalCostUsd: '1.300000',
    },
    ...overrides,
  };
}

const SAMPLE_MODELS: AiModelOption[] = [
  {
    id: 'google/gemini-hydrogen-latest',
    name: 'Gemini Hydrogen',
    provider: 'Google',
    description: 'Fast model',
    role: 'both',
    recommended: true,
  },
  {
    id: 'anthropic/claude-haiku-latest',
    name: 'Claude Haiku',
    provider: 'Anthropic',
    description: 'Reasoning model',
    role: 'both',
    recommended: false,
  },
];

describe('SpendDetailsModal', () => {
  const mounted: renderer.ReactTestRenderer[] = [];

  function mountModal(element: React.ReactElement): renderer.ReactTestRenderer {
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(element);
    });
    mounted.push(tree);
    return tree;
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    for (const tree of mounted) {
      await act(async () => {
        tree.unmount();
      });
    }
    mounted.length = 0;
    vi.unstubAllGlobals();
  });

  it('returns null when closed', () => {
    const tree = mountModal(
      <SpendDetailsModal
        isOpen={false}
        onClose={vi.fn()}
        spend={makeSpend()}
        models={SAMPLE_MODELS}
      />
    );
    expect(tree.toJSON()).toBeNull();
  });

  it('renders KPI strip with dynamic recoveryFactor buffer, current UTC month/day, 4 pillars, and human-friendly labels', () => {
    const tree = mountModal(
      <SpendDetailsModal
        isOpen={true}
        onClose={vi.fn()}
        spend={makeSpend()}
        models={SAMPLE_MODELS}
        onRefresh={vi.fn()}
      />
    );

    const allText = nodeText(tree.root);
    // Uses server-provided recoveryFactor ('1.30' -> +30%, never hardcoded 25%)
    expect(allText).toContain('Includes 30% fee & overhead buffer');
    expect(allText).toContain('Fee & Overhead Buffer (+30%)');
    expect(allText).toContain('$1.30');

    // KPI month (800M * 1.3 = $1.04) and day (500M * 1.3 = $0.65)
    expect(allText).toContain('$1.04');
    expect(allText).toContain('3 turns');
    expect(allText).toContain('$0.65');
    expect(allText).toContain('2 turns');

    // 4 cost pillars ($0.60 AI + $0.30 Tools + $0.10 Infra + $0.30 Buffer = $1.30)
    expect(allText).toContain('AI Models');
    expect(allText).toContain('$0.60');
    expect(allText).toContain('Places & Web Search');
    expect(allText).toContain('$0.30');
    expect(allText).toContain('Cloud Infrastructure');
    expect(allText).toContain('$0.10');
    expect(allText).toContain('All-in Lifetime Total');

    // Friendly feature labels & zero technical jargon
    expect(allText).toContain('Route Scout');
    expect(allText).toContain('Waypoint Alerts');
    expect(allText).toContain('Route Storage');
    expect(allText).not.toContain('nanos');
    expect(allText).not.toContain('copilot_alert');
    expect(allText).not.toContain('scout_chat');
    expect(allText).not.toContain('openrouter:');
  });

  it('displays unmetered AI warning when unmeteredAiCalls > 0', () => {
    const spend = makeSpend({
      totals: {
        ...makeSpend().totals,
        unmeteredAiCalls: 2,
      },
    });
    const tree = mountModal(
      <SpendDetailsModal
        isOpen={true}
        onClose={vi.fn()}
        spend={spend}
        models={SAMPLE_MODELS}
      />
    );

    expect(nodeText(tree.root)).toContain(
      '2 interrupted AI requests ended before final usage metadata arrived'
    );
  });

  it('switches across Overview history toggle, By Model, and Recent Activity pagination tabs', () => {
    const manyTurns = Array.from({ length: 30 }, (_, idx) =>
      makeTurn(idx + 1, {
        operation: idx === 0 ? 'scout_chat' : idx === 1 ? 'copilot_alert' : 'itinerary_storage',
        status: idx === 1 ? 'error' : idx === 2 ? 'aborted' : 'success',
        modelId: idx < 2 ? 'google/gemini-hydrogen-latest' : undefined,
        googlePlacesCalls: idx === 0 ? 2 : 0,
        braveSearchCalls: idx === 0 ? 1 : 0,
        totalCostNanos: idx === 2 ? 2_000_000 : 10_000_000,
      })
    );
    const spend = makeSpend({ recentTurns: manyTurns });
    const tree = mountModal(
      <SpendDetailsModal
        isOpen={true}
        onClose={vi.fn()}
        spend={spend}
        models={SAMPLE_MODELS}
      />
    );

    // Overview History toggle: Monthly -> Daily (14d)
    const monthlyBtn = tree.root.find((n) => n.type === 'button' && nodeText(n) === 'Monthly');
    const dailyBtn = tree.root.find((n) => n.type === 'button' && nodeText(n) === 'Daily (14d)');
    expect(monthlyBtn.props['aria-pressed']).toBe(true);
    expect(dailyBtn.props['aria-pressed']).toBe(false);

    act(() => {
      dailyBtn.props.onClick();
    });
    expect(
      tree.root.find((n) => n.type === 'button' && nodeText(n) === 'Daily (14d)').props['aria-pressed']
    ).toBe(true);

    // Switch to By Model tab
    const modelsTab = tree.root.find((n) => n.type === 'button' && n.props.role === 'tab' && nodeText(n) === 'By Model');
    act(() => {
      modelsTab.props.onClick();
    });
    const modelText = nodeText(tree.root);
    expect(modelText).toContain('Claude Haiku');
    expect(modelText).toContain('Gemini Hydrogen');
    expect(modelText).toContain('500 cached');
    expect(modelText).toContain('$0.78'); // 600M * 1.30 = $0.78
    expect(modelText).toContain('$0.52'); // 400M * 1.30 = $0.52
    expect(modelText.indexOf('Claude Haiku')).toBeLessThan(modelText.indexOf('Gemini Hydrogen'));
    expect(modelText).not.toContain('openrouter:');

    // Switch to Recent Activity tab & check 25/30 pagination
    const activityTab = tree.root.find(
      (n) => n.type === 'button' && n.props.role === 'tab' && nodeText(n) === 'Recent Activity'
    );
    act(() => {
      activityTab.props.onClick();
    });

    const activityPanel = tree.root.find((n) => n.props.role === 'tabpanel');
    const activityTextInitial = nodeText(activityPanel);
    expect(activityTextInitial).toContain('2 Places');
    expect(activityTextInitial).toContain('1 Web');
    expect(activityTextInitial).toContain('Completed');
    expect(activityTextInitial).toContain('Error');
    expect(activityTextInitial).toContain('Cancelled');
    expect(activityTextInitial).toContain('$0.01');
    expect(activityTextInitial).toContain('$0.0026');

    const showMoreBtn = tree.root.find(
      (n) => n.type === 'button' && nodeText(n) === 'Show more (5 remaining)'
    );
    act(() => {
      showMoreBtn.props.onClick();
    });
    expect(
      tree.root.findAll((n) => n.type === 'button' && nodeText(n).includes('Show more'))
    ).toHaveLength(0);
  });

  it('renders empty state when turns === 0', () => {
    const emptySpend = makeSpend({
      updatedAt: '',
      totals: makeBucket({ turns: 0 }),
      byMonth: {},
      byDay: {},
      byModel: {},
      byOperation: {},
      recentTurns: [],
      billing: {
        recoveryFactor: '1.25',
        rawTotalCostNanos: 0,
        rawTotalCostUsd: '0.000000',
        bufferCostNanos: 0,
        bufferCostUsd: '0.000000',
        billedTotalCostNanos: 0,
        billedTotalCostUsd: '0.000000',
      },
    });
    const tree = mountModal(
      <SpendDetailsModal
        isOpen={true}
        onClose={vi.fn()}
        spend={emptySpend}
        models={SAMPLE_MODELS}
      />
    );

    const text = nodeText(tree.root);
    expect(text).toContain('No recorded usage yet');
    expect(text).toContain('Includes 25% fee & overhead buffer');
    expect(text).toContain('$0.00');
  });

  it('renders loading indicator and error banner with Retry action', () => {
    const onRefresh = vi.fn();
    const loadingTree = mountModal(
      <SpendDetailsModal
        isOpen={true}
        onClose={vi.fn()}
        spend={null}
        models={SAMPLE_MODELS}
        isLoading={true}
      />
    );
    expect(loadingTree.root.findByProps({ role: 'status' })).toBeDefined();

    const errorTree = mountModal(
      <SpendDetailsModal
        isOpen={true}
        onClose={vi.fn()}
        spend={null}
        models={SAMPLE_MODELS}
        loadError="Spend ledger unavailable"
        onRefresh={onRefresh}
      />
    );
    const alert = errorTree.root.findByProps({ role: 'alert' });
    expect(nodeText(alert)).toContain('Spend ledger unavailable');
    const retryBtn = alert.find((n) => n.type === 'button' && nodeText(n) === 'Retry');
    act(() => {
      retryBtn.props.onClick();
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape key, backdrop click (stopping propagation on dialog), and restores prior focus on close', () => {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const previousFocus = { focus: vi.fn() };
    vi.stubGlobal('document', {
      activeElement: previousFocus,
      body: undefined,
      addEventListener: (type: string, cb: (event: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)?.add(cb);
      },
      removeEventListener: (type: string, cb: (event: unknown) => void) => {
        listeners.get(type)?.delete(cb);
      },
    });

    const onClose = vi.fn();
    const tree = mountModal(
      <SpendDetailsModal
        isOpen={true}
        onClose={onClose}
        spend={makeSpend()}
        models={SAMPLE_MODELS}
      />
    );

    const dialog = tree.root.findByProps({ role: 'dialog' });
    const stopPropagation = vi.fn();
    act(() => {
      dialog.props.onClick({ stopPropagation });
    });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    const backdrop = dialog.parent;
    expect(backdrop).not.toBeNull();
    act(() => {
      backdrop?.props.onClick();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    const preventDefault = vi.fn();
    act(() => {
      for (const listener of listeners.get('keydown') ?? []) {
        listener({ key: 'Escape', preventDefault });
      }
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(2);

    act(() => {
      tree.update(
        <SpendDetailsModal
          isOpen={false}
          onClose={onClose}
          spend={makeSpend()}
          models={SAMPLE_MODELS}
        />
      );
    });
    expect(previousFocus.focus).toHaveBeenCalledTimes(1);
  });
});
