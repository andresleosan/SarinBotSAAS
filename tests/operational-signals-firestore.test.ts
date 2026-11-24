import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeApp, deleteApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { initializeTestEnvironment, assertFails, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, deleteDoc, doc, getDoc, getDocs, setDoc, setLogLevel } from 'firebase/firestore';
import type { Database } from '@/lib/storage/types';

vi.mock('@/lib/server/auth', async () => {
  const { HttpError } = await import('@/lib/server/http');
  return {
    isSuperadmin: (uid: string) => Boolean(process.env.SUPERADMIN_UID) && uid === process.env.SUPERADMIN_UID,
    requireUser: async () => ({ uid: process.env.SUPERADMIN_UID || 'demo-admin' }),
    requireSuperadmin: async () => {
      if (!process.env.SUPERADMIN_UID) throw new HttpError(403, 'Forbidden');
      return { uid: process.env.SUPERADMIN_UID };
    },
  };
});

import { DEFAULT_AI_BUDGET_LIMITS } from '@/lib/server/ai-budget';
import {
  getOperationalCollector,
  readOperationalSignalsOverview,
  resetOperationalSignalsForTest,
} from '@/lib/server/operational-signals';
import {
  OPERATIONAL_SIGNALS_DOC_PATH,
  OPERATIONAL_SIGNALS_WORKER_DOC_PATH,
  operationalSignalsOverviewSchema,
  operationalSignalsStateSchema,
  type OperationalSignalsWorker,
} from '../shared/operational-signals';
import { QUOTA_TERMINAL } from '../shared/response-quota-records';

const BASE_TIME = 1_900_000_000_000;
const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

function bogotaDayAndMonth(at: number) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at);
  const part = (type: string) => parts.find(item => item.type === type)!.value;
  const month = `${part('year')}-${part('month')}`;
  return { day: `${month}-${part('day')}`, month };
}

