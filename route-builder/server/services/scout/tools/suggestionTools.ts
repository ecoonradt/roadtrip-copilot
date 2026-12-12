import type { ScoutSuggestion, ScoutWaypointSummary } from '../../../types/scout.js';
import { validateScoutPlaceId } from '../placeId.js';
import {
  haversineMiles,
  isInTransitOrAnchorSuggestion,
  matchResolvedPlaceForSuggestion,
} from './geo.js';
import type { ResolvedPlaceRecord, ScoutToolExecutionContext } from './types.js';

export interface NormalizeSuggestionsOptions {
  knownPlaceIds?: Set<string>;
  resolvedPlaces?: ResolvedPlaceRecord[];
  tripWaypoints?: ScoutWaypointSummary[];
  idOffset?: number;
  enforceInsertAfterWaypointId?: boolean;
  existingProposedIds?: Iterable<string>;
}

export interface RejectedSuggestionRecord {
  index: number;
  action?: string;
  reason: string;
}

export interface NormalizeSuggestionsResult {
  suggestions: ScoutSuggestion[];
  rejected: RejectedSuggestionRecord[];
}

export interface ProposeWaypointActionsResult {
  status: 'submitted' | 'partial' | 'rejected';
  message: string;
  accepted_count: number;
  total_proposed: number;
  accepted: Array<{
    action: ScoutSuggestion['action'];
    name: string;
    type: string;
    lat: number;
    lng: number;
    targetWaypointId?: string;
    newId?: string;
    insertAfterWaypointId?: string;
    google_place_id?: string;
  }>;
  rejected: RejectedSuggestionRecord[];
}

/**
 * Hydrates an AI suggestion with verified establishment names, addresses,
 * Google Place IDs, and authentic physical entrance coordinates from grounded tool calls.
 * Never mutates the input suggestion object.
 */
export function hydrateSuggestionFromResolvedPlaces(
  suggestion: ScoutSuggestion,
  resolvedPlaces?: ResolvedPlaceRecord[],
  knownPlaceIds?: Set<string>
): ScoutSuggestion {
  const result: ScoutSuggestion = { ...suggestion };
  if (!resolvedPlaces || resolvedPlaces.length === 0) return result;

  if (isInTransitOrAnchorSuggestion(result)) {
    result.google_place_id = undefined;
    return result;
  }

  if (result.action !== 'add_waypoint' && result.action !== 'update_waypoint') {
    return result;
  }

  const matched = matchResolvedPlaceForSuggestion(
    {
      action: result.action,
      name: result.name,
      place_name: result.place_name,
      address: result.address,
      google_place_id: result.google_place_id,
      type: result.type,
      dwell_minutes: result.dwell_minutes,
      is_route_anchor: result.is_route_anchor,
      lat: result.lat,
      lng: result.lng,
    },
    resolvedPlaces
  );
  if (matched) {
    if (
      !result.google_place_id &&
      matched.google_place_id &&
      validateScoutPlaceId(matched.google_place_id, knownPlaceIds)
    ) {
      result.google_place_id = matched.google_place_id;
    }
    if (matched.place_name && matched.place_name.trim().length > 0) {
      result.place_name = matched.place_name.trim();
    }
    if (matched.address && matched.address.trim().length > 0) {
      result.address = matched.address.trim();
    }
    if (
      result.type === 'meal' ||
      result.type === 'fuel' ||
      result.type === 'lodging' ||
      result.type === 'stop' ||
      (suggestion.google_place_id && matched.google_place_id === suggestion.google_place_id)
    ) {
      result.lat = Number(matched.lat.toFixed(6));
      result.lng = Number(matched.lng.toFixed(6));
    }
  }

  return result;
}

/**
 * Normalizes, validates, and hydrates raw suggestion items from either a `json:suggestions`
 * block or the `propose_waypoint_actions` tool.
 */
