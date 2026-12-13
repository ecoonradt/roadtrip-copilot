import React from 'react';
import * as renderer from 'react-test-renderer';
import type { ReactTestRenderer, ReactTestInstance } from 'react-test-renderer';
import { beforeEach, afterEach, vi } from 'vitest';
import { calculateTimelineCascade } from '../engine/cascade';
import { formatMultiDayItinerary, type ItineraryExportModel, type MultiDayItineraryV2 } from '../engine/export';
import type { Waypoint, RouteResponse, GeocodeResult } from '../types/routing';
import type { TimelineCascadeResult } from '../engine/types';
import type { ParsedTrip } from '../engine/itineraryParser';

class ApiErrorMock extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

const mockedApi = vi.hoisted(() => ({
  ApiError: class ApiError extends Error {
    readonly status: number;
    constructor(message: string, status: number) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
    }
  },
  fetchItinerary: vi.fn(),
  fetchItineraryList: vi.fn(),
  deleteItinerary: vi.fn(),
  fetchRoute: vi.fn(),
  fetchAiStatus: vi.fn(),
  saveItinerary: vi.fn(),
  stageItinerary: vi.fn(),
  fetchAuthStatus: vi.fn(),
  logoutAuth: vi.fn(),
  fetchUserSettings: vi.fn(),
  saveUserSettings: vi.fn(),
  fetchUserSpend: vi.fn(),
}));
export const api = mockedApi;
export const act = renderer.act;
const create = renderer.create;
vi.mock('../services/api', () => mockedApi);
vi.mock('../components/MapCanvas', () => ({ MapCanvas: (props: Record<string, unknown>) => React.createElement('test-map', props) }));
vi.mock('../components/AppHeader', () => ({ AppHeader: (props: Record<string, unknown>) => React.createElement('test-header', props) }));
vi.mock('../components/TimelineSidebar', () => ({ TimelineSidebar: (props: Record<string, unknown>) => React.createElement('test-sidebar', props) }));
vi.mock('../components/RouteSelectorModal', () => ({ RouteSelectorModal: (props: Record<string, unknown>) => React.createElement('test-selector', props) }));
vi.mock('../components/ExportModal', () => ({ ExportModal: (props: Record<string, unknown>) => React.createElement('test-export', props) }));
vi.mock('../components/RouteScoutDrawer', () => ({ RouteScoutDrawer: (props: Record<string, unknown>) => React.createElement('test-scout', props) }));
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:image/png;base64,test' } }));
import { App } from '../App';
import { DayTabBar } from '../components/DayTabBar';
import type { AppHeader } from '../components/AppHeader';

type AppHeaderProps = React.ComponentProps<typeof AppHeader>;

