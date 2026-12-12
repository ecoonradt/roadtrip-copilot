import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SSMClient, GetParametersCommand } from '@aws-sdk/client-ssm';
import { createApp } from '../app.js';
import {
  GeocodeService,
  GeocodeUnavailableError,
  GOOGLE_PLACES_AUTOCOMPLETE_URL,
  GOOGLE_PLACES_TEXT_SEARCH_URL,
} from './geocodeService.js';

describe('Google Places Geocoding & Autocomplete (/api/routing/geocode & /api/routing/places/*)', () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.GOOGLE_PLACES_API_KEY;
    delete process.env.GOOGLE_PLACES_API_KEY_SSM_PARAM;
    vi.restoreAllMocks();
  });

  afterEach(() => {
    process.env = { ...origEnv };
    vi.restoreAllMocks();
  });

  it('POSTs prefix queries to Google Places Autocomplete (New) with sessionToken and field mask', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      capturedUrl = url;
      capturedHeaders = (init?.headers as Record<string, string>) || {};
      capturedBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          suggestions: [
            {
              placePrediction: {
                placeId: 'ChIJdd4hrwug2IkR_skan123456',
                text: { text: 'Skaneateles, NY, USA' },
                structuredFormat: {
                  mainText: { text: 'Skaneateles' },
                  secondaryText: { text: 'NY, USA' },
                },
                types: ['locality', 'political'],
              },
            },
            {
              queryPrediction: {
                text: { text: 'should be ignored' },
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const geocodeService = new GeocodeService({
      apiKey: 'gp-test-key',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const app = createApp({ logger: false, geocodeService });

    const res = await app.inject({
      method: 'GET',
      url: '/api/routing/places/autocomplete?q=Skan&sessionToken=sess-uuid-123',
    });

    expect(res.statusCode).toBe(200);
    expect(capturedUrl).toBe(GOOGLE_PLACES_AUTOCOMPLETE_URL);
    expect(capturedHeaders['X-Goog-Api-Key']).toBe('gp-test-key');
    expect(capturedHeaders['X-Goog-FieldMask']).toContain('suggestions.placePrediction.placeId');
    expect(capturedBody).toEqual({
      input: 'Skan',
      sessionToken: 'sess-uuid-123',
    });

    expect(res.json()).toEqual([
      {
        placeId: 'ChIJdd4hrwug2IkR_skan123456',
        mainText: 'Skaneateles',
        secondaryText: 'NY, USA',
        displayName: 'Skaneateles, NY, USA',
        category: 'scenic_pull_off',
      },
    ]);
  });

  it('GETs Place Details with sessionToken, field mask, googlePlaceId, and category mapping', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};

    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      capturedUrl = url;
      capturedHeaders = (init?.headers as Record<string, string>) || {};
      return new Response(
        JSON.stringify({
          id: 'ChIJ_hotel_1234567890',
          displayName: { text: 'Mirbeau Inn & Spa' },
          formattedAddress: '851 W Genesee St, Skaneateles, NY 13152, USA',
          location: { latitude: 42.9462, longitude: -76.4391 },
          types: ['lodging', 'spa'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const geocodeService = new GeocodeService({
      apiKey: 'gp-test-key',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const app = createApp({ logger: false, geocodeService });

    const res = await app.inject({
      method: 'GET',
      url: '/api/routing/places/details?placeId=ChIJ_hotel_1234567890&sessionToken=sess-uuid-123',
    });

    expect(res.statusCode).toBe(200);
    expect(capturedUrl).toBe(
      'https://places.googleapis.com/v1/places/ChIJ_hotel_1234567890?sessionToken=sess-uuid-123'
    );
    expect(capturedHeaders['X-Goog-Api-Key']).toBe('gp-test-key');
    expect(capturedHeaders['X-Goog-FieldMask']).toBe('id,displayName,formattedAddress,location,types');
    expect(res.json()).toEqual({
      lat: 42.9462,
      lng: -76.4391,
      displayName: 'Mirbeau Inn & Spa, 851 W Genesee St, Skaneateles, NY 13152, USA',
      name: 'Mirbeau Inn & Spa',
      placeName: 'Mirbeau Inn & Spa',
      address: '851 W Genesee St, Skaneateles, NY 13152, USA',
      googlePlaceId: 'ChIJ_hotel_1234567890',
      category: 'lodging',
    });
  });

  it('supports /api/routing/geocode via Google Places Text Search (New)', async () => {
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};

    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      capturedUrl = url;
      capturedBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          places: [
            {
              id: 'ChIJ_gas_1234567890',
              displayName: { text: 'Sunoco' },
              formattedAddress: '100 State St, Albany, NY 12207, USA',
              location: { latitude: 42.65258, longitude: -73.75623 },
              types: ['gas_station'],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const geocodeService = new GeocodeService({
      apiKey: 'gp-test-key',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const app = createApp({ logger: false, geocodeService });

    const res = await app.inject({
      method: 'GET',
      url: '/api/routing/geocode?q=Sunoco+Albany',
    });

    expect(res.statusCode).toBe(200);
    expect(capturedUrl).toBe(GOOGLE_PLACES_TEXT_SEARCH_URL);
    expect(capturedBody).toEqual({ textQuery: 'Sunoco Albany', pageSize: 10 });
    expect(res.json()).toEqual([
      {
        lat: 42.65258,
        lng: -73.75623,
        displayName: 'Sunoco, 100 State St, Albany, NY 12207, USA',
        name: 'Sunoco',
        placeName: 'Sunoco',
        address: '100 State St, Albany, NY 12207, USA',
        googlePlaceId: 'ChIJ_gas_1234567890',
        category: 'fuel',
      },
    ]);
  });

  it('rejects empty queries and malformed placeId parameters with HTTP 400', async () => {
    const geocodeService = new GeocodeService({ apiKey: 'gp-test-key' });
    const app = createApp({ logger: false, geocodeService });

    const missingQ = await app.inject({ method: 'GET', url: '/api/routing/places/autocomplete' });
    expect(missingQ.statusCode).toBe(400);

    const badPlaceId = await app.inject({
      method: 'GET',
      url: '/api/routing/places/details?placeId=../../etc/passwd',
    });
    expect(badPlaceId.statusCode).toBe(400);
  });

  it('loads GOOGLE_PLACES_API_KEY from SSM and returns HTTP 503 with redacted errors when unavailable', async () => {
    const ssmOk = {
      send: vi.fn().mockResolvedValue({
        Parameters: [{ Name: '/roadtrip-copilot/google-places-api-key', Value: 'gp-from-ssm' }],
      }),
    } as unknown as SSMClient;
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ suggestions: [] }), { status: 200 })
    );
    const serviceOk = new GeocodeService({
      ssmClient: ssmOk,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await expect(serviceOk.resolveApiKey()).resolves.toBe('gp-from-ssm');
    expect((ssmOk.send as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBeInstanceOf(
      GetParametersCommand
    );

    const ssmFail = {
      send: vi
        .fn()
        .mockRejectedValue(
          new Error(
            'AccessDenied: arn:aws:sts::123456789012:role/Fn cannot read /roadtrip-copilot/google-places-api-key'
          )
        ),
    } as unknown as SSMClient;
    const serviceFail = new GeocodeService({ ssmClient: ssmFail });
    const app = createApp({ logger: false, geocodeService: serviceFail });

    const res = await app.inject({
      method: 'GET',
      url: '/api/routing/places/autocomplete?q=Skan',
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toContain('[redacted-arn]');
    expect(res.json().error).not.toContain('123456789012');

    await expect(serviceFail.resolveApiKey()).rejects.toBeInstanceOf(GeocodeUnavailableError);
  });

  it('maps Google Places HTTP 429 to 429 and 500/invalid JSON to 502', async () => {
    const fetch429 = vi
      .fn()
      .mockResolvedValue(new Response('Quota exceeded', { status: 429 }));
    const app429 = createApp({
      logger: false,
      geocodeService: new GeocodeService({ apiKey: 'gp-key', fetchImpl: fetch429 as unknown as typeof fetch }),
    });
    const res429 = await app429.inject({ method: 'GET', url: '/api/routing/geocode?q=Sedona' });
    expect(res429.statusCode).toBe(429);

    const fetch500 = vi
      .fn()
      .mockResolvedValue(new Response('Internal Server Error', { status: 500 }));
    const app500 = createApp({
      logger: false,
      geocodeService: new GeocodeService({ apiKey: 'gp-key', fetchImpl: fetch500 as unknown as typeof fetch }),
    });
    const res500 = await app500.inject({ method: 'GET', url: '/api/routing/geocode?q=Sedona' });
    expect(res500.statusCode).toBe(502);

    const fetchBadJson = vi
      .fn()
      .mockResolvedValue(new Response('<html>Bad</html>', { status: 200 }));
    const appBadJson = createApp({
      logger: false,
      geocodeService: new GeocodeService({
        apiKey: 'gp-key',
        fetchImpl: fetchBadJson as unknown as typeof fetch,
      }),
    });
    const resBadJson = await appBadJson.inject({
      method: 'GET',
      url: '/api/routing/places/autocomplete?q=Sedona',
    });
    expect(resBadJson.statusCode).toBe(502);
  });
});
