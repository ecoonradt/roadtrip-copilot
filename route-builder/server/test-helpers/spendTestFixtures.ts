import type { FastifyInstance } from 'fastify';
import type { Socket } from 'node:net';
import type { WaypointContext } from '../types/ai.js';
import type { ScoutTripContext } from '../types/scout.js';

export const MOCK_OPENROUTER_CATALOG = {
  data: [
    {
      id: '~google/gemini-hydrogen-latest',
      name: 'Google: Gemini Hydrogen Latest',
      context_length: 1_048_576,
      architecture: { output_modalities: ['text'] },
      pricing: { prompt: '0.0000015', completion: '0.0000075' },
      supported_parameters: ['tools', 'response_format'],
    },
    {
      id: '~anthropic/claude-haiku-latest',
      name: 'Anthropic: Claude Haiku Latest',
      context_length: 200_000,
      architecture: { output_modalities: ['text'] },
      pricing: { prompt: '0.0000001', completion: '0.0000005' },
      supported_parameters: ['tools'],
    },
  ],
};

export const sampleWaypoint: WaypointContext = {
  id: 'wp_1',
  name: 'Red Rock Vista',
  type: 'scenic_pull_off',
  targetTime: '10:30:00',
  formattedTime: '10:30 AM',
};

export const sampleWaypoint2: WaypointContext = {
  id: 'wp_2',
  name: 'Pine Canyon Overlook',
  type: 'scenic_pull_off',
  targetTime: '12:00:00',
  formattedTime: '12:00 PM',
};

export const sampleTripContext: ScoutTripContext = {
  tripName: 'Sedona Loop',
  date: '2026-10-20',
  origin: 'Phoenix, AZ',
  destination: 'Flagstaff, AZ',
  departureTime: '08:00:00',
  waypoints: [
    { id: 'wp_start', name: 'Phoenix', type: 'origin', lat: 33.4484, lng: -112.074, dwell_minutes: 0 },
    {
      id: 'wp_end',
      name: 'Flagstaff',
      type: 'destination',
      lat: 35.1983,
      lng: -111.6513,
      dwell_minutes: 0,
    },
  ],
};

export function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function makeSseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

export function makeToolCallSseResponse(
  toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
  usage: { prompt_tokens: number; completion_tokens: number; cost: number; cached_tokens?: number }
): Response {
  const deltaToolCalls = toolCalls.map((tc, index) => ({
    index,
    id: tc.id,
    function: { name: tc.name, arguments: JSON.stringify(tc.args) },
  }));
  return makeSseResponse([
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: deltaToolCalls } }] })}\n\n`,
    'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
    `data: ${JSON.stringify({
      choices: [],
      usage: {
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
        ...(usage.cached_tokens !== undefined
          ? { prompt_tokens_details: { cached_tokens: usage.cached_tokens } }
          : {}),
        cost: usage.cost,
      },
    })}\n\n`,
    'data: [DONE]\n\n',
  ]);
}

export async function withTrackedHttpServer(
  app: FastifyInstance,
  fn: (ctx: { baseUrl: string; port: number }) => Promise<void>
): Promise<void> {
  const sockets: Socket[] = [];
  app.server.on('connection', (s: Socket) => {
    sockets.push(s);
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    await fn({ baseUrl: `http://127.0.0.1:${port}`, port });
  } finally {
    for (const s of sockets) {
      if (!s.destroyed) s.destroy();
    }
    await app.close();
  }
}
