import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, createElement, type ReactNode } from 'react';
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@/lib/storage/types';
import { buildSupportScenario } from './platform-support-fixtures';
import { seedConsents, token as linkToken } from './platform-whatsapp-link-fixtures';
import { now as waNow } from './platform-whatsapp-test-fixtures';

const CANARIES = [
  'sk-canary-999',
  'Bearer jwt-canary',
  'jwt-canary',
  '+573005550199',
  'persona@ejemplo.test',
  'cuerpo de cita confidencial',
] as const;

const authState = vi.hoisted(() => ({
  uid: 'demo-admin' as string | null,
  db: null as Database | null,
  clientUid: 'demo-admin' as string | null,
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

vi.mock('@/lib/firebase/client', () => ({
  getFirebaseClient: () => ({
    auth: {
      currentUser: authState.clientUid
        ? { uid: authState.clientUid, getIdToken: async () => `token-${authState.clientUid}` }
        : null,
    },
  }),
}));

vi.mock('@/lib/server/auth', async () => {
  const { HttpError } = await import('@/lib/server/http');
  return {
    isSuperadmin: (uid: string) => Boolean(process.env.SUPERADMIN_UID) && uid === process.env.SUPERADMIN_UID,
    requireUser: async () => {
      if (!authState.uid) throw new HttpError(401, 'Inicia sesion para continuar.');
      return { uid: authState.uid };
    },
    requireSuperadmin: async () => {
      if (!authState.uid) throw new HttpError(401, 'Inicia sesion para continuar.');
      if (authState.uid !== process.env.SUPERADMIN_UID) throw new HttpError(403, 'Forbidden');
      return { uid: authState.uid };
    },
  };
});

vi.mock('@/components/app-shell', () => ({
  Notice: ({ children, error }: { children: ReactNode; error?: boolean }) =>
    createElement('p', { role: error ? 'alert' : 'status' }, children),
}));

import { GET as getAdminSignals } from '@/app/api/admin/operational-signals/route';
import { GET as getInternalSignals, POST as postInternalSignals } from '@/app/api/internal/operational-signals/route';
import { AdminOperationalSignals } from '@/components/admin-operational-signals';
import { completeChat, probeEngine } from '@/lib/sarin/engine';
import {
  PriorityFifoQueue,
  getSarinQueueOperationalMetrics,
  getSarinQueueStats,
} from '@/lib/sarin/queue';
import { DEFAULT_AI_BUDGET_LIMITS } from '@/lib/server/ai-budget';
import { recordAiUsage } from '@/lib/server/ai-usage';
import {
  getOperationalCollector,
  readOperationalSignalsOverview,
  resetOperationalSignalsForTest,
} from '@/lib/server/operational-signals';
import { configurePlatformSupportRecipient } from '@/lib/server/platform-support-notifications';
import { savePlatformAdminBudget } from '@/lib/server/platform-whatsapp-admin-budget';
import { readPlatformWhatsAppLinkStatus } from '@/lib/server/platform-whatsapp-link';
import { createCloudflareDatabase, StorageError, type DataTransport } from '@/lib/storage/database';
import { classifyBackupDocument } from '../scripts/lib/recovery-backup.mjs';
import type { DataCommand, DataCommitResult, DataReadResult } from '../shared/data-protocol';
import {
  OPERATIONAL_SIGNALS_DOC_PATH,
  OPERATIONAL_SIGNALS_WORKER_DOC_PATH,
  SIGNAL_FAMILIES,
  operationalSignalsOverviewSchema,
  operationalSignalsWorkerSchema,
  type OperationalSignalsOverview,
} from '../shared/operational-signals';
import { QUOTA_TERMINAL } from '../shared/response-quota-records';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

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

function assertNoCanaries(value: unknown, label: string): void {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  for (const canary of CANARIES) {
    expect(serialized, `${label} leaked ${canary}`).not.toContain(canary);
  }
}

function textContent(node: ReactTestInstance | string): string {
  return typeof node === 'string' ? node : node.children.map(textContent).join('');
}

type LocalD1Prepared = {
  all: <T = Record<string, unknown>>() => Promise<{ results: T[] }>;
  run: () => Promise<unknown>;
};

type LocalD1 = {
  exec: (sql: string) => Promise<unknown>;
  prepare: (sql: string) => LocalD1Prepared & {
    bind: (...args: unknown[]) => LocalD1Prepared;
  };
};

type WorkerTestRuntime = {
  db: LocalD1;
  recoveryDb: LocalD1;
  dispose: () => Promise<void>;
  executeData: (command: DataCommand, options?: { now?: number; recoveryMode?: string }) => Promise<DataReadResult | DataCommitResult>;
  invokeIdentity: (input: { kind: 'jwks' | 'mint'; mode: 'ok' | 'throw' | 'timeout' | 'config_invalid'; message?: string; now?: number }) => Promise<{ status: number; body: unknown }>;
  invokeProxy: (input: { url: string; method?: string; headers?: Record<string, string>; body?: string | null; env?: Record<string, string>; upstreamMode?: 'ok' | 'throw' | 'timeout' | 'non_json_502' | 'next_admin'; message?: string; now?: number }) => Promise<{ status: number; headers: Record<string, string>; body: string; forwardedHeaders: Record<string, string> | null }>;
  runScheduled: (input?: { now?: number; env?: Record<string, string>; failAdminPaymentCommit?: boolean; failD1SignalWrites?: boolean }) => Promise<{ internalCalls: number; writeFailures: number }>;
  runHealthyCron: (now: number, env?: Record<string, string>) => Promise<void>;
  resetSqlState: () => Promise<void>;
};

let cachedWorkerBundleText: string | null = null;

function buildWorkerBundleText(): string {
  if (cachedWorkerBundleText) return cachedWorkerBundleText;
  const require = createRequire(import.meta.url);
  const cloudflarePkg = fileURLToPath(new URL('../cloudflare/package.json', import.meta.url));
  const cfRequire = createRequire(cloudflarePkg);
  const wranglerRequire = createRequire(cfRequire.resolve('wrangler/package.json'));
  const { buildSync } = wranglerRequire('esbuild');
  const result = buildSync({
    stdin: {
      resolveDir: fileURLToPath(new URL('../cloudflare/', import.meta.url)),
      contents: `
        import worker from './src/index.ts';
        import { handlePublicIdentityRequest, handleIdentityOutbound } from './src/identity.ts';
        import { executeDataCommand, DataError } from './src/data.ts';
        import { getWorkerSignalWriteFailures } from './src/operational-signals.ts';

        function collectHeaders(headers) {
          const out = {};
          for (const [k, v] of headers.entries()) out[k.toLowerCase()] = v;
          return out;
        }

        async function withClock(now, fn) {
          if (typeof now !== 'number') return fn();
          const realNow = Date.now;
          Date.now = () => now;
          try { return await fn(); }
          finally { Date.now = realNow; }
        }

        function createWaitUntil() {
          const pending = [];
          return {
            ctx: { waitUntil(p) { pending.push(Promise.resolve(p)); } },
            async flush() { await Promise.all(pending.splice(0)); },
          };
        }

        function wrapFailingDb(db, options) {
          const adminPaymentStmts = new WeakSet();
          function wrapStmt(stmt, isAdminPayment) {
            const proxy = new Proxy(stmt, {
              get(target, key) {
                if (key === 'bind') {
                  return (...args) => {
                    if (options.failD1SignalWrites && args.some(a => a === 'serverSettings/operationalSignalsWorker')) {
                      throw new Error('D1 signal write outage');
                    }
                    const touchesPayment = isAdminPayment || args.some(a => typeof a === 'string' && a.startsWith('adminPaymentActions/'));
                    return wrapStmt(target.bind(...args), touchesPayment);
                  };
                }
                const value = Reflect.get(target, key);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            });
            if (isAdminPayment) adminPaymentStmts.add(proxy);
            return proxy;
          }
          return {
            prepare(sql) {
              return wrapStmt(db.prepare(sql), false);
            },
            async batch(statements) {
              if (options.failAdminPaymentCommit && statements.some(s => adminPaymentStmts.has(s))) {
                throw new Error('synthetic admin payment retention failure');
              }
              return db.batch(statements);
            },
          };
        }

        export default {
          async fetch(request, env) {
            const url = new URL(request.url);
            const payload = request.method === 'POST' ? await request.json() : {};
            const baseEnv = { ...env, ...(payload.env || {}) };

            if (url.pathname === '/__test/data') {
              try {
                const res = await withClock(payload.now, () => executeDataCommand(payload.command, { ...baseEnv, ...(payload.recoveryMode ? { SARIN_RECOVERY_MODE: payload.recoveryMode } : {}) }));
                return Response.json(res);
              } catch (error) {
                const status = error instanceof DataError ? error.status : 503;
                const code = error instanceof DataError ? error.code : 'DATA_UNAVAILABLE';
                return Response.json({ code, error: 'Storage error' }, { status });
              }
            }

            if (url.pathname === '/__test/identity') {
              const wait = createWaitUntil();
              const makeErr = () => {
                if (payload.mode === 'timeout') {
                  const err = new Error(payload.message || 'timed out');
                  err.name = 'TimeoutError';
                  return err;
                }
                if (payload.mode === 'config_invalid') {
                  return new Error('La identidad de Google no está configurada.');
                }
                return new Error(payload.message || 'identity outage');
              };
              const identityEnv = {
                ...baseEnv,
                SARIN_APP: { idFromName: name => ({ toString: () => 'id:' + name }) },
                SARIN_IDENTITY: {
                  getByName: () => ({
                    async getJwks() {
                      if (payload.mode !== 'ok') throw makeErr();
                      return { keys: [{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y', alg: 'ES256', use: 'sig', kid: 'k1' }] };
                    },
                    async mintToken() {
                      if (payload.mode !== 'ok') throw makeErr();
                      return { subject_token: 'synthetic-subject-token' };
                    },
                  }),
                },
              };
              const response = await withClock(payload.now, async () => {
                if (payload.kind === 'jwks') {
                  const res = await handlePublicIdentityRequest(new Request('https://sarinbotsaas.pages.dev/.well-known/jwks.json'), identityEnv, wait.ctx);
                  await wait.flush();
                  return res;
                }
                const res = await handleIdentityOutbound(
                  new Request('http://sarin-google.internal/token'),
                  identityEnv,
                  { containerId: 'id:sarin-global-app', className: 'SarinApp', waitUntil: wait.ctx.waitUntil },
                );
                await wait.flush();
                return res;
              });
              return Response.json({ status: response.status, body: await response.json() });
            }

            if (url.pathname === '/__test/proxy') {
              const wait = createWaitUntil();
              let forwardedHeaders = null;
              const upstreamMode = payload.upstreamMode || 'ok';
              const proxyEnv = {
                ...baseEnv,
                SARIN_IDENTITY: { getByName: () => ({ async getJwks() { return { keys: [] }; } }) },
                SARIN_APP: {
                  idFromName: name => name,
                  get: () => ({
                    async fetch(forwarded) {
                      forwardedHeaders = collectHeaders(forwarded.headers);
                      if (upstreamMode === 'throw') throw new Error(payload.message || 'proxy down');
                      if (upstreamMode === 'timeout') {
                        const err = new Error(payload.message || 'proxy timeout');
                        err.name = 'TimeoutError';
                        throw err;
                      }
                      if (upstreamMode === 'non_json_502') {
                        return new Response(payload.message || 'non-json upstream crash', { status: 502 });
                      }
                      return Response.json({ ok: true, forwardedUrl: forwarded.url });
                    },
                  }),
                },
              };
              const req = new Request(payload.url, {
                method: payload.method || 'GET',
                headers: payload.headers || {},
                ...(payload.body !== undefined && payload.body !== null ? { body: payload.body } : {}),
              });
              const response = await withClock(payload.now, async () => {
                const res = await worker.fetch(req, proxyEnv, wait.ctx);
                await wait.flush();
                return res;
              });
              return Response.json({
                status: response.status,
                headers: collectHeaders(response.headers),
                body: await response.text(),
                forwardedHeaders,
              });
            }

            if (url.pathname === '/__test/scheduled') {
              let internalCalls = 0;
              const wrappedDb = (payload.failAdminPaymentCommit || payload.failD1SignalWrites)
                ? wrapFailingDb(baseEnv.SARIN_DB, payload)
                : baseEnv.SARIN_DB;
              const schedEnv = {
                ...baseEnv,
                SARIN_DB: wrappedDb,
                SARIN_APP: {
                  idFromName: name => name,
                  get: () => ({
                    async startAndWaitForPorts() {},
                    async fetch(req) {
                      if (new URL(req.url).pathname === '/api/internal/operational-signals') internalCalls += 1;
                      return new Response(null, { status: 204 });
                    },
                  }),
                },
              };
              await withClock(payload.now, () => worker.scheduled({}, schedEnv));
              return Response.json({ internalCalls, writeFailures: getWorkerSignalWriteFailures() });
            }

            return new Response('not found', { status: 404 });
          },
        };
      `,
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    external: ['cloudflare:workers'],
  });
  const bundleText: string = result.outputFiles[0].text;
  cachedWorkerBundleText = bundleText;
  return bundleText;
}

async function createWorkerTestRuntime(options?: { witness?: boolean }): Promise<WorkerTestRuntime> {
  const cfRequire = createRequire(fileURLToPath(new URL('../cloudflare/package.json', import.meta.url)));
  const wranglerRequire = createRequire(cfRequire.resolve('wrangler/package.json'));
  const { Miniflare, convertV4MiniflareOptions } = wranglerRequire('miniflare') as {
    Miniflare: new (opts: unknown) => {
      getD1Database: (binding: string) => Promise<LocalD1>;
      dispatchFetch: (url: string, init?: RequestInit) => Promise<Response>;
      dispose: () => Promise<void>;
    };
    convertV4MiniflareOptions: (opts: unknown) => unknown;
  };

  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: buildWorkerBundleText(),
    compatibilityDate: '2026-10-13',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: { SARIN_DB: 'sarin-ops-int-db', SARIN_RECOVERY_DB: 'sarin-ops-int-recovery' },
    r2Buckets: { SARIN_FILES: 'sarin-ops-int-files', SARIN_BACKUPS: 'sarin-ops-int-backups' },
    bindings: options?.witness
      ? {
          SARIN_WITNESS_ENABLED: 'true',
          SARIN_RECOVERY_RESOURCE_ID: 'a'.repeat(64),
          SARIN_BACKUP_HMAC_KEY: 'demo-'.repeat(10),
          SARIN_BACKUP_EXPORT_TOKEN: 'demo-export-token',
          SARIN_BACKUP_RECIPIENT: 'demo-recipient',
          SARIN_DATA_BACKEND: 'd1',
        }
      : { SARIN_DATA_BACKEND: 'd1' },
  }));

  try {
    const db = await mf.getD1Database('SARIN_DB');
    const recoveryDb = await mf.getD1Database('SARIN_RECOVERY_DB');

    const migrationsDir = fileURLToPath(new URL('../cloudflare/migrations/', import.meta.url));
    for (const file of readdirSync(migrationsDir).filter(name => /^\d+.*\.sql$/.test(name)).sort()) {
      const sql = readFileSync(path.join(migrationsDir, file), 'utf8');
      await db.exec(sql.replace(/^--.*$/gm, '').replace(/\r?\n/g, ' '));
    }
    const recoverySql = readFileSync(
      fileURLToPath(new URL('../cloudflare/recovery-migrations/0001_recovery_control.sql', import.meta.url)),
      'utf8',
    );
    await recoveryDb.exec(recoverySql.replace(/^--.*$/gm, '').replace(/\r?\n/g, ' '));
    if (options?.witness) {
      await recoveryDb.prepare('INSERT INTO recovery_witness_start VALUES(1,?,0,1000)').bind('a'.repeat(64)).run();
    }

    const call = async <T>(route: string, body: Record<string, unknown>): Promise<T> => {
      const res = await mf.dispatchFetch(`http://ops-int.test${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return res.json() as Promise<T>;
    };

    const executeData: WorkerTestRuntime['executeData'] = async (command, opts) => {
      const res = await mf.dispatchFetch('http://ops-int.test/__test/data', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command, now: opts?.now ?? BASE_TIME, recoveryMode: opts?.recoveryMode }),
      });
      const json = await res.json() as DataReadResult | DataCommitResult | { code: string };
      if (!res.ok) {
        throw new StorageError(res.status, 'code' in json && typeof json.code === 'string' ? json.code : 'DATA_UNAVAILABLE');
      }
      return json as DataReadResult | DataCommitResult;
    };

    const invokeIdentity: WorkerTestRuntime['invokeIdentity'] = input => call('/__test/identity', input);
    const invokeProxy: WorkerTestRuntime['invokeProxy'] = input => call('/__test/proxy', input);
    const runScheduled: WorkerTestRuntime['runScheduled'] = input => call('/__test/scheduled', input ?? {});
    const runHealthyCron = async (now: number, env?: Record<string, string>) => {
      await runScheduled({ now, env });
    };
    const resetSqlState = async () => {
      await invokeIdentity({ kind: 'jwks', mode: 'ok', now: BASE_TIME });
      await invokeProxy({ url: 'https://sarinbotsaas.pages.dev/api/session', upstreamMode: 'ok', now: BASE_TIME });
      await db.exec('DELETE FROM app_documents; DELETE FROM app_commits;');
    };

    return {
      db,
      recoveryDb,
      dispose: () => mf.dispose(),
      executeData,
      invokeIdentity,
      invokeProxy,
      runScheduled,
      runHealthyCron,
      resetSqlState,
    };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}

function connectRuntimeDb(runtime: WorkerTestRuntime, getNow: () => number, extraTransport?: DataTransport): Database {
  const baseTransport: DataTransport = command => runtime.executeData(command, {
    now: getNow(),
    recoveryMode: process.env.SARIN_RECOVERY_MODE,
  });
  return createCloudflareDatabase(extraTransport ?? baseTransport);
}

describe('R0-OBS-I real D1, Workerd and container integration gate', () => {
  let runtime: WorkerTestRuntime;
  let activeNow = BASE_TIME;
  let tree: ReactTestRenderer | null = null;

  beforeAll(async () => {
    runtime = await createWorkerTestRuntime();
  }, 30000);

  afterAll(async () => {
    await runtime?.dispose();
  });

  beforeEach(async () => {
    activeNow = BASE_TIME;
    resetOperationalSignalsForTest();
    await runtime.resetSqlState();
    authState.uid = 'demo-admin';
    authState.clientUid = 'demo-admin';
    authState.db = connectRuntimeDb(runtime, () => activeNow);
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

  afterEach(async () => {
    if (tree) {
      await act(async () => tree?.unmount());
      tree = null;
    }
    resetOperationalSignalsForTest();
    authState.db = null;
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('1. integrates identity_wif, container_proxy and engine boundaries end-to-end across D1 with recovery', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => activeNow);
    await runtime.runHealthyCron(activeNow);

    // identity_wif getJwks + mintToken errors with synthetic canaries -> critical
    const jwksFail = await runtime.invokeIdentity({
      kind: 'jwks',
      mode: 'throw',
      message: 'sk-canary-999 Bearer jwt-canary persona@ejemplo.test',
      now: activeNow,
    });
    expect(jwksFail.status).toBe(503);
    assertNoCanaries(jwksFail.body, 'jwks 503 response');

    const mintFail = await runtime.invokeIdentity({
      kind: 'mint',
      mode: 'config_invalid',
      now: activeNow + 1000,
    });
    expect(mintFail.status).toBe(503);

    let overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow + 2000 });
    expect(overview.families.engine_errors_and_latency.severity).toBe('critical');
    expect(overview.families.engine_errors_and_latency.code).toBe('IDENTITY_WIF_ERROR');

    // Recover identity_wif and age out 15m window -> ok
    expect((await runtime.invokeIdentity({ kind: 'jwks', mode: 'ok', now: activeNow + 3000 })).status).toBe(200);
    activeNow = BASE_TIME + 16 * 60_000;
    await runtime.runHealthyCron(activeNow);
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow });
    expect(overview.families.engine_errors_and_latency.severity).toBe('ok');

    // container_proxy: 3 errors -> warning, >5 consecutive or >=5m sustained outage -> critical, then recover
    for (const [idx, mode] of (['throw', 'timeout', 'non_json_502'] as const).entries()) {
      const proxyErr = await runtime.invokeProxy({
        url: 'https://sarinbotsaas.pages.dev/api/sarin/chat',
        upstreamMode: mode,
        message: '+573005550199 cuerpo de cita confidencial',
        now: activeNow + idx * 1000,
      });
      expect(proxyErr.status).toBe(503);
      assertNoCanaries(proxyErr.body, 'proxy 503 body');
    }
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow + 5000 });
    expect(overview.families.engine_errors_and_latency.severity).toBe('warning');
    expect(overview.families.engine_errors_and_latency.code).toBe('BOUNDARY_ERRORS_WARNING');

    // Push outage duration >= 5m and > 5 consecutive failures -> critical
    for (let step = 1; step <= 3; step++) {
      await runtime.invokeProxy({
        url: 'https://sarinbotsaas.pages.dev/api/sarin/chat',
        upstreamMode: 'throw',
        now: activeNow + step * 110_000,
      });
    }
    const outageCheckAt = activeNow + 340_000;
    await runtime.runHealthyCron(outageCheckAt);
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: outageCheckAt });
    expect(overview.families.engine_errors_and_latency.severity).toBe('critical');

    // Proxy success clears streak, and advancing 16m clears 15m window
    await runtime.invokeProxy({
      url: 'https://sarinbotsaas.pages.dev/api/session',
      upstreamMode: 'ok',
      now: outageCheckAt + 1000,
    });
    activeNow = outageCheckAt + 16 * 60_000;
    await runtime.runHealthyCron(activeNow);
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow });
    expect(overview.families.engine_errors_and_latency.severity).toBe('ok');

    // Engine providers: Gemini CONFIG_INVALID, DeepSeek 4XX/5XX/TIMEOUT/RESPONSE_INVALID, Ollama probe, p95 > 15s -> warning -> critical -> ok
    vi.stubEnv('SARIN_CHAT_PROVIDER', 'gemini');
    vi.stubEnv('GEMINI_BILLING_VERIFIED', 'false');
    await expect(completeChat([{ role: 'user', content: 'hola' }])).rejects.toMatchObject({ status: 503 });

    vi.stubEnv('SARIN_CHAT_PROVIDER', 'deepseek');
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response('sk-canary-999', { status: 429 }))
      .mockResolvedValueOnce(new Response('Bearer jwt-canary', { status: 502 }))
      .mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
      .mockResolvedValueOnce(new Response('{"choices":[]}', { status: 200 })));
    await expect(completeChat([{ role: 'user', content: 'cuerpo de cita confidencial' }])).rejects.toMatchObject({ status: 503 });
    await expect(completeChat([{ role: 'user', content: 'cuerpo de cita confidencial' }])).rejects.toMatchObject({ status: 503 });
    await expect(completeChat([{ role: 'user', content: 'cuerpo de cita confidencial' }])).rejects.toMatchObject({ status: 503 });
    await expect(completeChat([{ role: 'user', content: 'cuerpo de cita confidencial' }])).rejects.toMatchObject({ status: 502 });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('err', { status: 503 })));
    expect((await probeEngine('ollama')).online).toBe(false);

    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow + 1000 });
    expect(overview.families.engine_errors_and_latency.severity).toBe('warning');
    expect(overview.recentErrors.map(e => e.errorClass)).toEqual(
      expect.arrayContaining(['CONFIG_INVALID', 'UPSTREAM_4XX', 'UPSTREAM_5XX', 'TIMEOUT', 'RESPONSE_INVALID']),
    );

    // High p95 latency (> 15000ms) warning when error counters age out
    activeNow += 16 * 60_000;
    await runtime.runHealthyCron(activeNow);
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => {
      activeNow += 16_000;
      return Response.json({ choices: [{ message: { role: 'assistant', content: 'OK' } }] });
    }));
    await completeChat([{ role: 'user', content: 'hola' }], undefined, { provider: 'ollama' });
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow });
    expect(overview.families.engine_errors_and_latency.severity).toBe('warning');
    expect(overview.families.engine_errors_and_latency.code).toBe('ENGINE_LATENCY_WARNING');

    // > 5 consecutive Ollama failures -> critical -> success + 16m -> ok
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network down')));
    for (let i = 0; i < 6; i++) {
      await expect(completeChat([{ role: 'user', content: 'hola' }], undefined, { provider: 'ollama' })).rejects.toMatchObject({ status: 503 });
    }
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow + 100 });
    expect(overview.families.engine_errors_and_latency.severity).toBe('critical');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { role: 'assistant', content: 'Listo' } }] })));
    await completeChat([{ role: 'user', content: 'hola' }], undefined, { provider: 'ollama' });
    activeNow += 16 * 60_000;
    await runtime.runHealthyCron(activeNow);
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow });
    expect(overview.families.engine_errors_and_latency.severity).toBe('ok');
    nowSpy.mockRestore();
  });

  it('2. detects real D1 CAS retries, latency p95, 409 exhaustion, 413 limit, 503 recovery closure and recovers', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => activeNow);
    await runtime.runHealthyCron(activeNow);
    const secondDb = connectRuntimeDb(runtime, () => activeNow);

    // 5 real CAS conflicts between two D1 handles -> warning
    let conflicts = 0;
    await authState.db!.runTransaction(async tx => {
      await tx.get(authState.db!.collection('businesses').doc('demo-biz-cas'));
      if (conflicts < 5) {
        conflicts += 1;
        await secondDb.collection('businesses').doc(`demo-concurrent-${conflicts}`).set({ ok: true });
      }
      tx.set(authState.db!.collection('businesses').doc('demo-biz-cas'), { step: conflicts });
    });
    let overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow + 50 });
    expect(overview.families.d1_contention.severity).toBe('warning');
    expect(overview.families.d1_contention.code).toBe('D1_CAS_RETRY_WARNING');

    // D1 p95 latency > 2000ms -> warning
    activeNow += 16 * 60_000;
    await runtime.runHealthyCron(activeNow);
    const slowDb = connectRuntimeDb(runtime, () => activeNow, async cmd => {
      activeNow += 2_500;
      return runtime.executeData(cmd, { now: activeNow });
    });
    await slowDb.collection('businesses').doc('demo-biz-cas').get();
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow + 10 });
    expect(overview.families.d1_contention.severity).toBe('warning');
    expect(overview.families.d1_contention.code).toBe('D1_LATENCY_WARNING');

    // Real 409 exhaustion across 10 CAS retries -> critical
    await expect(authState.db!.runTransaction(async tx => {
      await tx.get(authState.db!.collection('businesses').doc('demo-biz-cas'));
      await secondDb.collection('businesses').doc(`demo-exhaust-${randomUUID()}`).set({ ok: true });
      tx.set(authState.db!.collection('businesses').doc('demo-biz-cas'), { fail: true });
    })).rejects.toMatchObject({ status: 409, code: 'DATA_CONFLICT' });
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow + 20 });
    expect(overview.families.d1_contention.severity).toBe('critical');
    expect(overview.families.d1_contention.code).toBe('D1_CONFLICT_EXHAUSTED');

    // Real 413 DATA_LIMIT from Worker data.ts -> critical
    activeNow += 16 * 60_000;
    await runtime.runHealthyCron(activeNow);
    await expect(
      authState.db!.collection('businesses').doc('demo-too-big').set({ payload: 'x'.repeat(1_050_000) }),
    ).rejects.toMatchObject({ status: 413, code: 'DATA_LIMIT' });
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow + 10 });
    expect(overview.families.d1_contention.severity).toBe('critical');
    expect(overview.families.d1_contention.code).toBe('D1_LIMIT_413');

    // Real 503 DATA_UNAVAILABLE and DATA_RECOVERY_CLOSED -> critical, then recover after +16m
    activeNow += 16 * 60_000;
    await runtime.runHealthyCron(activeNow);
    const unavailableDb = connectRuntimeDb(runtime, () => activeNow, async () => {
      throw new StorageError(503, 'DATA_UNAVAILABLE');
    });
    await expect(unavailableDb.collection('businesses').doc('demo-biz-cas').get()).rejects.toMatchObject({ status: 503, code: 'DATA_UNAVAILABLE' });
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow + 10 });
    expect(overview.families.d1_contention.severity).toBe('critical');
    expect(overview.families.d1_contention.code).toBe('D1_UNAVAILABLE_503');

    activeNow += 16 * 60_000;
    await runtime.runHealthyCron(activeNow);
    vi.stubEnv('SARIN_RECOVERY_MODE', 'recovery');
    await expect(
      authState.db!.runTransaction(async tx => {
        tx.set(authState.db!.collection('businesses').doc('demo-biz-cas'), { blocked: true });
      }),
    ).rejects.toMatchObject({ status: 503, code: 'DATA_RECOVERY_CLOSED' });
    vi.stubEnv('SARIN_RECOVERY_MODE', 'normal');
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow + 10 });
    expect(overview.families.d1_contention.severity).toBe('critical');

    activeNow += 16 * 60_000;
    await runtime.runHealthyCron(activeNow);
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow });
    expect(overview.families.d1_contention).toMatchObject({ severity: 'ok', code: 'OK' });
    nowSpy.mockRestore();
  });

  it('3. verifies queue_pressure depth >=32, waitP95 >30s, 429 rejections, 5-key stats and recovery', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => activeNow);
    await runtime.runHealthyCron(activeNow);

    expect(Object.keys(getSarinQueueStats()).sort()).toEqual([
      'activeSlots',
      'criticalQueued',
      'maxSlots',
      'normalQueued',
      'queuedRequests',
    ]);

    // Depth >= 32 -> warning
    const depthQueue = new PriorityFifoQueue(1, 40, 1000);
    let releaseDepth!: () => void;
    const gateDepth = new Promise<void>(resolve => { releaseDepth = resolve; });
    const tasks: Promise<unknown>[] = [depthQueue.run(() => gateDepth)];
    for (let i = 0; i < 32; i++) tasks.push(depthQueue.run(async () => i));
    expect(getSarinQueueOperationalMetrics(activeNow).highWaterQueued).toBeGreaterThanOrEqual(32);

    let overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow + 10 });
    expect(overview.families.queue_pressure.severity).toBe('warning');
    expect(overview.families.queue_pressure.code).toBe('QUEUE_DEPTH_WARNING');

    releaseDepth();
    await Promise.allSettled(tasks);

    // waitP95 > 30000ms -> warning
    activeNow += 16 * 60_000;
    await runtime.runHealthyCron(activeNow);
    const waitQueue = new PriorityFifoQueue(1, 4, 120_000);
    let releaseWait!: () => void;
    const gateWait = new Promise<void>(resolve => { releaseWait = resolve; });
    const w1 = waitQueue.run(() => gateWait);
    const w2 = waitQueue.run(async () => 'done');
    activeNow += 35_000;
    releaseWait();
    await Promise.allSettled([w1, w2]);
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow + 10 });
    expect(overview.families.queue_pressure.severity).toBe('warning');
    expect(overview.families.queue_pressure.code).toBe('QUEUE_WAIT_WARNING');

    // Full rejection 429 -> critical
    const fullQueue = new PriorityFifoQueue(1, 1, 5000);
    let releaseFull!: () => void;
    const gateFull = new Promise<void>(resolve => { releaseFull = resolve; });
    const f1 = fullQueue.run(() => gateFull);
    const f2 = fullQueue.run(async () => 1);
    await expect(fullQueue.run(async () => 2)).rejects.toMatchObject({ status: 429 });
    releaseFull();
    await Promise.allSettled([f1, f2]);
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow + 20 });
    expect(overview.families.queue_pressure.severity).toBe('critical');
    expect(overview.families.queue_pressure.code).toBe('QUEUE_FULL_429');

    // Advance 16m so QUEUE_FULL_429 cools out before checking QUEUE_TIMEOUT_429
    activeNow += 16 * 60_000;
    await runtime.runHealthyCron(activeNow);

    // Timeout rejection 429 -> critical, then recover after 16m -> ok
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    activeNow += 100;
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
    vi.useRealTimers();

    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow + 200 });
    expect(overview.families.queue_pressure.severity).toBe('critical');
    expect(overview.families.queue_pressure.code).toBe('QUEUE_TIMEOUT_429');

    activeNow += 16 * 60_000;
    await runtime.runHealthyCron(activeNow);
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: activeNow });
    expect(overview.families.queue_pressure.severity).toBe('ok');
    nowSpy.mockRestore();
  });

  it('4. detects uncertain_reservations (>=15m, >=24h, recoverWorkerResponseQuota failure) in real D1', async () => {
    const { day, month } = bogotaDayAndMonth(BASE_TIME);
    const turnId = 'b'.repeat(64);
    await authState.db!.collection('responseQuotaTurns').doc(turnId).set({
      reservationId: turnId,
      scopeId: 'business_demo',
      periodId: 'period_demo',
      attemptId: randomUUID(),
      fingerprint: 'c'.repeat(64),
      status: 'reserved',
      startedAt: BASE_TIME - 1_000_000,
      mode: 'sarin_client',
      channel: 'web',
    });
    await runtime.runHealthyCron(BASE_TIME);

    let overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME });
    expect(overview.families.uncertain_reservations.severity).toBe('warning');
    expect(overview.families.uncertain_reservations.code).toBe('UNCERTAIN_RESERVATION_15M');

    const callId = randomUUID();
    await authState.db!.collection('aiBudgetCalls').doc(callId).set({
      version: 1,
      id: callId,
      callId,
      provider: 'deepseek',
      model: 'deepseek-flash',
      pricingVersion: 'v1',
      inputNanoUsdPerToken: 1,
      outputNanoUsdPerToken: 1,
      businessId: 'demo',
      actorHash: 'd'.repeat(64),
      requestHash: 'e'.repeat(64),
      mode: 'sarin_client',
      createdAt: BASE_TIME - 90_000_000,
      periodIds: [`global_day_${day}`, `global_month_${month}`, `business_${'a'.repeat(64)}_day_${day}`, `business_${'a'.repeat(64)}_month_${month}`],
      maxTokens: 100,
      heldTokens: 100,
      maxCostNanoUsd: 1000,
      status: 'uncertain',
      actualTokens: null,
      actualCostNanoUsd: null,
      settledAt: null,
    });
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 50 });
    expect(overview.families.uncertain_reservations.severity).toBe('critical');
    expect(overview.families.uncertain_reservations.code).toBe('UNCERTAIN_RESERVATION_24H');

    // Clear documents, corrupt responseQuotaProtocol directly in SQLite -> scheduled fails recoverWorkerResponseQuota
    await runtime.db.exec('DELETE FROM app_documents;');
    await runtime.db.prepare(
      "INSERT INTO app_documents(path,parent,document_id,data,updated_at,blob) VALUES('serverSettings/responseQuotaProtocol','serverSettings','responseQuotaProtocol',?,?,NULL)",
    ).bind(JSON.stringify({ version: 2, invalid: true }), BASE_TIME).run();
    await runtime.runScheduled({ now: BASE_TIME + 100 });
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 100 });
    expect(overview.families.uncertain_reservations.severity).toBe('critical');
    expect(overview.families.uncertain_reservations.code).toBe('QUOTA_RECOVERY_FAILED');

    // Clean corrupt marker and recover via healthy Cron
    await runtime.db.exec("DELETE FROM app_documents WHERE path='serverSettings/responseQuotaProtocol';");
    await runtime.runHealthyCron(BASE_TIME + 200);
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 200 });
    expect(overview.families.uncertain_reservations.severity).toBe('ok');
  });

  it('5. verifies Cron backup 20h/24h, >=3 backlog cycles, invalidRecords/failedPhases, maintenance pause, and full D1 backup classification', async () => {
    // 5a. Dedicated witness runtime for BackupStatus 20.5h (warning), 25h (breached), 1h (ok)
    const backupRuntime = await createWorkerTestRuntime({ witness: true });
    try {
      const backupDb = connectRuntimeDb(backupRuntime, () => BASE_TIME);
      const day = new Date(BASE_TIME).toISOString().slice(0, 10);
      const backupEnv = { SARIN_BACKUP_ENABLED: 'true' };

      const seedBackupAge = async (ageMs: number, suffix: string) => {
        const bid = `00000000-0000-4000-8000-00000000000${suffix}`;
        const recoverableAt = BASE_TIME - ageMs;
        await backupRuntime.recoveryDb.exec('DELETE FROM backup_catalog; DELETE FROM backup_runs;');
        await backupRuntime.recoveryDb.prepare(
          "INSERT INTO backup_runs(backup_id,nonce,attempt,schedule_day,prechange,phase,active,started_at,deadline_at,expires_at,heartbeat_at,consumed,finished_at,failure_code,bytes) VALUES(?,?,?,?,0,'sealed',0,?,?,?,?,1,?,NULL,512)",
        ).bind(bid, 'nonce-' + suffix, 0, day, recoverableAt - 1000, recoverableAt + 60000, recoverableAt + 60000, recoverableAt, recoverableAt).run();
        await backupRuntime.recoveryDb.prepare(
          'INSERT INTO backup_catalog(backup_id,sealed_at,recoverable_at,envelope,snapshot_times,prechange) VALUES(?,?,?,?,?,0)',
        ).bind(bid, recoverableAt, recoverableAt, '{}', JSON.stringify({ auth: recoverableAt, config: recoverableAt, d1: recoverableAt, r2: recoverableAt })).run();
      };

      await seedBackupAge(Math.round(20.5 * 3_600_000), '1');
      await backupRuntime.runScheduled({ now: BASE_TIME, env: backupEnv });
      let bOverview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, backupDb, { now: BASE_TIME });
      expect(bOverview.families.cron_and_retention.severity).toBe('warning');
      expect(bOverview.families.cron_and_retention.code).toBe('BACKUP_WARNING');

      await seedBackupAge(25 * 3_600_000, '2');
      await backupRuntime.runScheduled({ now: BASE_TIME + 1000, env: backupEnv });
      bOverview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, backupDb, { now: BASE_TIME + 1000 });
      expect(bOverview.families.cron_and_retention.severity).toBe('critical');
      expect(bOverview.families.cron_and_retention.code).toBe('BACKUP_BREACHED');

      await seedBackupAge(3_600_000, '3');
      await backupRuntime.runScheduled({ now: BASE_TIME + 2000, env: backupEnv });
      bOverview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, backupDb, { now: BASE_TIME + 2000 });
      expect(bOverview.families.cron_and_retention.severity).toBe('ok');
    } finally {
      await backupRuntime.dispose();
    }

    // 5b. Backlog >= 3 cycles with 76 responseQuotaTurns -> warning on both cron_and_retention and uncertain_reservations, then 4th cycle -> ok
    await authState.db!.collection('serverSettings').doc('responseQuotaProtocol').set({
      version: 2,
      minimumWriterProtocol: 2,
      sourceSha: 'a'.repeat(40),
      oldWriterStoppedAt: BASE_TIME - 10_000,
      reviewArtifactSha256: 'b'.repeat(64),
    });
    await authState.db!.runTransaction(async tx => {
      for (let i = 1; i <= 76; i++) {
        const id = i.toString(16).padStart(64, '0');
        tx.set(authState.db!.collection('responseQuotaTurns').doc(id), {
          reservationId: id,
          scopeId: 'business_demo',
          periodId: 'period_demo',
          attemptId: randomUUID(),
          fingerprint: 'c'.repeat(64),
          status: 'reserved',
          startedAt: BASE_TIME - 60_000,
          mode: 'sarin_client',
          channel: 'web',
          nextAttemptAt: BASE_TIME + 3_600_000,
          execution: {
            protocol: 2,
            origin: 'v2',
            phase: 'may_have_dispatched',
            mayHaveDispatched: true,
            fenceRevision: 1,
            deadlineAt: BASE_TIME + 3_600_000,
            providerCallId: randomUUID(),
            result: null,
          },
        });
      }
    });

    for (let cycle = 0; cycle < 3; cycle++) {
      await runtime.runScheduled({ now: BASE_TIME + cycle * 120_000 });
    }
    let overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 240_000 });
    expect(overview.families.cron_and_retention.severity).toBe('warning');
    expect(overview.families.cron_and_retention.code).toBe('RETENTION_BACKLOG_WARNING');
    expect(overview.families.uncertain_reservations.severity).toBe('warning');
    expect(overview.families.uncertain_reservations.code).toBe('QUOTA_RECOVERY_BACKLOG');

    // 4th cycle completes discovery (76th turn) -> backlogCycles resets to 0 -> ok
    await runtime.runScheduled({ now: BASE_TIME + 360_000 });
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 360_000 });
    expect(overview.families.cron_and_retention.severity).toBe('ok');
    expect(overview.families.uncertain_reservations.severity).toBe('ok');

    // 5c. invalidRecords=1 on WhatsApp retention -> RETENTION_INTEGRITY_ERROR (critical)
    const waAt = BASE_TIME + 361_000;
    const waDigest = 'a'.repeat(64);
    await authState.db!.collection('platformWhatsAppEvents').doc('invalid').set({
      version: 1,
      provider: 'ycloud',
      purpose: 'platform_support',
      wabaId: '123456',
      phoneE164: '+573001234567',
      phoneNumberId: '654321',
      recordType: 'event',
      state: 'body_present',
      connectionRevision: 7,
      conversationId: waDigest,
      kind: 'incoming_text',
      occurredAt: waAt - 86_400_001,
      canonicalIdentity: waDigest,
      fingerprint: waDigest,
      receivedAt: waAt - 86_400_001,
      expiresAt: waAt - 1,
      bodyExpiresAt: waAt - 1,
      content: { version: 1, iv: 'corrupt', tag: 'bad', data: 'bad' },
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await runtime.runScheduled({ now: waAt, env: { PLATFORM_WHATSAPP_RETENTION_ENABLED: 'true' } });
    warnSpy.mockRestore();
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: waAt });
    expect(overview.families.cron_and_retention.severity).toBe('critical');
    expect(overview.families.cron_and_retention.code).toBe('RETENTION_INTEGRITY_ERROR');

    // Clean invalid WhatsApp event, then trigger failedPhases=1 in admin payment retention -> CRON_SUBTASK_FAILED (critical)
    await authState.db!.collection('platformWhatsAppEvents').doc('invalid').delete();
    const proposalUuid = '00000000-0000-4000-8000-000000000099';
    const proposalCreatedAt = waAt - 301_000;
    await authState.db!.collection('adminPaymentActions').doc(proposalUuid).set({
      version: 1,
      recordType: 'proposal',
      id: proposalUuid,
      actorUid: 'demo-admin',
      paymentId: 'pay-demo',
      action: 'approve',
      contextFingerprint: 'a'.repeat(64),
      revision: 1,
      createdAt: proposalCreatedAt,
      validUntil: proposalCreatedAt + 300_000,
      bodyExpiresAt: proposalCreatedAt + 300_000,
      expiresAt: proposalCreatedAt + 2_592_000_000,
      state: 'pending',
      reasonDigest: 'b'.repeat(64),
      reason: null,
      executedAt: null,
      confirmDigest: null,
      effectId: null,
    });
    await runtime.runScheduled({ now: waAt + 1000, failAdminPaymentCommit: true });
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: waAt + 1000 });
    expect(overview.families.cron_and_retention.severity).toBe('critical');
    expect(overview.families.cron_and_retention.code).toBe('CRON_SUBTASK_FAILED');

    // 5d. Maintenance suppresses false positives and skips internal alert evaluation even when flag is true
    const maintRes = await runtime.runScheduled({
      now: waAt + 2000,
      env: { SARIN_MAINTENANCE: 'true', SARIN_OPERATIONAL_ALERTS_ENABLED: 'true' },
    });
    expect(maintRes.internalCalls).toBe(0);
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: waAt + 2000 });
    expect(overview.families.cron_and_retention.severity).toBe('ok');
    expect(overview.families.cron_and_retention.code).toBe('MAINTENANCE_PAUSED');

    // 5e. Classify entire SQLite app_documents snapshot via recovery-classification without D1_BACKUP_UNCLASSIFIED
    const allRows = (await runtime.db.prepare('SELECT path, data FROM app_documents').all<{ path: string; data: string }>()).results;
    expect(allRows.some(r => r.path === OPERATIONAL_SIGNALS_WORKER_DOC_PATH)).toBe(true);
    expect(allRows.some(r => r.path === OPERATIONAL_SIGNALS_DOC_PATH)).toBe(true);
    for (const row of allRows) {
      const classified = classifyBackupDocument(row.path, JSON.parse(row.data), waAt + 2000);
      expect(['retain', 'sanitize', 'control', 'exclude']).toContain(classified.kind);
    }
  }, 30000);

  it('6. verifies ai_and_whatsapp_budget 80% warning, 100%/paused critical, telemetryWriteFailures and recovery', async () => {
    const { day, month } = bogotaDayAndMonth(BASE_TIME);
    const bizDigest = sha256Hex('demo-biz-budget');
    await runtime.runHealthyCron(BASE_TIME);

    await authState.db!.collection('businesses').doc('demo-biz-budget').set({
      id: 'demo-biz-budget',
      slug: 'demo-biz-budget',
      name: 'Demo Negocio',
      category: 'barberia',
      phoneWhatsApp: '+573000000001',
      timezone: 'America/Bogota',
      subscription: { status: 'active', trialEndsAt: BASE_TIME, currentPeriodEndsAt: BASE_TIME + 86_400_000 },
      sarinConfig: { onboardingCompleted: true, tone: 'amable', customRules: '', intakeFields: [] },
      resources: [],
      services: [],
      weeklySchedule: {},
    });
    await authState.db!.collection('serverSettings').doc('pilotAiBudget').set({
      version: 1,
      paused: false,
      limits: DEFAULT_AI_BUDGET_LIMITS,
      reason: 'demo',
      updatedAt: BASE_TIME,
      updatedBy: 'demo-admin',
    });
    await authState.db!.collection('serverSettings').doc(`pilotAiBudgetBusiness_${bizDigest}`).set({
      businessId: 'demo-biz-budget',
      version: 1,
      limits: { businessDayUsd: 0.2, businessMonthUsd: 2.0 },
      reason: 'demo',
      updatedAt: BASE_TIME,
      updatedBy: 'demo-admin',
    });
    await authState.db!.collection('aiBudgetPeriods').doc(`business_${bizDigest}_day_${day}`).set({
      usedTokens: 0,
      reservedTokens: 0,
      usedCostNanoUsd: Math.round(0.2 * 0.85 * 1e9),
      reservedCostNanoUsd: 0,
    });
    await authState.db!.collection('serverSettings').doc('platform_whatsapp_budget').set({
      version: 1,
      dayMicros: 1000,
      monthMicros: 10000,
      updatedAt: BASE_TIME,
      updatedBy: 'demo-admin',
    });
    await authState.db!.collection('platformWhatsAppSpending').doc(`day_${day}`).set({
      usedMicros: 820,
      heldMicros: 0,
      blocked: false,
    });
    await authState.db!.collection('platformWhatsAppBudgetPeriods').doc('stage_send_demo').set({
      version: 1,
      provider: 'ycloud',
      purpose: 'platform_support',
      wabaId: '10001',
      phoneE164: '+12025550100',
      phoneNumberId: '20001',
      recordType: 'budget_period',
      periodId: 'stage_send_demo',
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

    let overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME });
    expect(overview.families.ai_and_whatsapp_budget.severity).toBe('warning');
    expect(overview.families.ai_and_whatsapp_budget.code).toBe('BUDGET_NEAR_LIMIT');

    // 100% stage limit -> critical
    await authState.db!.collection('platformWhatsAppBudgetPeriods').doc('stage_send_demo').set({
      ...(await authState.db!.collection('platformWhatsAppBudgetPeriods').doc('stage_send_demo').get()).data()!,
      usedMicros: 100,
    });
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 100 });
    expect(overview.families.ai_and_whatsapp_budget.severity).toBe('critical');
    expect(overview.families.ai_and_whatsapp_budget.code).toBe('BUDGET_EXHAUSTED');

    // pilotAiBudget paused -> critical
    await authState.db!.collection('platformWhatsAppBudgetPeriods').doc('stage_send_demo').set({
      ...(await authState.db!.collection('platformWhatsAppBudgetPeriods').doc('stage_send_demo').get()).data()!,
      usedMicros: 10,
    });
    await authState.db!.collection('serverSettings').doc('pilotAiBudget').set({
      version: 2,
      paused: true,
      limits: DEFAULT_AI_BUDGET_LIMITS,
      reason: 'usage_exceeded_reserved_bound',
      updatedAt: BASE_TIME + 200,
      updatedBy: 'system',
    });
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 200 });
    expect(overview.families.ai_and_whatsapp_budget.severity).toBe('critical');
    expect(overview.families.ai_and_whatsapp_budget.code).toBe('AI_BUDGET_PAUSED');

    // Restore low ratios and pause=false, trigger telemetryWriteFailures > 0 -> warning
    await authState.db!.collection('serverSettings').doc('pilotAiBudget').set({
      version: 3,
      paused: false,
      limits: DEFAULT_AI_BUDGET_LIMITS,
      reason: 'demo',
      updatedAt: BASE_TIME + 300,
      updatedBy: 'demo-admin',
    });
    await authState.db!.collection('aiBudgetPeriods').doc(`business_${bizDigest}_day_${day}`).set({
      usedTokens: 0,
      reservedTokens: 0,
      usedCostNanoUsd: 1000,
      reservedCostNanoUsd: 0,
    });
    await authState.db!.collection('platformWhatsAppSpending').doc(`day_${day}`).set({
      usedMicros: 10,
      heldMicros: 0,
      blocked: false,
    });

    delete (globalThis as { __sarinAiUsageTelemetry?: unknown }).__sarinAiUsageTelemetry;
    const failingDb = {
      ...authState.db!,
      runTransaction: async () => { throw new Error('telemetry D1 error'); },
    } as unknown as Database;
    await recordAiUsage(
      {
        callId: randomUUID(),
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        startedAt: BASE_TIME,
        finishedAt: BASE_TIME + 5,
        success: true,
        usage: null,
      },
      { businessId: 'demo-biz-budget', mode: 'sarin_client' },
      failingDb,
    );
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 300 });
    expect(overview.families.ai_and_whatsapp_budget.severity).toBe('warning');
    expect(overview.families.ai_and_whatsapp_budget.code).toBe('TELEMETRY_WRITE_FAILURES');

    // Reset in-memory telemetry failures -> ok
    delete (globalThis as { __sarinAiUsageTelemetry?: unknown }).__sarinAiUsageTelemetry;
    void month;
    overview = await readOperationalSignalsOverview({ uid: 'demo-admin' }, authState.db!, { now: BASE_TIME + 400 });
    expect(overview.families.ai_and_whatsapp_budget.severity).toBe('ok');
  });

  it('7. enforces maintenance allowlist, superadmin authority, header stripping and internal route closure', async () => {
    await runtime.runHealthyCron(BASE_TIME);
    vi.stubEnv('SARIN_MAINTENANCE', 'true');

    // Strict maintenance proxy passes exact GET /api/admin/operational-signals with Bearer and strips x-sarin-ops-*
    const allowedProxy = await runtime.invokeProxy({
      url: 'https://sarinbotsaas.pages.dev/api/admin/operational-signals',
      method: 'GET',
      headers: {
        Authorization: 'Bearer demo-superadmin-token',
        'x-sarin-ops-evaluate': 'true',
      },
      env: { SARIN_MAINTENANCE: 'true' },
      upstreamMode: 'ok',
      now: BASE_TIME,
    });
    expect(allowedProxy.status).toBe(200);
    expect(allowedProxy.forwardedHeaders?.['x-sarin-ops-evaluate']).toBeUndefined();

    // Downstream Next GET /api/admin/operational-signals checks superadmin + no-store
    const adminRes = await getAdminSignals(new Request('https://sarinbotsaas.pages.dev/api/admin/operational-signals'));
    expect(adminRes.status).toBe(200);
    expect(adminRes.headers.get('cache-control')).toBe('no-store');
    expect(adminRes.headers.get('cdn-cache-control')).toBe('no-store');
    expect(adminRes.headers.get('cloudflare-cdn-cache-control')).toBe('no-store');
    const adminBody = operationalSignalsOverviewSchema.parse(await adminRes.json());
    expect(adminBody.maintenanceMode).toBe(true);

    // 403 non-superadmin, 401 anonymous
    authState.uid = 'demo-owner';
    expect((await getAdminSignals(new Request('https://sarinbotsaas.pages.dev/api/admin/operational-signals'))).status).toBe(403);
    authState.uid = null;
    expect((await getAdminSignals(new Request('https://sarinbotsaas.pages.dev/api/admin/operational-signals'))).status).toBe(401);
    authState.uid = 'demo-admin';

    // Worker maintenance rejects query, empty ?, fragment, trailing slash, missing Bearer, and non-GET
    for (const [badUrl, method, headers] of [
      ['https://sarinbotsaas.pages.dev/api/admin/operational-signals?', 'GET', { Authorization: 'Bearer tok' }],
      ['https://sarinbotsaas.pages.dev/api/admin/operational-signals?foo=1', 'GET', { Authorization: 'Bearer tok' }],
      ['https://sarinbotsaas.pages.dev/api/admin/operational-signals#frag', 'GET', { Authorization: 'Bearer tok' }],
      ['https://sarinbotsaas.pages.dev/api/admin/operational-signals/', 'GET', { Authorization: 'Bearer tok' }],
      ['https://sarinbotsaas.pages.dev/api/admin/operational-signals', 'GET', {}],
      ['https://sarinbotsaas.pages.dev/api/admin/operational-signals', 'POST', { Authorization: 'Bearer tok' }],
    ] as const) {
      const denied = await runtime.invokeProxy({
        url: badUrl,
        method,
        headers: { ...headers },
        env: { SARIN_MAINTENANCE: 'true' },
        upstreamMode: 'ok',
        now: BASE_TIME,
      });
      expect(denied.status, `${method} ${badUrl}`).toBe(503);
      expect(denied.forwardedHeaders).toBeNull();
    }

    // Public /api/internal/* always returns 404 in normal and maintenance mode
    for (const maint of ['false', 'true']) {
      for (const method of ['GET', 'POST'] as const) {
        const pubInternal = await runtime.invokeProxy({
          url: 'https://sarinbotsaas.pages.dev/api/internal/operational-signals',
          method,
          headers: { 'x-sarin-ops-evaluate': 'true' },
          env: { SARIN_MAINTENANCE: maint },
          upstreamMode: 'ok',
          now: BASE_TIME,
        });
        expect(pubInternal.status).toBe(404);
      }
    }

    // Internal POST handler stays skipped when SARIN_OPERATIONAL_ALERTS_ENABLED='false', active when 'true'
    expect((await getInternalSignals()).status).toBe(404);
    vi.stubEnv('SARIN_MAINTENANCE', 'false');
    const skippedInternal = await postInternalSignals(new Request('http://sarin-container.internal/api/internal/operational-signals', {
      method: 'POST',
      headers: { 'x-sarin-ops-evaluate': 'true' },
    }));
    expect(skippedInternal.status).toBe(200);
    expect(await skippedInternal.json()).toMatchObject({ ok: true, skipped: true, alertsEnabled: false });

    vi.stubEnv('SARIN_OPERATIONAL_ALERTS_ENABLED', 'true');
    const activeInternal = await postInternalSignals(new Request('http://sarin-container.internal/api/internal/operational-signals', {
      method: 'POST',
      headers: { 'x-sarin-ops-evaluate': 'true' },
    }));
    expect(activeInternal.status).toBe(200);
    expect(await activeInternal.json()).toMatchObject({ ok: true, alertsEnabled: true });
  });

  it('8. degrades safely on corrupted worker state and signal write failures without blocking D1 or chat', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);
    // 8a. Corrupt operationalSignalsWorker directly in SQLite and block writes to operationalSignals
    await runtime.db.prepare(
      "INSERT INTO app_documents(path,parent,document_id,data,updated_at,blob) VALUES('serverSettings/operationalSignalsWorker','serverSettings','operationalSignalsWorker',?,?,NULL)",
    ).bind(JSON.stringify({ corrupt: true }), BASE_TIME).run();

    const baseDb = connectRuntimeDb(runtime, () => BASE_TIME);
    authState.db = {
      collection: baseDb.collection.bind(baseDb),
      runTransaction: async (handler) => baseDb.runTransaction(async tx => {
        const wrappedTx = {
          ...tx,
          set(target: { path: string }, data: object, options?: { merge?: boolean }) {
            if (target.path === OPERATIONAL_SIGNALS_DOC_PATH) {
              throw new StorageError(503, 'DATA_UNAVAILABLE');
            }
            tx.set(target as never, data, options);
          },
        };
        return handler(wrappedTx as never);
      }),
    };

    getOperationalCollector().recordD1Operation({ latencyMs: 120, statusCode: 503 }, BASE_TIME);
    const res = await getAdminSignals(new Request('https://sarinbotsaas.pages.dev/api/admin/operational-signals'));
    expect(res.status).toBe(200);
    const body = operationalSignalsOverviewSchema.parse(await res.json());
    expect(body.families.cron_and_retention.severity).toBe('unknown');
    expect(body.families.d1_contention.severity).toBe('critical');
    expect(body.degradation.signalReadFailures).toBeGreaterThanOrEqual(1);
    expect(body.degradation.signalWriteFailures).toBeGreaterThanOrEqual(1);

    // 8b. Normal business D1 write and completeChat continue succeeding despite signal degradation
    await authState.db.collection('businesses').doc('demo-healthy-after-degradation').set({ ok: true });
    expect((await authState.db.collection('businesses').doc('demo-healthy-after-degradation').get()).exists).toBe(true);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { role: 'assistant', content: 'Disponible' } }] })));
    const chatReply = await completeChat([{ role: 'user', content: 'hola' }], undefined, { provider: 'ollama' });
    expect(chatReply.content).toBe('Disponible');

    // 8c. Worker D1 write outage increments signalWriteFailures without aborting scheduled
    const isolatedRuntime = await createWorkerTestRuntime();
    try {
      const schedFail = await isolatedRuntime.runScheduled({ now: BASE_TIME, failD1SignalWrites: true });
      expect(schedFail.writeFailures).toBeGreaterThanOrEqual(1);
      await isolatedRuntime.runHealthyCron(BASE_TIME + 1000);
      const rawWorker = (await isolatedRuntime.executeData({
        action: 'read',
        read: { kind: 'document', path: OPERATIONAL_SIGNALS_WORKER_DOC_PATH },
      }) as DataReadResult).documents[0]?.data;
      const parsed = operationalSignalsWorkerSchema.parse(rawWorker);
      expect(parsed.signalWriteFailures).toBeGreaterThanOrEqual(1);
    } finally {
      await isolatedRuntime.dispose();
    }
    nowSpy.mockRestore();
  });

  it('9. proves negative canary sanitization across D1, HTTP JSON, UI DOM and outbound alerts with 6h cooldown and uncertain non-retry', async () => {
    activeNow = waNow;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => activeNow);

    // Seed real support recipient scenario into real Miniflare D1
    const scenario = await buildSupportScenario();
    const realDb = connectRuntimeDb(runtime, () => activeNow);
    await realDb.runTransaction(async tx => {
      await tx.get(realDb.collection('serverSettings').doc('platform_whatsapp'));
      for (const [docPath, row] of scenario.rows) {
        const [col, id] = docPath.split('/');
        tx.set(realDb.collection(col).doc(id), row);
      }
    });
    vi.stubEnv('SUPERADMIN_UID', 'demo-link-user');
    vi.stubEnv('PLATFORM_SUPPORT_KEY', Buffer.alloc(32, 43).toString('base64'));
    vi.stubEnv('PLATFORM_YCLOUD_API_KEY', 'sk-demo-ycloud-secret-key');
    await seedConsents(realDb, 'demo-link-user', 1, true);
    const link = (await readPlatformWhatsAppLinkStatus(linkToken('demo-link-user', waNow), realDb)).current!;
    await configurePlatformSupportRecipient(linkToken('demo-link-user', waNow), { linkId: link.linkId, expectedRevision: 0, requestId: randomUUID() }, realDb);
    await savePlatformAdminBudget('demo-link-user', { expectedVersion: 0, dayUsd: 5, monthUsd: 20 }, realDb, waNow);
    await runtime.runHealthyCron(waNow);

    authState.db = realDb;
    authState.uid = 'demo-link-user';
    authState.clientUid = 'demo-link-user';

    // Inject all 5 synthetic canaries across identity_wif, container_proxy and engine_deepseek
    await runtime.invokeIdentity({
      kind: 'jwks',
      mode: 'throw',
      message: 'sk-canary-999 Bearer jwt-canary',
      now: waNow,
    });
    await runtime.invokeProxy({
      url: 'https://sarinbotsaas.pages.dev/api/sarin/chat',
      upstreamMode: 'non_json_502',
      message: '+573005550199 persona@ejemplo.test cuerpo de cita confidencial',
      now: waNow + 100,
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('sk-canary-999 Bearer jwt-canary +573005550199 persona@ejemplo.test', { status: 502 })));
    await expect(completeChat([{ role: 'user', content: 'cuerpo de cita confidencial' }], undefined, { provider: 'deepseek' })).rejects.toMatchObject({ status: 503 });

    const sendText = vi.fn().mockResolvedValue({ status: 'accepted', providerId: 'demo-msg-1' });
    const alertClient = { sendText };

    // Default SARIN_OPERATIONAL_ALERTS_ENABLED='false' -> zero outbound calls, state disabled
    const disabledOverview = await readOperationalSignalsOverview({ uid: 'demo-link-user' }, realDb, { now: waNow + 200, alertClient });
    expect(disabledOverview.alertDelivery.latestState).toBe('disabled');
    expect(sendText).not.toHaveBeenCalled();

    // Enable in fixture: D1 CAS warning -> 1st send -> repeat within 6h suppressed -> escalate to critical returning unknown -> uncertain without auto-retry after +7h
    // First clear identity error after 16m so D1 warning controls the family incident cleanly
    activeNow = waNow + 16 * 60_000;
    await runtime.invokeIdentity({ kind: 'jwks', mode: 'ok', now: activeNow });
    await runtime.invokeProxy({ url: 'https://sarinbotsaas.pages.dev/api/session', upstreamMode: 'ok', now: activeNow });
    await runtime.runHealthyCron(activeNow);
    await realDb.collection('serverSettings').doc(OPERATIONAL_SIGNALS_DOC_PATH.split('/')[1]).delete();

    vi.stubEnv('SARIN_OPERATIONAL_ALERTS_ENABLED', 'true');
    const secondDb = connectRuntimeDb(runtime, () => activeNow);
    let casCount = 0;
    await realDb.runTransaction(async tx => {
      await tx.get(realDb.collection('businesses').doc('demo-alert-biz'));
      if (casCount < 5) {
        casCount += 1;
        await secondDb.collection('businesses').doc(`demo-alert-race-${casCount}`).set({ ok: true });
      }
      tx.set(realDb.collection('businesses').doc('demo-alert-biz'), { step: casCount });
    });

    const warnOverview = await readOperationalSignalsOverview({ uid: 'demo-link-user' }, realDb, { now: activeNow + 50, alertClient });
    expect(warnOverview.alertDelivery.latestState).toBe('sent');
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText.mock.calls[0][0].text).toMatch(/^\[Sarin Ops\]\[warning\] d1_contention:D1_CAS_RETRY_WARNING \(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} COT\) alsdevstudio\.com$/);

    // Repeat warning within 6h -> suppressed
    activeNow += 3_600_000;
    await runtime.runHealthyCron(activeNow);
    let repeatCas = 0;
    await realDb.runTransaction(async tx => {
      await tx.get(realDb.collection('businesses').doc('demo-alert-biz'));
      if (repeatCas < 5) {
        repeatCas += 1;
        await secondDb.collection('businesses').doc(`demo-alert-race-2-${repeatCas}`).set({ ok: true });
      }
      tx.set(realDb.collection('businesses').doc('demo-alert-biz'), { step: 99 });
    });
    await readOperationalSignalsOverview({ uid: 'demo-link-user' }, realDb, { now: activeNow + 50, alertClient });
    expect(sendText).toHaveBeenCalledTimes(1);

    // Escalate warning -> critical -> immediate send, mock returns unknown -> uncertain, no retry at +7h
    sendText.mockResolvedValueOnce({ status: 'unknown' });
    activeNow += 5_000;
    await expect(realDb.collection('businesses').doc('demo-over-limit').set({ big: 'x'.repeat(1_050_000) })).rejects.toMatchObject({ status: 413 });
    const critOverview = await readOperationalSignalsOverview({ uid: 'demo-link-user' }, realDb, { now: activeNow + 50, alertClient });
    expect(sendText).toHaveBeenCalledTimes(2);
    expect(critOverview.alertDelivery.latestState).toBe('uncertain');

    activeNow += 7 * 3_600_000;
    await runtime.runHealthyCron(activeNow);
    await expect(realDb.collection('businesses').doc('demo-over-limit-2').set({ big: 'x'.repeat(1_050_000) })).rejects.toMatchObject({ status: 413 });
    await readOperationalSignalsOverview({ uid: 'demo-link-user' }, realDb, { now: activeNow + 50, alertClient });
    expect(sendText).toHaveBeenCalledTimes(2);

    // Render <AdminOperationalSignals /> wired through real apiFetch -> Worker forwardToSingleton -> Next GET /api/admin/operational-signals
    vi.stubEnv('SARIN_OPERATIONAL_ALERTS_ENABLED', 'false');
    vi.stubGlobal('window', {
      location: { pathname: '/admin', search: '', hash: '' },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      getElementById: () => null,
    });

    let capturedHttpJson: OperationalSignalsOverview | null = null;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const targetUrl = typeof input === 'string' ? input : input.toString();
      const fullUrl = targetUrl.startsWith('http') ? targetUrl : `https://sarinbotsaas.pages.dev${targetUrl}`;
      const headers = new Headers(init?.headers);
      const headerRecord: Record<string, string> = {};
      for (const [k, v] of headers.entries()) headerRecord[k] = v;

      // Pass through Worker maintenance allowlist first, then execute real Next handler
      const proxied = await runtime.invokeProxy({
        url: fullUrl,
        method: init?.method ?? 'GET',
        headers: headerRecord,
        env: { SARIN_MAINTENANCE: 'true' },
        upstreamMode: 'ok',
        now: activeNow + 100,
      });
      expect(proxied.status).toBe(200);
      const nextResponse = await getAdminSignals(new Request(fullUrl, { method: init?.method ?? 'GET', headers }));
      const rawText = await nextResponse.text();
      capturedHttpJson = JSON.parse(rawText) as OperationalSignalsOverview;
      return new Response(rawText, { status: nextResponse.status, headers: nextResponse.headers });
    }));

    await act(async () => {
      tree = create(createElement(AdminOperationalSignals, { uid: 'demo-link-user' }));
    });
    for (let attempt = 0; attempt < 50 && !textContent(tree!.root).includes('Contención D1'); attempt++) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 25));
      });
    }
    expect(textContent(tree!.root)).toContain('Contención D1');

    const renderedText = textContent(tree!.root);
    const renderedTreeJson = JSON.stringify(tree!.toJSON());
    expect(renderedText).toContain('Señales operativas');
    expect(renderedText).toContain('Contención D1');
    expect(renderedText).toContain('Incierto');
    expect(renderedText).not.toContain('—');
    expect(renderedTreeJson).not.toMatch(/conversiones|ingresos|citas por negocio|retención de clientes/i);
    for (const family of SIGNAL_FAMILIES) {
      expect(tree!.root.findAll(node => node.props['data-signal-family'] === family)).toHaveLength(1);
    }

    // Negative canary assertion across SQLite documents, HTTP JSON, UI DOM and outbound alerts
    const persistedRows = (await runtime.db.prepare(
      "SELECT path, data FROM app_documents WHERE path IN ('serverSettings/operationalSignals','serverSettings/operationalSignalsWorker')",
    ).all<{ path: string; data: string }>()).results;
    expect(persistedRows).toHaveLength(2);
    assertNoCanaries(persistedRows, 'SQLite app_documents');
    assertNoCanaries(capturedHttpJson, 'HTTP JSON response');
    assertNoCanaries(renderedTreeJson, 'AdminOperationalSignals DOM');
    assertNoCanaries(sendText.mock.calls.map(c => c[0].text), 'Alert messages');
    nowSpy.mockRestore();
  }, 30000);
});
