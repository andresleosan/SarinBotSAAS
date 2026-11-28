import { NextResponse } from 'next/server';
import {
  EXTERNAL_REMINDER_RUN_ISSUED_AT_HEADER,
  EXTERNAL_REMINDER_RUN_MAX_BODY_BYTES,
  EXTERNAL_REMINDER_RUN_ROUTE,
  EXTERNAL_REMINDER_RUN_SIGNATURE_HEADER,
  verifyExternalReminderRunRequest,
} from '../../../../../../shared/external-reminder-run-auth';
import { recoveryRestricted } from '../../../../../../shared/recovery-admission';
import { readBoundedRequestBody } from '@/lib/server/read-bounded-body';
import { isExternalEmailSendEnabled } from '@/lib/server/external-reminder-provider';
import { runExternalReminderTick } from '@/lib/server/external-reminder-runner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };
const READ_TIMEOUT_MS = 5_000;

export async function GET(): Promise<Response> {
  return new Response(null, { status: 404, headers: NO_STORE_HEADERS });
}

export async function POST(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== EXTERNAL_REMINDER_RUN_ROUTE || url.search || url.hash) {
    return new Response(null, { status: 404, headers: NO_STORE_HEADERS });
  }

  let rawBody: Buffer;
  try {
    rawBody = await readBoundedRequestBody(request, {
      maxBytes: EXTERNAL_REMINDER_RUN_MAX_BODY_BYTES,
      timeoutMs: READ_TIMEOUT_MS,
    });
  } catch (error) {
    const status = error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
      ? error.status
      : 400;
    return NextResponse.json({ ok: false }, { status, headers: NO_STORE_HEADERS });
  }

  const now = Date.now();
  const verified = await verifyExternalReminderRunRequest({
    method: request.method,
    pathname: url.pathname,
    rawBody,
    issuedAtHeader: request.headers.get(EXTERNAL_REMINDER_RUN_ISSUED_AT_HEADER),
    signatureHeader: request.headers.get(EXTERNAL_REMINDER_RUN_SIGNATURE_HEADER),
    secret: process.env.SARIN_EXTERNAL_EMAIL_RUN_KEY,
    now,
  });
  if (!verified) {
    return NextResponse.json({ ok: false }, { status: 403, headers: NO_STORE_HEADERS });
  }

  const maintenance = process.env.SARIN_MAINTENANCE === 'true';
  const recovery = recoveryRestricted({ SARIN_RECOVERY_MODE: process.env.SARIN_RECOVERY_MODE });
  if (maintenance || recovery) {
    return NextResponse.json(
      { ok: true, skipped: true, sendEnabled: false, attempted: 0, accepted: 0, suppressed: 0, unknown: 0, reconciled: 0, purged: 0 },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  }

  try {
    const sendEnabled = isExternalEmailSendEnabled();
    const summary = await runExternalReminderTick({ runId: verified.runId, now });
    return NextResponse.json(
      { ok: true, sendEnabled, ...summary },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  } catch {
    return NextResponse.json({ ok: false }, { status: 503, headers: NO_STORE_HEADERS });
  }
}
