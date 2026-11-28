/**
 * Browser-side library upload. Asks our server for a one-time signed upload
 * URL, then sends the file straight to Storage. No database key is involved,
 * so nothing secret ends up in the browser. Returns the storage path the
 * server issued, or throws with a readable message.
 */
export async function uploadLibraryFile(file: File, token: string): Promise<string> {
  const prep = await fetch('/api/library/upload-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-drop-token': token },
    body: JSON.stringify({ fileName: file.name }),
  })
  const prepData = await prep.json().catch(() => ({}))
  if (!prep.ok || !prepData.uploadUrl || !prepData.path) {
    throw new Error(prepData.error || 'Could not prepare the upload. Please try again.')
  }

  const res = await fetch(prepData.uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
  })
  if (!res.ok) throw new Error('Failed to upload the file. Please try again.')
  return prepData.path as string
}
