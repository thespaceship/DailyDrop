// Re-test: the improved method (calls-v2.mjs) on the same sample videos.
// Uses the transcripts already saved, so only Claude is paid. Capped.
import path from 'node:path'
import { BudgetExceeded, WORK, pool, quoteMatch, readJson, spent, transcript, writeJson } from './lib.mjs'
import { auditCalls, extractCalls, finalCalls } from './calls-v2.mjs'

const JOB = 'sample-v2'
const CAP_USD = 3.0
const DIR = path.join(WORK, 'sample')
const selection = readJson(path.join(DIR, 'selection.json'))

async function run(v) {
  const file = path.join(DIR, 'results-v2', `${v.videoId}.json`)
  const state = readJson(file, { videoId: v.videoId })
  const t = await transcript(v.videoId, JOB) // cached — no new credit
  if (!t.ok) return state
  const meta = readJson(path.join(WORK, 'meta', `${v.videoId}.json`), {})
  const video = { ...v, description: meta.description }
  if (!state.extraction) {
    state.extraction = await extractCalls({ job: JOB, capUsd: CAP_USD, video, transcript: t })
    writeJson(file, state)
  }
  if (!state.audit) {
    const { audit, cost } = await auditCalls({ job: JOB, capUsd: CAP_USD, video, transcript: t, calls: state.extraction.calls })
    state.audit = audit
    state.auditCost = cost
    writeJson(file, state)
  }
  state.final = finalCalls(state.extraction.calls, state.audit).map(c => ({ ...c, quoteCheck: quoteMatch(c.quote, t.text) }))
  writeJson(file, state)
  return state
}

try {
  await pool(selection.videos, 3, async v => {
    try {
      const s = await run(v)
      console.log(`${v.videoId}  parts ${s.extraction?.parts}  found ${s.extraction?.calls.length}  missed ${s.audit?.missed_calls.length}  lang ${s.extraction?.spokenLanguage?.code}   ($${spent(JOB).toFixed(2)})`)
    } catch (err) {
      if (err instanceof BudgetExceeded) throw err
      console.log(`${v.videoId}  FAILED: ${err.message}`)
    }
  })
} catch (err) {
  console.log(err.message)
}
console.log(`Re-test spent: $${spent(JOB).toFixed(2)} (cap $${CAP_USD})`)
