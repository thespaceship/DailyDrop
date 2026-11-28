import { NextRequest, NextResponse } from 'next/server'
import { callClaude } from '@/lib/claude'
import { sbTrySelect } from '@/lib/supabase'
import {
  BriefingLength,
  DEFAULT_PERSONA,
  LENGTH_MAX_TOKENS,
  LENGTH_TARGETS,
} from '@/lib/constants'
import { claudeCost } from '@/lib/pricing'
import { logApiUsage } from '@/lib/usageLog'
import { formatQuoteLine, getQuotes, type PriceQuote } from '@/lib/prices'
import { isValidOwnerToken, ownerFromRequest } from '@/lib/owner'
import { cleanSourceIds, loadOwnedSources, type SourceRow } from '@/lib/sources'
import { SINGLE_PASS_MAX_CHARS, SOURCE_SAFETY_SYSTEM, formatSource, planSources } from '@/lib/sourcePrompt'

export const maxDuration = 300

const SUMMARY_DELIMITER = '===SUMMARY==='

/** A video the user added whose transcript couldn't be fetched. */
interface MissingVideo {
  url: string
  reason: string
}

interface BriefingSummaryRow {
  created_at: string
  summary: string | null
}

interface ThesisRow {
  content: string
}

interface LibraryRow {
  title: string
  summary: string | null
}

interface TickerRow {
  ticker: string
}

