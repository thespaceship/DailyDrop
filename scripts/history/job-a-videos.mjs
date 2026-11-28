// Job A (videos): download every past video's transcript ONCE, in English,
// from existing captions only, plus its title, channel, publish date and length.
// Everything is saved under history-work/ and reused by every later job.
// Safe to stop and rerun: anything already saved is skipped (never re-bought).
import fs from 'node:fs'
import path from 'node:path'
import { ENV, WORK, historyVideos, pool, readJson, transcript, writeJson } from './lib.mjs'

const JOB = 'job-a'
const MAX_CREDITS_THIS_RUN = 2300 // Supadata Pro plan has 3,000/month; ~2,080 needed

async function sdMeta(videoId) {
  const file = path.join(WORK, 'meta-sd', `${videoId}.json`)
  const cached = readJson(file)
  if (cached) return cached
  const res = await fetch(`https://api.supadata.ai/v1/youtube/video?id=${videoId}`, {
    headers: { 'x-api-key': ENV.SUPADATA_API_KEY },
  })
  const d = await res.json().catch(() => ({}))
  const meta = {
    videoId,
    ok: res.ok && Boolean(d.title),
    title: d.title ?? null,
    channel: d.channel?.name ?? null,
    channelId: d.channel?.id ?? null,
    publishedAt: d.uploadDate ?? null,
    durationSec: d.duration ?? null,
    description: typeof d.description === 'string' ? d.description.slice(0, 1500) : null,
    error: res.ok ? null : d.message || `HTTP ${res.status}`,
  }
  writeJson(file, meta)
  return meta
}

const videos = await historyVideos()
let creditsUsed = 0
let done = 0
const started = Date.now()
const rows = await pool(videos, 4, async v => {
  const hadT = fs.existsSync(path.join(WORK, 'transcripts', `${v.videoId}.json`))
  const hadM = fs.existsSync(path.join(WORK, 'meta-sd', `${v.videoId}.json`))
  const need = (hadT ? 0 : 1) + (hadM ? 0 : 1)
  if (creditsUsed + need > MAX_CREDITS_THIS_RUN) return { ...v, skipped: 'credit limit for this run' }
  creditsUsed += need
  const [meta, t] = await Promise.all([sdMeta(v.videoId), transcript(v.videoId, JOB)])
  done++
  if (done % 50 === 0) console.log(`${done}/${videos.length} done, ${creditsUsed} credits this run, ${Math.round((Date.now() - started) / 60000)} min`)
  return {
    videoId: v.videoId,
    firstUsed: v.firstUsed,
    briefings: v.briefings.length,
    title: meta.title,
    channel: meta.channel,
    publishedAt: meta.publishedAt,
    minutes: meta.durationSec ? Math.round(meta.durationSec / 60) : null,
    transcriptOk: t.ok,
    language: t.language,
    chars: t.text.length,
    error: t.ok ? null : t.error,
    metaError: meta.ok ? null : meta.error,
  }
})

writeJson(path.join(WORK, 'job-a', 'videos.json'), { madeAt: new Date().toISOString(), videos: rows })
const ok = rows.filter(r => r.transcriptOk)
const notEn = ok.filter(r => r.language && r.language !== 'en')
const failed = rows.filter(r => !r.transcriptOk)
console.log(`\nVideos: ${rows.length}. Transcripts OK: ${ok.length}. Not English: ${notEn.length}. Failed/none: ${failed.length}.`)
console.log(`Credits used this run: ${creditsUsed}. Total transcript characters: ${ok.reduce((s, r) => s + r.chars, 0)}`)
