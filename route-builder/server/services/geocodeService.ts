import { SSMClient, GetParametersCommand } from '@aws-sdk/client-ssm';
import { sanitizeToolErrorMessage } from './ai/toolHelpers.js';
import type { GeocodeResult, PlaceAutocompleteSuggestion } from '../types/index.js';

export const GOOGLE_PLACES_AUTOCOMPLETE_URL = 'https://places.googleapis.com/v1/places:autocomplete';
export const GOOGLE_PLACES_TEXT_SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';
export const GOOGLE_PLACES_DETAILS_BASE_URL = 'https://places.googleapis.com/v1/places';
export const DEFAULT_GOOGLE_PLACES_SSM_PARAM = '/roadtrip-copilot/google-places-api-key';

const CONFIG_CACHE_TTL_MS = 5 * 60 * 1000;
const LOAD_RETRY_COOLDOWN_MS = 30 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const VALID_PLACE_ID_RE = /^[A-Za-z0-9_-]{8,256}$/;

export class GeocodeUnavailableError extends Error {
  readonly statusCode = 503;

  constructor(message: string) {
    super(message);
    this.name = 'GeocodeUnavailableError';
  }
}

export class InvalidPlaceIdError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'InvalidPlaceIdError';
  }
}

export interface GeocodeServiceOptions {
  apiKey?: string;
  apiKeySsmParam?: string;
  ssmClient?: SSMClient;
  region?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface RawAutocompleteResponse {
  suggestions?: Array<{
    placePrediction?: {
      placeId?: unknown;
      text?: { text?: unknown } | null;
      structuredFormat?: {
        mainText?: { text?: unknown } | null;
        secondaryText?: { text?: unknown } | null;
      } | null;
      types?: unknown;
    } | null;
  }>;
}

interface RawPlaceObject {
  id?: unknown;
  displayName?: { text?: unknown } | null;
  formattedAddress?: unknown;
  location?: {
    latitude?: unknown;
    longitude?: unknown;
  } | null;
  types?: unknown;
}

interface RawTextSearchResponse {
  places?: RawPlaceObject[];
}

function resolveCategoryFromPlaceTypes(types?: readonly string[]): GeocodeResult['category'] | undefined {
  if (!types || types.length === 0) return undefined;
  const set = new Set(types.map((t) => t.toLowerCase()));

  if (set.has('gas_station') || set.has('ev_charging_station')) {
    return 'fuel';
  }
  if (
    set.has('restaurant') ||
    set.has('cafe') ||
    set.has('bakery') ||
    set.has('bar') ||
    set.has('meal_takeaway') ||
    set.has('fast_food_restaurant') ||
    set.has('coffee_shop') ||
    set.has('diner')
  ) {
    return 'meal';
  }
  if (
    set.has('lodging') ||
    set.has('hotel') ||
    set.has('motel') ||
    set.has('resort_hotel') ||
    set.has('bed_and_breakfast') ||
    set.has('campground') ||
    set.has('rv_park')
  ) {
    return 'lodging';
  }
  if (
    set.has('tourist_attraction') ||
    set.has('park') ||
    set.has('national_park') ||
    set.has('state_park') ||
    set.has('museum') ||
    set.has('historical_landmark') ||
    set.has('scenic_spot') ||
    set.has('visitor_center') ||
    set.has('natural_feature')
  ) {
    return 'scenic_pull_off';
  }
  if (
    set.has('grocery_store') ||
    set.has('supermarket') ||
    set.has('pharmacy') ||
    set.has('shopping_mall') ||
    set.has('store') ||
    set.has('convenience_store')
  ) {
    return 'stop';
  }
  if (
    set.has('locality') ||
    set.has('sublocality') ||
    set.has('administrative_area_level_1') ||
    set.has('administrative_area_level_2') ||
    set.has('administrative_area_level_3') ||
    set.has('postal_code') ||
    set.has('street_address') ||
    set.has('premise')
  ) {
    return 'scenic_pull_off';
  }
  return 'scenic_pull_off';
}

function normalizePlaceObject(place: RawPlaceObject): GeocodeResult | null {
  const lat = place.location?.latitude;
  const lng = place.location?.longitude;
  if (
    typeof lat !== 'number' ||
    !Number.isFinite(lat) ||
    lat < -90 ||
    lat > 90 ||
    typeof lng !== 'number' ||
    !Number.isFinite(lng) ||
    lng < -180 ||
    lng > 180
  ) {
    return null;
  }

  const rawDisplayName =
    typeof place.displayName?.text === 'string' ? place.displayName.text.trim() : '';
  const formattedAddress =
    typeof place.formattedAddress === 'string' ? place.formattedAddress.trim() : '';
  const id = typeof place.id === 'string' && place.id.trim() ? place.id.trim() : undefined;
  const types = Array.isArray(place.types)
    ? place.types.filter((t): t is string => typeof t === 'string')
    : undefined;

  const stopName = rawDisplayName || (formattedAddress ? formattedAddress.split(',')[0].trim() : '');
  const displayName =
    rawDisplayName && formattedAddress
      ? formattedAddress.toLowerCase().startsWith(rawDisplayName.toLowerCase())
        ? formattedAddress
        : `${rawDisplayName}, ${formattedAddress}`
      : formattedAddress || rawDisplayName;

  if (!displayName) return null;

  return {
    lat: Number(lat.toFixed(6)),
    lng: Number(lng.toFixed(6)),
    displayName,
    ...(stopName ? { name: stopName, placeName: stopName } : {}),
    ...(formattedAddress ? { address: formattedAddress } : {}),
    ...(id ? { googlePlaceId: id } : {}),
    ...(types ? { category: resolveCategoryFromPlaceTypes(types) } : {}),
  };
}

function formatGooglePlacesHttpError(status: number, bodyText: string): Error {
  const cleaned = sanitizeToolErrorMessage(bodyText.trim().slice(0, 300));
  if (status === 429) {
    return new Error('Google Places API rate limit exceeded. Please wait a moment before searching again.');
  }
  if (status === 401 || status === 403) {
    return new GeocodeUnavailableError(
      `Google Places API authorization failed (${status})${cleaned ? `: ${cleaned}` : ''}`
    );
  }
  return new Error(`Google Places request failed (${status})${cleaned ? `: ${cleaned}` : ''}`);
}

export class GeocodeService {
  private readonly options: GeocodeServiceOptions;
  private ssmClient: SSMClient | null = null;
  private cachedApiKey: string | null = null;
  private apiKeyLoadedAt = 0;
  private apiKeyFailedAt = 0;
  private apiKeyLoadPromise: Promise<string> | null = null;

