import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getAdminDb } from '@/lib/firebase/admin';
import { isSuperadmin } from '@/lib/server/auth';
import { HttpError } from '@/lib/server/http';
import { DEFAULT_AI_BUDGET_LIMITS, aiBudgetLimitsSchema } from '@/lib/server/ai-budget';
import { readAdminAiUsage } from '@/lib/server/ai-usage';
import { currentPlatformWorkPolicy } from '@/lib/server/platform-whatsapp-budget';
import {
  platformBudgetPeriods,
  readAdminBudgetReservation,
  readAdminBudgetSettlement,
  stageAdminBudgetReservation,
  stageAdminBudgetSettlement,
} from '@/lib/server/platform-whatsapp-admin-budget';
import { getPlatformWhatsAppConfig } from '@/lib/server/platform-whatsapp-config';
import { supportNotificationSourcePhone } from '@/lib/server/platform-support-notifications';
import { samePlatformWhatsAppScope } from '@/lib/server/platform-whatsapp-store';
import { createPlatformYCloudClient } from '@/lib/server/platform-ycloud-client';
import {
  getProcessOperationalCollector,
  getSarinQueueStats,
  resetProcessOperationalCollector,
} from '@/lib/sarin/queue';
import type { Database } from '@/lib/storage/types';
import { isSupportRecipient } from '../../../shared/platform-support-records';
import { isPlatformWhatsAppLinkRecord } from '../../../shared/platform-whatsapp-link-records';
import {
  isPlatformWhatsAppConnectionRecord,
  isPlatformWhatsAppEventRecord,
  type PlatformWhatsAppScope,
} from '../../../shared/platform-whatsapp-records';
import { maximumPlatformCost } from '../../../shared/platform-whatsapp-policy';
import type { DeliveryResult } from '../../../shared/platform-whatsapp-work';
import { QUOTA_TERMINAL, quotaTurnSchema } from '../../../shared/response-quota-records';
import { recoveryRestricted } from '../../../shared/recovery-admission';
import {
  OPERATIONAL_SIGNALS_DOC_PATH,
  OPERATIONAL_SIGNALS_WORKER_DOC_PATH,
  SIGNAL_COOLDOWN_MS,
  evaluateOperationalSignals,
  operationalSignalsOverviewSchema,
  operationalSignalsStateSchema,
  operationalSignalsWorkerSchema,
  reconcileIncidentCooldowns,
  type OperationalCollector,
  type OperationalEvaluationInput,
  type OperationalSignalsOverview,
  type OperationalSignalsState,
  type PendingOperationalAlert,
  type SignalDeliveryState,
} from '../../../shared/operational-signals';

export type OperationalAlertClient = {
  sendText: (input: { to: string; text: string; externalId: string; signal: AbortSignal }) => Promise<DeliveryResult>;
};

type ServerSignalCounters = {
  signalWriteFailures: number;
  signalReadFailures: number;
};

const globalSignalState = globalThis as typeof globalThis & {
  __sarinOperationalSignalsServerState?: ServerSignalCounters;
};

function serverCounters(): ServerSignalCounters {
  return globalSignalState.__sarinOperationalSignalsServerState ??= {
    signalWriteFailures: 0,
    signalReadFailures: 0,
  };
}

export function getOperationalCollector(): OperationalCollector {
  return getProcessOperationalCollector();
}

export function resetOperationalSignalsForTest(): void {
  resetProcessOperationalCollector();
  const counters = serverCounters();
  counters.signalWriteFailures = 0;
  counters.signalReadFailures = 0;
}

const nonNegInt = z.number().int().nonnegative().safe();
const aiBudgetSettingsDocSchema = z.object({
  version: z.number().int().min(1).safe(),
  paused: z.boolean(),
  limits: aiBudgetLimitsSchema,
  reason: z.string(),
  updatedAt: nonNegInt,
  updatedBy: z.string().min(1),
}).strict();

const aiBudgetPeriodDocSchema = z.object({
  usedTokens: nonNegInt,
  reservedTokens: nonNegInt,
  usedCostNanoUsd: nonNegInt,
  reservedCostNanoUsd: nonNegInt,
}).strict();

