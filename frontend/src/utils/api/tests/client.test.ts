import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MockAdapter from 'axios-mock-adapter';
import axios, { AxiosHeaders } from 'axios';
import { api, authSessionGeneration, beginAuthTransition, confirmSessionContext, onAccessChange } from '../index';
import { QueryClient } from '@tanstack/react-query';
import { completeAuthentication, endSession, handleRevokedSession } from '../../authSession';
import { createFixtures } from '../../../mocks/fixtures';
import { normalizeApiError } from '../request';
import { ERROR_TEXTS, errorDetail, userMessage } from '../messages';
import { supportApi } from '../support.api';
import { filesApi } from '../files.api';
import { seasonsApi } from '../seasons.api';

let client: MockAdapter;
beforeEach(() => { client = new MockAdapter(api); confirmSessionContext(null); });
afterEach(() => { client.restore(); });

describe('Browser session', () => {
  it('uses the confirmed context for signed-in requests and does not send a bearer', async () => {
    const queries = new QueryClient();
    const session = { ...createFixtures('organizer').session, session_context: 'public-context' };
    client.onGet('/session').reply(200, session);
    client.onPost('/auth/browser/login').reply(204);
    client.onPatch('/private').reply(200);
    await completeAuthentication(queries, () => api.post('/auth/browser/login', {}));
    await api.patch('/private', { title: 'Проект' });
    const headers = AxiosHeaders.from(client.history.patch[0].headers as AxiosHeaders);
    expect(headers.get('X-Profkom-Request')).toBe('browser');
    expect(headers.get('X-Session-Context')).toBe('public-context');
    expect(headers.get('Authorization')).toBeUndefined();
    queries.clear();
  });

  it('ignores revocation from a previous authentication attempt', async () => {
    const queries = new QueryClient();
    const oldGeneration = authSessionGeneration();
    const session = { ...createFixtures('organizer').session, session_context: 'new-context' };
    client.onGet('/session').reply(200, session);
    await completeAuthentication(queries, () => Promise.resolve());
    queries.setQueryData(['private'], 'new-account-data');
    await handleRevokedSession(queries, oldGeneration);
    expect(queries.getQueryData(['private'])).toBe('new-account-data');
    expect(queries.getQueryData(['session'])).toEqual(session);
    queries.clear();
  });

  it('does not retry a write after the server reports a different session', async () => {
    confirmSessionContext('old-context');
    const changed = vi.fn();
    const unsubscribe = onAccessChange(changed);
    client.onPatch('/private').reply(409, { detail: { code: 'session_changed' } });
    try {
      await expect(api.patch('/private', { title: 'Прежние данные' })).rejects.toThrow();
      expect(changed).toHaveBeenCalledWith(true);
      expect(client.history.patch).toHaveLength(1);
      expect(AxiosHeaders.from(client.history.patch[0].headers as AxiosHeaders).get('X-Session-Context')).toBe('old-context');
    } finally { unsubscribe(); }
  });

  it('rejects a delayed response from the previous context', async () => {
    let finish: (() => void) | undefined;
    client.onGet('/private').reply(() => new Promise(resolve => { finish = () => resolve([200, {}]); }));
    const request = api.get('/private').catch(error => error);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    beginAuthTransition();
    confirmSessionContext('new-context');
    finish!();
    expect(axios.isCancel(await request)).toBe(true);
  });

  it('clears the account data after logout is acknowledged', async () => {
    const queries = new QueryClient();
    queries.setQueryData(['session'], createFixtures('organizer').session);
    queries.setQueryData(['private'], 'old');
    confirmSessionContext('old-context');
    client.onPost('/auth/browser/logout').reply(204);
    await endSession(queries);
    expect(AxiosHeaders.from(client.history.post[0].headers as AxiosHeaders).get('X-Session-Context')).toBe('old-context');
    expect(queries.getQueryData(['session'])).toBeNull();
    expect(queries.getQueryData(['private'])).toBeUndefined();
    queries.clear();
  });
});

describe('File reads', () => {
  const json = (detail: unknown) => new Blob([JSON.stringify({ detail })], { type: 'application/json' });
  it('words a refused blob read by the API detail, and a page without one as unexplained', async () => {
    // A support screenshot after the staff assignment was removed (support.py, _staff_required).
    client.onGet('/support/tasks/WEBSUPPORT-1/screenshot').reply(403, json({ code: 'forbidden', message: 'Support staff access required', fields: {} }));
    const staff = normalizeApiError(await supportApi.screenshot('WEBSUPPORT-1').catch((error: unknown) => error));
    expect(staff).toMatchObject({ status: 403, code: 'forbidden', message: 'Support staff access required', explained: true });
    expect(userMessage(staff)).toBe(ERROR_TEXTS.forbidden);
    expect(errorDetail(staff)).toBe('forbidden: Support staff access required');
    client.onGet('/seasons/s1/summary.xlsx').reply(404, json({ code: 'not_found', message: 'Season not found', fields: {} }));
    await expect(seasonsApi.export('s1')).rejects.toMatchObject({ status: 404, code: 'not_found', message: 'Season not found' });
    // An old route's string detail, then a proxy's own page and an empty body: no detail.
    client.onGet('/files/f1/content').replyOnce(403, json('Not allowed'));
    await expect(filesApi.content('f1')).rejects.toMatchObject({ status: 403, code: 'http_403', message: 'Not allowed', explained: true });
    for (const body of ['<html><body><h1>403 Forbidden</h1></body></html>', '']) {
      client.onGet('/files/f1/content').replyOnce(403, new Blob([body], { type: 'text/html' }));
      const proxy = await filesApi.content('f1').catch((error: unknown) => error);
      expect(proxy, body).toMatchObject({ status: 403, code: 'http_403', explained: false });
      expect(userMessage(proxy)).toBe(ERROR_TEXTS.forbidden_unexplained);
      expect(errorDetail(proxy)).toBe('http_403: Не удалось выполнить запрос');
    }
  });
  it('leaves the bytes of a successful read alone', async () => {
    const png = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
    client.onGet('/support/tasks/WEBSUPPORT-1/screenshot').reply(200, png);
    expect(await supportApi.screenshot('WEBSUPPORT-1')).toBe(png);
  });
});
