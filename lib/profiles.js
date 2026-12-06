'use strict';
/**
 * Project- and task-specific simslim profiles.
 *
 * Layout (~/.config/simpilot/profiles):
 *   builtin/{minimal,conservative,stock}.json        simslim-format profiles
 *   projects/<projectId>/analysis.json                analyzer output (evidence per feature)
 *   projects/<projectId>/<task>.json                  simslim-format profile (pure: simslim rejects extra fields)
 *   projects/<projectId>/manifest.json                task -> {file, fingerprint, features, doctor, fallback}
 *   overrides/<projectId>.json                        manual overrides (also read: <project>/.simpilot.json)
 */
const fs = require('node:fs');
const path = require('node:path');
const { PROFILES_DIR, CONFIG_DIR, sha, readJSON, writeJSONAtomic, uniqSorted } = require('./util');
const { FEATURES } = require('./features');
const { analyze, projectId, ANALYZER_VERSION } = require('./analyze');
const simslim = require('./simslim');

const TASKS = {
  minimal: { groups: [], desc: 'UI tests that touch no optional system service (honoured even for uncertain projects)' },
  notifications: { groups: ['notifications'], desc: 'push/local notifications, Live Activities, notification deep links' },
  media: { groups: ['media'], desc: 'photo/document pickers, camera, music, speech input' },
  'ai-ml': { groups: ['ai-ml'], desc: 'Foundation Models, speech, NaturalLanguage, CoreML/Vision, App Intents, Spotlight' },
  widgets: { groups: ['widgets'], desc: 'widgets, Live Activities, App Intents' },
  full: { all: true, desc: 'full development: every feature detected in the project' },
  conservative: { builtin: 'conservative', desc: 'fixed shared fallback profile' },
};

const LEGACY_CONSERVATIVE = path.join(CONFIG_DIR, 'simslim-dev-conservative.json');

function builtinDir() { return path.join(PROFILES_DIR, 'builtin'); }
function projectDir(id) { return path.join(PROFILES_DIR, 'projects', id); }

/** Materialise builtin profiles (idempotent). stock = every category excepted = nothing disabled. */
function ensureBuiltins(idx) {
  const dir = builtinDir();
  const conservative = fs.existsSync(LEGACY_CONSERVATIVE) ? readJSON(LEGACY_CONSERVATIVE)
    : { name: 'dev-conservative', except: ['store', 'web', 'photos', 'search', 'pim', 'widgets', 'siri', 'other'], keep: ['com.apple.triald'] };
  const all = [...idx.byId.keys()].sort();
  const b = {
    minimal: { name: 'builtin-minimal', description: 'Every managed service disabled (core daemons only).', except: [], keep: [] },
    conservative: { ...conservative, name: 'builtin-conservative' },
    stock: { name: 'builtin-stock', description: 'Nothing disabled; restores a stock simulator.', except: all, keep: [] },
  };
  for (const [k, p] of Object.entries(b)) {
    const f = path.join(dir, `${k}.json`);
    const cur = readJSON(f, null);
    if (JSON.stringify(cur) !== JSON.stringify(p)) writeJSONAtomic(f, p);
  }
  return Object.fromEntries(Object.keys(b).map(k => [k, path.join(dir, `${k}.json`)]));
}

/** features -> simslim profile body (normalised: keeps inside excepted categories are dropped as redundant). */
function profileFromFeatures(features, idx, extra = {}) {
  const except = new Set(extra.except || []);
  const keep = new Set(extra.keep || []);
  for (const f of features) {
    const def = FEATURES[f]; if (!def) throw new Error(`unknown feature "${f}" (see \`simpilot profile features\`)`);
    for (const c of def.keep.categories || []) except.add(c);
    for (const l of def.keep.labels || []) keep.add(l);
  }
  for (const l of [...keep]) if ((idx.labelCats.get(l) || []).some(c => except.has(c)) || idx.alwaysOn.has(l)) keep.delete(l);
  return { except: uniqSorted(except), keep: uniqSorted(keep) };
}

function mergeBodies(a, b) { return { except: uniqSorted([...(a.except || []), ...(b.except || [])]), keep: uniqSorted([...(a.keep || []), ...(b.keep || [])]) }; }

