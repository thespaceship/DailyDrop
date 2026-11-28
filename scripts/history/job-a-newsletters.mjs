// Job A (newsletters): recover the emails past briefings used. The app saved
// only sender names, so for each briefing this replays the app's old Gmail
// search window, finds messages from those senders, and downloads the full
// text of the ones that are real newsletters (mailing-list headers). Emails
// without mailing-list headers (personal mail, receipts) are NOT downloaded —
// only counted. Read-only Gmail access; results stay on this computer.
//
// Run after gmail-signin.mjs. Safe to rerun: saved emails are skipped.
import path from 'node:path'
import { htmlToTextLite } from './text.mjs'
import { ENV, WORK, mainOwner, pool, readJson, sbSelect, sleep, writeJson } from './lib.mjs'

const DIR = path.join(WORK, 'newsletters')
const token = readJson(path.join(WORK, 'gmail-token.json'))
if (!token) throw new Error('Run gmail-signin.mjs first')

let access = null
let accessUntil = 0
async function accessToken() {
  if (access && Date.now() < accessUntil) return access
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: ENV.GOOGLE_CLIENT_ID,
      client_secret: ENV.GOOGLE_CLIENT_SECRET,
      refresh_token: token.refresh_token,
      grant_type: 'refresh_token',
    }),
  })
  const d = await res.json()
  if (!d.access_token) throw new Error(`Gmail token refresh failed: ${d.error || res.status}`)
  access = d.access_token
  accessUntil = Date.now() + (d.expires_in - 120) * 1000
  return access
}
async function gmail(p) {
  for (let i = 0; i < 8; i++) {
    // Gentle pace: stays well inside Gmail's per-minute allowance, which the
    // live app shares.
    await sleep(150)
    const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me${p}`, { headers: { Authorization: `Bearer ${await accessToken()}` } })
    if (res.status === 429 || res.status >= 500 || res.status === 403) {
      const body = await res.text()
      // 403 is also Gmail's "per-minute quota used up" — wait and retry.
      if (res.status === 403 && !/quota|rate/i.test(body)) throw new Error(`Gmail HTTP 403: ${body.slice(0, 200)}`)
      await sleep(res.status === 403 ? 65_000 : 2000 * 2 ** i)
      continue
    }
    if (!res.ok) throw new Error(`Gmail HTTP ${res.status}`)
    return res.json()
  }
  throw new Error('Gmail kept failing')
}

const hdr = (headers, name) => headers?.find(h => h.name.toLowerCase() === name.toLowerCase())?.value || ''
// Same sender-name parsing the app used when it saved email_senders.
const senderName = from => {
  const m = from.match(/^([^<]+)/)
  return m ? m[1].trim().replace(/"/g, '') : from
}
const isNewsletter = h => Boolean(hdr(h, 'List-Unsubscribe') || hdr(h, 'List-Id')) || /^(bulk|list)$/i.test(hdr(h, 'Precedence').trim())

/** The app's old search start for a briefing made at `iso` (as computed on Vercel's UTC servers). */
function appWindowStart(iso) {
  const la = new Date(iso).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' })
  const d = new Date(`${la} UTC`)
  d.setUTCHours(0, 0, 0, 0)
  return Math.floor(d.getTime() / 1000)
}

function decode(data) {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
}
function bodyText(payload) {
  const html = []
  const plain = []
  const walk = p => {
    if (!p || p.filename) return
    const t = (p.mimeType || '').toLowerCase()
    if (t === 'text/html' && p.body?.data) html.push(decode(p.body.data))
    else if (t === 'text/plain' && p.body?.data) plain.push(decode(p.body.data))
    for (const c of p.parts || []) walk(c)
  }
  walk(payload)
  const fromHtml = html.map(htmlToTextLite).join('\n\n').trim()
  const fromPlain = plain.join('\n\n').replace(/\r\n/g, '\n').trim()
  if (!fromHtml) return fromPlain
  return fromPlain.length > fromHtml.length * 1.5 ? fromPlain : fromHtml
}

const owner = await mainOwner()
const briefings = await sbSelect('briefings', `owner=eq.${encodeURIComponent(owner)}&select=id,created_at,email_senders&order=created_at.asc&limit=1000`)
const work = briefings.filter(b => (b.email_senders || []).length)
console.log(`${work.length} briefings with saved newsletter senders`)

const indexFile = path.join(DIR, 'index.json')
const index = readJson(indexFile, { briefings: {} })

await pool(work, 1, async b => {
  if (index.briefings[b.id]?.done) return
  const after = appWindowStart(b.created_at)
  const before = Math.floor(new Date(b.created_at).getTime() / 1000) + 60
  const ids = []
  let pageToken = ''
  do {
    const page = await gmail(`/messages?q=${encodeURIComponent(`after:${after} before:${before}`)}&maxResults=100${pageToken ? `&pageToken=${pageToken}` : ''}`)
    ids.push(...(page.messages || []).map(m => m.id))
    pageToken = page.nextPageToken || ''
  } while (pageToken && ids.length < 500)

  // Headers only, for every message in the window.
  const metas = await pool(ids, 2, async id => {
    const m = await gmail(`/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=List-Unsubscribe&metadataHeaders=List-Id&metadataHeaders=Precedence`)
    const h = m.payload?.headers
    return { id, sender: senderName(hdr(h, 'From')), subject: hdr(h, 'Subject'), date: hdr(h, 'Date'), internalDate: Number(m.internalDate), newsletter: isNewsletter(h) }
  })

  // Match each saved sender entry to a message from that sender (newest first, like the app's list).
  const available = [...metas].sort((x, y) => y.internalDate - x.internalDate)
  const used = new Set()
  const matches = b.email_senders.map(name => {
    const candidates = available.filter(m => m.sender === name && !used.has(m.id))
    if (candidates.length === 0) return { sender: name, status: 'not_found' }
    const m = candidates[0]
    used.add(m.id)
    const sameSenderCount = available.filter(x => x.sender === name).length
    const occurrences = b.email_senders.filter(s => s === name).length
    return {
      sender: name,
      messageId: m.id,
      subject: m.subject,
      newsletter: m.newsletter,
      // high: the window has exactly as many emails from this sender as the
      // briefing listed, so these must be the ones. medium: more candidates
      // than entries; the newest ones are assumed (the app listed newest first).
      confidence: sameSenderCount === occurrences ? 'high' : 'medium',
      status: m.newsletter ? 'matched' : 'skipped_not_a_newsletter',
    }
  })

  // Full text only for real newsletters.
  for (const mt of matches.filter(x => x.status === 'matched')) {
    const file = path.join(DIR, 'emails', `${mt.messageId}.json`)
    if (readJson(file)) continue
    const full = await gmail(`/messages/${mt.messageId}?format=full`)
    const text = bodyText(full.payload)
    writeJson(file, { messageId: mt.messageId, sender: mt.sender, subject: mt.subject, date: hdr(full.payload?.headers, 'Date'), internalDate: Number(full.internalDate), chars: text.length, text })
  }

  console.log(`${b.created_at.slice(0, 10)}: ${matches.filter(x => x.status === 'matched').length} newsletters, ${matches.filter(x => x.status === 'skipped_not_a_newsletter').length} skipped, ${matches.filter(x => x.status === 'not_found').length} not found`)
  index.briefings[b.id] = { createdAt: b.created_at, windowEmails: ids.length, matches, done: true }
  writeJson(indexFile, index)
})

const all = Object.values(index.briefings).flatMap(x => x.matches)
const tally = s => all.filter(m => m.status === s).length
console.log(`Sender entries: ${all.length}. Recovered newsletters: ${tally('matched')} (high confidence ${all.filter(m => m.status === 'matched' && m.confidence === 'high').length}). Skipped as not newsletters: ${tally('skipped_not_a_newsletter')}. Not found: ${tally('not_found')}.`)