export type HeaderProps = Omit<AppHeaderProps, 'onSaveTrip' | 'onLogout'> & {
  onSaveTrip: () => Promise<void>;
  onLogout: () => Promise<void>;
  onOpenExportModal: () => void;
  onOpenRouteSelector: () => void;
  onToggleScout: () => void;
  onRenameTrip: (name: string) => void;
  currentTripName: string;
};
interface SidebarProps { onUpdateWaypoint: (id: string, update: Partial<Waypoint>) => void; onSelectLocation: (result: GeocodeResult) => void; selectedModelId?: string }
interface DayProps { onSelectDay: (index: number) => void; onAddDay: () => void; onDeleteDay: (index: number) => void; selectedCopywriterModelName?: string }
type ModalProps = React.ComponentProps<typeof import('../components/ExportModal')['ExportModal']>;
export function points(day: number): Waypoint[] {
  const base = day === 1 ? 33.1 : 33.6;
  return [
    { id: `d${day}_origin`, name: 'Origin', type: 'origin', lat: base, lng: -112, timezone: 'America/Phoenix', dwell_minutes: 0, trigger_radius_miles: 0.5 },
    { id: `d${day}_stop`, name: 'Scenic stop', type: 'scenic_pull_off', lat: base + 0.1, lng: -112, timezone: 'America/Phoenix', dwell_minutes: 30, trigger_radius_miles: 0.5 },
    { id: `d${day}_dest`, name: 'Destination', type: 'destination', lat: base + 0.2, lng: -112, timezone: 'America/Phoenix', dwell_minutes: 0, trigger_radius_miles: 0.5 },
  ];
}
export function roadResponse(durations = [3600, 1800]): RouteResponse {
  const total = durations.reduce((a, b) => a + b, 0);
  return { geometry: { type: 'LineString', coordinates: [] }, distanceMeters: 100000, distanceMiles: 62, durationSeconds: total, durationMinutes: total / 60, cached: false,
    legs: durations.map(durationSeconds => ({ distanceMeters: 50000, distanceMiles: 31, durationSeconds, durationMinutes: durationSeconds / 60 })) };
}
export function fixture(): MultiDayItineraryV2 {
  return formatMultiDayItinerary({ tripName: 'Scheduling tests', days: [1, 2].map(day => ({ dayNumber: day, date: `2026-10-${String(8 + day).padStart(2, '0')}`, departureTime: '09:00:00', timezone: 'America/Phoenix',
    scheduledStops: calculateTimelineCascade({ baseDate: `2026-10-${String(8 + day).padStart(2, '0')}`, departureTime: '09:00:00', waypoints: points(day), driveDurationsSeconds: [3600, 1800] }).stops })) });
}
const mounted: ReactTestRenderer[] = [];
export function header(app: ReactTestRenderer): HeaderProps { return app.root.findByType('test-header' as any).props as HeaderProps }
export function sidebar(app: ReactTestRenderer): SidebarProps { return app.root.findByType('test-sidebar' as any).props as SidebarProps }
export function tabs(app: ReactTestRenderer): DayProps { return app.root.findByType(DayTabBar).props as DayProps }
export function exportProps(app: ReactTestRenderer): ModalProps { return app.root.findByType('test-export' as any).props as ModalProps }
export function trip(app: ReactTestRenderer): ParsedTrip { return exportProps(app).trip! }
export function selectTrip(app: ReactTestRenderer, next: ParsedTrip, options?: { unsaved?: boolean }): void {
  (app.root.findByType('test-selector' as any).props as { onSelectTrip: (value: ParsedTrip, options?: { unsaved?: boolean }) => void }).onSelectTrip(next, options);
}
export function selectorProps(app: ReactTestRenderer) {
  return app.root.findByType('test-selector' as any).props as {
    isOpen: boolean;
    dismissible?: boolean;
    onClose: () => void;
    onSelectTrip: (trip: ParsedTrip, options?: { unsaved?: boolean }) => void;
    currentFileName?: string;
    onDeleteTrip?: (fileName: string, startedGeneration?: number) => void;
    getTripGeneration?: () => number;
  };
}
export function mapClick(app: ReactTestRenderer, lat = 33.4, lng = -112): void {
  (app.root.findByType('test-map' as any).props as { onMapClick: (lat: number, lng: number) => void }).onMapClick(lat, lng);
}
export function saved<T extends ItineraryExportModel = MultiDayItineraryV2>(): T { return api.saveItinerary.mock.calls.at(-1)![1] as T }
export async function mountApp(): Promise<ReactTestRenderer> {
  let app!: ReactTestRenderer;
  await act(async () => { app = create(<App />) });
  mounted.push(app);
  await act(async () => { await Promise.resolve() });
  return app;
}
function text(node: ReactTestInstance): string { return node.children.map(child => typeof child === 'string' ? child : text(child)).join('') }
export async function exported<T extends ItineraryExportModel = MultiDayItineraryV2>(props: ModalProps, scope: 'full' | 'day' = 'full'): Promise<T> {
  const { ExportModal } = await vi.importActual<typeof import('../components/ExportModal')>('../components/ExportModal');
  let modal!: ReactTestRenderer;
  await act(async () => { modal = create(<ExportModal {...props} isOpen />) });
  mounted.push(modal);
  if (scope === 'day') {
    const button = modal.root.findAllByType('button').find(item => /Day \d+ Only/.test(text(item)))!;
    await act(async () => { (button.props as { onClick: () => void }).onClick() });
  }
  const button = modal.root.findAllByType('button').find(item => text(item).includes('JSON Preview & File'))!;
  await act(async () => { (button.props as { onClick: () => void }).onClick() });
  return JSON.parse(text(modal.root.findByType('pre'))) as T;
}
const entries = new Map<string, string>();

export function seedStorage(values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) entries.set(key, value);
}

export function clearStorage(): void {
  entries.clear();
}

