'use client'

import { useEffect, useState } from 'react'
import {
  Youtube,
  Mail,
  X,
  AlertTriangle,
  Headphones,
  FileText,
  RefreshCw,
  Play,
  DollarSign,
  Newspaper,
  ListChecks,
} from 'lucide-react'
import AudioPlayer from './AudioPlayer'
import ScriptView from './ScriptView'
import { useWakeLock } from '@/lib/useWakeLock'
import { ttsCost, formatCost } from '@/lib/pricing'
import { SINGLE_PASS_MAX_CHARS } from '@/lib/constants'
import type {
  ArticleItem,
  EmailItem,
  SourceInfo,
  SourceReportItem,
  UserSettings,
  VideoItem,
} from '@/lib/types'

type Step =
  | 'idle'
  | 'briefing'
  | 'awaiting-audio-decision'
  | 'audio'
  | 'saving'
  | 'thesis'
  | 'done'
  | 'error'

const STEP_LABELS: Record<string, string> = {
  briefing: 'Reading sources and writing your briefing...',
  audio: 'Generating audio...',
  saving: 'Saving...',
  thesis: 'Updating investment thesis...',
}

// Only these steps represent a finished, stable result worth persisting —
// the busy in-between steps involve in-flight saves to Briefing History, and
// resuming those after a reload risks creating duplicate history entries.
const SETTLED_STEPS: Step[] = ['awaiting-audio-decision', 'done', 'error']

function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return ''
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}

function formatChars(n: number): string {
  // Roughly 970 characters per minute of speech.
  if (n >= 1000) return `${Math.round(n / 1000)}k characters`
  return `${n} characters`
}

/** One-line description of a saved source: "Title · Channel · Nov 20, 2026 · 31k characters". */
function sourceLine(source: SourceInfo): string {
  return [source.author, formatShortDate(source.publishedAt), formatChars(source.charCount)]
    .filter(Boolean)
    .join(' · ')
}

function todayLocalDateString() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

interface HomeTabProps {
  token: string
  settings: UserSettings
}

