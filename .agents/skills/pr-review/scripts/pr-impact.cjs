'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { planReview } = require('./review-policy.cjs');
const posix = path.posix;

// Static inspection only. Never import project modules or copy commands out of manifests.
function source(root, name) {
  const file = path.resolve(root, name);
  if (path.relative(root, file).startsWith('..')) return;
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 1024 * 1024 || fs.realpathSync.native(file) !== file) return;
  const text = fs.readFileSync(file, 'utf8');
  if (!text.includes('\0')) return text.replace(/^\uFEFF/, '');
}

function detectTests(root) {
  root = fs.realpathSync.native(root);
  const found = new Map();
  function suggest(framework, command, evidence) {
    if (!found.has(framework)) found.set(framework, { framework, command, evidence });
  }
  const pkg = 'package.json';
  let manifest;
  try { manifest = JSON.parse(source(root, pkg) ?? '{}'); } catch { /* invalid metadata */ }
  const test = manifest?.scripts?.test;
  const node = name => suggest('node:test', ['node', '--test'], name);
  const pytest = name => suggest('pytest', ['python', '-m', 'pytest'], name);
  if (typeof test === 'string' && /\bnode\b.*--test\b/.test(test)) node(pkg);
  for (const tool of ['jest', 'vitest', 'mocha']) {
    if (manifest?.devDependencies?.[tool] || manifest?.dependencies?.[tool]
        || (typeof test === 'string' && test.split(/\s+/).includes(tool))) {
      suggest(tool, ['node_modules/.bin/' + tool, ...(tool === 'vitest' ? ['run'] : [])], pkg);
    }
  }
  for (const name of ['pytest.ini', 'pyproject.toml', 'setup.cfg', 'requirements.txt', 'requirements-dev.txt']) {
    const body = source(root, name);
    if (body !== undefined && (name === 'pytest.ini' || /\bpytest\b/i.test(body))) pytest(name);
  }
  for (const dir of ['', 'tests', 'test', '__tests__']) {
    const folder = path.join(root, dir);
    if (!fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const entry of fs.readdirSync(folder).sort()) {
      const name = posix.join(dir, entry);
      if (/^(?:test.*|.*_test)\.py$/.test(entry)) {
        const body = source(root, name);
        if (body && /\b(?:import|from)\s+unittest\b/.test(body)) {
          suggest('unittest', ['python', '-m', 'unittest', 'discover', '-s', dir || '.'], name);
        } else if (body && /\b(?:pytest|def test_)/.test(body)) pytest(name);
      } else if (/\.[cm]?js$/.test(entry) && source(root, name)?.includes('node:test')) node(name);
    }
  }
  return [...found.values()];
}

// Each signal records the trigger and location, never source lines or secret values.
const indicators = {
  security: [/(?:^|[\/_.-])(?:auth|security|jwt|secrets?|credentials|oauth|passwords?|authentication|\.env)(?:$|[\/_.-])/i,
    /\b(?:verify_?token|authenticate|check_?password|jwt\.(?:decode|verify|sign)|verify_?signature|require_?auth|password_?hash|api_?key|access_?token|client_?secret)\b/i],
  permissions: [/(?:^|[\/_.-])(?:permissions?|acl|rbac|authorization|authz)(?:$|[\/_.-])/i,
    /\b(?:chmod|chown|authorize|(?:has|check|require)_?(?:permission|role)s?|is_?admin|allow_?access)\b/i],
  payments: [/(?:^|[\/_.-])(?:payments?|billing|refunds?|stripe|checkout)(?:$|[\/_.-])/i,
    /\b(?:stripe|charge_?card|issue_?refund|(?:capture|process|refund)_?payment)\b/i],
  migration: [/(?:^|\/)(?:migrations?|alembic|flyway)\//i, /\b(?:alter|create|drop)\s+table\b/i],
  data_loss: [null, /\b(?:drop\s+(?:table|database|column|schema)|truncate\s+table|delete\s+from|shutil\.rmtree|delete_?many|delete_?all)\b|\brm\s+-[rf]*r[rf]*\s/i],
  release: [/(?:^|\/)(?:\.github\/workflows\/|\.gitlab-ci\.yml|(?:release|deploy)(?:[./_-]|$))/i,
    /\b(?:npm publish|twine upload|docker push|kubectl apply)\b/i],
  review_rules: [/(?:^|\/)(?:AGENTS\.md|REVIEW\.md|CODEOWNERS|\.agents\/skills\/role-team\/|review-policy\.cjs)/i],
};

function imports(name, body) {
  const targets = new Set(), dir = posix.dirname(name);
  if (name.endsWith('.py')) {
    for (const [, mod, item] of body.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import)\s+([\w.]+)/gm)) {
      const ref = mod || item, dots = ref.match(/^\.+/)?.[0].length || 0;
      const base = dots ? posix.join(dir, '../'.repeat(dots - 1)) : '.';
      const file = posix.join(base, ref.slice(dots).replaceAll('.', '/'));
      targets.add(file);
      if (mod) targets.add(posix.join(file, item));
    }
  } else {
    for (const [, ref] of body.matchAll(/\b(?:from|require|import)\s*\(?\s*['"](\.[^'"\r\n]+)['"]/g)) {
      targets.add(posix.join(dir, ref));
    }
  }
  return targets;
}

