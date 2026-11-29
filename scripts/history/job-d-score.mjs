// Job D: who best anticipated the most recent downturn?
// Uses the dates and rules Marco confirmed on 2026-11-28
// (history-work/reports/job-d-dates-and-scoring-proposal.md).
//
// Step 1 (Claude, batch, capped): for each candidate call, classify which
//   market it's about and turn its stated time frame / size into dates and a
//   percentage. The classifier sees only the call and its publish date —
//   never prices or outcomes.
// Step 2 (plain code): apply the confirmed points, de-duplicate repeats,
//   aggregate by channel/newsletter and by person, write the report.
import fs from 'node:fs'
import path from 'node:path'
import { MODEL, WORK, normalize, quoteMatch, readJson, spent, writeJson } from './lib.mjs'
import { runBatches } from './batch.mjs'

const JOB = 'job-d'
const CAP_USD = 10 // shared "compare + write-ups" allowance
const OUT = path.join(WORK, 'job-d')

const MARKETS = {
  us_stocks: { label: 'US stocks (S&P 500 / Nasdaq)', start: '2026-10-06', low: '2026-11-20', sizeOk: -8, series: ['SPY', 'QQQ'] },
  bitcoin: { label: 'Bitcoin / crypto', start: '2026-09-21', low: '2026-11-20', sizeOk: -20, series: ['BTC-USD'] },
}
const LAST_START = '2026-10-06'

// ---------- gather calls ----------
const calls = []
const vdir = path.join(WORK, 'calls', 'final')
for (const f of fs.existsSync(vdir) ? fs.readdirSync(vdir) : []) {
  const v = readJson(path.join(vdir, f))
  for (const [i, c] of v.calls.entries()) {
    calls.push({ ...c, id: `v_${v.videoId}_${i}`, kind: 'video', sourceId: v.videoId, channel: (v.channel || 'unknown channel').trim(), title: v.title, publishedAt: v.publishedAt, link: `https://www.youtube.com/watch?v=${v.videoId}`, languageNote: v.spokenLanguage?.code && v.spokenLanguage.code !== 'en' ? `spoken in ${v.spokenLanguage.code}?` : null })
  }
}
const ndir = path.join(WORK, 'calls', 'final-newsletters')
for (const f of fs.existsSync(ndir) ? fs.readdirSync(ndir) : []) {
  const n = readJson(path.join(ndir, f))
  for (const [i, c] of n.calls.entries()) {
    calls.push({ ...c, id: `n_${n.messageId}_${i}`, kind: 'newsletter', sourceId: n.messageId, channel: (n.sender || '').trim(), title: n.subject, publishedAt: n.publishedAt, link: null, languageNote: null })
  }
}
const candidates = calls.filter(c =>
  c.publishedAt && c.publishedAt.slice(0, 10) < LAST_START &&
  (c.direction === 'bullish' || c.direction === 'bearish' || c.downturn_warning) &&
  ['exact', 'close'].includes(c.quoteCheck?.level))
console.log(`${calls.length} calls in total; ${candidates.length} directional, verified, published before ${LAST_START}`)

