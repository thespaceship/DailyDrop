import { NextRequest, NextResponse } from 'next/server'
import { callClaude } from '@/lib/claude'
import { isValidOwnerToken, ownerFromRequest } from '@/lib/owner'
import { claudeCost } from '@/lib/pricing'
import { logApiUsage } from '@/lib/usageLog'
import { sbUpdate } from '@/lib/supabase'
import { cleanSourceIds, loadOwnedSources } from '@/lib/sources'
import { NOTES_CHUNK_CHARS, NOTES_INSTRUCTIONS, SOURCE_SAFETY_SYSTEM, formatSource } from '@/lib/sourcePrompt'

export const maxDuration = 300

/**
 * Only used on unusually heavy days: condenses one very long source into
 * detailed notes that cover ALL of its text, so the day's briefing fits in
 * one request without cutting anything off. A source longer than one part is
 * split into consecutive parts, each read in full, in parallel.
 */
export async function POST(req: NextRequest) {
  try {
    const owner = ownerFromRequest(req)
    if (!owner || !(await isValidOwnerToken(owner))) {
      return NextResponse.json({ error: 'Invalid access token' }, { status: 401 })
    }
    const body = await req.json().catch(() => ({}))
    const [sourceId] = cleanSourceIds([body.sourceId])
    if (!sourceId) return NextResponse.json({ error: 'No source provided' }, { status: 400 })

    const [source] = await loadOwnedSources(owner, [sourceId])
    if (!source?.full_text) return NextResponse.json({ error: 'Source not found' }, { status: 404 })
    if (source.notes) return NextResponse.json({ sourceId, notesChars: source.notes.length, cost: 0 })

    const text = source.full_text
    const parts: string[] = []
    for (let i = 0; i < text.length; i += NOTES_CHUNK_CHARS) parts.push(text.slice(i, i + NOTES_CHUNK_CHARS))

    const results = await Promise.all(
      parts.map((part, i) => {
        const partLabel = parts.length > 1 ? `\n\n(This is part ${i + 1} of ${parts.length} of the source, in order.)` : ''
        const prompt = `${formatSource({ ...source, full_text: part, notes: null }, 1, false)}${partLabel}\n\n${NOTES_INSTRUCTIONS}`
        return callClaude(prompt, { system: SOURCE_SAFETY_SYSTEM, maxTokens: 24000, effort: 'low' })
      })
    )

    const notes = results
      .map((r, i) => (parts.length > 1 ? `[Part ${i + 1} of ${parts.length}]\n${r.text.trim()}` : r.text.trim()))
      .join('\n\n')
    await sbUpdate('sources', `id=eq.${source.id}&owner=eq.${encodeURIComponent(owner)}`, { notes })

    const cost = results.reduce((sum, r) => sum + claudeCost(r.usage), 0)
    await logApiUsage(owner, 'source_notes', 'anthropic', cost)
    return NextResponse.json({ sourceId, notesChars: notes.length, cost })
  } catch (err) {
    console.error('Source notes error:', err)
    const message = err instanceof Error ? err.message : 'Failed to condense the source'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
