import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createEventBus,
  type ExtensionAPI,
  type ExtensionContext,
  type EventBus,
} from '@earendil-works/pi-coding-agent';
import backgroundTasksExtension from '../../src/extension.js';
import { BackgroundTaskRegistry } from '../../src/core/registry.js';

const LIVENESS_SYMBOL = Symbol.for('@agegr/pi-web/session-liveness/v1');
const originalFeatures = process.env['PI_BG_FEATURES'];
const originalOffline = process.env['PI_OFFLINE'];
const originalDisableUpdate = process.env['PI_BG_DISABLE_UPDATE_CHECK'];
const originalShell = process.env['PI_BG_POSIX_SHELL'];
const roots: string[] = [];
const sitchedError = console.error;

process.env['PI_BG_FEATURES'] = 'process';
process.env['PI_OFFLINE'] = '1';
process.env['PI_BG_DISABLE_UPDATE_CHECK'] = '1';
process.env['PI_BG_POSIX_SHELL'] = 'sh';

after(async () => {
  if (originalFeatures === undefined) delete process.env['PI_BG_FEATURES'];
  else process.env['PI_BG_FEATURES'] = originalFeatures;
  if (originalOffline === undefined) delete process.env['PI_OFFLINE'];
  else process.env['PI_OFFLINE'] = originalOffline;
  if (originalDisableUpdate === undefined) delete process.env['PI_BG_DISABLE_UPDATE_CHECK'];
  else process.env['PI_BG_DISABLE_UPDATE_CHECK'] = originalDisableUpdate;
  if (originalShell === undefined) delete process.env['PI_BG_POSIX_SHELL'];
  else process.env['PI_BG_POSIX_SHELL'] = originalShell;
  console.error = sitchedError;
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

type JsonRecord = Record<string, unknown>;

interface FakeLivenessProvider {
  name: string;
  sessionId: string;
  sessionFile?: string;
  isActive(): boolean;
}

interface FakeLivenessRegistryOptions {
  throwOnRegister?: boolean;
  registerResult?: unknown;
}

class FakeLivenessRegistry {
  readonly registerCalls: FakeLivenessProvider[] = [];
  readonly providers = new Map<symbol, FakeLivenessProvider>();
  releaseCalls = 0;
  readonly options: FakeLivenessRegistryOptions;

  constructor(options: FakeLivenessRegistryOptions = {}) {
    this.options = options;
  }

  readonly uninstall = (): void => {
    Reflect.deleteProperty(globalThis, LIVENESS_SYMBOL);
  };

  install(): void {
    const registry = {
      version: 1,
      register: (provider: FakeLivenessProvider) => {
        this.registerCalls.push(provider);
        if (this.options.throwOnRegister === true) throw new Error('fake register failure');
        if (this.options.registerResult !== undefined) return this.options.registerResult;
        const token = Symbol(provider.name);
        this.providers.set(token, provider);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          this.releaseCalls++;
          this.providers.delete(token);
        };
      },
    };
    Reflect.set(globalThis, LIVENESS_SYMBOL, registry);
  }

  onlyProvider(): FakeLivenessProvider {
    assert.equal(this.providers.size, 1, 'expected exactly one registered provider');
    const provider = [...this.providers.values()][0];
    assert.ok(provider);
    return provider;
  }
}

interface RegisteredTool {
  name: string;
  prepareArguments?: (args: unknown) => unknown;
  execute(
    toolCallId: string,
    params: unknown,
    signal: unknown,
    onUpdate: unknown,
    ctx: ExtensionContext,
  ): unknown;
}

type LifecycleHandler = (
  event: Record<string, unknown>,
  ctx: ExtensionContext,
) => unknown;

interface Activation {
  ctx: ExtensionContext;
  root: string;
  cwd: string;
  sessionId: string;
  sessionFile: string;
  events: EventBus;
  tools: Map<string, RegisteredTool>;
  dispatch(name: string, event: Record<string, unknown>): Promise<void>;
  startSession(reason?: string): Promise<void>;
  shutdown(reason?: string): Promise<void>;
  runTool(name: string, args: unknown): Promise<JsonRecord>;
}

function asRecord(value: unknown, label: string): JsonRecord {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value), label);
  return value as JsonRecord;
}