const aiBudgetBusinessOverrideSchema = z.object({
  businessId: z.string().min(1),
  version: z.number().int().min(1).safe(),
  limits: aiBudgetLimitsSchema.pick({ businessDayUsd: true, businessMonthUsd: true }).nullable(),
  reason: z.string(),
  updatedAt: nonNegInt,
  updatedBy: z.string().min(1),
}).strict();

const aiBudgetCallStatusSchema = z.object({
  status: z.enum(['reserved', 'uncertain', 'settled', 'released']),
  createdAt: nonNegInt,
}).passthrough();

const platformAdminBudgetSettingsSchema = z.object({
  version: z.number().int().min(1).safe(),
  dayMicros: nonNegInt,
  monthMicros: nonNegInt,
  updatedAt: nonNegInt,
  updatedBy: z.string().min(1),
}).strict();

const platformAdminSpendingSchema = z.object({
  usedMicros: nonNegInt,
  heldMicros: nonNegInt,
  blocked: z.boolean(),
}).strict();

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

function bogotaPeriodDates(at: number): { day: string; month: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at);
  const part = (key: string) => parts.find(item => item.type === key)!.value;
  const month = `${part('year')}-${part('month')}`;
  return { day: `${month}-${part('day')}`, month };
}

function docRefFromPath(db: Database, docPath: string) {
  const [collectionName, docId] = docPath.split('/');
  return db.collection(collectionName).doc(docId);
}

function applyStateToOverview(
  overview: OperationalSignalsOverview,
  state: OperationalSignalsState,
): OperationalSignalsOverview {
  const activeIncidents = state.incidents.filter(item => item.resolvedAt === null);
  const latestIncident = state.incidents[0] ?? null;
  return {
    ...overview,
    alertsEnabled: state.alertsEnabled,
    incidents: state.incidents,
    degradation: {
      ...overview.degradation,
      signalWriteFailures: state.signalWriteFailures,
      signalReadFailures: state.signalReadFailures,
    },
    alertDelivery: {
      enabled: state.alertsEnabled,
      latestState: latestIncident ? latestIncident.deliveryState : (state.alertsEnabled ? 'none' : 'disabled'),
      activeIncidentCount: activeIncidents.length,
      lastAlertAt: latestIncident?.lastAlertAt ?? null,
      lastErrorClass: latestIncident?.lastAlertErrorClass ?? null,
    },
  };
}

function stateFromOverview(overview: OperationalSignalsOverview, now: number): OperationalSignalsState {
  return {
    version: 1,
    updatedAt: now,
    alertsEnabled: overview.alertsEnabled,
    signalWriteFailures: overview.degradation.signalWriteFailures,
    signalReadFailures: overview.degradation.signalReadFailures,
    incidents: overview.incidents.map(item => ({ ...item })),
  };
}

async function persistOperationalState(
  db: Database,
  state: OperationalSignalsState,
): Promise<boolean> {
  if (recoveryRestricted({ SARIN_RECOVERY_MODE: process.env.SARIN_RECOVERY_MODE })) {
    return false;
  }
  const validated = operationalSignalsStateSchema.parse(state);
  try {
    await db.runTransaction(async tx => {
      tx.set(docRefFromPath(db, OPERATIONAL_SIGNALS_DOC_PATH), validated);
    });
    return true;
  } catch {
    serverCounters().signalWriteFailures += 1;
    getProcessOperationalCollector().recordWriteFailure();
    return false;
  }
}

async function readWorkerAndPreviousState(db: Database): Promise<{
  worker: NonNullable<OperationalEvaluationInput['worker']>;
  previousState: OperationalSignalsState | null;
  readFailures: number;
}> {
  let readFailures = 0;
  let worker: NonNullable<OperationalEvaluationInput['worker']> = { available: false, data: null };
  let previousState: OperationalSignalsState | null = null;

  try {
    const snap = await docRefFromPath(db, OPERATIONAL_SIGNALS_WORKER_DOC_PATH).get();
    if (!snap.exists) {
      worker = { available: true, data: null };
    } else {
      const parsed = operationalSignalsWorkerSchema.safeParse(snap.data());
      if (parsed.success) {
        worker = { available: true, data: parsed.data };
      } else {
        readFailures += 1;
      }
    }
  } catch {
    readFailures += 1;
  }

  try {
    const snap = await docRefFromPath(db, OPERATIONAL_SIGNALS_DOC_PATH).get();
    if (snap.exists) {
      const parsed = operationalSignalsStateSchema.safeParse(snap.data());
      if (parsed.success) {
        previousState = parsed.data;
      } else {
        readFailures += 1;
      }
    }
  } catch {
    readFailures += 1;
  }

  return { worker, previousState, readFailures };
}