export function normalizeAndHydrateSuggestions(
  rawItems: unknown[],
  options?: NormalizeSuggestionsOptions
): NormalizeSuggestionsResult {
  const suggestions: ScoutSuggestion[] = [];
  const rejected: RejectedSuggestionRecord[] = [];
  const idOffset = options?.idOffset ?? 0;

  rawItems.forEach((rawItem, index) => {
    if (typeof rawItem !== 'object' || rawItem === null || Array.isArray(rawItem)) {
      rejected.push({ index, reason: 'Action entry must be a JSON object' });
      return;
    }

    const item = rawItem as Record<string, unknown>;
    const action = item.action;

    if (action === 'add_waypoint' || action === 'update_waypoint') {
      const targetWaypointId =
        typeof item.targetWaypointId === 'string' && item.targetWaypointId.trim().length > 0
          ? item.targetWaypointId.trim()
          : typeof item.target_waypoint_id === 'string' && item.target_waypoint_id.trim().length > 0
          ? item.target_waypoint_id.trim()
          : undefined;

      const matchedWp =
        action === 'update_waypoint' && targetWaypointId && options?.tripWaypoints
          ? options.tripWaypoints.find((w) => w.id === targetWaypointId)
          : undefined;

      const place_name =
        typeof item.place_name === 'string' && item.place_name.trim().length > 0
          ? item.place_name.trim()
          : typeof item.placeName === 'string' && item.placeName.trim().length > 0
          ? item.placeName.trim()
          : undefined;

      const rawPlaceId =
        typeof item.google_place_id === 'string' && item.google_place_id.trim().length > 0
          ? item.google_place_id.trim()
          : typeof item.placeId === 'string' && item.placeId.trim().length > 0
          ? item.placeId.trim()
          : undefined;

      const validatedPlaceId = validateScoutPlaceId(rawPlaceId, options?.knownPlaceIds);

      const rawIsAnchor =
        typeof item.is_route_anchor === 'boolean'
          ? item.is_route_anchor
          : typeof item.isRouteAnchor === 'boolean'
          ? item.isRouteAnchor
          : undefined;

      const resolvedType =
        typeof item.type === 'string' && item.type.trim().length > 0
          ? item.type.trim()
          : matchedWp?.type || 'scenic_pull_off';

      const resolvedDwellMinutes =
        typeof item.dwell_minutes === 'number' && Number.isFinite(item.dwell_minutes) && item.dwell_minutes >= 0
          ? item.dwell_minutes
          : matchedWp && typeof matchedWp.dwell_minutes === 'number'
          ? matchedWp.dwell_minutes
          : resolvedType === 'scenic_drive_by'
          ? 0
          : 15;

      // Physical stops (lodging, meal, fuel, stop, origin, destination, or explicit dwell > 0) are NEVER pass-through anchors
      const isPhysical =
        resolvedType === 'lodging' ||
        resolvedType === 'meal' ||
        resolvedType === 'fuel' ||
        resolvedType === 'stop' ||
        resolvedType === 'origin' ||
        resolvedType === 'destination' ||
        (typeof item.dwell_minutes === 'number' && item.dwell_minutes > 0);

      const is_route_anchor = isPhysical ? false : rawIsAnchor;

      const inTransitOrAnchor = isInTransitOrAnchorSuggestion({
        type: resolvedType,
        dwell_minutes: resolvedDwellMinutes,
        is_route_anchor,
      });

      // Backfill missing coordinates from resolvedPlaces or matchedWp when omitted by the model
      let resolvedLat: number | undefined =
        typeof item.lat === 'number' && Number.isFinite(item.lat) ? item.lat : undefined;
      let resolvedLng: number | undefined =
        typeof item.lng === 'number' && Number.isFinite(item.lng) ? item.lng : undefined;

      if (
        (resolvedLat === undefined || resolvedLng === undefined) &&
        options?.resolvedPlaces &&
        !inTransitOrAnchor
      ) {
        const matchedPlace = matchResolvedPlaceForSuggestion(
          {
            action,
            name: typeof item.name === 'string' ? item.name : matchedWp?.name,
            place_name,
            address: typeof item.address === 'string' ? item.address : undefined,
            google_place_id: validatedPlaceId,
            type: resolvedType,
            dwell_minutes: resolvedDwellMinutes,
            is_route_anchor,
            lat: resolvedLat ?? matchedWp?.lat,
            lng: resolvedLng ?? matchedWp?.lng,
          },
          options.resolvedPlaces
        );
        if (matchedPlace) {
          resolvedLat = matchedPlace.lat;
          resolvedLng = matchedPlace.lng;
        }
      }

      if ((resolvedLat === undefined || resolvedLng === undefined) && matchedWp) {
        resolvedLat = matchedWp.lat;
        resolvedLng = matchedWp.lng;
      }

      if (
        resolvedLat === undefined ||
        resolvedLng === undefined ||
        !Number.isFinite(resolvedLat) ||
        !Number.isFinite(resolvedLng) ||
        resolvedLat < -90 ||
        resolvedLat > 90 ||
        resolvedLng < -180 ||
        resolvedLng > 180
      ) {
        rejected.push({
          index,
          action,
          reason:
            'Missing or out-of-bounds coordinates (lat [-90, 90], lng [-180, 180]). Verify coordinates via resolve_and_standardize_place or snap_to_highway_corridor first.',
        });
        return;
      }

      const newId =
        typeof item.newId === 'string' && item.newId.trim().length > 0
          ? item.newId.trim()
          : typeof item.new_id === 'string' && item.new_id.trim().length > 0
          ? item.new_id.trim()
          : undefined;

      const rawNotification =
        typeof item.notification === 'object' && item.notification !== null
          ? (item.notification as Record<string, unknown>)
          : null;

      const insertAfterWaypointId =
        typeof item.insertAfterWaypointId === 'string' && item.insertAfterWaypointId.trim().length > 0
          ? item.insertAfterWaypointId.trim()
          : typeof item.insert_after_waypoint_id === 'string' && item.insert_after_waypoint_id.trim().length > 0
          ? item.insert_after_waypoint_id.trim()
          : typeof item.afterWaypointId === 'string' && item.afterWaypointId.trim().length > 0
          ? item.afterWaypointId.trim()
          : undefined;

      if (
        options?.enforceInsertAfterWaypointId &&
        action === 'add_waypoint' &&
        options.tripWaypoints &&
        options.tripWaypoints.length >= 2 &&
        resolvedType !== 'origin' &&
        resolvedType !== 'destination'
      ) {
        const finalStop = options.tripWaypoints[options.tripWaypoints.length - 1];
        const validPredecessorIds = new Set<string>(
          options.tripWaypoints.slice(0, -1).map((w) => w.id)
        );
        if (options.existingProposedIds) {
          for (const existingId of options.existingProposedIds) {
            if (existingId) validPredecessorIds.add(existingId);
          }
        }
        for (const prevSug of suggestions) {
          if (prevSug.action === 'add_waypoint' && prevSug.newId) {
            validPredecessorIds.add(prevSug.newId);
          }
        }

        if (!insertAfterWaypointId) {
          rejected.push({
            index,
            action,
            reason:
              'add_waypoint requires "insertAfterWaypointId" on a multi-stop day: pass the preceding waypoint ID along the driving route (or the "newId" of an earlier stop in this actions array).',
          });
          return;
        }
        if (finalStop && insertAfterWaypointId === finalStop.id) {
          rejected.push({
            index,
            action,
            reason: `insertAfterWaypointId "${insertAfterWaypointId}" targets the final stop of the day ("${finalStop.name}"). En-route stops must be inserted after an earlier stop such as "${options.tripWaypoints[0]?.id ?? 'origin'}".`,
          });
          return;
        }
        if (!validPredecessorIds.has(insertAfterWaypointId)) {
          rejected.push({
            index,
            action,
            reason: `insertAfterWaypointId "${insertAfterWaypointId}" does not match any preceding waypoint ID or earlier newId in this turn. Valid predecessor IDs: ${Array.from(validPredecessorIds).join(', ')}.`,
          });
          return;
        }
      }

      const resolvedName =
        typeof item.name === 'string' && item.name.trim().length > 0
          ? item.name.trim()
          : typeof item.title === 'string' && item.title.trim().length > 0
          ? item.title.trim()
          : place_name || matchedWp?.name || 'Suggested Stop';

      const baseSug: ScoutSuggestion = {
        id: `scout_sug_${Date.now()}_${idOffset + index}`,
        action,
        name: resolvedName,
        place_name,
        type: resolvedType,
        lat: Number(resolvedLat.toFixed(6)),
        lng: Number(resolvedLng.toFixed(6)),
        dwell_minutes: resolvedDwellMinutes,
        trigger_radius_miles:
          typeof item.trigger_radius_miles === 'number' && Number.isFinite(item.trigger_radius_miles)
            ? item.trigger_radius_miles
            : matchedWp?.trigger_radius_miles ?? 2.0,
        reason: typeof item.reason === 'string' ? item.reason : 'Recommended by Route Scout',
        insertAfterWaypointId,
        targetWaypointId,
        newId,
        address:
          typeof item.address === 'string' && item.address.trim().length > 0
            ? item.address.trim()
            : undefined,
        google_place_id: inTransitOrAnchor ? undefined : validatedPlaceId,
        is_route_anchor,
        notification:
          resolvedType !== 'stop' && rawNotification
            ? {
                title: typeof rawNotification.title === 'string' ? rawNotification.title : '',
                message: typeof rawNotification.message === 'string' ? rawNotification.message : '',
                speech: typeof rawNotification.speech === 'string' ? rawNotification.speech : '',
              }
            : undefined,
      };
      const hydrated = hydrateSuggestionFromResolvedPlaces(
        baseSug,
        options?.resolvedPlaces,
        options?.knownPlaceIds
      );
      suggestions.push(hydrated);
      return;
    }

    if (action === 'delete_waypoint') {
      const targetWaypointId =
        typeof item.targetWaypointId === 'string' && item.targetWaypointId.trim().length > 0
          ? item.targetWaypointId.trim()
          : typeof item.target_waypoint_id === 'string' && item.target_waypoint_id.trim().length > 0
          ? item.target_waypoint_id.trim()
          : undefined;

      if (!targetWaypointId) {
        rejected.push({
          index,
          action,
          reason: 'delete_waypoint requires a non-empty targetWaypointId.',
        });
        return;
      }

      if (suggestions.some((s) => s.action === 'delete_waypoint' && s.targetWaypointId === targetWaypointId)) {
        return;
      }

      const matchedWp = options?.tripWaypoints?.find((w) => w.id === targetWaypointId);
      // When tripWaypoints are provided, strictly require targetWaypointId to exist in tripWaypoints
      // and take authoritative name/type/lat/lng from matchedWp to prevent card spoofing or (0,0) Null Island.
      if (options?.tripWaypoints && options.tripWaypoints.length > 0 && !matchedWp) {
        rejected.push({
          index,
          action,
          reason: `targetWaypointId "${targetWaypointId}" does not exist in active trip waypoints.`,
        });
        return;
      }

      const lat = matchedWp
        ? Number(matchedWp.lat.toFixed(6))
        : typeof item.lat === 'number' && Number.isFinite(item.lat)
        ? Number(item.lat.toFixed(6))
        : 0;
      const lng = matchedWp
        ? Number(matchedWp.lng.toFixed(6))
        : typeof item.lng === 'number' && Number.isFinite(item.lng)
        ? Number(item.lng.toFixed(6))
        : 0;
      const name = matchedWp
        ? matchedWp.name
        : typeof item.name === 'string' && item.name.trim().length > 0
        ? item.name.trim()
        : 'Remove Stop';
      const type = matchedWp
        ? matchedWp.type
        : typeof item.type === 'string' && item.type.trim().length > 0
        ? item.type.trim()
        : 'stop';
      const reason =
        typeof item.reason === 'string' && item.reason.trim().length > 0
          ? item.reason.trim()
          : 'Recommended for removal by Route Scout';

      suggestions.push({
        id: `scout_sug_${Date.now()}_${idOffset + index}`,
        action: 'delete_waypoint',
        name,
        type,
        lat,
        lng,
        targetWaypointId,
        reason,
      });
      return;
    }

    rejected.push({
      index,
      action: typeof action === 'string' ? action : undefined,
      reason: 'Unsupported action. Must be "add_waypoint", "update_waypoint", or "delete_waypoint".',
    });
  });

  return { suggestions, rejected };
}