function createFakePi(): {
  pi: ExtensionAPI;
  events: EventBus;
  tools: Map<string, RegisteredTool>;
  handlers: Map<string, LifecycleHandler[]>;
} {
  const events = createEventBus();
  const tools = new Map<string, RegisteredTool>();
  const handlers = new Map<string, LifecycleHandler[]>();
  const pi: ExtensionAPI = Object.assign(Object.create(null), {
    events,
    on(name: string, handler: LifecycleHandler) {
      const registered = handlers.get(name) ?? [];
      registered.push(handler);
      handlers.set(name, registered);
      return () => {
        const index = registered.indexOf(handler);
        if (index >= 0) registered.splice(index, 1);
      };
    },
    registerTool(tool: unknown) {
      const candidate = tool as RegisteredTool;
      tools.set(candidate.name, candidate);
    },
    registerCommand() {},
    registerShortcut() {},
    registerMessageRenderer() {},
    registerFlag() {},
    sendMessage() {},
    getThinkingLevel() {
      return 'off';
    },
    getActiveTools() {
      return [];
    },
    setActiveTools() {},
  });
  return { pi, events, tools, handlers };
}

function makeContext(
  cwd: string,
  sessionId: string,
  sessionFile: string | (() => string | undefined) | undefined,
): ExtensionContext {
  const getSessionFile =
    typeof sessionFile === 'function' ? sessionFile : () => sessionFile;
  return Object.assign(Object.create(null), {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile,
    },
    modelRegistry: { getAll: () => [] },
    model: undefined,
    hasUI: false,
    mode: 'print',
    ui: {
      setStatus() {},
      setWidget() {},
      notify() {},
    },
  });
}

async function createActivation(options: {
  sessionId: string;
  sessionFile?: string | (() => string | undefined) | undefined;
  cwd?: string;
  root?: string;
}): Promise<Activation> {
  const root = options.root ?? (await mkdtemp(join(tmpdir(), 'pi-bg-pi-web-liveness-')));
  roots.push(root);
  const cwd = options.cwd ?? join(root, 'project');
  await mkdir(cwd, { recursive: true });
  const sessionFile = Object.prototype.hasOwnProperty.call(options, 'sessionFile')
    ? options.sessionFile
    : join(root, 'session.jsonl');
  const ctx = makeContext(cwd, options.sessionId, sessionFile);
  const fake = createFakePi();
  await backgroundTasksExtension(fake.pi);
  const dispatch = async (name: string, event: Record<string, unknown>): Promise<void> => {
    for (const handler of [...(fake.handlers.get(name) ?? [])]) await handler(event, ctx);
  };
  const activation: Activation = {
    ctx,
    root,
    cwd,
    sessionId: options.sessionId,
    sessionFile: typeof sessionFile === 'string' ? sessionFile : '',
    events: fake.events,
    tools: fake.tools,
    dispatch,
    startSession(reason = 'startup') {
      return dispatch('session_start', { type: 'session_start', reason });
    },
    shutdown(reason = 'quit') {
      return dispatch('session_shutdown', { type: 'session_shutdown', reason });
    },
    async runTool(name: string, args: unknown): Promise<JsonRecord> {
      const tool = fake.tools.get(name);
      assert.ok(tool, `missing tool ${name}`);
      const prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
      const result = await tool.execute('liveness-test-call', prepared, undefined, undefined, ctx);
      return asRecord(result, `${name} result`);
    },
  };
  return activation;
}

function taskFromResult(result: JsonRecord): JsonRecord {
  const details = asRecord(result['details'], 'tool details');
  return asRecord(details['task'], 'task snapshot');
}

async function taskStatus(activation: Activation, taskId: string): Promise<JsonRecord> {
  const result = await activation.runTool('bg_status', { taskId });
  const details = asRecord(result['details'], 'bg_status details');
  const tasks = details['tasks'];
  assert.ok(Array.isArray(tasks));
  const task = asRecord(tasks[0], 'bg_status task');
  return task;
}