async function readUncertainReservations(
  db: Database,
  now: number,
  workerData: NonNullable<OperationalEvaluationInput['worker']>['data'],
): Promise<{
  reservations: NonNullable<OperationalEvaluationInput['uncertainReservations']>;
  readFailures: number;
}> {
  try {
    const [turnsSnap, aiCallsSnap] = await Promise.all([
      db.collection('responseQuotaTurns').where('status', '==', 'reserved').orderBy('__name__').limit(100).get(),
      db.collection('aiBudgetCalls').where('status', '==', 'uncertain').limit(100).get(),
    ]);

    let reservedOverdueCount = 0;
    let needsReviewCount = 0;
    let aiUncertainCount = 0;
    let oldestAgeMs: number | null = null;

    const recordAge = (age: number) => {
      const safeAge = Math.max(0, age);
      oldestAgeMs = oldestAgeMs === null ? safeAge : Math.max(oldestAgeMs, safeAge);
    };

    for (const doc of turnsSnap.docs) {
      const turn = quotaTurnSchema.parse(doc.data());
      if (!turn.execution || turn.execution.origin === 'legacy_unknown' || turn.nextAttemptAt === QUOTA_TERMINAL) {
        needsReviewCount += 1;
        recordAge(now - turn.startedAt);
      } else if (turn.execution.deadlineAt <= now || now - turn.startedAt >= 900_000) {
        reservedOverdueCount += 1;
        recordAge(now - Math.min(turn.startedAt, turn.execution.deadlineAt));
      }
    }

    for (const doc of aiCallsSnap.docs) {
      const call = aiBudgetCallStatusSchema.parse(doc.data());
      if (call.status === 'uncertain') {
        aiUncertainCount += 1;
        recordAge(now - call.createdAt);
      }
    }

    return {
      reservations: {
        available: true,
        reservedOverdueCount,
        needsReviewCount,
        aiUncertainCount,
        oldestAgeMs,
        quotaRecoveryMorePending: Boolean(workerData?.subtasks.response_quota_recovery.morePending),
        quotaRecoveryFailed: Boolean(workerData?.subtasks.response_quota_recovery.failed),
      },
      readFailures: 0,
    };
  } catch {
    return {
      reservations: {
        available: false,
        reservedOverdueCount: 0,
        needsReviewCount: 0,
        aiUncertainCount: 0,
        oldestAgeMs: null,
        quotaRecoveryMorePending: Boolean(workerData?.subtasks.response_quota_recovery.morePending),
        quotaRecoveryFailed: Boolean(workerData?.subtasks.response_quota_recovery.failed),
      },
      readFailures: 1,
    };
  }
}

function periodRatio(
  periodData: z.infer<typeof aiBudgetPeriodDocSchema>,
  tokenLimit: number,
  usdLimit: number,
): number {
  const tokenRatio = tokenLimit > 0 ? (periodData.usedTokens + periodData.reservedTokens) / tokenLimit : 1;
  const nanoLimit = Math.round(usdLimit * 1e9);
  const costRatio = nanoLimit > 0 ? (periodData.usedCostNanoUsd + periodData.reservedCostNanoUsd) / nanoLimit : 1;
  return Math.max(tokenRatio, costRatio);
}

