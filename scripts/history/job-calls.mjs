// Extract and audit market calls from every past video, using Anthropic's
// Message Batches (half price). Feeds Job D (and the reports).
//
// Spending control: work is sent in bundles of ~100 videos. Before sending a
// bundle, its cost is estimated from transcript length (measured rates from the
// re-test, plus a 30% margin); a bundle is only sent if
//   already spent + estimates of bundles still running + this estimate <= cap.
// Actual cost is recorded from each result's token usage. Worst case the cap
// is overshot by the error in one bundle's estimate (a few dollars).
//
// Resumable: state is saved after every step. Rerun the same command after a
// crash, restart or sleep — finished work is never resubmitted.
import path from 'node:path'
import {
  ENV, MODEL, WORK, quoteMatch, readJson, sleep, spent, writeJson,
} from './lib.mjs'
import {
  AUDIT_EFFORT, AUDIT_SCHEMA, EXTRACT_EFFORT, EXTRACT_SCHEMA,
  auditPrompt, extractPrompt, finalCalls, jsonParams, mergeParts, splitParts,
} from './calls-v2.mjs'

const JOB = 'job-calls'
const CAP_USD = 75
const BUNDLE_VIDEOS = 100
const MAX_IN_FLIGHT = 3
const BATCH_PRICE = { input: 1 / 1e6, output: 5 / 1e6 } // Sonnet 5.5 at batch (half) price
const EST_PER_CHAR = { extract: 0.79e-6 * 1.3, audit: 1.06e-6 * 1.3 }
const MAX_ATTEMPTS = 3

const DIR = path.join(WORK, 'calls')
const STATE = path.join(DIR, 'state.json')
const LEDGER = path.join(WORK, 'ledger.json')

