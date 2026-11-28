import { lookup } from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import zlib from 'node:zlib'

// SERVER-ONLY. Fetches a user-supplied URL without letting it reach our own
// server, the cloud provider's internal network, or anything on a private
// network. The address check happens at the moment of connecting (inside the
// DNS lookup the socket actually uses), so a hostname can't pass the check and
// then switch to a private address. Every redirect hop is checked the same way.

const MAX_REDIRECTS = 5
const MAX_BYTES = 6 * 1024 * 1024
const TIMEOUT_MS = 15_000

export class UnsafeUrlError extends Error {}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0
}

const BLOCKED_V4: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]

export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const n = ipv4ToInt(ip)
    return BLOCKED_V4.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0
      return (n & mask) === (ipv4ToInt(base) & mask)
    })
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase()
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) return isPrivateAddress(mapped[1])
    if (lower === '::' || lower === '::1') return true
    if (/^f[cd]/.test(lower)) return true // unique local
    if (/^fe[89ab]/.test(lower)) return true // link-local
    if (/^ff/.test(lower)) return true // multicast
    if (lower.startsWith('64:ff9b:') || lower.startsWith('2001:db8') || lower.startsWith('100:')) return true
    return false
  }
  return true
}

function safeLookup(
  hostname: string,
  options: object,
  callback: (err: NodeJS.ErrnoException | null, address: string | { address: string; family: number }[], family?: number) => void
) {
  lookup(hostname, { all: true }, (err, addresses) => {
    if (err) return callback(err, '', 4)
    const list = addresses as { address: string; family: number }[]
    if (list.length === 0 || list.some(a => isPrivateAddress(a.address))) {
      return callback(new UnsafeUrlError('That address points to a private or internal network, so it was blocked.') as NodeJS.ErrnoException, '', 4)
    }
    if ((options as { all?: boolean }).all) return callback(null, list)
    callback(null, list[0].address, list[0].family)
  })
}

export function checkUrlShape(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new UnsafeUrlError('That is not a valid web address.')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UnsafeUrlError('Only http and https links are supported.')
  }
  if (url.username || url.password) throw new UnsafeUrlError('Links with a username or password are not supported.')
  if (url.port && url.port !== '80' && url.port !== '443') {
    throw new UnsafeUrlError('Links to unusual ports are not supported.')
  }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(host) && isPrivateAddress(host)) {
    throw new UnsafeUrlError('That address points to a private or internal network, so it was blocked.')
  }
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) {
    throw new UnsafeUrlError('That address points to a private or internal network, so it was blocked.')
  }
  return url
}

export interface SafeResponse {
  status: number
  finalUrl: string
  contentType: string
  body: string
}

function requestOnce(url: URL): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http
    const req = lib.request(
      url,
      {
        method: 'GET',
        lookup: safeLookup as unknown as typeof lookup,
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; DailyDropReader/1.0)',
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept-Encoding': 'gzip, deflate, br',
        },
        timeout: TIMEOUT_MS,
      },
      res => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > MAX_BYTES) {
            req.destroy(new Error('The page is too large to read.'))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }))
        res.on('error', reject)
      }
    )
    req.on('timeout', () => req.destroy(new Error('The site took too long to respond.')))
    req.on('error', reject)
    req.end()
  })
}

function decompress(body: Buffer, encoding: string | undefined): Buffer {
  const enc = (encoding || '').toLowerCase()
  try {
    if (enc.includes('br')) return zlib.brotliDecompressSync(body)
    if (enc.includes('gzip')) return zlib.gunzipSync(body)
    if (enc.includes('deflate')) return zlib.inflateSync(body)
  } catch {
    // Fall through with the raw bytes.
  }
  return body
}

export async function safeFetchText(raw: string): Promise<SafeResponse> {
  let url = checkUrlShape(raw)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await requestOnce(url)
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      url = checkUrlShape(new URL(res.headers.location, url).toString())
      continue
    }
    const body = decompress(res.body, res.headers['content-encoding'] as string | undefined)
    const contentType = String(res.headers['content-type'] || '')
    const charset = contentType.match(/charset=([^;]+)/i)?.[1]?.trim().toLowerCase()
    let text: string
    try {
      text = new TextDecoder(charset || 'utf-8').decode(body)
    } catch {
      text = body.toString('utf8')
    }
    return { status: res.status, finalUrl: url.toString(), contentType, body: text }
  }
  throw new Error('Too many redirects.')
}
