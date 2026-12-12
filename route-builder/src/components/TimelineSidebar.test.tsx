import React from 'react';
import * as renderer from 'react-test-renderer';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TimelineSidebar } from './TimelineSidebar';
import { calculateTimelineCascade } from '../engine/cascade';
import type { Waypoint } from '../types/routing';
import { TEST_MOCK_MODELS } from '../test-helpers/aiFixtures';

const generateBatchMock = vi.fn();
vi.mock('../services/api', () => ({
  generateBatchCopilotAlerts: (...args: unknown[]) => generateBatchMock(...args),
  autocompletePlaces: vi.fn().mockResolvedValue([]),
  fetchPlaceDetails: vi.fn(),
}));

describe('TimelineSidebar estimated arrival time (ETA) display', () => {
  beforeEach(() => {
    generateBatchMock.mockReset();
  });

  const waypoints: Waypoint[] = [
    {
      id: 'wp_phx',
      name: 'PHX Rental Car Facility',
      type: 'origin',
      lat: 33.4357,
      lng: -112.0152,
      dwell_minutes: 0,
      trigger_radius_miles: 0.5,
    },
    {
      id: 'wp_sedona',
      name: 'Sedona Red Rock Vistas',
      type: 'scenic_pull_off',
      lat: 34.801,
      lng: -111.7645,
      dwell_minutes: 30,
      trigger_radius_miles: 2.0,
    },
    {
      id: 'wp_flagstaff',
      name: 'Flagstaff Historic Downtown',
      type: 'destination',
      lat: 35.1982,
      lng: -111.6465,
      dwell_minutes: 0,
      trigger_radius_miles: 1.0,
    },
  ];

  it('renders explicit Dep for origin and ETA for intermediate & final stops with fixed departure schedule', () => {
    // Forward cascade with fixed departure time 14:30
    const cascadeResult = calculateTimelineCascade({
      baseDate: '2026-10-09',
      departureTime: '14:30:00',
      defaultTimezone: 'America/Phoenix',
      waypoints,
      driveDurationsSeconds: [6300, 3000], // 1h 45m and 50m
      driveDistancesMiles: [115, 30],
      isAdHoc: false,
    });

    let component: renderer.ReactTestRenderer | null = null;
    renderer.act(() => {
      component = renderer.create(
        <TimelineSidebar
          waypoints={waypoints}
          cascadeResult={cascadeResult}
          isLoadingRoute={false}
          onDeleteWaypoint={vi.fn()}
          onUpdateWaypoint={vi.fn()}
          onMoveWaypoint={vi.fn()}
          onClearAll={vi.fn()}
          onSelectLocation={vi.fn()}
        />
      );
    });

    const tree = JSON.stringify(component!.toJSON());

    // Origin card displays Departure time (Dep 2:30 PM)
    expect(tree).toContain('Dep');
    expect(tree).toContain('2:30 PM');

    // Intermediate stop displays ETA (ETA 4:15 PM) and Departure after 30m dwell (Dep 4:45 PM)
    expect(tree).toContain('ETA');
    expect(tree).toContain('4:15 PM');
    expect(tree).toContain('4:45 PM');
    expect(tree).toContain('m dwell');

    // Destination card displays ETA (ETA 5:35 PM) and final stop tag
    expect(tree).toContain('5:35 PM');
    expect(tree).toContain('Final Stop');
  });

  it('renders relative offsets cleanly in ad-hoc mode without misleading ETA text', () => {
    const cascadeResult = calculateTimelineCascade({
      baseDate: '2026-10-09',
      departureTime: '09:00:00',
      defaultTimezone: 'America/Phoenix',
      waypoints,
      driveDurationsSeconds: [6300, 3000],
      driveDistancesMiles: [115, 30],
      isAdHoc: true,
    });

    let component: renderer.ReactTestRenderer | null = null;
    renderer.act(() => {
      component = renderer.create(
        <TimelineSidebar
          waypoints={waypoints}
          cascadeResult={cascadeResult}
          isLoadingRoute={false}
          onDeleteWaypoint={vi.fn()}
          onUpdateWaypoint={vi.fn()}
          onMoveWaypoint={vi.fn()}
          onClearAll={vi.fn()}
          onSelectLocation={vi.fn()}
        />
      );
    });

    const tree = JSON.stringify(component!.toJSON());

    // In ad-hoc mode, origin shows 'Start', not 'Dep'
    expect(tree).toContain('Start');
    expect(tree).toContain('+1h 45m');
    expect(tree).toContain('+2h 15m');
    expect(tree).toContain('m dwell');
  });

  it('empty state prompts to add a stop and offers no sample affordance', () => {
    const cascadeResult = calculateTimelineCascade({
      baseDate: '2026-10-09',
      departureTime: '09:00:00',
      waypoints: [],
    });

    let component: renderer.ReactTestRenderer | null = null;
    renderer.act(() => {
      component = renderer.create(
        <TimelineSidebar
          waypoints={[]}
          cascadeResult={cascadeResult}
          isLoadingRoute={false}
          onDeleteWaypoint={vi.fn()}
          onUpdateWaypoint={vi.fn()}
          onMoveWaypoint={vi.fn()}
          onClearAll={vi.fn()}
          onSelectLocation={vi.fn()}
        />
      );
    });

    const tree = JSON.stringify(component!.toJSON());

    expect(tree).toContain('Add First Stop');
    expect(tree).not.toMatch(/sample/i);
  });

  it('keeps batch AI Alerts error visible in role="alert" banner until manually dismissed', async () => {
    generateBatchMock.mockRejectedValueOnce(new Error('OpenRouter request failed: token limit exceeded'));
    const cascadeResult = calculateTimelineCascade({
      baseDate: '2026-10-09',
      departureTime: '09:00:00',
      waypoints,
    });

    let component!: renderer.ReactTestRenderer;
    renderer.act(() => {
      component = renderer.create(
        <TimelineSidebar
          waypoints={waypoints}
          cascadeResult={cascadeResult}
          isLoadingRoute={false}
          onDeleteWaypoint={vi.fn()}
          onUpdateWaypoint={vi.fn()}
          onBatchUpdateWaypoints={vi.fn()}
          onMoveWaypoint={vi.fn()}
          onClearAll={vi.fn()}
          onSelectLocation={vi.fn()}
          aiAvailable={true}
          aiModels={TEST_MOCK_MODELS}
          selectedModelId="anthropic/claude-haiku-5.5"
        />
      );
    });

    const textOf = (node: renderer.ReactTestInstance): string =>
      node.children
        .map((c) => (typeof c === 'string' || typeof c === 'number' ? String(c) : textOf(c)))
        .join('');

    const aiAlertsBtn = component.root.find(
      (n) => n.type === 'button' && textOf(n).includes('AI Alerts')
    );

    await renderer.act(async () => {
      await aiAlertsBtn.props.onClick();
    });

    const alertBanner = component.root.findByProps({ role: 'alert' });
    expect(textOf(alertBanner)).toContain('token limit exceeded');

    const dismissBtn = component.root.findByProps({ 'aria-label': 'Dismiss AI alert error' });
    renderer.act(() => {
      dismissBtn.props.onClick();
    });

    expect(component.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
  });

  it('displays the active default copywriter model in the AI Alerts tooltip and passes it to batch generation', async () => {
    generateBatchMock.mockResolvedValueOnce({ alerts: {} });
    const cascadeResult = calculateTimelineCascade({
      baseDate: '2026-10-09',
      departureTime: '09:00:00',
      waypoints,
    });

    let component!: renderer.ReactTestRenderer;
    renderer.act(() => {
      component = renderer.create(
        <TimelineSidebar
          waypoints={waypoints}
          cascadeResult={cascadeResult}
          isLoadingRoute={false}
          onDeleteWaypoint={vi.fn()}
          onUpdateWaypoint={vi.fn()}
          onBatchUpdateWaypoints={vi.fn()}
          onMoveWaypoint={vi.fn()}
          onClearAll={vi.fn()}
          onSelectLocation={vi.fn()}
          aiAvailable={true}
          aiModels={TEST_MOCK_MODELS}
          selectedModelId="anthropic/claude-haiku-5.5"
        />
      );
    });

    const textOf = (node: renderer.ReactTestInstance): string =>
      node.children
        .map((c) => (typeof c === 'string' || typeof c === 'number' ? String(c) : textOf(c)))
        .join('');

    const aiAlertsBtn = component.root.find(
      (n) => n.type === 'button' && textOf(n).includes('AI Alerts')
    );
    expect(aiAlertsBtn.props.title).toBe(
      'Generate Co-Pilot audio alerts for all stops using Claude Haiku 5.5'
    );

    await renderer.act(async () => {
      await aiAlertsBtn.props.onClick();
    });
    expect(generateBatchMock).toHaveBeenCalledWith(expect.any(Array), {
      modelId: 'anthropic/claude-haiku-5.5',
    });
  });
});
