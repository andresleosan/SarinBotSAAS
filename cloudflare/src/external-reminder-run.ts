import {
  EXTERNAL_REMINDER_RUN_ISSUED_AT_HEADER,
  EXTERNAL_REMINDER_RUN_ROUTE,
  EXTERNAL_REMINDER_RUN_SIGNATURE_HEADER,
  signExternalReminderRunRequest,
} from '../../shared/external-reminder-run-auth.ts';
import { recoveryRestricted } from '../../shared/recovery-admission.ts';
import { SINGLETON_NAME } from './router.ts';

type ExternalRunEnv = Partial<Pick<CloudflareBindings, 'SARIN_APP'>> & { SARIN_RECOVERY_MODE?: unknown } & Record<string, unknown>;

export type TriggerExternalReminderResult =
  | { triggered: true; status: number }
  | { triggered: false; reason: 'maintenance' | 'disabled' | 'missing_config' | 'error'; status?: number };

function validRunSecret(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 32 && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value);
}

export async function triggerExternalReminderRun(
  env: ExternalRunEnv,
  input: { scheduledAt: number; now?: number; runId?: string },
): Promise<TriggerExternalReminderResult> {
  if (recoveryRestricted(env) || env.SARIN_MAINTENANCE === 'true') {
    return { triggered: false, reason: 'maintenance' };
  }

  const anyFlagEnabled =
    env.SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED === 'true'
    || env.SARIN_EXTERNAL_EMAIL_SEND_ENABLED === 'true'
    || env.SARIN_EXTERNAL_EMAIL_INFRA_READY === 'true';
  const hasRunKey = typeof env.SARIN_EXTERNAL_EMAIL_RUN_KEY === 'string' && env.SARIN_EXTERNAL_EMAIL_RUN_KEY.length > 0;

  if (!anyFlagEnabled && !hasRunKey) {
    return { triggered: false, reason: 'disabled' };
  }

  if (!validRunSecret(env.SARIN_EXTERNAL_EMAIL_RUN_KEY) || !env.SARIN_APP) {
    return { triggered: false, reason: 'missing_config' };
  }

  const issuedAt = typeof input.now === 'number' && Number.isSafeInteger(input.now) && input.now >= 0
    ? input.now
    : Date.now();
  const scheduledAt = Number.isSafeInteger(input.scheduledAt) && input.scheduledAt >= 0
    ? input.scheduledAt
    : issuedAt;
  const runId = input.runId ?? crypto.randomUUID();
  const rawBody = JSON.stringify({
    version: 1,
    runId,
    scheduledAt,
  });

  try {
    const signature = await signExternalReminderRunRequest({
      rawBody,
      issuedAt,
      secret: env.SARIN_EXTERNAL_EMAIL_RUN_KEY,
    });
    const response = await env.SARIN_APP.get(env.SARIN_APP.idFromName(SINGLETON_NAME)).fetch(
      new Request(`http://sarin-container.internal${EXTERNAL_REMINDER_RUN_ROUTE}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [EXTERNAL_REMINDER_RUN_ISSUED_AT_HEADER]: String(issuedAt),
          [EXTERNAL_REMINDER_RUN_SIGNATURE_HEADER]: signature,
        },
        body: rawBody,
        signal: AbortSignal.timeout(65_000),
        redirect: 'manual',
      }),
    );
    await response.body?.cancel();
    return response.ok
      ? { triggered: true, status: response.status }
      : { triggered: false, reason: 'error', status: response.status };
  } catch {
    return { triggered: false, reason: 'error' };
  }
}
