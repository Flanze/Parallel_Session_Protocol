#!/usr/bin/env node
/**
 * orch.mjs — single-writer orchestrator for parallel sub-agent sessions.
 * Zero dependency: Node >= 18 + git >= 2.30.
 *
 * Commands: init | claim | submit | merge | status | release | gc
 * All output is JSON on stdout. Non-zero exit code means the operation did not succeed.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const ORCH = path.join(ROOT, '.orch');
const STATE_FILE = path.join(ORCH, 'state.json');
const LOCK_DIR = path.join(ORCH, 'lock.d');
const PATCH_DIR = path.join(ORCH, 'patches');
const WT_DIR = path.join(ORCH, 'worktrees');
const IS_WIN = process.platform === 'win32';
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

// ---------------------------------------------------------------- utilities

function out(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

// Thrown instead of process.exit() so the lock's finally block always runs.
class ExitSignal extends Error {
  constructor(code = 1) {
    super(`exit ${code}`);
    this.code = code;
  }
}

function die(msg, code = 1) {
  out({ ok: false, error: String(msg) });
  throw new ExitSignal(code);
}

function sleep(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function git(args, opts = {}) {
  const { cwd = ROOT, allowFail = false } = opts;
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 512 * 1024 * 1024,
    }).trim();
  } catch (e) {
    if (allowFail) return null;
    const err = ((e.stderr || '') + (e.stdout || '')).toString().trim() || e.message;
    die(`git ${args.join(' ')} failed: ${err}`);
  }
}

function gitQuiet(args, cwd = ROOT) {
  // returns true when exit code is 0
  try {
    execFileSync('git', args, { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function isGitRepo() {
  return gitQuiet(['rev-parse', '--git-dir']);
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) die('not initialized; run: node scripts/orch.mjs init');
  return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
}

function saveState(s) {
  s.updatedAt = new Date().toISOString();
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

function withLock(fn) {
  fs.mkdirSync(ORCH, { recursive: true });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      fs.mkdirSync(LOCK_DIR);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(LOCK_DIR).mtimeMs > 10 * 60_000) {
          fs.rmSync(LOCK_DIR, { recursive: true, force: true });
          continue;
        }
      } catch {
        /* lock vanished, retry */
      }
      if (Date.now() > deadline) die('lock timeout: another orch process is running');
      sleep(150);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(LOCK_DIR, { recursive: true, force: true });
  }
}

function normPath(p) {
  let s = String(p).trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  s = path.posix.normalize(s);
  if (s === '.' || s === '/') s = '';
  return IS_WIN ? s.toLowerCase() : s;
}

function pathsConflict(a, b) {
  const x = normPath(a);
  const y = normPath(b);
  if (!x || !y) return true; // empty path = whole repo
  return x === y || x.startsWith(y + '/') || y.startsWith(x + '/');
}

function parseDuration(raw) {
  const m = String(raw).trim().match(/^(\d+)([smhd])?$/i);
  if (!m) die(`bad duration: ${raw} (use e.g. 30m, 2h)`);
  const unit = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[(m[2] || 'm').toLowerCase()];
  return Number(m[1]) * unit;
}

function listArg(v) {
  if (!v || v === true) return [];
  return String(v)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function rel(p) {
  return p ? path.relative(ROOT, p).replace(/\\/g, '/') : null;
}

function expireIntents(s) {
  const now = Date.now();
  for (const it of Object.values(s.intents)) {
    if (it.status === 'active' && it.leaseUntil < now) {
      it.status = 'expired';
      it.expiredAt = now;
    }
  }
}

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith('--')) {
      const key = t.slice(2).replace(/-/g, '_');
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) o[key] = true;
      else {
        o[key] = next;
        i++;
      }
    } else o._.push(t);
  }
  return o;
}

// ---------------------------------------------------------------- commands

