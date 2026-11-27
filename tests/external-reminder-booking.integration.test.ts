import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecodedIdToken } from 'firebase-admin/auth';
import type { Appointment, Business } from '@/types/firestore';
import type { Database, DocumentReference, Transaction } from '@/lib/storage/types';
import { createDataTestRuntime } from '../cloudflare/tests/data-runtime.mjs';
import { createCloudflareDatabase, StorageError } from '@/lib/storage/database';
import type { DataCommitResult, DataReadResult } from '../shared/data-protocol';
import { privateBusinessDraft, publicBusiness } from '@/lib/server/businesses';
import { bookingDataPolicyKey } from '@/lib/server/booking-data-policy';
import { createAppointment, cancelAppointment } from '@/lib/server/bookings';
import { createAppointmentRescheduleProposal } from '@/lib/server/appointment-rescheduling';
import { createBookingProposal, confirmBookingProposalDetailed } from '@/lib/server/booking-proposals';
import { prepareOwnerReschedule, readOwnerRescheduleSource, confirmOwnerReschedule } from '@/lib/server/owner-rescheduling';
import { updateAppointmentAttendance } from '@/lib/server/appointment-attendance';
import { createOwnerWaitlistOffer, prepareClientWaitlistOffer, confirmClientWaitlistOffer } from '@/lib/server/waitlist-offers';
import { saveExternalReminderPreference } from '@/lib/server/external-reminder-preferences';
import { acceptSyntheticConsent } from './consent-fixtures';
import { subjectAdmin } from './represented-booking-contract';
import { waitlistOffersFixture } from './waitlist-offers-contract';
import { EXTERNAL_REMINDER_NOTICE_VERSION, type ExternalReminderJob } from '../shared/external-appointment-reminders';

const now = Date.parse('2030-01-01T12:00:00Z');
const CONTENT_KEY = Buffer.alloc(32, 4).toString('base64');

const authUsers = vi.hoisted(() => new Map<string, { uid: string; email: string; emailVerified: boolean; disabled: boolean; tokensValidAfterTime?: string }>());