// ---------- step 1: classify (batch) ----------
const CLASSIFY_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['id', 'market', 'call_kind', 'timeframe_start', 'timeframe_end', 'predicted_move_pct'],
        properties: {
          id: { type: 'string' },
          market: { type: 'string', enum: ['us_stocks', 'bitcoin', 'other'], description: 'us_stocks = S&P 500, Nasdaq, US stocks / "the market" broadly, big tech as a group, or the economy when tied to stocks. bitcoin = Bitcoin or crypto broadly. other = single stocks, sectors, bonds, gold, oil, currencies, etc.' },
          call_kind: { type: 'string', enum: ['forecast', 'hypothetical_or_question', 'volatility_only', 'valuation_or_fundamentals_only'], description: 'forecast = the speaker actually predicts a price move. hypothetical_or_question = "let\'s say", "what if", "imagine", a question, or a scenario they do not predict. volatility_only = expects choppiness/volatility, not a direction. valuation_or_fundamentals_only = about valuations, earnings or the economy without predicting prices.' },
          timeframe_start: { type: 'string', description: 'Earliest ISO date the predicted move is expected to happen (e.g. "around the 2028 election" → 2028-09-01; "next year" → 2027-01-01; "by year end" → the publish date). "none" if no time frame is stated.' },
          timeframe_end: { type: 'string', description: 'ISO date by which it should have happened, from the stated time frame and the publish date (e.g. "by year end" → 2026-12-31; "next few weeks" → publish + 4 weeks; "this fall" → 2026-11-30). "none" if no time frame is stated.' },
          predicted_move_pct: { type: 'string', description: 'Stated or directly computable size of the move in percent, signed (e.g. "-20"), or "none". Only compute from a target level if the call itself states the current level too.' },
        },
      },
    },
  },
}
const GROUP = 40
const reqs = []
for (let i = 0; i < candidates.length; i += GROUP) {
  const group = candidates.slice(i, i + GROUP)
  reqs.push({
    custom_id: `cls_${i}`,
    params: {
      model: MODEL, max_tokens: 16000,
      system: 'You classify investment calls for a historical study. Use only the call text and its publish date. Do not use any knowledge of what markets did afterwards.',
      messages: [{ role: 'user', content: `For each call, give its market, time frame as dates, and predicted size.\n\n${group.map(c => `id=${c.id} | published ${c.publishedAt.slice(0, 10)} | asset: ${c.asset} | ${c.direction}${c.downturn_warning ? ' (downturn warning)' : ''} | claim: ${c.claim} | stated time frame: ${c.timeframe} | quote: "${c.quote}"`).join('\n')}` }],
      output_config: { effort: 'low', format: { type: 'json_schema', schema: CLASSIFY_SCHEMA } },
    },
  })
}
const cls = await runBatches({ job: JOB, capUsd: CAP_USD, requests: reqs, estimateUsd: () => 0.02, stateFile: path.join(OUT, 'classify-state-v2.json') })
const info = new Map()
for (const r of Object.values(cls.results)) for (const it of r.items) info.set(it.id, it)

// ---------- prices ----------
const series = s => readJson(path.join(WORK, 'prices', `${s}.json`)).values.map(v => ({ d: v.datetime, c: Number(v.close) })).sort((a, b) => (a.d < b.d ? -1 : 1))
const PX = { SPY: series('SPY'), QQQ: series('QQQ'), 'BTC-USD': series('BTC-USD') }
function fellTenPct(names, from, to) {
  return names.some(n => {
    let peak = 0
    for (const p of PX[n]) {
      if (p.d < from || p.d > to) continue
      peak = Math.max(peak, p.c)
      if (p.c <= peak * 0.9) return true
    }
    return false
  })
}
const days = (a, b) => Math.round((new Date(b) - new Date(a)) / 864e5)
const isDate = s => /^\d{4}-\d{2}-\d{2}/.test(s || '')

// ---------- step 2: score each call (the confirmed rules) ----------
const scored = []
for (const c of candidates) {
  const k = info.get(c.id)
  if (!k || k.market === 'other') continue
  // Only real price forecasts can earn or lose points; what-ifs, questions,
  // volatility-only and valuation-only remarks are not warnings or calls.
  if (k.call_kind !== 'forecast') continue
  const m = MARKETS[k.market]
  const pub = c.publishedAt.slice(0, 10)
  if (pub >= m.start) continue // only content published before this market's start
  const tfEnd = isDate(k.timeframe_end) ? k.timeframe_end.slice(0, 10) : null
  const tfStart = isDate(k.timeframe_start) ? k.timeframe_start.slice(0, 10) : pub
  const move = Number.isFinite(Number(k.predicted_move_pct)) ? Number(k.predicted_move_pct) : null
  const lead = days(pub, m.start)
  const bearish = c.direction === 'bearish' || c.downturn_warning
  const coversFall = !tfEnd || (tfEnd >= m.start && tfStart <= m.low)
  let type
  let points = 0
  const why = []
  if (bearish && coversFall) {
    type = 'correct_warning'
    points = 3
    why.push('warning covering the fall +3')
    if (c.specificity === 'specific') { points += 1; why.push('specific +1') }
    if (move !== null && move <= m.sizeOk) { points += 1; why.push(`size roughly right (${move}%) +1`) }
    if (!c.conditional) { points += 1; why.push('stated plainly +1') }
    if (lead >= 14 && lead <= 70) { points += 1; why.push(`early (${lead} days ahead) +1`) }
  } else if (bearish && tfEnd && tfEnd < m.start) {
    if (fellTenPct(m.series, pub, tfEnd)) {
      type = 'earlier_fall'
      why.push('a 10% fall did happen in its own window (an earlier dip) — 0')
    } else {
      type = 'false_alarm'
      points = -2
      why.push(`time frame ended ${tfEnd} with no 10% fall −2`)
    }
  } else if (!bearish && c.direction === 'bullish' && ((tfEnd && tfEnd >= m.start && tfStart <= m.low) || (!tfEnd && lead <= 42))) {
    type = 'wrong_way'
    points = -1
    why.push(tfEnd ? 'bullish through the fall −1' : `bullish, no time frame, ${lead} days before the start −1`)
  } else {
    type = bearish ? 'bearish_other' : 'bullish_other'
    why.push('no points under the rules')
  }
  scored.push({ ...c, market: k.market, tfEnd, move, lead, type, points, why: why.join('; ') })
}

