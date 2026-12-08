'use strict';
const net = require('node:net');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

// Only raster formats supported by LM Studio vision models. SVG is excluded.
const TYPES = [
  { mime: 'image/png', ext: 'png', match: b => b.length > 8 && b.subarray(0, 8).equals(PNG_SIGNATURE) },
  { mime: 'image/jpeg', ext: 'jpg', match: b => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/gif', ext: 'gif', match: b => b.length > 6 && b.subarray(0, 6).toString('latin1').startsWith('GIF8') },
  { mime: 'image/webp', ext: 'webp', match: b => b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
];

function mediaError(code, message) {
  return Object.assign(new Error(message), { code });
}

function limitText(maxBytes) {
  if (maxBytes >= 1024 * 1024) return `${+(maxBytes / 1024 / 1024).toFixed(2)} MB`;
  if (maxBytes >= 1024) return `${Math.max(1, Math.round(maxBytes / 1024))} KB`;
  return `${Math.max(0, maxBytes)} B`;
}

function sniffImage(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 32) {
    throw mediaError('image_invalid', '图片数据为空或过小，未下载');
  }
  const type = TYPES.find(candidate => candidate.match(bytes));
  if (!type) {
    throw mediaError('image_invalid', '不支持的图片格式，请发送 PNG、JPEG、GIF 或 WebP 图片');
  }
  return type;
}

// Reject loopback, link-local, private and reserved ranges to prevent SSRF.
function isPrivateAddress(address) {
  const value = String(address || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!value) return true;
  if (net.isIPv4(value)) {
    const [a, b, c] = value.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    return false;
  }
  if (net.isIPv6(value)) {
    if (value.includes('%')) return true;
    let normalized;
    try { normalized = new URL(`http://[${value}]/`).hostname.slice(1, -1); }
    catch { return true; }
    const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(normalized);
    if (mapped) {
      const n = parseInt(mapped[1], 16), m = parseInt(mapped[2], 16);
      return isPrivateAddress(`${n >> 8}.${n & 255}.${m >> 8}.${m & 255}`);
    }
    return !/^[23][0-9a-f]{3}:/.test(normalized)
      || /^2001:(?:0?:|2:|1[0-9a-f]:|2[0-9a-f]:|3[0-9a-f]:|db8:)|^2002:/.test(normalized);
  }
  return true;
}

async function discardBody(response) {
  try { response?.body?.destroy?.(); } catch {}
  try { await response?.body?.cancel?.(); } catch {}
}

function decodeDataUrl(value) {
  const match = /^data:([^,]*),(.*)$/is.exec(value);
  if (!match) throw mediaError('image_invalid', '图片数据地址无效，未下载');
  const meta = match[1] || '', payload = match[2] || '';
  try {
    return /;base64/i.test(meta) ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload), 'binary');
  } catch {
    throw mediaError('image_invalid', '图片数据无法解码，未下载');
  }
}

async function readCapped(response, maxBytes) {
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > maxBytes) {
    await discardBody(response);
    throw mediaError('image_too_large', `图片超过 ${limitText(maxBytes)} 上限，未下载`);
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw mediaError('image_too_large', `图片超过 ${limitText(maxBytes)} 上限，未下载`);
    return buffer;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    const buffer = Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      await discardBody(response);
      throw mediaError('image_too_large', `图片超过 ${limitText(maxBytes)} 上限，未下载`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function assertPublicHost(url, { lookup, allowPrivate, timeoutMs, signal }) {
  if (allowPrivate) return;
  if (signal?.aborted) throw mediaError('image_download', '图片下载已取消');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses;
  if (net.isIP(host)) addresses = [{ address: host }];
  else {
    let timer;
    let onAbort;
    try {
      const lookupPromise = Promise.resolve().then(() => lookup(host, { all: true }));
      // Prevent unhandled rejection if timeout/abort wins the race before lookup settles.
      lookupPromise.catch(() => {});
      addresses = await Promise.race([
        lookupPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(mediaError('image_download', '图片下载超时，请稍后重试')), timeoutMs);
          if (signal) {
            onAbort = () => reject(mediaError('image_download', '图片下载已取消'));
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
          }
        }),
      ]);
    } catch (err) {
      if (signal?.aborted) throw mediaError('image_download', '图片下载已取消');
      if (err?.code?.startsWith('image_')) throw err;
      throw mediaError('image_download', '图片域名无法解析，未下载');
    } finally {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
  if (!addresses?.length) throw mediaError('image_download', '图片域名无法解析，未下载');
  if (addresses.some(entry => isPrivateAddress(entry.address))) {
    throw mediaError('image_blocked', '图片地址指向本机或内网，已拒绝下载');
  }
  return addresses;
}

// Pin checked DNS answers to the socket to prevent DNS rebinding between check and connect.
function pinnedFetch(url, { signal, addresses }) {
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).get(url, {
      signal,
      lookup: addresses ? (_host, options, callback) => {
        const candidates = addresses
          .map(entry => ({ address: entry.address, family: net.isIP(entry.address) }))
          .filter(entry => !options.family || options.family === entry.family);
        if (!candidates.length) return callback(Error('No permitted address'));
        if (options.all) callback(null, candidates);
        else callback(null, candidates[0].address, candidates[0].family);
      } : undefined,
    }, response => resolve({
      status: response.statusCode,
      ok: response.statusCode >= 200 && response.statusCode < 300,
      headers: { get: name => response.headers[name.toLowerCase()] },
      body: response,
    }));
    request.on('error', reject);
  });
}

