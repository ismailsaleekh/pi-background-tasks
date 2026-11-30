import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  BackgroundTaskRegistry,
  PID_REUSE_TOLERANCE_MS,
  type BackgroundTaskContext,
} from '../../src/core/registry.js';

const SESSION = 'survivor-test';
/** A dead pid standing in for a dead owner; checked once by `assertDeadHostPidIsFree`. */
const DEAD_HOST_PID = 999_999;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(check: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function readPidFile(path: string): Promise<number> {
  let pid = 0;
  await waitUntil(() => {
    try { pid = Number(readFileSync(path, 'utf8').trim()); } catch { /* not written yet */ }
    return pid > 0;
  }, 'grandchild pid file');
  return pid;
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'pi-bg-survivor-'));
  const cwd = join(root, 'project');
  await mkdir(cwd, { recursive: true });
  const registry = new BackgroundTaskRegistry({
    logger: { error: () => {} },
    sendCompletionNotification: () => {},
  });
  const ctx: BackgroundTaskContext = {
    cwd,
    sessionId: SESSION,
    modelRegistry: { getAll: () => [] },
    model: undefined,
  };
  return { root, cwd, registry, ctx };
}

/** A record as an owner that has since died (default) or a live one (`ownerPid`) would leave it. */
async function writeSurvivorRecord(
  cwd: string,
  id: string,
  childPid: number,
  status: 'running' | 'completed' = 'running',
  ownerPid = DEAD_HOST_PID,
  session = SESSION,
): Promise<string> {
  const dir = join(cwd, '.pi', 'tasks', `${session}-${ownerPid}`);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${id}.json`);
  await writeFile(
    path,
    JSON.stringify({
      id,
      name: 'leftover server',
      command: 'node -e 0',
      status,
      outputPath: join('.pi', 'tasks', `${session}-${ownerPid}`, `${id}.output`),
      cwd,
      startTime: Date.now() - 2_000,
      pid: childPid,
      bytesWritten: 0,
      isAgent: false,
      surviveReload: true,
      reloadSurvival: {
        protocol: 'pi-background-tasks.reload-shell-owner.v1',
        hostPid: ownerPid,
        sessionId: SESSION,
        childPid,
        posixProcessGroupId: childPid,
        leaseGeneration: 1,
        handoffCount: 0,
        authority: 'same-process-live-owner',
      },
      notified: false,
      notifyOnCompletion: true,
      triggerOnCompletion: true,
    }),
    'utf8',
  );
  return path;
}

/** A detached child that keeps a grandchild of its own in the same process group. */
function spawnIdleChild(root?: string): { pid: number; grandchildPidFile: string; kill: () => void } {
  const grandchildPidFile = join(root ?? tmpdir(), `grandchild-${String(Date.now())}.pid`);
  const child = spawn('/bin/sh', ['-c', `sleep 60 & echo $! > '${grandchildPidFile}'; sleep 60`], {
    detached: true,
    stdio: 'ignore',
  });
  const pid = child.pid as number;
  child.unref();
  return { pid, grandchildPidFile, kill: () => { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } } };
}

void describe('survivor adoption', () => {
  void it('fixture precondition: the stand-in dead pid really is free', () => {
    assert.equal(alive(DEAD_HOST_PID), false, `${String(DEAD_HOST_PID)} must be a dead pid`);
  });

  void it('adopts a running record of a dead owner and kills its group', async () => {
    const h = await setup();
    const child = spawnIdleChild(h.root);
    const grandchildPid = await readPidFile(child.grandchildPidFile);
    try {
      const path = await writeSurvivorRecord(h.cwd, 'bdead0001', child.pid);
      const task = await h.registry.adoptSurvivingTask('bdead0001', h.ctx);
      assert.ok(task, 'a live survivor must be reachable, not "Unknown background task ID"');
      assert.equal(task.id, 'bdead0001');
      assert.equal(task.survivedFrom?.childPid, child.pid);
      assert.equal(task.survivedFrom?.processGroupId, child.pid, 'the group, not just the leader, is recorded');

      await h.registry.stopTask(task, 'user');
      assert.equal(task.status, 'killed');
      assert.equal(task.notified, true);
      await waitUntil(() => !alive(child.pid), 'child exit');
      await waitUntil(() => !alive(grandchildPid), 'grandchild exit');
      const written = JSON.parse(await readFile(path, 'utf8')) as { status: string; endTime?: number };
      assert.equal(written.status, 'killed', 'the record must stop claiming it runs');
      assert.match(task.error ?? '', /Stopped after the process that started it was gone/u);
      assert.equal(typeof written.endTime, 'number');
    } finally {
      child.kill();
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('leaves a record alone while its owner is still alive', async () => {
    const h = await setup();
    try {
      const path = await writeSurvivorRecord(h.cwd, 'bdead0002', process.pid, 'running', process.pid);
      assert.equal(await h.registry.adoptSurvivingTask('bdead0002', h.ctx), undefined);
      const kept = JSON.parse(await readFile(path, 'utf8')) as { status: string; endTime?: number };
      assert.equal(kept.status, 'running', 'a live owner still runs it');
      assert.equal(kept.endTime, undefined);
    } finally {
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('refuses a record whose owner directory names a live process, whatever the record says', async () => {
    const h = await setup();
    const child = spawnIdleChild();
    try {
      // The directory, not the record, is what names the owner; here that owner is this test process.
      const path = await writeSurvivorRecord(h.cwd, 'bdead0009', child.pid, 'running', process.pid);
      const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, Record<string, unknown>>;
      record['reloadSurvival']!['hostPid'] = DEAD_HOST_PID; // the record disagrees, the directory wins
      await writeFile(path, JSON.stringify(record), 'utf8');
      assert.equal(await h.registry.adoptSurvivingTask('bdead0009', h.ctx), undefined);

      // The same forbidden content from a dead-owner directory is adopted: it was the directory.
      await writeSurvivorRecord(h.cwd, 'bdead0011', child.pid);
      assert.ok(await h.registry.adoptSurvivingTask('bdead0011', h.ctx));
    } finally {
      child.kill();
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('refuses a record whose host pid is alive even when the directory names a dead one', async () => {
    const h = await setup();
    const child = spawnIdleChild();
    try {
      const path = await writeSurvivorRecord(h.cwd, 'bdead0012', child.pid);
      const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, Record<string, unknown>>;
      record['reloadSurvival']!['hostPid'] = process.pid;
      await writeFile(path, JSON.stringify(record), 'utf8');
      assert.equal(await h.registry.adoptSurvivingTask('bdead0012', h.ctx), undefined);
    } finally {
      child.kill();
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('finds a record from another session when the id is named exactly', async () => {
    const h = await setup();
    const child = spawnIdleChild();
    try {
      // A continued or forked session has a new id, so its own earlier runs are another prefix.
      await writeSurvivorRecord(h.cwd, 'bdead0019', child.pid, 'running', DEAD_HOST_PID, 'continued-elsewhere');
      assert.equal(await h.registry.adoptSurvivingTasks(h.ctx), 0, 'the activation pass stays per session');
      const task = await h.registry.adoptSurvivingTask('bdead0019', h.ctx);
      assert.ok(task, 'an explicit id must still find it');
      await h.registry.stopTask(task, 'user');
      await waitUntil(() => !alive(child.pid), 'child exit');
    } finally {
      child.kill();
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('never adopts a running record that did not opt into survival', async () => {
    const h = await setup();
    const child = spawnIdleChild();
    try {
      const path = await writeSurvivorRecord(h.cwd, 'bdead0013', child.pid);
      const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
      record['surviveReload'] = false;
      await writeFile(path, JSON.stringify(record), 'utf8');
      assert.equal(await h.registry.adoptSurvivingTask('bdead0013', h.ctx), undefined);
      const kept = JSON.parse(await readFile(path, 'utf8')) as { status: string };
      assert.equal(kept.status, 'running', 'a non-surviving record is left alone');
    } finally {
      child.kill();
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('escalates to SIGKILL for a survivor that ignores SIGTERM', async () => {
    const h = await setup();
    const ready = join(h.root, 'trap-ready');
    const child = spawn(
      process.execPath,
      ['-e', `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(ready)}, ""); setTimeout(() => {}, 60000)`],
      { detached: true, stdio: 'ignore' },
    );
    const pid = child.pid as number;
    child.unref();
    try {
      // Do not signal before the trap exists, or the default handler ends the child.
      await waitUntil(() => existsSync(ready), 'trap installed');
      await writeSurvivorRecord(h.cwd, 'bdead0014', pid);
      const task = await h.registry.adoptSurvivingTask('bdead0014', h.ctx);
      assert.ok(task);
      await h.registry.stopTask(task, 'user');
      assert.equal(task.signal, 'SIGKILL');
      assert.equal(task.status, 'killed');
      await waitUntil(() => !alive(pid), 'trapping child exit');
    } finally {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('keeps the deadline the survivor was started with', async () => {
    const h = await setup();
    const child = spawnIdleChild();
    try {
      const path = await writeSurvivorRecord(h.cwd, 'bdead0018', child.pid);
      const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
      record['timeoutSeconds'] = 1;
      record['startTime'] = Date.now() - 900; // 100 ms of the deadline is left
      await writeFile(path, JSON.stringify(record), 'utf8');

      const task = await h.registry.adoptSurvivingTask('bdead0018', h.ctx);
      assert.ok(task);
      await waitUntil(() => task.status === 'failed', 'adopted deadline fires');
      assert.equal(task.error, 'Timed out after 1s');
      await waitUntil(() => !alive(child.pid), 'timed-out child exit');
    } finally {
      child.kill();
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('closes a running record whose process is gone instead of leaving a stale row', async () => {
    const h = await setup();
    try {
      const path = await writeSurvivorRecord(h.cwd, 'bdead0010', DEAD_HOST_PID);
      assert.equal(await h.registry.adoptSurvivingTask('bdead0010', h.ctx), undefined);
      const written = JSON.parse(await readFile(path, 'utf8')) as { status: string; endTime?: number };
      assert.equal(written.status, 'failed');
      assert.equal(typeof written.endTime, 'number');
    } finally {
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('ignores terminal records, non-surviving records and unknown ids', async () => {
    const h = await setup();
    const child = spawnIdleChild();
    try {
      await writeSurvivorRecord(h.cwd, 'bdead0003', child.pid, 'completed');
      await writeSurvivorRecord(h.cwd, 'bdead0004', DEAD_HOST_PID);
      const plain = await writeSurvivorRecord(h.cwd, 'bdead0017', child.pid);
      const nonsurvivor = JSON.parse(await readFile(plain, 'utf8')) as Record<string, unknown>;
      delete nonsurvivor['surviveReload'];
      delete nonsurvivor['reloadSurvival'];
      await writeFile(plain, JSON.stringify(nonsurvivor), 'utf8');
      assert.equal(await h.registry.adoptSurvivingTask('bdead0003', h.ctx), undefined, 'terminal');
      assert.equal(await h.registry.adoptSurvivingTask('bdead0004', h.ctx), undefined, 'dead child');
      assert.equal(await h.registry.adoptSurvivingTask('bdead0017', h.ctx), undefined, 'non-surviving');
      assert.equal(await h.registry.adoptSurvivingTask('bnosuch00', h.ctx), undefined);
    } finally {
      child.kill();
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('refuses a record whose age does not match the process (pid reuse)', async () => {
    const h = await setup();
    const child = spawnIdleChild();
    try {
      const path = await writeSurvivorRecord(h.cwd, 'bdead0007', child.pid);
      const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
      record['startTime'] = Date.now() - PID_REUSE_TOLERANCE_MS * 10; // alive, but far older than claimed
      await writeFile(path, JSON.stringify(record), 'utf8');
      assert.equal(await h.registry.adoptSurvivingTask('bdead0007', h.ctx), undefined);
    } finally {
      child.kill();
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('adopts every survivor of the session on activation', async () => {
    const h = await setup();
    const child = spawnIdleChild();
    try {
      await writeSurvivorRecord(h.cwd, 'bdead0005', child.pid);
      await writeSurvivorRecord(h.cwd, 'bdead0006', DEAD_HOST_PID);
      // Another session's record is left to that session's activation, and this process's own run
      // directory is not an orphan.
      await writeSurvivorRecord(h.cwd, 'bdead0015', child.pid, 'running', DEAD_HOST_PID, 'other-session');
      await writeSurvivorRecord(h.cwd, 'bdead0016', child.pid, 'running', process.pid);

      assert.equal(await h.registry.adoptSurvivingTasks(h.ctx), 1);
      assert.deepEqual(
        h.registry.allTasks().map((task) => task.id),
        ['bdead0005'],
      );
      // A second pass must not duplicate what it already took over.
      assert.equal(await h.registry.adoptSurvivingTasks(h.ctx), 0);
    } finally {
      child.kill();
      await rm(h.root, { recursive: true, force: true });
    }
  });
});