function makeHealthyWorker(now = BASE_TIME): OperationalSignalsWorker {
  const subtask = {
    lastAttemptAt: now - 60_000,
    lastSuccessAt: now - 60_000,
    failed: false,
    morePending: false,
    invalidRecords: 0,
    failedPhases: 0,
    clearedBodies: 0,
    deletedMetadata: 0,
  };
  return {
    version: 1,
    updatedAt: now,
    maintenanceSkipped: false,
    cronLastAttemptAt: now - 60_000,
    cronLastSuccessAt: now - 60_000,
    backlogCycles: 0,
    cronConsecutiveFailures: 0,
    subtasks: {
      recovery_backup: { ...subtask },
      response_quota_recovery: { ...subtask },
      admin_payment_retention: { ...subtask },
      platform_support_retention: { ...subtask },
      platform_whatsapp_retention: { ...subtask },
    },
    backup: {
      phase: 'sealed',
      health: 'ok',
      lastRecoverableAt: now - 3_600_000,
      failureCode: null,
      gaps: { weeks: [], months: [] },
    },
    identityWifFailures15m: 0,
    containerProxyFailures15m: 0,
    recentErrors: [],
    signalWriteFailures: 0,
  };
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)('operational signals official Firestore and rules', () => {
  let environment: RulesTestEnvironment;
  let apps: App[];
  let stores: Firestore[];
  let db: Database;
  let second: Database;

  beforeAll(async () => {
    expect(process.env.FIRESTORE_EMULATOR_HOST).toMatch(/^127\.0\.0\.1:\d+$/);
    setLogLevel('silent');
    const projectId = 'demo-sarin-operational-signals';
    environment = await initializeTestEnvironment({
      projectId,
      firestore: { rules: await readFile('firestore.rules', 'utf8') },
    });
    apps = [0, 1].map(i => initializeApp({ projectId }, `demo-ops-signals-${i}-${crypto.randomUUID()}`));
    stores = apps.map(app => getFirestore(app));
    db = stores[0] as unknown as Database;
    second = stores[1] as unknown as Database;
  }, 30000);

  beforeEach(async () => {
    await environment.clearFirestore();
    resetOperationalSignalsForTest();
    vi.stubEnv('SUPERADMIN_UID', 'demo-admin');
    vi.stubEnv('SARIN_OPERATIONAL_ALERTS_ENABLED', 'false');
    vi.stubEnv('SARIN_MAINTENANCE', 'false');
    vi.stubEnv('SARIN_RECOVERY_MODE', 'normal');
  });

  afterEach(() => {
    resetOperationalSignalsForTest();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await Promise.all(stores?.map(s => s.terminate()) ?? []);
    await Promise.all(apps?.map(a => deleteApp(a)) ?? []);
    await environment?.cleanup();
  });

  it('reads and writes operationalSignals across independent Admin handles and existing indexes without new composite indexes', async () => {
    const { day, month } = bogotaDayAndMonth(BASE_TIME);
    const bizDigest = sha256Hex('demo-fs-business');
    const reviewTurnId = 'a'.repeat(64);
    const overdueTurnId = 'b'.repeat(64);
    const aiCallId = randomUUID();

    await db.collection('serverSettings').doc('operationalSignalsWorker').set(makeHealthyWorker(BASE_TIME));
    await db.collection('responseQuotaTurns').doc(reviewTurnId).set({
      reservationId: reviewTurnId,
      scopeId: 'business_demo',
      periodId: 'period_demo',
      attemptId: randomUUID(),
      fingerprint: 'c'.repeat(64),
      status: 'reserved',
      startedAt: BASE_TIME - 1_200_000,
      mode: 'sarin_client',
      channel: 'web',
      nextAttemptAt: QUOTA_TERMINAL,
    });
    await db.collection('responseQuotaTurns').doc(overdueTurnId).set({
      reservationId: overdueTurnId,
      scopeId: 'business_demo',
      periodId: 'period_demo',
      attemptId: randomUUID(),
      fingerprint: 'd'.repeat(64),
      status: 'reserved',
      startedAt: BASE_TIME - 90_000_000,
      mode: 'sarin_client',
      channel: 'web',
      nextAttemptAt: BASE_TIME - 89_000_000,
      execution: {
        protocol: 2,
        origin: 'v2',
        phase: 'may_have_dispatched',
        mayHaveDispatched: true,
        fenceRevision: 1,
        deadlineAt: BASE_TIME - 89_000_000,
        providerCallId: randomUUID(),
        result: null,
      },
    });
    await db.collection('aiBudgetCalls').doc(aiCallId).set({
      version: 1,
      id: aiCallId,
      callId: aiCallId,
      provider: 'deepseek',
      model: 'deepseek-flash',
      pricingVersion: 'v1',
      inputNanoUsdPerToken: 1,
      outputNanoUsdPerToken: 1,
      businessId: 'demo-fs-business',
      actorHash: 'e'.repeat(64),
      requestHash: 'f'.repeat(64),
      mode: 'sarin_client',
      createdAt: BASE_TIME - 90_000_000,
      periodIds: [`global_day_${day}`, `global_month_${month}`, `business_${bizDigest}_day_${day}`, `business_${bizDigest}_month_${month}`],
      maxTokens: 100,
      heldTokens: 100,
      maxCostNanoUsd: 1000,
      status: 'uncertain',
      actualTokens: null,
      actualCostNanoUsd: null,
      settledAt: null,
    });
    await db.collection('serverSettings').doc('pilotAiBudget').set({
      version: 1,
      paused: false,
      limits: DEFAULT_AI_BUDGET_LIMITS,
      reason: 'demo',
      updatedAt: BASE_TIME,
      updatedBy: 'demo-admin',
    });
    await db.collection('aiBudgetPeriods').doc(`business_${bizDigest}_day_${day}`).set({
      usedTokens: 0,
      reservedTokens: 0,
      usedCostNanoUsd: Math.round(DEFAULT_AI_BUDGET_LIMITS.businessDayUsd * 0.85 * 1e9),
      reservedCostNanoUsd: 0,
    });
    await db.collection('serverSettings').doc('platform_whatsapp_budget').set({
      version: 1,
      dayMicros: 1000,
      monthMicros: 10000,
      updatedAt: BASE_TIME,
      updatedBy: 'demo-admin',
    });
    await db.collection('platformWhatsAppSpending').doc(`day_${day}`).set({
      usedMicros: 850,
      heldMicros: 0,
      blocked: false,
    });
    await db.collection('platformWhatsAppBudgetPeriods').doc('stage_send_fs').set({
      version: 1,
      provider: 'ycloud',
      purpose: 'platform_support',
      wabaId: '10001',
      phoneE164: '+12025550100',
      phoneNumberId: '20001',
      recordType: 'budget_period',
      periodId: 'stage_send_fs',
      stage: 'send',
      dayStart: Math.floor(BASE_TIME / 86_400_000) * 86_400_000,
      dayEnd: Math.floor(BASE_TIME / 86_400_000) * 86_400_000 + 86_400_000,
      usedMicros: 85,
      heldMicros: 0,
      overrunMicros: 0,
      usageAudioMilliseconds: null,
      usageInputTokens: null,
      usageOutputTokens: null,
      usageMessages: null,
      expiresAt: BASE_TIME + 86_400_000,
    });
    vi.stubEnv('PLATFORM_WHATSAPP_SEND_DAILY_BUDGET_MICROS', '100');

    // Inject sanitized boundary error with synthetic canary token as providerCode
    getOperationalCollector().recordBoundaryError({
      boundary: 'engine_deepseek',
      errorClass: 'UPSTREAM_5XX',
      httpStatus: 502,
      providerCode: 'Bearer jwt-canary',
    }, BASE_TIME);

    const overview = operationalSignalsOverviewSchema.parse(
      await readOperationalSignalsOverview({ uid: 'demo-admin' }, db, { now: BASE_TIME }),
    );
    expect(overview.families.cron_and_retention.severity).toBe('ok');
    expect(overview.families.uncertain_reservations.severity).toBe('critical');
    expect(overview.families.uncertain_reservations.code).toBe('UNCERTAIN_RESERVATION_24H');
    expect(overview.families.uncertain_reservations.metrics.needsReviewCount).toBe(1);
    expect(overview.families.uncertain_reservations.metrics.reservedOverdueCount).toBe(1);
    expect(overview.families.uncertain_reservations.metrics.aiUncertainCount).toBe(1);
    expect(overview.families.ai_and_whatsapp_budget.severity).toBe('warning');
    expect(overview.families.ai_and_whatsapp_budget.code).toBe('BUDGET_NEAR_LIMIT');
    expect(overview.recentErrors[0].providerCode).toBeNull();

    // Independent second Admin handle reads persisted serverSettings/operationalSignals cleanly
    const persisted = await second.collection('serverSettings').doc('operationalSignals').get();
    expect(persisted.exists).toBe(true);
    const state = operationalSignalsStateSchema.parse(persisted.data());
    expect(state.alertsEnabled).toBe(false);
    expect(state.incidents.some(inc => inc.family === 'uncertain_reservations' && inc.lastSeverity === 'critical')).toBe(true);
    expect(JSON.stringify(state)).not.toContain('jwt-canary');

    // Recovery mode reads operationalSignals without calling runTransaction or failing
    vi.stubEnv('SARIN_RECOVERY_MODE', 'recovery');
    const recoveryRead = await readOperationalSignalsOverview({ uid: 'demo-admin' }, second, { now: BASE_TIME + 5000 });
    expect(recoveryRead.families.uncertain_reservations.severity).toBe('critical');
  });

  it('denies browser reads, queries and mutations including forged administrator claims on operationalSignals docs', async () => {
    const contexts = [
      environment.unauthenticatedContext(),
      environment.authenticatedContext('demo-client'),
      environment.authenticatedContext('demo-owner'),
      environment.authenticatedContext('demo-admin', { isSuperadmin: true }),
    ];
    const ids = [
      OPERATIONAL_SIGNALS_DOC_PATH.split('/')[1],
      OPERATIONAL_SIGNALS_WORKER_DOC_PATH.split('/')[1],
    ];
    for (const ctx of contexts) {
      const clientDb = ctx.firestore();
      await assertFails(getDocs(collection(clientDb, 'serverSettings')));
      for (const id of ids) {
        const ref = doc(clientDb, 'serverSettings', id);
        await assertFails(getDoc(ref));
        await assertFails(setDoc(ref, { version: 1 }));
        await assertFails(deleteDoc(ref));
      }
    }
    expect((await stores[0].collection('serverSettings').get()).empty).toBe(true);
  });
});
