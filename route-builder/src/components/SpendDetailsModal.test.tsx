import React from 'react';
import * as renderer from 'react-test-renderer';
import type { ReactTestInstance } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpendDetailsModal } from './SpendDetailsModal';
import { TEST_MOCK_MODELS } from '../test-helpers/aiFixtures';
import {
  makeEmptySpendResponse,
  makeSpendBucket,
  makeSpendResponse,
  makeSpendTurn,
} from '../test-helpers/spendFixtures';

vi.mock('react-dom', () => ({
  createPortal: (children: React.ReactNode) => children,
}));

const act = renderer.act;

function nodeText(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === 'string' ? child : nodeText(child)))
    .join('');
}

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

  afterEach(async () => {
    for (const tree of mounted) {
      await act(async () => {
        tree.unmount();
      });
    }
    mounted.length = 0;
  });

  it('derives dynamic recovery percentages, UTC current month/day totals, 4 pillars, unmetered warnings, and jargon-free labels', () => {
    const nowIso = new Date().toISOString();
    const utcMonth = nowIso.slice(0, 7);
    const utcDay = nowIso.slice(0, 10);

    const spend = makeSpendResponse({
      updatedAt: nowIso,
      recoveryFactor: '1.30',
      totals: {
        turns: 4,
        aiCalls: 5,
        unmeteredAiCalls: 2,
        inputTokens: 10000,
        outputTokens: 2500,
        googlePlacesCalls: 3,
        braveSearchCalls: 2,
        aiCostNanos: 600_000_000,
        toolCostNanos: 300_000_000,
        infraCostNanos: 100_000_000,
      },
      byMonth: { [utcMonth]: makeSpendBucket({ turns: 3, totalCostNanos: 800_000_000 }) },
      byDay: { [utcDay]: makeSpendBucket({ turns: 2, totalCostNanos: 500_000_000 }) },
      byOperation: {
        scout_chat: makeSpendBucket({ turns: 2, aiCalls: 2, totalCostNanos: 700_000_000 }),
        copilot_alert: makeSpendBucket({ turns: 1, aiCalls: 2, totalCostNanos: 200_000_000 }),
        itinerary_storage: makeSpendBucket({ turns: 1, totalCostNanos: 100_000_000 }),
      },
    });

    const tree = mountModal(
      <SpendDetailsModal
        isOpen={true}
        onClose={vi.fn()}
        spend={spend}
        models={TEST_MOCK_MODELS}
      />
    );

    const text = nodeText(tree.root);
    // Uses server-provided recoveryFactor ('1.30' -> +30%, never hardcoded 25%)
    expect(text).toContain('Includes 30% fee & overhead buffer');
    expect(text).toContain('Fee & Overhead Buffer (+30%)');
    expect(text).toContain('$1.30');
    expect(text).toContain('$1.04'); // UTC month: 800M * 1.3
    expect(text).toContain('$0.65'); // UTC day: 500M * 1.3
    expect(text).toContain('$0.60');
    expect(text).toContain('$0.30');
    expect(text).toContain('$0.10');
    expect(text).toContain('2 interrupted AI requests ended before final usage metadata arrived');

    expect(text).toContain('Route Scout');
    expect(text).toContain('Waypoint Alerts');
    expect(text).toContain('Route Storage');
    expect(text).not.toContain('nanos');
    expect(text).not.toContain('copilot_alert');
    expect(text).not.toContain('scout_chat');
    expect(text).not.toContain('openrouter:');
  });

  it('sorts By Model spend with catalog names and paginates Recent Activity beyond 25 turns', () => {
    const manyTurns = Array.from({ length: 30 }, (_, idx) =>
      makeSpendTurn(idx + 1, {
        operation: idx === 0 ? 'scout_chat' : idx === 1 ? 'copilot_alert' : 'itinerary_storage',
        status: idx === 1 ? 'error' : idx === 2 ? 'aborted' : 'success',
        modelId: idx < 2 ? 'google/gemini-4-hydrogen' : undefined,
        googlePlacesCalls: idx === 0 ? 2 : 0,
        braveSearchCalls: idx === 0 ? 1 : 0,
        totalCostNanos: idx === 2 ? 2_000_000 : 10_000_000,
      })
    );
    const spend = makeSpendResponse({
      recoveryFactor: '1.30',
      totals: { turns: 30, aiCalls: 5, aiCostNanos: 1_000_000_000 },
      byModel: {
        'openrouter:anthropic/claude-haiku-5.5': makeSpendBucket({
          turns: 2,
          aiCalls: 3,
          cacheReadInputTokens: 500,
          totalCostNanos: 600_000_000,
        }),
        'openrouter:google/gemini-4-hydrogen': makeSpendBucket({
          turns: 1,
          aiCalls: 2,
          totalCostNanos: 400_000_000,
        }),
      },
      recentTurns: manyTurns,
    });

    const tree = mountModal(
      <SpendDetailsModal
        isOpen={true}
        onClose={vi.fn()}
        spend={spend}
        models={TEST_MOCK_MODELS}
      />
    );

    const modelsTab = tree.root.find(
      (n) => n.type === 'button' && n.props.role === 'tab' && nodeText(n) === 'By Model'
    );
    act(() => modelsTab.props.onClick());
    const modelText = nodeText(tree.root);
    expect(modelText).toContain('Claude Haiku 5.5');
    expect(modelText).toContain('Gemini 4 Hydrogen');
    expect(modelText).toContain('$0.78');
    expect(modelText).toContain('$0.52');
    expect(modelText.indexOf('Claude Haiku 5.5')).toBeLessThan(
      modelText.indexOf('Gemini 4 Hydrogen')
    );

    const activityTab = tree.root.find(
      (n) => n.type === 'button' && n.props.role === 'tab' && nodeText(n) === 'Recent Activity'
    );
    act(() => activityTab.props.onClick());

    const activityText = nodeText(tree.root.find((n) => n.props.role === 'tabpanel'));
    expect(activityText).toContain('$0.01');
    expect(activityText).toContain('$0.0026');
    const showMoreBtn = tree.root.find(
      (n) => n.type === 'button' && nodeText(n) === 'Show more (5 remaining)'
    );
    act(() => showMoreBtn.props.onClick());
    expect(
      tree.root.findAll((n) => n.type === 'button' && nodeText(n).includes('Show more'))
    ).toHaveLength(0);
  });

  it('renders empty state and surfaces explicit error banner with Retry action', () => {
    const emptyTree = mountModal(
      <SpendDetailsModal
        isOpen={true}
        onClose={vi.fn()}
        spend={makeEmptySpendResponse()}
        models={TEST_MOCK_MODELS}
      />
    );
    expect(nodeText(emptyTree.root)).toContain('No recorded usage yet');

    const onRefresh = vi.fn();
    const errorTree = mountModal(
      <SpendDetailsModal
        isOpen={true}
        onClose={vi.fn()}
        spend={null}
        models={TEST_MOCK_MODELS}
        loadError="Spend ledger unavailable"
        onRefresh={onRefresh}
      />
    );
    const alert = errorTree.root.findByProps({ role: 'alert' });
    expect(nodeText(alert)).toContain('Spend ledger unavailable');
    act(() => {
      alert.find((n) => n.type === 'button' && nodeText(n) === 'Retry').props.onClick();
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('caps Daily (14d) history at the 14 newest UTC days', () => {
    const byDay: Record<string, ReturnType<typeof makeSpendBucket>> = {};
    for (let day = 1; day <= 16; day += 1) {
      const key = `2026-12-${String(day).padStart(2, '0')}`;
      byDay[key] = makeSpendBucket({ turns: 1, totalCostNanos: 1_000_000 });
    }

    const tree = mountModal(
      <SpendDetailsModal
        isOpen={true}
        onClose={vi.fn()}
        spend={makeSpendResponse({
          totals: { turns: 16, aiCostNanos: 16_000_000 },
          byDay,
        })}
        models={TEST_MOCK_MODELS}
      />
    );

    const dailyBtn = tree.root.find(
      (n) => n.type === 'button' && nodeText(n) === 'Daily (14d)'
    );
    act(() => dailyBtn.props.onClick());

    const text = nodeText(tree.root.find((n) => n.props.role === 'tabpanel'));
    expect(text).toContain('Dec 16, 2026');
    expect(text).toContain('Dec 3, 2026');
    expect(text).not.toContain('Dec 2, 2026');
    expect(text).not.toContain('Dec 1, 2026');
  });
});