function fingerprint(disabled) { return sha(disabled.join('\n'), 12); }

/** Doctor ids to run before a lease: every doctor feature whose daemons are all enabled by this profile. */
function doctorIdsFor(disabled, idx) {
  const off = new Set(disabled);
  return [...idx.doctorIds.entries()].filter(([, labels]) => labels.every(l => !off.has(l))).map(([id]) => id).sort();
}

/**
 * Overrides for a project, merged from (lowest to highest precedence):
 *   learned  ~/.config/simpilot/profiles/learned/<id>.json   features runtime validation proved necessary
 *   repo     <project>/.simpilot.json
 *   user     ~/.config/simpilot/profiles/overrides/<id>.json
 * `add` lists are unioned; a `remove` at a higher level beats an `add` from a lower one; scalars: highest wins.
 */
function loadOverrides(id, root) {
  const layers = [
    readJSON(path.join(PROFILES_DIR, 'learned', `${id}.json`), {}),
    root ? readJSON(path.join(root, '.simpilot.json'), {}) : {},
    readJSON(path.join(PROFILES_DIR, 'overrides', `${id}.json`), {}),
  ];
  const mergeLevel = objs => {
    const out = {}; let add = [], remove = [];
    for (const o of objs) {
      for (const [k, v] of Object.entries(o || {})) if (!['add', 'remove', 'tasks', 'evidence', 'updatedAt'].includes(k)) out[k] = v;
      add = add.filter(f => !(o?.remove || []).includes(f)).concat(o?.add || []);
      remove = remove.filter(f => !(o?.add || []).includes(f)).concat(o?.remove || []);
    }
    if (add.length) out.add = uniqSorted(add);
    if (remove.length) out.remove = uniqSorted(remove);
    return out;
  };
  const merged = mergeLevel(layers);
  const taskNames = new Set(layers.flatMap(l => Object.keys(l.tasks || {})));
  if (taskNames.size) merged.tasks = Object.fromEntries([...taskNames].map(t => [t, mergeLevel(layers.map(l => l.tasks?.[t]))]));
  if (layers[0].add?.length) merged.learned = layers[0].add;
  return merged;
}

function applyFeatureOverrides(set, o) {
  for (const f of o.add || []) set.add(f);
  for (const f of o.remove || []) set.delete(f);
  return set;
}

/**
 * Build one task profile for a project analysis. Pure function of (analysis, task, overrides, catalog).
 * Returns { body, features, fallback, reason }.
 */
function buildTask(analysis, task, ov, idx, builtinFiles, extraFeatures = []) {
  const t = TASKS[task]; if (!t) throw new Error(`unknown task "${task}". Tasks: ${Object.keys(TASKS).join(', ')}`);
  const to = ov.tasks?.[task] || {};
  const forced = to.profile || (task === 'full' ? ov.profile : undefined);
  if (forced) {
    const file = builtinFiles[forced] || path.resolve(forced);
    const body = readJSON(file);
    return { body: { except: body.except || [], keep: body.keep || [] }, features: [], fallback: false, reason: `manual override: profile ${forced}` };
  }
  const detected = new Set(Object.keys(analysis?.features || {}));
  applyFeatureOverrides(detected, ov);           // project-level add/remove
  let feats;
  if (t.builtin) feats = new Set();
  else if (t.all) feats = new Set(detected);
  else feats = new Set([...detected].filter(f => FEATURES[f].groups.some(g => t.groups.includes(g))));
  applyFeatureOverrides(feats, to);              // task-level add/remove
  for (const f of extraFeatures) feats.add(f);
  let body = profileFromFeatures([...feats], idx, { except: to.exceptCategories || ov.exceptCategories, keep: to.keepLabels || ov.keepLabels });

  const uncertain = !analysis || (analysis.uncertain && !ov.certain);
  let fallback = false, reason = '';
  if (t.builtin) { body = mergeBodies(readJSON(builtinFiles[t.builtin]), body); reason = 'builtin conservative profile'; }
  else if (uncertain && task !== 'minimal') {
    body = mergeBodies(readJSON(builtinFiles.conservative), body);
    fallback = true;
    reason = `conservative fallback: ${analysis ? analysis.uncertainReasons.join('; ') : 'no project analysis'}`;
  }
  const norm = profileFromFeatures([], idx, body);
  return { body: norm, features: [...feats].sort(), fallback, reason };
}