function dependencies(root, index, changed, deleted, warnings) {
  const tracked = index.split('\0').filter(r => r.startsWith('100')).map(r => r.slice(r.indexOf('\t') + 1));
  const suffix = /\.(?:py|[cm]?[jt]sx?)$/;
  const files = [...new Set([...changed, ...tracked])].filter(f => suffix.test(f) && !f.startsWith('role-team-output/'));
  const python = new Map(), js = new Map(), reverse = new Map(), missing = new Set(deleted);
  const registry = file => file.endsWith('.py') ? python : js;
  for (const file of files) {
    const modules = registry(file);
    const stem = file.replace(suffix, '');
    modules.set(stem, file);
    modules.set(file, file);
    if (/(?:^|\/)(?:index|__init__)$/.test(stem)) modules.set(posix.dirname(file), file);
  }
  for (const caller of files) {
    if (missing.has(caller)) continue;
    const body = source(root, caller);
    if (body === undefined) { warnings.push('unscanned: ' + caller); continue; }
    for (const ref of imports(caller, body)) {
      const modules = registry(caller);
      const target = modules.get(ref) ?? (modules === python ? python.get('src/' + ref)
        : js.get(ref.replace(/\.js$/, '.ts')));
      if (!target || target === caller) continue;
      if (!reverse.has(target)) reverse.set(target, new Set());
      reverse.get(target).add(caller);
    }
  }
  const affected = new Set(changed), callers = [];
  // Set iteration also visits newly reached modules, once per target even in cycles.
  for (const target of affected) {
    for (const caller of reverse.get(target) ?? []) {
      callers.push({ caller, target });
      affected.add(caller);
    }
  }
  return { callers, affected_files: [...affected].sort(), outside_diff: [...affected].slice(changed.length).sort() };
}

function specialist(checks, before, after, added) {
  const lane = after.reviewers[1];
  if (!lane) return checks;
  const old = before.reviewers[1];
  const items = checks.map(c => old && old !== lane && c.lane === old ? { ...c, lane } : c);
  if (!added.length && lane === old && items.some(c => c.lane === lane)) return items;
  let id = 'auto-' + lane;
  while (items.some(c => c.id === id)) id += '-1';
  const security = lane === 'security';
  items.push({ id, lane, inputs: [],
    method: '沿调用链复核' + (added.join('、') || '接口兼容性') +
      (security ? '，对照无权限与合法请求并追踪敏感数据流向。' : '，重放边界输入与失败回退。'),
    pass_condition: (security ? '越权请求被拒，合法访问正常且无敏感信息泄露。' : '') +
      '既有调用方行为符合契约，无意外数据丢失，回退路径和不可逆影响已核实。' });
  return items;
}

