import React from 'react';
import * as renderer from 'react-test-renderer';
import type { ReactTestRenderer, ReactTestInstance } from 'react-test-renderer';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RouteScoutDrawer } from './RouteScoutDrawer';
import { chatWithScoutStream } from '../services/api';
import type { Waypoint } from '../types/routing';
import type { ParsedTrip } from '../engine/itineraryParser';
import type {
  ScoutChatRequest,
  ScoutStreamEvent,
  ScoutChatResponse,
} from '../types/scout';
import type { AiModelOption, WaypointContext } from '../types/ai';
import { TEST_MOCK_MODELS, setupBrowserTestGlobals } from '../test-helpers/aiFixtures';
import { makeTurnSpend } from '../test-helpers/spendFixtures';

// Mock react-dom createPortal so modal renders inline under react-test-renderer
vi.mock('react-dom', async () => {
  const actual = await vi.importActual<typeof import('react-dom')>('react-dom');
  return {
    ...actual,
    createPortal: (children: React.ReactNode) => children,
  };
});

const act = renderer.act;
const create = renderer.create;

const textOf = (node: ReactTestInstance): string =>
  node.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');

const sampleWaypoint: WaypointContext = {
  id: 'wp_sedona_bell_rock',
  name: 'Sedona Red Rock Vistas (Bell Rock)',
  type: 'scenic_pull_off',
  targetTime: '16:30:00',
  formattedTime: '4:30 PM',
  approachHighway: 'AZ-179 North',
  notes: 'Bell Rock scenic pull-off for photo views',
};

const sampleWaypointWithDetails: Waypoint = {
  id: 'wp_sedona_bell_rock',
  name: 'Sedona Red Rock Vistas (Bell Rock)',
  type: 'scenic_pull_off',
  lat: 34.8005,
  lng: -111.7667,
  target_time: '16:30:00',
  dwell_minutes: 20,
  trigger_radius_miles: 2.0,
  approachHighway: 'AZ-179 North',
  notes: 'Bell Rock scenic pull-off for red rock views',
  notification: {
    title: 'Bell Rock Vista Ahead',
    message: 'Arriving at Bell Rock. 20-min scenic stop.',
    speech: 'Approaching Bell Rock Scenic Vista on Highway 179.',
  },
};

const sampleTrip: ParsedTrip = {
  tripName: 'Phoenix to Sedona Scenic Run',
  isMultiDay: false,
  days: [
    {
      dayNumber: 1,
      title: 'Day 1: Red Rock Scenic Byway',
      date: '2026-10-10',
      origin: 'Phoenix, AZ',
      destination: 'Sedona, AZ',
      departureTime: '08:00:00',
      waypoints: [sampleWaypointWithDetails],
    },
  ],
};

