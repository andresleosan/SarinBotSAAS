import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDataTestRuntime } from './data-runtime.mjs';
import { isDataPath } from '../../shared/data-protocol.ts';
import { publicBuildArguments, runtimeEnvironment } from '../src/router.ts';

const certificateRuntime = {
  FIREBASE_ADMIN_PROJECT_ID: 'real-project',
  FIREBASE_ADMIN_CLIENT_EMAIL: 'configured@example.test',
  FIREBASE_ADMIN_PRIVATE_KEY: 'synthetic-key',
  SUPERADMIN_UID: 'owner',
  SARIN_TUNNEL_URL: 'https://ia-sarin.alsdevstudio.com/v1/chat/completions',
  OLLAMA_MAIN_MODEL: 'main-local',
  CF_ACCESS_CLIENT_ID: 'synthetic-id',
  CF_ACCESS_CLIENT_SECRET: 'synthetic-secret',
};

const commit = (expectedRevision, writes, requestId = crypto.randomUUID()) => ({
  action: 'commit',
  expectedRevision,
  requestId,
  writes,
});

test('bookingTimePolicies and bookingTimePolicyOperations paths are strictly private business children', async () => {
  for (const child of ['bookingTimePolicies', 'bookingTimePolicyOperations']) {
    assert.equal(isDataPath(`businesses/demo-s08/${child}`, false), true);
    assert.equal(isDataPath(`businesses/demo-s08/${child}/${'a'.repeat(128)}`, true), true);
    assert.equal(isDataPath(`businesses/demo-s08/${child}/${'a'.repeat(129)}`, true), false);
    assert.equal(isDataPath(`publicBusinesses/demo-s08/${child}/current`, true), false);
    assert.equal(isDataPath(`${child}/current`, true), false);
    assert.equal(isDataPath(`businesses/demo-s08/${child}/current/nested`, true), false);
  }
  assert.equal(isDataPath('businesses/demo-s08/bookingTimePoliciesExtra/current', true), false);

  const runtime = await createDataTestRuntime();
  try {
    const policyPath = 'businesses/demo-s08/bookingTimePolicies/current';
    const receiptPath = `businesses/demo-s08/bookingTimePolicyOperations/${'b'.repeat(64)}`;
    const policyDoc = {
      version: 1,
      businessId: 'demo-s08',
      revision: 1,
      rules: { minAdvanceMinutes: 60, maxHorizonDays: 7, rescheduleCutoffMinutes: 1440, cancelCutoffMinutes: 120 },
      updatedAt: 1_900_000_000_000,
    };
    const receiptDoc = {
      version: 1,
      businessId: 'demo-s08',
      actorUid: 'demo-owner',
      requestId: 'demo-req-1',
      commandFingerprint: 'c'.repeat(64),
      appliedRevision: 1,
      appliedAt: 1_900_000_000_000,
    };

    const cmd1 = commit(0, [
      { op: 'set', path: policyPath, data: policyDoc },
      { op: 'create', path: receiptPath, data: receiptDoc },
    ]);
    const res1 = await runtime.fetch(cmd1);
    assert.equal(res1.status, 200);
    assert.equal((await res1.json()).revision, 1);

    // Lost-response replay returns original revision without overwriting later policy update
    const cmd2 = commit(1, [
      { op: 'set', path: policyPath, data: { ...policyDoc, revision: 2 } },
    ]);
    assert.equal((await runtime.fetch(cmd2)).status, 200);
    const replay = await runtime.fetch(cmd1);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).revision, 1);

    const readPolicy = await runtime.fetch({ action: 'read', read: { kind: 'document', path: policyPath } });
    assert.equal((await readPolicy.json()).documents[0].data.revision, 2);

    // Duplicate create fails atomically with DATA_EXISTS
    const dup = await runtime.fetch(commit(2, [
      { op: 'set', path: policyPath, data: { ...policyDoc, revision: 3 } },
      { op: 'create', path: receiptPath, data: receiptDoc },
    ]));
    assert.equal(dup.status, 409);
    assert.equal((await dup.json()).code, 'DATA_EXISTS');

    // Stale CAS fails with DATA_CONFLICT
    const stale = await runtime.fetch(commit(1, [
      { op: 'set', path: policyPath, data: { ...policyDoc, revision: 3 } },
    ]));
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'DATA_CONFLICT');

    // Public/unknown paths rejected with 400 DATA_INVALID
    for (const badPath of [
      'publicBusinesses/demo-s08/bookingTimePolicies/current',
      'bookingTimePolicies/current',
      'businesses/demo-s08/bookingTimePolicies/current/secret',
    ]) {
      const bad = await runtime.fetch({ action: 'read', read: { kind: 'document', path: badPath } });
      assert.equal(bad.status, 400);
      assert.equal((await bad.json()).code, 'DATA_INVALID');
    }
  } finally {
    await runtime.dispose();
  }
});

test('SARIN_BOOKING_TIME_RULES_WRITES_ENABLED is server-only, boolean, defaults false in wrangler and recovery', () => {
  assert.equal(runtimeEnvironment(certificateRuntime).SARIN_BOOKING_TIME_RULES_WRITES_ENABLED, undefined);
  for (const value of ['false', 'true']) {
    assert.equal(
      runtimeEnvironment({ ...certificateRuntime, SARIN_BOOKING_TIME_RULES_WRITES_ENABLED: value }).SARIN_BOOKING_TIME_RULES_WRITES_ENABLED,
      value,
    );
  }
  for (const bad of ['enabled', 'TRUE', ' true ', '0']) {
    assert.throws(() => runtimeEnvironment({ ...certificateRuntime, SARIN_BOOKING_TIME_RULES_WRITES_ENABLED: bad }));
  }

  const config = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  assert.equal(config.vars.SARIN_BOOKING_TIME_RULES_WRITES_ENABLED, 'false');
  assert.equal(
    runtimeEnvironment({
      ...certificateRuntime,
      ...config.vars,
      FIREBASE_ADMIN_CREDENTIAL_MODE: 'cert',
      FIREBASE_WIF_AUDIENCE: '',
      FIREBASE_WIF_SERVICE_ACCOUNT_EMAIL: '',
    }).SARIN_BOOKING_TIME_RULES_WRITES_ENABLED,
    'false',
  );
  assert.equal(
    runtimeEnvironment({
      ...certificateRuntime,
      SARIN_RECOVERY_MODE: 'recovery',
      SARIN_BOOKING_TIME_RULES_WRITES_ENABLED: 'true',
    }).SARIN_BOOKING_TIME_RULES_WRITES_ENABLED,
    'false',
  );
  assert.equal(
    publicBuildArguments({
      ...certificateRuntime,
      SARIN_BOOKING_TIME_RULES_WRITES_ENABLED: 'true',
      NEXT_PUBLIC_FIREBASE_API_KEY: 'public-synthetic',
      NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'real-project.firebaseapp.com',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'real-project',
      NEXT_PUBLIC_FIREBASE_APP_ID: 'app-id',
    }).SARIN_BOOKING_TIME_RULES_WRITES_ENABLED,
    undefined,
  );
});
