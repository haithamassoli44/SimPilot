'use strict';
// Hermetic environment: temp config/state dirs, fake `simslim version`, catalog from fixture.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'simmgr-test-'));
process.env.SIM_MANAGER_CONFIG_DIR = path.join(tmp, 'config');
process.env.SIM_MANAGER_STATE_DIR = path.join(tmp, 'state');
fs.mkdirSync(process.env.SIM_MANAGER_STATE_DIR, { recursive: true });
const fake = path.join(tmp, 'simslim');
fs.writeFileSync(fake, '#!/bin/sh\n[ "$1" = version ] && echo "simslim 0.15.0" && exit 0\necho "fake simslim: $*" >&2; exit 9\n', { mode: 0o755 });
process.env.SIM_MANAGER_SIMSLIM = fake;
fs.copyFileSync(path.join(__dirname, 'fixtures', 'catalog-0.15.0.json'), path.join(process.env.SIM_MANAGER_STATE_DIR, 'simslim-catalog-0.15.0.json'));

/** Create a fake project tree: { 'rel/path': 'content' | {plist: obj} } */
function project(name, files) {
  const root = path.join(tmp, 'projects', name);
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true });
    if (content && content.plist) {
      fs.writeFileSync(p + '.json', JSON.stringify(content.plist));
      require('node:child_process').spawnSync('plutil', ['-convert', 'xml1', '-o', p, p + '.json']);
      fs.unlinkSync(p + '.json');
    } else fs.writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}

module.exports = { tmp, project };
