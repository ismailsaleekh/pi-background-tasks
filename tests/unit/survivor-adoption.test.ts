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

  void it('adopts a running ordinary shell task that did not opt into survival', async () => {
    const h = await setup();
    const child = spawnIdleChild();
    try {
      const path = await writeSurvivorRecord(h.cwd, 'bdead0013', child.pid);
      const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
      record['surviveReload'] = false;
      delete record['reloadSurvival'];
      record['exitCodePath'] = join('.pi', 'tasks', `${SESSION}-${String(DEAD_HOST_PID)}`, 'bdead0013.exit');
      await writeFile(path, JSON.stringify(record), 'utf8');
      const task = await h.registry.adoptSurvivingTask('bdead0013', h.ctx);
      assert.ok(task, 'a live task left by a restart must be reachable, not "Unknown background task ID"');
      assert.equal(task.status, 'running');
      assert.equal(task.survivedFrom?.childPid, child.pid);
      assert.equal(task.survivedFrom?.processGroupId, child.pid, 'a detached task leads its own group');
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

  void it('settles a running record whose process is gone as interrupted, and notifies once', async () => {
    const h = await setup();
    const sent: string[] = [];
    const triggers: boolean[] = [];
    const registry = new BackgroundTaskRegistry({
      logger: { error: () => {} },
      sendCompletionNotification: (message, options) => { sent.push(String(message.content)); triggers.push(options?.triggerTurn === true); },
    });
    try {
      const path = await writeSurvivorRecord(h.cwd, 'bdead0010', DEAD_HOST_PID);
      const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
      record['hostStartedAt'] = Date.now() - 60_000; // written by a version that records its identity
      await writeFile(path, JSON.stringify(record), 'utf8');
      const task = await registry.adoptSurvivingTask('bdead0010', h.ctx);
      assert.ok(task, 'the session must still know the task');
      assert.equal(task.status, 'failed');
      assert.equal(task.endReason, 'interrupted');
      assert.match(task.error ?? '', /^Interrupted: /u);
      const written = JSON.parse(await readFile(path, 'utf8')) as { status: string; endTime?: number; endReason?: string; notified?: boolean };
      assert.equal(written.status, 'failed');
      assert.equal(written.endReason, 'interrupted');
      assert.equal(written.notified, true, 'the notice is recorded so a later restart does not repeat it');
      assert.equal(typeof written.endTime, 'number');
      assert.equal(sent.length, 1);
      assert.match(sent[0] ?? '', /Interrupted/u);
      assert.equal(triggers[0], false, 'a settled-late notice never wakes the agent');
    } finally {
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('knows terminal records again, settles dead ones, adopts live ones, and ignores unknown ids', async () => {
    const h = await setup();
    const child = spawnIdleChild();
    try {
      await writeSurvivorRecord(h.cwd, 'bdead0003', child.pid, 'completed');
      await writeSurvivorRecord(h.cwd, 'bdead0004', DEAD_HOST_PID);
      const plain = await writeSurvivorRecord(h.cwd, 'bdead0017', child.pid);
      const nonsurvivor = JSON.parse(await readFile(plain, 'utf8')) as Record<string, unknown>;
      delete nonsurvivor['surviveReload'];
      delete nonsurvivor['reloadSurvival'];
      nonsurvivor['exitCodePath'] = join('.pi', 'tasks', `${SESSION}-${String(DEAD_HOST_PID)}`, 'bdead0017.exit');
      await writeFile(plain, JSON.stringify(nonsurvivor), 'utf8');
      const agent = await writeSurvivorRecord(h.cwd, 'bdead0018', child.pid);
      const delegate = JSON.parse(await readFile(agent, 'utf8')) as Record<string, unknown>;
      delete delegate['surviveReload'];
      delete delegate['reloadSurvival'];
      delegate['isAgent'] = true;
      await writeFile(agent, JSON.stringify(delegate), 'utf8');
      assert.equal((await h.registry.adoptSurvivingTask('bdead0003', h.ctx))?.status, 'completed', 'terminal');
      assert.equal((await h.registry.adoptSurvivingTask('bdead0004', h.ctx))?.endReason, 'interrupted', 'dead child');
      assert.equal((await h.registry.adoptSurvivingTask('bdead0017', h.ctx))?.survivedFrom?.childPid, child.pid, 'non-surviving but alive');
      assert.equal(await h.registry.adoptSurvivingTask('bdead0018', h.ctx), undefined, 'a live task that records no exit status is left running, not adopted');
      assert.equal(await h.registry.adoptSurvivingTask('bnosuch00', h.ctx), undefined);
    } finally {
      child.kill();
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('does not adopt a process whose age does not match the record (pid reuse)', async () => {
    const h = await setup();
    const child = spawnIdleChild();
    try {
      const path = await writeSurvivorRecord(h.cwd, 'bdead0007', child.pid);
      const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
      record['startTime'] = Date.now() - PID_REUSE_TOLERANCE_MS * 10; // alive, but far older than claimed
      await writeFile(path, JSON.stringify(record), 'utf8');
      const task = await h.registry.adoptSurvivingTask('bdead0007', h.ctx);
      assert.equal(task?.survivedFrom, undefined, 'a stranger with the same pid is never signalled');
      assert.equal(task?.endReason, 'interrupted');
      assert.equal(alive(child.pid), true, 'the stranger keeps running');
    } finally {
      child.kill();
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('records the exit status an ordinary shell task writes itself, with the boot it ran on', async () => {
    const h = await setup();
    try {
      const task = await h.registry.startTask(h.ctx, 'echo hi; exit 3', { name: 'exit three', isAgent: false });
      await waitUntil(() => task.status !== 'running', 'task end');
      assert.equal(task.exitCode, 3);
      assert.ok(task.exitCodePath, 'a POSIX shell task names its exit-status file');
      assert.equal(readFileSync(join(h.cwd, task.exitCodePath), 'utf8'), '3');
      const written = JSON.parse(readFileSync(task.metadataAbsPath, 'utf8')) as { exitCodePath?: string; hostBootId?: string };
      assert.equal(written.exitCodePath, task.exitCodePath);
      if (process.platform === 'linux') assert.ok(written.hostBootId, 'Linux records the boot id');
    } finally {
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('watches an adopted task to its own end and reports its recorded exit status once', async () => {
    const h = await setup();
    const sent: string[] = [];
    const registry = new BackgroundTaskRegistry({
      logger: { error: () => {} },
      sendCompletionNotification: (message) => { sent.push(String(message.content)); },
    });
    const exitFile = join(h.cwd, '.pi', 'tasks', `${SESSION}-${String(DEAD_HOST_PID)}`, 'bdead0020.exit');
    const child = spawn('/bin/sh', ['-c', `sleep 1; printf 0 > '${exitFile}'`], { detached: true, stdio: 'ignore' });
    child.unref();
    try {
      const path = await writeSurvivorRecord(h.cwd, 'bdead0020', child.pid as number);
      const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
      record['surviveReload'] = false;
      delete record['reloadSurvival'];
      record['exitCodePath'] = join('.pi', 'tasks', `${SESSION}-${String(DEAD_HOST_PID)}`, 'bdead0020.exit');
      record['hostStartedAt'] = Date.now() - 60_000;
      await writeFile(path, JSON.stringify(record), 'utf8');
      const task = await registry.adoptSurvivingTask('bdead0020', h.ctx);
      assert.equal(task?.status, 'running');
      await waitUntil(() => task?.status !== 'running' && sent.length > 0, 'adopted task end and its notice', 8000);
      assert.equal(task?.status, 'completed');
      assert.equal(task?.exitCode, 0);
      assert.equal(sent.length, 1, 'the end of an adopted task is notified once');
      // The notice is sent before its notified flag is written, so wait for that write.
      await waitUntil(() => {
        try { return (JSON.parse(readFileSync(path, 'utf8')) as { notified?: boolean }).notified === true; } catch { return false; }
      }, 'notified flag on disk');
      const written = JSON.parse(await readFile(path, 'utf8')) as { status: string; notified: boolean };
      assert.equal(written.status, 'completed');
      assert.equal(written.notified, true);
    } finally {
      try { process.kill(-(child.pid as number), 'SIGKILL'); } catch { /* gone */ }
      await rm(h.root, { recursive: true, force: true });
    }
  });


  void it('settles an adopted task that a signal stopped as interrupted, naming the signal', async () => {
    const h = await setup();
    const sent: string[] = [];
    const registry = new BackgroundTaskRegistry({
      logger: { error: () => {} },
      sendCompletionNotification: (message) => { sent.push(String(message.content)); },
    });
    const exitFile = join(h.cwd, '.pi', 'tasks', `${SESSION}-${String(DEAD_HOST_PID)}`, 'bdead0021.exit');
    const child = spawn('/bin/sh', ['-c', `sleep 1; printf SIGTERM > '${exitFile}'`], { detached: true, stdio: 'ignore' });
    child.unref();
    try {
      const path = await writeSurvivorRecord(h.cwd, 'bdead0021', child.pid as number);
      const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
      record['surviveReload'] = false;
      delete record['reloadSurvival'];
      record['exitCodePath'] = join('.pi', 'tasks', `${SESSION}-${String(DEAD_HOST_PID)}`, 'bdead0021.exit');
      record['hostStartedAt'] = Date.now() - 60_000;
      await writeFile(path, JSON.stringify(record), 'utf8');
      const task = await registry.adoptSurvivingTask('bdead0021', h.ctx);
      assert.equal(task?.status, 'running');
      await waitUntil(() => task?.status !== 'running' && sent.length > 0, 'adopted task end and its notice', 8000);
      assert.equal(task?.status, 'failed');
      assert.equal(task?.endReason, 'interrupted');
      assert.equal(task?.signal, 'SIGTERM');
      assert.equal(task?.exitCode, null);
      assert.equal(sent.length, 1, 'the end of an adopted task is notified once');
      // The notice is sent before its notified flag is written, so wait for that write.
      await waitUntil(() => {
        try { return (JSON.parse(readFileSync(path, 'utf8')) as { notified?: boolean }).notified === true; } catch { return false; }
      }, 'notified flag on disk');
      const written = JSON.parse(await readFile(path, 'utf8')) as { status: string; notified: boolean };
      assert.equal(written.status, 'failed');
      assert.equal(written.notified, true);
    } finally {
      try { process.kill(-(child.pid as number), 'SIGKILL'); } catch { /* gone */ }
      await rm(h.root, { recursive: true, force: true });
    }
  });
  void it('settles a restart in one notice that starts no turn, and keeps old-version records quiet', async () => {
    const h = await setup();
    const sent: string[] = [];
    const triggers: boolean[] = [];
    const registry = new BackgroundTaskRegistry({
      logger: { error: () => {} },
      sendCompletionNotification: (message, options) => { sent.push(String(message.content)); triggers.push(options?.triggerTurn === true); },
    });
    try {
      for (const id of ['bdead0030', 'bdead0031']) {
        const path = await writeSurvivorRecord(h.cwd, id, DEAD_HOST_PID);
        const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
        record['hostStartedAt'] = Date.now() - 60_000;
        await writeFile(path, JSON.stringify(record), 'utf8');
      }
      const old = await writeSurvivorRecord(h.cwd, 'bdead0032', DEAD_HOST_PID);
      assert.equal(await registry.adoptSurvivingTasks(h.ctx), 3);
      assert.equal(sent.length, 1, 'one notice for the whole restart');
      assert.equal(triggers[0], false);
      assert.match(sent[0] ?? '', /bdead0030[\s\S]*bdead0031/u);
      assert.doesNotMatch(sent[0] ?? '', /bdead0032/u, 'a record from before identities were written is not announced');
      const quiet = JSON.parse(await readFile(old, 'utf8')) as { notified: boolean; endReason?: string };
      assert.equal(quiet.notified, true);
      assert.equal(quiet.endReason, 'interrupted');
      const sent2: string[] = [];
      const again = new BackgroundTaskRegistry({
        logger: { error: () => {} },
        sendCompletionNotification: (m) => { sent2.push(String(m.content)); },
      });
      await again.adoptSurvivingTasks(h.ctx);
      assert.equal(sent2.length, 0, 'a later restart never repeats the notice');
    } finally {
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('retries a late notice that failed to send on the next restart, then never again', async () => {
    const h = await setup();
    const failing = new BackgroundTaskRegistry({
      logger: { error: () => {} },
      sendCompletionNotification: () => { throw new Error('send failed'); },
    });
    try {
      const path = await writeSurvivorRecord(h.cwd, 'bdead0010', DEAD_HOST_PID);
      const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
      record['hostStartedAt'] = Date.now() - 60_000; // written by a version that records its identity
      await writeFile(path, JSON.stringify(record), 'utf8');
      await failing.adoptSurvivingTask('bdead0010', h.ctx);
      const written = JSON.parse(await readFile(path, 'utf8')) as { notified?: boolean };
      assert.notEqual(written.notified, true, 'a notice that failed to send is not recorded as sent');
      const sent: string[] = [];
      const retry = new BackgroundTaskRegistry({
        logger: { error: () => {} },
        sendCompletionNotification: (m) => { sent.push(String(m.content)); },
      });
      await retry.adoptSurvivingTask('bdead0010', h.ctx);
      assert.equal(sent.length, 1, 'the next restart delivers the notice that failed');
      const sentLater: string[] = [];
      const later = new BackgroundTaskRegistry({
        logger: { error: () => {} },
        sendCompletionNotification: (m) => { sentLater.push(String(m.content)); },
      });
      await later.adoptSurvivingTask('bdead0010', h.ctx);
      assert.equal(sentLater.length, 0, 'once delivered, a later restart does not repeat it');
    } finally {
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('takes over its own directory only when this process did not write it (pid reuse)', async () => {
    const h = await setup();
    try {
      const mine = await writeSurvivorRecord(h.cwd, 'bdead0033', DEAD_HOST_PID, 'running', process.pid);
      const mineRecord = JSON.parse(await readFile(mine, 'utf8')) as Record<string, unknown>;
      mineRecord['hostStartedAt'] = Date.now();
      await writeFile(mine, JSON.stringify(mineRecord), 'utf8');
      assert.equal(await h.registry.adoptSurvivingTask('bdead0033', h.ctx), undefined, 'this process still owns what it wrote');
      mineRecord['hostStartedAt'] = Date.now() - 3_600_000; // an earlier process with the same pid
      await writeFile(mine, JSON.stringify(mineRecord), 'utf8');
      assert.equal((await h.registry.adoptSurvivingTask('bdead0033', h.ctx))?.endReason, 'interrupted');
    } finally {
      await rm(h.root, { recursive: true, force: true });
    }
  });

  void it('marks a task its pi process stopped at shutdown as interrupted, not as a choice', async () => {
    const h = await setup();
    try {
      const task = await h.registry.startTask(h.ctx, 'sleep 30', { name: 'long', isAgent: false });
      await h.registry.stopTask(task, 'shutdown');
      assert.equal(task.status, 'killed');
      assert.equal(task.endReason, 'interrupted');
      const written = JSON.parse(readFileSync(task.metadataAbsPath, 'utf8')) as { endReason?: string };
      assert.equal(written.endReason, 'interrupted');
    } finally {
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

      assert.equal(await h.registry.adoptSurvivingTasks(h.ctx), 2);
      assert.deepEqual(
        h.registry.allTasks().map((task) => task.id).sort(),
        ['bdead0005', 'bdead0006'],
      );
      assert.equal(h.registry.allTasks().find((task) => task.id === 'bdead0006')?.endReason, 'interrupted');
      // A second pass must not duplicate what it already took over.
      assert.equal(await h.registry.adoptSurvivingTasks(h.ctx), 0);
    } finally {
      child.kill();
      await rm(h.root, { recursive: true, force: true });
    }
  });
});
