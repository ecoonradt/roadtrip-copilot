import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createApp } from '../app.js';
import { AuthService, SESSION_COOKIE_NAME } from '../services/authService.js';
import { UserSettingsService, type IUserSettingsService } from '../services/userSettingsService.js';
import { PreconditionFailedError } from '../services/itineraryStorageService.js';

describe('/api/settings routes', () => {
  const jwtSecret = 'test-jwt-secret-for-settings-routes-verification!';
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-settings-route-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('requires authentication and allowlist membership when auth is enabled (401 / 403)', async () => {
    const authService = new AuthService({
      authEnabled: true,
      jwtSecret,
      allowedEmails: 'eric@example.com',
    });
    const userSettingsService = new UserSettingsService({ settingsDir: tempDir });
    const app = createApp({ authService, userSettingsService });

    const unauthGet = await app.inject({ method: 'GET', url: '/api/settings' });
    expect(unauthGet.statusCode).toBe(401);

    const unauthPut = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { scoutModelId: 'google/gemini-4-hydrogen' },
    });
    expect(unauthPut.statusCode).toBe(401);

    const nonAllowlistedToken = authService.signSessionToken({
      sub: 'user-2',
      email: 'stranger@example.com',
      name: 'Stranger',
    });
    const forbiddenGet = await app.inject({
      method: 'GET',
      url: '/api/settings',
      cookies: { [SESSION_COOKIE_NAME]: nonAllowlistedToken },
    });
    expect(forbiddenGet.statusCode).toBe(403);
  });

  it('supports GET and PUT /api/settings per-user isolation and validation errors', async () => {
    const authService = new AuthService({
      authEnabled: true,
      jwtSecret,
      allowedEmails: 'eric@example.com, alice@example.com',
    });
    const userSettingsService = new UserSettingsService({ settingsDir: tempDir });
    const app = createApp({ authService, userSettingsService });

    const ericToken = authService.signSessionToken({
      sub: 'eric',
      email: 'eric@example.com',
      name: 'Eric',
    });
    const aliceToken = authService.signSessionToken({
      sub: 'alice',
      email: 'alice@example.com',
      name: 'Alice',
    });

    const initial = await app.inject({
      method: 'GET',
      url: '/api/settings',
      cookies: { [SESSION_COOKIE_NAME]: ericToken },
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({
      schemaVersion: 1,
      updatedAt: '',
      enabledModelIds: null,
      scoutModelId: null,
      copywriterModelId: null,
    });

    const putRes = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      cookies: { [SESSION_COOKIE_NAME]: ericToken },
      payload: {
        enabledModelIds: ['google/gemini-4-hydrogen', 'anthropic/claude-haiku-5.5'],
        scoutModelId: 'google/gemini-4-hydrogen',
        copywriterModelId: 'anthropic/claude-haiku-5.5',
      },
    });
    expect(putRes.statusCode).toBe(200);
    expect(putRes.json().enabledModelIds).toEqual([
      'google/gemini-4-hydrogen',
      'anthropic/claude-haiku-5.5',
    ]);

    // Alice remains isolated
    const aliceRes = await app.inject({
      method: 'GET',
      url: '/api/settings',
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(aliceRes.statusCode).toBe(200);
    expect(aliceRes.json().enabledModelIds).toBeNull();

    // Invalid payload returns 400
    const badPut = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      cookies: { [SESSION_COOKIE_NAME]: ericToken },
      payload: { enabledModelIds: [] },
    });
    expect(badPut.statusCode).toBe(400);
  });

  it('works seamlessly in local dev mode (authEnabled: false) using local-dev@localhost', async () => {
    const authService = new AuthService({ authEnabled: false });
    const userSettingsService = new UserSettingsService({ settingsDir: tempDir });
    const app = createApp({ authService, userSettingsService });

    const putRes = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: {
        enabledModelIds: ['openai/gpt-6.2-sol', 'openai/gpt-6-luna'],
        scoutModelId: 'openai/gpt-6.2-sol',
      },
    });
    expect(putRes.statusCode).toBe(200);

    const getRes = await app.inject({ method: 'GET', url: '/api/settings' });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().enabledModelIds).toEqual(['openai/gpt-6.2-sol', 'openai/gpt-6-luna']);
    expect(getRes.json().scoutModelId).toBe('openai/gpt-6.2-sol');
  });

  it('returns HTTP 412 when UserSettingsService throws PreconditionFailedError', async () => {
    const authService = new AuthService({ authEnabled: false });
    const failingService: IUserSettingsService = {
      getSettings: async () => ({
        schemaVersion: 1,
        updatedAt: '',
        enabledModelIds: null,
        scoutModelId: null,
        copywriterModelId: null,
      }),
      updateSettings: async () => {
        throw new PreconditionFailedError('Concurrent settings modification conflict');
      },
    };
    const app = createApp({ authService, userSettingsService: failingService });

    const res = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { scoutModelId: 'google/gemini-4-hydrogen' },
    });
    expect(res.statusCode).toBe(412);
    expect(res.json().error).toContain('Concurrent settings modification');
  });
});
