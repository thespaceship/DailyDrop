// Merged draft thesis: the rebuilt thesis (market view from the full original
// sources) + today's portfolio weights + the current thesis's position-specific
// points where they still hold. Writes a DRAFT file only — nothing goes into
// the app's investment_thesis table.
import fs from 'node:fs'
import path from 'node:path'
import { ENV, MODEL, WORK, fetchRetry, mainOwner, readJson, record, sbSelect, spent } from './lib.mjs'

const JOB = 'job-b-merge'
const CAP_USD = 1
const T = path.join(WORK, 'thesis')

const owner = encodeURIComponent(await mainOwner())
const rebuilt = fs.readFileSync(path.join(T, 'rebuilt-thesis-final.md'), 'utf8')
const currentFile = fs.readdirSync(T).find(f => f.startsWith('current-thesis-v'))
const current = fs.readFileSync(path.join(T, currentFile), 'utf8').split('---').slice(1).join('---').trim()
const [settings] = await sbSelect('thesis_settings', `owner=eq.${owner}&select=custom_prompt`)
const instructions = settings?.custom_prompt?.trim() || fs.readFileSync('lib/constants.ts', 'utf8').match(/DEFAULT_THESIS_PROMPT = `([\s\S]*?)`/)[1]
const holdings = await sbSelect('watchlist_items', `owner=eq.${owner}&list_type=eq.portfolio&select=ticker,percent_of_portfolio&order=percent_of_portfolio.desc.nullslast`)
const weighted = holdings.filter(h => h.percent_of_portfolio !== null)
const allocated = weighted.reduce((s, h) => s + h.percent_of_portfolio, 0)
const holdingsText = holdings.map(h => (h.percent_of_portfolio !== null ? `${h.ticker} (${h.percent_of_portfolio}%)` : h.ticker)).join(', ')

const last = s => {
  const v = readJson(path.join(WORK, 'prices', `${s}.json`)).values[0]
  return `${Number(v.close).toFixed(2)} at the ${v.datetime} close`
}
const today = new Date().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })

const prompt = `You are maintaining a continuously evolving investment thesis document. Today you are producing a one-off MERGED DRAFT for the client to review.

TODAY'S ACTUAL DATE: ${today}

DOCUMENT A — REBUILT THESIS (the market and macro view, rebuilt day by day from the full original sources since July). This is the primary basis for market views:
<rebuilt>
${rebuilt}
</rebuilt>

DOCUMENT B — CURRENT THESIS (what the client's app has now; built from shorter, cut-off sources, but WITH the client's portfolio in view). Use it only for position-specific points:
<current>
${current}
</current>

USER'S CURRENT PORTFOLIO HOLDINGS (weights): ${holdingsText}.${allocated < 100 ? ` ${(100 - allocated).toFixed(1)}% of the portfolio is unweighted or held in positions not listed here.` : ''}

MARKET LEVELS: SPY ${last('SPY')}; QQQ ${last('QQQ')}; Bitcoin ${last('BTC-USD')}.

Write the merged thesis:
- Market, macro, sector and asset-class views come from Document A.
- Add back portfolio-aware guidance: say what Document A's views mean for the actual holdings and weights above (heavily weighted holdings deserve more scrutiny).
- Carry over a position-specific instruction from Document B only if it is still consistent with Document A's views and the current weights. If Document B's instruction conflicts with Document A, follow Document A and say briefly that the earlier instruction was dropped and why.
- Don't carry over any attribution from Document A that names a person who isn't clearly identified (write "a Forward Guidance guest" rather than guessing a surname).

The thesis should:
${instructions}

These rules always apply, in addition to the above:
- Stay within roughly 800-1000 words. This is a hard target: consolidate and merge rather than append.
- Do not include any "updated through" / "as of" date line or footer. Use only TODAY'S ACTUAL DATE or dates already in the documents; never invent a future date.

Output the complete merged thesis. Output only the thesis itself — no preamble, no commentary.`

if (spent(JOB) >= CAP_USD) throw new Error('cap reached')
const res = await fetchRetry('https://api.anthropic.com/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': ENV.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
  body: JSON.stringify({ model: MODEL, max_tokens: 16000, output_config: { effort: 'high' }, messages: [{ role: 'user', content: prompt.toWellFormed() }] }),
}, { retries: 3, timeoutMs: 600_000 })
const d = await res.json()
if (!res.ok) throw new Error(d.error?.message || res.status)
if (d.stop_reason !== 'end_turn') throw new Error(`stopped with ${d.stop_reason}`)
const cost = d.usage.input_tokens * 2e-6 + d.usage.output_tokens * 10e-6
record({ job: JOB, kind: 'claude', label: 'merge', cost, input: d.usage.input_tokens, output: d.usage.output_tokens })
const text = d.content.filter(c => c.type === 'text').map(c => c.text).join('').trim()
fs.writeFileSync(path.join(T, 'merged-thesis-DRAFT.md'), text)
console.log(`Draft written: history-work/thesis/merged-thesis-DRAFT.md (${text.split(/\s+/).length} words, $${cost.toFixed(3)})`)