// A target can change even if the destructive call itself is outside the diff hunk.
const destructive = /(?:^|[\s;&|('"])(?:sudo\s+)?rm\s+(?:-[A-Za-z]+\s+)*\S|(?:\b(?:rmtree|unlink(?:Sync)?|removeAll|RemoveAll|rmSync|rmdirSync|rmdir|copy2|copyfile|copyFileSync|replaceFile|renameSync)|\b(?:fs(?:\.promises)?\.rm|os\.(?:replace|remove)))\s*\(|\bRemove-Item\b/;
function preservation(root, changed, deleted) {
  const removed = new Set(deleted);
  return changed.filter(file => {
    if (removed.has(file) || !/\.(?:[cm]?[jt]sx?|py|sh|bash|ps1|go|rb)$/i.test(file)) return false;
    const text = source(root, file);
    return text !== undefined && text.split(/\r?\n/).some(line =>
      !/^\s*(?:#|\/\/)/.test(line) && destructive.test(line));
  });
}

function requirePreservation(items, policy, files) {
  if (!files.length) return items;
  const checks = items.slice();
  for (const lane of policy.reviewers) {
    let id = 'preserve-' + lane;
    while (checks.some(item => item.id === id)) id += '-1';
    checks.push({ id, lane, inputs: [], preservation: files,
      method: '对每个候选文件追到最终目标。用两份独立结果交叉核对操作前后与归属，核实异常退出及并发时谁可清理或替换。',
      pass_condition: '每个文件在 checks 条目中提供 preservation 数组，逐项包含 file、before、after、authority、state=preserved 或 authorized。确无相关路径提供 file、state=not_applicable、reason。未知填 unverified，禁止以名称或存在性推定有权覆盖。' });
  }
  return checks;
}

function assess(root, config, changed, scope, patch, index, history) {
  const policy = config.code_review, before = planReview(policy);
  const signals = [], warnings = [], impacts = new Set();
  function scan(file, text, trigger) {
    for (const [impact, pair] of Object.entries(indicators)) {
      if (!pair[text === null ? 0 : 1]?.test(text ?? file)) continue;
      impacts.add(impact);
      signals.push({ file, trigger, impact });
    }
  }
  for (const file of changed) scan(file, null, 'path');
  for (const diff of patch.split(/^diff --git /m)) {
    const start = diff.search(/^@@ /m);
    if (start < 0) {
      if (/^GIT binary patch$/m.test(diff)) warnings.push('Binary delta requires manual inspection.');
      continue;
    }
    const file = diff.slice(0, start).match(/^(?:--- a|[+]{3} b)\/([^\t\n]+)/m)?.[1];
    const delta = diff.slice(start).match(/^[+-].*$/gm);
    if (delta) scan(file ?? '(diff)', delta.join('\n'), 'diff');
  }
  for (const file of scope.untracked) {
    const body = source(root, file);
    if (body !== undefined) scan(file, body, 'untracked');
    else warnings.push('unscanned: ' + file);
  }
  const targets = preservation(root, changed, scope.deleted);
  if (targets.length) impacts.add('data_loss');
  for (const file of targets) signals.push({file, trigger:'preservation', impact:'data_loss'});
  const deps = dependencies(root, index, changed, scope.deleted, warnings);
  for (const caller of deps.outside_diff) scan(caller, null, 'caller');
  const floor = { impacts: [...impacts].sort(), rollback: impacts.has('data_loss') ? 'hard' : 'easy',
    scope: deps.callers.length ? 'shared' : warnings.length ? 'unknown' : 'isolated' };
  const added = floor.impacts.filter(k => !policy.impacts.includes(k));
  const code_review = { ...policy, impacts: [...policy.impacts, ...added] };
  if (policy.scope === 'isolated') code_review.scope = floor.scope;
  if (floor.rollback === 'hard') code_review.rollback = 'hard';
  if (history.deep === true) code_review.deep = true;
  const after = planReview(code_review);
  if (deps.outside_diff.length) warnings.push('Review callers outside the changed files before incremental sign-off.');
  const analysis = { risk_floor: planReview(floor).risk, effective_risk: after.risk, signals, ...deps,
    warnings: [...new Set(warnings)], suggested_tests: detectTests(root), history };
  return { analysis, code_review, checks: requirePreservation(specialist(config.checks, before, after, added), after, targets) };
}

module.exports = { assess, detectTests };
