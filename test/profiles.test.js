'use strict';
const { project } = require('./helpers');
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
