import { createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  EXTERNAL_REMINDER_CONTACT_HKDF_INFO,
  EXTERNAL_REMINDER_PAYLOAD_HKDF_INFO,
} from '../shared/external-appointment-reminders';
import {
  EXTERNAL_REMINDER_RUN_CLOCK_SKEW_MS,
  EXTERNAL_REMINDER_RUN_MAX_BODY_BYTES,
  EXTERNAL_REMINDER_RUN_ROUTE,
  externalReminderRunSigningMaterial,
  signExternalReminderRunRequest,
  verifyExternalReminderRunRequest,
} from '../shared/external-reminder-run-auth';
import {
  EXTERNAL_REMINDER_FIXED_SUBJECT,
  EXTERNAL_REMINDER_RESEND_SEND_URL,
  buildFrozenExternalEmail,
  decryptExternalReminderPayload,
  deriveExternalEmailPayloadKey,
  encryptExternalReminderPayload,
  hashFrozenExternalEmail,
  readExternalEmailEvent,
  sendExternalReminder,
  serializeFrozenExternalEmail,
} from '@/lib/server/external-reminder-provider';

const now = Date.parse('2030-01-02T12:00:00Z');
const RUN_SECRET = 'r'.repeat(48);
const CONTENT_KEY = Buffer.alloc(32, 9).toString('base64');
const RESEND_KEY = 're_synthetic_test_key_1234567890';
const JOB_PATH = 'externalReminderJobs/job_demo_001';

describe('external reminder HMAC run auth', () => {
  it('signs and verifies exact material with issuedAt separate from scheduledAt', async () => {
    const rawBody = new TextEncoder().encode(JSON.stringify({
      version: 1,
      runId: '00000000-0000-4000-8000-000000000001',
      scheduledAt: now - 300_000,
    }));
    const issuedAt = now - 5_000;
    const expectedHash = createHash('sha256').update(rawBody).digest('hex');
    const material = await externalReminderRunSigningMaterial(String(issuedAt), rawBody);
    expect(material).toBe(`v1\nPOST\n${EXTERNAL_REMINDER_RUN_ROUTE}\n${issuedAt}\n${expectedHash}`);

    const signature = await signExternalReminderRunRequest({ rawBody, issuedAt, secret: RUN_SECRET });
    const verified = await verifyExternalReminderRunRequest({
      method: 'POST',
      pathname: EXTERNAL_REMINDER_RUN_ROUTE,
      rawBody,
      issuedAtHeader: String(issuedAt),
      signatureHeader: signature,
      secret: RUN_SECRET,
      now,
    });
    expect(verified).toEqual({
      version: 1,
      runId: '00000000-0000-4000-8000-000000000001',
      scheduledAt: now - 300_000,
    });
  });

  it('rejects tampering issuedAt (even inside 2min window), rawBody, skew, size, path, or secret', async () => {
    const payloadObj = {
      version: 1,
      runId: '00000000-0000-4000-8000-000000000002',
      scheduledAt: now - 60_000,
    };
    const rawBody = new TextEncoder().encode(JSON.stringify(payloadObj));
    const issuedAt = now - 10_000;
    const signature = await signExternalReminderRunRequest({ rawBody, issuedAt, secret: RUN_SECRET });

    // Alter ONLY issuedAt while staying within +/- 2min
    expect(await verifyExternalReminderRunRequest({
      method: 'POST',
      pathname: EXTERNAL_REMINDER_RUN_ROUTE,
      rawBody,
      issuedAtHeader: String(issuedAt + 1),
      signatureHeader: signature,
      secret: RUN_SECRET,
      now,
    })).toBeNull();

    // Alter raw JSON bytes (equivalent parsed JSON with extra whitespace)
    const alteredBytes = new TextEncoder().encode(` ${JSON.stringify(payloadObj)}`);
    expect(await verifyExternalReminderRunRequest({
      method: 'POST',
      pathname: EXTERNAL_REMINDER_RUN_ROUTE,
      rawBody: alteredBytes,
      issuedAtHeader: String(issuedAt),
      signatureHeader: signature,
      secret: RUN_SECRET,
      now,
    })).toBeNull();

    // Skew > +/- 2 minutes
    for (const badIssuedAt of [now - EXTERNAL_REMINDER_RUN_CLOCK_SKEW_MS - 1, now + EXTERNAL_REMINDER_RUN_CLOCK_SKEW_MS + 1]) {
      const sig = await signExternalReminderRunRequest({ rawBody, issuedAt: badIssuedAt, secret: RUN_SECRET });
      expect(await verifyExternalReminderRunRequest({
        method: 'POST',
        pathname: EXTERNAL_REMINDER_RUN_ROUTE,
        rawBody,
        issuedAtHeader: String(badIssuedAt),
        signatureHeader: sig,
        secret: RUN_SECRET,
        now,
      })).toBeNull();
    }

    // Body > 1024 bytes (even with a valid HMAC computed manually)
    const oversized = new TextEncoder().encode(JSON.stringify({ ...payloadObj, pad: 'a'.repeat(EXTERNAL_REMINDER_RUN_MAX_BODY_BYTES) }));
    const oversizedMaterial = await externalReminderRunSigningMaterial(String(issuedAt), oversized);
    const sigOversized = createHmac('sha256', RUN_SECRET).update(oversizedMaterial).digest('base64url');
    expect(await verifyExternalReminderRunRequest({
      method: 'POST',
      pathname: EXTERNAL_REMINDER_RUN_ROUTE,
      rawBody: oversized,
      issuedAtHeader: String(issuedAt),
      signatureHeader: sigOversized,
      secret: RUN_SECRET,
      now,
    })).toBeNull();

    // Wrong method / pathname / non-UUID / extra field / short secret
    expect(await verifyExternalReminderRunRequest({
      method: 'GET',
      pathname: EXTERNAL_REMINDER_RUN_ROUTE,
      rawBody,
      issuedAtHeader: String(issuedAt),
      signatureHeader: signature,
      secret: RUN_SECRET,
      now,
    })).toBeNull();
    expect(await verifyExternalReminderRunRequest({
      method: 'POST',
      pathname: '/api/public/run',
      rawBody,
      issuedAtHeader: String(issuedAt),
      signatureHeader: signature,
      secret: RUN_SECRET,
      now,
    })).toBeNull();
    expect(await verifyExternalReminderRunRequest({
      method: 'POST',
      pathname: EXTERNAL_REMINDER_RUN_ROUTE,
      rawBody,
      issuedAtHeader: String(issuedAt),
      signatureHeader: signature,
      secret: 'short-secret',
      now,
    })).toBeNull();

    const extraFieldBody = new TextEncoder().encode(JSON.stringify({ ...payloadObj, to: 'x@example.test' }));
    const extraSig = await signExternalReminderRunRequest({ rawBody: extraFieldBody, issuedAt, secret: RUN_SECRET });
    expect(await verifyExternalReminderRunRequest({
      method: 'POST',
      pathname: EXTERNAL_REMINDER_RUN_ROUTE,
      rawBody: extraFieldBody,
      issuedAtHeader: String(issuedAt),
      signatureHeader: extraSig,
      secret: RUN_SECRET,
      now,
    })).toBeNull();
  });
});

