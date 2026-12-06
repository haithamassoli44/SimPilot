'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { run, sha } = require('./util');
const { FEATURES, isNeutral } = require('./features');

const ANALYZER_VERSION = 1;
const SKIP_DIRS = new Set(['node_modules', 'Pods', '.git', 'build', 'Build', 'DerivedData', 'android', '.gradle', '.expo',
  'dist', '.next', 'vendor', 'Carthage', '.build', '.swiftpm', '.idea', '.vscode', 'coverage', '.turbo', '.cache', 'web-build']);
const CODE_EXT = new Set(['.swift', '.m', '.mm', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.kt']);
const MAX_FILES = 40000, MAX_BYTES = 1.5 * 1024 * 1024, MAX_EVIDENCE = 5;

function projectId(root) {
  const real = fs.realpathSync(root);
  return `${path.basename(real).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-${sha(real, 6)}`;
}

function walk(root) {
  const files = []; const stack = [root];
  while (stack.length && files.length < MAX_FILES) {
    const dir = stack.pop(); let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.name.endsWith('.xcassets') && !e.name.endsWith('.lproj')) stack.push(p); }
      else if (e.isFile()) files.push(p);
    }
  }
  return files;
}

const isTestPath = rel => /(^|\/)(\.maestro|maestro|e2e|__tests__|[^/]*UITests|[^/]*Tests|Tests)(\/|$)|\.(test|spec)\.[jt]sx?$/.test(rel);
const isKotlinIos = rel => /(iosMain|appleMain|iosArm64Main|iosSimulatorArm64Main)\//.test(rel);

function plistJSON(p) {
  const r = run('plutil', ['-convert', 'json', '-o', '-', p], { timeout: 10000 });
  try { return JSON.parse(r.stdout); } catch { return null; }
}

function flatten(o, out = []) {
  if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { out.push(k); flatten(v, out); }
  else if (o !== null && o !== undefined) out.push(String(o));
  return out;
}

function readText(p) {
  try { const st = fs.statSync(p); if (st.size > MAX_BYTES) return null; return fs.readFileSync(p, 'utf8'); } catch { return null; }
}

/** Which dependency names ship native iOS code. null => unknown (node_modules missing). */
function nativeDeps(root, deps) {
  const nm = path.join(root, 'node_modules');
  if (!fs.existsSync(nm)) return null;
  const out = [];
  for (const d of deps) {
    const dir = path.join(nm, d);
    if (!fs.existsSync(dir)) continue;
    let native = fs.existsSync(path.join(dir, 'ios'));
    if (!native) { try { native = fs.readdirSync(dir).some(f => f.endsWith('.podspec')); } catch {} }
    if (!native) { const emc = path.join(dir, 'expo-module.config.json'); if (fs.existsSync(emc)) native = /"ios"|"apple"/.test(readText(emc) || ''); }
    if (native) out.push(d);
  }
  return out;
}

