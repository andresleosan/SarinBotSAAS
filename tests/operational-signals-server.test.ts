import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@/lib/storage/types';
import { memoryFirestore } from './memoryFirestore';
import { buildSupportScenario } from './platform-support-fixtures';
import { seedConsents, token } from './platform-whatsapp-link-fixtures';
import { now as waNow } from './platform-whatsapp-test-fixtures';

const authState = vi.hoisted(() => ({
  uid: 'demo-admin' as string | null,
  db: null as Database | null,
}));

vi.mock('@/lib/firebase/admin', () => ({
  getAdminDb: () => {
    if (!authState.db) throw new Error('Explicit synthetic database required');
    return authState.db;
  },
  getAdminAuth: () => ({
    getUser: async (uid: string) => ({ uid, disabled: false }),
    verifyIdToken: async () => {
      if (!authState.uid) throw new Error('Unauthorized');
      return { uid: authState.uid };
    },
  }),
}));

vi.mock('@/lib/server/auth', async () => {
  const { HttpError } = await import('@/lib/server/http');
  return {
    isSuperadmin: (uid: string) => Boolean(process.env.SUPERADMIN_UID) && uid === process.env.SUPERADMIN_UID,
    requireUser: async () => {
      if (!authState.uid) throw new HttpError(401, 'Inicia sesión para continuar.');
      return { uid: authState.uid };
    },
    requireSuperadmin: async () => {
      if (!authState.uid) throw new HttpError(401, 'Inicia sesión para continuar.');
      if (authState.uid !== process.env.SUPERADMIN_UID) throw new HttpError(403, 'Forbidden');
      return { uid: authState.uid };
    },
  };
});

import { completeChat, probeEngine } from '@/lib/sarin/engine';
import {
  PriorityFifoQueue,
  getSarinQueueOperationalMetrics,
  getSarinQueueStats,
} from '@/lib/sarin/queue';
import { createCloudflareDatabase, StorageError } from '@/lib/storage/database';
import { DEFAULT_AI_BUDGET_LIMITS } from '@/lib/server/ai-budget';
import { runPlatformSupportWork } from '@/lib/server/platform-support-bot';
import { readPlatformWhatsAppLinkStatus } from '@/lib/server/platform-whatsapp-link';
import { configurePlatformSupportRecipient } from '@/lib/server/platform-support-notifications';
import { savePlatformAdminBudget } from '@/lib/server/platform-whatsapp-admin-budget';
import { recordAiUsage } from '@/lib/server/ai-usage';
import {
  dispatchOperationalAlertsIfEnabled,
  getOperationalCollector,
  readOperationalSignalsOverview,
  resetOperationalSignalsForTest,
} from '@/lib/server/operational-signals';
import { GET as getAdminSignals } from '@/app/api/admin/operational-signals/route';
import { GET as getInternalSignals, POST as postInternalSignals } from '@/app/api/internal/operational-signals/route';
import {
  OPERATIONAL_SIGNALS_DOC_PATH,
  SIGNAL_COOLDOWN_MS,
  SIGNAL_WINDOW_BUCKET_MS,
  type OperationalSignalsWorker,
} from '../shared/operational-signals';
import type { DataCommand, DataCommitResult, DataReadResult } from '../shared/data-protocol';

const BASE_TIME = 1_900_000_000_000;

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

function bogotaDayAndMonth(at: number) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at);
  const part = (type: string) => parts.find(item => item.type === type)!.value;
  const month = `${part('year')}-${part('month')}`;
  const day = `${month}-${part('day')}`;
  return { day, month };
}

