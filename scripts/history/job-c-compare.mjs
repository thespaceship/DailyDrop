// Job C: compare the current thesis (saved copy) with the rebuilt one.
//  1. Claude lists what stayed, changed, is new, and disappeared (biggest first).
//  2. For each of the biggest changes, code finds the first rebuild step where
//     it appeared; Claude then quotes the sources from that step that drove it.
//  3. Each quote is verified word-for-word, and checked against the OLD app's
//     8,000-character cut: a quote from beyond the cut is information the old
//     thesis never saw; one inside it points to a model/method difference.
import fs from 'node:fs'
import path from 'node:path'
import { WORK, claudeJson, extractVideoId, mainOwner, normalize, quoteMatch, readJson, sbSelect, spent } from './lib.mjs'

const JOB = 'job-c'
const CAP_USD = 10
const OLD_CUT = 8000

const thesisDir = path.join(WORK, 'thesis')
const oldFile = fs.readdirSync(thesisDir).find(f => f.startsWith('current-thesis-v'))
const oldThesis = fs.readFileSync(path.join(thesisDir, oldFile), 'utf8')
const newThesis = fs.readFileSync(path.join(thesisDir, 'rebuilt-thesis-final.md'), 'utf8')
const progress = readJson(path.join(thesisDir, 'rebuild', 'progress.json'))
const steps = progress.steps.filter(s => s.file && !s.skipped)

const SYSTEM = 'You compare two versions of an investment thesis for a private client. Be concrete and neutral.'

const DIFF_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['stayed', 'changed', 'new', 'disappeared', 'overall'],
  properties: {
    stayed: { type: 'array', items: { type: 'string' } },
    changed: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['topic', 'old_view', 'new_view', 'importance', 'search_phrases'], properties: { topic: { type: 'string' }, old_view: { type: 'string' }, new_view: { type: 'string' }, importance: { type: 'integer', description: '1-5' }, search_phrases: { type: 'array', items: { type: 'string' }, description: '2-4 short distinctive words/phrases from the NEW thesis wording on this topic' } } } },
    new: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['topic', 'new_view', 'importance', 'search_phrases'], properties: { topic: { type: 'string' }, new_view: { type: 'string' }, importance: { type: 'integer' }, search_phrases: { type: 'array', items: { type: 'string' } } } } },
    disappeared: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['topic', 'old_view', 'importance'], properties: { topic: { type: 'string' }, old_view: { type: 'string' }, importance: { type: 'integer' } } } },
    overall: { type: 'string' },
  },
}
const { json: diff } = await claudeJson({
  job: JOB, capUsd: CAP_USD, label: 'diff', system: SYSTEM, effort: 'high',
  prompt: `OLD THESIS (the app's current thesis, built day by day by an older model from short summaries of cut-off sources):\n<old>\n${oldThesis}\n</old>\n\nNEW THESIS (rebuilt from the full original sources):\n<new>\n${newThesis}\n</new>\n\nCompare them. List what stayed the same, what changed (old vs new view), what is new, and what disappeared. Rate importance 1-5 (5 = changes what an investor would do). Most important first.`,
  schema: DIFF_SCHEMA,
})

// Find the first rebuild step whose text contains the topic's phrases.
function firstStep(phrases) {
  const ps = phrases.map(p => normalize(p)).filter(p => p.length > 3)
  for (const s of steps) {
    const t = normalize(fs.readFileSync(path.join(thesisDir, 'rebuild', s.file), 'utf8'))
    const hits = ps.filter(p => t.includes(p)).length
    if (hits >= Math.max(1, Math.ceil(ps.length / 2))) return s
  }
  return null
}

const owner = await mainOwner()
const briefings = await sbSelect('briefings', `owner=eq.${encodeURIComponent(owner)}&select=id,created_at,video_urls&order=created_at.asc&limit=1000`)
const nlIndex = readJson(path.join(WORK, 'newsletters', 'index.json'), { briefings: {} })
function stepSources(step) {
  const b = briefings.find(x => x.id === step.briefing)
  const out = []
  for (const u of b?.video_urls || []) {
    const id = extractVideoId(u)
    const t = readJson(path.join(WORK, 'transcripts', `${id}.json`))
    const m = readJson(path.join(WORK, 'meta-sd', `${id}.json`), {})
    if (t?.ok) out.push({ key: `video:${id}`, label: `${m.title} (${m.channel}, ${m.publishedAt?.slice(0, 10)})`, link: `https://www.youtube.com/watch?v=${id}`, text: t.text, oldCut: true })
  }
  for (const mt of nlIndex.briefings[step.briefing]?.matches || []) {
    if (mt.status !== 'matched') continue
    const e = readJson(path.join(WORK, 'newsletters', 'emails', `${mt.messageId}.json`))
    if (e) out.push({ key: `mail:${e.messageId}`, label: `${e.sender}: ${e.subject} (${e.date})`, link: null, text: e.text, oldCut: false })
  }
  return out
}

