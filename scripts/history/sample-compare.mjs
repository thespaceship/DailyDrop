// Compare the first method (v1) with the improved one (v2) on the sample.
// "Real calls" = every call either run's audit accepted, plus every call either
// audit said was missed, with duplicates merged. Each method's FIRST pass
// (before its own audit) is scored against that pool.
import path from 'node:path'
import { WORK, ledger, quoteMatch, readJson, writeJson, normalize } from './lib.mjs'

const DIR = path.join(WORK, 'sample')
const selection = readJson(path.join(DIR, 'selection.json'))
const BAD = new Set(['not_supported', 'not_a_market_call', 'duplicate'])

function same(a, b) {
  const qa = normalize(a.quote)
  const qb = normalize(b.quote)
  if (qa && qb && (qa.includes(qb) || qb.includes(qa))) return true
  return quoteMatch(a.quote, b.quote).score >= 0.5 || quoteMatch(b.quote, a.quote).score >= 0.5
}
const contains = (list, c) => list.some(x => same(x, c))

const rows = []
const tot = { pool: 0, v1first: 0, v2first: 0, v1missesCaughtByV2: 0, v1misses: 0, v1clear: 0, v1n: 0, v2clear: 0, v2n: 0, v2overconfident: 0, v2wrongSpeaker: 0, v2mislabeled: 0, v2final: 0, v2finalClear: 0, v2quotesBad: 0 }
for (const v of selection.videos) {
  const a = readJson(path.join(DIR, 'results', `${v.videoId}.json`))
  const b = readJson(path.join(DIR, 'results-v2', `${v.videoId}.json`))
  if (!a?.audit || !b?.audit) continue
  const v1Checks = new Map(a.audit.checks.map(c => [c.call_index, c.verdict]))
  const v2Checks = new Map(b.audit.checks.map(c => [c.call_index, c.verdict]))
  const v1good = a.extraction.calls.filter((_, i) => !BAD.has(v1Checks.get(i)))
  const v2good = b.extraction.calls.filter((_, i) => !BAD.has(v2Checks.get(i)))
  const pool = []
  for (const c of [...v1good, ...a.audit.missed_calls, ...v2good, ...b.audit.missed_calls]) if (!contains(pool, c)) pool.push(c)
  const v1first = pool.filter(c => contains(v1good, c)).length
  const v2first = pool.filter(c => contains(v2good, c)).length
  const caught = a.audit.missed_calls.filter(c => contains(b.extraction.calls, c)).length
  tot.pool += pool.length
  tot.v1first += v1first
  tot.v2first += v2first
  tot.v1misses += a.audit.missed_calls.length
  tot.v1missesCaughtByV2 += caught
  tot.v1n += a.extraction.calls.length
  tot.v1clear += a.extraction.calls.filter(c => c.attribution === 'clear').length
  tot.v2n += b.extraction.calls.length
  tot.v2clear += b.extraction.calls.filter(c => c.attribution === 'clear').length
  for (const [, verdict] of v2Checks) {
    if (verdict === 'overconfident_attribution') tot.v2overconfident++
    if (verdict === 'wrong_speaker') tot.v2wrongSpeaker++
    if (verdict === 'mislabeled') tot.v2mislabeled++
  }
  tot.v2final += b.final.length
  tot.v2finalClear += b.final.filter(c => c.attribution === 'clear').length
  tot.v2quotesBad += b.final.filter(c => ['missing', 'loose'].includes(c.quoteCheck.level)).length
  rows.push({
    id: v.videoId, min: v.minutes, parts: b.extraction.parts, pool: pool.length,
    v1: `${v1first} (${Math.round((100 * v1first) / pool.length)}%)`,
    v2: `${v2first} (${Math.round((100 * v2first) / pool.length)}%)`,
    v1missCaught: `${caught}/${a.audit.missed_calls.length}`,
    lang: b.extraction.spokenLanguage?.code,
  })
}
const cost = e => ledger().entries.filter(x => x.job === e).reduce((s, x) => s + x.cost, 0)
tot.v1cost = cost('sample')
tot.v2cost = cost('sample-v2')
console.table(rows)
console.log({
  ...tot,
  v1firstPassRecall: `${Math.round((100 * tot.v1first) / tot.pool)}%`,
  v2firstPassRecall: `${Math.round((100 * tot.v2first) / tot.pool)}%`,
  v1clearShare: `${Math.round((100 * tot.v1clear) / tot.v1n)}%`,
  v2clearShare: `${Math.round((100 * tot.v2clear) / tot.v2n)}%`,
  v2finalClearShare: `${Math.round((100 * tot.v2finalClear) / tot.v2final)}%`,
})
writeJson(path.join(DIR, 'compare.json'), { tot, rows })