vi.mock('@/lib/firebase/admin', () => ({
  getAdminDb: () => {
    throw new Error('Default DB must not be used in D1 integration tests');
  },
  getAdminAuth: () => ({
    getUser: async (uid: string) => {
      const user = authUsers.get(uid);
      if (!user) throw new Error('missing user');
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

function pauseRead(handle: Database, matches: (path: string) => boolean) {
  let release!: () => void;
  let enter!: () => void;
  let used = false;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const db: Database = {
    collection: name => handle.collection(name),
    runTransaction: (callback, options) => handle.runTransaction(tx => callback(new Proxy(tx, {
      get(target, key) {
        if (key === 'get') {
          return async (ref: DocumentReference) => {
            const val = await target.get(ref);
            if (!used && matches(ref.path)) {
              used = true;
              enter();
              await resume;
            }
            return val;
          };
        }
        return Reflect.get(target, key);
      },
    }) as Transaction), options),
  };
  return { db, entered, release };
}

function makeActor(uid: string): DecodedIdToken {
  return {
    uid,
    aud: 'demo-project',
    auth_time: Math.floor((now - 60_000) / 1000),
    exp: Math.floor((now + 3_600_000) / 1000),
    iat: Math.floor((now - 60_000) / 1000),
    iss: 'https://securetoken.google.com/demo-project',
    sub: uid,
    firebase: { identities: {}, sign_in_provider: 'password' },
    email: uid === 'demo-owner' ? 'owner@Demo.Test' : `${uid}@Demo.Test`,
    email_verified: true,
  } as DecodedIdToken;
}

const demoBusiness: Business = {
  ...privateBusinessDraft({ uid: 'demo-owner', email: 'owner@demo.test' }, now - 86_400_000),
  id: 'demo-s11-d1',
  slug: 'demo-s11-d1',
  name: 'Salon D1',
  category: 'Estetica',
  phoneWhatsApp: '+573001112233',
  subscription: {
    status: 'trial',
    trialEndsAt: 0,
    currentPeriodEndsAt: 0,
    paidTrial: { paymentId: 'demo-pay', activatedAt: now - 86_400_000, appointmentLimit: 10, appointmentsUsed: 0 },
  },
  sarinConfig: { onboardingCompleted: true, tone: 'Claro', customRules: '', intakeFields: [] },
  resources: [{ id: 'demo-chair', name: 'Silla', active: true }],
  services: [{ id: 'demo-cut', name: 'Corte', durationMinutes: 30, bufferMinutes: 15, price: 30000, resourceIds: ['demo-chair'] }],
  weeklySchedule: {
    1: { isOpen: true, intervals: [{ start: '09:00', end: '17:00' }] },
    2: { isOpen: true, intervals: [{ start: '09:00', end: '17:00' }] },
  },
};

async function seedD1Scenario(db: Database, businessOverrides: Partial<Business> = {}) {
  const business: Business = { ...demoBusiness, ...businessOverrides };
  await db.collection('businesses').doc(business.id).set(business);
  await db.collection('publicBusinesses').doc(business.slug).set(publicBusiness(business));
  await db.collection('serverSettings').doc(bookingDataPolicyKey(business.id)).set({
    version: 1,
    businessId: business.id,
    revision: 1,
    dataMode: 'general',
    representedMinorsEnabled: false,
    reason: 'general_booking',
    updatedAt: now - 1000,
    updatedBy: 'demo-admin',
  });
  await db.collection('businesses').doc(business.id).collection('externalReminderSettings').doc('current').set({
    version: 1,
    businessId: business.id,
    revision: 1,
    enabled: true,
    updatedAt: now - 1000,
    ownerUid: business.ownerUid,
    noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
  });
  for (const uid of ['demo-owner', 'demo-client', 'demo-other-client']) {
    await acceptSyntheticConsent(db, uid, business);
  }
  await saveExternalReminderPreference(makeActor('demo-client'), business.id, {
    requestId: `pref-${business.id}-client`,
    expectedRevision: 0,
    enabled: true,
    noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
    reviewed: true,
  }, db);
  return business;
}

beforeEach(async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now);
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_INFRA_READY', 'true');
  vi.stubEnv('SARIN_EXTERNAL_EMAIL_CONTENT_KEY', CONTENT_KEY);
  vi.stubEnv('SUPERADMIN_UID', subjectAdmin.uid);
  authUsers.clear();
  for (const uid of ['demo-owner', 'demo-client', 'demo-other-client']) {
    authUsers.set(uid, {
      uid,
      email: uid === 'demo-owner' ? 'owner@Demo.Test' : `${uid}@Demo.Test`,
      emailVerified: true,
      disabled: false,
      tokensValidAfterTime: new Date(now - 3_600_000).toUTCString(),
    });
  }
  runtime = await createDataTestRuntime();
  await runtime.db.exec(readFileSync('cloudflare/migrations/0012_external_appointment_reminders.sql', 'utf8').replace(/^--.*$/gm, '').replace(/\r?\n/g, ' '));
  primaryDb = connect(runtime);
  secondaryDb = connect(runtime);
}, 30000);

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await runtime?.dispose();
});

describe('external reminder booking D1 integration', () => {
  it('two handles: cancel before claim produces 0 POST, replay after cancel never re-arms', async () => {
    const business = await seedD1Scenario(primaryDb);
    const appt = await createAppointment({ uid: 'demo-client', name: 'Cliente', email: 'demo-client@demo.test' }, business.id, {
      dateKey: '2030-01-07',
      startTimeStr: '09:00',
      serviceId: 'demo-cut',
      resourceId: 'demo-chair',
      clientPhone: '573001112233',
      intakeAnswers: {},
    }, 'demo-req-cancel', primaryDb);

    const jobsBefore = await primaryDb.collection('externalReminderJobs').get();
    expect(jobsBefore.size).toBe(1);
    const jobBefore = jobsBefore.docs[0].data() as ExternalReminderJob;
    expect(jobBefore.state).toBe('pending');

    // Cancel on secondary handle
    const cancelled = await cancelAppointment({ uid: 'demo-client' }, business.id, appt.id, secondaryDb);
    expect(cancelled.status).toBe('cancelled_by_client');

    // Claim attempt on primary handle observes suppressed job -> 0 POSTs
    let postCalls = 0;
    await primaryDb.runTransaction(async tx => {
      const doc = await tx.get(primaryDb.collection('externalReminderJobs').doc(jobsBefore.docs[0].id));
      const job = doc.data() as ExternalReminderJob;
      expect(job.state).toBe('suppressed');
      expect(job.invalidatedAt).toBe(now);
      if (job.state === 'pending') postCalls++;
    });
    expect(postCalls).toBe(0);

    // Replay of createAppointment returns cancelled appointment without re-arming job
    const replayed = await createAppointment({ uid: 'demo-client', name: 'Cliente', email: 'demo-client@demo.test' }, business.id, {
      dateKey: '2030-01-07',
      startTimeStr: '09:00',
      serviceId: 'demo-cut',
      resourceId: 'demo-chair',
      clientPhone: '573001112233',
      intakeAnswers: {},
    }, 'demo-req-cancel', primaryDb);
    expect(replayed.id).toBe(appt.id);
    const jobsAfterReplay = await primaryDb.collection('externalReminderJobs').get();
    expect(jobsAfterReplay.size).toBe(1);
    expect((jobsAfterReplay.docs[0].data() as ExternalReminderJob).state).toBe('suppressed');
  }, 60000);

  it('client and owner rescheduling invalidate old job, create new occurrence ID, and replay creates no duplicate job or quota', async () => {
    const business = await seedD1Scenario(primaryDb);
    const proposal = await createBookingProposal({ uid: 'demo-client', name: 'Cliente', email: 'demo-client@demo.test' }, business.id, {
      dateKey: '2030-01-07',
      startTimeStr: '09:00',
      serviceId: 'demo-cut',
      resourceId: 'demo-chair',
    }, 'demo-prop-1', primaryDb);
    const { appointment } = await confirmBookingProposalDetailed({ uid: 'demo-client' }, business.id, proposal.id, { clientPhone: '573001112233', intakeAnswers: {} }, primaryDb);
    const firstJobDocs = (await primaryDb.collection('externalReminderJobs').get()).docs;
    expect(firstJobDocs).toHaveLength(1);
    const firstJobId = firstJobDocs[0].id;

    // Client reschedule
    const resProp = await createAppointmentRescheduleProposal({ uid: 'demo-client' }, business.id, {
      appointmentId: appointment.id,
      sourceRevision: 0,
      requestId: 'demo-res-client',
      selection: { dateKey: '2030-01-07', startTimeStr: '10:00', resourceId: 'demo-chair' },
    }, secondaryDb);
    const resConfirm = await confirmBookingProposalDetailed({ uid: 'demo-client' }, business.id, resProp.id, { clientPhone: null, intakeAnswers: {} }, secondaryDb);
    expect(resConfirm.appointment.rescheduleRevision).toBe(1);

    // Replay client reschedule confirm creates no extra job/quota
    await confirmBookingProposalDetailed({ uid: 'demo-client' }, business.id, resProp.id, { clientPhone: null, intakeAnswers: {} }, primaryDb);
    const jobsAfterClient = await primaryDb.collection('externalReminderJobs').get();
    expect(jobsAfterClient.size).toBe(2);
    const oldAfterClient = jobsAfterClient.docs.find(d => d.id === firstJobId)!.data() as ExternalReminderJob;
    const secondJobDoc = jobsAfterClient.docs.find(d => d.id !== firstJobId)!;
    expect(oldAfterClient.state).toBe('suppressed');
    expect((secondJobDoc.data() as ExternalReminderJob).state).toBe('pending');
    expect((secondJobDoc.data() as ExternalReminderJob).occurrence.sourceRevision).toBe(1);
    expect(((await primaryDb.collection('businesses').doc(business.id).get()).data() as Business).subscription.paidTrial?.appointmentsUsed).toBe(1);

    // Owner reschedule
    const source = await readOwnerRescheduleSource({ uid: 'demo-owner' }, business.id, appointment.id, primaryDb);
    const ownerProp = (await prepareOwnerReschedule({ uid: 'demo-owner' }, business.id, appointment.id, {
      ...source.expectation,
      requestId: 'demo-res-owner',
      selection: { dateKey: '2030-01-07', startTimeStr: '11:00', resourceId: 'demo-chair' },
    }, primaryDb)).proposal;
    await confirmOwnerReschedule({ uid: 'demo-owner' }, business.id, ownerProp.id, secondaryDb);
    await confirmOwnerReschedule({ uid: 'demo-owner' }, business.id, ownerProp.id, primaryDb);

    const jobsAfterOwner = await primaryDb.collection('externalReminderJobs').get();
    expect(jobsAfterOwner.size).toBe(3);
    expect((jobsAfterOwner.docs.find(d => d.id === secondJobDoc.id)!.data() as ExternalReminderJob).state).toBe('suppressed');
    const thirdJob = jobsAfterOwner.docs.find(d => d.id !== firstJobId && d.id !== secondJobDoc.id)!.data() as ExternalReminderJob;
    expect(thirdJob.state).toBe('pending');
    expect(thirdJob.occurrence.sourceRevision).toBe(2);
    expect(((await primaryDb.collection('businesses').doc(business.id).get()).data() as Business).subscription.paidTrial?.appointmentsUsed).toBe(1);
  }, 60000);

  it('preserves previous appointment and job on rollback, enforces paid_trial quota=1 race, and invalidates on attendance', async () => {
    const raceBusiness = await seedD1Scenario(primaryDb, {
      id: 'demo-s11-d1-race',
      slug: 'demo-s11-d1-race',
      subscription: {
        status: 'trial',
        trialEndsAt: 0,
        currentPeriodEndsAt: 0,
        paidTrial: { paymentId: 'demo-pay-race', activatedAt: now - 86_400_000, appointmentLimit: 10, appointmentsUsed: 9 },
      },
    });

    // Two competing confirmations for the 10th/last paid_trial slot -> exactly 1 appointment + 1 job (if demo-client wins)
    const [r1, r2] = await Promise.allSettled([
      createAppointment({ uid: 'demo-client', name: 'C1', email: 'demo-client@demo.test' }, raceBusiness.id, {
        dateKey: '2030-01-07', startTimeStr: '09:00', serviceId: 'demo-cut', resourceId: 'demo-chair', clientPhone: '573001112233', intakeAnswers: {},
      }, 'demo-race-1', primaryDb),
      createAppointment({ uid: 'demo-other-client', name: 'C2', email: 'demo-other-client@demo.test' }, raceBusiness.id, {
        dateKey: '2030-01-07', startTimeStr: '10:00', serviceId: 'demo-cut', resourceId: 'demo-chair', clientPhone: '573001112244', intakeAnswers: {},
      }, 'demo-race-2', secondaryDb),
    ]);
    expect([r1, r2].filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect((await primaryDb.collection('businesses').doc(raceBusiness.id).collection('appointments').get()).size).toBe(1);

    // Deterministic rollback & attendance check on demo-s11-d1
    const business = await seedD1Scenario(primaryDb);
    const createdAppt = await createAppointment({ uid: 'demo-client', name: 'C1', email: 'demo-client@demo.test' }, business.id, {
      dateKey: '2030-01-07', startTimeStr: '09:00', serviceId: 'demo-cut', resourceId: 'demo-chair', clientPhone: '573001112233', intakeAnswers: {},
    }, 'demo-appt-roll', primaryDb);
    const jobsForAppt = (await primaryDb.collection('externalReminderJobs').where('businessId', '==', business.id).get()).docs;
    expect(jobsForAppt).toHaveLength(1);
    const jobDoc = jobsForAppt[0];

    const pause = pauseRead(primaryDb, path => Boolean(path?.startsWith('externalReminderJobs/')));
    const resProp = await createAppointmentRescheduleProposal({ uid: 'demo-client' }, business.id, {
      appointmentId: createdAppt.id,
      sourceRevision: 0,
      requestId: 'demo-rollback-res',
      selection: { dateKey: '2030-01-07', startTimeStr: '12:00', resourceId: 'demo-chair' },
    }, secondaryDb);
    const pendingConfirm = confirmBookingProposalDetailed({ uid: 'demo-client' }, business.id, resProp.id, { clientPhone: null, intakeAnswers: {} }, pause.db);
    await pause.entered;
    try {
      await secondaryDb.collection('externalReminderJobs').doc(jobDoc.id).set({ broken: true });
    } finally {
      pause.release();
    }
    await expect(pendingConfirm).rejects.toMatchObject({ status: 503 });
    expect((await secondaryDb.collection('businesses').doc(business.id).collection('appointments').doc(createdAppt.id).get()).data()?.startTimeStr).toBe('09:00');
    await secondaryDb.collection('externalReminderJobs').doc(jobDoc.id).set(jobDoc.data());

    // Attendance completion invalidates job in same transaction; correction does not re-arm
    vi.mocked(Date.now).mockReturnValue(createdAppt.reservedUntilAt);
    await updateAppointmentAttendance({ uid: 'demo-owner' }, business.id, createdAppt.id, {
      requestId: 'demo-att-1',
      expectedRevision: 0,
      expectedRescheduleRevision: 0,
      expectedStatus: 'confirmed',
      status: 'completed',
    }, secondaryDb);
    const afterAtt = (await primaryDb.collection('externalReminderJobs').doc(jobDoc.id).get()).data() as ExternalReminderJob;
    expect(afterAtt.state).toBe('suppressed');
    expect(afterAtt.reason).toBe('appointment_completed');

    await updateAppointmentAttendance({ uid: 'demo-owner' }, business.id, createdAppt.id, {
      requestId: 'demo-att-2',
      expectedRevision: 1,
      expectedRescheduleRevision: 0,
      expectedStatus: 'completed',
      status: 'no_show',
      correctionReason: 'recording_error',
    }, primaryDb);
    const afterCorr = (await primaryDb.collection('externalReminderJobs').doc(jobDoc.id).get()).data() as ExternalReminderJob;
    expect(afterCorr.state).toBe('suppressed');
    expect(afterCorr.invalidatedAt).toBe(createdAppt.reservedUntilAt);
  }, 60000);

  it('composes atomically with S10 waitlist offers and leaves storage untouched when prepare flag is false', async () => {
    const f = await waitlistOffersFixture(primaryDb);
    for (const uid of [f.owner.uid, f.actor.uid, f.secondClient.uid]) {
      authUsers.set(uid, {
        uid,
        email: `${uid}@Demo.Test`,
        emailVerified: true,
        disabled: false,
        tokensValidAfterTime: new Date(now - 3_600_000).toUTCString(),
      });
    }
    await primaryDb.collection('businesses').doc(f.business.id).collection('externalReminderSettings').doc('current').set({
      version: 1,
      businessId: f.business.id,
      revision: 1,
      enabled: true,
      updatedAt: now - 1000,
      ownerUid: f.owner.uid,
      noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
    });
    await saveExternalReminderPreference(makeActor(f.actor.uid), f.business.id, {
      requestId: 'demo-offer-pref',
      expectedRevision: 0,
      enabled: true,
      noticeVersion: EXTERNAL_REMINDER_NOTICE_VERSION,
      reviewed: true,
    }, primaryDb);

    vi.stubEnv('SARIN_WAITLIST_OFFERS_ENABLED', 'true');
    const created = await createOwnerWaitlistOffer(f.owner, f.business.id, f.recordId, {
      requestId: 'demo-offer-create',
      entryId: f.record.request!.id,
      expectedWaitlistRevision: f.record.revision,
      expectedHeadRevision: 0,
      selection: { resourceId: f.business.resources[0].id, startTimeStr: '09:00' },
    }, primaryDb);
    await prepareClientWaitlistOffer(f.actor, f.business.id, created.recovery.offer.id, { requestId: 'demo-offer-prop' }, primaryDb);
    const confirmed = await confirmClientWaitlistOffer(f.actor, f.business.id, created.recovery.offer.id, { clientPhone: '573001112233', intakeAnswers: {} }, secondaryDb);
    expect(confirmed.replayed).toBe(false);
    expect((await primaryDb.collection('externalReminderJobs').get()).size).toBe(1);

    // Replay does not duplicate job
    const replay = await confirmClientWaitlistOffer(f.actor, f.business.id, created.recovery.offer.id, { clientPhone: '573001112233', intakeAnswers: {} }, primaryDb);
    expect(replay.replayed).toBe(true);
    expect((await primaryDb.collection('externalReminderJobs').get()).size).toBe(1);

    // Prepare flag false leaves externalReminderJobs untouched on new booking
    vi.stubEnv('SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'false');
    await createAppointment({ uid: f.secondClient.uid, name: 'Other', email: 'other@demo.test' }, f.business.id, {
      dateKey: '2030-01-08',
      startTimeStr: '09:00',
      serviceId: f.business.services[0].id,
      resourceId: f.business.resources[0].id,
      clientPhone: '573001112244',
      intakeAnswers: {},
    }, 'demo-flag-off-booking', primaryDb);
    expect((await primaryDb.collection('externalReminderJobs').get()).size).toBe(1);
  }, 60000);
});