function cmdInit() {
  if (!isGitRepo()) die('not a git repository; run `git init` first (baseRevision requires git)');
  fs.mkdirSync(ORCH, { recursive: true });
  fs.mkdirSync(PATCH_DIR, { recursive: true });
  fs.mkdirSync(WT_DIR, { recursive: true });
  if (!fs.existsSync(STATE_FILE)) {
    saveState({ version: 1, seq: 0, intents: {}, queue: [], createdAt: new Date().toISOString() });
  }
  // keep orchestration artifacts out of version control without touching .gitignore
  const exclude = git(['rev-parse', '--git-path', 'info/exclude'], { allowFail: true });
  if (exclude) {
    const excludePath = path.isAbsolute(exclude) ? exclude : path.join(ROOT, exclude);
    try {
      fs.mkdirSync(path.dirname(excludePath), { recursive: true });
      const cur = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
      if (!cur.split(/\r?\n/).includes('.orch/')) {
        fs.appendFileSync(excludePath, (cur.endsWith('\n') || !cur ? '' : '\n') + '.orch/\n');
      }
    } catch {
      /* non-fatal */
    }
  }
  out({ ok: true, initialized: true, gitRoot: git(['rev-parse', '--show-toplevel']), stateDir: rel(ORCH) });
}

function cmdClaim(a) {
  const task = a.task;
  if (!task || task === true) die('--task is required');
  const agent = a.agent && a.agent !== true ? String(a.agent) : 'unknown';
  const paths = listArg(a.paths);
  const resources = listArg(a.resources);
  const readonly = a.readonly === true;
  const leaseMs = a.lease && a.lease !== true ? parseDuration(a.lease) : 30 * 60_000;

  return withLock(() => {
    const s = loadState();
    expireIntents(s);

    const existing = s.intents[task];
    if (existing && existing.status === 'active') die(`task ${task} is already claimed by ${existing.agentId}`);

    const conflicts = [];
    for (const [tid, it] of Object.entries(s.intents)) {
      if (it.status !== 'active') continue;
      for (const p of paths) {
        for (const q of it.paths) {
          if (pathsConflict(p, q)) {
            conflicts.push({ type: 'path', task: tid, agent: it.agentId, path: p, overlapsWith: q });
          }
        }
      }
      for (const r of resources) {
        if (it.resources.includes(r)) {
          conflicts.push({ type: 'resource', task: tid, agent: it.agentId, resource: r });
        }
      }
    }

    if (conflicts.length) {
      saveState(s);
      out({ ok: false, conflicts });
      throw new ExitSignal(1);
    }

    const base = git(['rev-parse', 'HEAD']);
    let worktree = null;
    let branch = null;

    if (!readonly) {
      branch = `task/${task}`;
      worktree = path.join(WT_DIR, task);
      if (fs.existsSync(worktree)) git(['worktree', 'remove', '--force', worktree], { allowFail: true });
      git(['branch', '-D', branch], { allowFail: true });
      git(['worktree', 'add', '-b', branch, worktree, base]);
    }

    s.intents[task] = {
      task,
      agentId: agent,
      paths,
      resources,
      baseRevision: base,
      worktree,
      branch,
      readonly,
      createdAt: Date.now(),
      leaseUntil: Date.now() + leaseMs,
      status: 'active',
    };
    saveState(s);

    out({
      ok: true,
      task,
      agentId: agent,
      baseRevision: base,
      worktree: rel(worktree),
      branch,
      expiresAt: new Date(Date.now() + leaseMs).toISOString(),
      hint: readonly
        ? 'read-only claim: no worktree, sub-agent must not write files'
        : `sub-agent must work inside ${rel(worktree)} only, then run: submit --task ${task}`,
    });
  });
}

function cmdSubmit(a) {
  const task = a.task;
  if (!task || task === true) die('--task is required');
  const message = a.message && a.message !== true ? String(a.message) : `task ${task}`;

  return withLock(() => {
    const s = loadState();
    const it = s.intents[task];
    if (!it) die(`no intent named ${task}`);
    if (it.readonly) die(`task ${task} is read-only, nothing to submit`);
    if (!it.worktree || !fs.existsSync(it.worktree)) die(`worktree missing for ${task}; run claim again`);

    git(['add', '-A'], { cwd: it.worktree });
    const dirty = !gitQuiet(['diff', '--cached', '--quiet'], it.worktree);
    if (dirty) git(['commit', '-m', message], { cwd: it.worktree });

    const patch = execFileSync('git', ['diff', '--binary', `${it.baseRevision}..${it.branch}`], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 512 * 1024 * 1024,
    });

    if (!patch.trim()) die(`no changes to submit for ${task}`);

    fs.mkdirSync(PATCH_DIR, { recursive: true });
    const id = `p${String(s.seq++).padStart(3, '0')}`;
    const pf = path.join(PATCH_DIR, `${id}-${task}.patch`);
    fs.writeFileSync(pf, patch);

    s.queue.push({
      id,
      task,
      agentId: it.agentId,
      baseRevision: it.baseRevision,
      branch: it.branch,
      patchFile: rel(pf),
      paths: it.paths,
      submittedAt: Date.now(),
      status: 'pending',
    });
    it.status = 'submitted';
    it.submittedAt = Date.now();
    saveState(s);

    out({ ok: true, id, task, patchFile: rel(pf), bytes: patch.length, queuedAhead: s.queue.filter((q) => q.status === 'pending').length - 1 });
  });
}

