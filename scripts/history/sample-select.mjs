// Step 1 of the sample test (free): pick ~15 varied past videos.
// Mix: very long videos, interviews / multi-speaker shows, videos that came
// back in another language in the earlier test, and ordinary ones.
import path from 'node:path'
import { WORK, historyVideos, pool, readJson, videoMeta, writeJson } from './lib.mjs'

const OUT = path.join(WORK, 'sample', 'selection.json')
const existing = readJson(OUT)
if (existing) {
  console.log(`Selection already made (${existing.videos.length} videos) — delete ${OUT} to redo.`)
  process.exit(0)
}

const all = await historyVideos()
console.log(`${all.length} unique videos in history`)

// Deterministic shuffle so a rerun picks the same candidates.
let seed = 20261128
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
const shuffled = [...all].sort(() => rand() - 0.5)
const candidates = shuffled.slice(0, 90)

const metas = await pool(candidates, 4, async v => ({ ...v, meta: await videoMeta(v.videoId).catch(() => null) }))
const usable = metas.filter(v => v.meta?.title && v.meta?.durationSec)
console.log(`${usable.length} candidates with metadata`)

const MULTI = /\b(interview|podcast|with |ft\.?|feat\.?|panel|roundtable|debate|vs\.?|guest|conversation|roundup)\b|\|/i
const picked = new Map()
const add = (v, reason) => {
  if (!v || picked.has(v.videoId) || picked.size >= 15) return
  picked.set(v.videoId, { ...v, reason })
}

// Two that came back in Arabic/German in the earlier test (if in history).
for (const id of ['6EpZVnKKrOE', 'yZR8QW4qQmM']) add(all.find(v => v.videoId === id) && { ...all.find(v => v.videoId === id), meta: await videoMeta(id) }, 'came back non-English in the earlier test')

const byLength = [...usable].sort((a, b) => b.meta.durationSec - a.meta.durationSec)
byLength.slice(0, 4).forEach(v => add(v, 'very long'))
usable
  .filter(v => MULTI.test(`${v.meta.title} ${v.meta.description || ''}`.slice(0, 400)))
  .forEach(v => picked.size < 10 && add(v, 'likely several speakers / guest'))
const channels = new Set([...picked.values()].map(v => v.meta.channel))
usable.forEach(v => {
  if (picked.size < 15 && !channels.has(v.meta.channel)) {
    add(v, 'ordinary, different channel')
    channels.add(v.meta.channel)
  }
})

const videos = [...picked.values()].map(v => ({
  videoId: v.videoId,
  reason: v.reason,
  firstUsed: v.firstUsed,
  title: v.meta.title,
  channel: v.meta.channel,
  publishedAt: v.meta.publishedAt,
  minutes: v.meta.durationSec ? Math.round(v.meta.durationSec / 60) : null,
}))
writeJson(OUT, { madeAt: new Date().toISOString(), totalHistoryVideos: all.length, videos })
console.table(videos.map(v => ({ id: v.videoId, min: v.minutes, channel: (v.channel || '').slice(0, 22), why: v.reason, title: (v.title || '').slice(0, 40) })))
console.log('Total minutes:', videos.reduce((s, v) => s + (v.minutes || 0), 0))
