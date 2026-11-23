import { NextResponse } from 'next/server';
import { requireSuperadmin } from '@/lib/server/auth';
import { apiError, HttpError } from '@/lib/server/http';
import { readOperationalSignalsOverview } from '@/lib/server/operational-signals';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
  'CDN-Cache-Control': 'no-store',
  'Cloudflare-CDN-Cache-Control': 'no-store',
};

function withNoStoreHeaders(response: NextResponse): NextResponse {
  for (const [key, value] of Object.entries(NO_STORE_HEADERS)) {
    response.headers.set(key, value);
  }
  return response;
}

export async function GET(request: Request) {
  try {
    const actor = await requireSuperadmin(request);
    const url = new URL(request.url);
    if (url.search || url.hash || url.href !== `${url.origin}/api/admin/operational-signals`) {
      throw new HttpError(400, 'Consulta inválida.');
    }
    const overview = await readOperationalSignalsOverview(actor);
    return NextResponse.json(overview, { status: 200, headers: NO_STORE_HEADERS });
  } catch (error) {
    return withNoStoreHeaders(apiError(error));
  }
}
