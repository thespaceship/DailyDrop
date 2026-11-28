import { sbInsert, sbSelect, sbTrySelect, sbUpsert } from './supabase'

// SERVER-ONLY. Every source (video transcript, newsletter, article) that goes
// into a briefing is saved here in full, scoped to the account that added it.
// These tables are locked (row-level security, no public access) and are only
// reachable with the server's private key.

export type SourceKind = 'youtube' | 'email' | 'article'
export type SourceStatus = 'complete' | 'partial' | 'failed' | 'not_english'

export interface SourceRow {
  id: string
  owner: string
  kind: SourceKind
  external_id: string
  url: string | null
  title: string | null
  author: string | null
  published_at: string | null
  language: string | null
  full_text: string | null
  char_count: number | null
  notes: string | null
  status: SourceStatus
  status_note: string | null
  metadata: Record<string, unknown>
  fetched_at: string
}

/** What the browser is told about a source — never the full text. */
export interface SourceSummary {
  sourceId: string
  kind: SourceKind
  title: string | null
  author: string | null
  publishedAt: string | null
  language: string | null
  charCount: number
  status: SourceStatus
  statusNote: string | null
  hasNotes: boolean
}

export function toSummary(row: SourceRow): SourceSummary {
  return {
    sourceId: row.id,
    kind: row.kind,
    title: row.title,
    author: row.author,
    publishedAt: row.published_at,
    language: row.language,
    charCount: row.char_count ?? row.full_text?.length ?? 0,
    status: row.status,
    statusNote: row.status_note,
    hasNotes: Boolean(row.notes),
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function cleanSourceIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return Array.from(new Set(value.filter((v): v is string => typeof v === 'string' && UUID_PATTERN.test(v))))
}

export async function findSource(
  owner: string,
  kind: SourceKind,
  externalId: string
): Promise<SourceRow | null> {
  const rows = await sbTrySelect<SourceRow>(
    'sources',
    `owner=eq.${encodeURIComponent(owner)}&kind=eq.${kind}&external_id=eq.${encodeURIComponent(externalId)}&limit=1`
  )
  return rows[0] ?? null
}

export type NewSource = Omit<SourceRow, 'id' | 'fetched_at' | 'notes' | 'char_count' | 'metadata'> & {
  metadata?: Record<string, unknown>
}

/** Insert or refresh a source (one row per account + kind + external id). */
export async function saveSource(source: NewSource): Promise<SourceRow> {
  const rows = await sbUpsert<SourceRow>(
    'sources',
    {
      ...source,
      metadata: source.metadata ?? {},
      char_count: source.full_text?.length ?? 0,
      // Any earlier condensed notes belong to the old text — clear them.
      notes: null,
      fetched_at: new Date().toISOString(),
    },
    'owner,kind,external_id'
  )
  if (!rows[0]) throw new Error('Failed to save source')
  return rows[0]
}

/** Load sources by id, but only ones this account owns. Order follows `ids`. */
export async function loadOwnedSources(owner: string, ids: string[]): Promise<SourceRow[]> {
  if (ids.length === 0) return []
  const rows = await sbSelect<SourceRow>(
    'sources',
    `owner=eq.${encodeURIComponent(owner)}&id=in.(${ids.join(',')})`
  )
  const byId = new Map(rows.map(r => [r.id, r]))
  return ids.map(id => byId.get(id)).filter((r): r is SourceRow => Boolean(r))
}

/** Record which sources a saved briefing actually used. */
export async function linkBriefingSources(
  owner: string,
  briefingId: string,
  sourceIds: string[]
): Promise<void> {
  const owned = await loadOwnedSources(owner, sourceIds)
  if (owned.length === 0) return
  await sbInsert(
    'briefing_sources',
    owned.map(s => ({ briefing_id: briefingId, source_id: s.id, included: true }))
  )
}

/** Sources linked to one of this account's briefings. */
export async function loadBriefingSources(owner: string, briefingId: string): Promise<SourceRow[]> {
  const links = await sbTrySelect<{ source_id: string }>(
    'briefing_sources',
    `briefing_id=eq.${encodeURIComponent(briefingId)}&included=eq.true&select=source_id`
  )
  return loadOwnedSources(owner, links.map(l => l.source_id))
}

/**
 * Rough share of common English words. Used only to raise a visible
 * "may not be in English" warning for newsletters and articles, where there's
 * no language label to go on — it never blocks or changes anything.
 */
export function looksEnglish(text: string): boolean {
  const words = text.toLowerCase().match(/[a-zà-ÿ]+/g) || []
  if (words.length < 40) return true
  const common = new Set([
    'the', 'and', 'to', 'of', 'a', 'in', 'is', 'that', 'for', 'it', 'on', 'with', 'as', 'this',
    'are', 'be', 'at', 'by', 'was', 'have', 'from', 'or', 'an', 'but', 'not', 'you', 'we', 'they',
  ])
  const sample = words.slice(0, 2000)
  const hits = sample.filter(w => common.has(w)).length
  return hits / sample.length > 0.12
}
