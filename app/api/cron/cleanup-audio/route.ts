import { NextRequest, NextResponse } from 'next/server'
import { cleanupOldAudio } from '@/lib/audioCleanup'

// Called daily by Vercel Cron (see vercel.json). Vercel sends
// `Authorization: Bearer <CRON_SECRET>`; with no secret configured we refuse.
export const maxDuration = 60

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const result = await cleanupOldAudio()
    return NextResponse.json({ ok: true, ...result })
  } catch (err) {
    console.error('Audio cleanup failed:', err instanceof Error ? err.message : err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Audio cleanup failed' },
      { status: 500 }
    )
  }
}
