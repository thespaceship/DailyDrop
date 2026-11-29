// Shared helpers for the ONE-TIME historical jobs (Part 3).
// These scripts are never run by the app. Run them by hand from the project
// folder, e.g.:  node scripts/history/sample.mjs
//
// Everything they download or produce goes into history-work/ (git-ignored):
//   history-work/transcripts/<videoId>.json   saved once, reused by every job
//   history-work/meta/<videoId>.json          title, channel, publish date
//   history-work/ledger.json                  every paid call and its cost
//   history-work/<job>/...                    per-job progress and results

import fs from 'node:fs'
import path from 'node:path'

export const ROOT = path.resolve(process.cwd())
export const WORK = path.join(ROOT, 'history-work')
export const MODEL = 'claude-sonnet-5-5'
const PRICE = { input: 2 / 1e6, output: 10 / 1e6 } // Sonnet 5.5, $ per token
// The account whose history is studied. Account links are secrets, so it's
// never written here: set HISTORY_OWNER in .env.local, or leave it unset to
// use the account with the most briefings.
let mainOwnerCache = null
export async function mainOwner() {
  if (mainOwnerCache) return mainOwnerCache
  if (ENV.HISTORY_OWNER) return (mainOwnerCache = ENV.HISTORY_OWNER)
  const rows = await sbSelect('briefings', 'select=owner&limit=10000')
  const counts = new Map()
  for (const r of rows) counts.set(r.owner, (counts.get(r.owner) || 0) + 1)
  mainOwnerCache = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
  if (!mainOwnerCache) throw new Error('No briefings found')
  return mainOwnerCache
}

// ---------- environment ----------
function loadEnv() {
  const file = path.join(ROOT, '.env.local')
  const env = {}
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
    if (m) env[m[1]] = m[2].trim().replace(/^"|"$/g, '')
  }
  return env
}
export const ENV = loadEnv()

// ---------- files ----------
export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}
export function writeJson(file, data) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
  fs.renameSync(tmp, file) // atomic: a crash never leaves a half-written file
}

// ---------- spending ledger + hard cap ----------
const LEDGER = path.join(WORK, 'ledger.json')
export function ledger() {
  return readJson(LEDGER, { entries: [] })
}
export function spent(job) {
  return ledger()
    .entries.filter(e => !job || e.job === job)
    .reduce((s, e) => s + e.cost, 0)
}
export function record(entry) {
  const l = ledger()
  l.entries.push({ at: new Date().toISOString(), ...entry })
  writeJson(LEDGER, l)
}
export class BudgetExceeded extends Error {}
export function checkBudget(job, capUsd) {
  const s = spent(job)
  if (s >= capUsd) throw new BudgetExceeded(`Spending cap reached for ${job}: $${s.toFixed(2)} of $${capUsd}`)
}

// ---------- helpers ----------
export const sleep = ms => new Promise(r => setTimeout(r, ms))
export async function fetchRetry(url, init = {}, { retries = 3, timeoutMs = 120_000 } = {}) {
  let last
  for (let i = 0; i <= retries; i++) {
    const ctl = new AbortController()
    const t = setTimeout(() => ctl.abort(), timeoutMs)
    try {
      const res = await fetch(url, { ...init, signal: ctl.signal })
      if (res.ok || ![408, 425, 429, 500, 502, 503, 504, 529].includes(res.status) || i === retries) return res
      last = new Error(`HTTP ${res.status}`)
    } catch (err) {
      last = err
      if (i === retries) throw err
    } finally {
      clearTimeout(t)
    }
    await sleep(1500 * 2 ** i)
  }
  throw last
}
export async function pool(items, concurrency, fn) {
  const out = new Array(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) {
        const i = next++
        out[i] = await fn(items[i], i)
      }
    })
  )
  return out
}

// ---------- Supabase (read-only use, private key) ----------
export async function sbSelect(table, query) {
  const key = ENV.SUPABASE_SERVICE_ROLE_KEY
  const res = await fetchRetry(`${ENV.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/${table}?${query}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  })
  if (!res.ok) throw new Error(`Supabase ${table}: HTTP ${res.status}`)
  return res.json()
}

export function extractVideoId(url) {
  const m = String(url).match(/(?:v=|youtu\.be\/|\/live\/|\/shorts\/|\/embed\/)([A-Za-z0-9_-]{11})/)
  return m ? m[1] : null
}

/** Every video in the main account's history, with the first date it was used. */
export async function historyVideos() {
  const rows = await sbSelect(
    'briefings',
    `owner=eq.${encodeURIComponent(await mainOwner())}&select=id,created_at,video_urls&order=created_at.asc&limit=5000`
  )
  const map = new Map()
  for (const b of rows) {
    for (const u of b.video_urls || []) {
      const id = extractVideoId(u)
      if (!id) continue
      if (!map.has(id)) map.set(id, { videoId: id, firstUsed: b.created_at, briefings: [] })
      map.get(id).briefings.push(b.id)
    }
  }
  return [...map.values()]
}

// ---------- YouTube metadata (free, public page) ----------
export async function videoMeta(videoId) {
  const file = path.join(WORK, 'meta', `${videoId}.json`)
  const cached = readJson(file)
  if (cached) return cached
  const res = await fetchRetry(`https://www.youtube.com/watch?v=${videoId}`, {
    headers: { 'Accept-Language': 'en-US,en;q=0.9', 'User-Agent': 'Mozilla/5.0' },
  }, { retries: 1, timeoutMs: 20_000 })
  const html = res.ok ? await res.text() : ''
  const pick = re => html.match(re)?.[1] ?? null
  // The matched text is already the inside of a JSON string literal.
  const unescape = s => (s ? JSON.parse(`"${s}"`) : null)
  let description = null
  try {
    description = unescape(pick(/"shortDescription":"((?:[^"\\]|\\.)*)"/))
  } catch {
    description = null
  }
  const meta = {
    videoId,
    title: pick(/<meta name="title" content="([^"]*)"/),
    channel: pick(/"ownerChannelName":"([^"]*)"/) || pick(/<link itemprop="name" content="([^"]*)"/),
    publishedAt: pick(/itemprop="datePublished" content="([^"]+)"/) || pick(/"publishDate":"([^"]+)"/),
    durationSec: Number(pick(/"lengthSeconds":"(\d+)"/)) || null,
    description: description ? description.slice(0, 1500) : null,
    ok: Boolean(html),
  }
  if (meta.title) writeJson(file, meta)
  return meta
}

