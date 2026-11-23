import { NextResponse } from 'next/server';
import { readOperationalSignalsOverview } from '@/lib/server/operational-signals';
import { recoveryRestricted } from '../../../../../shared/recovery-admission';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

export async function GET(): Promise<Response> {
  return new Response(null, { status: 404, headers: NO_STORE_HEADERS });
}

export async function POST(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (
    request.headers.get('x-sarin-ops-evaluate') !== 'true'
    || url.pathname !== '/api/internal/operational-signals'
    || url.search
    || url.hash
  ) {
    return new Response(null, { status: 404, headers: NO_STORE_HEADERS });
  }

  const maintenance = process.env.SARIN_MAINTENANCE === 'true';
  const recovery = recoveryRestricted({ SARIN_RECOVERY_MODE: process.env.SARIN_RECOVERY_MODE });
  if (process.env.SARIN_OPERATIONAL_ALERTS_ENABLED !== 'true' || maintenance || recovery) {
    return NextResponse.json({ ok: true, skipped: true, alertsEnabled: false }, { status: 200, headers: NO_STORE_HEADERS });
  }

  const superadminUid = process.env.SUPERADMIN_UID;
  if (!superadminUid) {
    return NextResponse.json({ ok: false, skipped: true, alertsEnabled: false }, { status: 503, headers: NO_STORE_HEADERS });
  }

  try {
    const overview = await readOperationalSignalsOverview({ uid: superadminUid });
    return NextResponse.json(
      {
        ok: true,
        overallSeverity: overview.overallSeverity,
        alertsEnabled: overview.alertsEnabled,
        alertDelivery: overview.alertDelivery,
      },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  } catch {
    return NextResponse.json({ ok: false, alertsEnabled: true }, { status: 503, headers: NO_STORE_HEADERS });
  }
}
