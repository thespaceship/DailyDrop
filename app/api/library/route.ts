import { NextRequest, NextResponse } from 'next/server'
import { getDocumentProxy, extractText } from 'unpdf'
import { callClaude, callClaudeWithPdf } from '@/lib/claude'
import { sbDelete, sbInsert, sbSelect } from '@/lib/supabase'
import { isValidOwnerToken, ownerFromRequest } from '@/lib/owner'
import { claudeCost } from '@/lib/pricing'
import { logApiUsage } from '@/lib/usageLog'
import { LIBRARY_PATH_PATTERN, libraryFileUrl } from '@/lib/storage'

export const maxDuration = 300

// How much of the document Claude actually reads to write the summary. Set just
// under Claude Sonnet 5.5's 1M-token context window (~4M characters) so that
// every realistic document — even a full annual report — is read in full, and
// only a pathological multi-thousand-page file gets trimmed to fit rather than
// failing the request outright. This is the safety ceiling, not a normal cap.
const MAX_SUMMARY_INPUT_CHARS = 2_000_000

// How much extracted text we keep in the `content` column. Nothing ever re-reads
// it (briefings use only the summary), so this cap just stops a very large
// document from bloating the row — it does NOT limit how much Claude reads above.
const MAX_STORED_CONTENT_CHARS = 100_000

const MAX_FILE_BYTES = 32 * 1024 * 1024 // 32MB

// Below this, local extraction likely just picked up stray vector text
// (headers, page numbers) from an otherwise scanned/image PDF — not enough
// to summarize from, so it's worth paying for Claude's native PDF reading
// instead of returning a near-empty summary.
const MIN_EXTRACTED_PDF_CHARS = 200

const SUMMARY_INSTRUCTIONS =
  'Summarize this document in roughly 200 words, focused on what matters for investment analysis: key facts, figures, positions, and conclusions. Output only the summary.'

interface LibraryRow {
  id: string
  created_at: string
  title: string
  summary: string | null
}

