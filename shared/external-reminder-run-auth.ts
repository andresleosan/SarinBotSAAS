export const EXTERNAL_REMINDER_RUN_ROUTE = '/api/internal/external-reminders/run' as const;
export const EXTERNAL_REMINDER_RUN_ISSUED_AT_HEADER = 'x-sarin-run-issued-at' as const;
export const EXTERNAL_REMINDER_RUN_SIGNATURE_HEADER = 'x-sarin-run-signature' as const;
export const EXTERNAL_REMINDER_RUN_MAX_BODY_BYTES = 1024;
export const EXTERNAL_REMINDER_RUN_CLOCK_SKEW_MS = 120_000;

export interface ExternalReminderRunPayload {
  version: 1;
  runId: string;
  scheduledAt: number;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const encoder = new TextEncoder();

function toBytes(rawBody: Uint8Array | string): Uint8Array {
  return typeof rawBody === 'string' ? encoder.encode(rawBody) : rawBody;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value: string): Uint8Array | null {
  if (!SIGNATURE_PATTERN.test(value)) return null;
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '=';
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function validSecret(secret: unknown): secret is string {
  return typeof secret === 'string' && secret.length >= 32 && secret.length <= 512 && !/[\x00-\x1f\x7f]/.test(secret);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export async function externalReminderRunSigningMaterial(
  issuedAt: string | number,
  rawBody: Uint8Array | string,
): Promise<string> {
  const bodyHash = await sha256Hex(toBytes(rawBody));
  return `v1\nPOST\n${EXTERNAL_REMINDER_RUN_ROUTE}\n${String(issuedAt)}\n${bodyHash}`;
}

export async function signExternalReminderRunRequest(input: {
  rawBody: Uint8Array | string;
  issuedAt: number;
  secret: string;
}): Promise<string> {
  if (!validSecret(input.secret)) throw new Error('EXTERNAL_REMINDER_RUN_KEY_INVALID');
  if (!Number.isSafeInteger(input.issuedAt) || input.issuedAt < 0) throw new Error('EXTERNAL_REMINDER_RUN_ISSUED_AT_INVALID');
  const bytes = toBytes(input.rawBody);
  if (bytes.byteLength === 0 || bytes.byteLength > EXTERNAL_REMINDER_RUN_MAX_BODY_BYTES) {
    throw new Error('EXTERNAL_REMINDER_RUN_BODY_LIMIT');
  }
  const material = await externalReminderRunSigningMaterial(String(input.issuedAt), bytes);
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(input.secret) as Uint8Array<ArrayBuffer>,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(material) as Uint8Array<ArrayBuffer>);
  return toBase64Url(new Uint8Array(signature));
}

export async function verifyExternalReminderRunRequest(input: {
  method: string;
  pathname: string;
  rawBody: Uint8Array;
  issuedAtHeader: string | null;
  signatureHeader: string | null;
  secret: string | undefined;
  now: number;
}): Promise<ExternalReminderRunPayload | null> {
  if (input.method !== 'POST' || input.pathname !== EXTERNAL_REMINDER_RUN_ROUTE) return null;
  if (!validSecret(input.secret)) return null;
  if (!Number.isSafeInteger(input.now) || input.now < 0) return null;
  if (!(input.rawBody instanceof Uint8Array) || input.rawBody.byteLength === 0 || input.rawBody.byteLength > EXTERNAL_REMINDER_RUN_MAX_BODY_BYTES) {
    return null;
  }
  if (!input.issuedAtHeader || !/^\d{1,16}$/.test(input.issuedAtHeader)) return null;
  const issuedAt = Number(input.issuedAtHeader);
  if (!Number.isSafeInteger(issuedAt) || Math.abs(input.now - issuedAt) > EXTERNAL_REMINDER_RUN_CLOCK_SKEW_MS) {
    return null;
  }
  if (!input.signatureHeader) return null;
  const sigBytes = fromBase64Url(input.signatureHeader);
  if (!sigBytes) return null;

  const material = await externalReminderRunSigningMaterial(input.issuedAtHeader, input.rawBody);
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(input.secret) as Uint8Array<ArrayBuffer>,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    sigBytes as Uint8Array<ArrayBuffer>,
    encoder.encode(material) as Uint8Array<ArrayBuffer>,
  );
  if (!valid) return null;

  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(input.rawBody));
  } catch {
    return null;
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
  const record = decoded as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== 3 || keys[0] !== 'runId' || keys[1] !== 'scheduledAt' || keys[2] !== 'version') return null;
  if (record.version !== 1) return null;
  if (typeof record.runId !== 'string' || !UUID_PATTERN.test(record.runId)) return null;
  if (!Number.isSafeInteger(record.scheduledAt) || (record.scheduledAt as number) < 0) return null;

  return {
    version: 1,
    runId: record.runId,
    scheduledAt: record.scheduledAt as number,
  };
}
