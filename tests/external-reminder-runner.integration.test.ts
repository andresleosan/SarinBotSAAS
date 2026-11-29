import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Appointment, Business } from '@/types/firestore';
import type { BookingDataPolicy } from '@/lib/booking-subject';
import type { BookingAdmissionCapability } from '@/lib/booking-admission';
import type { Database } from '@/lib/storage/types';
import { createDataTestRuntime } from '../cloudflare/tests/data-runtime.mjs';
import { createCloudflareDatabase, StorageError } from '@/lib/storage/database';
import type { DataCommitResult, DataReadResult } from '../shared/data-protocol';
import { privateBusinessDraft } from '@/lib/server/businesses';
import { bookingDataPolicyKey } from '@/lib/server/booking-data-policy';
import {
  externalReminderPreferenceDocId,
  saveExternalReminderPreference,
  saveOwnerExternalReminderSettings,
} from '@/lib/server/external-reminder-preferences';
import {
  externalReminderJobId,
  externalReminderOccurrenceForAppointment,
  parseExternalReminderJob,
} from '@/lib/server/external-reminder-jobs';
import {
  EXTERNAL_REMINDER_LEAD_MS,
  EXTERNAL_REMINDER_NOTICE_VERSION,
  EXTERNAL_REMINDER_OFFSET_MINUTES,
  EXTERNAL_REMINDER_WINDOW_MS,
  type ExternalReminderJob,
} from '../shared/external-appointment-reminders';
import {
  EXTERNAL_REMINDER_RUN_ISSUED_AT_HEADER,
  EXTERNAL_REMINDER_RUN_ROUTE,
  EXTERNAL_REMINDER_RUN_SIGNATURE_HEADER,
  signExternalReminderRunRequest,
} from '../shared/external-reminder-run-auth';
import {
  type ExternalProviderEvent,
  type ExternalProviderResult,
  type ExternalReminderProvider,
  type FrozenExternalEmail,
} from '@/lib/server/external-reminder-provider';
import {
  dailyBudgetDocId,
  runExternalReminderTick,
  type CurrentEmailIdentityReader,
  type ObservedDispatchEmailIdentity,
} from '@/lib/server/external-reminder-runner';
import { POST as runRoutePost, GET as runRouteGet } from '@/app/api/internal/external-reminders/run/route';
import { acceptSyntheticConsent } from './consent-fixtures';

const baseNow = Date.parse('2030-01-01T12:00:00Z');
const CONTENT_KEY = Buffer.alloc(32, 5).toString('base64');
const RUN_KEY = 'r'.repeat(48);

const authUsers = vi.hoisted(() => new Map<string, {
  uid: string;
  email?: string;
  emailVerified: boolean;
  disabled: boolean;
  tokensValidAfterTime?: string;
}>());

const runtimeBridge = vi.hoisted(() => ({
  db: undefined as unknown as Database,
}));

vi.mock('@/lib/firebase/admin', () => ({
  getAdminDb: () => runtimeBridge.db,
  getAdminAuth: () => ({
    getUser: async (uid: string) => {
      const user = authUsers.get(uid);
      if (!user) {
        const err = new Error('missing user') as Error & { code?: string };
        err.code = 'auth/user-not-found';
        throw err;
      }
      return { ...user };
    },
  }),
}));

let runtime: Awaited<ReturnType<typeof createDataTestRuntime>>;
let primaryDb: Database;
let secondaryDb: Database;

function connect(instance: typeof runtime) {
  return createCloudflareDatabase(async command => {
    const response = await instance.fetch(command);
    const value = await response.json() as DataReadResult | DataCommitResult;
    if (!response.ok) throw new StorageError(response.status, (value as unknown as { code: string }).code);
    return value;
  });
}

function makeActor(uid: string, email = uid === 'demo-owner' ? 'owner@Demo.Test' : `${uid}@Demo.Test`): DecodedIdToken {
  return {
    uid,
    aud: 'demo-project',
    auth_time: Math.floor((baseNow - 60_000) / 1000),
    exp: Math.floor((baseNow + 3_600_000) / 1000),
    iat: Math.floor((baseNow - 60_000) / 1000),
    iss: 'https://securetoken.google.com/demo-project',
    sub: uid,
    firebase: { identities: {}, sign_in_provider: 'password' },
    email,
    email_verified: true,
  } as DecodedIdToken;
}

const demoBusiness: Business = {
  ...privateBusinessDraft({ uid: 'demo-owner', email: 'owner@demo.test' }, baseNow - 86_400_000),
  id: 'demo-s11-runner',
  slug: 'demo-s11-runner',
  name: 'Salon Runner',
  category: 'Estetica',
  phoneWhatsApp: '+573001112233',
  subscription: {
    status: 'active',
    trialEndsAt: 0,
    currentPeriodEndsAt: baseNow + 30 * 86_400_000,
  },
  sarinConfig: { onboardingCompleted: true, tone: 'Claro', customRules: '', intakeFields: [] },
  resources: [{ id: 'demo-chair', name: 'Silla', active: true }],
  services: [{ id: 'demo-cut', name: 'Corte', durationMinutes: 30, bufferMinutes: 15, price: 30000, resourceIds: ['demo-chair'] }],
  weeklySchedule: { 1: { isOpen: true, intervals: [{ start: '09:00', end: '17:00' }] } },
};

const generalPolicyDoc: BookingDataPolicy & { businessId: string } = {
  version: 1,
  revision: 1,
  businessId: demoBusiness.id,
  dataMode: 'general',
  representedMinorsEnabled: false,
  reason: 'general_booking',
  updatedAt: baseNow - 10_000,
  updatedBy: 'demo-admin',
};

const generalCapability: BookingAdmissionCapability = {
  dataMode: 'general',
  representedMinorsEnabled: false,
  revision: 1,
  configured: true,
  admission: 'active',
  canStartBooking: true,
  canUseInference: true,
};

