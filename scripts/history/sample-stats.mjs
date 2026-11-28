// Step 3 of the sample test (free): tally the results into numbers and a
// flat list of every flagged item, for the hand-check and the report.
import fs from 'node:fs'
import path from 'node:path'
import { WORK, ledger, readJson, writeJson } from './lib.mjs'

const DIR = path.join(WORK, 'sample')
const selection = readJson(path.join(DIR, 'selection.json'))
const decode = s => String(s || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')

const rows = []
const flagged = []
const totals = { videos: 0, transcripts: 0, nonEnglish: 0, calls: 0, missed: 0, verdicts: {}, quotes: {}, attribution: {}, timeframe: 0, warnings: 0, bullish: 0, bearish: 0 }

for (const v of selection.videos) {
  totals.videos++
  const r = readJson(path.join(DIR, 'results', `${v.videoId}.json`))
  const row = { videoId: v.videoId, title: decode(v.title), channel: decode(v.channel), minutes: v.minutes, reason: v.reason }
  if (!r?.transcript?.ok) {
    row.status = `no transcript: ${r?.transcript?.error || 'not run'}`
    rows.push(row)
    continue
  }
  totals.transcripts++
  row.language = r.transcript.language
  row.chars = r.transcript.chars
  if (r.transcript.language !== 'en') totals.nonEnglish++
  if (!r.extraction || !r.audit) {
    row.status = 'incomplete'
    rows.push(row)
    continue
  }
  const calls = r.extraction.calls
  row.speakers = r.extraction.speakers.map(s => `${s.name} (${s.role})`).join(', ')
  row.calls = calls.length
  row.missed = r.audit.missed_calls.length
  row.auditNote = r.audit.overall_note
  totals.calls += calls.length
  totals.missed += row.missed
  const byIndex = new Map(r.audit.checks.map(c => [c.call_index, c]))
  calls.forEach((c, i) => {
    const check = byIndex.get(i) || { verdict: 'unchecked', note: '' }
    const q = r.quoteChecks[i]
    totals.verdicts[check.verdict] = (totals.verdicts[check.verdict] || 0) + 1
    totals.quotes[q.level] = (totals.quotes[q.level] || 0) + 1
    totals.attribution[c.attribution] = (totals.attribution[c.attribution] || 0) + 1
    if (c.timeframe && !/none stated/i.test(c.timeframe)) totals.timeframe++
    if (c.downturn_warning) totals.warnings++
    if (c.direction === 'bullish') totals.bullish++
    if (c.direction === 'bearish') totals.bearish++
    if (check.verdict !== 'correct' || q.level === 'missing' || q.level === 'loose') {
      flagged.push({ videoId: v.videoId, kind: 'extracted', index: i, verdict: check.verdict, auditNote: check.note, quoteLevel: q.level, position: q.position, call: c })
    }
  })
  r.audit.missed_calls.forEach((c, i) => {
    flagged.push({ videoId: v.videoId, kind: 'missed', index: i, quoteLevel: r.missedQuoteChecks[i].level, position: r.missedQuoteChecks[i].position, call: c })
  })
  row.status = 'done'
  rows.push(row)
}

const sampleCost = ledger().entries.filter(e => e.job === 'sample')
totals.claudeCost = sampleCost.filter(e => e.kind === 'claude').reduce((s, e) => s + e.cost, 0)
totals.supadataCredits = sampleCost.filter(e => e.kind === 'supadata').reduce((s, e) => s + (e.credits || 0), 0)
totals.inputTokens = sampleCost.reduce((s, e) => s + (e.input || 0), 0)
totals.outputTokens = sampleCost.reduce((s, e) => s + (e.output || 0), 0)
totals.transcriptChars = rows.reduce((s, r) => s + (r.chars || 0), 0)
totals.minutes = rows.filter(r => r.chars).reduce((s, r) => s + (r.minutes || 0), 0)

writeJson(path.join(DIR, 'stats.json'), { totals, rows, flagged })
console.log(JSON.stringify(totals, null, 2))
console.table(rows.map(r => ({ id: r.videoId, min: r.minutes, lang: r.language, calls: r.calls, missed: r.missed, status: r.status?.slice(0, 50) })))
console.log(`${flagged.length} flagged items written to stats.json`)
fs.writeFileSync(path.join(DIR, 'flagged.txt'), flagged.map(f => `${f.videoId} ${f.kind} #${f.index} [${f.verdict || 'missed'} | quote ${f.quoteLevel} @${f.position?.toFixed(2)}] ${f.call.speaker} (${f.call.attribution}) — ${f.call.asset} ${f.call.direction}: ${f.call.claim}\n   quote: "${f.call.quote}"\n   audit: ${f.auditNote || ''}`).join('\n\n'))
