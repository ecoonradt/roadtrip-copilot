import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsModal } from './SettingsModal';
import { TEST_MOCK_MODELS, setupBrowserTestGlobals } from '../test-helpers/aiFixtures';

vi.mock('react-dom', async () => {
  const actual = await vi.importActual<typeof import('react-dom')>('react-dom');
  return {
    ...actual,
    createPortal: (children: React.ReactNode) => children,
  };
});

const mounted: ReactTestRenderer[] = [];

function mount(element: React.ReactElement): ReactTestRenderer {
  let inst!: ReactTestRenderer;
  act(() => {
    inst = create(element);
  });
  mounted.push(inst);
  return inst;
}

function text(node: ReactTestInstance): string {
  return node.children.map((c) => (typeof c === 'string' ? c : text(c))).join('');
}

describe('SettingsModal', () => {
  beforeEach(() => {
    setupBrowserTestGlobals();
  });

  afterEach(() => {
    act(() => {
      mounted.splice(0).forEach((inst) => inst.unmount());
    });
    vi.unstubAllGlobals();
  });

  it('supports searching, provider filtering, price sorting, and provider grouping toggle', () => {
    const app = mount(
      <SettingsModal
        isOpen={true}
        onClose={vi.fn()}
        models={TEST_MOCK_MODELS}
        enabledModelIds={['google/gemini-4-hydrogen', 'anthropic/claude-haiku-5.5']}
        defaultEnabledModelIds={['google/gemini-4-hydrogen', 'anthropic/claude-haiku-5.5']}
        onSave={vi.fn()}
      />
    );

    // Search filters down to matching model
    const searchInput = app.root.findByProps({ 'aria-label': 'Search models' });
    act(() => {
      searchInput.props.onChange({ target: { value: 'grok' } });
    });
    const checkboxesAfterSearch = app.root.findAll(
      (n) => n.type === 'input' && n.props.type === 'checkbox' && String(n.props['aria-label'] || '').startsWith('Enable ')
    );
    expect(checkboxesAfterSearch.map((c) => c.props['aria-label'])).toEqual(['Enable Grok 4.7']);

    // Clear search and filter by provider
    act(() => {
      searchInput.props.onChange({ target: { value: '' } });
    });
    const providerSelect = app.root.findByProps({ 'aria-label': 'Filter by provider' });
    act(() => {
      providerSelect.props.onChange({ target: { value: 'Google' } });
    });
    const googleCheckboxes = app.root.findAll(
      (n) => n.type === 'input' && n.props.type === 'checkbox' && String(n.props['aria-label'] || '').startsWith('Enable ')
    );
    expect(googleCheckboxes.map((c) => c.props['aria-label'])).toEqual([
      'Enable Gemini 4 Hydrogen',
      'Enable Gemini 3.8 Flash',
      'Enable Gemini 4 Neon',
    ]);

    // Switching sort to price-asc automatically ungroups by provider for flat comparison
    act(() => {
      providerSelect.props.onChange({ target: { value: 'all' } });
    });
    const groupCheckbox = app.root.findByProps({ 'aria-label': 'Group by provider' });
    expect(groupCheckbox.props.checked).toBe(true);

    const sortSelect = app.root.findByProps({ 'aria-label': 'Sort models' });
    act(() => {
      sortSelect.props.onChange({ target: { value: 'price-asc' } });
    });
    expect(app.root.findByProps({ 'aria-label': 'Group by provider' }).props.checked).toBe(false);

    const sortedLabels = app.root
      .findAll(
        (n) => n.type === 'input' && n.props.type === 'checkbox' && String(n.props['aria-label'] || '').startsWith('Enable ')
      )
      .map((c) => c.props['aria-label']);
    expect(sortedLabels[0]).toBe('Enable Llama 4 Text');
    expect(sortedLabels[sortedLabels.length - 1]).toBe('Enable Claude Opus 5.5');
  });

  it('requires at least one Scout-capable and one Copywriter-capable model and supports reset to defaults', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    const app = mount(
      <SettingsModal
        isOpen={true}
        onClose={onClose}
        models={TEST_MOCK_MODELS}
        enabledModelIds={['google/gemini-4-hydrogen']}
        defaultEnabledModelIds={['google/gemini-4-hydrogen', 'anthropic/claude-haiku-5.5']}
        onSave={onSave}
      />
    );

    // Unchecking the only enabled model disables Save changes
    const hydrogenCheckbox = app.root.findByProps({ 'aria-label': 'Enable Gemini 4 Hydrogen' });
    act(() => {
      hydrogenCheckbox.props.onChange();
    });
    const saveButton = app.root.find(
      (n) => n.type === 'button' && text(n).includes('Save changes')
    );
    expect(saveButton.props.disabled).toBe(true);

    // Enable only a copywriter-only model -> still blocked because no Scout model
    const llamaCheckbox = app.root.findByProps({ 'aria-label': 'Enable Llama 4 Text' });
    act(() => {
      llamaCheckbox.props.onChange();
    });
    expect(
      app.root.find((n) => n.type === 'button' && text(n).includes('Save changes')).props.disabled
    ).toBe(true);

    // Reset to defaults restores valid set and saves cleanly
    const resetButton = app.root.find(
      (n) => n.type === 'button' && text(n).includes('Reset to defaults')
    );
    act(() => {
      resetButton.props.onClick();
    });

    const saveEnabled = app.root.find(
      (n) => n.type === 'button' && text(n).includes('Save changes')
    );
    expect(saveEnabled.props.disabled).toBe(false);

    await act(async () => {
      await saveEnabled.props.onClick();
    });

    expect(onSave).toHaveBeenCalledWith([
      'google/gemini-4-hydrogen',
      'anthropic/claude-haiku-5.5',
    ]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('surfaces save errors without closing the modal', async () => {
    const onSave = vi.fn().mockRejectedValue(new Error('Network timeout saving settings'));
    const onClose = vi.fn();

    const app = mount(
      <SettingsModal
        isOpen={true}
        onClose={onClose}
        models={TEST_MOCK_MODELS}
        enabledModelIds={['google/gemini-4-hydrogen', 'anthropic/claude-haiku-5.5']}
        onSave={onSave}
      />
    );

    const saveButton = app.root.find(
      (n) => n.type === 'button' && text(n).includes('Save changes')
    );
    await act(async () => {
      await saveButton.props.onClick();
    });

    const alert = app.root.findByProps({ role: 'alert' });
    expect(text(alert)).toContain('Network timeout saving settings');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('preserves unsaved draft edits when enabledModelIds prop identity changes while open', () => {
    const app = mount(
      <SettingsModal
        isOpen={true}
        onClose={vi.fn()}
        models={TEST_MOCK_MODELS}
        enabledModelIds={['google/gemini-4-hydrogen', 'anthropic/claude-haiku-5.5']}
        onSave={vi.fn()}
      />
    );

    const grokCheckbox = app.root.findByProps({ 'aria-label': 'Enable Grok 4.7' });
    act(() => {
      grokCheckbox.props.onChange();
    });
    expect(app.root.findByProps({ 'aria-label': 'Enable Grok 4.7' }).props.checked).toBe(true);

    // Parent re-renders with a new array reference while modal stays open
    act(() => {
      app.update(
        <SettingsModal
          isOpen={true}
          onClose={vi.fn()}
          models={TEST_MOCK_MODELS}
          enabledModelIds={['google/gemini-4-hydrogen', 'anthropic/claude-haiku-5.5']}
          onSave={vi.fn()}
        />
      );
    });

    expect(app.root.findByProps({ 'aria-label': 'Enable Grok 4.7' }).props.checked).toBe(true);
  });

  it('pauses saving when loadError is present, retries loading, and syncs draft once recovered', () => {
    const onRetryLoad = vi.fn();
    const app = mount(
      <SettingsModal
        isOpen={true}
        onClose={vi.fn()}
        models={TEST_MOCK_MODELS}
        enabledModelIds={['google/gemini-4-hydrogen', 'anthropic/claude-haiku-5.5']}
        onSave={vi.fn()}
        loadError="Settings service offline"
        onRetryLoad={onRetryLoad}
      />
    );

    const saveButton = app.root.find(
      (n) => n.type === 'button' && text(n).includes('Save changes')
    );
    expect(saveButton.props.disabled).toBe(true);
    expect(text(app.root.findByProps({ role: 'alert' }))).toContain('Settings service offline');

    const retryButton = app.root.find(
      (n) => n.type === 'button' && text(n) === 'Retry'
    );
    act(() => {
      retryButton.props.onClick();
    });
    expect(onRetryLoad).toHaveBeenCalledTimes(1);

    // Once Retry resolves with real saved models, draft refreshes and Save unlocks
    act(() => {
      app.update(
        <SettingsModal
          isOpen={true}
          onClose={vi.fn()}
          models={TEST_MOCK_MODELS}
          enabledModelIds={['google/gemini-4-hydrogen', 'anthropic/claude-haiku-5.5', 'x-ai/grok-4.7']}
          onSave={vi.fn()}
          loadError={null}
          onRetryLoad={onRetryLoad}
        />
      );
    });

    expect(app.root.findByProps({ 'aria-label': 'Enable Grok 4.7' }).props.checked).toBe(true);
    expect(
      app.root.find((n) => n.type === 'button' && text(n).includes('Save changes')).props.disabled
    ).toBe(false);
  });

  it('uses vendor-neutral copy when unavailable and supports Escape dismissal only when idle', () => {
    const onClose = vi.fn();
    const app = mount(
      <SettingsModal
        isOpen={true}
        onClose={onClose}
        models={[]}
        enabledModelIds={[]}
        onSave={vi.fn()}
        aiAvailable={false}
        aiMessage="AI configuration missing."
      />
    );

    const modalText = text(app.root);
    expect(modalText).toContain('Choose which AI models appear');
    expect(modalText).not.toContain('OpenRouter');
    expect(modalText).toContain('AI configuration missing.');

    const esc = new Event('keydown', { cancelable: true });
    Object.defineProperty(esc, 'key', { value: 'Escape' });
    act(() => {
      document.dispatchEvent(esc);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps enabled models sorted first inside grouped non-recommended provider sections', () => {
    const app = mount(
      <SettingsModal
        isOpen={true}
        onClose={vi.fn()}
        models={TEST_MOCK_MODELS}
        enabledModelIds={['google/gemini-4-hydrogen', 'google/gemini-4-neon']}
        onSave={vi.fn()}
      />
    );

    const providerSelect = app.root.findByProps({ 'aria-label': 'Filter by provider' });
    act(() => {
      providerSelect.props.onChange({ target: { value: 'Google' } });
    });

    // In Google group under recommended sort, Gemini 4 Hydrogen is in Recommended; Gemini 4 Neon (enabled) must precede Gemini 3.8 Flash (disabled)
    const labels = app.root
      .findAll(
        (n) => n.type === 'input' && n.props.type === 'checkbox' && String(n.props['aria-label'] || '').startsWith('Enable ')
      )
      .map((c) => c.props['aria-label']);
    expect(labels).toEqual([
      'Enable Gemini 4 Hydrogen',
      'Enable Gemini 4 Neon',
      'Enable Gemini 3.8 Flash',
    ]);
  });

  it('disables editing and saving while isLoading is true and hydrates draft once settings arrive', () => {
    const app = mount(
      <SettingsModal
        isOpen={true}
        onClose={vi.fn()}
        models={TEST_MOCK_MODELS}
        enabledModelIds={['google/gemini-4-hydrogen', 'anthropic/claude-haiku-5.5']}
        onSave={vi.fn()}
        isLoading={true}
      />
    );

    expect(text(app.root.findByProps({ role: 'status' }))).toContain('Loading your saved model settings');
    expect(
      app.root.find((n) => n.type === 'button' && text(n).includes('Save changes')).props.disabled
    ).toBe(true);
    expect(app.root.findByProps({ 'aria-label': 'Enable Grok 4.7' }).props.disabled).toBe(true);

    act(() => {
      app.update(
        <SettingsModal
          isOpen={true}
          onClose={vi.fn()}
          models={TEST_MOCK_MODELS}
          enabledModelIds={['google/gemini-4-hydrogen', 'x-ai/grok-4.7']}
          onSave={vi.fn()}
          isLoading={false}
        />
      );
    });

    expect(app.root.findByProps({ 'aria-label': 'Enable Grok 4.7' }).props.checked).toBe(true);
    expect(app.root.findByProps({ 'aria-label': 'Enable Claude Haiku 5.5' }).props.checked).toBe(false);
    expect(
      app.root.find((n) => n.type === 'button' && text(n).includes('Save changes')).props.disabled
    ).toBe(false);
  });

  it('caps initial DOM model list at 60 rows with Show more / Show all and searches across the full catalog', () => {
    const manyModels = Array.from({ length: 75 }, (_, i) => ({
      id: `vendor/model-${String(i + 1).padStart(2, '0')}`,
      name: `Model ${String(i + 1).padStart(2, '0')}`,
      provider: 'Vendor',
      description: `Synthetic test model #${i + 1}`,
      role: 'both' as const,
      supportsTools: true,
      contextLength: 128_000,
      pricing: { inputPerMillionUsd: 0.5, outputPerMillionUsd: 1.0 },
      recommended: false,
    }));

    const app = mount(
      <SettingsModal
        isOpen={true}
        onClose={vi.fn()}
        models={manyModels}
        enabledModelIds={manyModels.map((m) => m.id)}
        onSave={vi.fn().mockResolvedValue(undefined)}
      />
    );

    const checkboxes = () =>
      app.root.findAll(
        (n) =>
          n.type === 'input' &&
          n.props.type === 'checkbox' &&
          String(n.props['aria-label'] ?? '').startsWith('Enable ')
      );
    expect(checkboxes()).toHaveLength(60);

    const showMoreBtn = app.root.find(
      (n) => n.type === 'button' && text(n).includes('Show more (15 remaining)')
    );
    expect(app.root.find((n) => n.type === 'button' && text(n).includes('Show all (75)'))).toBeDefined();

    // Searching finds item #75 even while collapsed to 60 rows
    const searchInput = app.root.findByProps({ type: 'text' });
    act(() => {
      searchInput.props.onChange({ target: { value: 'Model 75' } });
    });
    expect(checkboxes()).toHaveLength(1);
    expect(app.root.findByProps({ 'aria-label': 'Enable Model 75' })).toBeDefined();

    // Clearing search returns to 60 and clicking Show more reveals all 75
    act(() => {
      searchInput.props.onChange({ target: { value: '' } });
    });
    expect(checkboxes()).toHaveLength(60);

    const freshShowMoreBtn = app.root.find(
      (n) => n.type === 'button' && text(n).includes('Show more (15 remaining)')
    );
    act(() => {
      freshShowMoreBtn.props.onClick();
    });
    expect(checkboxes()).toHaveLength(75);
  });
});
