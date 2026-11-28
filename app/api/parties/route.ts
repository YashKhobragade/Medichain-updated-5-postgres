import { NextResponse } from 'next/server';
import { registeredParties } from '@/lib/localUsers';
import { dbReady } from '@/lib/pgStore';

export const dynamic = 'force-dynamic';

/** GET /api/parties → every registered organisation (built-in + signed up), name and type only. */
export async function GET() {
    await dbReady(); // load the latest data from PostgreSQL (when USE_DATABASE=true)
    return NextResponse.json({ parties: registeredParties().map(p => ({ name: p.name, kind: p.kind })) });
}