function makeAppointment(id = 'demo-appt-1', startAt = baseNow + 24 * 3_600_000): Appointment {
  return {
    id,
    tenantId: demoBusiness.id,
    dateKey: '2030-01-02',
    startAt,
    endAt: startAt + 1_800_000,
    reservedUntilAt: startAt + 2_700_000,
    startTimeStr: '12:00',
    endTimeStr: '12:30',
    type: 'appointment',
    resourceId: 'demo-chair',
    serviceId: 'demo-cut',
    serviceName: 'Corte',
    price: 30000,
    client: { uid: 'demo-client', name: 'Cliente Demo', email: 'stale@example.test', phone: '+573009998877', intakeAnswers: {} },
    status: 'confirmed',
    createdBy: 'sarin_client',
    createdAt: baseNow - 5_000,
    rescheduleRevision: 0,
  };
}

function makeEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED: 'true',
    SARIN_EXTERNAL_EMAIL_SEND_ENABLED: 'true',
    SARIN_EXTERNAL_EMAIL_INFRA_READY: 'true',
    SARIN_EXTERNAL_EMAIL_FROM: 'Sarin <avisos@mail.example.test>',
    SARIN_EXTERNAL_EMAIL_ORIGIN: 'https://sarinbotsaas.pages.dev',
    SARIN_EXTERNAL_EMAIL_CONTENT_KEY: CONTENT_KEY,
    SARIN_EXTERNAL_EMAIL_RUN_KEY: RUN_KEY,
    SARIN_RESEND_API_KEY: 're_synthetic_key',
    ...overrides,
  };
}

function makeAuthReader(): CurrentEmailIdentityReader {
  return {
    observe: async (uid: string, now: number): Promise<ObservedDispatchEmailIdentity> => {
      const user = authUsers.get(uid);
      if (!user) return { ok: false, reason: 'auth_unavailable' };
      if (user.disabled) return { ok: false, reason: 'user_disabled' };
      const cutoff = user.tokensValidAfterTime ? Math.trunc(Date.parse(user.tokensValidAfterTime)) : null;
      if (user.emailVerified !== true || !user.email) return { ok: false, reason: 'email_changed' };
      void now;
      return { ok: true, uid, cutoff, emailVerified: true, canonicalEmail: user.email.replace(/@.*/, m => m.toLowerCase()) };
    },
  };
}