function stageDailyLimitMicros(stage: 'audio' | 'generation' | 'send'): number | null {
  const key = stage === 'audio'
    ? 'PLATFORM_WHATSAPP_AUDIO_DAILY_BUDGET_MICROS'
    : stage === 'generation'
      ? 'PLATFORM_WHATSAPP_GENERATION_DAILY_BUDGET_MICROS'
      : 'PLATFORM_WHATSAPP_SEND_DAILY_BUDGET_MICROS';
  const raw = process.env[key];
  if (raw === undefined || raw === '') return null;
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

async function readBudgets(
  db: Database,
  now: number,
): Promise<{
  budgets: NonNullable<OperationalEvaluationInput['budgets']>;
  readFailures: number;
}> {
  let readFailures = 0;
  let available = true;
  let maxRatio = 0;
  let paused = false;
  let blocked = false;
  let pauseCode: string | null = null;
  let telemetryWriteFailures = 0;

  const trackRatio = (ratio: number) => {
    if (Number.isFinite(ratio) && ratio >= 0) {
      maxRatio = Math.max(maxRatio, ratio);
    }
  };

  const { day: bogotaDay, month: bogotaMonth } = bogotaPeriodDates(now);

  try {
    const [settingsSnap, globalDaySnap, globalMonthSnap, periodsSnap] = await Promise.all([
      db.collection('serverSettings').doc('pilotAiBudget').get(),
      db.collection('aiBudgetPeriods').doc(`global_day_${bogotaDay}`).get(),
      db.collection('aiBudgetPeriods').doc(`global_month_${bogotaMonth}`).get(),
      db.collection('aiBudgetPeriods').limit(100).get(),
    ]);

    const settings = settingsSnap.exists ? aiBudgetSettingsDocSchema.parse(settingsSnap.data()) : null;
    const limits = settings?.limits ?? DEFAULT_AI_BUDGET_LIMITS;
    if (settings?.paused) {
      paused = true;
      pauseCode = settings.reason || 'paused';
    }

    if (globalDaySnap.exists) {
      trackRatio(periodRatio(aiBudgetPeriodDocSchema.parse(globalDaySnap.data()), limits.globalDayTokens, limits.globalDayUsd));
    }
    if (globalMonthSnap.exists) {
      trackRatio(periodRatio(aiBudgetPeriodDocSchema.parse(globalMonthSnap.data()), limits.globalMonthTokens, limits.globalMonthUsd));
    }

    const overrideCache = new Map<string, { businessDayUsd: number; businessMonthUsd: number } | null>();
    const readBusinessOverride = async (key: string) => {
      if (overrideCache.has(key)) return overrideCache.get(key)!;
      const digestKey = /^[a-f0-9]{64}$/.test(key) ? key : sha256Hex(key);
      const doc = await db.collection('serverSettings').doc(`pilotAiBudgetBusiness_${digestKey}`).get();
      if (!doc.exists) {
        overrideCache.set(key, null);
        return null;
      }
      const parsed = aiBudgetBusinessOverrideSchema.parse(doc.data());
      overrideCache.set(key, parsed.limits);
      return parsed.limits;
    };

    const daySuffix = `_day_${bogotaDay}`;
    const monthSuffix = `_month_${bogotaMonth}`;
    for (const doc of periodsSnap.docs) {
      if (!doc.id.startsWith('business_')) continue;
      if (doc.id.endsWith(daySuffix)) {
        const key = doc.id.slice('business_'.length, doc.id.length - daySuffix.length);
        const override = await readBusinessOverride(key);
        const data = aiBudgetPeriodDocSchema.parse(doc.data());
        trackRatio(periodRatio(data, limits.businessDayTokens, override?.businessDayUsd ?? limits.businessDayUsd));
      } else if (doc.id.endsWith(monthSuffix)) {
        const key = doc.id.slice('business_'.length, doc.id.length - monthSuffix.length);
        const override = await readBusinessOverride(key);
        const data = aiBudgetPeriodDocSchema.parse(doc.data());
        trackRatio(periodRatio(data, limits.businessMonthTokens, override?.businessMonthUsd ?? limits.businessMonthUsd));
      }
    }
  } catch {
    available = false;
    readFailures += 1;
  }

  try {
    const [waDayId, waMonthId] = platformBudgetPeriods(now);
    const [waSettingsSnap, waDaySnap, waMonthSnap, waPeriodsSnap] = await Promise.all([
      db.collection('serverSettings').doc('platform_whatsapp_budget').get(),
      db.collection('platformWhatsAppSpending').doc(waDayId).get(),
      db.collection('platformWhatsAppSpending').doc(waMonthId).get(),
      db.collection('platformWhatsAppBudgetPeriods').limit(100).get(),
    ]);

    const waSettings = waSettingsSnap.exists ? platformAdminBudgetSettingsSchema.parse(waSettingsSnap.data()) : null;
    const dayMicrosLimit = waSettings?.dayMicros ?? 250_000;
    const monthMicrosLimit = waSettings?.monthMicros ?? 3_000_000;

    if (waDaySnap.exists) {
      const day = platformAdminSpendingSchema.parse(waDaySnap.data());
      if (day.blocked) blocked = true;
      trackRatio(dayMicrosLimit > 0 ? (day.usedMicros + day.heldMicros) / dayMicrosLimit : (day.usedMicros + day.heldMicros > 0 || waSettings ? 1 : 0));
    } else if (waSettings && waSettings.dayMicros === 0) {
      trackRatio(1);
    }

    if (waMonthSnap.exists) {
      const month = platformAdminSpendingSchema.parse(waMonthSnap.data());
      if (month.blocked) blocked = true;
      trackRatio(monthMicrosLimit > 0 ? (month.usedMicros + month.heldMicros) / monthMicrosLimit : (month.usedMicros + month.heldMicros > 0 || waSettings ? 1 : 0));
    } else if (waSettings && waSettings.monthMicros === 0) {
      trackRatio(1);
    }

    for (const doc of waPeriodsSnap.docs) {
      const data = doc.data();
      if (!data || typeof data !== 'object') throw new Error('Invalid platform budget record');
      if (data.recordType === 'budget_circuit') {
        if (data.status === 'blocked') blocked = true;
        continue;
      }
      if (data.recordType === 'budget_period') {
        const stage = data.stage;
        if (stage !== 'audio' && stage !== 'generation' && stage !== 'send') {
          throw new Error('Invalid budget stage');
        }
        const dayStart = nonNegInt.parse(data.dayStart);
        const dayEnd = nonNegInt.parse(data.dayEnd);
        if (now < dayStart || now >= dayEnd) continue;
        const used = nonNegInt.parse(data.usedMicros);
        const held = nonNegInt.parse(data.heldMicros);
        const overrun = nonNegInt.parse(data.overrunMicros ?? 0);
        if (overrun > 0) blocked = true;
        const stageLimit = stageDailyLimitMicros(stage);
        if (stageLimit !== null) {
          trackRatio(stageLimit > 0 ? (used + held) / stageLimit : (used + held > 0 ? 1 : 0));
        }
      }
    }
  } catch {
    available = false;
    readFailures += 1;
  }

  try {
    const [deepseekUsage, geminiUsage] = await Promise.all([
      readAdminAiUsage(bogotaMonth, db, 'deepseek'),
      readAdminAiUsage(bogotaMonth, db, 'gemini'),
    ]);
    telemetryWriteFailures = deepseekUsage.telemetryWriteFailures + geminiUsage.telemetryWriteFailures;
  } catch {
    available = false;
    readFailures += 1;
  }

  return {
    budgets: {
      available,
      maxRatio: available ? maxRatio : null,
      paused,
      blocked,
      pauseCode,
      telemetryWriteFailures,
    },
    readFailures,
  };
}

async function resolveOperationalAlertTarget(
  db: Database,
  now: number,
): Promise<{ phone: string; scope: PlatformWhatsAppScope } | null> {
  try {
    const recipientSnap = await db.collection('platformSettings').doc('platform_support_recipient').get();
    if (!recipientSnap.exists) return null;
    const recipient = recipientSnap.data();
    if (!isSupportRecipient(recipient) || recipient.expiresAt <= now || !isSuperadmin(recipient.ownerUid)) {
      return null;
    }

    const linkSnap = await db.collection('platformWhatsAppLinks').doc(`link_${recipient.linkId}`).get();
    if (!linkSnap.exists) return null;
    const link = linkSnap.data();
    if (!isPlatformWhatsAppLinkRecord(link) || link.status !== 'active' || link.revision !== recipient.linkRevision || link.validUntil <= now) {
      return null;
    }

    const eventsSnap = await db
      .collection('platformWhatsAppEvents')
      .where('recordType', '==', 'event')
      .where('kind', '==', 'incoming_text')
      .where('conversationId', '==', link.conversationId)
      .where('state', '==', 'body_present')
      .orderBy('bodyExpiresAt', 'desc')
      .limit(1)
      .get();

    const row = eventsSnap.docs[0];
    if (!row) return null;
    const source = row.data();
    const path = `platformWhatsAppEvents/${row.id}`;
    if (!isPlatformWhatsAppEventRecord(source) || source.conversationId !== link.conversationId) {
      return null;
    }

    const phone = supportNotificationSourcePhone(source, path, now);
    if (!phone) return null;

    const config = getPlatformWhatsAppConfig();
    if (!config.scope) return null;

    const connSnap = await db.collection('serverSettings').doc('platform_whatsapp').get();
    if (connSnap.exists) {
      const conn = connSnap.data();
      if (!isPlatformWhatsAppConnectionRecord(conn) || conn.paused || conn.providerConnection !== 'connected' || !samePlatformWhatsAppScope(conn, config.scope)) {
        return null;
      }
    }

    return { phone, scope: config.scope };
  } catch {
    return null;
  }
}

export async function dispatchOperationalAlertsIfEnabled(
  overview: OperationalSignalsOverview,
  db: Database = getAdminDb(),
  options?: {
    now?: number;
    alertClient?: OperationalAlertClient;
    pendingAlerts?: PendingOperationalAlert[];
    persist?: boolean;
  },
): Promise<{
  enabled: boolean;
  dispatched: number;
  latestState: SignalDeliveryState;
  overview: OperationalSignalsOverview;
}> {
  const now = options?.now ?? overview.generatedAt ?? Date.now();
  const isRecovery = recoveryRestricted({ SARIN_RECOVERY_MODE: process.env.SARIN_RECOVERY_MODE });
  const maintenanceMode = process.env.SARIN_MAINTENANCE === 'true';
  const enabled = process.env.SARIN_OPERATIONAL_ALERTS_ENABLED === 'true' && !maintenanceMode && !isRecovery;

  if (!enabled) {
    const disabledOverview: OperationalSignalsOverview = {
      ...overview,
      alertsEnabled: false,
      alertDelivery: {
        ...overview.alertDelivery,
        enabled: false,
        latestState: 'disabled',
      },
    };
    return { enabled: false, dispatched: 0, latestState: 'disabled', overview: disabledOverview };
  }

  const nextState = stateFromOverview(overview, now);
  nextState.alertsEnabled = true;

  const alertsToDispatch: PendingOperationalAlert[] = options?.pendingAlerts ?? [];
  if (!options?.pendingAlerts) {
    for (const incident of nextState.incidents) {
      if (
        incident.resolvedAt === null
        && incident.deliveryState !== 'uncertain'
        && (incident.cooldownUntil === null || now >= incident.cooldownUntil)
      ) {
        alertsToDispatch.push({
          incidentKey: incident.incidentKey,
          family: incident.family,
          code: incident.code,
          severity: incident.lastSeverity,
          formattedMessage: `[Sarin Ops][${incident.lastSeverity}] ${incident.family}:${incident.code} (${new Date(now - 5 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ')} COT) alsdevstudio.com`,
        });
      }
    }
  }

  if (alertsToDispatch.length === 0) {
    const unchangedOverview = operationalSignalsOverviewSchema.parse(applyStateToOverview(overview, nextState));
    return {
      enabled: true,
      dispatched: 0,
      latestState: unchangedOverview.alertDelivery.latestState,
      overview: unchangedOverview,
    };
  }

  let dispatched = 0;
  let stateChanged = Boolean(options?.pendingAlerts);
  const collector = getProcessOperationalCollector();

  const target = await resolveOperationalAlertTarget(db, now);
  let client: OperationalAlertClient | null = options?.alertClient ?? null;
  if (target && !client) {
    try {
      client = createPlatformYCloudClient({
        scope: target.scope,
        apiKey: process.env.PLATFORM_YCLOUD_API_KEY ?? '',
        sendEnabled: process.env.PLATFORM_WHATSAPP_SEND_ENABLED === 'true',
      });
    } catch {
      client = null;
    }
  }

  if (!target || !client) {
    for (const alert of alertsToDispatch) {
      const incident = nextState.incidents.find(item => item.incidentKey === alert.incidentKey && item.resolvedAt === null);
      if (incident && incident.deliveryState !== 'uncertain') {
        if (incident.deliveryState !== 'skipped_unconfigured') stateChanged = true;
        incident.deliveryState = 'skipped_unconfigured';
        incident.lastAlertErrorClass = null;
      }
    }
  } else {
    let maximumMicros = 10;
    try {
      maximumMicros = maximumPlatformCost(currentPlatformWorkPolicy().policy, 'send');
    } catch { /* Fallback to nominal cost ceiling when full work policy is not set in fixture. */ }

    for (const alert of alertsToDispatch) {
      const incident = nextState.incidents.find(item => item.incidentKey === alert.incidentKey && item.resolvedAt === null);
      if (!incident || incident.deliveryState === 'uncertain') continue;

      const reservationId = `ops_${randomUUID()}`;
      let reservedAdminBudget = false;
      try {
        await db.runTransaction(async tx => {
          const facts = await readAdminBudgetReservation(reservationId, 'send', maximumMicros, tx, db, now);
          if (facts) {
            stageAdminBudgetReservation(facts, tx, db);
            reservedAdminBudget = true;
          }
        });
      } catch (error) {
        stateChanged = true;
        incident.lastAlertAt = now;
        incident.cooldownUntil = now + SIGNAL_COOLDOWN_MS;
        incident.deliveryState = 'failed';
        incident.lastAlertErrorClass = error instanceof HttpError && error.code === 'PLATFORM_WORK_CLOSED' ? 'BUDGET_BLOCKED' : 'ALERT_REJECTED';
        collector.recordBoundaryError({
          boundary: 'alert_channel',
          errorClass: incident.lastAlertErrorClass,
          httpStatus: error instanceof HttpError ? error.status : 503,
          providerCode: error instanceof HttpError && error.code ? error.code : 'ALERT_BUDGET_FAILED',
        });
        continue;
      }

      let result: DeliveryResult;
      try {
        result = await client.sendText({
          to: target.phone,
          text: alert.formattedMessage,
          externalId: randomUUID(),
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        result = { status: 'unknown' };
      }

      stateChanged = true;
      incident.lastAlertAt = now;
      incident.cooldownUntil = now + SIGNAL_COOLDOWN_MS;

      if (result.status === 'accepted') {
        incident.deliveryState = 'sent';
        incident.lastAlertErrorClass = null;
        dispatched += 1;
        if (reservedAdminBudget) {
          try {
            await db.runTransaction(async tx => {
              const facts = await readAdminBudgetSettlement(reservationId, tx, db);
              stageAdminBudgetSettlement(facts, maximumMicros, tx, db);
            });
          } catch { /* Best effort settlement after confirmed acceptance. */ }
        }
      } else if (result.status === 'rejected' || result.status === 'cancelled') {
        incident.deliveryState = 'failed';
        incident.lastAlertErrorClass = 'ALERT_REJECTED';
        collector.recordBoundaryError({
          boundary: 'alert_channel',
          errorClass: 'ALERT_REJECTED',
          httpStatus: null,
          providerCode: result.status === 'rejected' ? 'YCLOUD_REJECTED' : 'YCLOUD_CANCELLED',
        });
        if (reservedAdminBudget) {
          try {
            await db.runTransaction(async tx => {
              const facts = await readAdminBudgetSettlement(reservationId, tx, db);
              stageAdminBudgetSettlement(facts, 0, tx, db);
            });
          } catch { /* Best effort release on proven non-send. */ }
        }
      } else {
        incident.deliveryState = 'uncertain';
        incident.lastAlertErrorClass = 'ALERT_UNCERTAIN';
        collector.recordBoundaryError({
          boundary: 'alert_channel',
          errorClass: 'ALERT_UNCERTAIN',
          httpStatus: null,
          providerCode: 'YCLOUD_UNKNOWN',
        });
      }
    }
  }

  if (options?.persist !== false && stateChanged) {
    const ok = await persistOperationalState(db, nextState);
    if (!ok) {
      nextState.signalWriteFailures += 1;
    }
  }

  const nextOverview = operationalSignalsOverviewSchema.parse(applyStateToOverview(overview, nextState));
  return {
    enabled: true,
    dispatched,
    latestState: nextOverview.alertDelivery.latestState,
    overview: nextOverview,
  };
}

export async function readOperationalSignalsOverview(
  actor: { uid: string },
  db: Database = getAdminDb(),
  options?: {
    now?: number;
    dispatchAlerts?: boolean;
    alertClient?: OperationalAlertClient;
  },
): Promise<OperationalSignalsOverview> {
  if (!actor?.uid || !isSuperadmin(actor.uid)) {
    throw new HttpError(403, 'Forbidden');
  }

  const now = options?.now ?? Date.now();
  const maintenanceMode = process.env.SARIN_MAINTENANCE === 'true';
  const isRecovery = recoveryRestricted({ SARIN_RECOVERY_MODE: process.env.SARIN_RECOVERY_MODE });
  const alertsEnabled = process.env.SARIN_OPERATIONAL_ALERTS_ENABLED === 'true' && !maintenanceMode && !isRecovery;

  let localReadFailures = 0;

  let collector = null;
  let queueLive: NonNullable<OperationalEvaluationInput['queueLive']> = { available: false, stats: null };
  try {
    collector = getProcessOperationalCollector().snapshot(now);
    queueLive = { available: true, stats: getSarinQueueStats() };
  } catch {
    localReadFailures += 1;
  }

  const workerAndState = await readWorkerAndPreviousState(db);
  const [actualReservations, budgetsResult] = await Promise.all([
    readUncertainReservations(db, now, workerAndState.worker.data),
    readBudgets(db, now),
  ]);

  localReadFailures += workerAndState.readFailures + actualReservations.readFailures + budgetsResult.readFailures;
  if (localReadFailures > 0) {
    serverCounters().signalReadFailures += localReadFailures;
  }

  const totalReadFailures = Math.max(
    serverCounters().signalReadFailures,
    (workerAndState.previousState?.signalReadFailures ?? 0) + localReadFailures,
  );
  const totalWriteFailures = Math.max(
    serverCounters().signalWriteFailures,
    workerAndState.previousState?.signalWriteFailures ?? 0,
  );

  const evaluated = evaluateOperationalSignals({
    now,
    maintenanceMode,
    alertsEnabled,
    collector,
    worker: workerAndState.worker,
    queueLive,
    uncertainReservations: actualReservations.reservations,
    budgets: budgetsResult.budgets,
    previousState: workerAndState.previousState,
    signalWriteFailures: totalWriteFailures,
    signalReadFailures: totalReadFailures,
  });

  const reconciled = await reconcileIncidentCooldowns(workerAndState.previousState, evaluated, {
    alertsEnabled,
    signalWriteFailures: evaluated.degradation.signalWriteFailures,
    signalReadFailures: evaluated.degradation.signalReadFailures,
  });

  const updatedOverview = applyStateToOverview(evaluated, reconciled.state);

  if (options?.dispatchAlerts !== false && alertsEnabled && reconciled.alertsToDispatch.length > 0) {
    const dispatched = await dispatchOperationalAlertsIfEnabled(updatedOverview, db, {
      now,
      alertClient: options?.alertClient,
      pendingAlerts: reconciled.alertsToDispatch,
      persist: true,
    });
    return dispatched.overview;
  }

  if (reconciled.changed && !isRecovery) {
    const ok = await persistOperationalState(db, reconciled.state);
    if (!ok) {
      return operationalSignalsOverviewSchema.parse({
        ...updatedOverview,
        degradation: {
          ...updatedOverview.degradation,
          signalWriteFailures: updatedOverview.degradation.signalWriteFailures + 1,
        },
      });
    }
  }

  return operationalSignalsOverviewSchema.parse(updatedOverview);
}