function patchFiles(patchText) {
  const files = [];
  for (const line of patchText.split('\n')) {
    const m = line.match(/^diff --git a\/(.+?) b\/(.+?)\s*$/);
    if (m && !files.includes(m[2])) files.push(m[2].replace(/^"|"$/g, ''));
  }
  return files;
}

function snapshotFiles(files) {
  const snap = [];
  for (const f of files) {
    const p = path.join(ROOT, f);
    snap.push([f, fs.existsSync(p) ? fs.readFileSync(p) : null]);
  }
  return snap;
}

function restoreFiles(snap) {
  for (const [f, buf] of snap) {
    const p = path.join(ROOT, f);
    try {
      if (buf === null) {
        if (fs.existsSync(p)) fs.rmSync(p, { force: true });
      } else {
        fs.writeFileSync(p, buf);
      }
    } catch {
      /* best effort */
    }
  }
  // drop unmerged index entries left behind by a failed 3-way apply
  git(['reset', '-q', '--', ...snap.map((s) => s[0])], { allowFail: true });
}

function applyPatch(patchFile) {
  const patchText = fs.readFileSync(patchFile, 'utf8');
  const snap = snapshotFiles(patchFiles(patchText));

  // 1. fast path: applies cleanly against the current tree
  if (gitQuiet(['apply', '--check', '--binary', patchFile])) {
    if (gitQuiet(['apply', '--binary', patchFile])) return { ok: true, mode: 'direct' };
    restoreFiles(snap);
    return { ok: false, mode: 'direct', error: 'apply failed after passing --check' };
  }
  // 2. three-way merge against the recorded base blobs
  if (gitQuiet(['apply', '--check', '--3way', '--binary', patchFile])) {
    if (gitQuiet(['apply', '--3way', '--binary', patchFile])) return { ok: true, mode: '3way' };
    restoreFiles(snap);
  }
  // 3. report the conflict without leaving the working tree dirty
  let detail = '';
  try {
    execFileSync('git', ['apply', '--check', '--3way', '--binary', patchFile], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    detail = ((e.stderr || '') + (e.stdout || '')).toString().trim();
  }
  restoreFiles(snap);
  return {
    ok: false,
    mode: 'conflict',
    files: snap.map((s) => s[0]),
    error: detail.split('\n').slice(0, 15).join('\n') || 'three-way merge produced conflicts',
  };
}

function cmdMerge(a) {
  return withLock(() => {
    const s = loadState();
    const pending = s.queue.filter((q) => q.status === 'pending');
    let targets;
    if (a.id && a.id !== true) targets = pending.filter((q) => q.id === String(a.id));
    else if (a.all === true) targets = pending;
    else targets = pending.slice(0, 1);

    if (!targets.length) {
      out({ ok: true, merged: [], conflicts: [], note: 'queue empty' });
      return;
    }

    const merged = [];
    const conflicts = [];
    for (const q of targets) {
      const pf = path.join(ROOT, q.patchFile);
      if (!fs.existsSync(pf)) {
        q.status = 'conflict';
        q.conflictReason = 'patch file missing';
        conflicts.push({ id: q.id, task: q.task, reason: 'patch file missing' });
        continue;
      }
      const r = applyPatch(pf);
      if (r.ok) {
        q.status = 'merged';
        q.mergedAt = Date.now();
        q.mergeMode = r.mode;
        if (s.intents[q.task]) s.intents[q.task].status = 'merged';
        merged.push({ id: q.id, task: q.task, mode: r.mode });
      } else {
        q.status = 'conflict';
        q.conflictReason = r.error;
        conflicts.push({ id: q.id, task: q.task, mode: r.mode, files: r.files, reason: r.error });
      }
    }

    // release worktrees of merged tasks
    for (const m of merged) {
      const it = s.intents[m.task];
      if (it && it.worktree && fs.existsSync(it.worktree)) {
        git(['worktree', 'remove', '--force', it.worktree], { allowFail: true });
      }
      if (it && it.branch) git(['branch', '-D', it.branch], { allowFail: true });
    }

    saveState(s);
    out({ ok: conflicts.length === 0, merged, conflicts, remaining: s.queue.filter((q) => q.status === 'pending').length });
    if (conflicts.length) process.exitCode = 2;
  });
}

function cmdRelease(a) {
  const task = a.task;
  if (!task || task === true) die('--task is required');
  const keep = a.keep === true;

  return withLock(() => {
    const s = loadState();
    const it = s.intents[task];
    if (!it) die(`no intent named ${task}`);

    if (!keep && it.worktree && fs.existsSync(it.worktree)) {
      git(['worktree', 'remove', '--force', it.worktree], { allowFail: true });
    }
    if (!keep && it.branch) git(['branch', '-D', it.branch], { allowFail: true });
    it.status = 'released';
    it.releasedAt = Date.now();
    saveState(s);
    out({ ok: true, task, released: true, kept: keep });
  });
}

function cmdStatus() {
  const s = loadState();
  expireIntents(s);
  const now = Date.now();
  const intents = Object.values(s.intents)
    .filter((i) => i.status !== 'released')
    .map((i) => ({
      task: i.task,
      agent: i.agentId,
      status: i.status,
      paths: i.paths,
      resources: i.resources,
      base: i.baseRevision.slice(0, 8),
      readonly: !!i.readonly,
      leaseLeftSec: i.status === 'active' ? Math.max(0, Math.round((i.leaseUntil - now) / 1000)) : 0,
    }));
  const queue = s.queue.map((q) => ({ id: q.id, task: q.task, status: q.status, patch: q.patchFile }));
  out({
    ok: true,
    count: { active: intents.filter((i) => i.status === 'active').length, pending: queue.filter((q) => q.status === 'pending').length },
    intents,
    queue,
  });
}

function cmdGc() {
  return withLock(() => {
    const s = loadState();
    expireIntents(s);
    const removed = [];
    for (const it of Object.values(s.intents)) {
      if (it.status === 'expired' || it.status === 'released' || it.status === 'conflict') {
        if (it.worktree && fs.existsSync(it.worktree)) {
          git(['worktree', 'remove', '--force', it.worktree], { allowFail: true });
          removed.push({ task: it.task, worktree: rel(it.worktree) });
        }
        if (it.branch) git(['branch', '-D', it.branch], { allowFail: true });
      }
    }
    git(['worktree', 'prune'], { allowFail: true });

    // drop patch files of merged entries older than 24h
    const cutoff = Date.now() - 24 * 3600_000;
    for (const q of s.queue) {
      if (q.status === 'merged' && q.mergedAt && q.mergedAt < cutoff) {
        const pf = path.join(ROOT, q.patchFile);
        if (fs.existsSync(pf)) {
          fs.rmSync(pf, { force: true });
          q.patchFile = null;
          q.patchPurged = true;
        }
      }
    }
    saveState(s);
    out({ ok: true, cleanedWorktrees: removed, pruned: true });
  });
}

function cmdHelp() {
  out({
    ok: true,
    usage: [
      'init',
      'claim --task <id> --agent <name> [--paths a,b] [--resources lockfile,port:3000] [--lease 30m] [--readonly]',
      'submit --task <id> [--message "msg"]',
      'merge [--id p001 | --all]',
      'status',
      'release --task <id> [--keep]',
      'gc',
    ],
  });
}

// ---------------------------------------------------------------- dispatch

const argv = process.argv.slice(2);
const cmd = argv[0];
const args = parseArgs(argv.slice(1));

const COMMANDS = {
  init: cmdInit,
  claim: () => cmdClaim(args),
  submit: () => cmdSubmit(args),
  merge: () => cmdMerge(args),
  status: cmdStatus,
  release: () => cmdRelease(args),
  gc: cmdGc,
};

try {
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') cmdHelp();
  else if (!COMMANDS[cmd]) die(`unknown command: ${cmd} (try: help)`);
  else COMMANDS[cmd]();
} catch (e) {
  if (e instanceof ExitSignal) {
    process.exitCode = e.code;
  } else {
    out({ ok: false, error: e && e.message ? e.message : String(e) });
    process.exitCode = 1;
  }
}
