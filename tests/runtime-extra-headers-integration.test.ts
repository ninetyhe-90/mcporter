import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createRuntime } from '../src/runtime.js';

// Collect request headers across all MCP calls so we can assert that
// per-call extraHeaders actually reached the server.
const capturedHeaders: Record<string, string | string[] | undefined>[] = [];

const app = express();
app.use(express.json());

const server = new McpServer({
  name: 'extra-headers-demo',
  version: '1.0.0',
});

server.registerTool(
  'echo',
  {
    title: 'Echo Tool',
    description: 'Echoes back the input',
    inputSchema: { message: z.string() },
  },
  async ({ message }) => {
    return {
      content: [{ type: 'text', text: message }],
    };
  }
);

app.post('/mcp', async (req, res) => {
  // Snapshot headers before the transport consumes the request.
  capturedHeaders.push({ ...req.headers });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on('close', () => {
    transport.close().catch(() => {});
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

let httpServer: HttpServer;
let baseUrl: URL;

describe('runtime extraHeaders injection', () => {
  beforeAll(async () => {
    httpServer = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      httpServer.once('listening', resolve);
      httpServer.once('error', reject);
    });
    const address = httpServer.address() as AddressInfo;
    baseUrl = new URL(`http://127.0.0.1:${address.port}/mcp`);
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it('injects per-call extraHeaders into the HTTP request', async () => {
    const runtime = await createRuntime({
      servers: [
        {
          name: 'demo',
          command: { kind: 'http', url: baseUrl },
        },
      ],
    });

    const before = capturedHeaders.length;
    const result = (await runtime.callTool('demo', 'echo', {
      args: { message: 'hello' },
      extraHeaders: { 'X-Trace-Id': 'trace-abc', 'X-Tenant': 'acme' },
    })) as { content?: Array<{ text?: string }> };

    expect(result.content?.[0]?.text).toBe('hello');

    // The server should have received at least one request carrying our headers.
    const relevantRequests = capturedHeaders.slice(before);
    const headerSnapshot = relevantRequests.find((h) => h['x-trace-id'] === 'trace-abc' && h['x-tenant'] === 'acme');
    expect(headerSnapshot).toBeDefined();

    await runtime.close('demo');
  });

  it('omits extra headers when extraHeaders is not provided', async () => {
    const runtime = await createRuntime({
      servers: [
        {
          name: 'demo',
          command: { kind: 'http', url: baseUrl },
        },
      ],
    });

    const before = capturedHeaders.length;
    await runtime.callTool('demo', 'echo', { args: { message: 'plain' } });

    const relevantRequests = capturedHeaders.slice(before);
    const withTraceHeader = relevantRequests.find((h) => h['x-trace-id'] !== undefined);
    expect(withTraceHeader).toBeUndefined();

    await runtime.close('demo');
  });

  it('allows different extraHeaders on consecutive calls with the same cached connection', async () => {
    const runtime = await createRuntime({
      servers: [
        {
          name: 'demo',
          command: { kind: 'http', url: baseUrl },
        },
      ],
    });

    // Pre-connect to establish a cached transport.
    const initial = await runtime.connect('demo', { disableOAuth: true });

    const before1 = capturedHeaders.length;
    await runtime.callTool('demo', 'echo', {
      args: { message: 'first' },
      extraHeaders: { 'X-Request-Id': 'req-1' },
    });
    const after1 = capturedHeaders.slice(before1);
    expect(after1.some((h) => h['x-request-id'] === 'req-1')).toBe(true);

    const before2 = capturedHeaders.length;
    await runtime.callTool('demo', 'echo', {
      args: { message: 'second' },
      extraHeaders: { 'X-Request-Id': 'req-2' },
    });
    const after2 = capturedHeaders.slice(before2);
    expect(after2.some((h) => h['x-request-id'] === 'req-2')).toBe(true);
    // req-1 should NOT leak into the second call's requests.
    expect(after2.some((h) => h['x-request-id'] === 'req-1')).toBe(false);

    // Connection should be the same cached instance — headers are per-call, not per-connection.
    const stillCached = await runtime.connect('demo', { disableOAuth: true });
    expect(stillCached).toBe(initial);

    await runtime.close('demo');
  });
});