const DRIVER_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['drivers', 'note'],
  properties: {
    drivers: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['source_key', 'speaker', 'quote', 'how_it_supports'], properties: { source_key: { type: 'string' }, speaker: { type: 'string' }, quote: { type: 'string', description: 'Exact words from the source, verbatim.' }, how_it_supports: { type: 'string' } } } },
    note: { type: 'string', description: 'If none of the sources really drove this change, say so.' },
  },
}

const big = [
  ...diff.changed.map(c => ({ ...c, kind: 'changed' })),
  ...diff.new.map(c => ({ ...c, kind: 'new' })),
].sort((a, b) => b.importance - a.importance).slice(0, 8)

const explained = []
for (const ch of big) {
  const step = firstStep(ch.search_phrases)
  if (!step) { explained.push({ ...ch, step: null }); continue }
  const srcs = stepSources(step)
  const material = srcs.map(s => `<source key="${s.key}">\n${s.label}\n\n${s.text.slice(0, 300_000)}\n</source>`).join('\n\n')
  const { json } = await claudeJson({
    job: JOB, capUsd: CAP_USD, label: `drivers ${ch.topic.slice(0, 30)}`, system: SYSTEM, effort: 'medium',
    prompt: `On ${step.date.slice(0, 10)} the rebuilt thesis first took this view:\n"${ch.new_view}"\n\nHere are that day's sources. Quote (exactly) the passages that drove it, naming who said them. If none really did, say so in note.\n\n${material}`,
    schema: DRIVER_SCHEMA,
  })
  const drivers = json.drivers.map(d => {
    const s = srcs.find(x => x.key === d.source_key)
    const m = s ? quoteMatch(d.quote, s.text) : { level: 'missing', position: null }
    let readByOld = 'n/a'
    if (s?.oldCut) {
      const idx = normalize(s.text).indexOf(normalize(d.quote).slice(0, 60))
      const charPos = idx >= 0 ? idx : m.position !== null ? Math.round(m.position * normalize(s.text).length) : null
      readByOld = charPos === null ? 'unknown' : charPos < OLD_CUT ? 'yes (inside the old 8,000-character cut)' : `no (at character ~${charPos.toLocaleString()}, beyond the old cut)`
    } else if (s) {
      readByOld = 'no (old app saw only the email preview line)'
    }
    return { ...d, label: s?.label, link: s?.link, quoteLevel: m.level, readByOld }
  })
  explained.push({ ...ch, step, drivers, note: json.note })
}

let md = `# Job C — Current thesis vs rebuilt thesis

*Old: ${oldFile.replace('.md', '')} (the app's current thesis). New: rebuilt from the full original sources, ${steps.length} steps from ${steps[0]?.date.slice(0, 10)} to ${steps[steps.length - 1]?.date.slice(0, 10)}. Neither has been changed in the app.*

**Overall:** ${diff.overall}

## What stayed
${diff.stayed.map(s => `- ${s}`).join('\n') || '- (nothing notable)'}

## What changed
${diff.changed.map(c => `- **${c.topic}** (importance ${c.importance}/5) — *was:* ${c.old_view} → *now:* ${c.new_view}`).join('\n') || '- (nothing)'}

## What's new
${diff.new.map(c => `- **${c.topic}** (importance ${c.importance}/5) — ${c.new_view}`).join('\n') || '- (nothing)'}

## What disappeared
${diff.disappeared.map(c => `- **${c.topic}** (importance ${c.importance}/5) — ${c.old_view}`).join('\n') || '- (nothing)'}

## What drove the biggest changes
`
for (const e of explained) {
  md += `\n### ${e.topic}\n`
  if (!e.step) { md += `Couldn't locate when this entered the rebuilt thesis — it may have formed gradually across many days.\n`; continue }
  md += `First appeared in the rebuild on **${e.step.date.slice(0, 10)}**.\n\n`
  for (const d of e.drivers) {
    md += `- ${d.speaker} — ${d.label}${d.link ? ` ([link](${d.link}))` : ''}: *"${d.quote.replace(/\s+/g, ' ')}"*\n  - ${d.how_it_supports}\n  - Quote check: **${d.quoteLevel}**. Did the old app read this? **${d.readByOld}**\n`
  }
  if (e.note) md += `\n*${e.note}*\n`
  const allOld = e.drivers.length && e.drivers.every(d => d.readByOld.startsWith('yes'))
  if (allOld) md += `\n> All of these passages were inside what the old app read, so this difference likely comes from the newer model or the rebuild method, not newly read information.\n`
}
md += `
## Length limit
The rebuild kept to the app's 800–1000 word target (final: ${newThesis.split(/\s+/).length} words). Whether that dropped anything important shows up in "What disappeared" above, and in the daily versions kept in \`history-work/thesis/rebuild/\`.

## Caveats
- Differences can come from three things at once: newly read information (full transcripts and newsletters), the newer model (Sonnet 5.5 vs 4.6), and the rebuild method (one clean pass vs the app's day-by-day history with occasional repeats and gaps). The "did the old app read this" check separates the first from the other two where it can.
- Spending for this step: $${spent(JOB).toFixed(2)}.
`
fs.writeFileSync(path.join(WORK, 'reports', 'job-c-thesis-comparison.md'), md)
console.log(`Report written: history-work/reports/job-c-thesis-comparison.md (spent $${spent(JOB).toFixed(2)})`)
