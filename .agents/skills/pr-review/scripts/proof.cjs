'use strict';

// Only the trusted caller supplies argv. Reviewers supply JSON data on stdin.
// A disposable checkout isolates ordinary writes, not arbitrary hostile programs.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { isUtf8 } = require('node:buffer');

const LIMIT = 600000;
const {level}=require('./severity.cjs');
const levels = new Map([['none', null], ...['wrong_result','data_loss','unavailable'].map(k=>[k,level(k)])]);
const text = s => typeof s === 'string' && s.trim().length > 0;
function ensure(ok, reason) { if (!ok) throw new Error(reason); }
function remaining(deadline, limit = LIMIT) {
  ensure(Number.isSafeInteger(limit) && limit > 0, 'invalid_timeout');
  const ms = Math.min(LIMIT, limit, deadline - Date.now());
  ensure(Number.isSafeInteger(ms) && ms > 0, 'deadline_exceeded');
  return ms;
}

function temporary(fn) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'pr-proof-'));
  const stat = fs.lstatSync(dir);
  try { return fn(dir); } finally {
    const now = fs.lstatSync(dir);
    ensure(path.dirname(dir) === parent && now.isDirectory() && now.ino === stat.ino &&
      now.dev === stat.dev && fs.realpathSync.native(dir) === dir, 'unsafe_cleanup');
    fs.rmSync(dir, { recursive: true, maxRetries: 3 });
  }
}

function environment(tmp) {
  const env = { HOME: tmp, USERPROFILE: tmp, TMP: tmp, TEMP: tmp, TMPDIR: tmp,
    PYTHONUTF8: '1', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' };
  for (const key of ['PATH','SystemRoot','WINDIR','LANG','LC_ALL','PATHEXT','ComSpec']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

// Resolve on the host PATH before spawning. Windows can otherwise pick up a
// same-named executable from the candidate directory ahead of the trusted one.
function executable(name) {
  if (path.isAbsolute(name)) return name;
  ensure(text(name) && !/[\\/:]/.test(name), 'invalid_program');
  if (process.platform === 'win32' && !/\.exe$/i.test(name)) name += '.exe';
  for (const dir of process.env.PATH.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, name);
    if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
  }
  throw new Error('program_not_found: ' + name);
}

function entry(row) {
  const m = /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64}) +(\d+)\t(.+)$/.exec(row);
  ensure(m && Number.isSafeInteger(Number(m[3])), 'unsupported_tree_entry');
  const name = m[4];
  ensure(!/[\\:*?"<>|\x00-\x1f]/.test(name) && name.split('/').every(p => p &&
    !/[ .]$/.test(p) && !/^(?:\.git|git~\d+)$/i.test(p) &&
    !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(p)), 'unsafe_tree_path');
  return { mode: parseInt(m[1], 8) & 0o777, oid: m[2], size: Number(m[3]), name };
}

// Raw Git blobs preserve binary bytes, executable bits and files marked
// export-ignore. Spool one batch to disk to avoid a repo-sized JS buffer.
function materialize(root, gitTree, dest, deadline = Date.now() + LIMIT) {
  ensure(typeof gitTree === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(gitTree), 'invalid_tree');
  remaining(deadline);
  if (!fs.existsSync(dest)) fs.mkdirSync(dest, { mode: 0o700 });
  ensure(fs.lstatSync(dest).isDirectory() && !fs.readdirSync(dest).length, 'need_empty_directory');
  dest = fs.realpathSync.native(dest);
  return temporary(tmp => {
    const git = executable('git');
    function run(args, opts) {
      const result = spawnSync(git, ['--no-replace-objects', '-c', 'core.fsmonitor=false', '-C', root, ...args],
        { windowsHide: true, cwd: tmp, env: environment(tmp), timeout: remaining(deadline),
          killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, ...opts });
      if (result.error) throw result.error;
      ensure(result.status === 0, 'git_' + args[0] + '_failed: ' + result.stderr);
      return result.stdout;
    }
    const listing = run(['ls-tree', '-rlz', '--full-tree', gitTree]);
    ensure(isUtf8(listing), 'non_utf8_path');
    const entries = listing.toString().split('\0').filter(Boolean).map(entry);
    if (!entries.length) return;
    const fd = fs.openSync(path.join(tmp, 'objects'), 'wx+');
    try {
      run(['cat-file', '--batch'], { input: entries.map(e => e.oid + '\n').join(''), stdio: ['pipe', fd, 'pipe'] });
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      let offset = 0;
      function read(n) {
        let count = 0;
        while (count < n) {
          const bytes = fs.readSync(fd, buffer, count, n - count, offset + count);
          ensure(bytes, 'incomplete_blob');
          count += bytes;
        }
        offset += n;
        return buffer.subarray(0, n);
      }
      const dirs = new Set([dest]);
      for (const { oid, size, mode, name } of entries) {
        remaining(deadline);
        const header = oid + ' blob ' + size + '\n';
        ensure(read(header.length).toString() === header, 'unexpected_blob');
        const hash = createHash(oid.length === 64 ? 'sha256' : 'sha1').update('blob ' + size + '\0');
        const out = path.join(dest, name);
        const dir = path.dirname(out);
        if (!dirs.has(dir)) {
          fs.mkdirSync(dir, { recursive: true });
          ensure(fs.realpathSync.native(dir) === dir, 'unexpected_directory');
          dirs.add(dir);
        }
        const target = fs.openSync(out, 'wx', mode);
        try {
          for (let left = size; left > 0;) {
            remaining(deadline);
            const chunk = read(Math.min(left, buffer.length));
            hash.update(chunk);
            fs.writeFileSync(target, chunk);
            left -= chunk.length;
          }
        } finally { fs.closeSync(target); }
        ensure(read(1)[0] === 10 && hash.digest('hex') === oid, 'blob_mismatch');
      }
      ensure(offset === fs.fstatSync(fd).size, 'extra_blob_data');
    } finally { fs.closeSync(fd); }
  });
}

