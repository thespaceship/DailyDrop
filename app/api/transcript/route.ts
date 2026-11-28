import { NextRequest, NextResponse } from 'next/server'
import { extractVideoId } from '@/lib/youtube'
import { isValidOwnerToken, ownerFromRequest } from '@/lib/owner'
import { sbTrySelect } from '@/lib/supabase'
import { findSource, saveSource, toSummary } from '@/lib/sources'
import {
  fetchVideoMetadata,
  fetchYoutubeTranscript,
  TranscriptUnavailableError,
} from '@/lib/youtubeSource'

// Long videos can come back from Supadata as a background job we wait on.
export const maxDuration = 300

// How far back to look when checking whether a video has already been used
// in a previous briefing — a soft, informational check only.
const DUPLICATE_LOOKBACK = 40

interface BriefingSourcesRow {
  created_at: string
  video_urls: string[] | null
}

/**
 * Fetches a video's FULL transcript (English captions where they exist),
 * saves it to this account's sources, and returns a short description. The
 * transcript text itself stays on the server; the briefing reads it from the
 * database by source id. A transcript saved earlier is reused, not re-bought.
 */
export async function POST(req: NextRequest) {
  try {
    const owner = ownerFromRequest(req)
    if (!owner || !(await isValidOwnerToken(owner))) {
      return NextResponse.json({ error: 'Invalid access token' }, { status: 401 })
    }

    const { url } = await req.json()
    if (!url || typeof url !== 'string') {
      return NextResponse.json({ error: 'No URL provided' }, { status: 400 })
    }

    const videoId = extractVideoId(url)
    if (!videoId) {
      return NextResponse.json({ error: 'Could not parse YouTube URL' }, { status: 400 })
    }

    let alreadyUsed = false
    let lastUsedAt: string | null = null
    const recentBriefings = await sbTrySelect<BriefingSourcesRow>(
      'briefings',
      `owner=eq.${encodeURIComponent(owner)}&select=created_at,video_urls&order=created_at.desc&limit=${DUPLICATE_LOOKBACK}`
    )
    const match = recentBriefings.find(b => (b.video_urls || []).some(u => extractVideoId(u) === videoId))
    if (match) {
      alreadyUsed = true
      lastUsedAt = match.created_at
    }

    // Reuse a transcript this account already has — no second Supadata charge.
    const existing = await findSource(owner, 'youtube', videoId)
    if (existing && existing.full_text && existing.status !== 'failed') {
      return NextResponse.json({ ...toSummary(existing), videoId, alreadyUsed, lastUsedAt, reused: true })
    }

    let transcript
    try {
      transcript = await fetchYoutubeTranscript(videoId)
    } catch (err) {
      const message =
        err instanceof TranscriptUnavailableError
          ? err.message
          : `Couldn't fetch the transcript: ${err instanceof Error ? err.message : 'unknown error'}`
      return NextResponse.json({ error: message, videoId })
    }

    const meta = await fetchVideoMetadata(videoId)
    const isEnglish = transcript.language === 'en' || transcript.language?.startsWith('en-') === true
    const languageNote = isEnglish
      ? null
      : `No English captions exist for this video. The transcript is in "${transcript.language || 'unknown'}"` +
        (transcript.availableLanguages.length
          ? ` (available: ${transcript.availableLanguages.join(', ')}).`
          : '.') +
        ' Claude will read it in that language. Remove the video if you don\'t want that.'

    const saved = await saveSource({
      owner,
      kind: 'youtube',
      external_id: videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      title: meta.title,
      author: meta.channel,
      published_at: meta.publishedAt,
      language: transcript.language,
      full_text: transcript.text,
      status: isEnglish ? 'complete' : 'not_english',
      status_note: languageNote,
      metadata: {
        availableLanguages: transcript.availableLanguages,
        durationSeconds: meta.durationSeconds,
        transcriptMode: 'native',
      },
    })

    return NextResponse.json({ ...toSummary(saved), videoId, alreadyUsed, lastUsedAt, reused: false })
  } catch (err) {
    console.error('Transcript error:', err)
    const message = err instanceof Error ? err.message : 'Transcription failed'
    return NextResponse.json({ error: message })
  }
}
