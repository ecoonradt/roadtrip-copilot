import { test as base, expect, type Locator, type Page } from '@playwright/test';
import type { AuthStatusResponse } from '../src/types/auth';
import type { RouteResponse, Waypoint } from '../src/types/routing';

const ORIGIN = 'http://127.0.0.1:5174';
const FILE_NAME = 'demo_route.json';
const TRIP_NAME = 'An exceptionally long Southwest road trip through red rock canyons, mountain overlooks, historic towns, and desert vistas';
const USER_NAME = 'Alexandria ' + 'Very Long Browser Regression Driver Name '.repeat(4);
const USER_EMAIL = 'alexandria.' + 'verylongallowlistedroadtripdriver'.repeat(5) + '@example.test';
const AUTH_STATUS: AuthStatusResponse = {
  authEnabled: true,
  authenticated: true,
  authorized: true,
  user: {
    sub: 'browser-test',
    name: USER_NAME,
    email: USER_EMAIL,
    picture: 'https://avatar.example.test/browser-test.png',
  },
};

function gate(open: boolean) {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  if (open) release();
  return { promise, release };
}

function itinerary(pointCount: number) {
  const checkpoints: Waypoint[] = Array.from({ length: pointCount }, (_, index) => ({
    id: `browser-stop-${index}`,
    name: `Southwest scenic stop ${index + 1}`,
    type: index === 0 ? 'origin' : index === pointCount - 1 ? 'destination' : 'scenic_pull_off',
    lat: 33.4357 + index * 0.08,
    lng: -112.0152 + index * 0.02,
    timezone: 'America/Phoenix',
    dwell_minutes: index === 0 || index === pointCount - 1 ? 0 : 15,
    trigger_radius_miles: 0.5,
  }));
  return {
    trip_name: TRIP_NAME,
    dates: { start: '2026-10-20', end: '2026-10-20' },
    metadata: { version: '2.0.0', author: 'Browser regression fixture' },
    days: [{
      day: 1,
      date: '2026-10-20',
      title: 'Red rock overlooks',
      timezone: 'America/Phoenix',
      departure_time: '09:00:00',
      scheduling_mode: 'forward',
      checkpoints,
    }],
  };
}

function routingResponse(url: URL): RouteResponse {
  const coordinates = (url.searchParams.get('coords') || '').split(';').map((coordinate): [number, number] => {
    const [lng, lat] = coordinate.split(',').map(Number);
    return [lng, lat];
  });
  expect(coordinates.length).toBeGreaterThanOrEqual(2);
  expect(coordinates.every((coordinate) => coordinate.every(Number.isFinite))).toBe(true);
  const legs = coordinates.slice(1).map(() => ({
    distanceMeters: 16093.44,
    distanceMiles: 10,
    durationSeconds: 1800,
    durationMinutes: 30,
  }));
  return {
    geometry: { type: 'LineString', coordinates },
    distanceMeters: legs.length * 16093.44,
    distanceMiles: legs.length * 10,
    durationSeconds: legs.length * 1800,
    durationMinutes: legs.length * 30,
    legs,
    cached: false,
  };
}

interface BrowserApi {
  routeRequests: number;
  authRequests: number;
  logoutRequests: number;
  savedBodies: unknown[];
  savedSettingsBodies: unknown[];
  releaseRouting: () => void;
  releaseSave: () => void;
  allowAuth: () => void;
}

interface BrowserOptions {
  pointCount: number;
  holdRouting: boolean;
  holdAuth: boolean;
  authEnabled: boolean;
}