describe('external reminder frozen content and AES-256-GCM payload crypto', () => {
  it('builds fixed minimal Spanish text without client/appointment/intake fields and derives distinct payload HKDF key', () => {
    const email = buildFrozenExternalEmail({
      from: 'Sarin <avisos@mail.example.test>',
      to: 'client@demo.test',
      origin: 'https://sarinbotsaas.pages.dev',
      businessSlug: 'demo-general',
    });
    expect(email.subject).toBe(EXTERNAL_REMINDER_FIXED_SUBJECT);
    expect(email.text).toBe(
      'Tienes una cita próxima. Consulta el horario y estado actuales en Mis citas: https://sarinbotsaas.pages.dev/b/demo-general#mis-citas. Puedes desactivar estos correos en esa misma página. Este correo no cambia ni confirma una cita.',
    );
    expect(email.to).toEqual(['client@demo.test']);
    expect(serializeFrozenExternalEmail(email)).toBe(serializeFrozenExternalEmail({ ...email }));
    expect(hashFrozenExternalEmail(email)).toMatch(/^[a-f0-9]{64}$/);

    // Rejects non-HTTPS or path/query origins
    expect(() => buildFrozenExternalEmail({ from: 'Sarin <avisos@mail.example.test>', to: 'client@demo.test', origin: 'http://sarinbotsaas.pages.dev', businessSlug: 'demo-general' })).toThrow();
    expect(() => buildFrozenExternalEmail({ from: 'Sarin <avisos@mail.example.test>', to: 'client@demo.test', origin: 'https://sarinbotsaas.pages.dev/extra', businessSlug: 'demo-general' })).toThrow();
    expect(() => buildFrozenExternalEmail({ from: 'Sarin <avisos@mail.example.test>', to: 'client@demo.test', origin: 'https://sarinbotsaas.pages.dev', businessSlug: '../bad' })).toThrow();

    // Key derivation uses payload info distinct from contact HKDF info
    const payloadKey = deriveExternalEmailPayloadKey({ SARIN_EXTERNAL_EMAIL_CONTENT_KEY: CONTENT_KEY });
    const contactKey = Buffer.from(hkdfSync('sha256', Buffer.from(CONTENT_KEY, 'base64'), Buffer.alloc(0), Buffer.from(EXTERNAL_REMINDER_CONTACT_HKDF_INFO, 'utf8'), 32));
    const expectedPayloadKey = Buffer.from(hkdfSync('sha256', Buffer.from(CONTENT_KEY, 'base64'), Buffer.alloc(0), Buffer.from(EXTERNAL_REMINDER_PAYLOAD_HKDF_INFO, 'utf8'), 32));
    expect(payloadKey.equals(expectedPayloadKey)).toBe(true);
    expect(payloadKey.equals(contactKey)).toBe(false);
  });

  it('encrypts with random nonce and AAD=jobPath, failing closed on missing/rotated key, AAD mismatch, or corruption without leaking plaintext', () => {
    const key = deriveExternalEmailPayloadKey({ SARIN_EXTERNAL_EMAIL_CONTENT_KEY: CONTENT_KEY });
    const payload = buildFrozenExternalEmail({
      from: 'Sarin <avisos@mail.example.test>',
      to: 'secret-client@demo.test',
      origin: 'https://sarinbotsaas.pages.dev',
      businessSlug: 'demo-general',
    });

    const enc1 = encryptExternalReminderPayload(payload, JOB_PATH, key);
    const enc2 = encryptExternalReminderPayload(payload, JOB_PATH, key);
    expect(enc1.iv).not.toBe(enc2.iv);
    expect(decryptExternalReminderPayload(enc1, JOB_PATH, key)).toEqual(payload);

    const rotatedKey = deriveExternalEmailPayloadKey({ SARIN_EXTERNAL_EMAIL_CONTENT_KEY: Buffer.alloc(32, 3).toString('base64') });
    for (const [label, fn] of [
      ['rotated key', () => decryptExternalReminderPayload(enc1, JOB_PATH, rotatedKey)],
      ['wrong AAD', () => decryptExternalReminderPayload(enc1, 'externalReminderJobs/other', key)],
      ['tampered ciphertext', () => decryptExternalReminderPayload({ ...enc1, data: Buffer.from(randomBytes(32)).toString('base64') }, JOB_PATH, key)],
      ['missing key', () => deriveExternalEmailPayloadKey({})],
    ] as const) {
      let caught: unknown;
      try { fn(); } catch (err) { caught = err; }
      expect(caught, label).toBeInstanceOf(Error);
      expect(String((caught as Error).message)).not.toContain('secret-client@demo.test');
    }
  });
});

