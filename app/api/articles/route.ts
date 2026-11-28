import { NextRequest, NextResponse } from 'next/server'
import { isValidOwnerToken, ownerFromRequest } from '@/lib/owner'
import { fetchArticle, normalizeArticleUrl } from '@/lib/articleSource'
import { UnsafeUrlError, checkUrlShape } from '@/lib/safeFetch'
import { findSource, looksEnglish, saveSource, toSummary } from '@/lib/sources'

export const maxDuration = 60

const MAX_PASTED_CHARS = 500_000

/**
 * Adds a news article to today's sources. Either reads it from the link
 * (safely — no private/internal addresses, no paywall workarounds), or saves
 * text the user pasted for that link.
 */
export async function POST(req: NextRequest) {
  try {
    const owner = ownerFromRequest(req)
    if (!owner || !(await isValidOwnerToken(owner))) {
      return NextResponse.json({ error: 'Invalid access token' }, { status: 401 })
    }
    const body = await req.json().catch(() => ({}))
    const rawUrl = typeof body.url === 'string' ? body.url.trim() : ''
    if (!rawUrl) return NextResponse.json({ error: 'No link provided' }, { status: 400 })

    let normalized: string
    try {
      checkUrlShape(rawUrl)
      normalized = normalizeArticleUrl(rawUrl)
    } catch (err) {
      const message = err instanceof UnsafeUrlError ? err.message : 'That is not a valid web address.'
      return NextResponse.json({ error: message }, { status: 400 })
    }

    const pasted = typeof body.pastedText === 'string' ? body.pastedText.trim() : ''
    if (pasted) {
      if (pasted.length < 200) {
        return NextResponse.json({ error: 'Please paste the whole article (at least a few paragraphs).' }, { status: 400 })
      }
      if (pasted.length > MAX_PASTED_CHARS) {
        return NextResponse.json({ error: 'That text is too long to paste here — add it to the Library instead.' }, { status: 400 })
      }
      const previous = await findSource(owner, 'article', normalized)
      const english = looksEnglish(pasted)
      const saved = await saveSource({
        owner,
        kind: 'article',
        external_id: normalized,
        url: normalized,
        title: (typeof body.title === 'string' && body.title.trim()) || previous?.title || null,
        author: previous?.author || new URL(normalized).hostname.replace(/^www\./, ''),
        published_at: previous?.published_at || null,
        language: english ? 'en' : null,
        full_text: pasted,
        status: english ? 'complete' : 'not_english',
        status_note: english ? 'Text pasted by you.' : 'Text pasted by you. It may not be in English.',
        metadata: { pasted: true },
      })
      return NextResponse.json({ ...toSummary(saved), url: normalized })
    }

    // Reuse an article this account already read in full.
    const existing = await findSource(owner, 'article', normalized)
    if (existing?.full_text && existing.status === 'complete') {
      return NextResponse.json({ ...toSummary(existing), url: normalized, reused: true })
    }

    let article
    try {
      article = await fetchArticle(normalized)
    } catch (err) {
      const message =
        err instanceof UnsafeUrlError
          ? err.message
          : `Couldn't open that page (${err instanceof Error ? err.message : 'unknown error'}). Paste the article text instead.`
      return NextResponse.json({ error: message, url: normalized, needsPaste: true })
    }

    if (article.status === 'failed') {
      return NextResponse.json({
        error: article.statusNote,
        url: normalized,
        title: article.title,
        needsPaste: true,
      })
    }

    const english = looksEnglish(article.text)
    const saved = await saveSource({
      owner,
      kind: 'article',
      external_id: normalized,
      url: article.finalUrl,
      title: article.title,
      author: article.site,
      published_at: article.publishedAt,
      language: english ? 'en' : null,
      full_text: article.text,
      status: article.status === 'partial' ? 'partial' : english ? 'complete' : 'not_english',
      status_note:
        article.status === 'partial'
          ? article.statusNote
          : english
            ? null
            : 'This article may not be in English.',
      metadata: {},
    })
    return NextResponse.json({ ...toSummary(saved), url: normalized })
  } catch (err) {
    console.error('Article error:', err)
    const message = err instanceof Error ? err.message : 'Failed to add the article'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