function analyze(rootArg) {
  const root = fs.realpathSync(rootArg);
  const files = walk(root);
  const rel = p => path.relative(root, p);
  const ev = {}; // feature -> {conf, count, evidence[]}
  const hit = (fid, rule, file, match) => {
    const e = ev[fid] || (ev[fid] = { conf: 'medium', count: 0, evidence: [] });
    if (rule.conf === 'high') e.conf = 'high';
    e.count++;
    if (e.evidence.length < MAX_EVIDENCE) e.evidence.push({ kind: rule.in, file, match: String(match).slice(0, 80) });
  };
  const apply = (kinds, text, file) => {
    if (!text) return;
    for (const [fid, f] of Object.entries(FEATURES)) for (const rule of f.detect) {
      if (!kinds.includes(rule.in)) continue;
      const m = rule.re.exec(text); if (m) hit(fid, rule, file, m[0]);
    }
  };

  const reasons = [];
  const types = new Set();
  let deps = [];
  const inputs = [];
  const pkgPath = path.join(root, 'package.json');
  const pkg = fs.existsSync(pkgPath) ? JSON.parse(readText(pkgPath) || '{}') : null;
  if (pkg) {
    deps = Object.keys(pkg.dependencies || {});
    if (deps.includes('expo')) types.add('expo'); else if (deps.includes('react-native')) types.add('react-native');
  }
  let iosSources = 0, testFiles = 0, scanned = 0;
  for (const p of files) {
    const r = rel(p), base = path.basename(p), ext = path.extname(p);
    let kinds = null, text = null;
    if (base.endsWith('.entitlements')) {
      const j = plistJSON(p); if (j) { apply(['ent'], Object.keys(j).join('\n') + '\n' + flatten(j).join('\n'), r); }
      inputs.push(r); continue;
    }
    if (base === 'Info.plist' || base.endsWith('-Info.plist')) {
      const j = plistJSON(p); if (j) apply(['plist'], flatten(j).join('\n'), r); inputs.push(r); continue;
    }
    if (/^app\.(json|config\.(ts|js|mjs|json))$/.test(base) && path.dirname(p) === root) {
      text = readText(p); apply(['expo', 'plist', 'ent', 'dep'], text, r);
      // plugin names in the Expo config count as dependencies
      for (const m of (text || '').matchAll(/["'](@?[a-z0-9][\w./-]*)["']/g)) apply(['dep'], m[1], r);
      inputs.push(r); continue;
    }
    if (base.endsWith('.xcodeproj') || base === 'project.pbxproj') { types.add('xcode'); inputs.push(r); continue; }
    if (base === 'Package.swift' && path.dirname(p) === root) {
      types.add('spm'); text = readText(p) || '';
      if (!/\.iOS\(/.test(text)) reasons.push('Package.swift declares no .iOS platform');
      inputs.push(r); continue;
    }
    if (ext === '.storekit') { apply(['file'], base, r); continue; }
    if (/\.ya?ml$/.test(base) && /(^|\/)(\.maestro|maestro|e2e)\//.test(r)) { text = readText(p); apply(['test'], text, r); testFiles++; inputs.push(r); continue; }
    if (!CODE_EXT.has(ext)) continue;
    if (ext === '.kt' && !isKotlinIos(r)) continue;
    text = readText(p); if (text === null) continue;
    scanned++;
    const test = isTestPath(r);
    if (test) testFiles++;
    if (['.swift', '.m', '.mm'].includes(ext) || ext === '.kt') iosSources++;
    kinds = test ? ['code', 'test'] : ['code'];
    apply(kinds, text, r);
    inputs.push(r);
  }
  if (files.some(p => p.includes('.xcodeproj'))) types.add('xcode');
  if (files.some(p => /iosApp\//.test(p)) && files.some(p => p.endsWith('.gradle.kts'))) types.add('kmp');
  for (const d of deps) apply(['dep'], d, 'package.json');

  // native module classification (RN / Expo)
  let unclassified = [];
  if (types.has('expo') || types.has('react-native')) {
    const featureDep = d => Object.values(FEATURES).some(f => f.detect.some(r => r.in === 'dep' && r.re.test(d)));
    const nat = nativeDeps(root, deps);
    if (nat === null) {
      unclassified = deps.filter(d => /^(react-native-|expo-|@react-native|@expo)/.test(d) && !featureDep(d) && !isNeutral(d));
      if (unclassified.length) reasons.push('node_modules missing: native status of some dependencies unknown');
    } else {
      unclassified = nat.filter(d => !featureDep(d) && !isNeutral(d));
    }
    if (unclassified.length) reasons.push(`unclassified native modules: ${unclassified.join(', ')}`);
  }
  const iosApp = types.has('expo') || types.has('react-native') || types.has('xcode') || types.has('kmp') || (types.has('spm') && !reasons.some(r => r.includes('no .iOS')));
  if (!iosApp) reasons.push('no iOS app target detected');
  if (scanned === 0) reasons.push('no source files scanned');

  const st = inputs.map(r => { try { const s = fs.statSync(path.join(root, r)); return `${r}:${s.size}:${s.mtimeMs | 0}`; } catch { return r; } }).sort();
  return {
    analyzerVersion: ANALYZER_VERSION, projectId: projectId(root), root, name: path.basename(root),
    types: [...types].sort(), iosApp, analyzedAt: new Date().toISOString(),
    inputsHash: sha(st.join('\n'), 16), stats: { files: files.length, scanned, iosSources, testFiles },
    features: Object.fromEntries(Object.entries(ev).sort()),
    unclassifiedNative: unclassified,
    uncertain: reasons.length > 0, uncertainReasons: reasons,
  };
}

/** Cheap staleness check without a full scan: compare inputsHash by re-running analyze is the robust path. */
module.exports = { analyze, projectId, ANALYZER_VERSION };