/** Analyse a project and (re)generate every task profile. Writes only under ~/.config/simpilot. */
function generate(root, { catalog = simslim.catalog(), extraTasks = [] } = {}) {
  const idx = simslim.catalogIndex(catalog);
  const builtinFiles = ensureBuiltins(idx);
  const a = analyze(root);
  const dir = projectDir(a.projectId);
  const ov = loadOverrides(a.projectId, a.root);
  writeJSONAtomic(path.join(dir, 'analysis.json'), a);
  const manifest = {
    projectId: a.projectId, root: a.root, analyzerVersion: ANALYZER_VERSION, simslimVersion: catalog.version,
    inputsHash: a.inputsHash, overridesHash: sha(JSON.stringify(ov), 8), generatedAt: new Date().toISOString(),
    uncertain: a.uncertain && !ov.certain, tasks: {},
  };
  for (const task of [...Object.keys(TASKS), ...extraTasks]) {
    const r = buildTask(a, task, ov, idx, builtinFiles);
    const body = { name: `${a.projectId}.${task}`, description: (r.reason || TASKS[task].desc).slice(0, 300), ...r.body };
    const errs = simslim.validateProfile(body, idx);
    if (errs.length) throw new Error(`generated profile ${a.projectId}/${task} invalid: ${errs.join('; ')}`);
    const disabled = simslim.effectiveDisabled(body, idx);
    const file = path.join(dir, `${task}.json`);
    writeJSONAtomic(file, body);
    manifest.tasks[task] = {
      file, fingerprint: fingerprint(disabled), disabledCount: disabled.length, features: r.features,
      doctor: doctorIdsFor(disabled, idx), fallback: r.fallback, reason: r.reason,
    };
  }
  writeJSONAtomic(path.join(dir, 'manifest.json'), manifest);
  return { analysis: a, manifest };
}

/**
 * Resolve (project, task) -> a ready-to-apply profile. Re-generates when the project inputs,
 * overrides, analyzer or simslim version changed. Ad-hoc `features` produce an extra derived profile.
 */
function resolve({ project, task = 'full', features = [] } = {}) {
  const catalog = simslim.catalog();
  const idx = simslim.catalogIndex(catalog);
  const builtinFiles = ensureBuiltins(idx);
  if (!project) {
    const name = task === 'minimal' ? 'minimal' : 'conservative';
    let body = readJSON(builtinFiles[name]);
    let file = builtinFiles[name];
    if (features.length) {
      body = { name: `adhoc.${name}`, ...profileFromFeatures(features, idx, body) };
      file = path.join(PROFILES_DIR, 'adhoc', `${fingerprint(simslim.effectiveDisabled(body, idx))}.json`);
      writeJSONAtomic(file, body);
    }
    const disabled = simslim.effectiveDisabled(body, idx);
    return { projectId: null, task, file, name: body.name, fingerprint: fingerprint(disabled), disabled,
      doctor: doctorIdsFor(disabled, idx), features, fallback: name === 'conservative', reason: 'no project given' };
  }
  const id = projectId(project);
  const mPath = path.join(projectDir(id), 'manifest.json');
  let m = readJSON(mPath, null);
  const a = analyze(project); // ~50-200 ms; source of truth for staleness
  const ov = loadOverrides(id, a.root);
  if (!m || m.inputsHash !== a.inputsHash || m.analyzerVersion !== ANALYZER_VERSION || m.simslimVersion !== catalog.version
      || m.overridesHash !== sha(JSON.stringify(ov), 8) || !m.tasks[task]) {
    m = generate(project, { catalog }).manifest;
  }
  let entry = m.tasks[task];
  if (!entry) throw new Error(`unknown task "${task}"`);
  let file = entry.file, body = readJSON(file);
  if (features.length) {
    const r = buildTask(a, task, ov, idx, builtinFiles, features);
    body = { name: `${id}.${task}+${features.join('+')}`.slice(0, 120), ...r.body };
    const d = simslim.effectiveDisabled(body, idx);
    file = path.join(projectDir(id), 'adhoc', `${task}-${fingerprint(d)}.json`);
    writeJSONAtomic(file, body);
    entry = { ...entry, features: r.features, fallback: r.fallback, reason: r.reason };
  }
  const disabled = simslim.effectiveDisabled(body, idx);
  return { projectId: id, task, file, name: body.name, fingerprint: fingerprint(disabled), disabled,
    doctor: doctorIdsFor(disabled, idx), features: entry.features, fallback: entry.fallback, reason: entry.reason };
}