describe('Resend HTTP adapter', () => {
  const payload = buildFrozenExternalEmail({
    from: 'Sarin <avisos@mail.example.test>',
    to: 'client@demo.test',
    origin: 'https://sarinbotsaas.pages.dev',
    businessSlug: 'demo-general',
  });

  it('sends fixed text-only JSON with Bearer auth, redirect=error, 10s signal, and Idempotency-Key <= 256', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const result = await sendExternalReminder(payload, 'sarin-email/abc123', {
      apiKey: RESEND_KEY,
      fetch: async (input, init) => {
        seenUrl = String(input);
        seenInit = init;
        return new Response(JSON.stringify({ id: 'resend_msg_123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    expect(seenUrl).toBe(EXTERNAL_REMINDER_RESEND_SEND_URL);
    expect(seenInit?.method).toBe('POST');
    expect(seenInit?.redirect).toBe('error');
    expect(seenInit?.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(seenInit?.headers);
    expect(headers.get('Authorization')).toBe(`Bearer ${RESEND_KEY}`);
    expect(headers.get('Idempotency-Key')).toBe('sarin-email/abc123');
    expect(JSON.parse(String(seenInit?.body))).toEqual(payload);
    expect(result).toEqual({ outcome: 'accepted', providerId: 'resend_msg_123', mayHaveAccepted: true });
  });

  it('maps ambiguous/retryable/conflict/config/terminal statuses and caps response bytes without leaking body or contacts', async () => {
    const cases: Array<{
      name: string;
      handler: () => Promise<Response>;
      expected: { outcome: string; mayHaveAccepted: boolean };
    }> = [
      {
        name: '200 malformed JSON -> retryable + mayHaveAccepted',
        handler: async () => new Response('not-json client@demo.test', { status: 200 }),
        expected: { outcome: 'retryable', mayHaveAccepted: true },
      },
      {
        name: '200 missing id -> retryable + mayHaveAccepted',
        handler: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
        expected: { outcome: 'retryable', mayHaveAccepted: true },
      },
      {
        name: '200 oversized > 64KiB -> retryable + mayHaveAccepted',
        handler: async () => new Response(JSON.stringify({ id: 'msg', extra: 'x'.repeat(70_000) }), { status: 200 }),
        expected: { outcome: 'retryable', mayHaveAccepted: true },
      },
      {
        name: 'network/timeout/redirect error -> retryable + mayHaveAccepted',
        handler: async () => { throw new DOMException('aborted client@demo.test', 'TimeoutError'); },
        expected: { outcome: 'retryable', mayHaveAccepted: true },
      },
      {
        name: '502 -> retryable + mayHaveAccepted',
        handler: async () => new Response(JSON.stringify({ message: 'bad gateway' }), { status: 502 }),
        expected: { outcome: 'retryable', mayHaveAccepted: true },
      },
      {
        name: '429 -> retryable + !mayHaveAccepted',
        handler: async () => new Response(JSON.stringify({ name: 'rate_limit_exceeded' }), { status: 429 }),
        expected: { outcome: 'retryable', mayHaveAccepted: false },
      },
      {
        name: '409 concurrent_idempotent_requests -> retryable + mayHaveAccepted',
        handler: async () => new Response(JSON.stringify({ name: 'concurrent_idempotent_requests', message: 'client@demo.test' }), { status: 409 }),
        expected: { outcome: 'retryable', mayHaveAccepted: true },
      },
      {
        name: '409 invalid_idempotent_request -> terminal + mayHaveAccepted',
        handler: async () => new Response(JSON.stringify({ name: 'invalid_idempotent_request' }), { status: 409 }),
        expected: { outcome: 'terminal', mayHaveAccepted: true },
      },
      {
        name: '401 -> configuration_error + !mayHaveAccepted',
        handler: async () => new Response(JSON.stringify({ name: 'restricted_api_key' }), { status: 401 }),
        expected: { outcome: 'configuration_error', mayHaveAccepted: false },
      },
      {
        name: '422 -> terminal + !mayHaveAccepted',
        handler: async () => new Response(JSON.stringify({ name: 'validation_error', message: 'client@demo.test' }), { status: 422 }),
        expected: { outcome: 'terminal', mayHaveAccepted: false },
      },
    ];

    for (const item of cases) {
      const res = await sendExternalReminder(payload, 'sarin-email/job1', {
        apiKey: RESEND_KEY,
        fetch: async () => item.handler(),
      });
      expect(res.outcome, item.name).toBe(item.expected.outcome);
      expect(res.mayHaveAccepted, item.name).toBe(item.expected.mayHaveAccepted);
      expect(JSON.stringify(res)).not.toContain('client@demo.test');
      expect(JSON.stringify(res)).not.toContain(RESEND_KEY);
    }

    // Rejects idempotency key > 256 chars before fetch
    let fetchCalled = false;
    await expect(sendExternalReminder(payload, 'k'.repeat(257), {
      apiKey: RESEND_KEY,
      fetch: async () => { fetchCalled = true; return new Response('{}'); },
    })).rejects.toThrow();
    expect(fetchCalled).toBe(false);
  });

  it('reads delivery last_event safely, discarding contacts/bodies and keeping unknown events unverified', async () => {
    for (const eventName of ['delivered', 'bounced', 'complained', 'suppressed', 'failed'] as const) {
      const res = await readExternalEmailEvent('resend_msg_123', {
        apiKey: RESEND_KEY,
        fetch: async () => new Response(JSON.stringify({
          id: 'resend_msg_123',
          to: ['client@demo.test'],
          html: '<p>ignored</p>',
          last_event: eventName,
        }), { status: 200 }),
      });
      expect(res).toEqual({ outcome: 'known', providerId: 'resend_msg_123', deliveryState: eventName });
      expect(JSON.stringify(res)).not.toContain('client@demo.test');
    }

    for (const handler of [
      async () => new Response(JSON.stringify({ id: 'resend_msg_123', last_event: 'sent' }), { status: 200 }),
      async () => new Response(JSON.stringify({ id: 'wrong_id', last_event: 'delivered' }), { status: 200 }),
      async () => new Response('not-json', { status: 500 }),
      async () => { throw new Error('network down'); },
    ]) {
      const res = await readExternalEmailEvent('resend_msg_123', {
        apiKey: RESEND_KEY,
        fetch: async () => handler(),
      });
      expect(res.outcome).toBe('unverified');
    }
  });
});
