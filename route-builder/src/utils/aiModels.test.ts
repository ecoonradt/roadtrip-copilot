import { describe, it, expect } from 'vitest';
import { groupModelsByProvider } from './aiModels';
import type { AiModelOption } from '../types/ai';

describe('groupModelsByProvider', () => {
  it('groups models alphabetically by provider and sorts models naturally with US before Global', () => {
    const unsorted: AiModelOption[] = [
      { id: 'us.xai.grok-4.7', name: 'US xAI Grok 4.7', provider: 'xAI', description: '', role: 'both' },
      { id: 'global.amazon.nova-2-lite-v1:0', name: 'GLOBAL Amazon Nova 2 Lite', provider: 'Amazon', description: '', role: 'both' },
      { id: 'us.moonshotai.kimi-k3', name: 'US Moonshot AI Kimi K3', provider: 'Moonshot AI', description: '', role: 'both' },
      { id: 'us.amazon.nova-pro-v1:0', name: 'US Nova Pro', provider: 'Amazon', description: '', role: 'both' },
      { id: 'us.amazon.nova-2-lite-v1:0', name: 'US Amazon Nova 2 Lite', provider: 'Amazon', description: '', role: 'both' },
      { id: 'global.moonshotai.kimi-k3', name: 'Global Moonshot AI Kimi K3', provider: 'Moonshot AI', description: '', role: 'both' },
      { id: 'moonshotai.kimi-k2.5', name: 'Kimi K2.5', provider: 'Moonshot AI', description: '', role: 'both' },
      { id: 'us.amazon.nova-lite-v1:0', name: 'US Nova Lite', provider: 'Amazon', description: '', role: 'both' },
      { id: 'global.xai.grok-4.7', name: 'Global xAI Grok 4.7', provider: 'xAI', description: '', role: 'both' },
    ];

    const grouped = groupModelsByProvider(unsorted);

    expect(grouped.map((g) => g.provider)).toEqual(['Amazon', 'Moonshot AI', 'xAI']);
    expect(grouped[0].models.map((m) => m.id)).toEqual([
      'us.amazon.nova-2-lite-v1:0',
      'global.amazon.nova-2-lite-v1:0',
      'us.amazon.nova-lite-v1:0',
      'us.amazon.nova-pro-v1:0',
    ]);
    expect(grouped[1].models.map((m) => m.id)).toEqual([
      'moonshotai.kimi-k2.5',
      'us.moonshotai.kimi-k3',
      'global.moonshotai.kimi-k3',
    ]);
    expect(grouped[2].models.map((m) => m.id)).toEqual([
      'us.xai.grok-4.7',
      'global.xai.grok-4.7',
    ]);
  });

  it('places recommended models in a top Recommended group sorted by rank without duplicating them below', () => {
    const models: AiModelOption[] = [
      { id: 'us.amazon.nova-2-lite-v1:0', name: 'US Amazon Nova 2 Lite', provider: 'Amazon', description: '', role: 'both', recommended: true, recommendedRank: 6, recommendedBadge: 'Budget' },
      { id: 'global.amazon.nova-2-lite-v1:0', name: 'Global Amazon Nova 2 Lite', provider: 'Amazon', description: '', role: 'both' },
      { id: 'us.anthropic.claude-sonnet-5-5', name: 'US Anthropic Claude Sonnet 5.5', provider: 'Anthropic', description: '', role: 'both', recommended: true, recommendedRank: 1, recommendedBadge: 'Best Overall' },
      { id: 'us.moonshotai.kimi-k3', name: 'US Moonshot AI Kimi K3', provider: 'Moonshot AI', description: '', role: 'both', recommended: true, recommendedRank: 3, recommendedBadge: 'Thorough Research' },
    ];

    const grouped = groupModelsByProvider(models);

    expect(grouped.map((g) => g.provider)).toEqual(['Recommended', 'Amazon']);
    expect(grouped[0].models.map((m) => m.id)).toEqual([
      'us.anthropic.claude-sonnet-5-5',
      'us.moonshotai.kimi-k3',
      'us.amazon.nova-2-lite-v1:0',
    ]);
    // Non-recommended Global Nova stays under Amazon; Anthropic & Moonshot AI had no other models so no empty groups
    expect(grouped[1].models.map((m) => m.id)).toEqual(['global.amazon.nova-2-lite-v1:0']);
  });
});