const test = base.extend<BrowserOptions & { api: BrowserApi }>({
  pointCount: [4, { option: true }],
  holdRouting: [false, { option: true }],
  holdAuth: [false, { option: true }],
  authEnabled: [true, { option: true }],
  api: async ({ page, pointCount, holdRouting, holdAuth, authEnabled }, use) => {
    const routeGate = gate(!holdRouting);
    const saveGate = gate(false);
    const authGate = gate(!holdAuth);
    const unexpectedRequests: string[] = [];
    const sample = itinerary(pointCount);
    let pendingAuth = holdAuth;
    let loggedOut = false;
    const api: BrowserApi = {
      routeRequests: 0,
      authRequests: 0,
      logoutRequests: 0,
      savedBodies: [],
      savedSettingsBodies: [],
      releaseRouting: routeGate.release,
      releaseSave: saveGate.release,
      // Existing pending requests stay held; only a new retry is allowed through.
      allowAuth: () => { pendingAuth = false; },
    };
    let currentSettings = {
      schemaVersion: 1,
      updatedAt: '',
      enabledModelIds: null as string[] | null,
      scoutModelId: null as string | null,
      copywriterModelId: null as string | null,
    };

    await page.addInitScript((fileName) => {
      window.localStorage.setItem('copilot_active_file', fileName);
    }, FILE_NAME);

    await page.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== ORIGIN) {
        await route.abort('blockedbyclient');
        return;
      }
      if (!url.pathname.startsWith('/api/')) {
        await route.continue();
        return;
      }
      const endpoint = `${request.method()} ${url.pathname}`;
      switch (endpoint) {
        case 'GET /api/auth/status':
          api.authRequests += 1;
          if (pendingAuth) await authGate.promise;
          if (!authEnabled) {
            await route.fulfill({ json: { authEnabled: false, authenticated: true, authorized: true, user: null } });
            return;
          }
          await route.fulfill({ json: loggedOut ? { ...AUTH_STATUS, authenticated: false, authorized: false, user: null } : AUTH_STATUS });
          return;
        case 'POST /api/auth/logout':
          api.logoutRequests += 1;
          loggedOut = true;
          await route.fulfill({ json: { success: true } });
          return;
        case 'GET /api/ai/status':
          await route.fulfill({
            json: {
              available: true,
              engine: 'openrouter',
              providerName: 'OpenRouter',
              defaultScoutModelId: 'google/gemini-4-hydrogen',
              defaultCopywriterModelId: 'anthropic/claude-haiku-5.5',
              defaultEnabledModelIds: ['google/gemini-4-hydrogen', 'anthropic/claude-haiku-5.5'],
              models: [
                {
                  id: 'google/gemini-4-hydrogen',
                  name: 'Gemini 4 Hydrogen',
                  provider: 'Google',
                  description: 'Mid-tier multimodal route scout',
                  role: 'both',
                  supportsTools: true,
                  contextLength: 1_048_576,
                  pricing: { inputPerMillionUsd: 1.5, outputPerMillionUsd: 7.5 },
                  recommended: true,
                  recommendedRank: 1,
                  recommendedBadge: 'Best Overall',
                },
                {
                  id: 'anthropic/claude-haiku-5.5',
                  name: 'Claude Haiku 5.5',
                  provider: 'Anthropic',
                  description: 'Fast alert copywriter',
                  role: 'both',
                  supportsTools: true,
                  contextLength: 200_000,
                  pricing: { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.5 },
                },
                {
                  id: 'deepseek/deepseek-v4.1-flash',
                  name: 'DeepSeek V4.1 Flash',
                  provider: 'DeepSeek',
                  description: 'Economical open-weight model',
                  role: 'both',
                  supportsTools: true,
                  contextLength: 128_000,
                  pricing: { inputPerMillionUsd: 0.3, outputPerMillionUsd: 1.2 },
                },
              ],
            },
          });
          return;
        case 'GET /api/settings':
          await route.fulfill({ json: currentSettings });
          return;
        case 'PUT /api/settings': {
          const body = JSON.parse(request.postData() || '{}') as Record<string, unknown>;
          api.savedSettingsBodies.push(body);
          currentSettings = {
            schemaVersion: 1,
            updatedAt: '2026-12-11T00:00:00.000Z',
            enabledModelIds:
              body.enabledModelIds !== undefined
                ? (body.enabledModelIds as string[] | null)
                : currentSettings.enabledModelIds,
            scoutModelId:
              body.scoutModelId !== undefined
                ? (body.scoutModelId as string | null)
                : currentSettings.scoutModelId,
            copywriterModelId:
              body.copywriterModelId !== undefined
                ? (body.copywriterModelId as string | null)
                : currentSettings.copywriterModelId,
          };
          await route.fulfill({ json: currentSettings });
          return;
        }
        case 'GET /api/spend': {
          const nowIso = new Date().toISOString();
          const utcMonth = nowIso.slice(0, 7);
          const utcDay = nowIso.slice(0, 10);
          await route.fulfill({
            json: {
              schemaVersion: 1,
              userEmail: 'driver@example.com',
              updatedAt: nowIso,
              totals: {
                turns: 3,
                aiCalls: 4,
                unmeteredAiCalls: 0,
                stalePricedAiCalls: 0,
                inputTokens: 8000,
                outputTokens: 2000,
                cacheReadInputTokens: 500,
                cacheWriteInputTokens: 0,
                googlePlacesCalls: 2,
                braveSearchCalls: 1,
                lambdaDurationMs: 420,
                lambdaRequests: 3,
                s3GetOrHeadOps: 3,
                s3PutOrListOps: 2,
                s3DeleteOps: 0,
                cloudFrontRequests: 3,
                cloudFrontEgressBytes: 1024,
                aiCostNanos: 600_000_000,
                toolCostNanos: 300_000_000,
                infraCostNanos: 100_000_000,
                totalCostNanos: 1_000_000_000,
                aiCostUsd: '0.600000',
                toolCostUsd: '0.300000',
                infraCostUsd: '0.100000',
                totalCostUsd: '1.000000',
              },
              byMonth: {
                [utcMonth]: {
                  turns: 3,
                  aiCalls: 4,
                  unmeteredAiCalls: 0,
                  stalePricedAiCalls: 0,
                  inputTokens: 8000,
                  outputTokens: 2000,
                  cacheReadInputTokens: 500,
                  cacheWriteInputTokens: 0,
                  googlePlacesCalls: 2,
                  braveSearchCalls: 1,
                  lambdaDurationMs: 420,
                  lambdaRequests: 3,
                  s3GetOrHeadOps: 3,
                  s3PutOrListOps: 2,
                  s3DeleteOps: 0,
                  cloudFrontRequests: 3,
                  cloudFrontEgressBytes: 1024,
                  aiCostNanos: 600_000_000,
                  toolCostNanos: 300_000_000,
                  infraCostNanos: 100_000_000,
                  totalCostNanos: 1_000_000_000,
                  aiCostUsd: '0.600000',
                  toolCostUsd: '0.300000',
                  infraCostUsd: '0.100000',
                  totalCostUsd: '1.000000',
                },
              },
              byDay: {
                [utcDay]: {
                  turns: 2,
                  aiCalls: 3,
                  unmeteredAiCalls: 0,
                  stalePricedAiCalls: 0,
                  inputTokens: 5000,
                  outputTokens: 1200,
                  cacheReadInputTokens: 500,
                  cacheWriteInputTokens: 0,
                  googlePlacesCalls: 2,
                  braveSearchCalls: 1,
                  lambdaDurationMs: 300,
                  lambdaRequests: 2,
                  s3GetOrHeadOps: 2,
                  s3PutOrListOps: 1,
                  s3DeleteOps: 0,
                  cloudFrontRequests: 2,
                  cloudFrontEgressBytes: 512,
                  aiCostNanos: 400_000_000,
                  toolCostNanos: 200_000_000,
                  infraCostNanos: 40_000_000,
                  totalCostNanos: 640_000_000,
                  aiCostUsd: '0.400000',
                  toolCostUsd: '0.200000',
                  infraCostUsd: '0.040000',
                  totalCostUsd: '0.640000',
                },
              },
              byModel: {
                'openrouter:google/gemini-hydrogen-latest': {
                  turns: 2,
                  aiCalls: 3,
                  unmeteredAiCalls: 0,
                  stalePricedAiCalls: 0,
                  inputTokens: 6000,
                  outputTokens: 1500,
                  cacheReadInputTokens: 500,
                  cacheWriteInputTokens: 0,
                  googlePlacesCalls: 2,
                  braveSearchCalls: 1,
                  lambdaDurationMs: 300,
                  lambdaRequests: 2,
                  s3GetOrHeadOps: 2,
                  s3PutOrListOps: 1,
                  s3DeleteOps: 0,
                  cloudFrontRequests: 2,
                  cloudFrontEgressBytes: 512,
                  aiCostNanos: 450_000_000,
                  toolCostNanos: 250_000_000,
                  infraCostNanos: 100_000_000,
                  totalCostNanos: 800_000_000,
                  aiCostUsd: '0.450000',
                  toolCostUsd: '0.250000',
                  infraCostUsd: '0.100000',
                  totalCostUsd: '0.800000',
                },
                'openrouter:anthropic/claude-haiku-latest': {
                  turns: 1,
                  aiCalls: 1,
                  unmeteredAiCalls: 0,
                  stalePricedAiCalls: 0,
                  inputTokens: 2000,
                  outputTokens: 500,
                  cacheReadInputTokens: 0,
                  cacheWriteInputTokens: 0,
                  googlePlacesCalls: 0,
                  braveSearchCalls: 0,
                  lambdaDurationMs: 120,
                  lambdaRequests: 1,
                  s3GetOrHeadOps: 1,
                  s3PutOrListOps: 1,
                  s3DeleteOps: 0,
                  cloudFrontRequests: 1,
                  cloudFrontEgressBytes: 512,
                  aiCostNanos: 150_000_000,
                  toolCostNanos: 50_000_000,
                  infraCostNanos: 0,
                  totalCostNanos: 200_000_000,
                  aiCostUsd: '0.150000',
                  toolCostUsd: '0.050000',
                  infraCostUsd: '0.000000',
                  totalCostUsd: '0.200000',
                },
              },
              byOperation: {
                scout_chat: {
                  turns: 2,
                  aiCalls: 3,
                  unmeteredAiCalls: 0,
                  stalePricedAiCalls: 0,
                  inputTokens: 6000,
                  outputTokens: 1500,
                  cacheReadInputTokens: 500,
                  cacheWriteInputTokens: 0,
                  googlePlacesCalls: 2,
                  braveSearchCalls: 1,
                  lambdaDurationMs: 300,
                  lambdaRequests: 2,
                  s3GetOrHeadOps: 2,
                  s3PutOrListOps: 1,
                  s3DeleteOps: 0,
                  cloudFrontRequests: 2,
                  cloudFrontEgressBytes: 512,
                  aiCostNanos: 450_000_000,
                  toolCostNanos: 250_000_000,
                  infraCostNanos: 100_000_000,
                  totalCostNanos: 800_000_000,
                  aiCostUsd: '0.450000',
                  toolCostUsd: '0.250000',
                  infraCostUsd: '0.100000',
                  totalCostUsd: '0.800000',
                },
                copilot_alert: {
                  turns: 1,
                  aiCalls: 1,
                  unmeteredAiCalls: 0,
                  stalePricedAiCalls: 0,
                  inputTokens: 2000,
                  outputTokens: 500,
                  cacheReadInputTokens: 0,
                  cacheWriteInputTokens: 0,
                  googlePlacesCalls: 0,
                  braveSearchCalls: 0,
                  lambdaDurationMs: 120,
                  lambdaRequests: 1,
                  s3GetOrHeadOps: 1,
                  s3PutOrListOps: 1,
                  s3DeleteOps: 0,
                  cloudFrontRequests: 1,
                  cloudFrontEgressBytes: 512,
                  aiCostNanos: 150_000_000,
                  toolCostNanos: 50_000_000,
                  infraCostNanos: 0,
                  totalCostNanos: 200_000_000,
                  aiCostUsd: '0.150000',
                  toolCostUsd: '0.050000',
                  infraCostUsd: '0.000000',
                  totalCostUsd: '0.200000',
                },
              },
              recentTurns: [
                {
                  turnId: 'turn_e2e_1',
                  timestamp: nowIso,
                  operation: 'scout_chat',
                  status: 'success',
                  providerId: 'openrouter',
                  modelId: 'google/gemini-hydrogen-latest',
                  aiCalls: 2,
                  unmeteredAiCalls: 0,
                  stalePricedAiCalls: 0,
                  inputTokens: 4000,
                  outputTokens: 1000,
                  cacheReadInputTokens: 500,
                  cacheWriteInputTokens: 0,
                  googlePlacesCalls: 2,
                  braveSearchCalls: 1,
                  infra: {
                    lambdaDurationMs: 200,
                    lambdaRequests: 1,
                    s3GetOrHeadOps: 1,
                    s3PutOrListOps: 1,
                    s3DeleteOps: 0,
                    cloudFrontRequests: 1,
                    cloudFrontEgressBytes: 256,
                    costNanos: 50_000_000,
                  },
                  aiCostNanos: 300_000_000,
                  toolCostNanos: 250_000_000,
                  infraCostNanos: 50_000_000,
                  totalCostNanos: 600_000_000,
                  totalCostUsd: '0.600000',
                },
              ],
              billing: {
                recoveryFactor: '1.25',
                rawTotalCostNanos: 1_000_000_000,
                rawTotalCostUsd: '1.000000',
                bufferCostNanos: 250_000_000,
                bufferCostUsd: '0.250000',
                billedTotalCostNanos: 1_250_000_000,
                billedTotalCostUsd: '1.250000',
              },
            },
          });
          return;
        }
        case 'GET /api/ai/scout/quick-prompts':
          await route.fulfill({ json: { prompts: [] } });
          return;
        case `GET /api/itineraries/${FILE_NAME}`:
          await route.fulfill({ json: sample });
          return;
        case 'GET /api/routing/route': {
          const response = routingResponse(url);
          api.routeRequests += 1;
          await routeGate.promise;
          await route.fulfill({ json: response });
          return;
        }
        case `POST /api/itineraries/${FILE_NAME}`:
          api.savedBodies.push(JSON.parse(request.postData() || 'null') as unknown);
          await saveGate.promise;
          await route.fulfill({ json: { success: true, fileName: FILE_NAME, filePath: `/fixtures/${FILE_NAME}` } });
          return;
        default:
          unexpectedRequests.push(endpoint);
          await route.fulfill({ status: 500, json: { error: `Missing browser fixture: ${endpoint}` } });
      }
    });

    try {
      await use(api);
    } finally {
      // Always settle held handlers before removing routes, including on assertion failure.
      routeGate.release();
      saveGate.release();
      authGate.release();
      await page.unrouteAll({ behavior: 'wait' });
      expect(unexpectedRequests, 'No API request may reach a backend or use an implicit fixture').toEqual([]);
    }
  },
});

