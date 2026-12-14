/**
 * X-Request-Id: the cloud adapter sends one UUID per command
 * invocation on every request, prefers the response's header on errors, and `printError`
 * prints it in both modes.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CloudAdapter, invocationRequestId } from '../src/adapters/cloud.js';
import { OrbitMapAPIError } from '../src/errors.js';
import { printError } from '../src/output.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function respond(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('cloud adapter X-Request-Id', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  const adapter = () => new CloudAdapter('test-key', 'my-area', 'http://localhost:8000');

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends the same UUID on every request of an invocation', async () => {
    fetchSpy.mockImplementation(async () => respond(200, { data: [] }));
    const a = adapter();
    await a.getTasks().catch(() => {});
    await a.getTasks().catch(() => {});

    const ids = fetchSpy.mock.calls.map((c) => (c[1].headers as Record<string, string>)['X-Request-Id']);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toMatch(UUID);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[0]).toBe(invocationRequestId());
  });

  it('error carries the response header id when present', async () => {
    const serverId = '11111111-2222-4333-8444-555555555555';
    fetchSpy.mockResolvedValue(
      respond(404, { error: { code: 'NOT_FOUND', message: 'nope', status: 404 } }, { 'X-Request-Id': serverId }),
    );
    const err = await adapter().getTasks().catch((e) => e);
    expect(err).toBeInstanceOf(OrbitMapAPIError);
    expect(err.requestId).toBe(serverId);
  });

  it('ignores an echoed id that is not a UUID', async () => {
    fetchSpy.mockResolvedValue(
      respond(404, { error: { code: 'NOT_FOUND', message: 'nope', status: 404 } }, { 'X-Request-Id': '\u001b[31mspoof' }),
    );
    const err = await adapter().getTasks().catch((e) => e);
    expect(err.requestId).toBe(invocationRequestId());
  });

  it('error falls back to the id the CLI sent', async () => {
    fetchSpy.mockResolvedValue(
      respond(500, { error: { code: 'SERVER_ERROR', message: 'boom', status: 500 } }),
    );
    const err = await adapter().getTasks().catch((e) => e);
    expect(err.requestId).toBe(invocationRequestId());
  });
});

describe('printError request id', () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function withId(id?: string): OrbitMapAPIError {
    const e = new OrbitMapAPIError('boom', 'SERVER_ERROR', 500);
    if (id) e.requestId = id;
    return e;
  }

  it('text mode appends "request id: <id>"', () => {
    printError(withId('abc-123'), false);
    const lines = errSpy.mock.calls.map((c) => String(c[0]));
    expect(lines[0]).toBe('Error [SERVER_ERROR] (500): boom');
    expect(lines.at(-1)).toBe('request id: abc-123');
  });

  it('json mode adds error.request_id', () => {
    printError(withId('abc-123'), true);
    const parsed = JSON.parse(String(errSpy.mock.calls[0][0]));
    expect(parsed.error.request_id).toBe('abc-123');
  });

  it('prints nothing extra when the id is unknown', () => {
    printError(withId(), false);
    expect(errSpy.mock.calls.map((c) => String(c[0]))).toEqual(['Error [SERVER_ERROR] (500): boom']);
    errSpy.mockClear();
    printError(withId(), true);
    expect(JSON.parse(String(errSpy.mock.calls[0][0])).error).not.toHaveProperty('request_id');
  });
});
