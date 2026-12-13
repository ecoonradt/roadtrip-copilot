import type { TurnSpendSnapshot } from './spend.js';

export interface ScoutScope {
  type: 'day' | 'waypoint';
  dayNumber?: number;
  dayTitle?: string;
  waypointId?: string;
  waypointName?: string;
}

export interface ScoutWaypointSummary {
  id: string;
  name: string;
  type: string;
  lat: number;
  lng: number;
  target_time?: string;
  dwell_minutes?: number;
  trigger_radius_miles?: number;
  notes?: string;
  place_name?: string;
  address?: string;
  google_place_id?: string;
  is_route_anchor?: boolean;
  drive_duration_minutes?: number;
  drive_distance_miles?: number;
  drive_speed_mph?: number;
  timezone?: string;
  notification?: {
    title: string;
    message: string;
    speech: string;
  };
}

export interface ScoutWaypointRef {
  id: string;
  name: string;
  type?: string;
  distanceMiles?: number;
}

export interface ScoutTripContext {
  tripName: string;
  date?: string;
  origin?: string;
  destination?: string;
  departureTime?: string;
  corridor?: string;
  waypoints: ScoutWaypointSummary[];
  focusedWaypoint?: ScoutWaypointSummary;
  focusedWaypointIndex?: number;
  totalWaypoints?: number;
  precedingWaypoint?: ScoutWaypointRef;
  followingWaypoint?: ScoutWaypointRef;
}

export interface ScoutSuggestion {
  id: string;
  action: 'add_waypoint' | 'update_waypoint' | 'delete_waypoint';
  name: string;
  place_name?: string;
  type: string;
  lat: number;
  lng: number;
  dwell_minutes?: number;
  trigger_radius_miles?: number;
  reason: string;
  insertAfterWaypointId?: string;
  targetWaypointId?: string;
  newId?: string;
  address?: string;
  google_place_id?: string;
  is_route_anchor?: boolean;
  notification?: {
    title: string;
    message: string;
    speech: string;
  };
}

export interface ScoutActivity {
  id: string;
  type: 'search' | 'command' | 'tool' | 'thought';
  label: string;
  detail?: string;
  state: 'active' | 'done' | 'error';
  durationSeconds?: number;
}

export interface ScoutMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  suggestions?: ScoutSuggestion[];
  engine?: string;
  thought?: string;
  activities?: ScoutActivity[];
}

export interface ScoutChatRequest {
  scope: ScoutScope;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  tripContext: ScoutTripContext;
  sessionId?: string;
  modelId?: string;
  /** Provider id; `'auto'`/undefined selects the primary registered adapter. */
  preferredEngine?: string;
}

export interface ScoutChatResponse {
  reply: string;
  suggestions: ScoutSuggestion[];
  sessionId: string;
  engine: string;
  thought?: string;
  activities?: ScoutActivity[];
  modelId?: string;
  inputTokens?: number;
  outputTokens?: number;
  turnSpend?: TurnSpendSnapshot;
}

export type ScoutStreamEvent =
  | { event: 'thought'; data: { text: string } }
  | { event: 'activity'; data: ScoutActivity }
  | { event: 'delta'; data: { text: string; reset?: boolean } }
  | { event: 'suggestions'; data: { suggestions: ScoutSuggestion[] } }
  | { event: 'done'; data: ScoutChatResponse }
  | { event: 'error'; data: { error: string; turnSpend?: TurnSpendSnapshot } };

export interface ScoutQuickPromptsResponse {
  prompts: string[];
}