async function startLongTask(
  activation: Activation,
  name: string,
  extra: JsonRecord = {},
): Promise<JsonRecord> {
  const result = await activation.runTool('bg_run', {
    name,
    command: `node -e ${JSON.stringify('setInterval(() => {}, 1000)')}`,
    isAgent: false,
    notifyOnCompletion: false,
    triggerOnCompletion: false,
    ...extra,
  });
  const task = taskFromResult(result);
  assert.equal(task['status'], 'running');
  return task;
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 6000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function waitTerminal(
  activation: Activation,
  taskId: string,
  timeoutMs = 6000,
): Promise<JsonRecord> {
  let latest = await taskStatus(activation, taskId);
  await waitFor(
    async () => {
      latest = await taskStatus(activation, taskId);
      return latest['status'] !== 'running';
    },
    `task ${taskId} terminal`,
    timeoutMs,
  );
  return latest;
}

function pidExists(pid: unknown): boolean {
  if (typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(
      typeof error === 'object' &&
      error !== null &&
      Reflect.get(error, 'code') === 'ESRCH'
    );
  }
}

void describe('pi-web session liveness integration', { concurrency: false }, () => {
  void it('registers once per session and reports active only while any task is running', async () => {
    const fake = new FakeLivenessRegistry();
    fake.install();
    const activation = await createActivation({
      sessionId: 'pi-web-liveness-basic',
      sessionFile: '/tmp/pi-web-liveness-basic/session.jsonl',
    });
    try {
      await activation.startSession('startup');
      assert.equal(fake.registerCalls.length, 1, 'session_start must register one provider');
      assert.equal(fake.providers.size, 1);
      const provider = fake.onlyProvider();
      assert.equal(provider.name, 'pi-background-tasks');
      assert.equal(provider.sessionId, 'pi-web-liveness-basic');
      assert.equal(provider.sessionFile, '/tmp/pi-web-liveness-basic/session.jsonl');
      assert.equal(provider.isActive(), false, 'no task means inactive');

      await activation.startSession('startup');
      assert.equal(fake.registerCalls.length, 1, 'repeated session_start must not duplicate the provider');
      assert.equal(fake.providers.size, 1);

      const first = await startLongTask(activation, 'First long task');
      const second = await startLongTask(activation, 'Second long task');
      assert.equal(provider.isActive(), true, 'running tasks must keep the session active');

      const killedFirst = taskFromResult(
        await activation.runTool('bg_kill', { taskId: first['id'] }),
      );
      assert.equal(killedFirst['status'], 'killed');
      assert.equal(provider.isActive(), true, 'another running task still keeps the session active');
      assert.equal(pidExists(first['pid']), false);

      const killedSecond = taskFromResult(
        await activation.runTool('bg_kill', { taskId: second['id'] }),
      );
      assert.equal(killedSecond['status'], 'killed');
      assert.equal(provider.isActive(), false, 'all terminal tasks release the session');
      assert.equal(pidExists(second['pid']), false);

      const completed = taskFromResult(
        await activation.runTool('bg_run', {
          name: 'Completes quickly',
          command: `node -e ${JSON.stringify('setTimeout(() => process.exit(0), 100)')}`,
          isAgent: false,
          notifyOnCompletion: false,
          triggerOnCompletion: false,
        }),
      );
      const completedTerminal = await waitTerminal(activation, String(completed['id']));
      assert.equal(completedTerminal['status'], 'completed');
      assert.equal(provider.isActive(), false, 'completed task is inactive');

      const failed = taskFromResult(
        await activation.runTool('bg_run', {
          name: 'Fails quickly',
          command: `node -e ${JSON.stringify('setTimeout(() => process.exit(3), 100)')}`,
          isAgent: false,
          notifyOnCompletion: false,
          triggerOnCompletion: false,
        }),
      );
      const failedTerminal = await waitTerminal(activation, String(failed['id']));
      assert.equal(failedTerminal['status'], 'failed');
      assert.equal(provider.isActive(), false, 'failed task is inactive');

      await activation.shutdown('quit');
      assert.equal(fake.providers.size, 0, 'session shutdown must release the provider');
      assert.equal(fake.releaseCalls, 1);
      await activation.shutdown('quit');
      assert.equal(fake.releaseCalls, 1, 'shutdown release is idempotent');
    } finally {
      await activation.shutdown('quit').catch(() => undefined);
      fake.uninstall();
    }
  });

  void it('releases on replacement and explicit shutdown while still terminating tasks', async () => {
    const fake = new FakeLivenessRegistry();
    fake.install();
    const first = await createActivation({
      sessionId: 'pi-web-liveness-replaced-old',
      sessionFile: '/tmp/pi-web-liveness-replaced-old/session.jsonl',
    });
    let second: Activation | undefined;
    try {
      await first.startSession('startup');
      const running = await startLongTask(first, 'Shutdown task');
      const provider = fake.onlyProvider();
      assert.equal(provider.isActive(), true);

      await first.shutdown('new');
      assert.equal(fake.providers.size, 0, 'replacement shutdown must release the old provider');
      assert.equal(fake.releaseCalls, 1);
      assert.equal(pidExists(running['pid']), false, 'explicit shutdown still kills running tasks');
      await first.shutdown('new');
      assert.equal(fake.releaseCalls, 1, 'released provider is not removed twice');

      second = await createActivation({
        sessionId: 'pi-web-liveness-replaced-new',
        sessionFile: '/tmp/pi-web-liveness-replaced-new/session.jsonl',
      });
      await second.startSession('new');
      assert.equal(fake.registerCalls.length, 2);
      assert.equal(fake.providers.size, 1);
      const replacement = fake.onlyProvider();
      assert.equal(replacement.sessionId, 'pi-web-liveness-replaced-new');
      assert.equal(replacement.sessionFile, '/tmp/pi-web-liveness-replaced-new/session.jsonl');
      assert.equal(replacement.isActive(), false);

      const nextTask = await startLongTask(second, 'Replacement task');
      assert.equal(replacement.isActive(), true);
      await second.runTool('bg_kill', { taskId: nextTask['id'] });
      assert.equal(replacement.isActive(), false);
    } finally {
      await first.shutdown('quit').catch(() => undefined);
      if (second !== undefined) await second.shutdown('quit').catch(() => undefined);
      fake.uninstall();
    }
  });

  void it('re-registers after reload and tracks a surviving reload task until it ends', async () => {
    const fake = new FakeLivenessRegistry();
    fake.install();
    const sessionId = 'pi-web-liveness-reload';
    const sessionFile = '/tmp/pi-web-liveness-reload/session.jsonl';
    const root = await mkdtemp(join(tmpdir(), 'pi-bg-pi-web-reload-'));
    roots.push(root);
    const cwd = join(root, 'project');
    await mkdir(cwd, { recursive: true });
    const oldActivation = await createActivation({ sessionId, sessionFile, cwd, root });
    let newActivation: Activation | undefined;
    try {
      await oldActivation.startSession('startup');
      const survivor = await startLongTask(oldActivation, 'Reload survivor', {
        surviveReload: true,
      });
      assert.equal(survivor['surviveReload'], true);
      const oldProvider = fake.onlyProvider();
      assert.equal(oldProvider.isActive(), true);

      await oldActivation.shutdown('reload');
      assert.equal(fake.providers.size, 0, 'reload shutdown releases the old activation provider');
      assert.equal(fake.releaseCalls, 1);
      assert.equal(pidExists(survivor['pid']), true, 'surviving task stays alive across reload');

      newActivation = await createActivation({ sessionId, sessionFile, cwd, root });
      await newActivation.startSession('reload');
      assert.equal(fake.registerCalls.length, 2);
      assert.equal(fake.providers.size, 1, 'fresh activation registers one new provider');
      const newProvider = fake.onlyProvider();
      assert.equal(newProvider.name, 'pi-background-tasks');
      assert.equal(newProvider.sessionId, sessionId);
      assert.equal(newProvider.sessionFile, sessionFile);
      assert.equal(newProvider.isActive(), true, 'surviving running task is active in new activation');

      const status = await taskStatus(newActivation, String(survivor['id']));
      assert.equal(status['status'], 'running');
      assert.equal(status['pid'], survivor['pid']);

      const killed = taskFromResult(
        await newActivation.runTool('bg_kill', { taskId: survivor['id'] }),
      );
      assert.equal(killed['status'], 'killed');
      assert.equal(newProvider.isActive(), false, 'survivor terminal state clears liveness');
      assert.equal(pidExists(survivor['pid']), false);

      await newActivation.shutdown('quit');
      assert.equal(fake.providers.size, 0);
      assert.equal(fake.releaseCalls, 2);
    } finally {
      await oldActivation.shutdown('quit').catch(() => undefined);
      if (newActivation !== undefined) await newActivation.shutdown('quit').catch(() => undefined);
      fake.uninstall();
    }
  });

  void it('supports sessions without a session file and tolerates a failing file getter', async () => {
    const missingFile = new FakeLivenessRegistry();
    missingFile.install();
    const noFile = await createActivation({
      sessionId: 'pi-web-liveness-no-file',
      sessionFile: undefined,
    });
    try {
      await noFile.startSession('startup');
      assert.equal(missingFile.registerCalls.length, 1);
      const provider = missingFile.onlyProvider();
      assert.equal(provider.sessionFile, undefined);
      assert.equal(provider.isActive(), false);
    } finally {
      await noFile.shutdown('quit').catch(() => undefined);
      missingFile.uninstall();
    }

    const throwingFile = new FakeLivenessRegistry();
    throwingFile.install();
    const failing = await createActivation({
      sessionId: 'pi-web-liveness-file-getter-fails',
      sessionFile: () => {
        throw new Error('session file unavailable');
      },
    });
    try {
      await failing.startSession('startup');
      assert.equal(throwingFile.registerCalls.length, 1);
      assert.equal(throwingFile.onlyProvider().sessionFile, undefined);
      assert.equal(throwingFile.onlyProvider().isActive(), false);
    } finally {
      await failing.shutdown('quit').catch(() => undefined);
      throwingFile.uninstall();
    }
  });

  void it('degrades safely without a compatible pi-web liveness registry', async () => {
    const savedError = console.error;
    console.error = () => undefined;
    try {
      // No global registry at all.
      Reflect.deleteProperty(globalThis, LIVENESS_SYMBOL);
      const absent = await createActivation({ sessionId: 'pi-web-liveness-absent' });
      try {
        await absent.startSession('startup');
        const task = await startLongTask(absent, 'Absent registry task');
        await absent.runTool('bg_kill', { taskId: task['id'] });
        await absent.shutdown('quit');
      } finally {
        await absent.shutdown('quit').catch(() => undefined);
      }

      // Wrong protocol version: register must never be called.
      let wrongVersionCalls = 0;
      Reflect.set(globalThis, LIVENESS_SYMBOL, {
        version: 2,
        register() {
          wrongVersionCalls++;
          return () => undefined;
        },
      });
      const mismatched = await createActivation({ sessionId: 'pi-web-liveness-version' });
      try {
        await mismatched.startSession('startup');
        assert.equal(wrongVersionCalls, 0);
        await mismatched.shutdown('quit');
      } finally {
        await mismatched.shutdown('quit').catch(() => undefined);
      }

      // Malformed registry structure: no throw and no effect on extension startup.
      Reflect.set(globalThis, LIVENESS_SYMBOL, { version: 1, register: 'not-a-function' });
      const malformed = await createActivation({ sessionId: 'pi-web-liveness-malformed' });
      try {
        await malformed.startSession('startup');
        const task = await startLongTask(malformed, 'Malformed registry task');
        await malformed.runTool('bg_kill', { taskId: task['id'] });
        await malformed.shutdown('quit');
      } finally {
        await malformed.shutdown('quit').catch(() => undefined);
      }

      // register() throws: bootstrap succeeds, extension still runs, no retry leak.
      const throwing = new FakeLivenessRegistry({ throwOnRegister: true });
      throwing.install();
      const refused = await createActivation({ sessionId: 'pi-web-liveness-register-throws' });
      try {
        await refused.startSession('startup');
        await refused.startSession('startup');
        assert.equal(throwing.registerCalls.length, 1, 'failed registration is not retried in the same session');
        const task = await startLongTask(refused, 'Register throws task');
        await refused.runTool('bg_kill', { taskId: task['id'] });
        await refused.shutdown('quit');
      } finally {
        await refused.shutdown('quit').catch(() => undefined);
        throwing.uninstall();
      }

      // register() returns a non-function: treat as unavailable.
      const invalidResult = new FakeLivenessRegistry({ registerResult: 'invalid' });
      invalidResult.install();
      const invalid = await createActivation({ sessionId: 'pi-web-liveness-invalid-result' });
      try {
        await invalid.startSession('startup');
        assert.equal(invalidResult.registerCalls.length, 1);
        assert.equal(invalidResult.providers.size, 0);
        await invalid.shutdown('quit');
      } finally {
        await invalid.shutdown('quit').catch(() => undefined);
        invalidResult.uninstall();
      }
    } finally {
      console.error = savedError;
      Reflect.deleteProperty(globalThis, LIVENESS_SYMBOL);
    }
  });

  void it('keeps the provider safe when its task check throws', async () => {
    const fake = new FakeLivenessRegistry();
    fake.install();
    const savedError = console.error;
    const errors: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    const originalAllTasks = BackgroundTaskRegistry.prototype.allTasks;
    const activation = await createActivation({ sessionId: 'pi-web-liveness-provider-throws' });
    try {
      await activation.startSession('startup');
      const provider = fake.onlyProvider();
      BackgroundTaskRegistry.prototype.allTasks = () => {
        throw new Error('task check failed');
      };
      let active: boolean | undefined;
      assert.doesNotThrow(() => {
        active = provider.isActive();
      });
      assert.equal(active, true, 'provider failure fails safe by preserving the session');
      assert.ok(errors.length > 0, 'provider failure is reported');
    } finally {
      BackgroundTaskRegistry.prototype.allTasks = originalAllTasks;
      console.error = savedError;
      await activation.shutdown('quit').catch(() => undefined);
      fake.uninstall();
    }
  });
});
