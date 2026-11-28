import { Readability } from '@mozilla/readability'
import { parseHTML } from 'linkedom'
import { htmlToText } from './htmlText'
import { safeFetchText } from './safeFetch'

// SERVER-ONLY. Reads a news article's main text. It does not try to get
// around paywalls or blocks — if the page won't give us the article, we say
// so and the user can paste the text themselves.

const PAYWALL_MARKERS = [
  /subscribe to (continue|read|keep reading)/i,
  /already (a )?subscriber/i,
  /this (article|content) is (for|available to) (subscribers|members)/i,
  /to continue reading/i,
  /sign in to (continue|read)/i,
  /create a free account to (continue|read)/i,
  /you('ve| have) reached your (free )?(article )?limit/i,
]

// Articles shorter than this are usually a teaser, cookie wall or error page.
const MIN_FULL_ARTICLE_CHARS = 1500

export interface ArticleResult {
  finalUrl: string
  title: string | null
  site: string | null
  publishedAt: string | null
  text: string
  status: 'complete' | 'partial' | 'failed'
  statusNote: string | null
}

/** Strip tracking parameters and fragments so the same article is recognized twice. */
export function normalizeArticleUrl(raw: string): string {
  const url = new URL(raw.trim())
  url.hash = ''
  for (const key of Array.from(url.searchParams.keys())) {
    if (/^(utm_|fbclid|gclid|mc_|ref$|cmpid|smid|guccounter)/i.test(key)) url.searchParams.delete(key)
  }
  return url.toString()
}

function meta(doc: Document, selectors: string[]): string | null {
  for (const sel of selectors) {
    const el = doc.querySelector(sel)
    const value = el?.getAttribute('content') || el?.getAttribute('datetime') || null
    if (value && value.trim()) return value.trim()
  }
  return null
}

function jsonLdDate(doc: Document): string | null {
  for (const script of Array.from(doc.querySelectorAll('script[type="application/ld+json"]'))) {
    const match = (script.textContent || '').match(/"datePublished"\s*:\s*"([^"]+)"/)
    if (match) return match[1]
  }
  return null
}

function toIso(value: string | null): string | null {
  if (!value || Number.isNaN(Date.parse(value))) return null
  return new Date(value).toISOString()
}

export async function fetchArticle(rawUrl: string): Promise<ArticleResult> {
  const res = await safeFetchText(rawUrl)
  const host = new URL(res.finalUrl).hostname.replace(/^www\./, '')

  if (res.status === 401 || res.status === 402 || res.status === 403) {
    return failed(res.finalUrl, host, `The site refused to show this page (HTTP ${res.status}) — it may be paywalled or blocking automated readers. Paste the article text instead.`)
  }
  if (res.status >= 400) {
    return failed(res.finalUrl, host, `The site returned an error (HTTP ${res.status}). Paste the article text instead.`)
  }

  if (/text\/plain/i.test(res.contentType)) {
    const text = res.body.trim()
    return finish(res.finalUrl, null, host, null, text)
  }
  if (!/html|xml/i.test(res.contentType)) {
    return failed(res.finalUrl, host, `This link isn't a web page (${res.contentType || 'unknown type'}). Paste the text instead.`)
  }

  const { document } = parseHTML(res.body)
  const doc = document as unknown as Document

  const site = meta(doc, ['meta[property="og:site_name"]', 'meta[name="application-name"]']) || host
  const publishedAt = toIso(
    meta(doc, [
      'meta[property="article:published_time"]',
      'meta[name="article:published_time"]',
      'meta[itemprop="datePublished"]',
      'meta[name="pubdate"]',
      'meta[name="publish-date"]',
      'meta[name="date"]',
      'time[datetime]',
    ]) || jsonLdDate(doc)
  )
  const metaTitle = meta(doc, ['meta[property="og:title"]', 'meta[name="twitter:title"]'])

  let title: string | null = metaTitle
  let text = ''
  try {
    const article = new Readability(doc).parse()
    if (article) {
      title = metaTitle || article.title || null
      text = article.content ? htmlToText(article.content) : (article.textContent || '').trim()
    }
  } catch {
    // Readability couldn't make sense of the page — handled below.
  }
  if (!title) title = doc.querySelector('title')?.textContent?.trim() || null

  return finish(res.finalUrl, title, site, publishedAt, text)
}

function finish(
  finalUrl: string,
  title: string | null,
  site: string | null,
  publishedAt: string | null,
  text: string
): ArticleResult {
  const clean = text.trim()
  if (clean.length < 200) {
    return {
      finalUrl, title, site, publishedAt, text: clean,
      status: 'failed',
      statusNote: 'Almost no article text could be read from this page (it may be paywalled, blocked, or built with scripts). Paste the article text instead.',
    }
  }
  const paywalled = PAYWALL_MARKERS.some(p => p.test(clean.slice(-3000)))
  if (paywalled || clean.length < MIN_FULL_ARTICLE_CHARS) {
    return {
      finalUrl, title, site, publishedAt, text: clean,
      status: 'partial',
      statusNote: paywalled
        ? 'Only part of this article could be read — it looks paywalled. You can paste the full text instead.'
        : 'This article came back unusually short, so it may be incomplete. You can paste the full text instead.',
    }
  }
  return { finalUrl, title, site, publishedAt, text: clean, status: 'complete', statusNote: null }
}

function failed(finalUrl: string, site: string, note: string): ArticleResult {
  return { finalUrl, title: null, site, publishedAt: null, text: '', status: 'failed', statusNote: note }
}
