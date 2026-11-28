import { NextRequest, NextResponse } from 'next/server'
import { isValidOwnerToken, ownerFromRequest } from '@/lib/owner'
import {
  gmailAccessToken,
  gmailGet,
  GmailAuthError,
  header,
  messageText,
  parseSender,
  withTokenCookie,
  type GmailMessage,
} from '@/lib/gmail'
import { findSource, looksEnglish, saveSource, toSummary, type SourceSummary } from '@/lib/sources'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

const MAX_IDS = 50
const CONCURRENCY = 5
const GMAIL_ID_PATTERN = /^[A-Za-z0-9]{6,40}$/

/**
 * Downloads the FULL text of the emails the user ticked as newsletters and
 * saves each one to this account's (locked) sources. Only the ids sent here
 * are ever read in full.
 */
export async function POST(req: NextRequest) {
  try {
    const owner = ownerFromRequest(req)
    if (!owner || !(await isValidOwnerToken(owner))) {
      return NextResponse.json({ error: 'Invalid access token' }, { status: 401 })
    }
    const body = await req.json().catch(() => ({}))
    const ids: string[] = Array.isArray(body.ids)
      ? Array.from(new Set(body.ids.filter((v: unknown) => typeof v === 'string' && GMAIL_ID_PATTERN.test(v))))
      : []
    if (ids.length === 0) return NextResponse.json({ sources: [] })
    if (ids.length > MAX_IDS) {
      return NextResponse.json({ error: `Select at most ${MAX_IDS} newsletters` }, { status: 400 })
    }

    const accessToken = await gmailAccessToken(req)
    if (!accessToken) {
      return NextResponse.json({ error: 'Gmail is not connected' }, { status: 401 })
    }

    const results: (SourceSummary & { emailId: string } | { emailId: string; error: string })[] = []
    for (let i = 0; i < ids.length; i += CONCURRENCY) {
      const batch = ids.slice(i, i + CONCURRENCY)
      results.push(
        ...(await Promise.all(
          batch.map(async id => {
            try {
              const existing = await findSource(owner, 'email', id)
              if (existing?.full_text) return { ...toSummary(existing), emailId: id }

              const message = await gmailGet<GmailMessage>(accessToken, `/messages/${id}?format=full`)
              const headers = message.payload?.headers
              const { name, email } = parseSender(header(headers, 'From'))
              const text = messageText(message)
              const date = header(headers, 'Date')
              const publishedAt =
                date && !Number.isNaN(Date.parse(date))
                  ? new Date(date).toISOString()
                  : message.internalDate
                    ? new Date(Number(message.internalDate)).toISOString()
                    : null

              const empty = text.length < 50
              const english = looksEnglish(text)
              const saved = await saveSource({
                owner,
                kind: 'email',
                external_id: id,
                url: `https://mail.google.com/mail/u/0/#all/${id}`,
                title: header(headers, 'Subject') || null,
                author: name,
                published_at: publishedAt,
                language: empty ? null : english ? 'en' : null,
                full_text: text,
                status: empty ? 'failed' : english ? 'complete' : 'not_english',
                status_note: empty
                  ? 'No readable text was found in this email (it may be image-only).'
                  : english
                    ? null
                    : 'This newsletter may not be in English.',
                metadata: { senderEmail: email },
              })
              return { ...toSummary(saved), emailId: id }
            } catch (err) {
              if (err instanceof GmailAuthError) throw err
              return { emailId: id, error: err instanceof Error ? err.message : 'Could not read this email' }
            }
          })
        ))
      )
    }

    return withTokenCookie(NextResponse.json({ sources: results }), accessToken)
  } catch (err) {
    if (err instanceof GmailAuthError) {
      return NextResponse.json({ error: 'Gmail is not connected' }, { status: 401 })
    }
    console.error('Email fetch error:', err)
    const message = err instanceof Error ? err.message : 'Failed to read newsletters'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
