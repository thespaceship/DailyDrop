import { fetchWithRetry } from './retry'

// SERVER-ONLY. Fetches a YouTube transcript from Supadata, in English, using
// only captions that already exist on YouTube (mode=native). We never ask
// Supadata to generate a transcript with AI (2 credits per minute) or to
// translate one (30 credits per minute) — a native transcript is 1 credit.

const SUPADATA = 'https://api.supadata.ai/v1'
const POLL_INTERVAL_MS = 3000
// Leave headroom inside the route's 300-second limit.
const MAX_POLL_MS = 200_000

export interface TranscriptResult {
  text: string
  language: string | null
  availableLanguages: string[]
}

export class TranscriptUnavailableError extends Error {}

function apiKey(): string {
  const key = process.env.SUPADATA_API_KEY
  if (!key) throw new Error('SUPADATA_API_KEY is not set')
  return key
}

interface SupadataTranscript {
  content?: unknown
  lang?: string
  availableLangs?: string[]
  jobId?: string
  status?: string
  error?: unknown
  message?: string
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(c => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : ''))
      .join(' ')
  }
  return ''
}

function errorMessage(data: SupadataTranscript, fallback: string): string {
  if (typeof data.message === 'string' && data.message) return data.message
  if (data.error && typeof data.error === 'object' && 'message' in data.error) {
    return String((data.error as { message: unknown }).message)
  }
  return fallback
}

/**
 * Full English transcript of a YouTube video. Long videos may come back as a
 * background job, which we wait for. Throws TranscriptUnavailableError when
 * the video has no captions at all. If English captions don't exist, the
 * transcript comes back in another language — the caller must check
 * `language` and warn; nothing is translated silently.
 */
export async function fetchYoutubeTranscript(videoId: string): Promise<TranscriptResult> {
  const videoUrl = `https://www.youtube.com/watch?v=${videoId}`
  const res = await fetchWithRetry(
    `${SUPADATA}/transcript?url=${encodeURIComponent(videoUrl)}&lang=en&text=true&mode=native`,
    { headers: { 'x-api-key': apiKey() }, cache: 'no-store' },
    { retries: 2, timeoutMs: 60_000 }
  )
  const data: SupadataTranscript = await res.json().catch(() => ({}))

  if (res.status === 206 || res.status === 404) {
    throw new TranscriptUnavailableError(
      errorMessage(data, 'This video has no captions on YouTube, so there is no transcript to read.')
    )
  }
  if (res.status === 202 && data.jobId) {
    return pollJob(data.jobId)
  }
  if (!res.ok) {
    throw new Error(errorMessage(data, `Transcript service error (HTTP ${res.status})`))
  }
  return toResult(data)
}

async function pollJob(jobId: string): Promise<TranscriptResult> {
  const started = Date.now()
  while (Date.now() - started < MAX_POLL_MS) {
    await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS))
    const res = await fetchWithRetry(
      `${SUPADATA}/transcript/${encodeURIComponent(jobId)}`,
      { headers: { 'x-api-key': apiKey() }, cache: 'no-store' },
      { retries: 2, timeoutMs: 30_000 }
    )
    const data: SupadataTranscript = await res.json().catch(() => ({}))
    if (data.status === 'completed') return toResult(data)
    if (data.status === 'failed') {
      throw new TranscriptUnavailableError(errorMessage(data, 'The transcript job failed.'))
    }
  }
  throw new Error('The transcript is taking too long to prepare. Try adding the video again in a minute.')
}

function toResult(data: SupadataTranscript): TranscriptResult {
  const text = contentToText(data.content).replace(/\s+/g, ' ').trim()
  if (text.length < 50) {
    throw new TranscriptUnavailableError('No transcript text found for this video.')
  }
  return {
    text,
    language: typeof data.lang === 'string' ? data.lang : null,
    availableLanguages: Array.isArray(data.availableLangs) ? data.availableLangs : [],
  }
}

export interface VideoMetadata {
  title: string | null
  channel: string | null
  publishedAt: string | null
  durationSeconds: number | null
}

/**
 * Title and channel from YouTube's free oEmbed endpoint; publish date and
 * length from the public watch page. Best-effort and free — any piece that
 * can't be read comes back null rather than failing the transcript.
 */
export async function fetchVideoMetadata(videoId: string): Promise<VideoMetadata> {
  const videoUrl = `https://www.youtube.com/watch?v=${videoId}`
  const meta: VideoMetadata = { title: null, channel: null, publishedAt: null, durationSeconds: null }

  const [oembed, page] = await Promise.allSettled([
    fetchWithRetry(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(videoUrl)}&format=json`,
      { cache: 'no-store' },
      { retries: 1, timeoutMs: 8000 }
    ).then(r => (r.ok ? r.json() : null)),
    fetchWithRetry(
      videoUrl,
      { cache: 'no-store', headers: { 'Accept-Language': 'en-US,en;q=0.9' } },
      { retries: 0, timeoutMs: 8000 }
    ).then(r => (r.ok ? r.text() : null)),
  ])

  if (oembed.status === 'fulfilled' && oembed.value) {
    meta.title = typeof oembed.value.title === 'string' ? oembed.value.title : null
    meta.channel = typeof oembed.value.author_name === 'string' ? oembed.value.author_name : null
  }
  if (page.status === 'fulfilled' && page.value) {
    const html = page.value
    const date =
      html.match(/itemprop="datePublished" content="([^"]+)"/)?.[1] ||
      html.match(/itemprop="uploadDate" content="([^"]+)"/)?.[1] ||
      html.match(/"publishDate":"([^"]+)"/)?.[1] ||
      html.match(/"uploadDate":"([^"]+)"/)?.[1]
    if (date && !Number.isNaN(Date.parse(date))) meta.publishedAt = new Date(date).toISOString()
    const seconds = html.match(/"lengthSeconds":"(\d+)"/)?.[1]
    if (seconds) meta.durationSeconds = Number(seconds)
    if (!meta.title) {
      const t = html.match(/<meta name="title" content="([^"]+)"/)?.[1]
      if (t) meta.title = decodeEntities(t)
    }
  }
  return meta
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}
