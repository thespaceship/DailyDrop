import type { NextRequest, NextResponse } from 'next/server'
import { fetchWithRetry } from './retry'
import { htmlToText } from './htmlText'

// SERVER-ONLY. Read-only Gmail access (gmail.readonly scope). Nothing here
// can send, change or delete email.

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me'

/** Access token from the cookie, refreshing it with the refresh token if needed. */
export async function gmailAccessToken(req: NextRequest): Promise<string | null> {
  const accessToken = req.cookies.get('gmail_access_token')?.value
  if (accessToken) return accessToken
  const refreshToken = req.cookies.get('gmail_refresh_token')?.value
  if (!refreshToken) return null

  const refreshRes = await fetchWithRetry('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  })
  const refreshData = await refreshRes.json().catch(() => ({}))
  return typeof refreshData.access_token === 'string' ? refreshData.access_token : null
}

/** Persist a (possibly refreshed) access token back to the cookie. */
export function withTokenCookie(response: NextResponse, accessToken: string): NextResponse {
  response.cookies.set('gmail_access_token', accessToken, {
    httpOnly: true,
    secure: true,
    maxAge: 3600,
    path: '/',
  })
  return response
}

export class GmailAuthError extends Error {}

export async function gmailGet<T>(accessToken: string, path: string): Promise<T> {
  const res = await fetchWithRetry(`${GMAIL}${path}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: 'no-store',
  })
  if (res.status === 401) throw new GmailAuthError('Gmail is not connected')
  if (!res.ok) throw new Error(`Gmail request failed (HTTP ${res.status})`)
  return res.json()
}

export interface GmailHeader {
  name: string
  value: string
}

export interface GmailPart {
  mimeType?: string
  filename?: string
  headers?: GmailHeader[]
  body?: { data?: string; size?: number; attachmentId?: string }
  parts?: GmailPart[]
}

export interface GmailMessage {
  id: string
  threadId?: string
  snippet?: string
  internalDate?: string
  labelIds?: string[]
  payload?: GmailPart
}

export function header(headers: GmailHeader[] | undefined, name: string): string {
  const lower = name.toLowerCase()
  return headers?.find(h => h.name.toLowerCase() === lower)?.value || ''
}

export function parseSender(from: string): { name: string; email: string } {
  const emailMatch = from.match(/<([^>]+)>/)
  const email = (emailMatch ? emailMatch[1] : from).trim().toLowerCase()
  const nameMatch = from.match(/^([^<]+)</)
  const name = nameMatch ? nameMatch[1].trim().replace(/"/g, '') : email
  return { name: name || email, email }
}

/**
 * Bulk / mailing-list mail carries List-Unsubscribe or List-Id headers (and
 * often "Precedence: bulk"). Personal email essentially never does, so this
 * is how newsletters are pre-selected without reading anyone's message body.
 */
export function isNewsletterHeaders(headers: GmailHeader[] | undefined): boolean {
  if (header(headers, 'List-Unsubscribe') || header(headers, 'List-Id')) return true
  return /^(bulk|list)$/i.test(header(headers, 'Precedence').trim())
}

function decodeBase64Url(data: string): string {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
}

function collectParts(part: GmailPart | undefined, out: { html: string[]; plain: string[] }) {
  if (!part) return
  // Skip attachments — only the message body counts.
  if (part.filename) return
  const type = (part.mimeType || '').toLowerCase()
  if (type === 'text/html' && part.body?.data) out.html.push(decodeBase64Url(part.body.data))
  else if (type === 'text/plain' && part.body?.data) out.plain.push(decodeBase64Url(part.body.data))
  for (const child of part.parts || []) collectParts(child, out)
}

/**
 * The full readable text of an email. Walks every MIME part (multipart/
 * alternative, related, mixed, nested forwards). Prefers the HTML version
 * converted to text, since newsletters' plain-text parts are often a stub
 * ("view this email in your browser"); falls back to plain text when the
 * HTML is missing or much shorter.
 */
export function messageText(message: GmailMessage): string {
  const parts = { html: [] as string[], plain: [] as string[] }
  collectParts(message.payload, parts)
  const fromHtml = parts.html.map(htmlToText).join('\n\n').trim()
  const fromPlain = parts.plain.join('\n\n').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  if (!fromHtml) return fromPlain
  if (fromPlain.length > fromHtml.length * 1.5) return fromPlain
  return fromHtml
}
