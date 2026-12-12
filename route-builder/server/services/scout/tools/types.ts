import type dns from 'node:dns';
import type { SSMClient } from '@aws-sdk/client-ssm';
import type { RouteService } from '../../routeService.js';
import type { ToolDeclaration } from '../../../types/ai.js';
import type { ToolUsageEvent } from '../../../types/spend.js';
import type { ScoutScope, ScoutSuggestion, ScoutTripContext, ScoutWaypointSummary } from '../../../types/scout.js';

export type ScoutToolDeclaration = ToolDeclaration;
export type { ScoutScope, ScoutSuggestion, ScoutTripContext, ScoutWaypointSummary };

export const DEFAULT_BRAVE_SEARCH_SSM_PARAM = '/roadtrip-copilot/brave-search-api-key';
export const DEFAULT_GOOGLE_PLACES_SSM_PARAM = '/roadtrip-copilot/google-places-api-key';
export const BRAVE_SEARCH_BASE_URL = 'https://api.search.brave.com/res/v1/web/search';
export const GOOGLE_PLACES_TEXT_SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';
export const GOOGLE_PLACES_FIELD_MASK =
  'places.id,places.displayName,places.formattedAddress,places.location,places.types,places.regularOpeningHours';
export const OSRM_NEAREST_BASE_URL = 'https://router.project-osrm.org/nearest/v1/driving';

export const MAX_READ_URL_BYTES = 512 * 1024;
export const MAX_READ_URL_CHARS = 12_000;
export const MAX_REDIRECT_HOPS = 3;
export const READ_URL_TIMEOUT_MS = 10_000;

export const CONFIG_CACHE_TTL_MS = 15 * 60 * 1000;
export const LOAD_RETRY_COOLDOWN_MS = 30 * 1000;
export const MAX_AUDIT_WAYPOINTS = 50;
export const MAX_AUDIT_CONCURRENCY = 4;

export interface ResolvedPlaceRecord {
  query: string;
  place_name: string;
  display_name: string;
  address: string;
  lat: number;
  lng: number;
  google_place_id?: string;
  types?: string[];
  weekday_descriptions?: string[];
}

export interface TurnGroundingCache {
  resolvedPlaces: ResolvedPlaceRecord[];
  knownPlaceIds: Set<string>;
  proposedSuggestions: ScoutSuggestion[];
}

export interface ScoutToolExecutionContext {
  tripContext: ScoutTripContext;
  scope?: ScoutScope;
  abortSignal?: AbortSignal;
  groundingCache?: TurnGroundingCache;
  onToolUsage?: (event: ToolUsageEvent) => void | Promise<void>;
}

export type DnsLookupAddress = dns.LookupAddress;

export type DnsLookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family: number }>>;

export interface SafeUrlValidationResult {
  url: URL;
  addresses: Array<{ address: string; family: number }>;
}

export interface DnsValidationOptions {
  timeoutMs?: number;
  abortSignal?: AbortSignal;
}

export interface ScoutToolLibraryOptions {
  ssmClient?: SSMClient;
  region?: string;
  googlePlacesApiKey?: string;
  googlePlacesApiKeySsmParam?: string;
  braveSearchApiKey?: string;
  braveSearchApiKeySsmParam?: string;
  routeService?: RouteService;
  osrmNearestBaseUrl?: string;
  fetchImpl?: typeof fetch;
  dnsLookup?: DnsLookupFn;
  maxUrlChars?: number;
  urlTimeoutMs?: number;
  upstreamTimeoutMs?: number;
}

export interface HighwayDesignator {
  kind: 'interstate' | 'us' | 'state';
  stateCode?: string;
  number: string;
}

export interface PlaceMatchCandidate {
  action: 'add_waypoint' | 'update_waypoint';
  name?: string;
  place_name?: string;
  address?: string;
  google_place_id?: string;
  type?: string;
  dwell_minutes?: number;
  is_route_anchor?: boolean;
  lat?: number;
  lng?: number;
}