/** Resolve a builtin or "<projectDir>:<task>" spec (used by bench). */
function resolveSpec(spec) {
  if (spec.startsWith('builtin:')) {
    const idx = simslim.catalogIndex(simslim.catalog()); const files = ensureBuiltins(idx);
    const name = spec.slice(8); const file = files[name]; if (!file) throw new Error(`unknown builtin ${name}`);
    const body = readJSON(file); const disabled = simslim.effectiveDisabled(body, idx);
    return { projectId: null, task: name, file, name: body.name, fingerprint: fingerprint(disabled), disabled, doctor: doctorIdsFor(disabled, idx), features: [], fallback: false };
  }
  const i = spec.lastIndexOf(':');
  return resolve({ project: spec.slice(0, i), task: spec.slice(i + 1) });
}

/**
 * The next-wider profile after a runtime validation failure:
 *   any task -> the project's `full` profile; `full` -> full ∪ conservative; no project -> conservative.
 */
function resolveExpanded({ project, task = 'full' } = {}) {
  if (!project) return { ...resolve({ task: 'conservative' }), expandedFrom: task };
  if (task !== 'full') return { ...resolve({ project, task: 'full' }), expandedFrom: task };
  const idx = simslim.catalogIndex(simslim.catalog()); const builtinFiles = ensureBuiltins(idx);
  const full = resolve({ project, task: 'full' });
  const body = { name: `${full.projectId}.full+conservative`, description: 'expanded after runtime validation failure',
    ...profileFromFeatures([], idx, mergeBodies(readJSON(full.file), readJSON(builtinFiles.conservative))) };
  const disabled = simslim.effectiveDisabled(body, idx);
  const file = path.join(projectDir(full.projectId), 'adhoc', `full+conservative-${fingerprint(disabled)}.json`);
  writeJSONAtomic(file, body);
  return { ...full, file, name: body.name, fingerprint: fingerprint(disabled), disabled, doctor: doctorIdsFor(disabled, idx), expandedFrom: 'full' };
}

function setOverride(root, { task, add = [], remove = [], profile, certain, clear } = {}) {
  const id = projectId(root);
  const f = path.join(PROFILES_DIR, 'overrides', `${id}.json`);
  if (clear) { try { fs.unlinkSync(f); } catch {} return { file: f, overrides: {} }; }
  for (const x of [...add, ...remove]) if (!FEATURES[x]) throw new Error(`unknown feature "${x}"`);
  const o = readJSON(f, {});
  const tgt = task ? ((o.tasks ||= {})[task] ||= {}) : o;
  if (add.length) { tgt.add = uniqSorted([...(tgt.add || []), ...add]); tgt.remove = (tgt.remove || []).filter(x => !add.includes(x)); }
  if (remove.length) { tgt.remove = uniqSorted([...(tgt.remove || []), ...remove]); tgt.add = (tgt.add || []).filter(x => !remove.includes(x)); }
  if (profile !== undefined) tgt.profile = profile || undefined;
  if (certain !== undefined) o.certain = certain;
  writeJSONAtomic(f, o);
  return { file: f, overrides: o };
}

function listProjects() {
  const d = path.join(PROFILES_DIR, 'projects');
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).map(id => readJSON(path.join(d, id, 'manifest.json'), null)).filter(Boolean);
}

module.exports = { TASKS, ensureBuiltins, profileFromFeatures, buildTask, fingerprint, doctorIdsFor, generate, resolve, resolveSpec, resolveExpanded, setOverride, listProjects, loadOverrides, projectId };