beforeEach(() => {
  delete (globalThis as { __sarinAiUsageTelemetry?: unknown }).__sarinAiUsageTelemetry;
  resetOperationalSignalsForTest();
  authState.uid = 'demo-admin';
  authState.db = memoryFirestore({
    'serverSettings/operationalSignalsWorker': makeHealthyWorker(BASE_TIME),
  }).db;
  vi.stubEnv('SUPERADMIN_UID', 'demo-admin');
  vi.stubEnv('SARIN_OPERATIONAL_ALERTS_ENABLED', 'false');
  vi.stubEnv('SARIN_MAINTENANCE', 'false');
  vi.stubEnv('SARIN_RECOVERY_MODE', 'normal');
  vi.stubEnv('SARIN_TUNNEL_URL', 'https://ia-sarin.alsdevstudio.com/v1/chat/completions');
  vi.stubEnv('OLLAMA_MAIN_MODEL', 'qwen3:32b');
  vi.stubEnv('CF_ACCESS_CLIENT_ID', 'demo-cf-id');
  vi.stubEnv('CF_ACCESS_CLIENT_SECRET', 'demo-cf-secret');
  vi.stubEnv('DEEPSEEK_API_KEY', 'sk-demo-deepseek-key');
  vi.stubEnv('DEEPSEEK_MODEL', 'deepseek-flash');
  vi.stubEnv('GEMINI_API_KEY', 'AIza-demo-gemini-key');
  vi.stubEnv('GEMINI_BILLING_VERIFIED', 'true');
  vi.stubEnv('GEMINI_MODEL', 'gemini-3.5-flash-lite');
});

