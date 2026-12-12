export interface GeocodeResult {
  lat: number;
  lng: number;
  displayName: string;
  name?: string;
  placeName?: string;
  address?: string;
  googlePlaceId?: string;
  category?: 'origin' | 'destination' | 'scenic_pull_off' | 'scenic_drive_by' | 'meal' | 'fuel' | 'lodging' | 'stop';
  boundingBox?: [number, number, number, number]; // [south, north, west, east]
}

export interface PlaceAutocompleteSuggestion {
  placeId: string;
  mainText: string;
  secondaryText?: string;
  displayName: string;
  category?: GeocodeResult['category'];
}

export interface NominatimAddress {
  house_number?: string;
  road?: string;
  pedestrian?: string;
  footway?: string;
  street?: string;
  residential?: string;
  suburb?: string;
  neighbourhood?: string;
  hamlet?: string;
  village?: string;
  town?: string;
  city?: string;
  county?: string;
  state?: string;
  postcode?: string;
  country?: string;
  country_code?: string;
  amenity?: string;
  shop?: string;
  tourism?: string;
  leisure?: string;
  historic?: string;
  building?: string;
  [key: string]: string | undefined;
}

export interface NominatimRawResult {
  place_id?: number;
  licence?: string;
  osm_type?: string;
  osm_id?: number;
  boundingbox?: string[];
  lat: string;
  lon: string;
  display_name: string;
  class?: string;
  type?: string;
  addresstype?: string;
  name?: string;
  address?: NominatimAddress;
  importance?: number;
}

export interface RouteGeometry {
  type: 'LineString';
  coordinates: [number, number][]; // Array of [lon, lat]
}

export interface RouteWaypoint {
  name: string;
  location: [number, number]; // [lon, lat]
}

export interface RouteLeg {
  distanceMeters: number;
  distanceMiles: number;
  durationSeconds: number;
  durationMinutes: number;
  summary?: string;
  highwayRefs?: string[];
}

export interface RouteResponse {
  geometry: RouteGeometry;
  distanceMeters: number;
  distanceMiles: number;
  durationSeconds: number;
  durationMinutes: number;
  waypoints?: RouteWaypoint[];
  legs?: RouteLeg[];
  cached?: boolean;
}

export interface OsrmRawStep {
  distance: number; // in meters
  duration: number; // in seconds
  name?: string;
  ref?: string;
  mode?: string;
}

export interface OsrmRawLeg {
  distance: number;
  duration: number;
  summary?: string;
  steps?: OsrmRawStep[];
}

export interface OsrmRawRoute {
  geometry: RouteGeometry;
  distance: number; // in meters
  duration: number; // in seconds
  weight?: number;
  weight_name?: string;
  legs?: OsrmRawLeg[];
}

export interface OsrmRawWaypoint {
  name: string;
  location: [number, number];
  distance?: number;
  hint?: string;
}

export interface OsrmRawResponse {
  code: string;
  message?: string;
  routes?: OsrmRawRoute[];
  waypoints?: OsrmRawWaypoint[];
}

export * from './ai.js';
export * from './device.js';

