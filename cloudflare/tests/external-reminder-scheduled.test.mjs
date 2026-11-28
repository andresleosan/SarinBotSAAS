import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import {
  EXTERNAL_REMINDER_RUN_ISSUED_AT_HEADER,
  EXTERNAL_REMINDER_RUN_ROUTE,
  EXTERNAL_REMINDER_RUN_SIGNATURE_HEADER,
  verifyExternalReminderRunRequest,
} from '../../shared/external-reminder-run-auth.ts';
import { forwardToSingleton, publicBuildArguments, runtimeEnvironment } from '../src/router.ts';
import { fixture, event, set, seed, get } from './platform-whatsapp-fixture.mjs';

const platform = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint extends DurableObject {}');
const hooks = registerHooks({ resolve(specifier, options, next) {
  if (specifier === 'cloudflare:workers') return { url: platform, shortCircuit: true };
  try { return next(specifier, options); }
  catch (error) { if (specifier.startsWith('.') && options.parentURL?.includes('@cloudflare')) return next(`${specifier}.js`, options); throw error; }
} });
const { default: worker } = await import('../src/index.ts');
hooks.deregister();

const baseRuntime = {
  FIREBASE_ADMIN_PROJECT_ID: 'real-project',
  FIREBASE_ADMIN_CLIENT_EMAIL: 'configured@example.test',
  FIREBASE_ADMIN_PRIVATE_KEY: 'synthetic-key',
  SUPERADMIN_UID: 'owner',
  SARIN_TUNNEL_URL: 'https://ia-sarin.alsdevstudio.com/v1/chat/completions',
  OLLAMA_MAIN_MODEL: 'main-local',
  CF_ACCESS_CLIENT_ID: 'synthetic-id',
  CF_ACCESS_CLIENT_SECRET: 'synthetic-secret',
};

test('external email flags stay false by default, server-only, forced false in recovery, and excluded from build args', () => {
  const config = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  assert.equal(config.vars.SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED, 'false');
  assert.equal(config.vars.SARIN_EXTERNAL_EMAIL_SEND_ENABLED, 'false');
  assert.equal(config.vars.SARIN_EXTERNAL_EMAIL_INFRA_READY, 'false');
  for (const secretKey of ['SARIN_RESEND_API_KEY', 'SARIN_EXTERNAL_EMAIL_RUN_KEY', 'SARIN_EXTERNAL_EMAIL_CONTENT_KEY']) {
    assert.equal(config.vars[secretKey], undefined);
  }

  for (const key of ['SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED', 'SARIN_EXTERNAL_EMAIL_SEND_ENABLED', 'SARIN_EXTERNAL_EMAIL_INFRA_READY']) {
    assert.equal(runtimeEnvironment(baseRuntime)[key], undefined);
    assert.equal(runtimeEnvironment({ ...baseRuntime, [key]: 'true' })[key], 'true');
    assert.equal(runtimeEnvironment({ ...baseRuntime, [key]: 'false' })[key], 'false');
    assert.throws(() => runtimeEnvironment({ ...baseRuntime, [key]: 'enabled' }));
  }

  const recoveryEnv = runtimeEnvironment({
    ...baseRuntime,
    SARIN_RECOVERY_MODE: 'recovery',
    SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED: 'true',
    SARIN_EXTERNAL_EMAIL_SEND_ENABLED: 'true',
    SARIN_EXTERNAL_EMAIL_INFRA_READY: 'true',
  });
  assert.equal(recoveryEnv.SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED, 'false');
  assert.equal(recoveryEnv.SARIN_EXTERNAL_EMAIL_SEND_ENABLED, 'false');
  assert.equal(recoveryEnv.SARIN_EXTERNAL_EMAIL_INFRA_READY, 'false');

  const forwardedSecrets = runtimeEnvironment({
    ...baseRuntime,
    SARIN_EXTERNAL_EMAIL_FROM: 'Sarin <avisos@mail.example.test>',
    SARIN_EXTERNAL_EMAIL_ORIGIN: 'https://sarinbotsaas.pages.dev',
    SARIN_RESEND_API_KEY: 're_synthetic',
    SARIN_EXTERNAL_EMAIL_RUN_KEY: 'r'.repeat(48),
    SARIN_EXTERNAL_EMAIL_CONTENT_KEY: Buffer.alloc(32, 1).toString('base64'),
  });
  assert.equal(forwardedSecrets.SARIN_RESEND_API_KEY, 're_synthetic');
  assert.equal(forwardedSecrets.SARIN_EXTERNAL_EMAIL_RUN_KEY, 'r'.repeat(48));

  const buildArgs = publicBuildArguments({
    ...forwardedSecrets,
    SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED: 'true',
    SARIN_EXTERNAL_EMAIL_SEND_ENABLED: 'true',
    SARIN_EXTERNAL_EMAIL_INFRA_READY: 'true',
    NEXT_PUBLIC_FIREBASE_API_KEY: 'pub-key',
    NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'real-project.firebaseapp.com',
    NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'real-project',
    NEXT_PUBLIC_FIREBASE_APP_ID: 'app-id',
  });
  for (const key of [
    'SARIN_EXTERNAL_EMAIL_PREPARE_ENABLED',
    'SARIN_EXTERNAL_EMAIL_SEND_ENABLED',
    'SARIN_EXTERNAL_EMAIL_INFRA_READY',
    'SARIN_RESEND_API_KEY',
    'SARIN_EXTERNAL_EMAIL_RUN_KEY',
    'SARIN_EXTERNAL_EMAIL_CONTENT_KEY',
  ]) {
    assert.equal(buildArgs[key], undefined);
  }
});

