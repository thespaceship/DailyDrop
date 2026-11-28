import { NextRequest, NextResponse } from 'next/server'
import {
  gmailAccessToken,
  gmailGet,
  GmailAuthError,
  header,
  isNewsletterHeaders,
  parseSender,
  withTokenCookie,
  type GmailMessage,
} from '@/lib/gmail'

export const dynamic = 'force-dynamic'
export const revalidate = 0

// Most newsletter readers get well under this per day; anything beyond it is
// reported to the user rather than silently dropped.
const MAX_EMAILS = 50

/**
 * Lists today's emails (since midnight Pacific) using headers only — sender,
 * subject, time, and whether it looks like a newsletter. No message bodies are
 * read, sent to Claude, or saved here. The user ticks which ones count, and
 * only those are downloaded in full (see /api/emails/fetch).
 */
export async function GET(req: NextRequest) {
  try {
    const accessToken = await gmailAccessToken(req)
    if (!accessToken) {
      return NextResponse.json({ error: 'Not connected', emails: [] }, { status: 401 })
    }

    // Same time window as before this change (kept deliberately). Note: on
    // Vercel's UTC servers this works out to 4pm Pacific the previous day
    // (5pm in summer), not midnight — so last evening's newsletters count too.
    const now = new Date()
    const pacificString = now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' })
    const pacificMidnight = new Date(pacificString)
    pacificMidnight.setHours(0, 0, 0, 0)
    const after = Math.floor(pacificMidnight.getTime() / 1000)

    const query = encodeURIComponent(`after:${after} -in:sent -in:chats -in:drafts`)
    const ids: string[] = []
    let pageToken = ''
    let moreThanMax = false
    do {
      const page = await gmailGet<{ messages?: { id: string }[]; nextPageToken?: string }>(
        accessToken,
        `/messages?q=${query}&maxResults=${MAX_EMAILS}${pageToken ? `&pageToken=${pageToken}` : ''}`
      )
      for (const m of page.messages || []) ids.push(m.id)
      pageToken = page.nextPageToken || ''
      if (ids.length >= MAX_EMAILS) {
        moreThanMax = ids.length > MAX_EMAILS || Boolean(pageToken)
        break
      }
    } while (pageToken)

    const emails = await Promise.all(
      ids.slice(0, MAX_EMAILS).map(async id => {
        const detail = await gmailGet<GmailMessage>(
          accessToken,
          `/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=List-Unsubscribe&metadataHeaders=List-Id&metadataHeaders=Precedence`
        )
        const headers = detail.payload?.headers
        const { name, email } = parseSender(header(headers, 'From'))
        const date = header(headers, 'Date')
        const time = date
          ? new Date(date).toLocaleTimeString('en-US', {
              hour: '2-digit',
              minute: '2-digit',
              timeZone: 'America/Los_Angeles',
            })
          : ''
        return {
          id,
          sender: name,
          senderEmail: email,
          subject: header(headers, 'Subject'),
          time,
          isNewsletter: isNewsletterHeaders(headers),
        }
      })
    )

    return withTokenCookie(NextResponse.json({ emails, moreThanMax }), accessToken)
  } catch (err) {
    if (err instanceof GmailAuthError) {
      return NextResponse.json({ error: 'Not connected', emails: [] }, { status: 401 })
    }
    console.error('Emails error:', err)
    const message = err instanceof Error ? err.message : 'Failed to fetch emails'
    return NextResponse.json({ error: message, emails: [] }, { status: 500 })
  }
}
