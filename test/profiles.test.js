'use strict';
const { project, tmp } = require('./helpers');
const path = require('node:path');
const fs = require('node:fs');
const test = require('node:test');
const assert = require('node:assert/strict');
const simslim = require('../lib/simslim');
const profiles = require('../lib/profiles');
const { analyze } = require('../lib/analyze');

const cat = simslim.catalog();
const idx = simslim.catalogIndex(cat);
const CONSERVATIVE = { except: ['store', 'web', 'photos', 'search', 'pim', 'widgets', 'siri', 'other'], keep: ['com.apple.triald'] };

test('effective disabled set matches simslim status counts', () => {
  assert.equal(simslim.effectiveDisabled({ except: [], keep: [] }, idx).length, 173);
  assert.equal(simslim.effectiveDisabled(CONSERVATIVE, idx).length, 81);
  assert.equal(simslim.effectiveDisabled({ except: [...idx.byId.keys()], keep: [] }, idx).length, 0);
});

test('shared daemons stay enabled when any owning category is excepted', () => {
  const d = new Set(simslim.effectiveDisabled({ except: ['store'], keep: [] }, idx));
  assert.ok(!d.has('com.apple.amsaccountsd'));  // icloud+store, store excepted
  assert.ok(d.has('com.apple.akd'));             // icloud only
});

test('profile validation mirrors simslim rules', () => {
  assert.deepEqual(simslim.validateProfile({ name: 'x', except: ['nope'], keep: ['com.apple.SpringBoard'], meta: 1 }, idx),
    ['unknown field "meta"', 'unknown category "nope"', '"com.apple.SpringBoard" is not a managed daemon']);
});

test('analyzer: Expo app with push, universal links; JS-only calendar UI is not EventKit', () => {
  const root = project('expo-push', {
    'package.json': { dependencies: { expo: '1', 'expo-notifications': '1', 'react-native-calendars': '1', 'react-native-reanimated': '1' } },
    'app.json': { expo: { ios: { associatedDomains: ['applinks:example.com'] }, plugins: ['expo-notifications'] } },
    'src/push.ts': 'export async function f(){ return Notifications.getExpoPushTokenAsync() }',
  });
  const a = analyze(root);
  assert.deepEqual(Object.keys(a.features).sort(), ['local-notifications', 'push', 'universal-links']);
  assert.equal(a.uncertain, false, a.uncertainReasons.join(';'));
});

test('analyzer: unknown native module => uncertain', () => {
  const root = project('expo-unknown', { 'package.json': { dependencies: { expo: '1', 'react-native-mystery-sdk': '1' } }, 'app.json': { expo: {} }, 'a.ts': 'x' });
  const a = analyze(root);
  assert.equal(a.uncertain, true);
  assert.deepEqual(a.unclassifiedNative, ['react-native-mystery-sdk']);
});

test('analyzer: native app via Info.plist, entitlements and source', () => {
  const root = project('native', {
    'App.xcodeproj/project.pbxproj': '// pbx',
    'App/Info.plist': { plist: { NSPhotoLibraryUsageDescription: 'x', NSSpeechRecognitionUsageDescription: 'y' } },
    'App/App.entitlements': { plist: { 'com.apple.developer.associated-domains': ['applinks:x.com'] } },
    'Widget/W.swift': 'import WidgetKit\nstruct P: TimelineProvider {}',
    'App/Map.ts': 'const m = new Map()', // must not trigger maps
  });
  const a = analyze(root);
  for (const f of ['photos', 'speech', 'universal-links', 'widgets']) assert.ok(a.features[f], `missing ${f}`);
  assert.ok(!a.features.maps);
  assert.equal(a.uncertain, false);
});

test('generate: task profiles narrow the project profile; minimal equals builtin minimal', () => {
  const root = project('gen', {
    'App.xcodeproj/project.pbxproj': '',
    'A.swift': 'import WidgetKit\nimport FoundationModels\nUNUserNotificationCenter.current()\nregisterForRemoteNotifications()',
  });
  const { manifest: m } = profiles.generate(root, { catalog: cat });
  const min = simslim.effectiveDisabled({ except: [], keep: [] }, idx);
  assert.equal(m.tasks.minimal.fingerprint, profiles.fingerprint(min));
  assert.deepEqual(m.tasks.full.features, ['apple-intelligence', 'local-notifications', 'push', 'widgets']);
  assert.deepEqual(m.tasks.notifications.features, ['local-notifications', 'push']);
  assert.ok(m.tasks.notifications.disabledCount > m.tasks.full.disabledCount);
  assert.ok(m.tasks.notifications.doctor.includes('push'));
  assert.ok(!m.tasks.notifications.doctor.includes('widgets'));
  assert.ok(m.tasks['ai-ml'].doctor.includes('siri'));
  for (const t of Object.values(m.tasks)) assert.equal(t.fallback, false);
});

test('uncertain project: non-minimal tasks fall back to conservative ∪ detected; minimal is honoured', () => {
  const root = project('unc', { 'package.json': { dependencies: { expo: '1', 'react-native-mystery-sdk': '1', 'expo-image-picker': '1' } }, 'app.json': { expo: {} }, 'a.ts': '' });
  const { manifest: m } = profiles.generate(root, { catalog: cat });
  assert.equal(m.tasks.full.fallback, true);
  assert.ok(m.tasks.full.disabledCount <= 81);
  assert.equal(m.tasks.minimal.fallback, false);
  assert.equal(m.tasks.minimal.disabledCount, 173);
});