async function fetchRemoteBytes(value, options = {}) {
  const {
    maxBytes = MAX_IMAGE_BYTES,
    timeoutMs = 30000,
    redirects = 3,
    lookup = dns.promises.lookup,
    fetchImpl,
    allowPrivate = false,
    signal,
  } = options;
  if (signal?.aborted) throw mediaError('image_download', '图片下载已取消');
  const deadline = Date.now() + timeoutMs;
  const remaining = () => {
    if (signal?.aborted) throw mediaError('image_download', '图片下载已取消');
    const ms = deadline - Date.now();
    if (ms <= 0) throw mediaError('image_download', '图片下载超时，请稍后重试');
    return ms;
  };
  let url;
  try { url = new URL(value); }
  catch { throw mediaError('image_invalid', '图片地址无效，未下载'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw mediaError('image_invalid', '出于安全考虑，仅支持下载 http(s) 图片');
  }
  for (let hop = 0; ; hop++) {
    const addresses = await assertPublicHost(url, { lookup, allowPrivate, timeoutMs: remaining(), signal });
    let response;
    try {
      const timeout = AbortSignal.timeout(remaining());
      const hopSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      response = fetchImpl
        ? await fetchImpl(url.href, { redirect: 'manual', signal: hopSignal })
        : await pinnedFetch(url, { addresses, signal: hopSignal });
    } catch (err) {
      if (signal?.aborted) throw mediaError('image_download', '图片下载已取消');
      if (err?.code?.startsWith('image_')) throw err;
      throw mediaError('image_download', '图片下载失败，请稍后重试');
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await discardBody(response);
      if (hop >= redirects) throw mediaError('image_download', '图片重定向次数过多，未下载');
      const location = response.headers.get('location');
      if (!location) throw mediaError('image_download', '图片重定向地址缺失，未下载');
      try { url = new URL(location, url.href); }
      catch { throw mediaError('image_download', '图片重定向地址无效，未下载'); }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw mediaError('image_invalid', '图片重定向到不支持的协议，未下载');
      }
      continue;
    }
    if (!response.ok) {
      await discardBody(response);
      throw mediaError('image_download', `图片下载失败（HTTP ${response.status}）`);
    }
    try {
      const bytes = await readCapped(response, maxBytes);
      remaining();
      return bytes;
    } catch (err) {
      if (signal?.aborted) throw mediaError('image_download', '图片下载已取消');
      if (err?.code?.startsWith('image_')) throw err;
      throw mediaError('image_download', Date.now() >= deadline ? '图片下载超时，请稍后重试' : '图片下载失败，请稍后重试');
    }
  }
}

// Fetch or decode one chat image into memory and validate its binary type.
async function fetchImage(source, options = {}) {
  const { maxBytes = MAX_IMAGE_BYTES } = options;
  const value = String(source || '').trim();
  if (!value) throw mediaError('image_invalid', '消息中没有可用的图片地址');
  if (/^(?:data:[^,]*;base64,|base64:\/\/)/i.test(value) && value.length > maxBytes * 4 / 3 + 1024) {
    throw mediaError('image_too_large', `图片超过 ${limitText(maxBytes)} 上限，未下载`);
  }
  if (/^data:/i.test(value) && value.length > maxBytes * 3 + 1024) {
    throw mediaError('image_too_large', `图片超过 ${limitText(maxBytes)} 上限，未下载`);
  }
  let bytes;
  if (/^data:/i.test(value)) bytes = decodeDataUrl(value);
  else if (/^base64:\/\//i.test(value)) bytes = Buffer.from(value.slice('base64://'.length), 'base64');
  else bytes = await fetchRemoteBytes(value, options);
  if (bytes.length > maxBytes) {
    throw mediaError('image_too_large', `图片超过 ${limitText(maxBytes)} 上限，未下载`);
  }
  const type = sniffImage(bytes);
  return { bytes, mime: type.mime, ext: type.ext, size: bytes.length };
}

module.exports = { fetchImage, sniffImage, isPrivateAddress, MAX_IMAGE_BYTES };
