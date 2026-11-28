import { fetchWithRetry } from './retry'
import { serviceKey, supabaseUrl } from './supabase'

// SERVER-ONLY: uses the private Supabase key via lib/supabase.

const AUDIO_BUCKET = 'briefings-audio'
export const LIBRARY_BUCKET = 'library-documents'

async function uploadToBucket(
  bucket: string,
  fileName: string,
  body: BodyInit,
  contentType: string
): Promise<string | null> {
  try {
    const url = supabaseUrl()
    const key = serviceKey()
    const res = await fetchWithRetry(
      `${url}/storage/v1/object/${bucket}/${fileName}`,
      {
        method: 'POST',
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          'Content-Type': contentType,
        },
        body,
      },
      { retries: 2, timeoutMs: 60_000 }
    )

    if (!res.ok) {
      console.warn(`Upload to ${bucket} failed (HTTP ${res.status})`)
      return null
    }

    return `${url}/storage/v1/object/public/${bucket}/${fileName}`
  } catch (err) {
    console.warn(`Upload to ${bucket} error:`, err instanceof Error ? err.message : err)
    return null
  }
}

/**
 * Uploads an audio buffer to Supabase Storage from the server, so the
 * upload completes even if the client's phone locks or the browser tab
 * gets backgrounded right after the request finishes. Returns the public
 * URL, or null if the upload fails (non-fatal — the caller can still play
 * the audio locally from the base64 payload).
 */
export async function uploadAudioToStorage(buffer: Buffer): Promise<string | null> {
  const fileName = `briefing-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp3`
  // Copy into a plain ArrayBuffer and wrap in a Blob — Node's Buffer type
  // doesn't line up cleanly with fetch's BodyInit in strict TypeScript.
  const arrayBuffer = new ArrayBuffer(buffer.byteLength)
  new Uint8Array(arrayBuffer).set(buffer)
  return uploadToBucket(AUDIO_BUCKET, fileName, new Blob([arrayBuffer]), 'audio/mpeg')
}

/** Path pattern for library uploads — the server only ever reads paths it issued. */
export const LIBRARY_PATH_PATTERN = /^[0-9]{10,}-[a-z0-9]{6}-[A-Za-z0-9._-]{1,200}$/

/**
 * Library files can be up to 32MB, which is bigger than Vercel lets a request
 * body be (~4.5MB), so the browser uploads them straight to Storage. Instead
 * of giving the browser a database key, the server hands out a one-time
 * signed upload URL for one specific file path.
 */
export async function createLibraryUploadUrl(
  originalName: string
): Promise<{ uploadUrl: string; path: string }> {
  const safeName = originalName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-200) || 'document'
  const path = `${Date.now()}-${Math.random().toString(36).slice(2, 8).padEnd(6, '0')}-${safeName}`
  const url = supabaseUrl()
  const key = serviceKey()
  const res = await fetchWithRetry(
    `${url}/storage/v1/object/upload/sign/${LIBRARY_BUCKET}/${path}`,
    {
      method: 'POST',
      headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: '{}',
    },
    { retries: 2, timeoutMs: 20_000 }
  )
  if (!res.ok) throw new Error(`Could not prepare the upload (HTTP ${res.status})`)
  const data = (await res.json()) as { url?: string }
  if (!data.url) throw new Error('Could not prepare the upload')
  return { uploadUrl: `${url}/storage/v1${data.url}`, path }
}

/** Public URL of a library file the server issued an upload path for. */
export function libraryFileUrl(path: string): string {
  return `${supabaseUrl()}/storage/v1/object/public/${LIBRARY_BUCKET}/${path}`
}