export type FetchJsonWithTimeoutFn = <T>(
  url: string,
  init: RequestInit,
  upstreamLabel: string,
  abortSignal?: AbortSignal,
  customTimeoutMs?: number
) => Promise<T>;

export const SCOUT_TOOL_DECLARATIONS: ScoutToolDeclaration[] = [
  {
    name: 'search_web',
    description:
      'Searches the web using Brave Search for up-to-date road trip information, local attractions, commercial amenities, or operating hours.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query string',
        },
        count: {
          type: 'number',
          description: 'Optional max results (1-10, default 5)',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'read_url_content',
    description:
      'Fetches an external HTTP/HTTPS URL and extracts readable text content. Enforces strict SSRF protection, redirect limits, and size caps.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'HTTP/HTTPS URL to fetch and extract readable text from',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'resolve_and_standardize_place',
    description:
      'Resolves and standardizes a commercial establishment, scenic overlook, or place of interest via Google Places API (New), retrieving verified place IDs, addresses, coordinates, and operating hours.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Establishment name and city/highway context (e.g. "Maverik Flagstaff", "Red Rock Scenic Byway")',
        },
        lat: {
          type: 'number',
          description: 'Optional latitude for geographic biasing',
        },
        lng: {
          type: 'number',
          description: 'Optional longitude for geographic biasing',
        },
        radius_miles: {
          type: 'number',
          description: 'Optional search radius in miles (default 15, max ~31 miles / 50km)',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'snap_to_highway_corridor',
    description:
      'Snaps coordinates to the nearest active highway centerline using OSRM to ensure drive-by waypoints and scenic triggers do not depart the highway onto service roads or residential streets.',
    inputSchema: {
      type: 'object',
      properties: {
        lat: {
          type: 'number',
          description: 'Latitude to snap',
        },
        lng: {
          type: 'number',
          description: 'Longitude to snap',
        },
        road_name: {
          type: 'string',
          description:
            'Optional highway designation (e.g. US-89, AZ-179, I-40) to select among candidates',
        },
      },
      required: ['lat', 'lng'],
    },
  },
  {
    name: 'calculate_detour_impact',
    description:
      'Calculates the exact added driving distance and duration for inserting a candidate waypoint into the active route corridor using OSRM.',
    inputSchema: {
      type: 'object',
      properties: {
        candidate_lat: {
          type: 'number',
          description: 'Candidate waypoint latitude',
        },
        candidate_lng: {
          type: 'number',
          description: 'Candidate waypoint longitude',
        },
        after_waypoint_id: {
          type: 'string',
          description: 'ID of the existing waypoint after which the candidate will be inserted',
        },
      },
      required: ['candidate_lat', 'candidate_lng', 'after_waypoint_id'],
    },
  },
  {
    name: 'simulate_schedule_cascade',
    description:
      'Simulates the forward schedule cascade across the day upon adding, updating, or deleting a waypoint, recalculating arrival and departure times, timezone changes, and sunset warnings.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'update', 'delete'],
          description: 'Simulation action',
        },
        target_waypoint_id: {
          type: 'string',
          description: 'Target waypoint ID to add after, update, or delete',
        },
        dwell_minutes: {
          type: 'number',
          description: 'Optional dwell minutes for added or updated waypoint',
        },
        candidate_lat: {
          type: 'number',
          description: 'Optional latitude for added or updated waypoint',
        },
        candidate_lng: {
          type: 'number',
          description: 'Optional longitude for added or updated waypoint',
        },
        candidate_name: {
          type: 'string',
          description: 'Optional name for added or updated waypoint',
        },
        candidate_type: {
          type: 'string',
          description: 'Optional waypoint category type',
        },
      },
      required: ['action', 'target_waypoint_id'],
    },
  },
  {
    name: 'audit_corridor_waypoints',
    description:
      'Audits all waypoints along the active corridor for highway alignment, low-speed detour anomalies, invalid Google Place IDs, physical stop metadata, and speech/alert consistency.',
    inputSchema: {
      type: 'object',
      properties: {
        day_number: {
          type: 'number',
          description: 'Optional day number to audit',
        },
      },
    },
  },
  {
    name: 'propose_waypoint_actions',
    description:
      'Submits structured waypoint suggestion cards (add_waypoint, update_waypoint, or delete_waypoint) so the driver can preview stops on the map and apply them with 1 click. Calling this tool does NOT modify the itinerary automatically; it prepares interactive approval cards for the driver.',
    inputSchema: {
      type: 'object',
      properties: {
        actions: {
          type: 'array',
          description: 'List of recommended waypoint actions to present as interactive 1-click approval cards.',
          items: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                enum: ['add_waypoint', 'update_waypoint', 'delete_waypoint'],
                description: 'Action type',
              },
              targetWaypointId: {
                type: 'string',
                description: 'Required for update_waypoint and delete_waypoint: existing waypoint ID to modify or remove',
              },
              newId: {
                type: 'string',
                description:
                  'Lowercase snake_case waypoint ID. Recommended on every add_waypoint (so subsequent add_waypoint actions can chain via insertAfterWaypointId) and when renaming an existing stop on update_waypoint.',
              },
              insertAfterWaypointId: {
                type: 'string',
                description:
                  'REQUIRED for add_waypoint when the day has 2+ stops: ID of the immediately preceding waypoint along the driving route (or the newId of an earlier add_waypoint action in this same actions array when adding multiple stops along a leg). Never reference the final stop unless appending a new destination.',
              },
              name: {
                type: 'string',
                description: 'Required for add_waypoint and update_waypoint: human-friendly stop display title',
              },
              place_name: {
                type: 'string',
                description: 'Clean establishment or landmark title for Google Maps navigation without parentheticals',
              },
              type: {
                type: 'string',
                enum: ['origin', 'destination', 'scenic_pull_off', 'scenic_drive_by', 'meal', 'fuel', 'lodging', 'stop'],
                description: 'Waypoint category type',
              },
              lat: {
                type: 'number',
                description: 'Verified latitude (-90 to 90)',
              },
              lng: {
                type: 'number',
                description: 'Verified longitude (-180 to 180)',
              },
              dwell_minutes: {
                type: 'number',
                description: 'Planned dwell duration in minutes (0 for in-transit scenic_drive_by or final overnight lodging)',
              },
              trigger_radius_miles: {
                type: 'number',
                description: 'Heads-up proximity alert radius in miles (0.3 to 6.0, default 2.0)',
              },
              is_route_anchor: {
                type: 'boolean',
                description: 'True only for the first in-transit pass-through milestone forcing navigation onto a divergent scenic byway; false for physical stops',
              },
              address: {
                type: 'string',
                description: 'Verified street address for physical stops',
              },
              google_place_id: {
                type: 'string',
                description: 'Verified Google Place ID (ChIJ...) returned by resolve_and_standardize_place; never invent from memory',
              },
              reason: {
                type: 'string',
                description: 'Short explanation of why this stop or change is recommended',
              },
              notification: {
                type: 'object',
                description: 'In-car heads-up alert card and anticipatory future-tense spoken audio (include for add_waypoint/update_waypoint except silent generic "stop")',
                properties: {
                  title: {
                    type: 'string',
                    description: 'Short heads-up card title (<= 30 chars)',
                  },
                  message: {
                    type: 'string',
                    description: 'In-car heads-up text (<= 2 lines)',
                  },
                  speech: {
                    type: 'string',
                    description: 'Anticipatory future-tense spoken TTS prompt (15-25 words, e.g. "Approaching ... ahead")',
                  },
                },
                required: ['title', 'message', 'speech'],
              },
            },
            required: ['action', 'reason'],
          },
        },
      },
      required: ['actions'],
    },
  },
];