// ---------- Supadata transcript (English, existing captions only) ----------
export async function transcript(videoId, job) {
  const file = path.join(WORK, 'transcripts', `${videoId}.json`)
  const cached = readJson(file)
  if (cached) return cached
  const headers = { 'x-api-key': ENV.SUPADATA_API_KEY }
  const url = `https://api.supadata.ai/v1/transcript?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&lang=en&text=true&mode=native`
  let res = await fetchRetry(url, { headers })
  let data = await res.json().catch(() => ({}))
  record({ job, kind: 'supadata', videoId, cost: 0, credits: 1, status: res.status })
  if (res.status === 202 && data.jobId) {
    for (let i = 0; i < 120; i++) {
      await sleep(4000)
      const r = await fetchRetry(`https://api.supadata.ai/v1/transcript/${data.jobId}`, { headers })
      data = await r.json().catch(() => ({}))
      if (data.status === 'completed' || data.status === 'failed') break
    }
  }
  const text = typeof data.content === 'string' ? data.content.replace(/\s+/g, ' ').trim() : ''
  const result = {
    videoId,
    ok: text.length >= 50,
    language: data.lang ?? null,
    availableLanguages: data.availableLangs ?? [],
    text,
    error: text.length >= 50 ? null : data.message || data.error?.message || `HTTP ${res.status}`,
    fetchedAt: new Date().toISOString(),
  }
  writeJson(file, result) // failures are saved too, so they're never re-bought
  return result
}

// ---------- Claude (structured JSON output) ----------
export async function claudeJson({ job, label, system, prompt, schema, effort = 'medium', maxTokens = 32000, capUsd }) {
  checkBudget(job, capUsd)
  const res = await fetchRetry(
    'https://api.anthropic.com/v1/messages',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': ENV.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: maxTokens,
        system,
        messages: [{ role: 'user', content: prompt }],
        output_config: { effort, format: { type: 'json_schema', schema } },
      }),
    },
    { retries: 3, timeoutMs: 600_000 }
  )
  const data = await res.json()
  if (!res.ok) throw new Error(`Claude ${label}: ${data.error?.message || res.status}`)
  const usage = data.usage || {}
  const cost = (usage.input_tokens || 0) * PRICE.input + (usage.output_tokens || 0) * PRICE.output
  record({ job, kind: 'claude', label, cost, input: usage.input_tokens, output: usage.output_tokens, stop: data.stop_reason })
  if (data.stop_reason !== 'end_turn') throw new Error(`Claude ${label}: stopped with ${data.stop_reason}`)
  const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('')
  return { json: JSON.parse(text), cost, usage }
}

// ---------- quote verification ----------
export function normalize(s) {
  return String(s)
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[^a-z0-9'%$ ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}
/** exact | close | loose | missing — how well a quote matches the transcript word for word. */
export function quoteMatch(quote, transcriptText) {
  const q = normalize(quote)
  const t = normalize(transcriptText)
  if (!q) return { level: 'missing', score: 0, position: null }
  const idx = t.indexOf(q)
  if (idx >= 0) return { level: 'exact', score: 1, position: idx / t.length }
  const qw = q.split(' ')
  const tw = t.split(' ')
  if (qw.length < 3) return { level: 'missing', score: 0, position: null }
  const tri = new Map()
  for (let i = 0; i + 2 < tw.length; i++) {
    const k = `${tw[i]} ${tw[i + 1]} ${tw[i + 2]}`
    if (!tri.has(k)) tri.set(k, i)
  }
  let hit = 0
  const positions = []
  for (let i = 0; i + 2 < qw.length; i++) {
    const k = `${qw[i]} ${qw[i + 1]} ${qw[i + 2]}`
    if (tri.has(k)) {
      hit++
      positions.push(tri.get(k))
    }
  }
  const score = hit / Math.max(1, qw.length - 2)
  positions.sort((a, b) => a - b)
  const position = positions.length ? positions[Math.floor(positions.length / 2)] / tw.length : null
  return { level: score >= 0.85 ? 'close' : score >= 0.5 ? 'loose' : 'missing', score, position }
}