  constructor(options: GeocodeServiceOptions = {}) {
    this.options = options;
  }

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl || globalThis.fetch;
  }

  private getSsmClient(): SSMClient {
    if (this.options.ssmClient) return this.options.ssmClient;
    if (!this.ssmClient) {
      const region = this.options.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
      this.ssmClient = new SSMClient(region ? { region } : {});
    }
    return this.ssmClient;
  }

  public async resolveApiKey(): Promise<string> {
    const direct = this.options.apiKey?.trim() || process.env.GOOGLE_PLACES_API_KEY?.trim();
    if (direct) {
      return direct;
    }

    const now = Date.now();
    if (this.cachedApiKey && now - this.apiKeyLoadedAt < CONFIG_CACHE_TTL_MS) {
      return this.cachedApiKey;
    }

    if (this.apiKeyFailedAt && now - this.apiKeyFailedAt < LOAD_RETRY_COOLDOWN_MS) {
      throw new GeocodeUnavailableError(
        'Google Places API key is not configured or failed to load (in retry cooldown)'
      );
    }

    if (!this.apiKeyLoadPromise) {
      const paramName =
        this.options.apiKeySsmParam ??
        process.env.GOOGLE_PLACES_API_KEY_SSM_PARAM ??
        DEFAULT_GOOGLE_PLACES_SSM_PARAM;

      const loadPromise = (async () => {
        await Promise.resolve();
        try {
          const client = this.getSsmClient();
          const res = await client.send(
            new GetParametersCommand({
              Names: [paramName],
              WithDecryption: true,
            })
          );
          const val = res.Parameters?.find((p) => p.Name === paramName)?.Value?.trim();
          if (!val) {
            this.apiKeyFailedAt = Date.now();
            throw new GeocodeUnavailableError(
              'Google Places API key is not configured in environment or SSM Parameter Store'
            );
          }
          this.cachedApiKey = val;
          this.apiKeyLoadedAt = Date.now();
          this.apiKeyFailedAt = 0;
          return val;
        } catch (err: unknown) {
          this.apiKeyFailedAt = Date.now();
          if (err instanceof GeocodeUnavailableError) {
            throw err;
          }
          const rawMsg = err instanceof Error ? err.message : String(err);
          throw new GeocodeUnavailableError(
            `Failed to load Google Places API key from SSM: ${sanitizeToolErrorMessage(rawMsg)}`
          );
        }
      })();

      this.apiKeyLoadPromise = loadPromise;
      void loadPromise
        .finally(() => {
          if (this.apiKeyLoadPromise === loadPromise) {
            this.apiKeyLoadPromise = null;
          }
        })
        .catch(() => {
          // Handled by awaiting callers
        });
    }

    return this.apiKeyLoadPromise;
  }

  private async fetchGooglePlacesJson<T>(url: string, init: RequestInit): Promise<T> {
    const controller = new AbortController();
    const timeoutMs = this.options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await this.fetchImpl(url, {
        ...init,
        signal: controller.signal,
      });

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        throw formatGooglePlacesHttpError(res.status, bodyText);
      }