export async function GET(req: NextRequest) {
  try {
    const owner = ownerFromRequest(req)
    if (!owner) {
      return NextResponse.json({ error: 'Missing access token', documents: [] }, { status: 401 })
    }

    const documents = await sbSelect<LibraryRow>(
      'knowledge_library',
      `owner=eq.${encodeURIComponent(owner)}&select=id,created_at,title,summary&order=created_at.desc`
    )
    return NextResponse.json({ documents })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to fetch library'
    return NextResponse.json({ error: message, documents: [] }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  try {
    const owner = ownerFromRequest(req)
    if (!owner || !(await isValidOwnerToken(owner))) {
      return NextResponse.json({ error: 'Invalid access token' }, { status: 401 })
    }

    const body = await req.json()
    const title: string = typeof body.title === 'string' ? body.title.trim() : ''
    if (!title) {
      return NextResponse.json({ error: 'A title is required' }, { status: 400 })
    }

    let summary: string
    let usage: { inputTokens: number; outputTokens: number }
    let content: string

    if (typeof body.filePath === 'string' && body.filePath) {
      // File path (PDF): fetch the uploaded file from our own Storage bucket.
      // Only a path in the shape our upload-url route issues is accepted, and
      // the URL is built here — never fetched from a client-supplied URL.
      if (!LIBRARY_PATH_PATTERN.test(body.filePath)) {
        return NextResponse.json({ error: 'Invalid file reference' }, { status: 400 })
      }
      const fileRes = await fetch(libraryFileUrl(body.filePath))
      if (!fileRes.ok) {
        return NextResponse.json({ error: 'Could not read the uploaded file' }, { status: 400 })
      }

      const contentLength = Number(fileRes.headers.get('content-length') || 0)
      if (contentLength > MAX_FILE_BYTES) {
        return NextResponse.json({ error: 'File is too large (32MB limit)' }, { status: 400 })
      }

      const arrayBuffer = await fileRes.arrayBuffer()
      if (arrayBuffer.byteLength > MAX_FILE_BYTES) {
        return NextResponse.json({ error: 'File is too large (32MB limit)' }, { status: 400 })
      }

      // Try extracting the PDF's text locally first — Claude's native PDF
      // reading bills each page as an image on top of the text tokens, so
      // for a normal text PDF, sending the extracted text as plain text
      // instead is dramatically cheaper. Only fall back to native reading
      // when extraction comes back too short to summarize from, which is
      // what happens with scanned/image-only PDFs (no text layer to pull).
      let extractedText = ''
      try {
        // Give pdf.js its own copy — it takes ownership of ("detaches") the
        // buffer it's handed, which would leave nothing for the scanned-PDF
        // fallback below to send to Claude.
        const pdf = await getDocumentProxy(new Uint8Array(arrayBuffer.slice(0)))
        const { text } = await extractText(pdf, { mergePages: true })
        extractedText = text.trim()
      } catch {
        // Malformed or unreadable PDF for pdf.js — fall back below.
      }

      if (extractedText.length >= MIN_EXTRACTED_PDF_CHARS) {
        // Summarize from the whole document (up to the safety ceiling), not just
        // its opening pages, so the summary reflects the entire file.
        const forSummary = extractedText.slice(0, MAX_SUMMARY_INPUT_CHARS)
        const result = await callClaude(
          `${SUMMARY_INSTRUCTIONS}\n\nTITLE: ${title}\n\nDOCUMENT:\n${forSummary}`,
          { maxTokens: 4000, effort: 'low' }
        )
        summary = result.text
        usage = result.usage
        content = extractedText.slice(0, MAX_STORED_CONTENT_CHARS)
      } else {
        const base64 = Buffer.from(arrayBuffer).toString('base64')
        const result = await callClaudeWithPdf(SUMMARY_INSTRUCTIONS, base64, { maxTokens: 4000, effort: 'low' })
        summary = result.text
        usage = result.usage
        content = `[Summary generated from uploaded file: ${body.fileName || 'document.pdf'}]`
      }
    } else if (typeof body.content === 'string' && body.content.trim().length >= 50) {
      // Text path (pasted text, or a .txt/.md file already read client-side)
      const fullText = body.content.trim()
      const forSummary = fullText.slice(0, MAX_SUMMARY_INPUT_CHARS)
      const result = await callClaude(
        `${SUMMARY_INSTRUCTIONS}\n\nTITLE: ${title}\n\nDOCUMENT:\n${forSummary}`,
        { maxTokens: 4000, effort: 'low' }
      )
      summary = result.text
      usage = result.usage
      content = fullText.slice(0, MAX_STORED_CONTENT_CHARS)
    } else {
      return NextResponse.json(
        { error: 'Provide document text (at least 50 characters) or upload a file' },
        { status: 400 }
      )
    }

    const inserted = await sbInsert<LibraryRow>('knowledge_library', {
      owner,
      title,
      content,
      summary: summary.trim(),
    })

    const cost = claudeCost(usage)
    await logApiUsage(owner, 'library_summary', 'anthropic', cost)

    return NextResponse.json({ document: inserted[0], cost })
  } catch (err) {
    console.error('Library add error:', err)
    const message = err instanceof Error ? err.message : 'Failed to add document'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const owner = ownerFromRequest(req)
    if (!owner) {
      return NextResponse.json({ error: 'Missing access token' }, { status: 401 })
    }

    const { id } = await req.json()
    if (!id) {
      return NextResponse.json({ error: 'No id provided' }, { status: 400 })
    }

    // Owner filter ensures one account can never delete another's documents.
    await sbDelete(
      'knowledge_library',
      `id=eq.${encodeURIComponent(id)}&owner=eq.${encodeURIComponent(owner)}`
    )
    return NextResponse.json({ success: true })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to delete document'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
