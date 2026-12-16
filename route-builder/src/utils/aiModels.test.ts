import { describe, it, expect } from 'vitest';
import { groupModelsByProvider } from './aiModels';
import type { AiModelOption } from '../types/ai';

describe('groupModelsByProvider', () => {
  it('groups models alphabetically by provider and sorts models naturally by name', () => {
    const unsorted: AiModelOption[] = [
      { id: 'x-ai/grok-4.7', name: 'Grok 4.7', provider: 'xAI', description: '', role: 'both' },
      { id: 'google/gemini-4-neon', name: 'Gemini 4 Neon', provider: 'Google', description: '', role: 'both' },
      { id: 'moonshotai/kimi-k3.1-pro', name: 'Kimi K3.1 Pro', provider: 'Moonshot AI', description: '', role: 'both' },
      { id: 'google/gemini-3.8-flash', name: 'Gemini 3.8 Flash', provider: 'Google', description: '', role: 'both' },
      { id: 'google/gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', provider: 'Google', description: '', role: 'both' },
      { id: 'moonshotai/kimi-k2.5', name: 'Kimi K2.5', provider: 'Moonshot AI', description: '', role: 'both' },
    ];

    const grouped = groupModelsByProvider(unsorted);

    expect(grouped.map((g) => g.provider)).toEqual(['Google', 'Moonshot AI', 'xAI']);
    expect(grouped[0].models.map((m) => m.id)).toEqual([
      'google/gemini-3.8-flash',
      'google/gemini-4-hydrogen',
      'google/gemini-4-neon',
    ]);
    expect(grouped[1].models.map((m) => m.id)).toEqual([
      'moonshotai/kimi-k2.5',
      'moonshotai/kimi-k3.1-pro',
    ]);
    expect(grouped[2].models.map((m) => m.id)).toEqual(['x-ai/grok-4.7']);
  });

  it('places recommended models in a top Recommended group sorted by rank without duplicating them below', () => {
    const models: AiModelOption[] = [
      {
        id: 'anthropic/claude-haiku-5.5',
        name: 'Claude Haiku 5.5',
        provider: 'Anthropic',
        description: '',
        role: 'both',
        recommended: true,
        recommendedRank: 6,
        recommendedBadge: 'Fast Copywriter',
      },
      {
        id: 'google/gemini-4-neon',
        name: 'Gemini 4 Neon',
        provider: 'Google',
        description: '',
        role: 'both',
      },
      {
        id: 'google/gemini-4-hydrogen',
        name: 'Gemini 4 Hydrogen',
        provider: 'Google',
        description: '',
        role: 'both',
        recommended: true,
        recommendedRank: 1,
        recommendedBadge: 'Best Overall',
      },
      {
        id: 'anthropic/claude-sonnet-5.5',
        name: 'Claude Sonnet 5.5',
        provider: 'Anthropic',
        description: '',
        role: 'both',
        recommended: true,
        recommendedRank: 2,
        recommendedBadge: 'Deep Planning',
      },
    ];

    const grouped = groupModelsByProvider(models);

    expect(grouped.map((g) => g.provider)).toEqual(['Recommended', 'Google']);
    expect(grouped[0].models.map((m) => m.id)).toEqual([
      'google/gemini-4-hydrogen',
      'anthropic/claude-sonnet-5.5',
      'anthropic/claude-haiku-5.5',
    ]);
    expect(grouped[1].models.map((m) => m.id)).toEqual(['google/gemini-4-neon']);

    const strictlyByProvider = groupModelsByProvider(models, { includeRecommended: false });
    expect(strictlyByProvider.map((g) => g.provider)).toEqual(['Anthropic', 'Google']);
    expect(strictlyByProvider[0].models.map((m) => m.id)).toEqual([
      'anthropic/claude-haiku-5.5',
      'anthropic/claude-sonnet-5.5',
    ]);
    expect(strictlyByProvider[1].models.map((m) => m.id)).toEqual([
      'google/gemini-4-hydrogen',
      'google/gemini-4-neon',
    ]);
  });
});
