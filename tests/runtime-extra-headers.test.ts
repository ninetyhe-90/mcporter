import { describe, expect, it } from 'vitest';
import { createExtraHeadersFetch, getExtraHeaders, runWithExtraHeaders } from '../src/runtime/extra-headers.js';

describe('runWithExtraHeaders', () => {
  it('exposes headers inside the callback', async () => {
    await runWithExtraHeaders({ 'X-Trace-Id': 'abc' }, async () => {
      expect(getExtraHeaders()).toEqual({ 'X-Trace-Id': 'abc' });
    });
  });

  it('clears headers after the callback completes', async () => {
    await runWithExtraHeaders({ 'X-Trace-Id': 'abc' }, async () => {
      expect(getExtraHeaders()).toBeDefined();
    });
    expect(getExtraHeaders()).toBeUndefined();
  });

  it('skips the ALS context when headers are empty', async () => {
    await runWithExtraHeaders(undefined, async () => {
      expect(getExtraHeaders()).toBeUndefined();
    });
    await runWithExtraHeaders({}, async () => {
      expect(getExtraHeaders()).toBeUndefined();
    });
  });

  it('isolates headers across concurrent calls', async () => {
    const observed: string[] = [];

    await Promise.all([
      runWithExtraHeaders({ 'X-Tenant': 'a' }, async () => {
        observed.push(getExtraHeaders()?.['X-Tenant'] ?? 'missing');
        await new Promise((r) => setTimeout(r, 5));
        observed.push(getExtraHeaders()?.['X-Tenant'] ?? 'missing');
      }),
      runWithExtraHeaders({ 'X-Tenant': 'b' }, async () => {
        observed.push(getExtraHeaders()?.['X-Tenant'] ?? 'missing');
        await new Promise((r) => setTimeout(r, 2));
        observed.push(getExtraHeaders()?.['X-Tenant'] ?? 'missing');
      }),
    ]);

    // Each call should have seen its own tenant id for both observations.
    expect(observed.filter((v) => v === 'a')).toHaveLength(2);
    expect(observed.filter((v) => v === 'b')).toHaveLength(2);
  });
});

describe('createExtraHeadersFetch', () => {
  it('merges extra headers into outgoing requests', async () => {
    const captured = new Map<string, string | undefined>();
    const baseFetch = async (_input: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.forEach((value, key) => captured.set(key, value));
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const wrapped = createExtraHeadersFetch(baseFetch);

    await runWithExtraHeaders({ 'X-Trace-Id': 'trace-123', 'X-Tenant': 'acme' }, async () => {
      await wrapped('https://example.com/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
    });

    expect(captured.get('x-trace-id')).toBe('trace-123');
    expect(captured.get('x-tenant')).toBe('acme');
    expect(captured.get('content-type')).toBe('application/json');
  });

  it('extra headers override init headers of the same name', async () => {
    const captured = new Map<string, string | undefined>();
    const baseFetch = async (_input: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.forEach((value, key) => captured.set(key, value));
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const wrapped = createExtraHeadersFetch(baseFetch);

    await runWithExtraHeaders({ 'X-Custom': 'per-call-value' }, async () => {
      await wrapped('https://example.com/mcp', {
        method: 'POST',
        headers: { 'x-custom': 'static-value' },
        body: '{}',
      });
    });

    expect(captured.get('x-custom')).toBe('per-call-value');
  });

  it('passes through unchanged when no extra headers are active', async () => {
    const calls: RequestInit[] = [];
    const baseFetch = async (_input: string | URL, init?: RequestInit) => {
      calls.push(init ?? {});
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const wrapped = createExtraHeadersFetch(baseFetch);

    // No ALS context active.
    await wrapped('https://example.com/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    // With empty headers context.
    await runWithExtraHeaders({}, async () => {
      await wrapped('https://example.com/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
    });

    expect(calls).toHaveLength(2);
    // init should be passed through as-is (same reference) when no merge is needed.
    expect(calls[0]?.headers).toEqual({ 'content-type': 'application/json' });
    expect(calls[1]?.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('falls back to global fetch when no base fetch is provided', async () => {
    const original = globalThis.fetch;
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof globalThis.fetch;

    try {
      const wrapped = createExtraHeadersFetch(undefined);
      await runWithExtraHeaders({ 'X-Test': 'yes' }, async () => {
        await wrapped('https://example.com/mcp', { method: 'POST', body: '{}' });
      });
      expect(called).toBe(true);
    } finally {
      globalThis.fetch = original;
    }
  });
});
