// The coding agents a cell can run. Claude Code is the default and the only family the app can
// resume (it reports its session id through hooks); every other CLI is a live terminal that starts
// fresh. A cell with no agent set runs `settings.launch.command`, exactly as before this existed.
const BUILTIN = [
  { id: 'claude', label: 'Claude Code', command: 'claude', family: 'claude', color: '#d97757' },
  { id: 'claude-fable', label: 'Claude · Fable', command: 'claude --model fable', family: 'claude', color: '#d97757' },
  { id: 'claude-opus', label: 'Claude · Opus', command: 'claude --model opus', family: 'claude', color: '#d97757' },
  { id: 'claude-sonnet', label: 'Claude · Sonnet', command: 'claude --model sonnet', family: 'claude', color: '#d97757' },
  { id: 'claude-haiku', label: 'Claude · Haiku', command: 'claude --model haiku', family: 'claude', color: '#d97757' },
  { id: 'codex', label: 'Codex', command: 'codex', family: 'other', color: '#74d18a' },
  { id: 'gemini', label: 'Gemini', command: 'gemini', family: 'other', color: '#4c8dff' },
  { id: 'opencode', label: 'OpenCode', command: 'opencode', family: 'other', color: '#c68cf0' },
  { id: 'aider', label: 'Aider', command: 'aider', family: 'other', color: '#4fc4d6' },
  { id: 'shell', label: 'Shell', command: '', family: 'other', color: '#9a9da1' },
];

const firstWord = (cmd) => String(cmd || '').trim().split(/\s+/)[0] || '';

// settings.agents = [{ label, command }] added by the user (any CLI, any flags).
function customAgents(settings) {
  const out = [];
  for (const a of Array.isArray(settings && settings.agents) ? settings.agents : []) {
    const label = String((a && a.label) || '').trim();
    const command = String((a && a.command) || '').trim();
    if (!label || !command) continue;
    const bin = firstWord(command).split('/').pop();
    out.push({ id: `custom:${label}`, label, command, family: bin === 'claude' ? 'claude' : 'other', color: '#e6b93f' });
  }
  return out;
}
function listAgents(settings) { return [...BUILTIN, ...customAgents(settings)]; }
// null for "no agent set" and for an id that no longer exists (a deleted custom agent): the caller
// then uses the default launch command.
function findAgent(id, settings) { return (id && listAgents(settings).find((a) => a.id === id)) || null; }
function isClaude(agent) { return !agent || agent.family === 'claude'; }

module.exports = { BUILTIN, listAgents, findAgent, isClaude, firstWord };