export function stubWindowLocation(search: string): void {
  const alertMock = vi.fn();
  vi.stubGlobal('alert', alertMock);
  const location = { href: `http://localhost:5173/${search}`, search };
  vi.stubGlobal('window', {
    location,
    alert: alertMock,
    history: { replaceState: (_state: unknown, _title: string, url: string) => { location.href = url; location.search = new URL(url).search } },
    addEventListener: () => {},
    removeEventListener: () => {},
  });
}

let mockSettingsState = {
  schemaVersion: 1,
  updatedAt: '',
  enabledModelIds: null as string[] | null,
  scoutModelId: null as string | null,
  copywriterModelId: null as string | null,
};

beforeEach(() => {
  vi.useFakeTimers(); vi.resetAllMocks();
  mockSettingsState = {
    schemaVersion: 1,
    updatedAt: '',
    enabledModelIds: null,
    scoutModelId: null,
    copywriterModelId: null,
  };
  api.fetchItinerary.mockResolvedValue(fixture());
  api.fetchItineraryList.mockResolvedValue({ itineraries: [] });
  api.deleteItinerary.mockResolvedValue({ success: true, fileName: 'test.json' });
  api.fetchRoute.mockImplementation((coords: Array<{ lat: number; lng: number }>) => Promise.resolve(roadResponse(coords.length === 4 ? [3600, 1800, 1200] : [3600, 1800])));
  api.fetchAiStatus.mockResolvedValue({ available: false });
  api.fetchAuthStatus.mockResolvedValue({ authEnabled: false, authenticated: true, authorized: true, user: null });
  api.fetchUserSettings.mockImplementation(async () => ({ ...mockSettingsState }));
  api.fetchUserSpend.mockResolvedValue({
    schemaVersion: 1,
    userEmail: 'local-dev@localhost',
    updatedAt: '',
    totals: {
      turns: 0,
      aiCalls: 0,
      unmeteredAiCalls: 0,
      stalePricedAiCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      googlePlacesCalls: 0,
      braveSearchCalls: 0,
      lambdaDurationMs: 0,
      lambdaRequests: 0,
      s3GetOrHeadOps: 0,
      s3PutOrListOps: 0,
      s3DeleteOps: 0,
      cloudFrontRequests: 0,
      cloudFrontEgressBytes: 0,
      aiCostNanos: 0,
      toolCostNanos: 0,
      infraCostNanos: 0,
      totalCostNanos: 0,
      aiCostUsd: '0.000000',
      toolCostUsd: '0.000000',
      infraCostUsd: '0.000000',
      totalCostUsd: '0.000000',
    },
    byMonth: {},
    byDay: {},
    byModel: {},
    byOperation: {},
    recentTurns: [],
    billing: {
      recoveryFactor: '1.25',
      rawTotalCostNanos: 0,
      rawTotalCostUsd: '0.000000',
      bufferCostNanos: 0,
      bufferCostUsd: '0.000000',
      billedTotalCostNanos: 0,
      billedTotalCostUsd: '0.000000',
    },
  });
  api.saveUserSettings.mockImplementation(async (patch: Record<string, unknown>) => {
    mockSettingsState = {
      schemaVersion: 1,
      updatedAt: '2026-12-11T00:00:00.000Z',
      enabledModelIds:
        patch.enabledModelIds !== undefined
          ? (patch.enabledModelIds as string[] | null)
          : mockSettingsState.enabledModelIds,
      scoutModelId:
        patch.scoutModelId !== undefined
          ? (patch.scoutModelId as string | null)
          : mockSettingsState.scoutModelId,
      copywriterModelId:
        patch.copywriterModelId !== undefined
          ? (patch.copywriterModelId as string | null)
          : mockSettingsState.copywriterModelId,
    };
    return { ...mockSettingsState };
  });
  api.logoutAuth.mockResolvedValue(undefined);
  api.saveItinerary.mockResolvedValue({ success: true, fileName: 'test.json' });
  api.stageItinerary.mockResolvedValue({ downloadUrl: 'http://localhost:3001/test.json' });
  clearStorage();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => { entries.delete(key); },
  });
  stubWindowLocation('?route=test.json&day=0');
});
afterEach(async () => {
  for (const app of mounted) await act(async () => app.unmount());
  mounted.length = 0; vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals();
});