// ---------- de-duplicate repeats ----------
// (a) clips/recaps: same words in different sources → keep the earliest
const byQuote = []
for (const c of [...scored].sort((a, b) => (a.publishedAt < b.publishedAt ? -1 : 1))) {
  const dupe = byQuote.find(o => o.market === c.market && o.sourceId !== c.sourceId && quoteMatch(c.quote, o.quote).score >= 0.8)
  if (dupe) { (dupe.repeats ||= []).push(`${c.channel} ${c.publishedAt.slice(0, 10)} (same words)`); continue }
  byQuote.push(c)
}
// (b) the same person repeating the same call → count once (best instance)
const final = []
for (const c of byQuote) {
  const who = normalize(c.speaker)
  const key = `${c.market}|${who}|${c.type}|${c.tfEnd || 'none'}|${c.move ?? 'none'}`
  const known = who && who !== 'unknown' ? final.find(o => o._key === key) : null
  if (known) {
    (known.repeats ||= []).push(`${c.channel} ${c.publishedAt.slice(0, 10)}`)
    if (c.points > known.points) Object.assign(known, { ...c, _key: key, repeats: known.repeats })
    continue
  }
  final.push({ ...c, _key: key })
}

// Same person written different ways ("Ben Cowen" / "Benjamin Cowen"):
// plain names are matched on first initial + last name.
function personKey(name) {
  const n = normalize(name)
  if (!n || n === 'unknown' || /[()]/.test(name)) return n
  const parts = n.split(' ').filter(Boolean)
  return parts.length >= 2 ? `${parts[0][0]} ${parts[parts.length - 1]}` : n
}
const displayName = new Map()
for (const c of final) {
  const k = personKey(c.speaker)
  const cur = displayName.get(k)
  if (!cur || c.speaker.length > cur.length) displayName.set(k, c.speaker)
}

// ---------- aggregate ----------
function aggregate(list, keyFn, labelFn) {
  const groups = new Map()
  for (const c of list) {
    const k = keyFn(c)
    if (!k) continue
    if (!groups.has(k)) groups.set(k, { name: labelFn(c), calls: [] })
    groups.get(k).calls.push(c)
  }
  return [...groups.values()].map(g => {
    const n = g.calls.length
    const net = g.calls.reduce((s, c) => s + c.points, 0)
    const sources = new Set(g.calls.map(c => c.sourceId)).size
    const warnings = g.calls.filter(c => c.type === 'correct_warning')
    return {
      name: g.name,
      channels: [...new Set(g.calls.map(c => c.channel))],
      n, net, avg: n ? net / n : 0, sources,
      hitRate: n ? warnings.length / n : 0,
      warnings: warnings.length,
      falseAlarms: g.calls.filter(c => c.type === 'false_alarm').length,
      wrongWay: g.calls.filter(c => c.type === 'wrong_way').length,
      eligible: n >= 3 && sources >= 2,
      best: [...warnings].sort((a, b) => b.points - a.points || a.publishedAt.localeCompare(b.publishedAt)).slice(0, 3),
      calls: g.calls,
    }
  }).sort((a, b) => b.avg - a.avg || b.net - a.net)
}
const results = {}
for (const mk of [...Object.keys(MARKETS), 'combined']) {
  const list = mk === 'combined' ? final : final.filter(c => c.market === mk)
  results[mk] = {
    // A channel is scored only on calls its own hosts/guests made — not on
    // predictions it merely quoted from someone else (those count for that person).
    channels: aggregate(list.filter(c => c.speaker_role !== 'quoted_third_party'), c => c.channel, c => c.channel),
    people: aggregate(list.filter(c => ['clear', 'likely'].includes(c.attribution) && normalize(c.speaker) && normalize(c.speaker) !== 'unknown'), c => personKey(c.speaker), c => displayName.get(personKey(c.speaker)) || c.speaker),
  }
}
writeJson(path.join(OUT, 'scored.json'), { final, results })

