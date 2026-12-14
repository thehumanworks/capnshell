// Smoke-test instrumentation only. Never substitute an answer or change the agent argv.
const { spawn } = require('node:child_process');
const { appendFileSync, readFileSync } = require('node:fs');
const { constants } = require('node:os');
const path = require('node:path');
const [configFile, ...args] = process.argv.slice(2);
const config = JSON.parse(readFileSync(configFile, 'utf8'));
const home = config.home;
// Do not forward unrelated credentials, agent hooks supplied via env, or CNS state.
const env = {
  PATH: config.path, HOME: home, USERPROFILE: home, TMPDIR: config.tmp,
  XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local/share'),
  XDG_CACHE_HOME: path.join(home, '.cache'), XDG_STATE_HOME: path.join(home, '.local/state'),
  CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
  PI_CODING_AGENT_DIR: path.join(home, '.pi/agent'), TERM: 'dumb', LANG: 'en_US.UTF-8',
};
const keys = {
  codex: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
  claude: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
  pi: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'],
};
if (config.auth) for (const key of keys[config.agent]) {
  if (process.env[key]) env[key] = process.env[key];
}
const child = spawn(config.executable, args, { env, stdio: ['inherit', 'pipe', 'inherit'] });
let answered = false;
child.stdout.on('data', chunk => { answered ||= chunk.toString().trim() !== ''; });
child.stdout.pipe(process.stdout, { end: false });
child.once('spawn', () => appendFileSync(config.log, JSON.stringify({ pid: child.pid }) + '\n'));
child.once('error', () => { console.error('smoke launcher: could not spawn agent'); process.exitCode = 127; });
const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => {
  const handler = () => child.kill(signal);
  process.on(signal, handler);
  return [signal, handler];
});
child.once('close', (code, signal) => {
  for (const [name, handler] of handlers) process.off(name, handler);
  process.exitCode = typeof code === 'number' && code >= 0 ? code : signal ? 128 + (constants.signals[signal] ?? 0) : 127;
  // Deterministic transport stress after a successful real response. The agent's streams
  // are untouched; the synthetic suffix deliberately exceeds the queue's 64 KiB cap.
  if (code === 0 && answered && config.tail) {
    process.stdout.write('OUT-BEGIN\n' + 'o'.repeat(65536) + 'OUT-END\n');
    process.stderr.write('ERR-BEGIN\n' + 'e'.repeat(65536) + 'ERR-END\n');
  }
});