async function assertHeaderGeometry(page: Page, state: string) {
  const errors = await page.getByRole('banner').evaluate((header) => {
    const problems: string[] = [];
    const bounds = header.getBoundingClientRect();
    const visible = (element: Element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' &&
        style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.opacity !== '0';
    };
    const describe = (element: Element) => element.getAttribute('aria-label') || element.getAttribute('title') ||
      element.textContent?.trim().slice(0, 70) || element.tagName;
    const withinHeader = (element: Element) => {
      const rect = element.getBoundingClientRect();
      if (rect.left < Math.max(0, bounds.left) - 1 || rect.right > Math.min(innerWidth, bounds.right) + 1 ||
        rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1) {
        problems.push(`Out of header/viewport bounds: ${describe(element)} ${JSON.stringify(rect.toJSON())}`);
      }
    };
    const noOverlap = (elements: Element[], label: string) => {
      for (let left = 0; left < elements.length; left += 1) {
        for (let right = left + 1; right < elements.length; right += 1) {
          const a = elements[left].getBoundingClientRect();
          const b = elements[right].getBoundingClientRect();
          if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
            Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) {
            problems.push(`${label} overlap: ${describe(elements[left])} / ${describe(elements[right])}`);
          }
        }
      }
    };
    if (Math.abs(bounds.height - 56) > 0.5) problems.push(`Header height is ${bounds.height}, expected 56`);
    if (header.scrollWidth > header.clientWidth + 1) problems.push(`Header scroll width ${header.scrollWidth} > ${header.clientWidth}`);
    if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) problems.push('Document overflows horizontally');
    const groups = Array.from(header.children).filter(visible);
    const controls = Array.from(header.querySelectorAll('button, a[href], input, select')).filter(visible);
    groups.forEach(withinHeader);
    controls.forEach(withinHeader);
    noOverlap(groups, 'Top-level group');
    noOverlap(controls, 'Control');
    return problems;
  });
  expect(errors, state).toEqual([]);
}