export default function HomeTab({ token, settings }: HomeTabProps) {
  const videosKey = `dailydrop_draft_videos_${token}`
  const articlesKey = `dailydrop_draft_articles_${token}`
  const urlInputKey = `dailydrop_draft_urlinput_${token}`
  const draftKey = `dailydrop_briefing_draft_${token}`

  const [videos, setVideos] = useState<VideoItem[]>([])
  const [urlInput, setUrlInput] = useState('')
  const [hydrated, setHydrated] = useState(false)
  const [emails, setEmails] = useState<EmailItem[]>([])
  const [selectedEmailIds, setSelectedEmailIds] = useState<Set<string>>(new Set())
  const [moreEmailsThanShown, setMoreEmailsThanShown] = useState(false)
  const [emailConnected, setEmailConnected] = useState(false)
  const [emailsLoading, setEmailsLoading] = useState(false)

  const [articles, setArticles] = useState<ArticleItem[]>([])
  const [articleInput, setArticleInput] = useState('')
  const [pasteFor, setPasteFor] = useState<string | null>(null)
  const [pasteText, setPasteText] = useState('')
  const [pasteSaving, setPasteSaving] = useState(false)

  // What actually went into today's briefing, and anything left out.
  const [sourceReport, setSourceReport] = useState<SourceReportItem[]>([])
  const [usedSourceIds, setUsedSourceIds] = useState<string[]>([])
  const [usedEmailSenders, setUsedEmailSenders] = useState<string[]>([])
  const [leftOut, setLeftOut] = useState<string[]>([])
  const [progressNote, setProgressNote] = useState('')

  const [step, setStep] = useState<Step>('idle')
  const [script, setScript] = useState('')
  const [summary, setSummary] = useState('')
  const [audioSrc, setAudioSrc] = useState<string | null>(null)
  // The public Storage URL for the audio (once uploaded), kept separate from
  // audioSrc — audioSrc briefly holds a large base64 data URI for instant
  // playback right after generation, which is too big to persist to
  // localStorage. Only this small URL is what we save for continuity.
  const [audioUrl, setAudioUrl] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState('')
  const [thesisNote, setThesisNote] = useState('')
  const [audioSaveWarning, setAudioSaveWarning] = useState('')
  const [showScript, setShowScript] = useState(false)

  const [textCost, setTextCost] = useState<number | null>(null)
  const [audioCost, setAudioCost] = useState<number | null>(null)
  const [thesisCost, setThesisCost] = useState<number | null>(null)
  const [watchlistCost, setWatchlistCost] = useState<number | null>(null)

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const gmailStatus = params.get('gmail')
    if (gmailStatus === 'connected') {
      fetchEmails()
      window.history.replaceState({}, '', window.location.pathname)
      return
    }
    if (gmailStatus === 'error') {
      setErrorMsg('Gmail connection failed. Please try again.')
      window.history.replaceState({}, '', window.location.pathname)
    }
    if (localStorage.getItem('gmail_connected') === 'true') {
      fetchEmails()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Restore any videos added before the tab was switched away from (or the
  // app was backgrounded and the browser reclaimed the page). Any video that
  // was still mid-fetch when that happened gets its transcript re-requested.
  useEffect(() => {
    try {
      const savedVideos = localStorage.getItem(videosKey)
      if (savedVideos) {
        const parsed = JSON.parse(savedVideos)
        if (Array.isArray(parsed)) {
          // Drafts saved before sources were stored server-side carried the
          // transcript itself and no saved source — re-fetch those.
          const restored: VideoItem[] = parsed.map((v: VideoItem & { transcript?: unknown }) => {
            const { transcript: _old, ...rest } = v
            void _old
            return rest.status === 'ready' && !rest.source ? { ...rest, status: 'loading' } : rest
          })
          setVideos(restored)
          restored.filter(v => v.status === 'loading').forEach(v => fetchTranscript(v.url))
        }
      }
      const savedArticles = localStorage.getItem(articlesKey)
      if (savedArticles) {
        const parsed = JSON.parse(savedArticles)
        if (Array.isArray(parsed)) {
          setArticles(parsed.map((a: ArticleItem) => (a.status === 'loading' ? { ...a, status: 'error', errorMsg: 'Interrupted — remove and add again' } : a)))
        }
      }
      const savedUrlInput = localStorage.getItem(urlInputKey)
      if (savedUrlInput) setUrlInput(savedUrlInput)
    } catch {
      // Corrupt draft — start fresh.
    }

    // Restore today's finished briefing (script/audio) so it stays on the
    // homepage across tab switches and reloads. Once it's from a previous
    // day, drop it — it already lives in Briefing History.
    try {
      const savedDraft = localStorage.getItem(draftKey)
      if (savedDraft) {
        const parsed = JSON.parse(savedDraft)
        if (parsed.date === todayLocalDateString()) {
          setStep(parsed.step ?? 'idle')
          setScript(parsed.script ?? '')
          setSummary(parsed.summary ?? '')
          setAudioUrl(parsed.audioUrl ?? null)
          setAudioSrc(parsed.audioUrl ?? null)
          setErrorMsg(parsed.errorMsg ?? '')
          setThesisNote(parsed.thesisNote ?? '')
          setAudioSaveWarning(parsed.audioSaveWarning ?? '')
          setTextCost(parsed.textCost ?? null)
          setAudioCost(parsed.audioCost ?? null)
          setThesisCost(parsed.thesisCost ?? null)
          setWatchlistCost(parsed.watchlistCost ?? null)
          setSourceReport(Array.isArray(parsed.sourceReport) ? parsed.sourceReport : [])
          setUsedSourceIds(Array.isArray(parsed.usedSourceIds) ? parsed.usedSourceIds : [])
          setUsedEmailSenders(Array.isArray(parsed.usedEmailSenders) ? parsed.usedEmailSenders : [])
          setLeftOut(Array.isArray(parsed.leftOut) ? parsed.leftOut : [])
        } else {
          localStorage.removeItem(draftKey)
        }
      }
    } catch {
      localStorage.removeItem(draftKey)
    }

    setHydrated(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!hydrated) return
    try {
      localStorage.setItem(videosKey, JSON.stringify(videos))
    } catch {
      // Storage full/unavailable — draft persistence is best-effort.
    }
  }, [videos, hydrated, videosKey])

  useEffect(() => {
    if (!hydrated) return
    try {
      localStorage.setItem(articlesKey, JSON.stringify(articles))
    } catch {
      // Storage full/unavailable — draft persistence is best-effort.
    }
  }, [articles, hydrated, articlesKey])

  useEffect(() => {
    if (!hydrated) return
    try {
      localStorage.setItem(urlInputKey, urlInput)
    } catch {
      // Storage full/unavailable — draft persistence is best-effort.
    }
  }, [urlInput, hydrated, urlInputKey])

  useEffect(() => {
    if (!hydrated) return
    if (!SETTLED_STEPS.includes(step) || (!script && !errorMsg)) return
    try {
      const bundle = {
        date: todayLocalDateString(),
        step,
        script,
        summary,
        audioUrl,
        errorMsg,
        thesisNote,
        audioSaveWarning,
        textCost,
        audioCost,
        thesisCost,
        watchlistCost,
        sourceReport,
        usedSourceIds,
        usedEmailSenders,
        leftOut,
      }
      localStorage.setItem(draftKey, JSON.stringify(bundle))
    } catch {
      // Storage full/unavailable — draft persistence is best-effort.
    }
  }, [
    hydrated,
    step,
    script,
    summary,
    audioUrl,
    errorMsg,
    thesisNote,
    audioSaveWarning,
    textCost,
    audioCost,
    thesisCost,
    watchlistCost,
    sourceReport,
    usedSourceIds,
    usedEmailSenders,
    leftOut,
    draftKey,
  ])

  // Re-check on every return to the app (not just reloads) so a briefing
  // left on screen through midnight clears off the homepage without the
  // user having to do anything.
  useEffect(() => {
    function clearIfStale() {
      if (document.visibilityState !== 'visible') return
      try {
        const saved = localStorage.getItem(draftKey)
        if (!saved) return
        const parsed = JSON.parse(saved)
        if (parsed.date !== todayLocalDateString()) {
          localStorage.removeItem(draftKey)
          setStep('idle')
          setScript('')
          setSummary('')
          setAudioSrc(null)
          setAudioUrl(null)
          setErrorMsg('')
          setThesisNote('')
          setAudioSaveWarning('')
          setTextCost(null)
          setAudioCost(null)
          setThesisCost(null)
          setWatchlistCost(null)
          setSourceReport([])
          setUsedSourceIds([])
          setUsedEmailSenders([])
          setLeftOut([])
        }
      } catch {
        localStorage.removeItem(draftKey)
      }
    }
    document.addEventListener('visibilitychange', clearIfStale)
    return () => document.removeEventListener('visibilitychange', clearIfStale)
  }, [draftKey])

  async function fetchEmails() {
    setEmailsLoading(true)
    try {
      const res = await fetch('/api/emails')
      const data = await res.json()
      if (res.status === 401) {
        localStorage.removeItem('gmail_connected')
        setEmailConnected(false)
      } else if (res.ok) {
        const list: EmailItem[] = data.emails || []
        setEmails(list)
        // Newsletters (mailing-list mail) start ticked; personal email doesn't.
        setSelectedEmailIds(new Set(list.filter(e => e.isNewsletter).map(e => e.id)))
        setMoreEmailsThanShown(Boolean(data.moreThanMax))
        setEmailConnected(true)
        localStorage.setItem('gmail_connected', 'true')
      }
    } catch {
      localStorage.removeItem('gmail_connected')
      setEmailConnected(false)
    }
    setEmailsLoading(false)
  }

  function connectGmail() {
    window.location.href = `/api/auth?return=${encodeURIComponent(token)}`
  }

  async function fetchTranscript(url: string) {
    try {
      const res = await fetch('/api/transcript', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-drop-token': token },
        body: JSON.stringify({ url }),
      })
      const data = await res.json()
      const ok = Boolean(data.sourceId)
      setVideos(prev =>
        prev.map(v =>
          v.url === url
            ? {
                url: v.url,
                status: ok ? 'ready' : 'error',
                errorMsg: ok ? undefined : data.error || 'No transcript',
                alreadyUsed: Boolean(data.alreadyUsed),
                lastUsedAt: data.lastUsedAt || null,
                source: ok ? (data as SourceInfo) : undefined,
              }
            : v
        )
      )
    } catch {
      setVideos(prev =>
        prev.map(v =>
          v.url === url ? { ...v, status: 'error', errorMsg: 'Could not fetch transcript' } : v
        )
      )
    }
  }

  async function addVideo() {
    const url = urlInput.trim()
    if (!url || videos.some(v => v.url === url)) return
    setUrlInput('')
    setVideos(prev => [...prev, { url, status: 'loading' }])
    await fetchTranscript(url)
  }

  async function submitArticle(url: string, pastedText?: string) {
    const res = await fetch('/api/articles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-drop-token': token },
      body: JSON.stringify({ url, pastedText }),
    })
    const data = await res.json().catch(() => ({}))
    const ok = Boolean(data.sourceId)
    setArticles(prev =>
      prev.map(a =>
        a.url === url
          ? {
              url,
              status: ok ? 'ready' : data.needsPaste ? 'needs-paste' : 'error',
              errorMsg: ok ? undefined : data.error || 'Could not read this article',
              title: data.title ?? a.title ?? null,
              source: ok ? (data as SourceInfo) : undefined,
            }
          : a
      )
    )
    return ok
  }

  async function addArticle() {
    const url = articleInput.trim()
    if (!url || articles.some(a => a.url === url)) return
    setArticleInput('')
    setArticles(prev => [...prev, { url, status: 'loading' }])
    try {
      await submitArticle(url)
    } catch {
      setArticles(prev =>
        prev.map(a => (a.url === url ? { ...a, status: 'needs-paste', errorMsg: 'Could not read this article. Paste the text instead.' } : a))
      )
    }
  }

  async function savePastedArticle() {
    if (!pasteFor || pasteText.trim().length < 200) return
    setPasteSaving(true)
    try {
      const ok = await submitArticle(pasteFor, pasteText.trim())
      if (ok) {
        setPasteFor(null)
        setPasteText('')
      }
    } catch {
      // Row keeps showing its error.
    }
    setPasteSaving(false)
  }

  function removeArticle(url: string) {
    setArticles(prev => prev.filter(a => a.url !== url))
    if (pasteFor === url) {
      setPasteFor(null)
      setPasteText('')
    }
  }

  function toggleEmail(id: string) {
    setSelectedEmailIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function removeVideo(url: string) {
    setVideos(prev => prev.filter(v => v.url !== url))
  }

  async function generate() {
    setStep('briefing')
    setScript('')
    setSummary('')
    setAudioSrc(null)
    setAudioUrl(null)
    setErrorMsg('')
    setThesisNote('')
    setAudioSaveWarning('')
    setShowScript(false)
    setTextCost(null)
    setAudioCost(null)
    setThesisCost(null)
    setWatchlistCost(null)
    setSourceReport([])
    setUsedSourceIds([])
    setUsedEmailSenders([])
    setLeftOut([])
    setProgressNote('')

    try {
      const notes: string[] = []

      // 1. Download the full text of the ticked newsletters (only those).
      const emailSources: SourceInfo[] = []
      const includedSenders: string[] = []
      const chosenEmails = emails.filter(e => selectedEmailIds.has(e.id))
      if (chosenEmails.length > 0) {
        setProgressNote(`Reading ${chosenEmails.length} newsletter${chosenEmails.length === 1 ? '' : 's'} in full...`)
        const res = await fetch('/api/emails/fetch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-drop-token': token },
          body: JSON.stringify({ ids: chosenEmails.map(e => e.id) }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(data.error || 'Could not read the newsletters')
        for (const item of data.sources || []) {
          const email = chosenEmails.find(e => e.id === item.emailId)
          const label = email ? `${email.sender} — ${email.subject}` : 'A newsletter'
          if (item.error) notes.push(`${label}: left out — ${item.error}`)
          else if (item.status === 'failed') notes.push(`${label}: left out — ${item.statusNote || 'no readable text'}`)
          else {
            emailSources.push(item as SourceInfo)
            if (email) includedSenders.push(email.sender)
          }
        }
      }

      // 2. Everything with readable saved text goes in, in full.
      const videoSources = videos.filter(v => v.status === 'ready' && v.source).map(v => v.source as SourceInfo)
      const articleSources = articles.filter(a => a.status === 'ready' && a.source).map(a => a.source as SourceInfo)
      const allSources = [...videoSources, ...emailSources, ...articleSources]
      const missingVideos = videos
        .filter(v => v.status !== 'ready')
        .map(v => ({ url: v.url, reason: v.errorMsg || 'transcript not available' }))
      missingVideos.forEach(m => notes.push(`Video ${m.url}: left out — ${m.reason}`))
      articles
        .filter(a => a.status !== 'ready')
        .forEach(a => notes.push(`Article ${a.title || a.url}: left out — ${a.errorMsg || 'not readable'}`))

      if (allSources.length === 0) {
        throw new Error('None of today\'s sources have readable text yet, so there is nothing to brief on.')
      }

      // 3. Very heavy day: condense the largest sources into full-coverage
      // notes first, so everything fits in one request without cutting.
      const lengths = new Map(allSources.map(src => [src.sourceId, src.charCount]))
      let total = Array.from(lengths.values()).reduce((a, b) => a + b, 0)
      const bySize = [...allSources].sort((a, b) => b.charCount - a.charCount)
      for (const src of bySize) {
        if (total <= SINGLE_PASS_MAX_CHARS) break
        setProgressNote(`Today's material is very large — condensing "${src.title || 'a long source'}" into detailed notes first...`)
        const res = await fetch('/api/sources/notes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-drop-token': token },
          body: JSON.stringify({ sourceId: src.sourceId }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(data.error || 'Could not condense a long source')
        total = total - src.charCount + (data.notesChars || 0)
      }

      // 4. Generate the briefing script (with consolidation context server-side)
      setProgressNote('')
      const briefRes = await fetch('/api/briefing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-drop-token': token },
        body: JSON.stringify({
          sourceIds: allSources.map(src => src.sourceId),
          missingVideos,
          persona: settings.persona,
          hostName: settings.hostName,
          length: settings.length,
        }),
      })
      const briefData = await briefRes.json().catch(() => null)
      if (!briefData) throw new Error(`Script generation failed (HTTP ${briefRes.status}) — the request may have run out of time.`)
      if (!briefRes.ok) throw new Error(briefData.error || 'Script generation failed')

      setScript(briefData.script)
      setSummary(briefData.summary || '')
      setTextCost(typeof briefData.cost === 'number' ? briefData.cost : null)
      setSourceReport(Array.isArray(briefData.sourceReport) ? briefData.sourceReport : [])
      setUsedSourceIds(allSources.map(src => src.sourceId))
      setUsedEmailSenders(includedSenders)
      setLeftOut(notes)

      // Pause here — audio generation has a real, known-in-advance cost
      // (deterministic from character count), so the user decides whether
      // to spend it rather than it happening automatically.
      setStep('awaiting-audio-decision')
    } catch (err) {
      setProgressNote('')
      setErrorMsg(err instanceof Error ? err.message : 'Something went wrong')
      setStep('error')
    }
  }

  async function generateAudioAndFinish() {
    setStep('audio')
    try {
      const audioRes = await fetch('/api/audio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-drop-token': token },
        body: JSON.stringify({ script, voiceId: settings.voiceId }),
      })
      const audioData = await audioRes.json().catch(() => null)
      if (!audioData) {
        throw new Error(
          `Audio generation failed (server returned an unreadable response, HTTP ${audioRes.status}). The audio may still have been generated — try again.`
        )
      }
      if (!audioRes.ok) throw new Error(audioData.error || 'Audio generation failed')
      if (!audioData.audioUrl && !audioData.audio) {
        throw new Error("Audio was generated but couldn't be saved or returned. Check the Supabase Storage bucket policy and try again.")
      }

      setAudioSrc(audioData.audioUrl ?? `data:audio/mpeg;base64,${audioData.audio}`)
      setAudioCost(typeof audioData.cost === 'number' ? audioData.cost : null)
      if (audioData.audioUrl) {
        setAudioUrl(audioData.audioUrl)
      } else {
        setAudioSaveWarning(
          "Audio played, but couldn't be saved to Briefing History — it will only be available in this session. Check the Supabase Storage bucket policy."
        )
      }

      await finishGeneration(audioData.audioUrl ?? null)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Something went wrong')
      setStep('error')
    }
  }

  async function skipAudioAndFinish() {
    await finishGeneration(null)
  }

  /** Saves the briefing to history and updates the thesis. Audio is optional. */
  async function finishGeneration(audioUrl: string | null) {
    try {
      // Save to history. If audio was generated, it was already uploaded to
      // Supabase Storage server-side (inside /api/audio), so this doesn't
      // depend on the phone staying awake or the tab staying foregrounded.
      setStep('saving')
      const historyRes = await fetch('/api/history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-drop-token': token },
        body: JSON.stringify({
          script,
          summary,
          audioUrl,
          voiceStyle: settings.voiceId,
          length: settings.length,
          hostName: settings.hostName,
          videoUrls: videos.map(v => v.url),
          emailSenders: usedEmailSenders,
          sourceIds: usedSourceIds,
        }),
      })
      const historyData = await historyRes.json().catch(() => ({}))
      if (!historyRes.ok) throw new Error(historyData.error || 'Saving the briefing failed')
      const briefingId: string | undefined = historyData.id

      // Update the evolving investment thesis (non-fatal)
      setStep('thesis')
      try {
        const thesisRes = await fetch('/api/thesis', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-drop-token': token },
          body: JSON.stringify({ insights: summary || script, videoUrls: videos.map(v => v.url), briefingId }),
        })
        const thesisData = await thesisRes.json().catch(() => ({}))
        if (!thesisRes.ok) {
          setThesisNote(thesisData.error || 'Thesis update failed — the briefing itself was saved.')
        } else {
          if (typeof thesisData.cost === 'number') setThesisCost(thesisData.cost)
          if (thesisData.usedSources === false) {
            setThesisNote(
              'Thesis updated from the briefing summary only — the full sources could not be loaded for this step.'
            )
          }
        }
      } catch {
        setThesisNote('Thesis update failed — the briefing itself was saved.')
      }

      // Refresh the AI-curated watchlist from today's insights (non-fatal)
      try {
        const watchlistRes = await fetch('/api/watchlist/curated', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-drop-token': token },
          body: JSON.stringify({ insights: summary || script, videoUrls: videos.map(v => v.url), briefingId }),
        })
        const watchlistData = await watchlistRes.json().catch(() => ({}))
        if (watchlistRes.ok && typeof watchlistData.cost === 'number') {
          setWatchlistCost(watchlistData.cost)
        }
      } catch {
        // Non-fatal — the briefing, thesis, and history are already saved.
      }

      setStep('done')
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Something went wrong')
      setStep('error')
    }
  }

  const busy =
    step === 'briefing' ||
    step === 'awaiting-audio-decision' ||
    step === 'audio' ||
    step === 'saving' ||
    step === 'thesis'
  const canGenerate =
    (videos.some(v => v.status === 'ready') ||
      articles.some(a => a.status === 'ready') ||
      selectedEmailIds.size > 0) &&
    !busy &&
    !videos.some(v => v.status === 'loading') &&
    !articles.some(a => a.status === 'loading')

  // Plain warnings shown before generating, so nothing is a surprise.
  const preWarnings: string[] = [
    ...videos
      .filter(v => v.status === 'error')
      .map(v => `${v.url.replace(/^https?:\/\//, '')} has no transcript and will only be mentioned as missing.`),
    ...videos
      .filter(v => v.source?.status === 'not_english')
      .map(v => `"${v.source?.title || v.url}" has no English captions — Claude will read it in ${v.source?.language || 'another language'}.`),
    ...articles
      .filter(a => a.status === 'needs-paste' || a.status === 'error')
      .map(a => `Article "${a.title || a.url}" couldn't be read and will be left out unless you paste its text.`),
    ...articles
      .filter(a => a.source?.status === 'partial')
      .map(a => `Article "${a.source?.title || a.url}" was only partly readable — you can paste the full text.`),
  ]

  // Keep the screen awake for the entire generation pipeline, not just
  // playback — otherwise the phone can auto-lock mid-generation, which
  // interrupts in-flight requests and can wipe in-progress UI state.
  const wakeLockStatus = useWakeLock(busy)

  const estimatedAudioCost = script ? ttsCost(script) : 0

  return (
    <div className="stack-16 home-workspace">
      <div className="home-source-column">
        <section className="card">
        <div className="section-head">
          <span className="section-title">
            <Youtube size={15} />
            Videos
          </span>
          {videos.length > 0 && <span className="badge">{videos.length}</span>}
        </div>
        <div className="input-row">
          <input
            type="url"
            value={urlInput}
            onChange={e => setUrlInput(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && addVideo()}
            placeholder="Paste a YouTube URL"
          />
          <button className="btn btn-ghost btn-sm" onClick={addVideo}>
            Add
          </button>
        </div>
        {videos.map(v => (
          <div key={v.url} className="item-row">
            <div className="item-main">
              <div className="item-title">{v.source?.title || v.url.replace(/^https?:\/\//, '')}</div>
              {v.source && <div className="item-sub">{sourceLine(v.source)}</div>}
              <div className="status-row status-row-wrap" style={{ marginTop: 3 }}>
                {v.status === 'loading' && (
                  <>
                    <span className="dot dot-loading" /> Fetching full transcript (long videos can take a minute)
                  </>
                )}
                {v.status === 'ready' && v.source?.status === 'not_english' && (
                  <>
                    <span className="dot dot-warning" />
                    {v.source.statusNote || 'Not in English'}
                  </>
                )}
                {v.status === 'ready' && v.source?.status !== 'not_english' && !v.alreadyUsed && (
                  <>
                    <span className="dot dot-success" /> Full English transcript ready
                  </>
                )}
                {v.status === 'ready' && v.source?.status !== 'not_english' && v.alreadyUsed && (
                  <>
                    <span className="dot dot-warning" />
                    Already used
                    {v.lastUsedAt
                      ? ` in a briefing on ${new Date(v.lastUsedAt).toLocaleDateString('en-US', {
                          month: 'short',
                          day: 'numeric',
                        })}`
                      : ' in a previous briefing'}
                    {' — including it again won\'t add new weight to your thesis'}
                  </>
                )}
                {v.status === 'error' && (
                  <>
                    <span className="dot dot-danger" /> {v.errorMsg || 'No transcript'}
                  </>
                )}
              </div>
            </div>
            <button
              className="btn-icon btn-icon-danger"
              onClick={() => removeVideo(v.url)}
              aria-label="Remove video"
            >
              <X size={16} />
            </button>
          </div>
        ))}
        </section>

        <section className="card">
        <div className="section-head">
          <span className="section-title">
            <Mail size={15} />
            Newsletters
          </span>
          {emailConnected && (
            <span className="badge">
              {selectedEmailIds.size} of {emails.length} ticked
            </span>
          )}
        </div>
        {!emailConnected ? (
          <div className="stack-8">
            <p className="empty-text">
              Connect your inbox to pull today&apos;s newsletters automatically.
            </p>
            <button className="btn btn-ghost btn-block" onClick={connectGmail}>
              Connect Gmail
            </button>
          </div>
        ) : emailsLoading ? (
          <div className="status-row">
            <span className="dot dot-loading" /> Loading emails
          </div>
        ) : emails.length === 0 ? (
          <p className="empty-text">No emails yet today.</p>
        ) : (
          <>
            <p className="hint" style={{ marginBottom: 4 }}>
              Ticked emails are read in full, sent to Claude and saved privately. Mailing-list
              newsletters are ticked for you; personal emails aren&apos;t, and are never read unless
              you tick them.
            </p>
            {emails.map(e => (
              <label key={e.id} className={`item-row check-row${selectedEmailIds.has(e.id) ? '' : ' check-row-off'}`}>
                <input
                  type="checkbox"
                  checked={selectedEmailIds.has(e.id)}
                  onChange={() => toggleEmail(e.id)}
                  aria-label={`Include ${e.sender}: ${e.subject}`}
                />
                <div className="item-main">
                  <div className="item-title">{e.sender}</div>
                  <div className="item-sub">{e.subject}</div>
                </div>
                <span className={`badge${e.isNewsletter ? '' : ' badge-muted'}`}>
                  {e.isNewsletter ? 'Newsletter' : 'Personal?'}
                </span>
              </label>
            ))}
            {moreEmailsThanShown && (
              <div className="warning-box" style={{ marginTop: 8 }}>
                <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
                You have more emails today than the 50 shown here. The oldest ones beyond 50 are not listed.
              </div>
            )}
          </>
        )}
        </section>

        <section className="card">
          <div className="section-head">
            <span className="section-title">
              <Newspaper size={15} />
              Articles
            </span>
            {articles.length > 0 && <span className="badge">{articles.length}</span>}
          </div>
          <div className="input-row">
            <input
              type="url"
              value={articleInput}
              onChange={e => setArticleInput(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && addArticle()}
              placeholder="Paste a news article URL (optional)"
            />
            <button className="btn btn-ghost btn-sm" onClick={addArticle}>
              Add
            </button>
          </div>
          {articles.map(a => (
            <div key={a.url}>
              <div className="item-row">
                <div className="item-main">
                  <div className="item-title">{a.source?.title || a.title || a.url.replace(/^https?:\/\//, '')}</div>
                  {a.source && <div className="item-sub">{sourceLine(a.source)}</div>}
                  <div className="status-row status-row-wrap" style={{ marginTop: 3 }}>
                    {a.status === 'loading' && (
                      <>
                        <span className="dot dot-loading" /> Reading article
                      </>
                    )}
                    {a.status === 'ready' && a.source?.status === 'complete' && (
                      <>
                        <span className="dot dot-success" /> Full text ready
                        {a.source.statusNote ? ` — ${a.source.statusNote}` : ''}
                      </>
                    )}
                    {a.status === 'ready' && a.source && a.source.status !== 'complete' && (
                      <>
                        <span className="dot dot-warning" /> {a.source.statusNote || 'May be incomplete'}
                      </>
                    )}
                    {(a.status === 'needs-paste' || a.status === 'error') && (
                      <>
                        <span className="dot dot-danger" /> {a.errorMsg}
                      </>
                    )}
                  </div>
                  {a.status !== 'loading' && pasteFor !== a.url && (a.status !== 'ready' || a.source?.status !== 'complete') && (
                    <button
                      className="btn btn-ghost btn-sm"
                      style={{ marginTop: 6 }}
                      onClick={() => {
                        setPasteFor(a.url)
                        setPasteText('')
                      }}
                    >
                      Paste the article text instead
                    </button>
                  )}
                </div>
                <button
                  className="btn-icon btn-icon-danger"
                  onClick={() => removeArticle(a.url)}
                  aria-label="Remove article"
                >
                  <X size={16} />
                </button>
              </div>
              {pasteFor === a.url && (
                <div className="stack-8" style={{ marginTop: 8 }}>
                  <textarea
                    value={pasteText}
                    onChange={e => setPasteText(e.target.value)}
                    placeholder="Paste the full article text here"
                    rows={8}
                  />
                  <div className="input-row">
                    <button
                      className="btn btn-primary btn-sm"
                      onClick={savePastedArticle}
                      disabled={pasteSaving || pasteText.trim().length < 200}
                    >
                      {pasteSaving ? 'Saving...' : 'Use this text'}
                    </button>
                    <button className="btn btn-ghost btn-sm" onClick={() => setPasteFor(null)}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </section>

        {!busy && preWarnings.length > 0 && (
          <div className="warning-box">
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            <div>
              {preWarnings.map(w => (
                <div key={w}>{w}</div>
              ))}
            </div>
          </div>
        )}

        {busy && progressNote && <div className="notice-box">{progressNote}</div>}

        {busy && wakeLockStatus === 'unavailable' && (
          <div className="warning-box">
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            This device can&apos;t keep the screen from auto-locking during generation. Keep the
            screen on and this tab in view until it finishes — locking the screen may interrupt it.
          </div>
        )}

        {step !== 'awaiting-audio-decision' && (
          <button className="btn btn-primary btn-block" onClick={generate} disabled={!canGenerate}>
            {busy ? (
              <>
                <span className="spinner" /> {STEP_LABELS[step] || 'Working...'}
              </>
            ) : step === 'done' ? (
              <>
                <RefreshCw size={16} /> Regenerate
              </>
            ) : (
              <>
                <Play size={16} /> Generate today&apos;s briefing
              </>
            )}
          </button>
        )}
      </div>

      <div className="home-result-column">
        {step === 'idle' && !script && !audioSrc && (
          <section className="card desktop-result-empty" aria-label="Briefing result">
            <div className="desktop-result-empty-icon">
              <FileText size={20} />
            </div>
            <p className="section-title">Today&apos;s briefing will appear here</p>
            <p className="empty-text">
              Add at least one ready video, newsletter or article, then generate a dense research
              memo. The script, audio decision, progress, and completed briefing stay together in
              this workspace.
            </p>
          </section>
        )}

      {step === 'awaiting-audio-decision' && (
        <section className="card">
          <div className="section-head">
            <span className="section-title">
              <FileText size={15} />
              Script ready
            </span>
            {textCost !== null && (
              <span className="badge mono">
                <DollarSign size={11} style={{ marginRight: 1 }} />
                {formatCost(textCost)}
              </span>
            )}
          </div>
          <p className="hint" style={{ marginBottom: 14 }}>
            Generating audio will cost approximately{' '}
            <strong style={{ color: 'var(--text-primary)' }}>{formatCost(estimatedAudioCost)}</strong>{' '}
            based on today&apos;s script length. This is spent only if you choose to generate audio.
          </p>
          <div className="stack-8">
            <button className="btn btn-primary btn-block" onClick={generateAudioAndFinish}>
              <Headphones size={16} /> Generate audio — {formatCost(estimatedAudioCost)}
            </button>
            <button className="btn btn-ghost btn-block" onClick={skipAudioAndFinish}>
              Skip audio, keep text only
            </button>
          </div>
        </section>
      )}

      {step === 'error' && (
        <div className="error-box">
          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
          {errorMsg}
        </div>
      )}

      {step === 'done' && (
        <div className="notice-box">
          {thesisNote ? (
            thesisNote
          ) : (
            <>
              Thesis updated
              {thesisCost !== null && <> · cost {formatCost(thesisCost)}</>}
              {watchlistCost !== null && <> · watchlist {formatCost(watchlistCost)}</>}
            </>
          )}
        </div>
      )}

      {audioSrc && (
        <section className="card">
          <div className="section-head">
            <span className="section-title">
              <Headphones size={15} />
              Today&apos;s briefing
            </span>
            <span className="badge badge-accent">Ready</span>
          </div>
          <AudioPlayer
            src={audioSrc}
            downloadName={`dailydrop-${new Date().toISOString().slice(0, 10)}.mp3`}
            title={`DailyDrop — ${new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}`}
          />
          {audioCost !== null && (
            <p className="meta-line" style={{ marginTop: 10 }}>
              Audio cost: {formatCost(audioCost)}
            </p>
          )}
          {audioSaveWarning && (
            <div className="error-box" style={{ marginTop: 12 }}>
              <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
              {audioSaveWarning}
            </div>
          )}
        </section>
      )}

      {(sourceReport.length > 0 || leftOut.length > 0) && (
        <section className="card">
          <div className="section-head">
            <span className="section-title">
              <ListChecks size={15} />
              Sources used
            </span>
            <span className="badge">{sourceReport.length}</span>
          </div>
          {sourceReport.map(item => {
            const warn = item.status !== 'complete' || item.condensed
            return (
              <div key={item.sourceId} className="item-row">
                <div className="item-main">
                  <div className="item-title">{item.title || 'Untitled'}</div>
                  <div className="item-sub">
                    {[item.kind === 'youtube' ? 'Video' : item.kind === 'email' ? 'Newsletter' : 'Article', item.author, formatChars(item.charCount)]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                  <div className="status-row status-row-wrap" style={{ marginTop: 3 }}>
                    <span className={`dot ${warn ? 'dot-warning' : 'dot-success'}`} />
                    {item.condensed
                      ? 'Very long day — read through detailed notes covering the whole source'
                      : item.status === 'complete'
                        ? 'Read in full'
                        : item.statusNote || 'Read, with a caveat'}
                  </div>
                </div>
              </div>
            )
          })}
          {leftOut.length > 0 && (
            <div className="warning-box" style={{ marginTop: 10 }}>
              <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
              <div>
                <strong>Left out:</strong>
                {leftOut.map(w => (
                  <div key={w}>{w}</div>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {script && (
        <section className="card">
          <div className="section-head">
            <span className="section-title">
              <FileText size={15} />
              Script
            </span>
            <button className="btn btn-ghost btn-sm" onClick={() => setShowScript(s => !s)}>
              {showScript ? 'Hide' : 'Show'}
            </button>
          </div>
          {showScript && <ScriptView script={script} />}
        </section>
      )}
      </div>
    </div>
  )
}