describe('Route Scout Drawer & UI Controls', () => {
  describe('Route Scout model selector and stream lifecycle', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });


    describe('UI Model Selectors', () => {
      const storageEntries = new Map<string, string>();
      const mounted: ReactTestRenderer[] = [];

      beforeEach(() => {
        setupBrowserTestGlobals(storageEntries);
      });

      afterEach(() => {
        for (const inst of mounted) {
          act(() => {
            inst.unmount();
          });
        }
        mounted.length = 0;
      });

      it('renders <RouteScoutDrawer> with rich Route Scout AI Model picker containing only scout / both models, pricing, and triggers onSelectModel', () => {
        const onSelectScoutModel = vi.fn();
        let app!: ReactTestRenderer;

        act(() => {
          app = create(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={sampleTrip}
              activeDayIndex={0}
              activeDay={sampleTrip.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId="google/gemini-4-hydrogen"
              defaultModelId="google/gemini-4-hydrogen"
              onSelectModel={onSelectScoutModel}
            />
          );
        });
        mounted.push(app);

        const pickerTrigger = app.root.findByProps({
          role: 'combobox',
          'aria-label': 'Route Scout AI Model',
        });
        expect(pickerTrigger).toBeDefined();
        expect(textOf(pickerTrigger)).toContain('Gemini 4 Hydrogen');
        expect(pickerTrigger.props['aria-expanded']).toBe(false);

        // Open rich popover listbox
        act(() => {
          pickerTrigger.props.onClick();
        });
        expect(pickerTrigger.props['aria-expanded']).toBe(true);

        const listbox = app.root.findByProps({ role: 'listbox' });
        const options = listbox.findAllByProps({ role: 'option' });
        expect(options.length).toBeGreaterThan(0);

        for (const opt of options) {
          const optModelId = opt.props['data-model-id'];
          const matchingCatalogModel = TEST_MOCK_MODELS.find((m) => m.id === optModelId);
          expect(matchingCatalogModel).toBeDefined();
          expect(['scout', 'both']).toContain(matchingCatalogModel?.role);
        }

        // Verify Settings-style pricing and provider headings are rendered without Recommended or badges
        const listboxText = textOf(listbox);
        expect(listboxText).toContain('$1.50 / $7.50 per 1M');
        expect(listboxText).toContain('$2.00 / $10.00 per 1M');
        expect(listboxText).toContain('Anthropic');
        expect(listboxText).toContain('Google');
        expect(listboxText).toContain('OpenAI');
        expect(listboxText).not.toContain('Recommended');
        expect(listboxText).not.toContain('Best Overall');
        expect(listboxText).not.toContain('Default');

        // Select another model and confirm popover closes
        const sonnetOpt = options.find(
          (o) => o.props['data-model-id'] === 'anthropic/claude-sonnet-5.5'
        );
        expect(sonnetOpt).toBeDefined();
        act(() => {
          sonnetOpt!.props.onClick();
        });

        expect(onSelectScoutModel).toHaveBeenCalledTimes(1);
        expect(onSelectScoutModel).toHaveBeenCalledWith('anthropic/claude-sonnet-5.5');
        expect(pickerTrigger.props['aria-expanded']).toBe(false);
      });

      it('renders "Select model..." placeholder and does not silently fall back to first model when selectedModelId is empty', () => {
        let app!: ReactTestRenderer;

        act(() => {
          app = create(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={sampleTrip}
              activeDayIndex={0}
              activeDay={sampleTrip.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId=""
            />
          );
        });
        mounted.push(app);

        const pickerTrigger = app.root.findByProps({
          role: 'combobox',
          'aria-label': 'Route Scout AI Model',
        });
        expect(textOf(pickerTrigger)).toBe('Select model...');

        act(() => {
          pickerTrigger.props.onClick();
        });
        const options = app.root.findAllByProps({ role: 'option' });
        expect(options.length).toBeGreaterThan(0);
        expect(options.every((opt) => opt.props['aria-selected'] === false)).toBe(true);
      });

      it('isolates conversations across itineraries: aborts in-flight stream and prevents Trip A results leaking into Trip B', async () => {
        let capturedSignal: AbortSignal | null | undefined;
        let resolveStreamPromise!: () => void;

        vi.stubGlobal(
          'fetch',
          vi.fn().mockImplementation((url: string, init?: RequestInit) => {
            if (url.includes('/api/ai/scout/quick-prompts')) {
              return Promise.resolve({
                ok: true,
                json: async () => ['Prompt 1', 'Prompt 2'],
              });
            }
            if (url.includes('/api/ai/scout/chat/stream')) {
              capturedSignal = init?.signal;
              return new Promise((resolve) => {
                resolveStreamPromise = () => {
                  const encoder = new TextEncoder();
                  const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                      controller.enqueue(
                        encoder.encode('event: delta\ndata: {"text":"Advice intended solely for Trip A"}\n\n')
                      );
                      controller.enqueue(
                        encoder.encode(
                          'event: done\ndata: {"reply":"Advice intended solely for Trip A","suggestions":[],"sessionId":"s1"}\n\n'
                        )
                      );
                      controller.close();
                    },
                  });
                  resolve({
                    ok: true,
                    status: 200,
                    headers: new Headers({ 'content-type': 'text/event-stream' }),
                    body: stream,
                  });
                };
              });
            }
            return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
          })
        );

        let drawer!: ReactTestRenderer;
        const tripA = { ...sampleTrip, fileName: 'trip-a.json', tripName: 'Trip A' };
        const tripB = { ...sampleTrip, fileName: 'trip-b.json', tripName: 'Trip B' };

        act(() => {
          drawer = create(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={tripA}
              itineraryId="trip-a"
              activeDayIndex={0}
              activeDay={tripA.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });
        mounted.push(drawer);

        // Start a turn for Trip A
        const form = drawer.root.findByType('form');
        const textarea = drawer.root.findByType('textarea');
        act(() => {
          textarea.props.onChange({ target: { value: 'Recommend fuel stops along I-40 for Trip A' } });
        });
        act(() => {
          form.props.onSubmit({ preventDefault: () => {} });
        });

        expect(capturedSignal).toBeDefined();
        expect(capturedSignal?.aborted).toBe(false);

        // Trip A stream is now deferred and in flight. Switch component props to Trip B:
        act(() => {
          drawer.update(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={tripB}
              itineraryId="trip-b"
              activeDayIndex={0}
              activeDay={tripB.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });

        // 1. Verify Trip A's stream abort signal was triggered upon itinerary switch
        expect(capturedSignal?.aborted).toBe(true);

        // 2. Now let Trip A's deferred stream complete
        await act(async () => {
          resolveStreamPromise();
        });

        // 3. Verify Trip B does NOT render Trip A's deferred response
        const jsonTree = JSON.stringify(drawer.toJSON());
        expect(jsonTree).not.toContain('Advice intended solely for Trip A');
      });

      it('aborts active stream when drawer is closed (isOpen becomes false)', () => {
        let capturedSignal: AbortSignal | null | undefined;

        vi.stubGlobal(
          'fetch',
          vi.fn().mockImplementation((url: string, init?: RequestInit) => {
            if (url.includes('/api/ai/scout/quick-prompts')) {
              return Promise.resolve({ ok: true, json: async () => [] });
            }
            if (url.includes('/api/ai/scout/chat/stream')) {
              capturedSignal = init?.signal;
              return new Promise(() => {}); // never resolves
            }
            return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
          })
        );

        let drawer!: ReactTestRenderer;
        act(() => {
          drawer = create(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={sampleTrip}
              itineraryId="trip-sample"
              activeDayIndex={0}
              activeDay={sampleTrip.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });
        mounted.push(drawer);

        const form = drawer.root.findByType('form');
        const textarea = drawer.root.findByType('textarea');
        act(() => {
          textarea.props.onChange({ target: { value: 'In flight request' } });
        });
        act(() => {
          form.props.onSubmit({ preventDefault: () => {} });
        });

        expect(capturedSignal).toBeDefined();
        expect(capturedSignal?.aborted).toBe(false);

        // Close the drawer
        act(() => {
          drawer.update(
            <RouteScoutDrawer
              isOpen={false}
              onClose={vi.fn()}
              trip={sampleTrip}
              itineraryId="trip-sample"
              activeDayIndex={0}
              activeDay={sampleTrip.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });

        expect(capturedSignal?.aborted).toBe(true);

        // Reopen the drawer: verify no stuck analyzing placeholder message is retained
        act(() => {
          drawer.update(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={sampleTrip}
              itineraryId="trip-sample"
              activeDayIndex={0}
              activeDay={sampleTrip.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });

        const reopenedJson = JSON.stringify(drawer.toJSON());
        expect(reopenedJson).not.toContain('Route Scout is analyzing route geometry & corridor');
      });

      it('aborts active stream when scope is switched', () => {
        let capturedSignal: AbortSignal | null | undefined;

        vi.stubGlobal(
          'fetch',
          vi.fn().mockImplementation((url: string, init?: RequestInit) => {
            if (url.includes('/api/ai/scout/quick-prompts')) {
              return Promise.resolve({ ok: true, json: async () => [] });
            }
            if (url.includes('/api/ai/scout/chat/stream')) {
              capturedSignal = init?.signal;
              return new Promise(() => {}); // never resolves
            }
            return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
          })
        );

        let drawer!: ReactTestRenderer;
        act(() => {
          drawer = create(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={sampleTrip}
              itineraryId="trip-sample"
              activeDayIndex={0}
              activeDay={sampleTrip.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });
        mounted.push(drawer);

        const form = drawer.root.findByType('form');
        const textarea = drawer.root.findByType('textarea');
        act(() => {
          textarea.props.onChange({ target: { value: 'In flight request' } });
        });
        act(() => {
          form.props.onSubmit({ preventDefault: () => {} });
        });

        expect(capturedSignal).toBeDefined();
        expect(capturedSignal?.aborted).toBe(false);

        // Switch scope to Day 2
        act(() => {
          drawer.update(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={sampleTrip}
              itineraryId="trip-sample"
              activeDayIndex={1}
              activeDay={sampleTrip.days[1] || sampleTrip.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 2 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });

        expect(capturedSignal?.aborted).toBe(true);

        // Switch scope back to Day 1: verify no stuck analyzing placeholder is retained
        act(() => {
          drawer.update(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={sampleTrip}
              itineraryId="trip-sample"
              activeDayIndex={0}
              activeDay={sampleTrip.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });

        const day1Json = JSON.stringify(drawer.toJSON());
        expect(day1Json).not.toContain('Route Scout is analyzing route geometry & corridor');
      });

      it('preserves completed suggestions-only message across drawer close/reopen and scope switch', async () => {
        let resolveStreamPromise: () => void = () => {};

        vi.stubGlobal(
          'fetch',
          vi.fn().mockImplementation((url: string) => {
            if (url.includes('/api/ai/scout/quick-prompts')) {
              return Promise.resolve({
                ok: true,
                json: async () => [],
              });
            }
            if (url.includes('/api/ai/scout/chat/stream')) {
              return new Promise((resolve) => {
                resolveStreamPromise = () => {
                  const encoder = new TextEncoder();
                  const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                      const suggestionsBlock = JSON.stringify({
                        reply: '',
                        suggestions: [
                          {
                            id: 'sug-scenic-1',
                            action: 'add_waypoint',
                            name: 'Completed Scenic Vista',
                            type: 'scenic',
                            lat: 34.8697,
                            lng: -111.761,
                            notes: 'Must-see red rocks vista',
                            reason: 'Iconic panoramic viewpoint along corridor',
                          },
                        ],
                        sessionId: 's_test_123',
                        engine: 'openrouter',
                      });
                      controller.enqueue(
                        encoder.encode(`event: done\ndata: ${suggestionsBlock}\n\n`)
                      );
                      controller.close();
                    },
                  });
                  resolve({
                    ok: true,
                    status: 200,
                    headers: new Headers({ 'content-type': 'text/event-stream' }),
                    body: stream,
                  });
                };
              });
            }
            return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
          })
        );

        let drawer!: ReactTestRenderer;
        act(() => {
          drawer = create(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={sampleTrip}
              itineraryId="trip-sample"
              activeDayIndex={0}
              activeDay={sampleTrip.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });
        mounted.push(drawer);

        const form = drawer.root.findByType('form');
        const textarea = drawer.root.findByType('textarea');
        act(() => {
          textarea.props.onChange({ target: { value: 'Suggest scenic spots' } });
        });
        act(() => {
          form.props.onSubmit({ preventDefault: () => {} });
        });

        // Resolve the streaming response
        await act(async () => {
          resolveStreamPromise();
        });

        // The completed suggestion card is rendered
        let jsonStr = JSON.stringify(drawer.toJSON());
        expect(jsonStr).toContain('Completed Scenic Vista');

        // Close the drawer and reopen: verify completed suggestion card is preserved
        act(() => {
          drawer.update(
            <RouteScoutDrawer
              isOpen={false}
              onClose={vi.fn()}
              trip={sampleTrip}
              itineraryId="trip-sample"
              activeDayIndex={0}
              activeDay={sampleTrip.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });
        act(() => {
          drawer.update(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={sampleTrip}
              itineraryId="trip-sample"
              activeDayIndex={0}
              activeDay={sampleTrip.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });
        jsonStr = JSON.stringify(drawer.toJSON());
        expect(jsonStr).toContain('Completed Scenic Vista');

        // Switch scope to Day 2 and return to Day 1: verify completed suggestion card is preserved
        act(() => {
          drawer.update(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={sampleTrip}
              itineraryId="trip-sample"
              activeDayIndex={1}
              activeDay={sampleTrip.days[1] || sampleTrip.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 2 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });
        act(() => {
          drawer.update(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={sampleTrip}
              itineraryId="trip-sample"
              activeDayIndex={0}
              activeDay={sampleTrip.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });
        jsonStr = JSON.stringify(drawer.toJSON());
        expect(jsonStr).toContain('Completed Scenic Vista');
      });

      it('preserves completed cards-only answer without duplicate loading indicator during follow-up turn', async () => {
        let streamCount = 0;
        let resolveFirstStream: () => void = () => {};

        vi.stubGlobal(
          'fetch',
          vi.fn().mockImplementation((url: string) => {
            if (url.includes('/api/ai/scout/quick-prompts')) {
              return Promise.resolve({
                ok: true,
                json: async () => [],
              });
            }
            if (url.includes('/api/ai/scout/chat/stream')) {
              streamCount++;
              if (streamCount === 1) {
                return new Promise((resolve) => {
                  resolveFirstStream = () => {
                    const encoder = new TextEncoder();
                    const stream = new ReadableStream<Uint8Array>({
                      start(controller) {
                        const suggestionsBlock = JSON.stringify({
                          reply: '',
                          suggestions: [
                            {
                              id: 'sug-scenic-1',
                              action: 'add_waypoint',
                              name: 'Completed Scenic Vista',
                              type: 'scenic',
                              lat: 34.8697,
                              lng: -111.761,
                              notes: 'Must-see red rocks vista',
                              reason: 'Iconic panoramic viewpoint along corridor',
                            },
                          ],
                          sessionId: 's_test_123',
                          engine: 'openrouter',
                        });
                        controller.enqueue(
                          encoder.encode(`event: done\ndata: ${suggestionsBlock}\n\n`)
                        );
                        controller.close();
                      },
                    });
                    resolve({
                      ok: true,
                      status: 200,
                      headers: new Headers({ 'content-type': 'text/event-stream' }),
                      body: stream,
                    });
                  };
                });
              }
              // Second stream (follow-up turn) stays deferred / in flight
              return new Promise(() => {});
            }
            return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
          })
        );

        let drawer!: ReactTestRenderer;
        act(() => {
          drawer = create(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={sampleTrip}
              itineraryId="trip-sample"
              activeDayIndex={0}
              activeDay={sampleTrip.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });
        mounted.push(drawer);

        // Turn 1
        const form = drawer.root.findByType('form');
        const textarea = drawer.root.findByType('textarea');
        act(() => {
          textarea.props.onChange({ target: { value: 'Suggest scenic spots' } });
        });
        act(() => {
          form.props.onSubmit({ preventDefault: () => {} });
        });

        // Resolve Turn 1 stream
        await act(async () => {
          resolveFirstStream();
        });

        // Completed card is rendered, no loading indicators
        let jsonStr = JSON.stringify(drawer.toJSON());
        expect(jsonStr).toContain('Completed Scenic Vista');
        expect(jsonStr).not.toContain('Route Scout is analyzing route geometry & corridor');

        // Start Turn 2 (deferred follow-up turn)
        act(() => {
          textarea.props.onChange({ target: { value: 'Any coffee spots nearby?' } });
        });
        act(() => {
          form.props.onSubmit({ preventDefault: () => {} });
        });

        // Assert: Turn 2 in-flight turn renders EXACTLY ONE loading indicator, and Turn 1's completed card remains
        jsonStr = JSON.stringify(drawer.toJSON());
        expect(jsonStr).toContain('Completed Scenic Vista');
        const matches = jsonStr.match(/Route Scout is analyzing route geometry & corridor/g);
        expect(matches).toHaveLength(1);

        // Close the drawer to cancel the active turn
        act(() => {
          drawer.update(
            <RouteScoutDrawer
              isOpen={false}
              onClose={vi.fn()}
              trip={sampleTrip}
              itineraryId="trip-sample"
              activeDayIndex={0}
              activeDay={sampleTrip.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });

        // Reopen drawer: Turn 2's placeholder was removed, Turn 1's completed card is preserved, and 0 loading indicators
        act(() => {
          drawer.update(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={sampleTrip}
              itineraryId="trip-sample"
              activeDayIndex={0}
              activeDay={sampleTrip.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });

        jsonStr = JSON.stringify(drawer.toJSON());
        expect(jsonStr).toContain('Completed Scenic Vista');
        expect(jsonStr).not.toContain('Route Scout is analyzing route geometry & corridor');
      });

      it('gates Route Scout input, send button, and quick prompts when selectedModelId is empty', () => {
        localStorage.removeItem('copilot_scout_width');
        let drawer!: ReactTestRenderer;
        act(() => {
          drawer = create(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={sampleTrip}
              itineraryId="trip-sample"
              activeDayIndex={0}
              activeDay={sampleTrip.days[0]}
              waypoints={[]}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiModels={TEST_MOCK_MODELS}
              selectedModelId=""
            />
          );
        });
        mounted.push(drawer);

        const textarea = drawer.root.findByType('textarea');
        expect(textarea.props.disabled).toBe(true);
        expect(textarea.props.placeholder).toContain('Select an AI model');
        expect(textarea.props.className).toContain('block');
        expect(drawer.root.findByType('aside').props.style.width).toBe('420px');

        const sendButton = drawer.root.findByProps({ type: 'submit' });
        expect(sendButton.props.disabled).toBe(true);

        const pickerTrigger = drawer.root.findByProps({
          role: 'combobox',
          'aria-label': 'Route Scout AI Model',
        });
        expect(textOf(pickerTrigger)).toBe('Select model...');
      });

      it('uses concise single-line placeholders for day and waypoint scopes', () => {
        localStorage.removeItem('copilot_scout_width');
        let drawer!: ReactTestRenderer;
        const makeProps = (
          scope: React.ComponentProps<typeof RouteScoutDrawer>['scope']
        ): React.ComponentProps<typeof RouteScoutDrawer> => ({
          isOpen: true,
          onClose: vi.fn(),
          trip: sampleTrip,
          itineraryId: 'trip-sample',
          activeDayIndex: 0,
          activeDay: sampleTrip.days[0],
          waypoints: [],
          scope,
          onChangeScope: vi.fn(),
          onAddWaypoint: vi.fn(),
          onUpdateWaypoint: vi.fn(),
          onPreviewCoordinate: vi.fn(),
          aiAvailable: true,
          aiModels: TEST_MOCK_MODELS,
          selectedModelId: 'google/gemini-4-hydrogen',
        });

        act(() => {
          drawer = create(<RouteScoutDrawer {...makeProps({ type: 'day', dayNumber: 1 })} />);
        });
        mounted.push(drawer);

        expect(drawer.root.findByType('aside').props.style.width).toBe('420px');
        expect(drawer.root.findByType('textarea').props.placeholder).toBe(
          'Ask about stops, food, fuel, or pacing...'
        );

        act(() => {
          drawer.update(
            <RouteScoutDrawer
              {...makeProps({
                type: 'waypoint',
                waypointId: 'wp_1',
                waypointName: 'Very Long National Monument Visitor Center Stop',
              })}
            />
          );
        });
        expect(drawer.root.findByType('textarea').props.placeholder).toBe(
          'Ask about access, photos, or dwell...'
        );

        const composerForm = drawer.root.findByType('form');
        expect(
          composerForm.findByProps({ 'aria-label': 'Route Scout AI Model' })
        ).toBeDefined();
        expect(composerForm.findByProps({ type: 'submit' })).toBeDefined();
      });

      it('renders delete_waypoint suggestion card and removes waypoint upon click', async () => {
        const onDeleteWaypoint = vi.fn();

        vi.stubGlobal(
          'fetch',
          vi.fn().mockImplementation((url: string) => {
            if (url.includes('/api/ai/scout/quick-prompts')) {
              return Promise.resolve({ ok: true, json: async () => [] });
            }
            if (url.includes('/api/ai/scout/chat/stream')) {
              const encoder = new TextEncoder();
              const suggestionsBlock = JSON.stringify({
                reply: 'I recommend removing Sedona Cafe from the itinerary.',
                suggestions: [
                  {
                    id: 'sug_del_1',
                    action: 'delete_waypoint',
                    name: 'Sedona Cafe',
                    type: 'meal',
                    lat: 34.8697,
                    lng: -111.761,
                    targetWaypointId: 'wp_sedona_lunch',
                    reason: 'Redundant lunch stop.',
                  },
                ],
                sessionId: 'scout_test_session',
                engine: 'openrouter',
                modelId: 'google/gemini-4-hydrogen',
              });
              const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(
                    encoder.encode(`event: done\ndata: ${suggestionsBlock}\n\n`)
                  );
                  controller.close();
                },
              });
              return Promise.resolve({
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'text/event-stream' }),
                body: stream,
              });
            }
            return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
          })
        );

        const tripWithLunch: ParsedTrip = {
          tripName: 'Arizona Scenic Run',
          isMultiDay: false,
          days: [
            {
              dayNumber: 1,
              title: 'Day 1: Phoenix to Flagstaff',
              date: '2026-10-10',
              origin: 'Phoenix, AZ',
              destination: 'Flagstaff, AZ',
              departureTime: '08:00:00',
              waypoints: [
                {
                  id: 'wp_origin',
                  name: 'Phoenix Departure',
                  type: 'origin',
                  lat: 33.4484,
                  lng: -112.074,
                  target_time: '08:00:00',
                  dwell_minutes: 0,
                  trigger_radius_miles: 1.0,
                },
                {
                  id: 'wp_sedona_lunch',
                  name: 'Sedona Cafe',
                  type: 'meal',
                  lat: 34.8697,
                  lng: -111.761,
                  target_time: '10:30:00',
                  dwell_minutes: 45,
                  place_name: 'Sedona Cafe',
                  address: '100 Main St, Sedona, AZ 86336',
                  is_route_anchor: false,
                  trigger_radius_miles: 1.0,
                },
                {
                  id: 'wp_dest',
                  name: 'Flagstaff Lodging',
                  type: 'lodging',
                  lat: 35.1983,
                  lng: -111.6513,
                  target_time: '12:30:00',
                  dwell_minutes: 0,
                  is_route_anchor: false,
                  trigger_radius_miles: 1.0,
                },
              ],
            },
          ],
        };

        let drawer!: ReactTestRenderer;
        await act(async () => {
          drawer = create(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={tripWithLunch}
              activeDayIndex={0}
              activeDay={tripWithLunch.days[0]}
              waypoints={tripWithLunch.days[0].waypoints}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={vi.fn()}
              onUpdateWaypoint={vi.fn()}
              onDeleteWaypoint={onDeleteWaypoint}
              onPreviewCoordinate={vi.fn()}
              aiAvailable={true}
              aiModels={[{ id: 'google/gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', role: 'both', provider: 'Google', description: 'Gemini 4 Hydrogen' }]}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });
        mounted.push(drawer);

        const textarea = drawer.root.findByType('textarea');
        await act(async () => {
          textarea.props.onChange({ target: { value: 'Can we remove the lunch stop?' } });
        });

        const form = drawer.root.findByType('form');
        await act(async () => {
          form.props.onSubmit({ preventDefault: vi.fn() });
        });

        const allSpans = drawer.root.findAllByType('span');
        const badge = allSpans.find((s) => s.children.includes('Remove Stop'));
        expect(badge).toBeDefined();

        const allButtons = drawer.root.findAllByType('button');
        const removeButton = allButtons.find((b) => {
          const span = b.findAllByType('span');
          return span.some((s) => s.children.includes('Remove Stop'));
        });
        expect(removeButton).toBeDefined();
        expect(removeButton?.props.disabled).toBe(false);

        await act(async () => {
          removeButton?.props.onClick();
        });

        expect(onDeleteWaypoint).toHaveBeenCalledTimes(1);
        expect(onDeleteWaypoint).toHaveBeenCalledWith('wp_sedona_lunch');

        const updatedButtons = drawer.root.findAllByType('button');
        const removedButton = updatedButtons.find((b) => {
          const span = b.findAllByType('span');
          return span.some((s) => s.children.includes('Removed ✓'));
        });
        expect(removedButton).toBeDefined();
        expect(removedButton?.props.disabled).toBe(true);
      });

      it('resolves chained newId -> insertAfterWaypointId when suggestions are clicked out of order', async () => {
        const onAddWaypoint = vi.fn().mockReturnValue('created_wp_id');

        vi.stubGlobal(
          'fetch',
          vi.fn().mockImplementation((url: string) => {
            if (url.includes('/api/ai/scout/quick-prompts')) {
              return Promise.resolve({ ok: true, json: async () => [] });
            }
            if (url.includes('/api/ai/scout/chat/stream')) {
              const encoder = new TextEncoder();
              const suggestionsBlock = JSON.stringify({
                reply: 'Here are two stops in geographic order.',
                suggestions: [
                  {
                    id: 'sug_add_1',
                    newId: 'new_mohawk',
                    action: 'add_waypoint',
                    name: 'Mohawk Valley Welcome Center',
                    type: 'scenic_pull_off',
                    lat: 42.944,
                    lng: -74.365,
                    dwell_minutes: 25,
                    insertAfterWaypointId: 'wp_origin',
                    reason: 'First corridor stop.',
                  },
                  {
                    id: 'sug_add_2',
                    newId: 'new_chittenango',
                    action: 'add_waypoint',
                    name: 'Chittenango Falls State Park',
                    type: 'scenic_pull_off',
                    lat: 42.977,
                    lng: -75.842,
                    dwell_minutes: 30,
                    insertAfterWaypointId: 'new_mohawk',
                    reason: 'Second corridor stop after Mohawk.',
                  },
                ],
                sessionId: 'scout_chain_session',
                engine: 'openrouter',
                modelId: 'google/gemini-4-hydrogen',
              });
              const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(encoder.encode(`event: done\ndata: ${suggestionsBlock}\n\n`));
                  controller.close();
                },
              });
              return Promise.resolve({
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'text/event-stream' }),
                body: stream,
              });
            }
            return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
          })
        );

        const tripTwoStops: ParsedTrip = {
          tripName: 'OpenRouter Test',
          isMultiDay: false,
          days: [
            {
              dayNumber: 1,
              title: 'Day 1',
              date: '2026-12-21',
              origin: 'Albany, NY',
              destination: 'Skaneateles, NY',
              departureTime: '09:00:00',
              waypoints: [
                {
                  id: 'wp_origin',
                  name: 'Origin',
                  type: 'origin',
                  lat: 42.74,
                  lng: -73.82,
                  dwell_minutes: 0,
                  trigger_radius_miles: 0.5,
                },
                {
                  id: 'wp_skaneateles',
                  name: 'Village of Skaneateles',
                  type: 'scenic_pull_off',
                  lat: 42.94,
                  lng: -76.42,
                  dwell_minutes: 15,
                  trigger_radius_miles: 0.5,
                },
              ],
            },
          ],
        };

        let drawer!: ReactTestRenderer;
        await act(async () => {
          drawer = create(
            <RouteScoutDrawer
              isOpen={true}
              onClose={vi.fn()}
              trip={tripTwoStops}
              activeDayIndex={0}
              activeDay={tripTwoStops.days[0]}
              waypoints={tripTwoStops.days[0].waypoints}
              scope={{ type: 'day', dayNumber: 1 }}
              onChangeScope={vi.fn()}
              onAddWaypoint={onAddWaypoint}
              onUpdateWaypoint={vi.fn()}
              onDeleteWaypoint={vi.fn()}
              onPreviewCoordinate={vi.fn()}
              aiAvailable={true}
              aiModels={[
                {
                  id: 'google/gemini-4-hydrogen',
                  name: 'Gemini 4 Hydrogen',
                  role: 'both',
                  provider: 'Google',
                  description: 'Gemini 4 Hydrogen',
                },
              ]}
              selectedModelId="google/gemini-4-hydrogen"
            />
          );
        });
        mounted.push(drawer);

        const textarea = drawer.root.findByType('textarea');
        await act(async () => {
          textarea.props.onChange({ target: { value: 'Suggest scenic stops' } });
        });
        const form = drawer.root.findByType('form');
        await act(async () => {
          form.props.onSubmit({ preventDefault: vi.fn() });
        });

        const addButtons = drawer.root
          .findAllByType('button')
          .filter((b) => b.findAllByType('span').some((s) => s.children.includes('Add to Day')));
        expect(addButtons).toHaveLength(2);

        // Click the second suggestion BEFORE the first: must fall back through new_mohawk -> wp_origin
        await act(async () => {
          addButtons[1].props.onClick();
        });
        expect(onAddWaypoint).toHaveBeenCalledTimes(1);
        expect(onAddWaypoint.mock.calls[0][0].name).toBe('Chittenango Falls State Park');
        expect(onAddWaypoint.mock.calls[0][0].insertAfterWaypointId).toBe('wp_origin');

        // Clicking the first suggestion still anchors to wp_origin
        await act(async () => {
          addButtons[0].props.onClick();
        });
        expect(onAddWaypoint).toHaveBeenCalledTimes(2);
        expect(onAddWaypoint.mock.calls[1][0].name).toBe('Mohawk Valley Welcome Center');
        expect(onAddWaypoint.mock.calls[1][0].insertAfterWaypointId).toBe('wp_origin');
      });
    });
  });

  describe('per-session spend tracking', () => {
    const storageEntries = new Map<string, string>();
    const spendMounted: ReactTestRenderer[] = [];

    beforeEach(() => {
      setupBrowserTestGlobals(storageEntries);
    });

    afterEach(() => {
      for (const inst of spendMounted) {
        act(() => inst.unmount());
      }
      spendMounted.length = 0;
      vi.unstubAllGlobals();
    });

    it('accumulates turnSpend across completed and failed turns, isolates scopes, resets on clear/itinerary switch, and opens spend details', async () => {
      const queuedStreams: Array<{ event: 'done' | 'error'; payload: Record<string, unknown> }> = [
        {
          event: 'done',
          payload: {
            reply: 'First stop ideas',
            suggestions: [],
            sessionId: 'sess_1',
            engine: 'openrouter',
            modelId: 'google/gemini-4-hydrogen',
            turnSpend: makeTurnSpend({
              aiCostNanos: 1_500_000,
              toolCostNanos: 500_000,
              googlePlacesCalls: 1,
              inputTokens: 400,
              outputTokens: 100,
            }),
          },
        },
        {
          event: 'done',
          payload: {
            reply: 'Second stop ideas',
            suggestions: [],
            sessionId: 'sess_1',
            engine: 'openrouter',
            modelId: 'google/gemini-4-hydrogen',
            turnSpend: makeTurnSpend({
              aiCostNanos: 3_000_000,
              toolCostNanos: 1_000_000,
              googlePlacesCalls: 1,
              braveSearchCalls: 1,
              inputTokens: 600,
              outputTokens: 150,
            }),
          },
        },
        {
          event: 'error',
          payload: {
            error: 'Stream interrupted mid-reply',
            turnSpend: makeTurnSpend({
              aiCostNanos: 2_000_000,
              toolCostNanos: 2_000_000,
              unmeteredAiCalls: 1,
              googlePlacesCalls: 1,
              inputTokens: 300,
              outputTokens: 50,
            }),
          },
        },
        {
          event: 'done',
          payload: {
            reply: 'Day 2 ideas',
            suggestions: [],
            sessionId: 'sess_day2',
            engine: 'openrouter',
            modelId: 'google/gemini-4-hydrogen',
            turnSpend: makeTurnSpend({ aiCostNanos: 16_000_000 }),
          },
        },
      ];

      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation((url: string) => {
          if (url.includes('/api/ai/scout/quick-prompts')) {
            return Promise.resolve({ ok: true, json: async () => [] });
          }
          if (url.includes('/api/ai/scout/chat/stream')) {
            const next = queuedStreams.shift();
            if (!next) return Promise.reject(new Error('No queued SSE response'));
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    `event: ${next.event}\ndata: ${JSON.stringify(next.payload)}\n\n`
                  )
                );
                controller.close();
              },
            });
            return Promise.resolve({
              ok: true,
              status: 200,
              headers: new Headers({ 'content-type': 'text/event-stream' }),
              body: stream,
            });
          }
          return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
        })
      );

      const twoDayTrip: ParsedTrip = {
        ...sampleTrip,
        isMultiDay: true,
        days: [
          sampleTrip.days[0],
          { ...sampleTrip.days[0], dayNumber: 2, title: 'Day 2', date: '2026-10-11' },
        ],
      };
      const onSpendUpdated = vi.fn();
      const onOpenSpendDetails = vi.fn();
      const renderProps = (
        dayIndex: number,
        itineraryId: string
      ): React.ComponentProps<typeof RouteScoutDrawer> => ({
        isOpen: true,
        onClose: vi.fn(),
        trip: twoDayTrip,
        itineraryId,
        activeDayIndex: dayIndex,
        activeDay: twoDayTrip.days[dayIndex],
        waypoints: twoDayTrip.days[dayIndex].waypoints,
        scope: { type: 'day', dayNumber: twoDayTrip.days[dayIndex].dayNumber },
        onChangeScope: vi.fn(),
        onAddWaypoint: vi.fn(),
        onUpdateWaypoint: vi.fn(),
        onPreviewCoordinate: vi.fn(),
        aiAvailable: true,
        aiModels: TEST_MOCK_MODELS,
        selectedModelId: 'google/gemini-4-hydrogen',
        onSpendUpdated,
        onOpenSpendDetails,
      });

      let drawer!: ReactTestRenderer;
      await act(async () => {
        drawer = create(<RouteScoutDrawer {...renderProps(0, 'trip_alpha.json')} />);
      });
      spendMounted.push(drawer);

      const sessionButton = () =>
        drawer.root.find(
          (n) =>
            n.type === 'button' &&
            String(n.props['aria-label'] ?? '').startsWith('Route Scout session spend:')
        );
      const sendMessage = async (msg: string) => {
        await act(async () => {
          drawer.root.findByType('textarea').props.onChange({ target: { value: msg } });
        });
        await act(async () => {
          await drawer.root.findByType('form').props.onSubmit({ preventDefault: vi.fn() });
        });
      };

      expect(textOf(sessionButton())).toBe('Session: $0.00');

      await sendMessage('First stop?');
      expect(onSpendUpdated).toHaveBeenCalledTimes(1);
      expect(textOf(sessionButton())).toBe('Session: $0.00');

      await sendMessage('Second stop?');
      expect(onSpendUpdated).toHaveBeenCalledTimes(2);
      expect(textOf(sessionButton())).toBe('Session: $0.01');
      expect(sessionButton().props.title).toContain('2 turns');
      expect(sessionButton().props.title).toContain('AI: $0.00');
      expect(sessionButton().props.title).toContain('Tools: $0.00');
      expect(sessionButton().props.title).toContain('Overhead buffer (+25%): $0.00');
      expect(sessionButton().props.title).toContain('Tokens: 1,000 in / 250 out');
      expect(
        drawer.root.findAllByProps({ 'aria-label': 'Includes interrupted AI request' })
      ).toHaveLength(0);

      // Failed stream that incurred real spend still accumulates and marks interrupted AI calls
      await sendMessage('Third stop?');
      expect(onSpendUpdated).toHaveBeenCalledTimes(3);
      expect(textOf(sessionButton())).toBe('Session: $0.01*');
      expect(
        drawer.root.findByProps({ 'aria-label': 'Includes interrupted AI request' })
      ).toBeDefined();

      act(() => sessionButton().props.onClick());
      expect(onOpenSpendDetails).toHaveBeenCalledTimes(1);

      // Scope isolation: Day 2 starts at $0.00 and preserves Day 1 on Clear chat
      await act(async () => {
        drawer.update(<RouteScoutDrawer {...renderProps(1, 'trip_alpha.json')} />);
      });
      expect(textOf(sessionButton())).toBe('Session: $0.00');
      await sendMessage('Day 2 stop?');
      expect(textOf(sessionButton())).toBe('Session: $0.02');

      await act(async () => {
        drawer.update(<RouteScoutDrawer {...renderProps(0, 'trip_alpha.json')} />);
      });
      act(() => drawer.root.findByProps({ title: 'Clear chat for this scope' }).props.onClick());
      expect(textOf(sessionButton())).toBe('Session: $0.00');

      await act(async () => {
        drawer.update(<RouteScoutDrawer {...renderProps(1, 'trip_alpha.json')} />);
      });
      expect(textOf(sessionButton())).toBe('Session: $0.02');

      // Itinerary switch clears all conversation spend buckets
      await act(async () => {
        drawer.update(<RouteScoutDrawer {...renderProps(1, 'trip_beta.json')} />);
      });
      expect(textOf(sessionButton())).toBe('Session: $0.00');
    });
  });
});