      try {
        return (await res.json()) as T;
      } catch {
        throw new Error('Invalid JSON response format from Google Places API');
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error(`Google Places request timed out after ${timeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  public async autocomplete(
    query: string,
    sessionToken?: string
  ): Promise<PlaceAutocompleteSuggestion[]> {
    const trimmed = query.trim();
    if (!trimmed) {
      throw new InvalidPlaceIdError('Query parameter "q" cannot be empty');
    }

    const apiKey = await this.resolveApiKey();
    const cleanToken = typeof sessionToken === 'string' && sessionToken.trim() ? sessionToken.trim() : undefined;

    const data = await this.fetchGooglePlacesJson<RawAutocompleteResponse>(
      GOOGLE_PLACES_AUTOCOMPLETE_URL,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask':
            'suggestions.placePrediction.placeId,suggestions.placePrediction.text.text,suggestions.placePrediction.structuredFormat.mainText.text,suggestions.placePrediction.structuredFormat.secondaryText.text,suggestions.placePrediction.types',
        },
        body: JSON.stringify({
          input: trimmed,
          ...(cleanToken ? { sessionToken: cleanToken } : {}),
        }),
      }
    );

    if (!data || typeof data !== 'object' || (data.suggestions !== undefined && !Array.isArray(data.suggestions))) {
      throw new Error('Invalid response format from Google Places Autocomplete');
    }

    const results: PlaceAutocompleteSuggestion[] = [];
    for (const item of data.suggestions ?? []) {
      const pred = item.placePrediction;
      if (!pred || typeof pred.placeId !== 'string' || !pred.placeId.trim()) {
        continue;
      }
      const placeId = pred.placeId.trim();
      const fullText = typeof pred.text?.text === 'string' ? pred.text.text.trim() : '';
      const mainText =
        typeof pred.structuredFormat?.mainText?.text === 'string' && pred.structuredFormat.mainText.text.trim()
          ? pred.structuredFormat.mainText.text.trim()
          : fullText.split(',')[0].trim() || placeId;
      const secondaryText =
        typeof pred.structuredFormat?.secondaryText?.text === 'string' &&
        pred.structuredFormat.secondaryText.text.trim()
          ? pred.structuredFormat.secondaryText.text.trim()
          : undefined;
      const displayName = fullText || (secondaryText ? `${mainText}, ${secondaryText}` : mainText);
      const types = Array.isArray(pred.types)
        ? pred.types.filter((t): t is string => typeof t === 'string')
        : undefined;

      results.push({
        placeId,
        mainText,
        ...(secondaryText ? { secondaryText } : {}),
        displayName,
        ...(types ? { category: resolveCategoryFromPlaceTypes(types) } : {}),
      });
    }

    return results;
  }

  public async getPlaceDetails(placeId: string, sessionToken?: string): Promise<GeocodeResult> {
    const trimmedId = typeof placeId === 'string' ? placeId.trim() : '';
    if (!trimmedId || !VALID_PLACE_ID_RE.test(trimmedId)) {
      throw new InvalidPlaceIdError('Invalid or missing "placeId" parameter');
    }

    const apiKey = await this.resolveApiKey();
    const url = new URL(`${GOOGLE_PLACES_DETAILS_BASE_URL}/${encodeURIComponent(trimmedId)}`);
    const cleanToken = typeof sessionToken === 'string' && sessionToken.trim() ? sessionToken.trim() : undefined;
    if (cleanToken) {
      url.searchParams.set('sessionToken', cleanToken);
    }

    const rawPlace = await this.fetchGooglePlacesJson<RawPlaceObject>(url.toString(), {
      method: 'GET',
      headers: {
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': 'id,displayName,formattedAddress,location,types',
      },
    });

    const normalized = normalizePlaceObject(rawPlace);
    if (!normalized) {
      throw new Error('Invalid response format from Google Places Details');
    }
    return {
      ...normalized,
      googlePlaceId: normalized.googlePlaceId || trimmedId,
    };
  }

  public async geocode(query: string): Promise<GeocodeResult[]> {
    const trimmed = query.trim();
    if (!trimmed) {
      throw new InvalidPlaceIdError('Query parameter "q" cannot be empty');
    }

    const apiKey = await this.resolveApiKey();
    const data = await this.fetchGooglePlacesJson<RawTextSearchResponse>(
      GOOGLE_PLACES_TEXT_SEARCH_URL,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask':
            'places.id,places.displayName,places.formattedAddress,places.location,places.types',
        },
        body: JSON.stringify({
          textQuery: trimmed,
          pageSize: 10,
        }),
      }
    );

    if (!data || typeof data !== 'object' || (data.places !== undefined && !Array.isArray(data.places))) {
      throw new Error('Invalid response format from Google Places Text Search');
    }

    const results: GeocodeResult[] = [];
    for (const place of data.places ?? []) {
      const normalized = normalizePlaceObject(place);
      if (normalized) {
        results.push(normalized);
      }
    }
    return results;
  }
}

export const defaultGeocodeService = new GeocodeService();