function execute(root, tree, argv, input, timeout, deadline) {
  const start = Date.now();
  const row = { argv, ok: false, exit: null, stdout: '', stderr: '' };
  try {
    ensure(Array.isArray(argv) && text(argv[0]) && argv.every(a => typeof a === 'string' && !a.includes('\0')),
      'invalid_argv');
    const program = executable(argv[0]);
    remaining(deadline, timeout);
    temporary(tmp => {
      const cwd = path.join(tmp, 'repo');
      materialize(root, tree, cwd, deadline);
      const proc = spawnSync(program, argv.slice(1), { input, cwd, env: environment(tmp),
        shell: false, windowsHide: true, timeout: remaining(deadline, timeout),
        killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 });
      Object.assign(row, { exit: proc.status, stdout: proc.stdout?.toString() || '',
        stderr: proc.stderr?.toString() || '' });
      if (proc.error) throw proc.error;
      ensure(proc.status === 0, proc.signal || 'exit_' + proc.status);
      if (input) ensure(isUtf8(proc.stdout), 'invalid_utf8_output');
    });
    remaining(deadline);
    row.ok = true;
  } catch (error) { row.reason = error.code || error.message; }
  row.ms = Date.now() - start;
  return row;
}

function checks(root, tree, config, deadline = Date.now() + LIMIT) {
  if (!Array.isArray(config?.checks) || !config.checks.length) return { ok: false, rows: [], reason: 'missing_checks' };
  const rows = config.checks.map(argv => execute(root, tree, argv, undefined, config.timeoutMs, deadline));
  return { ok: rows.every(row => row.ok), rows };
}

function prove(root, baseTree, candidateTree, config, issue, deadline = Date.now() + LIMIT) {
  const trace = { status: 'pending', severity: null, attempts: [] };
  try {
    ensure(!issue?.unbound,'unbound_counterexample');
    ensure(Array.isArray(config?.proof) && config.proof.length, 'missing_proof');
    ensure(['regression', 'requirement'].includes(issue?.kind) && text(issue.target) && Array.isArray(issue.args),
      'invalid_probe');
    const input = JSON.stringify({ target: issue.target, args: issue.args }) + '\n';
    ensure(Buffer.byteLength(input) <= 65536, 'probe_too_large');
    for (let pass = 1; pass <= 2; ++pass) {
      for (const [side, tree] of [['baseline', baseTree], ['candidate', candidateTree]]) {
        const row = execute(root, tree, config.proof, input, config.timeoutMs, deadline);
        const { stdout, ...metadata } = row;
        const attempt = { pass, side, tree, ...metadata };
        trace.attempts.push(attempt);
        ensure(row.ok, row.reason);
        let obs;
        try { obs = JSON.parse(stdout); } catch { throw new Error('invalid_proof_output'); }
        ensure(obs && Object.hasOwn(obs, 'value') && Object.hasOwn(obs, 'expected') &&
          levels.has(obs.impact) && text(obs.evidence), 'incomplete_observation');
        ensure(obs.startup!=='blocked'||obs.impact==='unavailable','inconsistent_startup_impact');
        attempt.observation = obs;
        ensure(obs.control === true, 'control_failed');
        if (pass === 1) trace[side] = obs;
        else ensure(same(trace[side], obs), 'unstable_' + side);
      }
    }
    const { baseline, candidate } = trace;
    ensure(same(baseline.expected, candidate.expected), 'different_expectations');
    const baseOK = same(baseline.value, baseline.expected);
    const candidateOK = same(candidate.value, candidate.expected);
    ensure(!baseOK || baseline.impact === 'none', 'inconsistent_baseline');
    ensure(candidateOK === (candidate.impact === 'none'), 'inconsistent_impact');
    if (issue.kind === 'regression' && !baseOK) {
      trace.preexisting = same(baseline.value, candidate.value) && baseline.impact === candidate.impact;
      trace.reason = trace.preexisting ? 'preexisting' : 'baseline_failed';
    } else if (candidateOK) {
      Object.assign(trace, { status: 'cleared', reason: 'candidate_passed' });
    } else {
      Object.assign(trace, { status: 'confirmed', severity: levels.get(candidate.impact), reason: candidate.impact });
    }
  } catch (error) { trace.reason = error.code || error.message; }
  return trace;
}

// Optional trusted operation selector. No candidate process is executed and
// reviewers never supply argv. A missing binding cannot borrow another test.
function route(config,issue,deadline){
  if(!config.routeProof)return issue;
  const {target,args,kind,location,evidence}=issue;
  const input=JSON.stringify({target,args,kind,location,evidence});
  ensure(Buffer.byteLength(input)<=65536,'route_too_large');
  const result=temporary(tmp=>spawnSync(config.proof[0],[...config.proof.slice(1),'--route'],
    {input,env:environment(tmp),cwd:tmp,windowsHide:true,maxBuffer:16384,
     timeout:remaining(deadline,Math.min(10000,config.timeoutMs))}));
  ensure(result.status===0&&isUtf8(result.stdout),'route_failed');
  const key=JSON.parse(result.stdout);
  if(key===null)return {...issue,unbound:true};
  ensure(text(key.target)&&Array.isArray(key.args),'invalid_route');
  return {...issue,target:key.target,args:key.args};
}
module.exports = { materialize, checks, prove, route };
