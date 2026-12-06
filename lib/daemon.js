'use strict';
/** launchd agent that runs `simpilot reconcile` periodically (idle shutdown, abandoned-lease recovery, …). */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run, STATE_DIR } = require('./util');

const LABEL = 'io.github.simpilot.reconcile';
const plistPath = () => path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const domain = () => `gui/${process.getuid()}`;
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function plist({ intervalSec = 30 } = {}) {
  const script = path.resolve(__dirname, '..', 'bin', 'simpilot.js');
  const logFile = path.join(STATE_DIR, 'logs', 'reconcile.log');
  const env = { PATH: [path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':') };
  for (const k of ['SIMPILOT_CONFIG_DIR', 'SIMPILOT_STATE_DIR', 'SIMPILOT_CONFIG', 'SIMPILOT_SIMSLIM']) if (process.env[k]) env[k] = process.env[k];
  const kv = Object.entries(env).map(([k, v]) => `      <key>${esc(k)}</key><string>${esc(v)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key><string>${LABEL}</string>
    <key>ProgramArguments</key>
    <array>
      <string>${esc(process.execPath)}</string>
      <string>${esc(script)}</string>
      <string>reconcile</string>
      <string>--quiet</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
${kv}
    </dict>
    <key>StartInterval</key><integer>${intervalSec}</integer>
    <key>RunAtLoad</key><true/>
    <key>ProcessType</key><string>Background</string>
    <key>LowPriorityIO</key><true/>
    <key>Nice</key><integer>5</integer>
    <key>StandardOutPath</key><string>${esc(logFile)}</string>
    <key>StandardErrorPath</key><string>${esc(logFile)}</string>
  </dict>
</plist>
`;
}

function install(opts = {}) {
  fs.mkdirSync(path.join(STATE_DIR, 'logs'), { recursive: true });
  fs.mkdirSync(path.dirname(plistPath()), { recursive: true });
  fs.writeFileSync(plistPath(), plist(opts));
  const lint = run('plutil', ['-lint', plistPath()]);
  if (lint.code !== 0) throw new Error(`invalid plist: ${lint.stdout}${lint.stderr}`);
  run('launchctl', ['bootout', `${domain()}/${LABEL}`]);
  const b = run('launchctl', ['bootstrap', domain(), plistPath()]);
  if (b.code !== 0) throw new Error(`launchctl bootstrap failed: ${b.stderr.trim()}`);
  return { label: LABEL, plist: plistPath(), ...status() };
}

function uninstall() {
  const out = run('launchctl', ['bootout', `${domain()}/${LABEL}`]);
  let removed = false; try { fs.unlinkSync(plistPath()); removed = true; } catch {}
  return { label: LABEL, unloaded: out.code === 0, removed };
}

function status() {
  const r = run('launchctl', ['print', `${domain()}/${LABEL}`]);
  if (r.code !== 0) return { installed: fs.existsSync(plistPath()), loaded: false };
  const m = k => (new RegExp(`\\n\\s*${k} = ([^\\n]+)`).exec(r.stdout) || [])[1];
  return { installed: true, loaded: true, state: m('state'), runs: +(m('runs') || 0), lastExit: m('last exit code'), interval: m('run interval') };
}

/** Keep the reconcile log small (called by the reconcile command itself). */
function rotateLog(maxBytes = 2 * 1024 * 1024) {
  const f = path.join(STATE_DIR, 'logs', 'reconcile.log');
  try { if (fs.statSync(f).size > maxBytes) { fs.renameSync(f, `${f}.1`); } } catch {}
}

module.exports = { LABEL, plist, install, uninstall, status, rotateLog, plistPath };
