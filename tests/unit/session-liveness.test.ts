import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  hasActiveBackgroundTask,
  PI_WEB_SESSION_LIVENESS_KEY,
  PI_WEB_SESSION_LIVENESS_PROVIDER_NAME,
  registerPiWebSessionLiveness,
  type PiWebSessionLivenessProvider,
} from '../../src/core/session-liveness.js';

void describe('session liveness helper', () => {
  void it('treats running tasks of every supported task kind as active and all terminal statuses as inactive', () => {
    const taskKinds = [
      { status: 'running', command: 'sleep 1', isAgent: false },
      { status: 'running', delegate: { kind: 'delegate' } },
      { status: 'running', fusion: { kind: 'fusion' } },
      { status: 'running', attestationPath: '/tmp/attestation.json' },
      { status: 'running', managed: true },
    ] as const;
    for (const task of taskKinds) {
      assert.equal(hasActiveBackgroundTask([task]), true);
    }

    for (const status of ['completed', 'failed', 'killed'] as const) {
      const tasks = taskKinds.map((task) => ({ ...task, status }));
      assert.equal(hasActiveBackgroundTask(tasks), false);
    }

    assert.equal(
      hasActiveBackgroundTask([
        { status: 'completed' },
        { status: 'running' },
        { status: 'failed' },
      ]),
      true,
    );
    assert.equal(hasActiveBackgroundTask([]), false);
  });

  void it('returns undefined without a compatible registry and validates the session identity', () => {
    const key = Symbol.for(PI_WEB_SESSION_LIVENESS_KEY);
    Reflect.deleteProperty(globalThis, key);
    try {
      assert.equal(
        registerPiWebSessionLiveness({ sessionId: 'session-a', isActive: () => true }),
        undefined,
      );

      for (const invalid of [
        { version: 2, register: () => () => undefined },
        { version: 1, register: null },
        { version: 1 },
        null,
        'invalid',
      ]) {
        Reflect.set(globalThis, key, invalid);
        assert.equal(
          registerPiWebSessionLiveness({ sessionId: 'session-a', isActive: () => true }),
          undefined,
        );
      }
      Reflect.deleteProperty(globalThis, key);

      const calls: PiWebSessionLivenessProvider[] = [];
      Reflect.set(globalThis, key, {
        version: 1,
        register(provider: PiWebSessionLivenessProvider) {
          calls.push(provider);
          return () => undefined;
        },
      });
      assert.equal(
        registerPiWebSessionLiveness({ sessionId: '  ', isActive: () => true }),
        undefined,
      );
      assert.equal(calls.length, 0);
      const lease = registerPiWebSessionLiveness({
        sessionId: 'session-a',
        sessionFile: '  ',
        isActive: () => false,
      });
      assert.ok(lease);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.name, PI_WEB_SESSION_LIVENESS_PROVIDER_NAME);
      assert.equal(calls[0]?.sessionId, 'session-a');
      assert.equal(Object.prototype.hasOwnProperty.call(calls[0], 'sessionFile'), false);
      lease.release();
      lease.release();
    } finally {
      Reflect.deleteProperty(globalThis, key);
    }
  });

  void it('reports registration, provider, and release failures without throwing', () => {
    const key = Symbol.for(PI_WEB_SESSION_LIVENESS_KEY);
    const errors: unknown[] = [];
    try {
      Reflect.set(globalThis, key, {
        version: 1,
        register() {
          throw new Error('register failed');
        },
      });
      assert.equal(
        registerPiWebSessionLiveness({
          sessionId: 'session-a',
          isActive: () => true,
          onError: (error) => errors.push(error),
        }),
        undefined,
      );
      assert.equal(errors.length, 1);

      Reflect.set(globalThis, key, {
        version: 1,
        register() {
          return 'not-a-release';
        },
      });
      assert.equal(
        registerPiWebSessionLiveness({
          sessionId: 'session-a',
          isActive: () => true,
          onError: (error) => errors.push(error),
        }),
        undefined,
      );
      assert.equal(errors.length, 2);

      let releaseCalls = 0;
      Reflect.set(globalThis, key, {
        version: 1,
        register(provider: PiWebSessionLivenessProvider) {
          // Directly exercise provider failure and lease release behavior.
          assert.equal(provider.isActive(), true);
          return () => {
            releaseCalls++;
            throw new Error('release failed');
          };
        },
      });
      const lease = registerPiWebSessionLiveness({
        sessionId: 'session-a',
        sessionFile: '/tmp/session.jsonl',
        isActive: () => {
          throw new Error('provider failed');
        },
        onError: (error) => errors.push(error),
      });
      assert.ok(lease);
      assert.equal(lease.sessionFile, '/tmp/session.jsonl');
      assert.equal(errors.length, 3, 'register-time provider failure is reported');
      assert.equal(lease.isActive(), true, 'provider errors fail safe');
      assert.equal(errors.length, 4);
      assert.doesNotThrow(() => lease.release());
      assert.equal(releaseCalls, 1);
      assert.equal(lease.isActive(), false, 'released lease is inactive');
      lease.release();
      assert.equal(releaseCalls, 1);
      assert.equal(errors.length, 5);
    } finally {
      Reflect.deleteProperty(globalThis, key);
    }
  });
});