test('public fetch blocks internal external-reminder run paths and strips x-sarin-run-* headers', async () => {
  for (const path of [
    EXTERNAL_REMINDER_RUN_ROUTE,
    '/api/%69nternal/external-reminders/run',
    '/api/internal/external-reminders%2frun',
  ]) {
    const res = await forwardToSingleton(new Request(`https://sarinbotsaas.pages.dev${path}`, {
      method: 'POST',
      headers: {
        [EXTERNAL_REMINDER_RUN_ISSUED_AT_HEADER]: String(Date.now()),
        [EXTERNAL_REMINDER_RUN_SIGNATURE_HEADER]: 'forged',
      },
    }), () => { throw new Error('must not wake singleton'); });
    assert.equal(res.status, 404);
  }

  let forwarded;
  await forwardToSingleton(new Request('https://sarinbotsaas.pages.dev/api/session', {
    headers: {
      [EXTERNAL_REMINDER_RUN_ISSUED_AT_HEADER]: '123',
      [EXTERNAL_REMINDER_RUN_SIGNATURE_HEADER]: 'forged',
    },
  }), () => ({ fetch: async req => { forwarded = req; return Response.json({}); } }));
  assert.equal(forwarded.headers.get(EXTERNAL_REMINDER_RUN_ISSUED_AT_HEADER), null);
  assert.equal(forwarded.headers.get(EXTERNAL_REMINDER_RUN_SIGNATURE_HEADER), null);
});

test('scheduled signs internal POST with issuedAt separate from scheduledAt and isolates errors from WhatsApp maintenance', async context => {
  const env = await fixture(context);
  await seed(env, [set('platformWhatsAppEvents/a', event(0))]);
  env.PLATFORM_WHATSAPP_RETENTION_ENABLED = 'true';
  env.SARIN_EXTERNAL_EMAIL_RUN_KEY = 's'.repeat(48);
  env.SARIN_EXTERNAL_EMAIL_SEND_ENABLED = 'true';

  const fixedNow = Date.parse('2030-01-02T12:00:00Z');
  const historicalScheduledAt = fixedNow - 45_000;
  context.mock.method(Date, 'now', () => fixedNow);

  const captured = [];
  env.SARIN_APP = {
    idFromName: name => name,
    get: () => ({
      startAndWaitForPorts: async () => {},
      fetch: async request => {
        const bytes = new Uint8Array(await request.arrayBuffer());
        captured.push({ url: request.url, headers: new Headers(request.headers), bytes });
        return Response.json({ ok: true, attempted: 0 });
      },
    }),
  };

  await worker.scheduled({ scheduledTime: historicalScheduledAt }, env);
  assert.equal(await get(env, 'platformWhatsAppEvents/a'), undefined);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, `http://sarin-container.internal${EXTERNAL_REMINDER_RUN_ROUTE}`);

  const verified = await verifyExternalReminderRunRequest({
    method: 'POST',
    pathname: EXTERNAL_REMINDER_RUN_ROUTE,
    rawBody: captured[0].bytes,
    issuedAtHeader: captured[0].headers.get(EXTERNAL_REMINDER_RUN_ISSUED_AT_HEADER),
    signatureHeader: captured[0].headers.get(EXTERNAL_REMINDER_RUN_SIGNATURE_HEADER),
    secret: env.SARIN_EXTERNAL_EMAIL_RUN_KEY,
    now: fixedNow,
  });
  assert.ok(verified);
  assert.equal(verified.scheduledAt, historicalScheduledAt);
  assert.equal(captured[0].headers.get(EXTERNAL_REMINDER_RUN_ISSUED_AT_HEADER), String(fixedNow));

  // Changing issuedAt or rawJSON fails signature check
  assert.equal(await verifyExternalReminderRunRequest({
    method: 'POST',
    pathname: EXTERNAL_REMINDER_RUN_ROUTE,
    rawBody: captured[0].bytes,
    issuedAtHeader: String(fixedNow + 1),
    signatureHeader: captured[0].headers.get(EXTERNAL_REMINDER_RUN_SIGNATURE_HEADER),
    secret: env.SARIN_EXTERNAL_EMAIL_RUN_KEY,
    now: fixedNow,
  }), null);
});

test('scheduled skips external reminder call with flags false & no run key, and degrades safely on run failure', async context => {
  const env = await fixture(context);
  env.SARIN_APP = new Proxy({}, { get() { assert.fail('Must not acquire Container when flags are false and no RUN_KEY is configured'); } });
  await worker.scheduled({ scheduledTime: Date.now() }, env);

  const envFail = await fixture(context);
  await seed(envFail, [set('platformWhatsAppEvents/b', event(0))]);
  envFail.PLATFORM_WHATSAPP_RETENTION_ENABLED = 'true';
  envFail.SARIN_EXTERNAL_EMAIL_RUN_KEY = 's'.repeat(48);
  envFail.SARIN_EXTERNAL_EMAIL_SEND_ENABLED = 'true';
  envFail.SARIN_APP = {
    idFromName: name => name,
    get: () => ({
      startAndWaitForPorts: async () => {},
      fetch: async () => { throw new Error('container unreachable'); },
    }),
  };
  await worker.scheduled({ scheduledTime: Date.now() }, envFail);
  assert.equal(await get(envFail, 'platformWhatsAppEvents/b'), undefined);
});