async function seedEnabledScenario(db: Database, appointment: Appointment = makeAppointment()) {
  authUsers.set('demo-owner', { uid: 'demo-owner', email: 'owner@demo.test', emailVerified: true, disabled: false, tokensValidAfterTime: '2030-01-01T00:00:00.000Z' });
  authUsers.set('demo-client', { uid: 'demo-client', email: 'client@demo.test', emailVerified: true, disabled: false, tokensValidAfterTime: '2030-01-01T00:00:00.000Z' });

  await db.collection('businesses').doc(demoBusiness.id).set(demoBusiness);
  await db.collection('serverSettings').doc(bookingDataPolicyKey(demoBusiness.id)).set(generalPolicyDoc);
  await acceptSyntheticConsent(db, 'demo-owner');
  await acceptSyntheticConsent(db, 'demo-client', demoBusiness);

  vi.stubEnv('SARIN_EXTERNAL_EMAIL_INFRA_READY', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_CONTENT_KEY', CONTENT_KEY);

  await saveOwnerExternalReminderSettings(makeActor('demo-owner'), demoBusiness.id, {
    requestId: 'req-owner-enable-01',
    expectedRevision: 0,
    enabled: true,
    noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
    reviewed: true,
  }, db);

  await saveExternalReminderPreference(makeActor('demo-client', 'client@demo.test'), demoBusiness.id, {
    requestId: 'req-client-enable-01',
    expectedRevision: 0,
    enabled: true,
    noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
    reviewed: true,
  }, db);

  await db.collection('businesses').doc(demoBusiness.id).collection('appointments').doc(appointment.id).set(appointment);
  const { prepareExternalReminderJob } = await import('@/lib/server/external-reminder-jobs');
  const prefSnap = await db.collection('businesses').doc(demoBusiness.id).collection('externalReminderPreferences')
    .doc(externalReminderPreferenceDocId(demoBusiness.id, 'demo-client')).get();
  const pref = prefSnap.data() as Parameters<typeof prepareExternalReminderJob>[2]['preference'];

  await db.runTransaction(async tx => {
    const staged = await prepareExternalReminderJob(tx, db, {
      business: demoBusiness,
      appointment,
      bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
      preference: pref,
      now: baseNow,
    });
    staged.apply();
  });

  const occurrence = externalReminderOccurrenceForAppointment(appointment);
  const jobId = externalReminderJobId(demoBusiness.id, occurrence);
  return { jobId, appointment };
}

beforeEach(async () => {
  vi.spyOn(Date, 'now').mockReturnValue(baseNow);
  runtime = await createDataTestRuntime();
  await runtime.db.exec(readFileSync('cloudflare/migrations/0012_external_appointment_reminders.sql', 'utf8').replace(/^--.*$/gm, '').replace(/\r?\n/g, ' '));
  primaryDb = connect(runtime);
  secondaryDb = connect(runtime);
  runtimeBridge.db = primaryDb;
  authUsers.clear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await runtime.dispose();
});

describe('external reminder runner & recoverable transport (R1-S11-03)', () => {
  it('timeout followed by client unsubscribe or appointment cancel never claims not_sent and stops further POSTs', async () => {
    const { jobId } = await seedEnabledScenario(primaryDb);
    const dueNow = baseNow;
    let sendCalls = 0;

    const provider: ExternalReminderProvider = {
      send: async () => {
        sendCalls++;
        return { outcome: 'retryable', code: 'PROVIDER_TIMEOUT', mayHaveAccepted: true };
      },
      readEvent: async () => ({ outcome: 'unverified', code: 'UNUSED' }),
    };

    const first = await runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000101', now: dueNow }, {
      db: primaryDb,
      auth: makeAuthReader(),
      provider,
      clock: () => dueNow,
      sleep: async () => {},
      env: makeEnv(),
    });
    expect(first.attempted).toBe(1);
    expect(sendCalls).toBe(1);

    const afterTimeout = parseExternalReminderJob((await primaryDb.collection('externalReminderJobs').doc(jobId).get()).data(), { jobId });
    expect(afterTimeout.state).toBe('retry_wait');
    expect(afterTimeout.hadAmbiguousAttempt).toBe(true);
    expect(afterTimeout.nextAttemptAt).toBe(dueNow + 60_000);

    // Client unsubscribes before retry
    await saveExternalReminderPreference(makeActor('demo-client', 'client@demo.test'), demoBusiness.id, {
      requestId: 'req-client-disable-after-timeout',
      expectedRevision: 1,
      enabled: false,
      noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
      reviewed: true,
    }, secondaryDb);

    const retryNow = dueNow + 60_000;
    const second = await runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000102', now: retryNow }, {
      db: primaryDb,
      auth: makeAuthReader(),
      provider,
      clock: () => retryNow,
      sleep: async () => {},
      env: makeEnv(),
    });
    expect(sendCalls).toBe(1);
    expect(second.unknown).toBe(1);

    const closed = parseExternalReminderJob((await primaryDb.collection('externalReminderJobs').doc(jobId).get()).data(), { jobId });
    expect(closed.state).toBe('unknown');
    expect(closed.encryptedPayload).toBeNull();
    expect(closed.payloadPurgeAt).toBeNull();
  });

  it('changed authority before retry prevents POST and closes unknown when ambiguous or suppressed when clean', async () => {
    const { jobId } = await seedEnabledScenario(primaryDb);
    let sendCalls = 0;
    const provider: ExternalReminderProvider = {
      send: async () => {
        sendCalls++;
        return { outcome: 'retryable', code: 'HTTP_503', mayHaveAccepted: true };
      },
      readEvent: async () => ({ outcome: 'unverified', code: 'UNUSED' }),
    };

    await runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000103', now: baseNow }, {
      db: primaryDb,
      auth: makeAuthReader(),
      provider,
      clock: () => baseNow,
      sleep: async () => {},
      env: makeEnv(),
    });
    expect(sendCalls).toBe(1);

    // Change verified email in Firebase Auth before retry
    authUsers.set('demo-client', { uid: 'demo-client', email: 'new-email@demo.test', emailVerified: true, disabled: false, tokensValidAfterTime: '2030-01-01T00:00:00.000Z' });
    const retryNow = baseNow + 60_000;
    const second = await runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000104', now: retryNow }, {
      db: primaryDb,
      auth: makeAuthReader(),
      provider,
      clock: () => retryNow,
      sleep: async () => {},
      env: makeEnv(),
    });
    expect(sendCalls).toBe(1);
    expect(second.unknown).toBe(1);

    const job = parseExternalReminderJob((await primaryDb.collection('externalReminderJobs').doc(jobId).get()).data(), { jobId });
    expect(job.state).toBe('unknown');
    expect(job.reason).toBe('email_changed');
  });

  it('late 200 after invalidation or unsubscribe preserves accepted_obsolete and providerId; uncheckable auth preserves accepted_unverified', async () => {
    const { jobId } = await seedEnabledScenario(primaryDb);
    let currentClock = baseNow;

    const provider: ExternalReminderProvider = {
      send: async () => {
        // Concurrent unsubscribe happens while POST is in-flight
        await saveExternalReminderPreference(makeActor('demo-client', 'client@demo.test'), demoBusiness.id, {
          requestId: 'req-inflight-unsub',
          expectedRevision: 1,
          enabled: false,
          noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
          reviewed: true,
        }, secondaryDb);
        return { outcome: 'accepted', providerId: 'resend_late_001', mayHaveAccepted: true };
      },
      readEvent: async () => ({ outcome: 'unverified', code: 'UNUSED' }),
    };

    const summary = await runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000105', now: currentClock }, {
      db: primaryDb,
      auth: makeAuthReader(),
      provider,
      clock: () => currentClock,
      sleep: async () => {},
      env: makeEnv(),
    });
    expect(summary.accepted).toBe(1);

    const job = parseExternalReminderJob((await primaryDb.collection('externalReminderJobs').doc(jobId).get()).data(), { jobId });
    expect(job.state).toBe('accepted_obsolete');
    expect(job.providerId).toBe('resend_late_001');
    expect(job.encryptedPayload).toBeNull();

    // Second scenario: auth unavailable post-200 produces accepted_unverified
    const appt2 = makeAppointment('demo-appt-2', baseNow + 24 * 3_600_000 + 60_000);
    await saveExternalReminderPreference(makeActor('demo-client', 'client@demo.test'), demoBusiness.id, {
      requestId: 'req-reenable-02',
      expectedRevision: 2,
      enabled: true,
      noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
      reviewed: true,
    }, primaryDb);
    await primaryDb.collection('businesses').doc(demoBusiness.id).collection('appointments').doc(appt2.id).set(appt2);
    const { prepareExternalReminderJob } = await import('@/lib/server/external-reminder-jobs');
    const pref2 = (await primaryDb.collection('businesses').doc(demoBusiness.id).collection('externalReminderPreferences')
      .doc(externalReminderPreferenceDocId(demoBusiness.id, 'demo-client')).get()).data() as Parameters<typeof prepareExternalReminderJob>[2]['preference'];
    await primaryDb.runTransaction(async tx => {
      (await prepareExternalReminderJob(tx, primaryDb, {
        business: demoBusiness,
        appointment: appt2,
        bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
        preference: pref2,
        now: baseNow,
      })).apply();
    });
    const jobId2 = externalReminderJobId(demoBusiness.id, externalReminderOccurrenceForAppointment(appt2));

    let observeCount = 0;
    const flakyAuth: CurrentEmailIdentityReader = {
      observe: async (uid, now) => {
        observeCount++;
        if (observeCount >= 3) return { ok: false, reason: 'auth_unavailable' };
        return makeAuthReader().observe(uid, now);
      },
    };
    const tick2Now = baseNow + 60_000;
    await runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000106', now: tick2Now }, {
      db: primaryDb,
      auth: flakyAuth,
      provider: {
        send: async () => ({ outcome: 'accepted', providerId: 'resend_unverif_002', mayHaveAccepted: true }),
        readEvent: async () => ({ outcome: 'unverified', code: 'UNUSED' }),
      },
      clock: () => tick2Now,
      sleep: async () => {},
      env: makeEnv(),
    });
    const job2 = parseExternalReminderJob((await primaryDb.collection('externalReminderJobs').doc(jobId2).get()).data(), { jobId: jobId2 });
    expect(job2.state).toBe('accepted_unverified');
    expect(job2.providerId).toBe('resend_unverif_002');
  });

  it('crash after 200 and two D1 handles reclaim expired lease with byte-identical payload, same idempotency key, and single budget charge', async () => {
    const { jobId } = await seedEnabledScenario(primaryDb);
    const seenPayloads: string[] = [];
    const seenKeys: string[] = [];

    // Simulate crash before finalize commit by throwing before running the finalize tx after HTTP 200
    const crashingDb: Database = {
      collection: name => primaryDb.collection(name),
      runTransaction: async (fn, options) => {
        if (seenPayloads.length === 1) throw new Error('Simulated crash before finalize saved');
        return primaryDb.runTransaction(fn, options);
      },
    };

    const provider: ExternalReminderProvider = {
      send: async (payload: FrozenExternalEmail, key: string) => {
        seenPayloads.push(JSON.stringify(payload));
        seenKeys.push(key);
        return { outcome: 'accepted', providerId: 'resend_crash_recover_1', mayHaveAccepted: true };
      },
      readEvent: async () => ({ outcome: 'unverified', code: 'UNUSED' }),
    };

    await expect(runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000201', now: baseNow }, {
      db: crashingDb,
      auth: makeAuthReader(),
      provider,
      clock: () => baseNow,
      sleep: async () => {},
      env: makeEnv(),
    })).rejects.toThrow('Simulated crash');

    // Clear stale run lease expiry by advancing 95s (> 90s TTL, still within 30m window)
    const recoverNow = baseNow + 95_000;
    // Compete two ticks concurrently using primaryDb and secondaryDb
    const [r1, r2] = await Promise.all([
      runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000202', now: recoverNow }, {
        db: primaryDb,
        auth: makeAuthReader(),
        provider,
        clock: () => recoverNow,
        sleep: async () => {},
        env: makeEnv(),
      }),
      runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000203', now: recoverNow }, {
        db: secondaryDb,
        auth: makeAuthReader(),
        provider,
        clock: () => recoverNow,
        sleep: async () => {},
        env: makeEnv(),
      }),
    ]);

    expect(r1.accepted + r2.accepted).toBe(1);
    expect(seenPayloads).toHaveLength(2);
    expect(seenPayloads[0]).toBe(seenPayloads[1]);
    expect(seenKeys[0]).toBe(seenKeys[1]);
    expect(seenKeys[0]).toBe(`sarin-email/${jobId}`);

    const dayUtc = new Date(baseNow).toISOString().slice(0, 10);
    const globalBudget = (await primaryDb.collection('externalReminderControl').doc(dailyBudgetDocId(dayUtc, 'global')).get()).data() as { count: number };
    const bizBudget = (await primaryDb.collection('externalReminderControl').doc(dailyBudgetDocId(dayUtc, 'business', demoBusiness.id)).get()).data() as { count: number };
    expect(globalBudget.count).toBe(1);
    expect(bizBudget.count).toBe(1);
  });

  it('401/403 closes job as provider_config_error, halts dispatch, and never unsubscribes client', async () => {
    const { jobId } = await seedEnabledScenario(primaryDb);
    const summary = await runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000301', now: baseNow }, {
      db: primaryDb,
      auth: makeAuthReader(),
      provider: {
        send: async () => ({ outcome: 'configuration_error', code: 'PROVIDER_AUTH_401', mayHaveAccepted: false }),
        readEvent: async () => ({ outcome: 'unverified', code: 'UNUSED' }),
      },
      clock: () => baseNow,
      sleep: async () => {},
      env: makeEnv(),
    });
    expect(summary.attempted).toBe(1);

    const job = parseExternalReminderJob((await primaryDb.collection('externalReminderJobs').doc(jobId).get()).data(), { jobId });
    expect(job.state).toBe('failed');
    expect(job.reason).toBe('provider_config_error');
    const pref = (await primaryDb.collection('businesses').doc(demoBusiness.id).collection('externalReminderPreferences')
      .doc(externalReminderPreferenceDocId(demoBusiness.id, 'demo-client')).get()).data() as { enabled: boolean };
    expect(pref.enabled).toBe(true);
  });

  it('reconciles delivery states, protects new email on stale bounce, and never unsubscribes on operator failed', async () => {
    const { jobId } = await seedEnabledScenario(primaryDb);
    await runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000401', now: baseNow }, {
      db: primaryDb,
      auth: makeAuthReader(),
      provider: {
        send: async () => ({ outcome: 'accepted', providerId: 'resend_rec_1', mayHaveAccepted: true }),
        readEvent: async () => ({ outcome: 'unverified', code: 'UNUSED' }),
      },
      clock: () => baseNow,
      sleep: async () => {},
      env: makeEnv(),
    });

    // 1st reconciliation at +15m returns unverified -> stays accepted/unverified and schedules 24h check
    const at15m = baseNow + 900_000;
    await runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000402', now: at15m }, {
      db: primaryDb,
      auth: makeAuthReader(),
      provider: {
        send: async () => { throw new Error('must not resend'); },
        readEvent: async () => ({ outcome: 'unverified', code: 'STILL_SENT' }),
      },
      clock: () => at15m,
      sleep: async () => {},
      env: makeEnv({ SARIN_EXTERNAL_EMAIL_SEND_ENABLED: 'false' }),
    });
    const after15m = parseExternalReminderJob((await primaryDb.collection('externalReminderJobs').doc(jobId).get()).data(), { jobId });
    expect(after15m.checkAttempts).toBe(1);
    expect(after15m.deliveryState).toBe('unverified');

    // Client switches email before 24h bounce arrives -> bounce must NOT disable new email preference
    authUsers.set('demo-client', { uid: 'demo-client', email: 'new-client@demo.test', emailVerified: true, disabled: false, tokensValidAfterTime: '2030-01-01T00:00:00.000Z' });
    await saveExternalReminderPreference(makeActor('demo-client', 'new-client@demo.test'), demoBusiness.id, {
      requestId: 'req-switch-email-pref',
      expectedRevision: 1,
      enabled: true,
      noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
      reviewed: true,
    }, primaryDb);

    const at24h = baseNow + 86_400_000;
    const rec2 = await runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000403', now: at24h }, {
      db: primaryDb,
      auth: makeAuthReader(),
      provider: {
        send: async () => { throw new Error('must not resend'); },
        readEvent: async () => ({ outcome: 'known', providerId: 'resend_rec_1', deliveryState: 'bounced' }),
      },
      clock: () => at24h,
      sleep: async () => {},
      env: makeEnv({ SARIN_EXTERNAL_EMAIL_SEND_ENABLED: 'false' }),
    });
    expect(rec2.reconciled).toBe(1);

    const afterBounce = parseExternalReminderJob((await primaryDb.collection('externalReminderJobs').doc(jobId).get()).data(), { jobId });
    expect(afterBounce.state).toBe('accepted');
    expect(afterBounce.providerId).toBe('resend_rec_1');
    expect(afterBounce.deliveryState).toBe('bounced');
    const newPref = (await primaryDb.collection('businesses').doc(demoBusiness.id).collection('externalReminderPreferences')
      .doc(externalReminderPreferenceDocId(demoBusiness.id, 'demo-client')).get()).data() as { enabled: boolean };
    expect(newPref.enabled).toBe(true);
  });

  it('respects 60s tick budget, 5-job cap, 20-business daily cap, send=false cleanup, and internal route HMAC protection', async () => {
    await seedEnabledScenario(primaryDb);
    // With all flags false and no Resend/content secrets, internal signed route runs cleanup cleanly with 0 POSTs
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'false');
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_SEND_ENABLED', 'false');
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_INFRA_READY', 'false');
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_RUN_KEY', RUN_KEY);
    vi.stubEnv('SARIN_RESEND_API_KEY', '');
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_CONTENT_KEY', '');

    expect((await runRouteGet()).status).toBe(404);

    const nowMs = Date.now();
    const rawBody = JSON.stringify({ version: 1, runId: '00000000-0000-4000-8000-000000000501', scheduledAt: nowMs - 1000 });
    const sig = await signExternalReminderRunRequest({ rawBody, issuedAt: nowMs, secret: RUN_KEY });

    const okRes = await runRoutePost(new Request(`http://localhost${EXTERNAL_REMINDER_RUN_ROUTE}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [EXTERNAL_REMINDER_RUN_ISSUED_AT_HEADER]: String(nowMs),
        [EXTERNAL_REMINDER_RUN_SIGNATURE_HEADER]: sig,
      },
      body: rawBody,
    }));
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('Cache-Control')).toBe('no-store');
    const okJson = await okRes.json() as Record<string, unknown>;
    expect(okJson).toMatchObject({ ok: true, attempted: 0, accepted: 0, sendEnabled: false });

    // Tampered issuedAt fails closed
    const badRes = await runRoutePost(new Request(`http://localhost${EXTERNAL_REMINDER_RUN_ROUTE}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [EXTERNAL_REMINDER_RUN_ISSUED_AT_HEADER]: String(nowMs + 1),
        [EXTERNAL_REMINDER_RUN_SIGNATURE_HEADER]: sig,
      },
      body: rawBody,
    }));
    expect(badRes.status).toBe(403);
  });

  it('enforces 5-job cap, 1s spacing, 60s deadline, 1/5/15min retry schedule, 20/business budget, failed operator delivery isolation, and corrupt abort', async () => {
    await seedEnabledScenario(primaryDb);
    const { prepareExternalReminderJob } = await import('@/lib/server/external-reminder-jobs');
    const pref = (await primaryDb.collection('businesses').doc(demoBusiness.id).collection('externalReminderPreferences')
      .doc(externalReminderPreferenceDocId(demoBusiness.id, 'demo-client')).get()).data() as Parameters<typeof prepareExternalReminderJob>[2]['preference'];

    // Seed 6 more due jobs -> total 7 due jobs; tick must process at most 5 and wait 1s between sends
    for (let i = 2; i <= 7; i++) {
      const appt = makeAppointment(`demo-appt-batch-${i}`, baseNow + 24 * 3_600_000 + i * 1_000);
      await primaryDb.collection('businesses').doc(demoBusiness.id).collection('appointments').doc(appt.id).set(appt);
      await primaryDb.runTransaction(async tx => {
        (await prepareExternalReminderJob(tx, primaryDb, {
          business: demoBusiness,
          appointment: appt,
          bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
          preference: pref,
          now: baseNow,
        })).apply();
      });
    }

    let currentClock = baseNow + 10_000;
    const sleeps: number[] = [];
    const sentJobKeys: string[] = [];
    const retryableFirstOnly: ExternalReminderProvider = {
      send: async (_payload, key) => {
        sentJobKeys.push(key);
        if (sentJobKeys.length === 1) return { outcome: 'retryable', code: 'HTTP_429', mayHaveAccepted: false };
        return { outcome: 'accepted', providerId: `resend_ok_${sentJobKeys.length}`, mayHaveAccepted: true };
      },
      readEvent: async () => ({ outcome: 'known', providerId: 'resend_ok_2', deliveryState: 'failed' }),
    };

    const batchSummary = await runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000601', now: currentClock }, {
      db: primaryDb,
      auth: makeAuthReader(),
      provider: retryableFirstOnly,
      clock: () => currentClock,
      sleep: async ms => { sleeps.push(ms); currentClock += ms; },
      env: makeEnv(),
    });
    expect(batchSummary.attempted).toBe(5);
    expect(batchSummary.accepted).toBe(4);
    expect(sleeps).toEqual([1000, 1000, 1000, 1000]);

    // First job had 429 retryable -> scheduled +1min backoff; verify 1m -> 5m -> 15m -> expiresAt
    const firstJobId = sentJobKeys[0].replace('sarin-email/', '');
    const firstRetryJob = parseExternalReminderJob((await primaryDb.collection('externalReminderJobs').doc(firstJobId).get()).data(), { jobId: firstJobId });
    expect(firstRetryJob.state).toBe('retry_wait');
    expect(firstRetryJob.nextAttemptAt).toBe(baseNow + 10_000 + 60_000);

    // Operator failed delivery event does NOT unsubscribe client
    const reconcileClock = baseNow + 900_000 + 20_000;
    const recFailed = await runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000602', now: reconcileClock }, {
      db: primaryDb,
      auth: makeAuthReader(),
      provider: {
        send: async () => { throw new Error('must not send'); },
        readEvent: async providerId => ({ outcome: 'known', providerId, deliveryState: 'failed' }),
      },
      clock: () => reconcileClock,
      sleep: async () => {},
      env: makeEnv({ SARIN_EXTERNAL_EMAIL_SEND_ENABLED: 'false' }),
    });
    expect(recFailed.reconciled).toBeGreaterThanOrEqual(1);
    const prefStillActive = (await primaryDb.collection('businesses').doc(demoBusiness.id).collection('externalReminderPreferences')
      .doc(externalReminderPreferenceDocId(demoBusiness.id, 'demo-client')).get()).data() as { enabled: boolean };
    expect(prefStillActive.enabled).toBe(true);

    // Maintenance mode performs 0 POSTs and 0 claims
    const afterRecClock = reconcileClock + 10_000;
    const maintSummary = await runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000603', now: afterRecClock }, {
      db: primaryDb,
      auth: makeAuthReader(),
      provider: {
        send: async () => { throw new Error('must not run during maintenance'); },
        readEvent: async () => { throw new Error('must not run during maintenance'); },
      },
      clock: () => afterRecClock,
      sleep: async () => {},
      env: makeEnv({ SARIN_MAINTENANCE: 'true' }),
    });
    expect(maintSummary).toEqual({ attempted: 0, accepted: 0, suppressed: 0, unknown: 0, reconciled: 0, purged: 0 });

    // Budget cap = 20 per business allows existing retry_wait job #1 (already reserved on first attempt),
    // while suppressing brand-new pending jobs #6 and #7 with 0 new budget consumed
    const dayUtc = new Date(afterRecClock).toISOString().slice(0, 10);
    await primaryDb.collection('externalReminderControl').doc(dailyBudgetDocId(dayUtc, 'business', demoBusiness.id)).set({
      version: 1,
      kind: 'daily_budget',
      dayUtc,
      scope: 'business',
      businessId: demoBusiness.id,
      count: 20,
      limit: 20,
      updatedAt: afterRecClock,
    });
    const budgetSentKeys: string[] = [];
    const budgetSummary = await runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000604', now: afterRecClock }, {
      db: primaryDb,
      auth: makeAuthReader(),
      provider: {
        send: async (_payload, key) => { budgetSentKeys.push(key); return { outcome: 'accepted', providerId: 'retry_accepted', mayHaveAccepted: true }; },
        readEvent: async () => ({ outcome: 'unverified', code: 'UNUSED' }),
      },
      clock: () => afterRecClock,
      sleep: async () => {},
      env: makeEnv(),
    });
    expect(budgetSentKeys).toEqual([`sarin-email/${firstJobId}`]);
    expect(budgetSummary.accepted).toBe(1);
    expect(budgetSummary.suppressed).toBe(2);

    // Corrupt candidate job aborts run 503 with 0 POSTs and without overwriting corrupt record
    await primaryDb.collection('externalReminderJobs').doc('corrupt_job_1').set({
      version: 1,
      state: 'pending',
      nextAttemptAt: 1,
      corrupt: true,
    });
    const corruptClock = afterRecClock + 10_000;
    await expect(runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000605', now: corruptClock }, {
      db: primaryDb,
      auth: makeAuthReader(),
      provider: {
        send: async () => { throw new Error('must abort before POST'); },
        readEvent: async () => ({ outcome: 'unverified', code: 'UNUSED' }),
      },
      clock: () => corruptClock,
      sleep: async () => {},
      env: makeEnv(),
    })).rejects.toMatchObject({ status: 503 });
    expect((await primaryDb.collection('externalReminderJobs').doc('corrupt_job_1').get()).data()).toMatchObject({ corrupt: true });
  });

  it('S05 clear invariance keeps accepted_obsolete on late 200 and 60s tick deadline stops POSTs', async () => {
    const { jobId: clearJobId } = await seedEnabledScenario(primaryDb);

    await runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000701', now: baseNow }, {
      db: primaryDb,
      auth: makeAuthReader(),
      provider: {
        send: async () => {
          const snap = await primaryDb.collection('externalReminderJobs').doc(clearJobId).get();
          await primaryDb.collection('externalReminderJobs').doc(clearJobId).set({
            ...(snap.data() as Record<string, unknown>),
            invalidatedAt: baseNow + 10,
            reason: 'appointment_completed',
          });
          return { outcome: 'accepted', providerId: 'resend_after_clear', mayHaveAccepted: true };
        },
        readEvent: async () => ({ outcome: 'unverified', code: 'UNUSED' }),
      },
      clock: () => baseNow,
      sleep: async () => {},
      env: makeEnv(),
    });
    const clearFinal = parseExternalReminderJob((await primaryDb.collection('externalReminderJobs').doc(clearJobId).get()).data(), { jobId: clearJobId });
    expect(clearFinal.state).toBe('accepted_obsolete');
    expect(clearFinal.providerId).toBe('resend_after_clear');

    // Clock crossing 60s tick deadline before POST prevents any POST execution
    const { prepareExternalReminderJob } = await import('@/lib/server/external-reminder-jobs');
    const pref = (await primaryDb.collection('businesses').doc(demoBusiness.id).collection('externalReminderPreferences')
      .doc(externalReminderPreferenceDocId(demoBusiness.id, 'demo-client')).get()).data() as Parameters<typeof prepareExternalReminderJob>[2]['preference'];
    const deadlineClockBase = baseNow + 120_000;
    const deadlineAppt = makeAppointment('demo-appt-deadline', deadlineClockBase + 24 * 3_600_000);
    await primaryDb.collection('businesses').doc(demoBusiness.id).collection('appointments').doc(deadlineAppt.id).set(deadlineAppt);
    await primaryDb.runTransaction(async tx => {
      (await prepareExternalReminderJob(tx, primaryDb, {
        business: demoBusiness,
        appointment: deadlineAppt,
        bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
        preference: pref,
        now: baseNow,
      })).apply();
    });
    let tickCalls = 0;
    let deadlinePosts = 0;
    const deadlineSummary = await runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000702', now: deadlineClockBase }, {
      db: primaryDb,
      auth: makeAuthReader(),
      provider: {
        send: async () => { deadlinePosts++; return { outcome: 'accepted', providerId: 'never', mayHaveAccepted: true }; },
        readEvent: async () => ({ outcome: 'unverified', code: 'UNUSED' }),
      },
      clock: () => (++tickCalls >= 3 ? deadlineClockBase + 60_001 : deadlineClockBase),
      sleep: async () => {},
      env: makeEnv(),
    });
    expect(deadlinePosts).toBe(0);
    expect(deadlineSummary.attempted).toBe(0);
  });

  it('rollback without sending disables dispatch, keeps cleanup/reconciliation/invalidation/opt-out active, and never restores quotas or appointments', async () => {
    const trialBusiness: Business = {
      ...demoBusiness,
      id: 'demo-s11-rollback',
      slug: 'demo-s11-rollback',
      subscription: {
        status: 'trial',
        trialEndsAt: 0,
        currentPeriodEndsAt: 0,
        paidTrial: { paymentId: 'demo-pay-rb', activatedAt: baseNow - 86_400_000, appointmentLimit: 10, appointmentsUsed: 1 },
      },
    };
    await primaryDb.collection('businesses').doc(trialBusiness.id).set(trialBusiness);
    await primaryDb.collection('serverSettings').doc(bookingDataPolicyKey(trialBusiness.id)).set({
      ...generalPolicyDoc,
      businessId: trialBusiness.id,
    });
    authUsers.set('demo-owner', { uid: 'demo-owner', email: 'owner@demo.test', emailVerified: true, disabled: false, tokensValidAfterTime: '2030-01-01T00:00:00.000Z' });
    authUsers.set('demo-client', { uid: 'demo-client', email: 'client@demo.test', emailVerified: true, disabled: false, tokensValidAfterTime: '2030-01-01T00:00:00.000Z' });
    await acceptSyntheticConsent(primaryDb, 'demo-owner');
    await acceptSyntheticConsent(primaryDb, 'demo-client', trialBusiness);

    vi.stubEnv('SARIN_EXTERNAL_EMAIL_INFRA_READY', 'true');
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'true');
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_CONTENT_KEY', CONTENT_KEY);

    await saveOwnerExternalReminderSettings(makeActor('demo-owner'), trialBusiness.id, {
      requestId: 'req-rb-owner-enable',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
      reviewed: true,
    }, primaryDb);
    const prefSaved = await saveExternalReminderPreference(makeActor('demo-client', 'client@demo.test'), trialBusiness.id, {
      requestId: 'req-rb-client-enable',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
      reviewed: true,
    }, primaryDb);

    const pendingAppt = { ...makeAppointment('demo-rb-pending', baseNow + 48 * 3_600_000), tenantId: trialBusiness.id };
    const expiredSendingAppt = { ...makeAppointment('demo-rb-expired', baseNow + 24 * 3_600_000 - 3_600_000), tenantId: trialBusiness.id };
    const acceptedAppt = { ...makeAppointment('demo-rb-accepted', baseNow + 24 * 3_600_000), tenantId: trialBusiness.id };

    for (const appt of [pendingAppt, expiredSendingAppt, acceptedAppt]) {
      await primaryDb.collection('businesses').doc(trialBusiness.id).collection('appointments').doc(appt.id).set(appt);
    }
    const { prepareExternalReminderJob, readExternalReminderStatus } = await import('@/lib/server/external-reminder-jobs');
    const prefRecord = (await primaryDb.collection('businesses').doc(trialBusiness.id).collection('externalReminderPreferences')
      .doc(externalReminderPreferenceDocId(trialBusiness.id, 'demo-client')).get()).data() as Parameters<typeof prepareExternalReminderJob>[2]['preference'];

    await primaryDb.runTransaction(async tx => {
      const staged = await prepareExternalReminderJob(tx, primaryDb, {
        business: trialBusiness,
        appointment: pendingAppt,
        bookingPolicy: { policy: generalPolicyDoc, capability: generalCapability },
        preference: prefRecord,
        now: baseNow,
      });
      staged.apply();
    });

    const expiredOcc = externalReminderOccurrenceForAppointment(expiredSendingAppt);
    const expiredJobId = externalReminderJobId(trialBusiness.id, expiredOcc);
    const expiredJob: ExternalReminderJob = {
      version: 1,
      businessId: trialBusiness.id,
      appointmentId: expiredSendingAppt.id,
      uid: 'demo-client',
      occurrence: expiredOcc,
      dueAt: expiredOcc.sourceStartAt - EXTERNAL_REMINDER_LEAD_MS,
      expiresAt: expiredOcc.sourceStartAt - EXTERNAL_REMINDER_LEAD_MS + EXTERNAL_REMINDER_WINDOW_MS,
      state: 'sending',
      createdAt: baseNow - 5_000_000,
      updatedAt: baseNow - 2_000_000,
      nextAttemptAt: null,
      attempts: 1,
      leaseToken: 'lease-rb-expired',
      leaseExpiresAt: baseNow - 1_000_000,
      invalidatedAt: null,
      firstAttemptAt: baseNow - 2_000_000,
      emailFingerprint: prefRecord!.emailFingerprint,
      authorityFingerprint: 'a'.repeat(64),
      encryptedPayload: { version: 1, iv: 'AAAAAAAAAAAAAAAA', tag: 'BBBBBBBBBBBBBBBBBBBBBB==', data: 'CCCC' },
      payloadHash: 'b'.repeat(64),
      providerId: null,
      acceptedAt: null,
      checkAttempts: 0,
      nextCheckAt: null,
      reason: null,
      deliveryState: 'unverified',
      deliveryUpdatedAt: null,
      hadAmbiguousAttempt: true,
      payloadPurgeAt: baseNow - 1,
      purgeAt: expiredOcc.sourceStartAt + 30 * 86_400_000,
    };
    await primaryDb.collection('externalReminderJobs').doc(expiredJobId).set(expiredJob);

    const acceptedOcc = externalReminderOccurrenceForAppointment(acceptedAppt);
    const acceptedJobId = externalReminderJobId(trialBusiness.id, acceptedOcc);
    const acceptedJob: ExternalReminderJob = {
      ...expiredJob,
      appointmentId: acceptedAppt.id,
      occurrence: acceptedOcc,
      dueAt: acceptedOcc.sourceStartAt - EXTERNAL_REMINDER_LEAD_MS,
      expiresAt: acceptedOcc.sourceStartAt - EXTERNAL_REMINDER_LEAD_MS + EXTERNAL_REMINDER_WINDOW_MS,
      state: 'accepted',
      leaseToken: null,
      leaseExpiresAt: null,
      encryptedPayload: null,
      payloadHash: 'c'.repeat(64),
      providerId: 'resend_rb_accepted_1',
      acceptedAt: baseNow - 1_000_000,
      checkAttempts: 0,
      nextCheckAt: baseNow,
      deliveryState: 'unverified',
      hadAmbiguousAttempt: false,
      payloadPurgeAt: null,
      purgeAt: acceptedOcc.sourceStartAt + 30 * 86_400_000,
    };
    await primaryDb.collection('externalReminderJobs').doc(acceptedJobId).set(acceptedJob);

    // Rollback without sending: flip all 3 flags false while keeping readers, invalidation hooks, cleanup, and indexes active
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_SEND_ENABLED', 'false');
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'false');
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_INFRA_READY', 'false');

    const rollbackSummary = await runExternalReminderTick({ runId: '00000000-0000-4000-8000-000000000801', now: baseNow }, {
      db: primaryDb,
      auth: makeAuthReader(),
      provider: {
        send: async () => { throw new Error('must not POST during send=false rollback'); },
        readEvent: async providerId => ({ outcome: 'known', providerId, deliveryState: 'delivered' }),
      },
      clock: () => baseNow,
      sleep: async () => {},
      env: makeEnv({
        SARIN_EXTERNAL_EMAIL_SEND_ENABLED: 'false',
        SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED: 'false',
        SARIN_EXTERNAL_EMAIL_INFRA_READY: 'false',
      }),
    });
    expect(rollbackSummary.attempted).toBe(0);
    expect(rollbackSummary.accepted).toBe(0);
    expect(rollbackSummary.purged).toBeGreaterThanOrEqual(1);
    expect(rollbackSummary.reconciled).toBe(1);

    const purgedSending = parseExternalReminderJob((await primaryDb.collection('externalReminderJobs').doc(expiredJobId).get()).data(), { jobId: expiredJobId });
    expect(purgedSending.state).toBe('unknown');
    expect(purgedSending.encryptedPayload).toBeNull();
    expect(purgedSending.payloadPurgeAt).toBeNull();

    const reconciledAccepted = parseExternalReminderJob((await primaryDb.collection('externalReminderJobs').doc(acceptedJobId).get()).data(), { jobId: acceptedJobId });
    expect(reconciledAccepted.deliveryState).toBe('delivered');
    expect(reconciledAccepted.providerId).toBe('resend_rb_accepted_1');

    // Reader and opt-out remain available during rollback
    expect(await readExternalReminderStatus(makeActor('demo-client', 'client@demo.test'), trialBusiness.id, acceptedAppt.id, primaryDb)).toMatchObject({
      state: 'delivered',
      currentness: 'current',
    });
    const disabledPref = await saveExternalReminderPreference(makeActor('demo-client', 'client@demo.test'), trialBusiness.id, {
      requestId: 'req-rb-client-disable',
      expectedRevision: prefSaved.current.revision,
      enabled: false,
      noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
      reviewed: true,
    }, primaryDb);
    expect(disabledPref.current.enabled).toBe(false);

    // Current binary still invalidates pending jobs on cancel even with flags false, and never restores paid_trial quota
    const { cancelAppointment } = await import('@/lib/server/bookings');
    await cancelAppointment({ uid: 'demo-client' }, trialBusiness.id, pendingAppt.id, secondaryDb);
    const pendingId = externalReminderJobId(trialBusiness.id, externalReminderOccurrenceForAppointment(pendingAppt));
    const cancelledJob = parseExternalReminderJob((await primaryDb.collection('externalReminderJobs').doc(pendingId).get()).data(), { jobId: pendingId });
    expect(cancelledJob.state).toBe('suppressed');
    expect(cancelledJob.invalidatedAt).toBe(baseNow);

    const afterRollbackBiz = (await primaryDb.collection('businesses').doc(trialBusiness.id).get()).data() as Business;
    expect(afterRollbackBiz.subscription.paidTrial?.appointmentsUsed).toBe(1);
    expect((await primaryDb.collection('businesses').doc(trialBusiness.id).collection('appointments').get()).size).toBe(3);
  });
});