function normalizeKey(value: string | undefined): string {
  return (value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function isDuplicateSuggestion(existing: ScoutSuggestion, candidate: ScoutSuggestion): boolean {
  if (existing.action !== candidate.action) return false;
  if (
    (existing.action === 'update_waypoint' || existing.action === 'delete_waypoint') &&
    existing.targetWaypointId &&
    candidate.targetWaypointId
  ) {
    return existing.targetWaypointId === candidate.targetWaypointId;
  }
  if (existing.google_place_id && candidate.google_place_id) {
    return existing.google_place_id === candidate.google_place_id;
  }
  const sameName =
    normalizeKey(existing.name) !== '' &&
    (normalizeKey(existing.name) === normalizeKey(candidate.name) ||
      (existing.place_name &&
        candidate.place_name &&
        normalizeKey(existing.place_name) === normalizeKey(candidate.place_name)));
  if (sameName) return true;
  const distMiles = haversineMiles(existing.lat, existing.lng, candidate.lat, candidate.lng);
  return distMiles < 0.05 && existing.type === candidate.type;
}

function mergeMatchingSuggestion(existing: ScoutSuggestion, incoming: ScoutSuggestion): ScoutSuggestion {
  const incomingName =
    incoming.name && incoming.name !== 'Suggested Stop'
      ? incoming.name
      : existing.name;
  return {
    ...existing,
    ...incoming,
    id: existing.id,
    name: incomingName,
    place_name: incoming.place_name || existing.place_name,
    address: incoming.address || existing.address,
    google_place_id: incoming.google_place_id || existing.google_place_id,
    notification:
      incoming.notification &&
      (incoming.notification.title || incoming.notification.message || incoming.notification.speech)
        ? incoming.notification
        : existing.notification,
  };
}

/**
 * Merges suggestions from `propose_waypoint_actions` tool calls with any suggestions parsed
 * from a text `json:suggestions` block, deduplicating overlapping entries while preserving order.
 * When `preferIncoming` is true (e.g., a later `propose_waypoint_actions` refinement call),
 * incoming entries update matching existing entries in-place while retaining verified metadata.
 */
export function mergeScoutSuggestions(
  primary: ScoutSuggestion[],
  secondary: ScoutSuggestion[],
  options?: { preferIncoming?: boolean }
): ScoutSuggestion[] {
  const merged: ScoutSuggestion[] = [];
  for (const item of primary) {
    const existingIdx = merged.findIndex((m) => isDuplicateSuggestion(m, item));
    if (existingIdx === -1) {
      merged.push(item);
    } else if (options?.preferIncoming) {
      merged[existingIdx] = mergeMatchingSuggestion(merged[existingIdx], item);
    }
  }
  for (const item of secondary) {
    const existingIdx = merged.findIndex((m) => isDuplicateSuggestion(m, item));
    if (existingIdx === -1) {
      merged.push(item);
    } else if (options?.preferIncoming) {
      merged[existingIdx] = mergeMatchingSuggestion(merged[existingIdx], item);
    } else {
      // Preserve primary (tool-grounded) card, but backfill missing name or notification if secondary has it
      merged[existingIdx] = mergeMatchingSuggestion(item, merged[existingIdx]);
    }
  }
  return merged;
}

/**
 * Tool handler for `propose_waypoint_actions`. Validates, hydrates, and stores proposed
 * waypoint cards in the per-turn grounding cache for 1-click driver preview and approval.
 */
export function proposeWaypointActionsTool(
  args: Record<string, unknown>,
  context: ScoutToolExecutionContext
): ProposeWaypointActionsResult {
  const rawActions = args.actions;
  if (!Array.isArray(rawActions) || rawActions.length === 0) {
    throw new Error('propose_waypoint_actions requires a non-empty "actions" array');
  }

  const existingProposed = context.groundingCache?.proposedSuggestions ?? [];
  const { suggestions, rejected } = normalizeAndHydrateSuggestions(rawActions, {
    knownPlaceIds: context.groundingCache?.knownPlaceIds,
    resolvedPlaces: context.groundingCache?.resolvedPlaces,
    tripWaypoints: context.tripContext?.waypoints,
    idOffset: existingProposed.length,
    enforceInsertAfterWaypointId: (context.tripContext?.waypoints.length ?? 0) >= 2,
    existingProposedIds: existingProposed
      .filter((s) => s.action === 'add_waypoint' && Boolean(s.newId))
      .map((s) => s.newId!),
  });

  if (context.groundingCache && suggestions.length > 0) {
    context.groundingCache.proposedSuggestions = mergeScoutSuggestions(
      context.groundingCache.proposedSuggestions,
      suggestions,
      { preferIncoming: true }
    );
  }

  const status: ProposeWaypointActionsResult['status'] =
    suggestions.length === 0 ? 'rejected' : rejected.length > 0 ? 'partial' : 'submitted';
  const message =
    status === 'submitted'
      ? 'All waypoint suggestion cards have been submitted for 1-click driver preview and approval. Do NOT call propose_waypoint_actions again; write your concise final summary for the driver now.'
      : status === 'partial'
      ? 'Accepted valid cards and rejected invalid entries (see rejected list). Fix only the rejected entries or proceed to your concise final summary.'
      : 'No actions were accepted (see rejected list). Fix the rejected entries and retry once.';

  return {
    status,
    message,
    accepted_count: suggestions.length,
    total_proposed: context.groundingCache
      ? context.groundingCache.proposedSuggestions.length
      : suggestions.length,
    accepted: suggestions.map((s) => ({
      action: s.action,
      name: s.name,
      type: s.type,
      lat: s.lat,
      lng: s.lng,
      ...(s.targetWaypointId ? { targetWaypointId: s.targetWaypointId } : {}),
      ...(s.newId ? { newId: s.newId } : {}),
      ...(s.insertAfterWaypointId ? { insertAfterWaypointId: s.insertAfterWaypointId } : {}),
      ...(s.google_place_id ? { google_place_id: s.google_place_id } : {}),
    })),
    rejected,
  };
}
