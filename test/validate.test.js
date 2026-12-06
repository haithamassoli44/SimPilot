'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { labelFor } = require('../lib/machmap');
const { classifyLine } = require('../bin/sim-manager');

// Fixture taken from the iOS 27.2 runtime's launchd plists (Label -> MachServices)
const MAP = {
  'com.apple.modelmanager': 'com.apple.modelmanagerd',
  'com.apple.spotlight.SearchAgent': 'com.apple.searchd',
  'com.apple.mobileasset.autoasset': 'com.apple.mobileassetd',
  'com.apple.bird.token': 'com.apple.bird',
  'com.apple.apsd': 'com.apple.apsd',
};
const DISABLED = new Set(['com.apple.modelmanagerd', 'com.apple.searchd', 'com.apple.mobileassetd', 'com.apple.bird', 'com.apple.tipsd']);
const APP = new Set(['iosApp']);

test('labelFor resolves Mach service names, exact labels and label prefixes', () => {
  assert.strictEqual(labelFor('com.apple.modelmanager', MAP, DISABLED), 'com.apple.modelmanagerd');
  assert.strictEqual(labelFor('com.apple.tipsd', MAP, DISABLED), 'com.apple.tipsd');
  assert.strictEqual(labelFor('com.apple.tipsd.xpc', MAP, DISABLED), 'com.apple.tipsd');
  assert.strictEqual(labelFor('com.apple.unrelated', MAP, DISABLED), null);
  // no reverse-prefix match: a short token must not claim a longer label
  assert.strictEqual(labelFor('com.apple', MAP, DISABLED), null);
});

test('classifyLine attributes launchd_sim failed lookups to the requestor', () => {
  const l = '2026-12-06 13:53:10.001 Df launchd_sim[98650:b95de] [user/501:] failed lookup: name = com.apple.modelmanager, requestor = iosApp[2101], error = 3: No such process';
  assert.deepStrictEqual(classifyLine(l, MAP, DISABLED, APP), { label: 'com.apple.modelmanagerd', service: 'com.apple.modelmanager', process: 'iosApp', origin: 'app' });
  const p = '2026-12-06 13:53:06.869 Df launchd_sim[98650:b95c9] [user/501:] failed lookup: name = com.apple.spotlight.SearchAgent, requestor = com.apple.Docum[2015], error = 3: No such process';
  assert.strictEqual(classifyLine(p, MAP, DISABLED, APP).origin, 'app-facing');
});

test('classifyLine uses the service named in XPC errors, not other com.apple tokens on the line', () => {
  const l = '2026-12-06 13:53:05.998 E  iosApp[2101:b960e] [com.apple.clouddocs:default] error: The connection to service named com.apple.bird.token was invalidated';
  assert.deepStrictEqual(classifyLine(l, MAP, DISABLED, APP), { label: 'com.apple.bird', service: 'com.apple.bird.token', process: 'iosApp', origin: 'app' });
});

test('classifyLine ignores enabled services and background system processes are tagged system', () => {
  const on = '2026-12-06 13:53:10.001 Df launchd_sim[1:2] [user/501:] failed lookup: name = com.apple.apsd, requestor = iosApp[2101], error = 3';
  assert.strictEqual(classifyLine(on, MAP, DISABLED, APP), null);
  const bg = '2026-12-06 13:53:10.001 Df launchd_sim[1:2] [user/501:] failed lookup: name = com.apple.mobileasset.autoasset, requestor = nsurlsessiond[88], error = 3';
  assert.strictEqual(classifyLine(bg, MAP, DISABLED, APP).origin, 'system');
});
