import { NextRequest, NextResponse } from 'next/server'
import { isValidOwnerToken, ownerFromRequest } from '@/lib/owner'
import { createLibraryUploadUrl } from '@/lib/storage'

/**
 * Hands the browser a one-time upload URL for a single library file, so it
 * can upload large PDFs directly to Storage without ever holding a database
 * key. Only valid account links can request one.
 */
export async function POST(req: NextRequest) {
  try {
    const owner = ownerFromRequest(req)
    if (!owner || !(await isValidOwnerToken(owner))) {
      return NextResponse.json({ error: 'Invalid access token' }, { status: 401 })
    }
    const { fileName } = await req.json().catch(() => ({}))
    if (typeof fileName !== 'string' || !fileName.trim()) {
      return NextResponse.json({ error: 'No file name provided' }, { status: 400 })
    }
    const { uploadUrl, path } = await createLibraryUploadUrl(fileName)
    return NextResponse.json({ uploadUrl, path })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Could not prepare the upload'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
