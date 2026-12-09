'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { fetchImage, sniffImage, isPrivateAddress } = require('../lib/media.cjs');
const { visionPng } = require('./vision-fixture.cjs');

test('sniffImage validates supported raster signatures and rejects SVG or short payloads', () => {
  const png = visionPng({ width: 16, height: 16 });
  assert.equal(sniffImage(png).mime, 'image/png');
  assert.equal(sniffImage(Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(32)])).ext, 'jpg');
  assert.equal(sniffImage(Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(32)])).ext, 'gif');
  assert.equal(sniffImage(Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP'), Buffer.alloc(24)])).ext, 'webp');
  assert.throws(() => sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), err => err.code === 'image_invalid');
  assert.throws(() => sniffImage(Buffer.alloc(16)), err => err.code === 'image_invalid');
});

test('fetchImage decodes inline data and base64 payloads directly into memory', async () => {
  const png = visionPng({ width: 16, height: 16 });
  const fromData = await fetchImage(`data:image/png;base64,${png.toString('base64')}`);
  assert.equal(fromData.mime, 'image/png');
  assert.deepEqual(fromData.bytes, png);

  const fromBase64 = await fetchImage(`base64://${png.toString('base64')}`);
  assert.equal(fromBase64.ext, 'png');
  assert.deepEqual(fromBase64.bytes, png);

  const larger = visionPng({ width: 64, height: 64 });
  await assert.rejects(
    fetchImage(`data:image/png;base64,${larger.toString('base64')}`, { maxBytes: 128 }),
    err => err.code === 'image_too_large' && /128 B/.test(err.message),
  );
  await assert.rejects(fetchImage('   '), err => err.code === 'image_invalid');
  await assert.rejects(fetchImage('file:///etc/passwd'), err => err.code === 'image_invalid');
});

test('fetchImage joins binary chunks at the exact size limit', async () => {
  const png = visionPng({ width: 16, height: 16 });
  const bytes = new Uint8Array(png);
  const result = await fetchImage('https://public.example/image.png', {
    maxBytes: png.length,
    lookup: async () => [{ address: '93.184.216.34' }],
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(png.subarray(0, 4));
        controller.enqueue(bytes.subarray(4));
        controller.close();
      },
    })),
  });
  assert.deepEqual(result.bytes, png);
});

test('fetchImage blocks SSRF targets including private DNS, redirects, and zoned IPv6', async t => {
  const png = visionPng({ width: 16, height: 16 });

  for (const address of [
    '127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.10', '169.254.169.254', '100.64.0.1',
    '::1', '::ffff:127.0.0.1', 'fe80::1%eth0', '2001:db8::1',
    '2::1', '3::1', '20::1', '200::1', '2001::1', '2001:2::1', '2001:10::1', '2001:20::1', '2002:7f00:1::1',
  ]) {
    assert.equal(isPrivateAddress(address), true, `${address} must be treated as private`);
  }
  for (const address of ['93.184.216.34', '2001:4860:4860::8888', '2606:4700:4700::1111', '2a00:1450:4001:800::200e']) {
    assert.equal(isPrivateAddress(address), false, `${address} must be treated as public`);
  }

  for (const address of ['10.2.3.4', '::ffff:192.168.1.1', 'fe80::1%eth0']) {
    await assert.rejects(
      fetchImage('https://example.com/a.png', { lookup: async () => [{ address }] }),
      err => err.code === 'image_blocked',
    );
  }

  let fetchCalls = 0;
  await assert.rejects(
    fetchImage('https://public.example/start.png', {
      lookup: async host => [{ address: host === 'public.example' ? '93.184.216.34' : '127.0.0.1' }],
      fetchImpl: async () => {
        fetchCalls++;
        return new Response(null, { status: 302, headers: { location: 'http://internal.example/secret.png' } });
      },
    }),
    err => err.code === 'image_blocked',
  );
  assert.equal(fetchCalls, 1);

  await assert.rejects(
    fetchImage('https://public.example/loop.png', {
      lookup: async () => [{ address: '93.184.216.34' }],
      redirects: 1,
      fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://public.example/next.png' } }),
    }),
    err => err.code === 'image_download' && /重定向次数过多/.test(err.message),
  );

  await assert.rejects(
    fetchImage('https://public.example/stream.png', {
      maxBytes: 2048,
      lookup: async () => [{ address: '93.184.216.34' }],
      fetchImpl: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(1500));
          controller.enqueue(new Uint8Array(1500));
          controller.close();
        },
      }), { status: 200 }),
    }),
    err => err.code === 'image_too_large' && /2 KB/.test(err.message),
  );

  const server = http.createServer((req, res) => {
    if (req.url === '/slow') return;
    res.setHeader('Content-Type', 'image/png');
    res.end(png);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const downloaded = await fetchImage(`http://127.0.0.1:${server.address().port}/ok.png`, { allowPrivate: true });
  assert.equal(downloaded.mime, 'image/png');
  assert.deepEqual(downloaded.bytes, png);

  const controller = new AbortController();
  const pending = fetchImage(`http://127.0.0.1:${server.address().port}/slow`, { allowPrivate: true, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, err => err.code === 'image_download' && /已取消/.test(err.message));

  const dnsAbort = new AbortController();
  const dnsPending = fetchImage('https://slow-dns.example/a.png', {
    lookup: () => new Promise(() => {}),
    timeoutMs: 10000,
    signal: dnsAbort.signal,
  });
  setTimeout(() => dnsAbort.abort(), 15);
  await assert.rejects(dnsPending, err => err.code === 'image_download' && /已取消/.test(err.message));

  await assert.rejects(
    fetchImage('data:image/png,' + 'a'.repeat(5000), { maxBytes: 128 }),
    err => err.code === 'image_too_large',
  );
});