async function assertViewportBounded(locator: Locator) {
  const dimensions = await locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      viewportWidth: innerWidth,
      viewportHeight: innerHeight,
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    };
  });
  expect(dimensions.left).toBeGreaterThanOrEqual(0);
  expect(dimensions.top).toBeGreaterThanOrEqual(0);
  expect(dimensions.right).toBeLessThanOrEqual(dimensions.viewportWidth);
  expect(dimensions.bottom).toBeLessThanOrEqual(dimensions.viewportHeight);
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.clientWidth + 1);
}

async function expectAccountDetails(page: Page) {
  const panel = page.getByRole('dialog', { name: 'Account', exact: true });
  await expect(panel).toBeVisible();
  await expect(panel.getByText(USER_NAME, { exact: true })).toBeVisible();
  await expect(panel.getByText(USER_EMAIL, { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Sign out', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Account', exact: true })).toHaveAttribute('aria-expanded', 'true');
  await assertViewportBounded(panel);
}

test.describe('App header single-row browser geometry', () => {
  for (const width of [1024, 1280, 1366, 1440, 1536, 1920]) {
    for (const [mode, pointCount] of [['single-leg', 4], ['multi-leg', 14]] as const) {
      test.describe(`${width}px ${mode}`, () => {
        test.use({ viewport: { width, height: 900 }, pointCount, holdRouting: true });

        test('keeps long content, routing, inline edit, dirty and saving states within one row', async ({ page, api }) => {
          await page.goto('/');
          const header = page.getByRole('banner');
          const account = header.getByRole('button', { name: 'Account', exact: true });
          const save = header.getByRole('button', { name: 'Save itinerary', exact: true });
          const exportButton = header.getByRole('button', { name: 'Export itinerary', exact: true });
          await expect(account).toBeVisible();
          await expect(header.getByTitle('Rename this trip')).toHaveText(TRIP_NAME);
          await expect.poll(() => api.routeRequests).toBeGreaterThan(0);
          await expect(save).toBeDisabled();
          await expect(exportButton).toBeDisabled();
          await assertHeaderGeometry(page, `${width}px ${mode}: routing`);

          api.releaseRouting();
          await expect(save).toBeEnabled();
          await expect(exportButton).toBeEnabled();
          await assertHeaderGeometry(page, `${width}px ${mode}: routed with positive distance and dwell`);
          if (width >= 1280) {
            await expect(header.getByTitle('Total Drive Distance')).toBeVisible();
            await expect(header.getByTitle('Total Driving Time')).toBeVisible();
          }
          if (width >= 1536) {
            await expect(header.getByTitle('Total Elapsed Time (Drive + Stops)')).toBeVisible();
          }
          for (const name of ['Trip schedule', 'Switch itinerary', 'Route Scout', 'Export itinerary']) {
            // Trial clicks check native hit-testing/actionability, not just render-tree presence.
            await header.getByRole('button', { name, exact: true }).click({ trial: true });
          }
          if (mode === 'single-leg') {
            const maps = header.getByTitle('Open navigation in Google Maps');
            await expect(maps).toHaveAttribute('href', /^https:\/\/www\.google\.com\/maps\/dir\//);
            await maps.click({ trial: true });
            await header.getByTitle('Copy Google Maps navigation link').click({ trial: true });
          } else {
            const maps = header.getByTitle('View Google Maps multi-leg links');
            await maps.click();
            const links = header.getByRole('link', { name: 'Open', exact: true });
            await expect(links).toHaveCount(2);
            for (const link of await links.all()) {
              await expect(link).toHaveAttribute('href', /^https:\/\/www\.google\.com\/maps\/dir\//);
              await link.click({ trial: true });
            }
            await maps.click();
          }

          await header.getByTitle('Rename this trip').click();
          const editor = header.getByRole('textbox');
          await expect(editor).toBeFocused();
          await expect(editor).toHaveValue(TRIP_NAME);
          const renamed = ('Renamed ' + TRIP_NAME).slice(0, 80);
          await editor.fill(renamed);
          await assertHeaderGeometry(page, `${width}px ${mode}: focused title input`);
          await editor.press('Enter');
          await expect(header.getByTitle('Rename this trip')).toHaveText(renamed);
          await expect(save).toHaveAttribute('title', /Unsaved changes/i);
          await assertHeaderGeometry(page, `${width}px ${mode}: dirty title`);

          await save.click();
          await expect.poll(() => api.savedBodies.length).toBe(1);
          expect(api.savedBodies[0]).toMatchObject({ content: { trip_name: renamed } });
          await expect(save).toBeDisabled();
          await assertHeaderGeometry(page, `${width}px ${mode}: saving`);
          api.releaseSave();
          await expect(save).toBeEnabled();
          await expect(save).toHaveAttribute('title', /All changes saved/i);
          await assertHeaderGeometry(page, `${width}px ${mode}: saved`);

          await expect(page.getByRole('dialog', { name: 'Account', exact: true })).toHaveCount(0);
          await expect(header.getByText(USER_NAME, { exact: true })).toHaveCount(0);
          await expect(header.getByText(USER_EMAIL, { exact: true })).toHaveCount(0);
          await expect(header.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0);
          await account.click();
          await expectAccountDetails(page);
          await page.keyboard.press('Escape');
          await expect(account).toBeFocused();
          await expect(account).toHaveAttribute('aria-expanded', 'false');
        });
      });
    }
  }
});

test.describe('Trip schedule dropdown browser geometry', () => {
  for (const width of [1024, 1366]) {
    test.describe(`${width}px`, () => {
      test.use({ viewport: { width, height: 900 } });

      test('wraps Ad-Hoc guidance without clipping text or mode controls', async ({ page, api }) => {
        await page.goto('/');
        await expect.poll(() => api.routeRequests).toBeGreaterThan(0);
        await expect(page.getByRole('button', { name: 'Save itinerary', exact: true })).toBeEnabled();
        const schedule = page.getByRole('button', { name: 'Trip schedule', exact: true });
        await schedule.click();
        const panel = page.getByText('Trip Schedule', { exact: true }).locator('..').locator('..');
        await expect(panel).toBeVisible();
        await assertViewportBounded(panel);
        await panel.getByRole('button', { name: 'Ad-Hoc', exact: true }).click();
        await expect(panel.getByText('Dynamic Drive Offsets', { exact: true })).toBeVisible();
        const paragraph = panel.locator('p').filter({ hasText: 'Departure time is captured when you begin driving in the car.' });
        await expect(paragraph).toHaveText('Departure time is captured when you begin driving in the car. Checkpoints calculate arrival times dynamically based on cumulative drive and dwell durations.');
        await assertViewportBounded(panel);
        await assertViewportBounded(paragraph);

        const textProblems = await panel.evaluate((element) => {
          const problems: string[] = [];
          const panelBounds = element.getBoundingClientRect();
          for (const content of Array.from(element.querySelectorAll('button, p'))) {
            const bounds = content.getBoundingClientRect();
            const label = content.textContent?.trim() || content.tagName;
            if (bounds.left < panelBounds.left || bounds.right > panelBounds.right ||
              bounds.top < panelBounds.top || bounds.bottom > panelBounds.bottom) {
              problems.push(`Content outside panel: ${label}`);
            }
            if (content.scrollWidth > content.clientWidth + 1 || content.scrollHeight > content.clientHeight + 1) {
              problems.push(`Content internally overflows: ${label}`);
            }
            // Range boxes expose text spilling or clipped by overflow:hidden, even when the element itself fits.
            const range = document.createRange();
            range.selectNodeContents(content);
            const lines = Array.from(range.getClientRects());
            for (const line of lines) {
              if (line.left < Math.max(0, bounds.left) - 1 || line.right > Math.min(innerWidth, bounds.right) + 1 ||
                line.top < bounds.top - 1 || line.bottom > Math.min(innerHeight, bounds.bottom) + 1) {
                problems.push(`Rendered text clipped or outside bounds: ${label}`);
              }
            }
            if (content.tagName === 'P' && new Set(lines.map((line) => line.top)).size < 2) {
              problems.push('Ad-Hoc guidance does not wrap onto multiple lines');
            }
          }
          return problems;
        });
        expect(textProblems, `${width}px Ad-Hoc panel text and controls`).toEqual([]);
        for (const name of ['Depart At', 'Catch-Up', 'Ad-Hoc']) {
          await panel.getByRole('button', { name, exact: true }).click({ trial: true });
        }
        await panel.getByRole('button', { name: 'Depart At', exact: true }).click();
        await expect(paragraph).toHaveCount(0);
        await panel.getByRole('button', { name: 'Ad-Hoc', exact: true }).click();
        await expect(paragraph).toBeVisible();
        await schedule.click();
        await expect(panel).toHaveCount(0);
      });
    });
  }
});

test.describe('Account menu real keyboard and pointer behavior', () => {
  test.use({ viewport: { width: 1280, height: 900 } });
  test.beforeEach(async ({ page, api }) => {
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Account', exact: true })).toBeVisible();
    await expect.poll(() => api.routeRequests).toBeGreaterThan(0);
    await expect(page.getByRole('button', { name: 'Save itinerary', exact: true })).toBeEnabled();
  });

  for (const key of ['Enter', 'Space']) {
    test(`opens from native ${key} activation with an avatar-only trigger`, async ({ page }) => {
      const account = page.getByRole('button', { name: 'Account', exact: true });
      await expect(account).toHaveAttribute('aria-haspopup', 'dialog');
      await expect(account).toHaveAttribute('aria-expanded', 'false');
      await expect(page.getByRole('dialog', { name: 'Account', exact: true })).toHaveCount(0);
      await expect(account).not.toContainText(USER_NAME);
      await expect(account).not.toContainText(USER_EMAIL);
      await account.focus();
      await account.press(key);
      await expectAccountDetails(page);
    });
  }

  test('Escape dismisses from inside the panel and restores trigger focus', async ({ page }) => {
    const account = page.getByRole('button', { name: 'Account', exact: true });
    await account.click();
    await expectAccountDetails(page);
    const signOut = page.getByRole('dialog', { name: 'Account', exact: true }).getByRole('button', { name: 'Sign out', exact: true });
    await signOut.focus();
    await signOut.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Account', exact: true })).toHaveCount(0);
    await expect(account).toHaveAttribute('aria-expanded', 'false');
    await expect(account).toBeFocused();
  });

  test('an outside pointer click dismisses the panel', async ({ page }) => {
    await page.getByRole('button', { name: 'Account', exact: true }).click();
    await expectAccountDetails(page);
    await page.getByRole('heading', { name: 'Roadtrip Co-Pilot', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Account', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Account', exact: true })).toHaveAttribute('aria-expanded', 'false');
  });

  test('Tab moving focus outside dismisses without returning focus to the trigger', async ({ page }) => {
    const account = page.getByRole('button', { name: 'Account', exact: true });
    await account.click();
    await expectAccountDetails(page);
    const signOut = page.getByRole('dialog', { name: 'Account', exact: true }).getByRole('button', { name: 'Sign out', exact: true });
    await signOut.focus();
    await signOut.press('Tab');
    await expect(page.getByRole('dialog', { name: 'Account', exact: true })).toHaveCount(0);
    await expect(account).not.toBeFocused();
    await expect(account).toHaveAttribute('aria-expanded', 'false');
    expect(await page.evaluate(() => document.activeElement?.matches('button, a[href], input, select, textarea, [tabindex]'))).toBe(true);
  });

  test('Sign out sends the mocked POST and returns to the sign-in gate', async ({ page, api }) => {
    await page.getByRole('button', { name: 'Account', exact: true }).click();
    await expectAccountDetails(page);
    const logout = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/auth/logout' && request.method() === 'POST');
    await page.getByRole('dialog', { name: 'Account', exact: true }).getByRole('button', { name: 'Sign out', exact: true }).click();
    await logout;
    await expect.poll(() => api.logoutRequests).toBe(1);
    await expect(page.getByRole('banner')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Continue with Google', exact: true })).toBeVisible();
  });

  test('keyboard logout preserves trigger focus while pending and after 503, then allows retry', async ({ page, api }) => {
    const logoutGate = gate(false);
    let attempts = 0;
    await page.route('**/api/auth/logout', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback();
        return;
      }
      attempts += 1;
      if (attempts === 1) {
        await logoutGate.promise;
        await route.fulfill({ status: 503, json: { error: 'Logout temporarily unavailable' } });
        return;
      }
      await route.fallback();
    });

    try {
      const account = page.getByRole('button', { name: 'Account', exact: true });
      const panel = page.getByRole('dialog', { name: 'Account', exact: true });
      await account.focus();
      await page.keyboard.press('Enter');
      await expectAccountDetails(page);
      await expect(panel.getByRole('button', { name: 'Total Spend', exact: true })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(panel.getByRole('button', { name: 'Settings', exact: true })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(panel.getByRole('button', { name: 'Sign out', exact: true })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect.poll(() => attempts).toBe(1);
      await expect(panel).toHaveCount(0);
      await expect(account).toHaveAttribute('aria-expanded', 'false');
      await expect(account).toBeFocused();
      await expect(page.getByRole('banner')).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);

      const failure = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/auth/logout' && response.status() === 503);
      logoutGate.release();
      await failure;
      await expect(page.getByRole('alert')).toBeVisible();
      await expect(page.getByRole('alert')).toContainText('Failed to sign out (Logout failed with status 503). Please try again.');
      await expect(panel).toHaveCount(0);
      await expect(account).toBeFocused();

      // Do not focus the trigger again: retry must work from the focus retained through the failed request.
      await page.keyboard.press('Enter');
      await expectAccountDetails(page);
      await expect(panel.getByRole('button', { name: 'Total Spend', exact: true })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(panel.getByRole('button', { name: 'Settings', exact: true })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(panel.getByRole('button', { name: 'Sign out', exact: true })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect.poll(() => attempts).toBe(2);
      await expect.poll(() => api.logoutRequests).toBe(1);
      await expect(page.getByRole('banner')).toHaveCount(0);
      await expect(page.getByRole('link', { name: 'Continue with Google', exact: true })).toBeVisible();
    } finally {
      logoutGate.release();
    }
  });
});

test.describe('Auth recovery browser smoke', () => {
  test.use({ viewport: { width: 1280, height: 900 }, holdAuth: true });

  test('pending auth never flashes the studio, times out, and Retry restores the real header', async ({ page, api }) => {
    await page.clock.install({ time: new Date('2026-10-20T12:00:00Z') });
    await page.clock.pauseAt(new Date('2026-10-20T12:00:01Z'));
    await page.goto('/');
    await expect.poll(() => api.authRequests).toBeGreaterThan(0);
    await expect(page.getByRole('banner')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Continue with Google', exact: true })).toHaveCount(0);
    const connecting = page.getByRole('status').filter({ hasText: /connecting/i });
    await page.clock.runFor(749);
    await expect(connecting).toHaveCount(0);
    await page.clock.runFor(1);
    await expect(connecting).toBeVisible();
    await expect(page.getByRole('banner')).toHaveCount(0);
    await page.clock.runFor(14250);
    const retry = page.getByRole('button', { name: /Retry/ });
    await expect(retry).toBeVisible();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByRole('banner')).toHaveCount(0);
    await expect(connecting).toHaveCount(0);

    api.allowAuth();
    await page.clock.resume();
    await retry.click();
    await expect(page.getByRole('button', { name: 'Account', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save itinerary', exact: true })).toBeEnabled();
    await expect(page.getByRole('banner').getByTitle('Rename this trip')).toHaveText(TRIP_NAME);
    await expect(retry).toHaveCount(0);
    await assertHeaderGeometry(page, 'recovered auth');
  });
});

test.describe('Settings modal model curation', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('opens Settings from Account menu, searches/toggles models, saves, and keeps header intact', async ({ page, api }) => {
    await page.goto('/');
    await assertHeaderGeometry(page, 'before opening settings');

    await page.getByRole('button', { name: 'Account', exact: true }).click();
    await page.getByRole('dialog', { name: 'Account', exact: true }).getByRole('button', { name: 'Settings', exact: true }).click();

    const modal = page.getByRole('dialog', { name: 'Settings', exact: true });
    await expect(modal).toBeVisible();
    await assertViewportBounded(modal);

    await expect(modal.getByRole('button', { name: /App Recommendations/i })).toHaveAttribute('aria-expanded', 'true');
    await expect(modal.getByRole('button', { name: /DeepSeek/i })).toHaveAttribute('aria-expanded', 'false');

    await modal.getByLabel('Search models').fill('DeepSeek');
    const deepSeekCheckbox = modal.getByLabel('Enable DeepSeek V4.1 Flash');
    await expect(deepSeekCheckbox).not.toBeChecked();
    await deepSeekCheckbox.check();
    await expect(deepSeekCheckbox).toBeChecked();

    await modal.getByLabel('Default Alerts & Titles Model').selectOption('deepseek/deepseek-v4.1-flash');

    await modal.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect.poll(() => api.savedSettingsBodies.length).toBe(1);
    expect(api.savedSettingsBodies[0]).toMatchObject({
      enabledModelIds: [
        'google/gemini-4-hydrogen',
        'anthropic/claude-haiku-5.5',
        'deepseek/deepseek-v4.1-flash',
      ],
      scoutModelId: 'google/gemini-4-hydrogen',
      copywriterModelId: 'deepseek/deepseek-v4.1-flash',
    });
    await assertHeaderGeometry(page, 'after saving settings');

    // Confirm the AI Alerts button tooltip reflects the saved default Copywriter model
    await expect(page.getByRole('button', { name: 'AI Alerts', exact: true })).toHaveAttribute(
      'title',
      /DeepSeek V4\.1 Flash/
    );

    // Open Route Scout drawer and confirm the newly enabled model appears in its picker
    await page.getByRole('button', { name: 'Route Scout', exact: true }).click();
    const scoutModelSelect = page.getByRole('combobox', { name: 'Route Scout AI Model' });
    await expect(scoutModelSelect).toBeVisible();
    await expect(scoutModelSelect.locator('option[value="deepseek/deepseek-v4.1-flash"]')).toHaveCount(1);
  });
});

for (const width of [768, 1024]) {
  test.describe(`Header standalone Settings button at ${width}px (auth disabled)`, () => {
    test.use({ viewport: { width, height: 800 }, authEnabled: false });

    test(`keeps single-row header geometry with standalone Settings button at ${width}px`, async ({ page, api }) => {
      await page.goto('/');
      await expect.poll(() => api.authRequests).toBeGreaterThan(0);
      const settingsButton = page.getByRole('button', { name: 'Settings', exact: true });
      await expect(settingsButton).toBeVisible();
      await assertHeaderGeometry(page, `auth disabled at ${width}px`);
      await settingsButton.click();
      await expect(page.getByRole('dialog', { name: 'Settings', exact: true })).toBeVisible();
    });
  });
}

test.describe('Usage & Spend visibility acceptance tests', () => {
  test.describe('authenticated Account popover and Usage & Spend modal', () => {
    test.use({ viewport: { width: 1280, height: 800 }, authEnabled: true });

    test('opens Usage & Spend from Account popover, navigates tabs, stays viewport-bounded, and keeps 56px header', async ({ page, api }) => {
      await page.goto('/');
      await expect.poll(() => api.authRequests).toBeGreaterThan(0);
      await assertHeaderGeometry(page, 'before opening Usage & Spend');

      await page.getByRole('button', { name: 'Account', exact: true }).click();
      const accountPanel = page.getByRole('dialog', { name: 'Account', exact: true });
      await expect(accountPanel).toBeVisible();

      const totalSpendButton = accountPanel.getByRole('button', { name: 'Total Spend', exact: true });
      await expect(totalSpendButton).toBeVisible();
      await expect(totalSpendButton).toContainText('$1.25');

      await totalSpendButton.click();
      await expect(accountPanel).toHaveCount(0);

      const spendDialog = page.getByRole('dialog', { name: 'Usage & Spend', exact: true });
      await expect(spendDialog).toBeVisible();
      await expect(spendDialog).toContainText('$1.25');
      await expect(spendDialog).toContainText('Includes 25% fee & overhead buffer');
      await expect(spendDialog).toContainText('AI Models');
      await expect(spendDialog).toContainText('Places & Web Search');
      await expect(spendDialog).toContainText('Cloud Infrastructure');
      await expect(spendDialog).toContainText('Fee & Overhead Buffer (+25%)');

      const dailyToggle = spendDialog.getByRole('button', { name: 'Daily (14d)', exact: true });
      await dailyToggle.click();
      await expect(dailyToggle).toHaveAttribute('aria-pressed', 'true');

      await spendDialog.getByRole('tab', { name: 'By Model', exact: true }).click();
      await expect(spendDialog).toContainText('Gemini Hydrogen Latest');
      await expect(spendDialog).toContainText('Claude Haiku Latest');
      await expect(spendDialog).not.toContainText('openrouter:');

      await spendDialog.getByRole('tab', { name: 'Recent Activity', exact: true }).click();
      await expect(spendDialog).toContainText('Route Scout');
      await expect(spendDialog).toContainText('2 Places');
      await expect(spendDialog).toContainText('1 Web');
      await expect(spendDialog).toContainText('Completed');

      await assertViewportBounded(spendDialog);

      await page.keyboard.press('Escape');
      await expect(spendDialog).toHaveCount(0);
      await assertHeaderGeometry(page, 'after closing Usage & Spend modal');
    });

    test('shows explicit error and Retry recovery when GET /api/spend fails without $0.00 fallback', async ({ page, api }) => {
      let spendRequests = 0;
      let allowSpendSuccess = false;
      await page.route('**/api/spend', async (route) => {
        spendRequests += 1;
        if (!allowSpendSuccess) {
          await route.fulfill({
            status: 500,
            json: { error: 'Spend service unavailable' },
          });
          return;
        }
        await route.fallback();
      });

      await page.goto('/');
      await expect.poll(() => api.authRequests).toBeGreaterThan(0);
      await expect.poll(() => spendRequests).toBeGreaterThan(0);

      await page.getByRole('button', { name: 'Account', exact: true }).click();
      const accountPanel = page.getByRole('dialog', { name: 'Account', exact: true });
      await expect(accountPanel).toBeVisible();
      await expect(accountPanel).toContainText('Unable to load');
      await expect(accountPanel).not.toContainText('$0.00');

      const requestsBeforeRetry = spendRequests;
      const retryButton = accountPanel.getByRole('button', { name: 'Retry loading spend', exact: true });
      await expect(retryButton).toBeVisible();
      allowSpendSuccess = true;
      await retryButton.click();

      await expect.poll(() => spendRequests).toBeGreaterThan(requestsBeforeRetry);
      const recoveredButton = accountPanel.getByRole('button', { name: 'Total Spend', exact: true });
      await expect(recoveredButton).toBeVisible();
      await expect(recoveredButton).toContainText('$1.25');

      await recoveredButton.click();
      await expect(page.getByRole('dialog', { name: 'Usage & Spend', exact: true })).toContainText('$1.25');
    });
  });

  test.describe('auth-disabled Settings -> Usage & Spend access', () => {
    test.use({ viewport: { width: 1024, height: 800 }, authEnabled: false });

    test('opens Usage & Spend from Settings modal and keeps 56px single-row header', async ({ page, api }) => {
      await page.goto('/');
      await expect.poll(() => api.authRequests).toBeGreaterThan(0);
      await assertHeaderGeometry(page, 'auth-disabled before Usage & Spend');

      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      const settingsDialog = page.getByRole('dialog', { name: 'Settings', exact: true });
      await expect(settingsDialog).toBeVisible();

      await settingsDialog.getByRole('button', { name: 'Usage & Spend', exact: true }).click();
      await expect(settingsDialog).toHaveCount(0);

      const spendDialog = page.getByRole('dialog', { name: 'Usage & Spend', exact: true });
      await expect(spendDialog).toBeVisible();
      await expect(spendDialog).toContainText('$1.25');
      await assertViewportBounded(spendDialog);

      await page.keyboard.press('Escape');
      await expect(spendDialog).toHaveCount(0);
      await assertHeaderGeometry(page, 'auth-disabled after closing Usage & Spend');
    });
  });
});