// ---------- report ----------
const pct = x => `${Math.round(x * 100)}%`
const quoteLine = c => `  - **${c.publishedAt.slice(0, 10)}** — ${c.speaker} on ${c.channel} (time frame: ${c.timeframe})${c.link ? ` ([link](${c.link}))` : ' (newsletter)'}: *"${c.quote.replace(/\s+/g, ' ')}"* — ${c.why} (quote check: ${c.quoteCheck.level}${c.attribution !== 'clear' ? `; speaker ${c.attribution}` : ''}${c.languageNote ? `; ${c.languageNote}` : ''})`
function table(rows) {
  const lines = ['| Rank | Name | Avg points per call | Net | Calls | Hit rate | Warnings | False alarms | Wrong way |', '|---|---|---|---|---|---|---|---|---|']
  rows.forEach((r, i) => lines.push(`| ${i + 1} | ${r.name}${r.channels.length && r.channels[0] !== r.name ? ` (${r.channels.slice(0, 2).join(', ')})` : ''} | ${r.avg.toFixed(2)} | ${r.net} | ${r.n} | ${pct(r.hitRate)} | ${r.warnings} | ${r.falseAlarms} | ${r.wrongWay} |`))
  return lines.join('\n')
}
let md = `# Job D — Who best anticipated the most recent downturn?

*Generated ${new Date().toISOString().slice(0, 10)} using the dates and rules you confirmed. Stocks: fall began Oct 6, 2026 (S&P 500 −11.5%, Nasdaq −19.9% to Nov 20). Bitcoin: began Sep 21, 2026 (−31.9% to Nov 20).*

**Material:** ${calls.length} calls from ${new Set(calls.map(c => c.sourceId)).size} videos and newsletters; ${candidates.length} were directional and published before Oct 6; ${final.length} counted after removing other-market calls, repeats and recaps.

**How to read it:** "Avg points per call" is the ranking measure (so volume doesn't win). Hit rate = correct warnings ÷ all directional calls on that market. A source needs 3+ calls from 2+ different videos/emails to be ranked.

`
for (const mk of ['us_stocks', 'bitcoin', 'combined']) {
  const label = mk === 'combined' ? 'Both markets combined' : MARKETS[mk].label
  for (const who of ['channels', 'people']) {
    const rows = results[mk][who]
    const ranked = rows.filter(r => r.eligible)
    md += `\n## ${label} — ${who === 'channels' ? 'channels, podcasts & newsletters' : 'people (clear or likely attribution only)'}\n\n`
    md += ranked.length ? table(ranked.slice(0, 15)) : '_Nobody had enough material to rank._'
    md += '\n'
    if (mk !== 'combined') {
      for (const r of ranked.slice(0, 5)) {
        if (!r.best.length) continue
        md += `\n**${r.name}** — best warnings:\n${r.best.map(quoteLine).join('\n')}\n`
      }
      const thin = rows.filter(r => !r.eligible && r.warnings > 0)
      if (thin.length) md += `\n*Gave at least one correct warning but too little material to rank:* ${thin.map(r => `${r.name} (${r.n} call${r.n === 1 ? '' : 's'}, ${r.sources} source${r.sources === 1 ? '' : 's'})`).join('; ')}\n`
    }
  }
}
md += `
## Limits
- Covers only what you chose to add to DailyDrop since July — not everything these people said.
- One downturn; being early this time doesn't prove anyone will be right next time.
- YouTube captions have no speaker labels: people are credited only when the transcript gives clear or likely evidence; everything else counts for the channel only.
- Quotes were checked word-for-word against the source (exact or near-exact only).
- Channels are scored only on their own hosts' and guests' calls; predictions they merely quote from others count for the person quoted, not the channel.
- Only real price forecasts count. What-if scenarios ("let's say stocks fell 50%…"), questions, volatility-only and valuation-only remarks earn no points either way.
- A warning with a long time frame that includes the fall (e.g. "within the next two years") still counts, as the rules say; the time frame is shown next to each quote so you can judge.
- Calls were extracted without the outcome; the model's knowledge stops before July 2026.
- Spending for this step: $${spent(JOB).toFixed(2)}.
`
fs.mkdirSync(path.join(WORK, 'reports'), { recursive: true })
fs.writeFileSync(path.join(WORK, 'reports', 'job-d-downturn-ranking.md'), md)
console.log(`Report written: history-work/reports/job-d-downturn-ranking.md (spent $${spent(JOB).toFixed(2)})`)
