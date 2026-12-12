import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  chatWithScoutStream,
  fetchAiStatus,
  autocompletePlaces,
  fetchPlaceDetails,
} from './api';
import type {
  ScoutStreamEvent,
  ScoutChatRequest,
  ScoutChatResponse,
  ScoutTripContext,
} from '../types/scout';

const sampleTripContext: ScoutTripContext = {
  tripName: 'Phoenix to Sedona Scenic Run',
  date: '2026-10-10',
  origin: 'Phoenix, AZ',
  destination: 'Sedona, AZ',
  departureTime: '08:00:00',
  corridor: 'I-17 N to AZ-179 N Red Rock Scenic Byway',
  waypoints: [
    {
      id: 'wp_origin',
      name: 'Phoenix Origin',
      type: 'origin',
      lat: 33.4484,
      lng: -112.074,
      target_time: '08:00:00',
      dwell_minutes: 0,
    },
    {
      id: 'wp_sedona_bell_rock',
      name: 'Bell Rock Scenic Vista',
      type: 'scenic_pull_off',
      lat: 34.8005,
      lng: -111.7667,
      target_time: '10:00:00',
      dwell_minutes: 20,
    },
    {
      id: 'wp_dest',
      name: 'Sedona Lodging',
      type: 'lodging',
      lat: 34.8697,
      lng: -111.761,
      target_time: '12:00:00',
      dwell_minutes: 0,
    },
  ],
};

describe('Client SSE Parser (chatWithScoutStream)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('chatWithScoutStream cleanly ignores : ping and : keep-alive frames and emits thought, delta, and done', async () => {
    const encoder = new TextEncoder();
    const mockStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(': ping\n\n'));
        controller.enqueue(encoder.encode(': keep-alive\n\n'));
        controller.enqueue(
          encoder.encode('event: thought\ndata: {"text":"Reasoning about fuel stops..."}\n\n')
        );
        controller.enqueue(
          encoder.encode('event: delta\ndata: {"text":"Found Maverik at exit 285."}\n\n')
        );
        controller.enqueue(
          encoder.encode(
            'event: done\ndata: {"reply":"Found Maverik at exit 285.","suggestions":[],"sessionId":"s_test_123","engine":"openrouter","modelId":"google/gemini-4-hydrogen"}\n\n'
          )
        );
        controller.close();
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: mockStream,
      })
    );

    const emittedEvents: ScoutStreamEvent[] = [];
    const onEvent = vi.fn((evt: ScoutStreamEvent) => emittedEvents.push(evt));

    const request: ScoutChatRequest = {
      scope: { type: 'day', dayNumber: 1 },
      messages: [{ role: 'user', content: 'Find fuel' }],
      tripContext: sampleTripContext,
    };

    const response: ScoutChatResponse = await chatWithScoutStream(request, onEvent);

    expect(response).toEqual({
      reply: 'Found Maverik at exit 285.',
      suggestions: [],
      sessionId: 's_test_123',
      engine: 'openrouter',
      modelId: 'google/gemini-4-hydrogen',
    });

    expect(onEvent).toHaveBeenCalledTimes(3);
    expect(emittedEvents[0]).toEqual({
      event: 'thought',
      data: { text: 'Reasoning about fuel stops...' },
    });
    expect(emittedEvents[1]).toEqual({
      event: 'delta',
      data: { text: 'Found Maverik at exit 285.' },
    });
    expect(emittedEvents[2]).toEqual({
      event: 'done',
      data: response,
    });
  });

  it('fetchAiStatus preserves server JSON error details on HTTP 503 and falls back to status text when non-JSON', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            available: false,
            engine: 'openrouter',
            providerName: 'OpenRouter',
            message: 'OpenRouter model catalog request failed with HTTP 503.',
          }),
          {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
      ),
    );

    const status = await fetchAiStatus();
    expect(status.available).toBe(false);
    expect(status.engine).toBe('openrouter');
    expect(status.providerName).toBe('OpenRouter');
    expect(status.message).toContain('OpenRouter model catalog');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('Service Unavailable', {
          status: 503,
          headers: { 'Content-Type': 'text/plain' },
        }),
      ),
    );

    const nonJsonStatus = await fetchAiStatus();
    expect(nonJsonStatus).toEqual({
      available: false,
      message: 'AI features are currently unavailable.',
    });
  });

  it('autocompletePlaces and fetchPlaceDetails forward query/sessionToken and unwrap JSON responses', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.startsWith('/api/routing/places/autocomplete')) {
        return Promise.resolve(
          new Response(
            JSON.stringify([
              {
                placeId: 'ChIJ_Skan',
                primaryText: 'Skaneateles',
                secondaryText: 'NY, USA',
                displayName: 'Skaneateles, NY, USA',
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      }
      if (url.startsWith('/api/routing/places/details')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              displayName: 'Skaneateles, NY 13152, USA',
              lat: 42.9467,
              lng: -76.4291,
              type: 'locality',
              googlePlaceId: 'ChIJ_Skan',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });
    vi.stubGlobal('fetch', fetchMock);

    const suggestions = await autocompletePlaces('Skan', 'tok-123');
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].placeId).toBe('ChIJ_Skan');
    expect(fetchMock.mock.calls[0][0]).toContain('/api/routing/places/autocomplete?q=Skan&sessionToken=tok-123');

    const details = await fetchPlaceDetails('ChIJ_Skan', 'tok-123');
    expect(details.googlePlaceId).toBe('ChIJ_Skan');
    expect(details.lat).toBe(42.9467);
    expect(fetchMock.mock.calls[1][0]).toContain('/api/routing/places/details?placeId=ChIJ_Skan&sessionToken=tok-123');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: 'Google Places unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );
    await expect(autocompletePlaces('Skan')).rejects.toThrow('Google Places unavailable');
  });
});
