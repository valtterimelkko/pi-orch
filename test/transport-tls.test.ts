import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { Transport } from '../src/transport.ts';

/**
 * Audit finding pi-orch#1 (secaudit 2026-11-27): an explicitly allowed remote
 * `https:` API base was sent through `node:http` as PLAIN HTTP — the bearer
 * token travelled in clear text and a portless `https://host` base did not even
 * default to 443. `api-base.ts` only ever promised TLS for remote bases, so the
 * transport must actually negotiate it.
 *
 * The wire-level proof needs no certificate fixture: a plain TCP listener
 * records the first bytes the client writes. A TLS client's first bytes are a
 * TLS handshake record (`0x16 0x03`); the old code wrote the literal request
 * line `GET /capabilities HTTP/1.1`. The listener drops the connection after
 * the first chunk so the attempt fails fast and nothing is left running.
 */

const FAKE_TOKEN = 'sk-test-FAKE-not-a-credential';

async function captureFirstBytes(apiBase: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const server = createServer((socket) => {
    socket.once('data', (chunk: Buffer) => {
      chunks.push(chunk);
      socket.destroy();
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    const transport = new Transport({
      apiBase: apiBase.replace('PORT', String(port)),
      token: FAKE_TOKEN,
      requestTimeoutMs: 2_000,
      retry: { maxAttempts: 1 },
    });
    await transport.request('GET', '/capabilities').catch(() => undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return Buffer.concat(chunks);
}

test('an https API base negotiates TLS on the wire (never a plaintext HTTP request line)', async () => {
  const bytes = await captureFirstBytes('https://127.0.0.1:PORT');
  assert.ok(bytes.length > 0, 'the client wrote something to the listener');
  assert.equal(bytes[0], 0x16, `first byte is a TLS handshake record, not an HTTP method (got ${JSON.stringify(bytes.subarray(0, 16).toString('latin1'))})`);
  assert.equal(bytes[1], 0x03, 'second byte is a TLS major/minor version byte');
  assert.ok(
    !/^(GET|POST|PUT|DELETE|HEAD) /.test(bytes.subarray(0, 8).toString('latin1')),
    'no plaintext HTTP request line reached the socket',
  );
});

test('an http API base still speaks plain HTTP (the control case for the test above)', async () => {
  const bytes = await captureFirstBytes('http://127.0.0.1:PORT');
  assert.ok(
    bytes.subarray(0, 4).toString('latin1') === 'GET ',
    `plain http sends the request line directly (got ${JSON.stringify(bytes.subarray(0, 16).toString('latin1'))})`,
  );
});

test('a portless API base defaults to the scheme port (443 for https, 80 for http)', async () => {
  const { apiBaseTarget } = await import('../src/transport.ts') as typeof import('../src/transport.ts');
  assert.deepEqual(apiBaseTarget('https://example.com'), { protocol: 'https:', host: 'example.com', port: 443, basePath: '' });
  assert.deepEqual(apiBaseTarget('http://127.0.0.1'), { protocol: 'http:', host: '127.0.0.1', port: 80, basePath: '' });
  assert.deepEqual(apiBaseTarget('https://example.com:8443/api'), { protocol: 'https:', host: 'example.com', port: 8443, basePath: '/api' });
  assert.deepEqual(apiBaseTarget('http://127.0.0.1:8080/'), { protocol: 'http:', host: '127.0.0.1', port: 8080, basePath: '' });
});