const API = 'https://api.anthropic.com/v1/messages/batches'
const HEADERS = { 'content-type': 'application/json', 'x-api-key': ENV.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' }

function log(...a) {
  console.log(new Date().toISOString().slice(11, 19), ...a)
}
function record(entry) {
  const l = readJson(LEDGER, { entries: [] })
  l.entries.push({ at: new Date().toISOString(), job: JOB, ...entry })
  writeJson(LEDGER, l)
}

const index = readJson(path.join(WORK, 'job-a', 'videos.json'))
if (!index) throw new Error('Run job-a-videos.mjs first')
const state = readJson(STATE, { videos: {}, batches: [] })
const save = () => writeJson(STATE, state)

function loadTranscript(id) {
  return readJson(path.join(WORK, 'transcripts', `${id}.json`))
}
function videoInfo(id) {
  const m = readJson(path.join(WORK, 'meta-sd', `${id}.json`), {})
  return {
    videoId: id,
    title: m.title,
    channel: m.channel,
    publishedAt: m.publishedAt,
    minutes: m.durationSec ? Math.round(m.durationSec / 60) : null,
    description: m.description,
  }
}

// Initialise per-video state for every video with a usable transcript.
for (const v of index.videos) {
  if (!v.transcriptOk || state.videos[v.videoId]) continue
  state.videos[v.videoId] = { stage: 'extract', parts: {}, attempts: 0 }
}
save()

function pendingEstimate() {
  return state.batches.filter(b => b.status !== 'done').reduce((s, b) => s + b.estimate, 0)
}

function buildBundle(stage) {
  const ids = Object.entries(state.videos)
    .filter(([, s]) => s.stage === stage && !s.inFlight && s.attempts < MAX_ATTEMPTS)
    .map(([id]) => id)
    .slice(0, BUNDLE_VIDEOS)
  const requests = []
  let estimate = 0
  for (const id of ids) {
    const t = loadTranscript(id)
    const video = videoInfo(id)
    if (stage === 'extract') {
      const parts = splitParts(t.text)
      parts.forEach((p, i) => {
        if (state.videos[id].parts[i]) return
        requests.push({
          custom_id: `x_${i}_${id}`,
          params: jsonParams({ model: MODEL, prompt: extractPrompt(video, t, p, i, parts.length), schema: EXTRACT_SCHEMA, effort: EXTRACT_EFFORT }),
        })
      })
      estimate += t.text.length * EST_PER_CHAR.extract
    } else {
      requests.push({
        custom_id: `a_${id}`,
        params: jsonParams({ model: MODEL, prompt: auditPrompt(video, t, state.videos[id].merged.calls), schema: AUDIT_SCHEMA, effort: AUDIT_EFFORT }),
      })
      estimate += t.text.length * EST_PER_CHAR.audit
    }
  }
  return { ids, requests, estimate }
}

async function submit(stage) {
  const bundle = buildBundle(stage)
  if (bundle.requests.length === 0) return false
  const already = spent(JOB)
  if (already + pendingEstimate() + bundle.estimate > CAP_USD) {
    log(`Not sending ${stage} bundle: spent $${already.toFixed(2)} + running ~$${pendingEstimate().toFixed(2)} + this ~$${bundle.estimate.toFixed(2)} would pass the $${CAP_USD} cap.`)
    return false
  }
  const res = await fetch(API, { method: 'POST', headers: HEADERS, body: JSON.stringify({ requests: bundle.requests }) })
  const data = await res.json()
  if (!res.ok) throw new Error(`Batch submit failed: ${data.error?.message || res.status}`)
  state.batches.push({ id: data.id, stage, videos: bundle.ids, requests: bundle.requests.length, estimate: bundle.estimate, status: 'running', submittedAt: new Date().toISOString() })
  for (const id of bundle.ids) state.videos[id].inFlight = data.id
  save()
  log(`Sent ${stage} bundle ${data.id}: ${bundle.ids.length} videos, ${bundle.requests.length} requests, est. $${bundle.estimate.toFixed(2)}`)
  return true
}

async function collect(batch) {
  const res = await fetch(`${API}/${batch.id}`, { headers: HEADERS })
  const info = await res.json()
  if (info.processing_status !== 'ended') return false
  const out = await fetch(info.results_url, { headers: HEADERS })
  const lines = (await out.text()).split('\n').filter(Boolean)
  let cost = 0
  let failed = 0
  for (const line of lines) {
    const r = JSON.parse(line)
    const [kind, ...rest] = r.custom_id.split('_')
    const part = kind === 'x' ? Number(rest[0]) : null
    const id = kind === 'x' ? rest.slice(1).join('_') : rest.join('_')
    const v = state.videos[id]
    if (r.result.type !== 'succeeded') {
      failed++
      continue
    }
    const msg = r.result.message
    const u = msg.usage || {}
    cost += (u.input_tokens || 0) * BATCH_PRICE.input + (u.output_tokens || 0) * BATCH_PRICE.output
    if (msg.stop_reason !== 'end_turn') {
      failed++
      continue
    }
    let json
    try {
      json = JSON.parse(msg.content.filter(b => b.type === 'text').map(b => b.text).join(''))
    } catch {
      failed++
      continue
    }
    if (kind === 'x') {
      v.parts[part] = json
    } else {
      v.audit = json
    }
  }
  record({ kind: 'claude-batch', label: `${batch.stage} ${batch.id}`, cost })

  // Advance each video in this bundle.
  for (const id of batch.videos) {
    const v = state.videos[id]
    delete v.inFlight
    if (batch.stage === 'extract') {
      const n = splitParts(loadTranscript(id).text).length
      const got = Object.keys(v.parts).length
      if (got === n) {
        v.merged = mergeParts([...Array(n).keys()].map(i => v.parts[i]))
        v.stage = 'audit'
        v.attempts = 0
        writeJson(path.join(DIR, 'extracted', `${id}.json`), v.merged)
      } else {
        v.attempts++
      }
    } else if (v.audit) {
      const t = loadTranscript(id)
      const final = finalCalls(v.merged.calls, v.audit).map(c => ({ ...c, quoteCheck: quoteMatch(c.quote, t.text) }))
      writeJson(path.join(DIR, 'final', `${id}.json`), { ...videoInfo(id), spokenLanguage: v.merged.spokenLanguage, speakers: v.merged.speakers, auditNote: v.audit.overall_note, calls: final })
      v.stage = 'done'
      // Free memory in state: full results live in their own files now.
      delete v.parts
      delete v.audit
      delete v.merged
    } else {
      v.attempts++
    }
  }
  batch.status = 'done'
  batch.actual = cost
  batch.failed = failed
  save()
  log(`Collected ${batch.stage} bundle ${batch.id}: $${cost.toFixed(2)} (est. $${batch.estimate.toFixed(2)}), ${failed} failed requests. Total spent $${spent(JOB).toFixed(2)} / $${CAP_USD}`)
  return true
}

function counts() {
  const c = {}
  for (const v of Object.values(state.videos)) {
    const k = v.stage === 'done' ? 'done' : v.attempts >= MAX_ATTEMPTS ? 'gave_up' : v.stage
    c[k] = (c[k] || 0) + 1
  }
  return c
}

// Main loop: keep up to MAX_IN_FLIGHT bundles running; collect finished ones.
let capStop = false
while (true) {
  for (const b of state.batches.filter(b => b.status === 'running')) await collect(b)
  const running = state.batches.filter(b => b.status === 'running').length
  let sent = false
  if (!capStop && running < MAX_IN_FLIGHT) {
    sent = (await submit('audit')) || (await submit('extract'))
    if (!sent) {
      const left = Object.values(state.videos).filter(v => v.stage !== 'done' && v.attempts < MAX_ATTEMPTS && !v.inFlight).length
      if (left > 0 && running === 0) capStop = true
    }
  }
  const c = counts()
  const nowRunning = state.batches.filter(b => b.status === 'running').length
  if (nowRunning === 0 && !sent) {
    log('Finished.', JSON.stringify(c), `Spent $${spent(JOB).toFixed(2)} / $${CAP_USD}`)
    if (capStop) log('Stopped at the spending cap — remaining videos were not sent.')
    break
  }
  if (!sent) {
    log('Waiting…', JSON.stringify(c))
    await sleep(60_000)
  }
}
