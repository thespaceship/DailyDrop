import { fetchWithRetry } from './retry'
import { sbUpdate } from './supabase'

const AUDIO_BUCKET = 'briefings-audio'
export const AUDIO_RETENTION_DAYS = 30

const PAGE_SIZE = 1000
const MAX_PAGES_PER_RUN = 10

interface StorageObject {
  name: string
  created_at: string | null
}

function storageConfig(): { url: string; key: string } {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url) throw new Error('NEXT_PUBLIC_SUPABASE_URL is not set')
  if (!key) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set')
  return { url, key }
}

async function listOldestAudio(): Promise<StorageObject[]> {
  const { url, key } = storageConfig()
  const res = await fetchWithRetry(`${url}/storage/v1/object/list/${AUDIO_BUCKET}`, {
    method: 'POST',
    cache: 'no-store',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prefix: '',
      limit: PAGE_SIZE,
      offset: 0,
      sortBy: { column: 'created_at', order: 'asc' },
    }),
  })
  if (!res.ok) throw new Error(`Failed to list ${AUDIO_BUCKET} (HTTP ${res.status})`)
  return res.json()
}

async function deleteAudio(names: string[]): Promise<void> {
  const { url, key } = storageConfig()
  const res = await fetchWithRetry(`${url}/storage/v1/object/${AUDIO_BUCKET}`, {
    method: 'DELETE',
    cache: 'no-store',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prefixes: names }),
  })
  if (!res.ok) throw new Error(`Failed to delete from ${AUDIO_BUCKET} (HTTP ${res.status})`)
}

/**
 * Deletes briefing audio files older than the retention window from Storage,
 * then clears `audio_url` on the matching briefings. The briefing text
 * (script, summary) is never touched. Safe to re-run; each run handles up to
 * MAX_PAGES_PER_RUN * PAGE_SIZE files, so a big backlog drains over a few days.
 */
export async function cleanupOldAudio(
  retentionDays: number = AUDIO_RETENTION_DAYS
): Promise<{ deletedFiles: number; cutoff: string }> {
  const cutoffDate = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000)
  const cutoff = cutoffDate.toISOString()
  let deletedFiles = 0

  for (let page = 0; page < MAX_PAGES_PER_RUN; page++) {
    const objects = await listOldestAudio()
    // Sorted oldest-first, so the first file inside the window means we're done.
    const expired = objects
      .filter((o) => o.created_at && new Date(o.created_at) < cutoffDate)
      .map((o) => o.name)
    if (expired.length === 0) break

    await deleteAudio(expired)
    deletedFiles += expired.length
    if (expired.length < objects.length) break
  }

  // Only after the files are gone, so a failed delete never leaves a briefing
  // pointing at a missing file. Non-fatal for the storage side if it fails.
  await sbUpdate('briefings', `audio_url=not.is.null&created_at=lt.${cutoff}`, {
    audio_url: null,
  })

  return { deletedFiles, cutoff }
}
