const dns = require('node:dns').promises;
const http = require('node:http');
const https = require('node:https');
const { isIP } = require('node:net');

const MAX_BYTES = 3 * 1024 * 1024;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

function publicAddress(address) {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return a > 0 && a < 224 && a !== 10 && a !== 127
      && !(a === 100 && b >= 64 && b <= 127)
      && !(a === 169 && b === 254)
      && !(a === 172 && b >= 16 && b <= 31)
      && !(a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99)))
      && !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      && !(a === 203 && b === 0 && c === 113);
  }
  if (isIP(address) !== 6) return false;
  const [first, second] = address.split(':');
  const prefix = Number.parseInt(first, 16);
  return prefix >= 0x2000 && prefix < 0x4000 && prefix !== 0x2002 && prefix !== 0x3fff
    && !(prefix === 0x2001 && (!second || Number.parseInt(second, 16) < 0x0200 || second === 'db8'));
}

async function resolvePublic(url, signal) {
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('只支持没有内嵌凭据的 HTTP 或 HTTPS 网址');
  }
  if (url.port) throw new Error('网页抓取只支持默认 HTTP 或 HTTPS 端口');
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const family = isIP(hostname);
  if (!family && (!hostname.includes('.') || /\.(?:localhost|local|internal|home\.arpa)$/.test(hostname))) {
    throw new Error('网页抓取只访问公网');
  }
  signal.throwIfAborted();
  let stop;
  const aborted = new Promise((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    const addresses = family ? [{ address: hostname, family }] : await Promise.race([
      dns.lookup(hostname, { all: true }),
      aborted,
    ]);
    if (!addresses.length || addresses.some(({ address }) => !publicAddress(address.toLowerCase()))) {
      throw new Error('网页抓取只访问公网');
    }
    return addresses[0];
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

function get(url, address, accept, signal) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const request = client.get(url, {
      agent: false,
      signal,
      // 与上面审核的是同一个地址。Node 连接时不会再次查 DNS。
      lookup: (_hostname, options, callback) => {
        if (options.all) callback(null, [address]);
        else callback(null, address.address, address.family);
      },
      headers: {
        'Accept': accept,
        'Accept-Encoding': 'identity',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
    }, (response) => {
      const status = response.statusCode || 0;
      const type = String(response.headers['content-type'] || '');
      const location = REDIRECTS.has(status) ? response.headers.location : '';
      if (location) {
        resolve({ status, location, type, body: '' });
        response.destroy();
        return;
      }
      if (Number(response.headers['content-length']) > MAX_BYTES) {
        reject(new Error('响应超过 3 MB'));
        response.destroy();
        return;
      }
      let size = 0;
      const chunks = [];
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) {
          reject(new Error('响应超过 3 MB'));
          response.destroy();
        } else {
          chunks.push(chunk);
        }
      });
      response.on('error', reject);
      response.on('end', () => resolve({ status, type, body: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
  });
}

async function requestPage(raw, accept, timeout, callerSignal) {
  let url = new URL(raw);
  const deadline = AbortSignal.timeout(timeout);
  const signal = callerSignal ? AbortSignal.any([deadline, callerSignal]) : deadline;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const address = await resolvePublic(url, signal);
    const result = await get(url, address, accept, signal);
    if (!result.location) return { ...result, url: url.href, ok: result.status >= 200 && result.status < 300 };
    url = new URL(result.location, url);
  }
  throw new Error('重定向次数过多');
}

module.exports = { requestPage };
