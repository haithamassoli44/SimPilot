'use strict';
/** Install/remove the shared SimPilot section in agent instruction files (Claude Code, Codex, …). */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BEGIN = '<!-- simpilot:begin (managed by `simpilot agents`; edits inside are overwritten) -->';
const END = '<!-- simpilot:end -->';
const BLOCK_RE = /\n*<!-- simpilot:begin[^\n]*-->[\s\S]*?<!-- simpilot:end -->\n*/;
const DEFAULT_FILES = () => [path.join(os.homedir(), '.claude', 'CLAUDE.md'), path.join(os.homedir(), '.codex', 'AGENTS.md')];

function template() { return fs.readFileSync(path.join(__dirname, '..', 'share', 'agent-instructions.md'), 'utf8').trim(); }
function block() { return `${BEGIN}\n${template()}\n${END}`; }

function writeAtomic(f, s) { const tmp = `${f}.${process.pid}.tmp`; fs.writeFileSync(tmp, s); fs.renameSync(tmp, f); }

function install(files = DEFAULT_FILES()) {
  return files.map(f => {
    const exists = fs.existsSync(f);
    const cur = exists ? fs.readFileSync(f, 'utf8') : '';
    const bak = `${f}.simpilot.bak`;
    if (exists && !fs.existsSync(bak)) fs.copyFileSync(f, bak);     // first install keeps the original
    const next = BLOCK_RE.test(cur) ? cur.replace(BLOCK_RE, `\n\n${block()}\n`) : `${cur.replace(/\s*$/, '')}${cur.trim() ? '\n\n' : ''}${block()}\n`;
    if (next === cur) return { file: f, changed: false };
    fs.mkdirSync(path.dirname(f), { recursive: true });
    writeAtomic(f, next);
    return { file: f, changed: true, created: !exists, backup: exists ? bak : null };
  });
}

function uninstall(files = DEFAULT_FILES()) {
  return files.map(f => {
    if (!fs.existsSync(f)) return { file: f, changed: false };
    const cur = fs.readFileSync(f, 'utf8');
    if (!BLOCK_RE.test(cur)) return { file: f, changed: false };
    writeAtomic(f, cur.replace(BLOCK_RE, '\n').replace(/\n{3,}$/, '\n'));
    return { file: f, changed: true };
  });
}

function status(files = DEFAULT_FILES()) {
  return files.map(f => {
    const cur = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
    const m = cur && BLOCK_RE.exec(cur);
    return { file: f, exists: cur !== null, installed: !!m, upToDate: !!m && m[0].trim() === block().trim() };
  });
}

module.exports = { install, uninstall, status, block, template, BEGIN, END, DEFAULT_FILES };
