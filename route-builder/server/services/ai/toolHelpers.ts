import type { ToolDeclaration } from '../../types/ai.js';

export const MAX_TOOL_ITERATIONS = 10;
export const MAX_TOOLS_PER_ITERATION = 8;
export const SCOUT_MAX_TOKENS = 16384;

export const TOOL_BUDGET_REACHED_NUDGE =
  'You have reached the tool call budget for this turn. Do NOT request any additional tools. ' +
  'Write your concise final response for the driver now using ONLY the verified tool results gathered above, ' +
  'and include the ```json:suggestions``` block if you have not already submitted all recommended actions via propose_waypoint_actions.';

export const MISSING_CARDS_RECOMMENDATION_RE =
  /\b(?:would you like me to (?:add|create|prepare|update|include)|say the go-ahead|let me know if you(?:'d| would) like me to (?:add|update)|recommended addition)\b/i;

export const MISSING_CARDS_NUDGE =
  'Please call propose_waypoint_actions now with the verified stop(s) you just recommended (including exact coordinates, dwell_minutes, reason, and anticipatory future-tense notification copy) so the driver gets 1-click preview/apply cards, then provide a concise final summary without asking permission to add them.';

export function sanitizeModelResponse(rawText: string): string {
  if (!rawText) return '';
  let cleaned = rawText;

  // 1. Strip closed <thinking>...</thinking> or <think>...</think> (case-insensitive)
  cleaned = cleaned.replace(/<(?:thinking|think)>[\s\S]*?<\/(?:thinking|think)>/gi, '');

  // 2. Strip unclosed trailing <thinking>... or <think>... (case-insensitive)
  cleaned = cleaned.replace(/<(?:thinking|think)>[\s\S]*$/i, '');

  // 3. Strip orphaned closing </thinking> or </think> (case-insensitive)
  cleaned = cleaned.replace(/<\/(?:thinking|think)>/gi, '');

  // 4. Strip leading harness noise
  cleaned = cleaned.replace(
    /^(?:Wait for the (?:background )?task to complete\.?|Waiting for (?:background )?task\.?|Wait for the command to finish\.?|Let me inspect[^.\n]*\.\s*)\s*/gi,
    ''
  );

  // 5. Strip trailing meta-commentary narrating cards or JSON
  cleaned = cleaned.replace(
    /\n+(?:I have (?:framed|attached|included|provided|appended|added) this as a candidate (?:update|stop|suggestion)[^\n]*|I have (?:appended|included|generated|provided) the (?:JSON|structured|candidate)[^\n]*|See the candidate (?:card|update|suggestion) below[^\n]*)\.?\s*$/gi,
    ''
  );

  return cleaned.trim();
}

export function sanitizeToolErrorMessage(rawMessage: string): string {
  return rawMessage
    .replace(/arn:aws[a-zA-Z0-9\-_:/*]*/g, '[redacted-arn]')
    .replace(/\/roadtrip-copilot\/[a-zA-Z0-9_.\-/]+/g, '[redacted-ssm-parameter]')
    .replace(/sk-or-v1-[a-zA-Z0-9_-]+/g, '[redacted-api-key]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted-token]');
}

export function buildScoutToolProtocol(tools: ToolDeclaration[]): string {
  if (tools.length === 0) return '';
  const names = new Set(tools.map((t) => t.name));
  const lines: string[] = [
    'TOOL EXECUTION PROTOCOL:',
    '- You have live verification and routing tools attached in this session. Always use them to ground recommendations rather than guessing stops, addresses, coordinates, or detour times from memory.',
    '- Batch independent tool calls in parallel within the same turn (for example, search or verify multiple candidates together) to keep responses fast.',
  ];
  if (names.has('resolve_and_standardize_place')) {
    lines.push(
      '- Use resolve_and_standardize_place for every physical stop (meal, fuel, lodging, scenic_pull_off) to verify its real address, entrance coordinates, and Google Place ID.'
    );
  }
  if (names.has('snap_to_highway_corridor')) {
    lines.push(
      '- Use snap_to_highway_corridor for in-transit scenic_drive_by triggers or route anchors. Once it returns a snapped coordinate on the active route or highway corridor, accept it immediately rather than retrying repeatedly.'
    );
  }
  if (names.has('propose_waypoint_actions')) {
    lines.push(
      '- CRITICAL: Whenever you recommend adding, updating, or deleting ANY waypoint or scenic drive-by, you MUST call propose_waypoint_actions BEFORE writing your final reply (calling it never modifies the route automatically; it only creates 1-click preview/apply cards for the driver). Always include a descriptive "name" for every add_waypoint/update_waypoint card. NEVER end a recommendation by asking "Would you like me to add this?" without calling propose_waypoint_actions first. Once propose_waypoint_actions returns status "submitted", do NOT call it again and do NOT duplicate a ```json:suggestions``` block in prose—just write your concise final summary.'
    );
  }
  return lines.join('\n');
}

export function formatScoutToolLabel(
  name: string,
  input: Record<string, unknown>,
  isDone: boolean
): string {
  if (name === 'search_web') {
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    return isDone
      ? query ? `Searched web for "${query}"` : 'Completed web search'
      : query ? `Searching web: "${query}"` : 'Searching the web...';
  }

  if (name === 'read_url_content') {
    const rawUrl = typeof input.Url === 'string' ? input.Url : typeof input.url === 'string' ? input.url : '';
    let host = rawUrl;
    try {
      if (rawUrl) host = new URL(rawUrl).hostname.replace(/^www\./, '');
    } catch {
      // ignore
    }
    return isDone
      ? host ? `Read content from ${host}` : 'Completed reading web content'
      : host ? `Reading content from ${host}` : 'Reading web content...';
  }

  if (name === 'resolve_and_standardize_place') {
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    return isDone
      ? query ? `Verified place "${query}"` : 'Verified place details'
      : query ? `Verifying place: "${query}"` : 'Verifying place details...';
  }

  if (name === 'snap_to_highway_corridor') {
    const road = typeof input.road_name === 'string' ? input.road_name.trim() : '';
    return isDone
      ? road ? `Snapped coordinate to ${road}` : 'Snapped coordinate to highway'
      : road ? `Snapping coordinate to ${road}...` : 'Snapping coordinate to highway...';
  }

  if (name === 'calculate_detour_impact') {
    return isDone ? 'Calculated detour driving impact' : 'Calculating detour driving impact...';
  }

  if (name === 'simulate_schedule_cascade') {
    return isDone ? 'Simulated schedule cascade' : 'Simulating schedule cascade...';
  }

  if (name === 'audit_corridor_waypoints') {
    return isDone ? 'Audited corridor waypoints' : 'Auditing corridor waypoints...';
  }

  if (name === 'propose_waypoint_actions') {
    const count = Array.isArray(input.actions) ? input.actions.length : 0;
    if (isDone) {
      return count === 1
        ? 'Prepared 1 waypoint suggestion card'
        : count > 1
        ? `Prepared ${count} waypoint suggestion cards`
        : 'Prepared waypoint suggestion cards';
    }
    return 'Preparing waypoint suggestion cards...';
  }

  const cleanName = name.replace(/_/g, ' ');
  return isDone ? `Completed ${cleanName}` : `Running ${cleanName}...`;
}