afterEach(() => {
  delete (globalThis as { __sarinAiUsageTelemetry?: unknown }).__sarinAiUsageTelemetry;
  resetOperationalSignalsForTest();
  authState.db = null;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('R0-OBS-B3 container instrumentation, admin/internal routes and alerts', () => {
  it('classifies engine errors across ollama/deepseek/gemini, tracks p95 latency and recovers cleanly', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);

    // 1. CONFIG_INVALID on Gemini (missing billing)
    vi.stubEnv('SARIN_CHAT_PROVIDER', 'gemini');
    vi.stubEnv('GEMINI_BILLING_VERIFIED', 'false');
    await expect(completeChat([{ role: 'user', content: 'hola' }])).rejects.toMatchObject({ status: 503 });

    // 2. UPSTREAM_4XX & UPSTREAM_5XX & TIMEOUT & RESPONSE_INVALID on DeepSeek
    vi.stubEnv('SARIN_CHAT_PROVIDER', 'deepseek');
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response('Bearer jwt-canary sk-canary-999', { status: 429 }))
      .mockResolvedValueOnce(new Response('+573005550199 persona@ejemplo.test', { status: 502 }))
      .mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
      .mockResolvedValueOnce(new Response('{"choices":[]}', { status: 200 })));

    await expect(completeChat([{ role: 'user', content: 'cuerpo de cita confidencial' }])).rejects.toMatchObject({ status: 503 });
    await expect(completeChat([{ role: 'user', content: 'cuerpo de cita confidencial' }])).rejects.toMatchObject({ status: 503 });
    await expect(completeChat([{ role: 'user', content: 'cuerpo de cita confidencial' }])).rejects.toMatchObject({ status: 503 });
    await expect(completeChat([{ role: 'user', content: 'cuerpo de cita confidencial' }])).rejects.toMatchObject({ status: 502 });

    // 3. probeEngine UPSTREAM_5XX on Ollama
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('cuerpo de cita confidencial', { status: 503 })));
    const probe = await probeEngine('ollama');
    expect(probe.online).toBe(false);

    const overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 1000 });
    expect(overview.families.engine_errors_and_latency.severity).toBe('warning');
    expect(overview.families.engine_errors_and_latency.metrics.engine_gemini).toBe(1);
    expect(overview.families.engine_errors_and_latency.metrics.engine_deepseek).toBe(4);
    expect(overview.families.engine_errors_and_latency.metrics.engine_ollama).toBe(1);

    const classes = overview.recentErrors.map(e => e.errorClass);
    expect(classes).toEqual(expect.arrayContaining(['CONFIG_INVALID', 'UPSTREAM_4XX', 'UPSTREAM_5XX', 'TIMEOUT', 'RESPONSE_INVALID']));

    // Check > 5 consecutive failures -> critical, then recovery after success + 15m rotation
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network down')));
    for (let i = 0; i < 6; i++) {
      await expect(completeChat([{ role: 'user', content: 'hola' }], undefined, { provider: 'ollama' })).rejects.toMatchObject({ status: 503 });
    }
    const crit = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 2000 });
    expect(crit.families.engine_errors_and_latency.severity).toBe('critical');

    // Success clears consecutive streak, and advancing 15m cools down 15m error counters -> ok
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { role: 'assistant', content: 'Listo' } }] })));
    await completeChat([{ role: 'user', content: 'hola' }], undefined, { provider: 'ollama' });
    const later = BASE_TIME + 16 * 60_000;
    nowSpy.mockReturnValue(later);
    authState.db = memoryFirestore({ 'serverSettings/operationalSignalsWorker': makeHealthyWorker(later) }).db;
    const recovered = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db, { now: later });
    expect(recovered.families.engine_errors_and_latency.severity).toBe('ok');
  });

  it('instruments database runTransaction CAS retries (>=5 -> warning) and 409/413/503 -> critical', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);

    // 1. 5 CAS retries (6 attempts total) -> warning
    let commitCount = 0;
    const dbRetry = createCloudflareDatabase(async (cmd: DataCommand): Promise<DataReadResult | DataCommitResult> => {
      if (cmd.action === 'read') return { revision: 1, documents: [] };
      commitCount++;
      if (commitCount <= 5) throw new StorageError(409, 'DATA_CONFLICT');
      return { revision: 2 };
    });
    await dbRetry.runTransaction(async tx => {
      tx.set(dbRetry.collection('businesses').doc('demo-biz'), { ok: true });
    });
    const warn = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 100 });
    expect(warn.families.d1_contention.severity).toBe('warning');
    expect(warn.families.d1_contention.code).toBe('D1_CAS_RETRY_WARNING');

    // 2. Exhausting 10 retries (409 DATA_CONFLICT) -> critical
    resetOperationalSignalsForTest();
    const dbConflict = createCloudflareDatabase(async (cmd: DataCommand): Promise<DataReadResult | DataCommitResult> => {
      if (cmd.action === 'read') return { revision: 1, documents: [] };
      throw new StorageError(409, 'DATA_CONFLICT');
    });
    await expect(dbConflict.runTransaction(async tx => {
      tx.set(dbConflict.collection('businesses').doc('demo-biz'), { ok: true });
    })).rejects.toMatchObject({ status: 409, code: 'DATA_CONFLICT' });
    expect((await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 200 })).families.d1_contention.severity).toBe('critical');

    // 3. 413 DATA_LIMIT -> critical
    resetOperationalSignalsForTest();
    const dbLimit = createCloudflareDatabase(async (): Promise<DataReadResult | DataCommitResult> => {
      throw new StorageError(413, 'DATA_LIMIT');
    });
    await expect(dbLimit.collection('businesses').doc('demo-biz').get()).rejects.toMatchObject({ status: 413, code: 'DATA_LIMIT' });
    expect((await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 300 })).families.d1_contention.severity).toBe('critical');

    // 4. 503 DATA_RECOVERY_CLOSED when SARIN_RECOVERY_MODE=recovery -> critical
    resetOperationalSignalsForTest();
    vi.stubEnv('SARIN_RECOVERY_MODE', 'recovery');
    await expect(dbRetry.runTransaction(async tx => {
      tx.set(dbRetry.collection('businesses').doc('demo-biz'), { ok: true });
    })).rejects.toMatchObject({ status: 503, code: 'DATA_RECOVERY_CLOSED' });
    expect((await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 400 })).families.d1_contention.severity).toBe('critical');
  });

  it('preserves exact 5-key getSarinQueueStats and tracks depth >=32, 429 rejections and 15m recovery', async () => {
    const stats = getSarinQueueStats();
    expect(Object.keys(stats).sort()).toEqual(['activeSlots', 'criticalQueued', 'maxSlots', 'normalQueued', 'queuedRequests']);

    // Queue depth >= 32 -> warning
    vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);
    const collector = getOperationalCollector();
    const queue = new PriorityFifoQueue(1, 40, 100);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const pending: Promise<unknown>[] = [queue.run(() => gate)];
    for (let i = 0; i < 32; i++) pending.push(queue.run(async () => i));

    const metrics = queue.operationalMetrics(BASE_TIME);
    expect(metrics.highWaterQueued).toBeGreaterThanOrEqual(32);
    expect(getSarinQueueOperationalMetrics(BASE_TIME).highWaterQueued).toBeGreaterThanOrEqual(32);

    const evalWarn = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 100 });
    expect(evalWarn.families.queue_pressure.severity).toBe('warning');

    release();
    await Promise.allSettled(pending);

    // Full rejection 429 -> critical
    const fullQueue = new PriorityFifoQueue(1, 1, 5000);
    let releaseFull!: () => void;
    const gateFull = new Promise<void>(resolve => { releaseFull = resolve; });
    const p1 = fullQueue.run(() => gateFull);
    const p2 = fullQueue.run(async () => 1);
    await expect(fullQueue.run(async () => 2)).rejects.toMatchObject({ status: 429 });
    releaseFull();
    await Promise.allSettled([p1, p2]);

    expect(collector.snapshot(BASE_TIME + 200).windows.m15.queue.rejectedFull429).toBe(1);
    const evalCrit = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 200 });
    expect(evalCrit.families.queue_pressure.severity).toBe('critical');
    expect(evalCrit.families.queue_pressure.code).toBe('QUEUE_FULL_429');

    // Timeout rejection 429 -> critical, then cooldown after 15m -> ok
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME + 1000);
    resetOperationalSignalsForTest();
    const timeoutQueue = new PriorityFifoQueue(1, 2, 50);
    let releaseTimeout!: () => void;
    const gateTimeout = new Promise<void>(resolve => { releaseTimeout = resolve; });
    const t1 = timeoutQueue.run(() => gateTimeout);
    const t2 = timeoutQueue.run(async () => 1);
    const t2Expect = expect(t2).rejects.toMatchObject({ status: 429 });
    await vi.advanceTimersByTimeAsync(60);
    await t2Expect;
    releaseTimeout();
    await Promise.allSettled([t1]);

    const afterTimeout = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 2000 });
    expect(afterTimeout.families.queue_pressure.severity).toBe('critical');
    expect(afterTimeout.families.queue_pressure.code).toBe('QUEUE_TIMEOUT_429');

    const after15m = BASE_TIME + 16 * 60_000;
    authState.db = memoryFirestore({ 'serverSettings/operationalSignalsWorker': makeHealthyWorker(after15m) }).db;
    const recovered = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db, { now: after15m });
    expect(recovered.families.queue_pressure.severity).toBe('ok');
  });

  it('evaluates uncertain reservations, budgets, telemetry failures, and works under SARIN_RECOVERY_MODE=recovery', async () => {
    const { day, month } = bogotaDayAndMonth(BASE_TIME);
    const businessDigest = 'a'.repeat(64);
    const turnId = 'b'.repeat(64);

    const { db } = memoryFirestore({
      'serverSettings/operationalSignalsWorker': makeHealthyWorker(BASE_TIME),
      [`responseQuotaTurns/${turnId}`]: {
        reservationId: turnId,
        scopeId: 'business_demo',
        periodId: 'period_demo',
        attemptId: randomUUID(),
        fingerprint: 'c'.repeat(64),
        status: 'reserved',
        startedAt: BASE_TIME - 1_000_000, // ~16.6 min -> warning
        mode: 'sarin_client',
        channel: 'web',
      },
      'aiBudgetCalls/call_uncertain_1': {
        version: 1,
        id: randomUUID(),
        callId: randomUUID(),
        provider: 'deepseek',
        model: 'deepseek-flash',
        pricingVersion: 'v1',
        inputNanoUsdPerToken: 1,
        outputNanoUsdPerToken: 1,
        businessId: 'demo',
        actorHash: 'd'.repeat(64),
        requestHash: 'e'.repeat(64),
        mode: 'sarin_client',
        createdAt: BASE_TIME - 90_000_000, // 25h -> critical
        periodIds: [`global_day_${day}`, `global_month_${month}`, `business_${businessDigest}_day_${day}`, `business_${businessDigest}_month_${month}`],
        maxTokens: 100,
        heldTokens: 100,
        maxCostNanoUsd: 1000,
        status: 'uncertain',
        actualTokens: null,
        actualCostNanoUsd: null,
        settledAt: null,
      },
      'serverSettings/pilotAiBudget': {
        version: 1,
        paused: false,
        limits: DEFAULT_AI_BUDGET_LIMITS,
        reason: 'demo',
        updatedAt: BASE_TIME,
        updatedBy: 'demo-admin',
      },
      [`aiBudgetPeriods/business_${businessDigest}_day_${day}`]: {
        usedTokens: 0,
        reservedTokens: 0,
        usedCostNanoUsd: Math.round(DEFAULT_AI_BUDGET_LIMITS.businessDayUsd * 0.85 * 1e9), // 85% -> warning
        reservedCostNanoUsd: 0,
      },
      'platformWhatsAppBudgetPeriods/stage_send_1': {
        version: 1,
        provider: 'ycloud',
        purpose: 'platform_support',
        wabaId: '10001',
        phoneE164: '+12025550100',
        phoneNumberId: '20001',
        recordType: 'budget_period',
        periodId: 'stage_send_1',
        stage: 'send',
        dayStart: Math.floor(BASE_TIME / 86_400_000) * 86_400_000,
        dayEnd: Math.floor(BASE_TIME / 86_400_000) * 86_400_000 + 86_400_000,
        usedMicros: 90,
        heldMicros: 0,
        overrunMicros: 0,
        usageAudioMilliseconds: null,
        usageInputTokens: null,
        usageOutputTokens: null,
        usageMessages: null,
        expiresAt: BASE_TIME + 86_400_000,
      },
    });
    authState.db = db;
    vi.stubEnv('PLATFORM_WHATSAPP_SEND_DAILY_BUDGET_MICROS', '100'); // 90% -> warning
    vi.stubEnv('SARIN_RECOVERY_MODE', 'recovery');

    // Trigger telemetryWriteFailures > 0 in ai-usage
    const failingDb = {
      ...db,
      runTransaction: async () => {
        throw new Error('storage down');
      },
    } as unknown as Database;
    await recordAiUsage(
      {
        callId: randomUUID(),
        provider: 'deepseek',
        model: 'deepseek-flash',
        startedAt: BASE_TIME,
        finishedAt: BASE_TIME + 10,
        success: true,
        usage: null,
      },
      { businessId: 'demo', mode: 'sarin_client' },
      failingDb,
    );

    // Ensure readOperationalSignalsOverview still succeeds in SARIN_RECOVERY_MODE=recovery
    // even if runTransaction on db throws 503 DATA_RECOVERY_CLOSED!
    const recoveryDb = {
      collection: db.collection.bind(db),
      runTransaction: async () => {
        throw new StorageError(503, 'DATA_RECOVERY_CLOSED');
      },
    } as unknown as Database;

    const overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, recoveryDb, { now: BASE_TIME });
    expect(overview.families.uncertain_reservations.severity).toBe('critical');
    expect(overview.families.uncertain_reservations.metrics.needsReviewCount).toBe(1);
    expect(overview.families.uncertain_reservations.metrics.aiUncertainCount).toBe(1);
    expect(overview.families.ai_and_whatsapp_budget.severity).toBe('warning');
    expect(overview.families.ai_and_whatsapp_budget.metrics.telemetryWriteFailures).toBeGreaterThanOrEqual(1);

    // Now test 100% platform stage exhaustion -> critical
    await db.collection('platformWhatsAppBudgetPeriods').doc('stage_send_1').set({
      ...(await db.collection('platformWhatsAppBudgetPeriods').doc('stage_send_1').get()).data()!,
      usedMicros: 100,
    });
    const exhausted = await readOperationalSignalsOverview({ uid: 'demo-admin' }, db, { now: BASE_TIME + 500 });
    expect(exhausted.families.ai_and_whatsapp_budget.severity).toBe('critical');
  });

  it('degrades safely on corrupted sources (unknown + signalReadFailures) and write failures (signalWriteFailures) without blocking HTTP 200', async () => {
    const { db, rows } = memoryFirestore({
      'serverSettings/operationalSignalsWorker': { corrupt: true },
    });
    const writeFailDb: Database = {
      collection: db.collection.bind(db),
      runTransaction: async () => {
        throw new Error('D1 write outage');
      },
    };
    authState.db = writeFailDb;

    // Trigger an operational error so reconcileIncidentCooldowns wants to persist operationalSignals
    getOperationalCollector().recordD1Operation({ latencyMs: 100, statusCode: 503 }, BASE_TIME);
    vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME + 100);

    const res = await getAdminSignals(new Request('https://alsdevstudio.com/api/admin/operational-signals'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('cdn-cache-control')).toBe('no-store');
    expect(res.headers.get('cloudflare-cdn-cache-control')).toBe('no-store');

    const body = await res.json();
    expect(body.families.cron_and_retention.severity).toBe('unknown');
    expect(body.families.d1_contention.severity).toBe('critical');
    expect(body.degradation.signalReadFailures).toBeGreaterThanOrEqual(1);
    expect(body.degradation.signalWriteFailures).toBeGreaterThanOrEqual(1);
    expect(rows.has(OPERATIONAL_SIGNALS_DOC_PATH)).toBe(false);
  });

  it('enforces superadmin authority, strict URL/no-query on admin route and blocks public internal route access', async () => {
    // 401 anonymous
    authState.uid = null;
    const anon = await getAdminSignals(new Request('https://alsdevstudio.com/api/admin/operational-signals'));
    expect(anon.status).toBe(401);
    expect(anon.headers.get('cache-control')).toBe('no-store');

    // 403 non-superadmin
    for (const uid of ['demo-client', 'demo-owner', 'demo-staff']) {
      authState.uid = uid;
      const forbidden = await getAdminSignals(new Request('https://alsdevstudio.com/api/admin/operational-signals'));
      expect(forbidden.status).toBe(403);
      expect(forbidden.headers.get('cache-control')).toBe('no-store');
    }

    // 400 with any query (including empty ?)
    authState.uid = 'demo-admin';
    for (const badUrl of [
      'https://alsdevstudio.com/api/admin/operational-signals?foo=1',
      'https://alsdevstudio.com/api/admin/operational-signals?',
    ]) {
      const bad = await getAdminSignals(new Request(badUrl));
      expect(bad.status).toBe(400);
    }

    // 200 valid superadmin
    const ok = await getAdminSignals(new Request('https://alsdevstudio.com/api/admin/operational-signals'));
    expect(ok.status).toBe(200);

    // /api/internal/operational-signals rejects GET and POST without internal header
    expect((await getInternalSignals()).status).toBe(404);
    expect((await postInternalSignals(new Request('http://localhost/api/internal/operational-signals', { method: 'POST' }))).status).toBe(404);
    const internalOk = await postInternalSignals(new Request('http://sarin-container.internal/api/internal/operational-signals', {
      method: 'POST',
      headers: { 'x-sarin-ops-evaluate': 'true' },
    }));
    expect(internalOk.status).toBe(200);
    expect(await internalOk.json()).toMatchObject({ ok: true, alertsEnabled: false, skipped: true });
  });

  it('keeps external alerts disabled by default and respects 6h cooldown, warning->critical escalation, 24h expiry, uncertain non-retry and canary sanitization when enabled in fixture', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(waNow);
    const scenario = await buildSupportScenario();
    const { db, rows } = scenario;
    vi.stubEnv('SUPERADMIN_UID', 'demo-link-user');
    vi.stubEnv('PLATFORM_SUPPORT_KEY', Buffer.alloc(32, 43).toString('base64'));
    vi.stubEnv('PLATFORM_YCLOUD_API_KEY', 'sk-demo-ycloud-secret-key');
    await seedConsents(db, 'demo-link-user', 1, true);
    const link = (await readPlatformWhatsAppLinkStatus(token('demo-link-user', waNow), db)).current!;
    await configurePlatformSupportRecipient(token('demo-link-user', waNow), { linkId: link.linkId, expectedRevision: 0, requestId: randomUUID() }, db);
    await savePlatformAdminBudget('demo-link-user', { expectedVersion: 0, dayUsd: 1, monthUsd: 10 }, db, waNow);
    await db.collection('serverSettings').doc('operationalSignalsWorker').set(makeHealthyWorker(waNow));

    // 0b. Platform support engine instrumentation (completePlatformSupport -> RESPONSE_INVALID)
    const supportQ = await scenario.question('¿Cómo funciona el soporte?');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{bad', { status: 200 })));
    await expect(runPlatformSupportWork(supportQ.lease, db, new AbortController().signal)).rejects.toThrow();
    expect(getOperationalCollector().snapshot(waNow).recentErrors[0]).toMatchObject({
      boundary: 'engine_deepseek',
      errorClass: 'RESPONSE_INVALID',
      httpStatus: 502,
    });
    resetOperationalSignalsForTest();

    const sendText = vi.fn().mockResolvedValue({ status: 'accepted', providerId: 'demo-msg-1' });
    const alertClient = { sendText };

    // 1. Default OFF: SARIN_OPERATIONAL_ALERTS_ENABLED='false' -> zero calls, state 'disabled'
    getOperationalCollector().recordD1Operation({ latencyMs: 100, attempts: 6 }, waNow);
    const disabledOverview = await readOperationalSignalsOverview({ uid: 'demo-link-user' }, db, { now: waNow, alertClient });
    expect(disabledOverview.alertsEnabled).toBe(false);
    expect(disabledOverview.alertDelivery.latestState).toBe('disabled');
    expect(sendText).not.toHaveBeenCalled();

    // 2. Enable in fixture -> sends sanitized warning alert
    vi.stubEnv('SARIN_OPERATIONAL_ALERTS_ENABLED', 'true');
    const warnOverview = await readOperationalSignalsOverview({ uid: 'demo-link-user' }, db, { now: waNow + 1000, alertClient });
    expect(warnOverview.alertDelivery).toEqual(expect.objectContaining({ enabled: true, latestState: 'sent' }));
    expect(sendText).toHaveBeenCalledTimes(1);
    const sentMsg1 = sendText.mock.calls[0][0].text as string;
    expect(sentMsg1).toMatch(/^\[Sarin Ops\]\[warning\] d1_contention:D1_CAS_RETRY_WARNING \(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} COT\) alsdevstudio\.com$/);
    expect(warnOverview.alertDelivery.latestState).toBe('sent');

    // 3. Same warning within 6h -> suppressed by cooldown
    nowSpy.mockReturnValue(waNow + 3_600_000);
    await db.collection('serverSettings').doc('operationalSignalsWorker').set(makeHealthyWorker(waNow + 3_600_000));
    getOperationalCollector().recordD1Operation({ latencyMs: 100, attempts: 6 }, waNow + 3_600_000);
    await readOperationalSignalsOverview({ uid: 'demo-link-user' }, db, { now: waNow + 3_600_000, alertClient });
    expect(sendText).toHaveBeenCalledTimes(1);

    // 4. Escalate warning -> critical within 6h -> immediate send, and if result is 'unknown', records 'uncertain' without auto-retry after >6h
    sendText.mockResolvedValueOnce({ status: 'unknown' });
    nowSpy.mockReturnValue(waNow + 3_605_000);
    await db.collection('serverSettings').doc('operationalSignalsWorker').set(makeHealthyWorker(waNow + 3_605_000));
    getOperationalCollector().recordD1Operation({ latencyMs: 100, statusCode: 409, errorCode: 'DATA_CONFLICT' }, waNow + 3_605_000);
    const critOverview = await readOperationalSignalsOverview({ uid: 'demo-link-user' }, db, { now: waNow + 3_605_000, alertClient });
    expect(sendText).toHaveBeenCalledTimes(2);
    expect(critOverview.alertDelivery.latestState).toBe('uncertain');
    expect(critOverview.incidents.find(inc => inc.resolvedAt === null)?.cooldownUntil).toBe(waNow + 3_605_000 + SIGNAL_COOLDOWN_MS);
    expect(SIGNAL_WINDOW_BUCKET_MS).toBe(300_000);

    // Advance 7 hours -> still critical, must NOT retry uncertain!
    const after7h = waNow + 7 * 3_600_000;
    nowSpy.mockReturnValue(after7h);
    await db.collection('serverSettings').doc('operationalSignalsWorker').set(makeHealthyWorker(after7h));
    getOperationalCollector().recordD1Operation({ latencyMs: 100, statusCode: 409, errorCode: 'DATA_CONFLICT' }, after7h);
    await readOperationalSignalsOverview({ uid: 'demo-link-user' }, db, { now: after7h, alertClient });
    expect(sendText).toHaveBeenCalledTimes(2);

    // 5. Active internal POST evaluation & alert delivery failure modes ('rejected' and 'BUDGET_BLOCKED')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('sk-canary-999 Bearer jwt-canary +573005550199 persona@ejemplo.test', { status: 502 })));
    await expect(completeChat([{ role: 'user', content: 'cuerpo de cita confidencial' }], undefined, { provider: 'deepseek' })).rejects.toMatchObject({ status: 503 });

    // Exhaust admin budget -> BUDGET_BLOCKED
    nowSpy.mockReturnValue(after7h + 1000);
    await savePlatformAdminBudget('demo-link-user', { expectedVersion: 1, dayUsd: 0, monthUsd: 10 }, db, after7h + 1000);
    await db.collection('serverSettings').doc('operationalSignals').delete();
    const blockedOverview = await readOperationalSignalsOverview({ uid: 'demo-link-user' }, db, { now: after7h + 1000, alertClient });
    expect(blockedOverview.alertDelivery.latestState).toBe('failed');
    expect(blockedOverview.alertDelivery.lastErrorClass).toBe('BUDGET_BLOCKED');

    // Restore budget and test 'rejected' response from YCloud client
    nowSpy.mockReturnValue(after7h + 2000);
    await savePlatformAdminBudget('demo-link-user', { expectedVersion: 2, dayUsd: 5, monthUsd: 20 }, db, after7h + 2000);
    await db.collection('serverSettings').doc('operationalSignals').delete();
    sendText.mockResolvedValueOnce({ status: 'rejected' });
    const rejectedOverview = await readOperationalSignalsOverview({ uid: 'demo-link-user' }, db, { now: after7h + 2000, alertClient });
    expect(rejectedOverview.alertDelivery.latestState).toBe('failed');
    expect(rejectedOverview.alertDelivery.lastErrorClass).toBe('ALERT_REJECTED');

    // Active /api/internal/operational-signals POST when enabled
    const prevAuthDb = authState.db;
    authState.db = db;
    const internalActive = await postInternalSignals(new Request('http://sarin-container.internal/api/internal/operational-signals', {
      method: 'POST',
      headers: { 'x-sarin-ops-evaluate': 'true' },
    }));
    expect(internalActive.status).toBe(200);
    expect(await internalActive.json()).toMatchObject({ ok: true, alertsEnabled: true });
    authState.db = prevAuthDb;

    // 6. Expired 24h WhatsApp customer window -> skipped_unconfigured without throwing or calling sendText
    resetOperationalSignalsForTest();
    const after25h = waNow + 25 * 3_600_000;
    nowSpy.mockReturnValue(after25h);
    await db.collection('serverSettings').doc('operationalSignalsWorker').set(makeHealthyWorker(after25h));
    await db.collection('serverSettings').doc('operationalSignals').delete();
    getOperationalCollector().recordD1Operation({ latencyMs: 100, statusCode: 503 }, after25h);
    const expiredOverview = await readOperationalSignalsOverview({ uid: 'demo-link-user' }, db, { now: after25h, alertClient });
    expect(sendText).toHaveBeenCalledTimes(3);
    expect(expiredOverview.alertDelivery.latestState).toBe('skipped_unconfigured');

    // 7. Negative sanitization check across persisted doc, HTTP JSON and outbound alert messages
    const canaries = ['sk-canary-999', 'jwt-canary', '+573005550199', 'persona@ejemplo.test', 'cuerpo de cita confidencial'];
    const serialized = JSON.stringify({
      persisted: rows.get(OPERATIONAL_SIGNALS_DOC_PATH),
      overview: expiredOverview,
      alerts: sendText.mock.calls.map(c => c[0].text),
    });
    for (const canary of canaries) {
      expect(serialized).not.toContain(canary);
    }

    // Direct dispatch helper returns disabled cleanly when flag is off
    vi.stubEnv('SARIN_OPERATIONAL_ALERTS_ENABLED', 'false');
    const directDisabled = await dispatchOperationalAlertsIfEnabled(expiredOverview, db, { now: after25h, alertClient });
    expect(directDisabled.enabled).toBe(false);
    expect(directDisabled.latestState).toBe('disabled');
  });
});
