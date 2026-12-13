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

function sectionContainer(app: ReactTestRenderer, sectionName: string): ReactTestInstance {
  return app.root.find((n) => n.type === 'section' && n.props['aria-label'] === sectionName);
}

function checkboxInSection(
  app: ReactTestRenderer,
  sectionName: string,
  ariaLabel: string
): ReactTestInstance {
  return sectionContainer(app, sectionName).findByProps({ 'aria-label': ariaLabel });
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
      'Enable Gemini 3.8 Flash',
      'Enable Gemini 4 Hydrogen',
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
        serverDefaultScoutModelId="google/gemini-4-hydrogen"
        serverDefaultCopywriterModelId="anthropic/claude-haiku-5.5"
        onSave={onSave}
      />
    );

    // Unchecking the only enabled model disables Save changes
    const hydrogenCheckbox = checkboxInSection(app, 'App Recommendations', 'Enable Gemini 4 Hydrogen');
    act(() => {
      hydrogenCheckbox.props.onChange();
    });
    const saveButton = app.root.find(
      (n) => n.type === 'button' && text(n).includes('Save changes')
    );
    expect(saveButton.props.disabled).toBe(true);

    // App Recommendations & Google are expanded; Meta is collapsed because none of its models are enabled/default.
    const metaHeader = app.root.find(
      (n) => n.type === 'button' && text(n).includes('Meta')
    );
    expect(metaHeader.props['aria-expanded']).toBe(false);
    act(() => {
      metaHeader.props.onClick();
    });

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

    expect(onSave).toHaveBeenCalledWith({
      enabledModelIds: [
        'google/gemini-4-hydrogen',
        'anthropic/claude-haiku-5.5',
      ],
      scoutModelId: 'google/gemini-4-hydrogen',
      copywriterModelId: 'anthropic/claude-haiku-5.5',
    });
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

    // Grok 4.7 is inside App Recommendations (expanded because Gemini 4 Hydrogen is enabled)
    const grokCheckbox = checkboxInSection(app, 'App Recommendations', 'Enable Grok 4.7');
    act(() => {
      grokCheckbox.props.onChange();
    });
    expect(checkboxInSection(app, 'App Recommendations', 'Enable Grok 4.7').props.checked).toBe(true);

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

    expect(checkboxInSection(app, 'App Recommendations', 'Enable Grok 4.7').props.checked).toBe(true);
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

    expect(checkboxInSection(app, 'App Recommendations', 'Enable Grok 4.7').props.checked).toBe(true);
    expect(checkboxInSection(app, 'xAI', 'Enable Grok 4.7').props.checked).toBe(true);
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
    expect(modalText).toContain('Choose your default models and which models appear');
    expect(modalText).not.toContain('OpenRouter');
    expect(modalText).toContain('AI configuration missing.');

    const esc = new Event('keydown', { cancelable: true });
    Object.defineProperty(esc, 'key', { value: 'Escape' });
    act(() => {
      document.dispatchEvent(esc);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps row order stable on toggle, shows recommended models in both App Recommendations and provider sections, and renders unified containers', () => {
    const app = mount(
      <SettingsModal
        isOpen={true}
        onClose={vi.fn()}
        models={TEST_MOCK_MODELS}
        enabledModelIds={['google/gemini-4-hydrogen', 'google/gemini-4-neon']}
        onSave={vi.fn()}
      />
    );

    // Group by provider toggle has no redundant icon
    const groupCheckbox = app.root.findByProps({ 'aria-label': 'Group by provider' });
    const groupLabel = groupCheckbox.parent;
    expect(groupLabel).toBeDefined();
    expect(groupLabel!.findAll((n) => n.type === 'svg')).toHaveLength(0);

    // App Recommendations header clearly indicates curated picks ordered by recommendedRank,
    // while provider sections stay strictly alphabetical even when models are recommended
    const appRecSection = sectionContainer(app, 'App Recommendations');
    expect(text(appRecSection)).toContain('Curated picks');
    expect(checkboxInSection(app, 'App Recommendations', 'Enable Gemini 4 Hydrogen').props.checked).toBe(true);
    const appRecLabels = appRecSection
      .findAll(
        (n) =>
          n.type === 'input' &&
          n.props.type === 'checkbox' &&
          String(n.props['aria-label'] || '').startsWith('Enable ')
      )
      .map((c) => c.props['aria-label']);
    expect(appRecLabels).toEqual([
      'Enable Gemini 4 Hydrogen',
      'Enable Claude Sonnet 5.5',
      'Enable GPT-6.2 Sol',
      'Enable Grok 4.7',
      'Enable DeepSeek V4.1 Flash',
      'Enable Claude Haiku 5.5',
    ]);

    const googleLabelsBefore = sectionContainer(app, 'Google')
      .findAll(
        (n) =>
          n.type === 'input' &&
          n.props.type === 'checkbox' &&
          String(n.props['aria-label'] || '').startsWith('Enable ')
      )
      .map((c) => c.props['aria-label']);
    expect(googleLabelsBefore).toEqual([
      'Enable Gemini 3.8 Flash',
      'Enable Gemini 4 Hydrogen',
      'Enable Gemini 4 Neon',
    ]);

    // Unchecking Gemini 4 Neon and checking Gemini 3.8 Flash keeps Google section order unchanged and syncs App Recommendations
    act(() => {
      checkboxInSection(app, 'Google', 'Enable Gemini 4 Neon').props.onChange();
      checkboxInSection(app, 'Google', 'Enable Gemini 3.8 Flash').props.onChange();
      checkboxInSection(app, 'Google', 'Enable Gemini 4 Hydrogen').props.onChange();
    });
    expect(checkboxInSection(app, 'App Recommendations', 'Enable Gemini 4 Hydrogen').props.checked).toBe(false);

    const googleLabelsAfter = sectionContainer(app, 'Google')
      .findAll(
        (n) =>
          n.type === 'input' &&
          n.props.type === 'checkbox' &&
          String(n.props['aria-label'] || '').startsWith('Enable ')
      )
      .map((c) => c.props['aria-label']);
    expect(googleLabelsAfter).toEqual([
      'Enable Gemini 3.8 Flash',
      'Enable Gemini 4 Hydrogen',
      'Enable Gemini 4 Neon',
    ]);

    // Expand Anthropic and verify recommended models (Haiku / Sonnet) sort alphabetically with Opus rather than floating above it
    const anthropicToggle = sectionContainer(app, 'Anthropic').find(
      (n) => n.type === 'button' && n.props['aria-expanded'] !== undefined
    );
    act(() => {
      anthropicToggle.props.onClick();
    });
    const anthropicLabels = sectionContainer(app, 'Anthropic')
      .findAll(
        (n) =>
          n.type === 'input' &&
          n.props.type === 'checkbox' &&
          String(n.props['aria-label'] || '').startsWith('Enable ')
      )
      .map((c) => c.props['aria-label']);
    expect(anthropicLabels).toEqual([
      'Enable Claude Haiku 5.5',
      'Enable Claude Opus 5.5',
      'Enable Claude Sonnet 5.5',
    ]);

    // Filtering to a single provider omits App Recommendations so each model renders once
    const providerSelect = app.root.findByProps({ 'aria-label': 'Filter by provider' });
    act(() => {
      providerSelect.props.onChange({ target: { value: 'Google' } });
    });
    expect(
      app.root.findAll((n) => n.type === 'section' && n.props['aria-label'] === 'App Recommendations')
    ).toHaveLength(0);
    const filteredLabels = app.root
      .findAll(
        (n) => n.type === 'input' && n.props.type === 'checkbox' && String(n.props['aria-label'] || '').startsWith('Enable ')
      )
      .map((c) => c.props['aria-label']);
    expect(filteredLabels).toEqual([
      'Enable Gemini 3.8 Flash',
      'Enable Gemini 4 Hydrogen',
      'Enable Gemini 4 Neon',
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
    expect(checkboxInSection(app, 'App Recommendations', 'Enable Grok 4.7').props.disabled).toBe(true);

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

    expect(checkboxInSection(app, 'App Recommendations', 'Enable Grok 4.7').props.checked).toBe(true);
    expect(checkboxInSection(app, 'App Recommendations', 'Enable Claude Haiku 5.5').props.checked).toBe(false);
    expect(
      app.root.find((n) => n.type === 'button' && text(n).includes('Save changes')).props.disabled
    ).toBe(false);
  });

  it('supports default Scout & Copywriter selectors, fallback when unchecked, and reset to server defaults', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    const app = mount(
      <SettingsModal
        isOpen={true}
        onClose={onClose}
        models={TEST_MOCK_MODELS}
        enabledModelIds={[
          'google/gemini-4-hydrogen',
          'anthropic/claude-haiku-5.5',
          'anthropic/claude-sonnet-5.5',
        ]}
        defaultEnabledModelIds={[
          'google/gemini-4-hydrogen',
          'anthropic/claude-haiku-5.5',
        ]}
        defaultScoutModelId="anthropic/claude-sonnet-5.5"
        defaultCopywriterModelId="anthropic/claude-haiku-5.5"
        serverDefaultScoutModelId="google/gemini-4-hydrogen"
        serverDefaultCopywriterModelId="anthropic/claude-haiku-5.5"
        onSave={onSave}
      />
    );

    const defaultScoutSelect = app.root.findByProps({ 'aria-label': 'Default Route Scout Model' });
    const defaultCopywriterSelect = app.root.findByProps({
      'aria-label': 'Default Alerts & Titles Model',
    });
    expect(defaultScoutSelect.props.value).toBe('anthropic/claude-sonnet-5.5');
    expect(defaultCopywriterSelect.props.value).toBe('anthropic/claude-haiku-5.5');

    // Change default copywriter to claude-sonnet-5.5
    act(() => {
      defaultCopywriterSelect.props.onChange({ target: { value: 'anthropic/claude-sonnet-5.5' } });
    });
    expect(
      app.root.findByProps({ 'aria-label': 'Default Alerts & Titles Model' }).props.value
    ).toBe('anthropic/claude-sonnet-5.5');

    // Uncheck claude-sonnet-5.5 -> both defaults fall back to remaining enabled eligible models
    act(() => {
      checkboxInSection(app, 'App Recommendations', 'Enable Claude Sonnet 5.5').props.onChange();
    });
    expect(
      app.root.findByProps({ 'aria-label': 'Default Route Scout Model' }).props.value
    ).toBe('google/gemini-4-hydrogen');
    expect(
      app.root.findByProps({ 'aria-label': 'Default Alerts & Titles Model' }).props.value
    ).toBe('anthropic/claude-haiku-5.5');

    // Re-check claude-sonnet-5.5 and select it as Scout default, then save
    act(() => {
      checkboxInSection(app, 'App Recommendations', 'Enable Claude Sonnet 5.5').props.onChange();
    });
    act(() => {
      app.root
        .findByProps({ 'aria-label': 'Default Route Scout Model' })
        .props.onChange({ target: { value: 'anthropic/claude-sonnet-5.5' } });
    });

    await act(async () => {
      await app.root.find((n) => n.type === 'button' && text(n).includes('Save changes')).props.onClick();
    });

    expect(onSave).toHaveBeenCalledWith({
      enabledModelIds: [
        'google/gemini-4-hydrogen',
        'anthropic/claude-haiku-5.5',
        'anthropic/claude-sonnet-5.5',
      ],
      scoutModelId: 'anthropic/claude-sonnet-5.5',
      copywriterModelId: 'anthropic/claude-haiku-5.5',
    });
  });

  it('starts provider sections expanded when enabled/default and collapsed otherwise, auto-expanding on search/filter', () => {
    const app = mount(
      <SettingsModal
        isOpen={true}
        onClose={vi.fn()}
        models={TEST_MOCK_MODELS}
        enabledModelIds={['google/gemini-4-hydrogen', 'anthropic/claude-haiku-5.5']}
        defaultScoutModelId="google/gemini-4-hydrogen"
        defaultCopywriterModelId="anthropic/claude-haiku-5.5"
        onSave={vi.fn()}
      />
    );

    const headerFor = (provider: string) =>
      app.root.find(
        (n) =>
          n.type === 'button' &&
          n.props['aria-expanded'] !== undefined &&
          text(n).includes(provider)
      );

    // App Recommendations, Google, and Anthropic have enabled/default models -> expanded
    expect(headerFor('App Recommendations').props['aria-expanded']).toBe(true);
    expect(headerFor('Google').props['aria-expanded']).toBe(true);
    expect(headerFor('Anthropic').props['aria-expanded']).toBe(true);
    // OpenAI, xAI, DeepSeek, Meta, Moonshot AI have no enabled/default models -> collapsed
    expect(headerFor('OpenAI').props['aria-expanded']).toBe(false);
    expect(headerFor('xAI').props['aria-expanded']).toBe(false);
    expect(headerFor('Meta').props['aria-expanded']).toBe(false);
    expect(headerFor('Moonshot AI').props['aria-expanded']).toBe(false);

    // Expand OpenAI manually
    act(() => {
      headerFor('OpenAI').props.onClick();
    });
    expect(headerFor('OpenAI').props['aria-expanded']).toBe(true);
    expect(checkboxInSection(app, 'OpenAI', 'Enable GPT-6 Luna')).toBeDefined();

    // Unchecking the last enabled model in App Recommendations does not immediately collapse it mid-edit
    act(() => {
      checkboxInSection(app, 'App Recommendations', 'Enable Gemini 4 Hydrogen').props.onChange();
      checkboxInSection(app, 'App Recommendations', 'Enable Claude Haiku 5.5').props.onChange();
    });
    expect(headerFor('App Recommendations').props['aria-expanded']).toBe(true);

    // Typing a search query auto-expands matching collapsed provider sections (Meta)
    const searchInput = app.root.findByProps({ 'aria-label': 'Search models' });
    act(() => {
      searchInput.props.onChange({ target: { value: 'Llama' } });
    });
    expect(headerFor('Meta').props['aria-expanded']).toBe(true);
    expect(checkboxInSection(app, 'Meta', 'Enable Llama 4 Text')).toBeDefined();
  });

  it('shows all provider sections across catalogs over 60 models when grouped, and paginates at 60 when ungrouped', () => {
    const manyModels = Array.from({ length: 75 }, (_, i) => ({
      id: `vendor-${String.fromCharCode(65 + (i % 20))}/model-${String(i + 1).padStart(2, '0')}`,
      name: `Model ${String(i + 1).padStart(2, '0')}`,
      provider: `Provider ${String.fromCharCode(65 + (i % 20))}`,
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
        enabledModelIds={[manyModels[0].id]}
        onSave={vi.fn().mockResolvedValue(undefined)}
      />
    );

    // When grouped, all 20 provider collapsible headers render even though there are 75 models
    const sectionButtons = app.root.findAll(
      (n) => n.type === 'button' && n.props['aria-expanded'] !== undefined
    );
    expect(sectionButtons).toHaveLength(20);
    expect(sectionButtons.some((b) => text(b).includes('Provider T'))).toBe(true);

    // Ungrouping switches to flat paginated list capped at 60 rows with Show more / Show all
    act(() => {
      app.root.findByProps({ 'aria-label': 'Group by provider' }).props.onChange({
        target: { checked: false },
      });
    });

    const checkboxes = () =>
      app.root.findAll(
        (n) =>
          n.type === 'input' &&
          n.props.type === 'checkbox' &&
          String(n.props['aria-label'] ?? '').startsWith('Enable ')
      );
    expect(checkboxes()).toHaveLength(60);

    expect(
      app.root.find((n) => n.type === 'button' && text(n).includes('Show more (15 remaining)'))
    ).toBeDefined();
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

  it('renders Usage & Spend button only when onOpenSpendDetails is provided and invokes it', () => {
    const onOpenSpendDetails = vi.fn();
    const withoutCallback = mount(
      <SettingsModal
        isOpen={true}
        onClose={vi.fn()}
        models={[]}
        enabledModelIds={[]}
        onSave={vi.fn().mockResolvedValue(undefined)}
      />
    );
    expect(
      withoutCallback.root.findAll((n) => n.type === 'button' && text(n).includes('Usage & Spend'))
    ).toHaveLength(0);

    const withCallback = mount(
      <SettingsModal
        isOpen={true}
        onClose={vi.fn()}
        models={[]}
        enabledModelIds={[]}
        onSave={vi.fn().mockResolvedValue(undefined)}
        onOpenSpendDetails={onOpenSpendDetails}
      />
    );
    const spendBtn = withCallback.root.find(
      (n) => n.type === 'button' && text(n).includes('Usage & Spend')
    );
    act(() => {
      spendBtn.props.onClick();
    });
    expect(onOpenSpendDetails).toHaveBeenCalledTimes(1);
  });
});