export async function POST(req: NextRequest) {
  try {
    const owner = ownerFromRequest(req)
    if (!owner || !(await isValidOwnerToken(owner))) {
      return NextResponse.json({ error: 'Invalid access token' }, { status: 401 })
    }

    const body = await req.json()
    const sourceIds = cleanSourceIds(body.sourceIds)
    const missingVideos: MissingVideo[] = Array.isArray(body.missingVideos)
      ? body.missingVideos
          .filter((m: unknown): m is MissingVideo => Boolean(m && typeof (m as MissingVideo).url === 'string'))
          .slice(0, 50)
          .map((m: MissingVideo) => ({ url: m.url.slice(0, 300), reason: String(m.reason || 'no transcript').slice(0, 300) }))
      : []
    const persona: string =
      typeof body.persona === 'string' && body.persona.trim() ? body.persona.trim() : DEFAULT_PERSONA
    const length: BriefingLength = ['short', 'medium', 'long'].includes(body.length)
      ? body.length
      : 'medium'
    const hostName: string = typeof body.hostName === 'string' ? body.hostName.trim() : ''

    // Sources are read in full from this account's saved sources — the
    // browser only sends their ids.
    const sources = await loadOwnedSources(owner, sourceIds)
    if (sources.length === 0) {
      return NextResponse.json(
        { error: 'Add at least one video, newsletter or article with readable text before generating' },
        { status: 400 }
      )
    }
    const plan = planSources(sources)
    if (!plan.fits) {
      return NextResponse.json(
        {
          error: `Today's material is too large for one briefing (${Math.round(plan.totalChars / 1000)}k characters, limit ${SINGLE_PASS_MAX_CHARS / 1000}k) and couldn't be condensed. Nothing was cut — please remove a source or two and try again.`,
          needsNotes: true,
        },
        { status: 413 }
      )
    }

    // Daily consolidation context, scoped to this account's own data —
    // each fetch degrades gracefully if unavailable.
    const ownerFilter = `owner=eq.${encodeURIComponent(owner)}&`
    const [recentBriefings, thesisRows, libraryRows, portfolioRows, watchlistRows, curatedRows] =
      await Promise.all([
        sbTrySelect<BriefingSummaryRow>(
          'briefings',
          `${ownerFilter}select=created_at,summary&order=created_at.desc&limit=3`
        ),
        sbTrySelect<ThesisRow>(
          'investment_thesis',
          `${ownerFilter}select=content&order=version.desc&limit=1`
        ),
        sbTrySelect<LibraryRow>(
          'knowledge_library',
          `${ownerFilter}select=title,summary&order=created_at.desc&limit=25`
        ),
        sbTrySelect<TickerRow>(
          'watchlist_items',
          `${ownerFilter}list_type=eq.portfolio&select=ticker`
        ),
        sbTrySelect<TickerRow>(
          'watchlist_items',
          `${ownerFilter}list_type=eq.watchlist&select=ticker`
        ),
        sbTrySelect<TickerRow>(
          'curated_watchlist',
          `${ownerFilter}dismissed=eq.false&select=ticker`
        ),
      ])

    // Live price context, best-effort — a market-data outage never blocks
    // briefing generation, it just means this section reads "unavailable".
    const quotes = await getQuotes([
      ...portfolioRows.map(r => r.ticker),
      ...watchlistRows.map(r => r.ticker),
      ...curatedRows.map(r => r.ticker),
    ])

    const marketData = [
      formatTickerGroup('Portfolio holdings', portfolioRows, quotes),
      formatTickerGroup('Watchlist', watchlistRows, quotes),
      formatTickerGroup('AI-curated watchlist', curatedRows, quotes),
    ]
      .filter(Boolean)
      .join('\n\n')

    const prompt = buildPrompt({
      persona,
      hostName,
      length,
      sources,
      condensed: plan.condensed,
      missingVideos,
      recentBriefings,
      thesis: thesisRows[0]?.content || '',
      library: libraryRows,
      marketData,
    })

    const { text, usage } = await callClaude(prompt, {
      system: SOURCE_SAFETY_SYSTEM,
      maxTokens: LENGTH_MAX_TOKENS[length],
      effort: 'medium',
    })
    const { script, summary } = parseResponse(text)

    const cost = claudeCost(usage)
    await logApiUsage(owner, 'briefing_script', 'anthropic', cost)

    // What actually went in, so the app can show it plainly.
    const sourceReport = sources.map(s => ({
      sourceId: s.id,
      kind: s.kind,
      title: s.title,
      author: s.author,
      status: s.status,
      statusNote: s.status_note,
      charCount: s.full_text?.length ?? 0,
      condensed: plan.condensed.has(s.id),
    }))

    return NextResponse.json({ script, summary, cost, sourceReport, inputTokens: usage.inputTokens })
  } catch (err) {
    console.error('Briefing error:', err)
    const message = err instanceof Error ? err.message : 'Failed to generate briefing'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

interface PromptInputs {
  persona: string
  hostName: string
  length: BriefingLength
  sources: SourceRow[]
  condensed: Set<string>
  missingVideos: MissingVideo[]
  recentBriefings: BriefingSummaryRow[]
  thesis: string
  library: LibraryRow[]
  marketData: string
}

function formatTickerGroup(label: string, rows: TickerRow[], quotes: Map<string, PriceQuote>): string {
  const lines = rows
    .map(r => quotes.get(r.ticker.toUpperCase()))
    .filter((q): q is PriceQuote => Boolean(q))
    .map(formatQuoteLine)
  return lines.length ? `${label}:\n${lines.join('\n')}` : ''
}

function buildPrompt(input: PromptInputs): string {
  const today = new Date().toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  })

  const previousContext = input.recentBriefings
    .filter(b => b.summary)
    .map(b => {
      const date = new Date(b.created_at).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
      })
      return `[${date}] ${b.summary}`
    })
    .join('\n\n')

  const librarySection = input.library
    .filter(d => d.summary)
    .map(d => `- ${d.title}: ${d.summary}`)
    .join('\n')

  let n = 0
  const section = (kind: SourceRow['kind']) =>
    input.sources
      .filter(s => s.kind === kind)
      .map(s => formatSource(s, ++n, input.condensed.has(s.id)))
      .join('\n\n')
  const videoBlocks = section('youtube')
  const missingVideoLines = input.missingVideos
    .map(m => `- ${m.url}: no transcript available (${m.reason}) — note briefly that it could not be analyzed.`)
    .join('\n')
  const videoSection = [videoBlocks, missingVideoLines].filter(Boolean).join('\n\n')
  const emailSection = section('email')
  const articleSection = section('article')

  const hostLine = input.hostName
    ? `You go by the name ${input.hostName}. Do not introduce yourself beyond that.`
    : 'Do not introduce yourself by name.'

  return `ROLE: ${input.persona}
${hostLine}

TODAY: ${today}
OUTPUT LENGTH: ${LENGTH_TARGETS[input.length]} words

CONTEXT FROM PREVIOUS DAYS:
${previousContext || 'None available — this may be the first briefing.'}

CURRENT INVESTMENT THESIS:
${input.thesis || 'No thesis established yet.'}

LIVE MARKET DATA (delayed up to 15 minutes; use to ground sentiment and recommendations in actual price action, not just narrative):
${input.marketData || 'No tracked tickers with live pricing available.'}

KNOWLEDGE BASE:
${librarySection || 'Empty.'}

TODAY'S INPUTS:
${videoSection ? `--- VIDEO TRANSCRIPTS (full) ---\n${videoSection}` : ''}
${emailSection ? `--- NEWSLETTERS (full text) ---\n${emailSection}` : ''}
${articleSection ? `--- NEWS ARTICLES (full text) ---\n${articleSection}` : ''}

INSTRUCTIONS:
Generate a financial briefing audio script with the following sections in order. Begin each section with its marker on its own line, exactly as shown (the markers are visual structure for the reader — everything else must read naturally aloud):

[MARKET SUMMARY]
2-3 sentences: what happened today that matters.

[VIDEO ANALYSIS]
For each video: the key insight in 2-3 sentences, naming who made the call (speaker or guest, and the channel). No recap — go straight to the implication for investors. Use the whole transcript, including points made late in the video. Skip this section entirely if there are no videos.

[NEWSLETTER INTELLIGENCE]
For each newsletter: the signal, not the story. Skip this section entirely if there are no newsletters.

[ARTICLE INTELLIGENCE]
For each news article: what it changes for investors, in 1-2 sentences. Skip this section entirely if there are no articles.

[INVESTMENT ANALYSIS]
Bullish themes with supporting evidence. Bearish risks with supporting evidence. Which sectors look attractive and unattractive.

[TIME HORIZON OUTLOOK]
One month: specific near-term catalysts and positioning. Six months: the medium-term thesis. Twelve months and beyond: long-term structural themes.

[RECOMMENDATIONS]
What is becoming attractive. What to monitor. Where conviction is reducing. What to consider exiting, if anything.

[CLOSING]
One sentence: the single most important thing to remember from today.

STYLE RULES:
- No pleasantries, no filler, no "stay tuned", no "great question", no "let's dive in"
- Every sentence must contain a specific insight or data point
- Write for audio — complete sentences, natural rhythm, no bullet points, no markdown
- Spell out numbers and abbreviations as they should be spoken (say "three point five percent", not "3.5%")
- Speak in the first person as the analyst persona
- Be direct: say "this is bullish for X", not "this could potentially be seen as positive"
- Reference and build on the previous days' context and current thesis where relevant — note where today's information confirms, strengthens, or challenges existing positions
- If you don't have enough information to fill a section, say so in one sentence and move on

After the script, output the line ${SUMMARY_DELIMITER} followed by a 120-180 word summary of today's key insights, positions, and conviction changes. This summary is used as context for future briefings — make it dense and specific.`
}

function parseResponse(raw: string): { script: string; summary: string } {
  const idx = raw.indexOf(SUMMARY_DELIMITER)
  if (idx === -1) {
    return { script: raw.trim(), summary: '' }
  }
  return {
    script: raw.slice(0, idx).trim(),
    summary: raw.slice(idx + SUMMARY_DELIMITER.length).trim(),
  }
}
