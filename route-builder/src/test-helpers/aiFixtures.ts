import { vi } from 'vitest';
import type { AiModelOption } from '../types/ai';

export const TEST_MOCK_MODELS: AiModelOption[] = [
  {
    id: 'google/gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    provider: 'Google',
    description: 'High-efficiency frontier multimodal corridor model',
    role: 'both',
    supportsTools: true,
    contextLength: 1_048_576,
    pricing: { inputPerMillionUsd: 1.5, outputPerMillionUsd: 7.5 },
    recommended: true,
    recommendedRank: 1,
    recommendedBadge: 'Best Overall',
  },
  {
    id: 'anthropic/claude-haiku-5.5',
    name: 'Claude Haiku 5.5',
    provider: 'Anthropic',
    description: 'Fast, low-latency alert copywriter',
    role: 'both',
    supportsTools: true,
    contextLength: 200_000,
    pricing: { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.5 },
    recommended: true,
    recommendedRank: 6,
    recommendedBadge: 'Fast Copywriter',
  },
  {
    id: 'anthropic/claude-sonnet-5.5',
    name: 'Claude Sonnet 5.5',
    provider: 'Anthropic',
    description: 'Frontier agentic tool use & route planning',
    role: 'both',
    supportsTools: true,
    contextLength: 200_000,
    pricing: { inputPerMillionUsd: 2.0, outputPerMillionUsd: 10.0 },
    recommended: true,
    recommendedRank: 2,
    recommendedBadge: 'Deep Planning',
  },
  {
    id: 'openai/gpt-6.2-sol',
    name: 'GPT-6.2 Sol',
    provider: 'OpenAI',
    description: 'Balanced frontier reasoning & corridor logistics',
    role: 'both',
    supportsTools: true,
    contextLength: 1_050_000,
    pricing: { inputPerMillionUsd: 2.0, outputPerMillionUsd: 10.0 },
    recommended: true,
    recommendedRank: 3,
    recommendedBadge: 'Strong Reasoning',
  },
  {
    id: 'x-ai/grok-4.7',
    name: 'Grok 4.7',
    provider: 'xAI',
    description: 'Long-horizon agentic workflow engine',
    role: 'both',
    supportsTools: true,
    contextLength: 256_000,
    pricing: { inputPerMillionUsd: 2.0, outputPerMillionUsd: 6.0 },
    recommended: true,
    recommendedRank: 4,
    recommendedBadge: 'Fast & Capable',
  },
  {
    id: 'openai/gpt-6-luna',
    name: 'GPT-6 Luna',
    provider: 'OpenAI',
    description: 'Ultra-fast, low-cost alert copywriting & daily turns',
    role: 'both',
    supportsTools: true,
    contextLength: 1_100_000,
    pricing: { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.5 },
  },
  {
    id: 'google/gemini-3.8-flash',
    name: 'Gemini 3.8 Flash',
    provider: 'Google',
    description: 'Fast multimodal model with 1M context',
    role: 'both',
    supportsTools: true,
    contextLength: 1_048_576,
    pricing: { inputPerMillionUsd: 0.75, outputPerMillionUsd: 3.75 },
  },
  {
    id: 'google/gemini-4-neon',
    name: 'Gemini 4 Neon',
    provider: 'Google',
    description: 'Heavyweight reasoning engine for complex multi-day trips',
    role: 'scout',
    supportsTools: true,
    contextLength: 1_048_576,
    pricing: { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 },
  },
  {
    id: 'anthropic/claude-opus-5.5',
    name: 'Claude Opus 5.5',
    provider: 'Anthropic',
    description: 'Flagship multi-day architect & complex synthesis',
    role: 'scout',
    supportsTools: true,
    contextLength: 200_000,
    pricing: { inputPerMillionUsd: 15.0, outputPerMillionUsd: 75.0 },
  },
  {
    id: 'deepseek/deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    provider: 'DeepSeek',
    description: 'High-efficiency open-weight corridor analysis',
    role: 'both',
    supportsTools: true,
    contextLength: 128_000,
    pricing: { inputPerMillionUsd: 0.3, outputPerMillionUsd: 1.2 },
    recommended: true,
    recommendedRank: 5,
    recommendedBadge: 'Best Value',
  },
  {
    id: 'moonshotai/kimi-k3.1-pro',
    name: 'Kimi K3.1 Pro',
    provider: 'Moonshot AI',
    description: 'Long-context open-weight reasoning model',
    role: 'both',
    supportsTools: true,
    contextLength: 1_000_000,
    pricing: { inputPerMillionUsd: 0.24, outputPerMillionUsd: 8.15 },
  },
  {
    id: 'meta-llama/llama-4-copywriter',
    name: 'Llama 4 Text',
    provider: 'Meta',
    description: 'Lightweight text-only model for copywriting',
    role: 'copywriter',
    supportsTools: false,
    contextLength: 128_000,
    pricing: { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.3 },
  },
];

export function setupBrowserTestGlobals(storageEntries?: Map<string, string>): void {
  if (storageEntries) {
    storageEntries.clear();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storageEntries.get(key) ?? null,
      setItem: (key: string, value: string) => storageEntries.set(key, value),
      removeItem: (key: string) => storageEntries.delete(key),
    });
  }

  const documentStub = new EventTarget();
  Object.assign(documentStub, { body: { style: {} } });
  vi.stubGlobal('document', documentStub);

  const windowStub = new EventTarget();
  Object.assign(windowStub, {
    location: { href: 'http://localhost:5173' },
    speechSynthesis: { cancel: vi.fn(), speak: vi.fn() },
  });
  vi.stubGlobal('window', windowStub);
}