test('overrides: add/remove/force profile/certain', () => {
  const root = project('ovr', { 'App.xcodeproj/project.pbxproj': '', 'A.swift': 'import WidgetKit' });
  profiles.setOverride(root, { add: ['push'], remove: ['widgets'] });
  let m = profiles.generate(root, { catalog: cat }).manifest;
  assert.deepEqual(m.tasks.full.features, ['push']);
  profiles.setOverride(root, { task: 'media', profile: 'conservative' });
  m = profiles.generate(root, { catalog: cat }).manifest;
  assert.equal(m.tasks.media.disabledCount, 81);
  profiles.setOverride(root, { clear: true });
  m = profiles.generate(root, { catalog: cat }).manifest;
  assert.deepEqual(m.tasks.full.features, ['widgets']);
});

test('resolve: regenerates when sources change; ad-hoc features extend a task', () => {
  const fs = require('node:fs'); const path = require('node:path');
  const root = project('res', { 'App.xcodeproj/project.pbxproj': '', 'A.swift': 'let x = 1' });
  let r = profiles.resolve({ project: root, task: 'full' });
  assert.equal(r.disabled.length, 173);
  fs.writeFileSync(path.join(root, 'B.swift'), 'import PhotosUI\nPhotosPicker()');
  r = profiles.resolve({ project: root, task: 'full' });
  assert.ok(r.features.includes('photos'));
  const r2 = profiles.resolve({ project: root, task: 'minimal', features: ['push'] });
  assert.equal(r2.disabled.length, 172);
  assert.ok(r2.doctor.includes('push'));
});

test('doctor ids: minimal checks only always-on features; conservative covers the 13 kept ones', () => {
  const min = profiles.doctorIdsFor(simslim.effectiveDisabled({ except: [], keep: [] }, idx), idx);
  assert.deepEqual(min, ['game-center']);
  const cons = profiles.doctorIdsFor(simslim.effectiveDisabled(CONSERVATIVE, idx), idx);
  for (const f of ['push', 'storekit', 'app-store', 'universal-links', 'spotlight', 'files-recents', 'siri', 'contacts', 'calendar', 'reminders', 'photos', 'widgets', 'game-center'])
    assert.ok(cons.includes(f), f);
  assert.ok(!cons.includes('icloud'));
});

test('learned features merge under repo/user overrides; user remove beats learned add', () => {
  const { writeJSONAtomic } = require('../lib/util');
  const { PROFILES_DIR } = require('../lib/util');
  const profiles = require('../lib/profiles');
  const root = project('learnproj', { 'package.json': { name: 'learnproj', dependencies: {} }, 'App.tsx': 'export default 1', '.simpilot.json': { certain: true } });
  const id = profiles.projectId(root);
  const before = profiles.resolve({ project: root, task: 'ai-ml' });
  writeJSONAtomic(path.join(PROFILES_DIR, 'learned', `${id}.json`), { add: ['apple-intelligence', 'files-picker'], tasks: { minimal: { add: ['files-picker'] } } });
  let ov = profiles.loadOverrides(id, root);
  assert.deepEqual(ov.add, ['apple-intelligence', 'files-picker']);
  assert.deepEqual(ov.tasks.minimal.add, ['files-picker']);
  assert.deepEqual(ov.learned, ['apple-intelligence', 'files-picker']);
  writeJSONAtomic(path.join(PROFILES_DIR, 'overrides', `${id}.json`), { remove: ['files-picker'], tasks: { minimal: { remove: ['files-picker'] } } });
  ov = profiles.loadOverrides(id, root);
  assert.deepEqual(ov.add, ['apple-intelligence']);
  assert.equal(ov.tasks.minimal.add, undefined);
  // learned features change the generated profile (and therefore its fingerprint)
  fs.unlinkSync(path.join(PROFILES_DIR, 'overrides', `${id}.json`));
  const after = profiles.resolve({ project: root, task: 'ai-ml' });
  assert.notEqual(before.fingerprint, after.fingerprint);
  assert.ok(after.disabled.length < before.disabled.length);
  const exp = profiles.resolveExpanded({ project: root, task: 'minimal' });
  assert.equal(exp.task, 'full'); assert.equal(exp.expandedFrom, 'minimal');
  const exp2 = profiles.resolveExpanded({ project: root, task: 'full' });
  assert.match(exp2.name, /full\+conservative/);
  assert.ok(exp2.disabled.every(l => profiles.resolve({ project: root, task: 'full' }).disabled.includes(l)));
});

test('agent instructions: install is idempotent, keeps a backup, uninstall restores the rest', () => {
  const agents = require('../lib/agents');
  const f = path.join(tmp, 'agents', 'CLAUDE.md'); fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '# Mine\n\nkeep this\n');
  const g = path.join(tmp, 'agents', 'new', 'AGENTS.md');
  const r = agents.install([f, g]);
  assert.equal(r[0].changed, true); assert.equal(r[1].created, true);
  assert.equal(fs.readFileSync(`${f}.simpilot.bak`, 'utf8'), '# Mine\n\nkeep this\n');
  const once = fs.readFileSync(f, 'utf8');
  assert.equal(agents.install([f])[0].changed, false);
  assert.equal(fs.readFileSync(f, 'utf8'), once);
  assert.ok(once.startsWith('# Mine\n\nkeep this\n\n<!-- simpilot:begin'));
  assert.deepEqual(agents.status([f]).map(s => [s.installed, s.upToDate]), [[true, true]]);
  agents.uninstall([f]);
  assert.equal(fs.readFileSync(f, 'utf8'), '# Mine\n\nkeep this\n');
});
