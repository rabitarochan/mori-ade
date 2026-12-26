import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CanUseTool, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { AsyncQueue } from './asyncQueue.js';
import { codexQuery, pickOption, resolveCodexAcp, toolUse, unwrapShell } from './codexQuery.js';

describe('resolveCodexAcp', () => {
  const at = (...found: string[]) => (p: string) => found.includes(p);
  it('Windows: npm global の実体を自分の node で動かす', () => {
    const script = path.join('C:\\npm', 'node_modules', '@agentclientprotocol', 'codex-acp', 'dist', 'index.js');
    expect(resolveCodexAcp({ Path: 'C:\\x;"C:\\npm"' }, 'win32', at(script))).toEqual({ command: process.execPath, args: [script] });
  });
  it('Windows: shim の .exe はそのまま起動する。.cmd しか無ければ見つからない', () => {
    const exe = path.join('C:\\shims', 'codex-acp.exe');
    expect(resolveCodexAcp({ PATH: 'C:\\shims' }, 'win32', at(exe))).toEqual({ command: exe, args: [] });
    expect(resolveCodexAcp({ PATH: 'C:\\shims' }, 'win32', at(path.join('C:\\shims', 'codex-acp.cmd')))).toBeNull();
  });
  it('POSIX', () => {
    const bin = path.join('/usr/local/bin', 'codex-acp');
    expect(resolveCodexAcp({ PATH: '/bin:/usr/local/bin' }, 'linux', at(bin))).toEqual({ command: bin, args: [] });
  });
});

describe('unwrapShell', () => {
  it.each([
    ['"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -Command \'echo hello\'', 'echo hello'],
    ["/bin/zsh -lc 'git status'", 'git status'],
    ['bash -lc \'echo "a b"\'', 'echo "a b"'],
    // 引用符のエスケープを含む・シェルではない・余分な引数が付く → そのまま見せる
    ["bash -lc 'echo '\\''x'\\'''", "bash -lc 'echo '\\''x'\\'''"],
    ["node -e 'x'", "node -e 'x'"],
    ["pwsh -ExecutionPolicy Bypass -Command 'x'", "pwsh -ExecutionPolicy Bypass -Command 'x'"],
    ["bash -lc 'a' && rm -rf 'b'", "bash -lc 'a' && rm -rf 'b'"],
  ])('%s', (input, out) => expect(unwrapShell(input)).toBe(out));
});

describe('toolUse', () => {
  const diff = (p: string, oldText: string | null, newText: string) => ({ type: 'diff', path: p, oldText, newText });
  it('新規は Write、変更は Edit、複数は MultiEdit', () => {
    expect(toolUse({ toolCallId: '1', content: [diff('/a', null, 'x')] })).toEqual({ name: 'Write', input: { file_path: '/a', content: 'x' } });
    expect(toolUse({ toolCallId: '1', content: [diff('/a', 'x', 'y')] })).toEqual({ name: 'Edit', input: { file_path: '/a', old_string: 'x', new_string: 'y' } });
    expect(toolUse({ toolCallId: '1', content: [diff('/a', 'x', 'y'), diff('/b', null, 'z')] })).toMatchObject({ name: 'MultiEdit', input: { file_path: '/a, /b' } });
  });
  it('コマンドは Bash、それ以外は題名', () => {
    expect(toolUse({ toolCallId: '1', kind: 'execute', title: 'ls' })).toEqual({ name: 'Bash', input: { command: 'ls' } });
    expect(toolUse({ toolCallId: '1', kind: 'fetch', title: 'Search', rawInput: { q: 'a' } })).toEqual({ name: 'Search', input: { q: 'a' } });
  });
});

describe('pickOption', () => {
  const o = (optionId: string, kind: string) => ({ optionId, name: optionId, kind });
  const command = [o('allow_once', 'allow_once'), o('accept_execpolicy_amendment', 'allow_always'), o('cancel', 'reject_once')];
  const edit = [o('allow_once', 'allow_once'), o('other', 'allow_always'), o('allow_for_session', 'allow_always'), o('decline', 'reject_once'), o('cancel', 'reject_once')];
  it.each([
    [command, 'allow', 'allow_once'],
    [command, 'always', 'accept_execpolicy_amendment'],
    [command, 'deny', 'cancel'],
    [edit, 'always', 'allow_for_session'],
    [edit, 'deny', 'decline'],
    // 許可の選択肢が「常に」しか無いとき、1 回だけの許可を永続の許可にすり替えない
    [[o('a', 'allow_always'), o('r', 'reject_always')], 'allow', undefined],
    [[o('a', 'allow_always'), o('r', 'reject_always')], 'deny', 'r'],
    [[o('allow_once', 'allow_once')], 'deny', undefined],
  ] as const)('%#', (options, decision, id) => expect(pickOption([...options], decision)?.optionId).toBe(id));
});

/** 台本どおりに答える ACP エージェント。受け取ったものは log に残す。 */
const FAKE = `
import readline from 'node:readline'; import fs from 'node:fs';
const [log, flag] = process.argv.slice(2);
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const up = (update, sessionId = 's1') => send({ method: 'session/update', params: { sessionId, update } });
const cfg = (m = 'default') => [
  { id: 'model', category: 'model', currentValue: 'm1', options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }] },
  { id: 'reasoning_effort', category: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] },
  { id: 'collaboration_mode', currentValue: m, options: [] }];
let turn = null; let waiting = null;
const end = (stopReason) => { up({ sessionUpdate: 'usage_update', used: 120, size: 1000 }); send({ id: turn, result: { stopReason } }); turn = null; };
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  fs.appendFileSync(log, line + '\\n');
  const m = JSON.parse(line); const ok = (result) => send({ id: m.id, result });
  if (m.method === 'initialize') return ok({ protocolVersion: 1 });
  if (m.method === 'session/new' || m.method === 'session/resume') {
    if (flag && !fs.existsSync(flag)) return send({ id: m.id, error: { code: -32000, message: 'Authentication required' } });
    ok({ ...(m.method === 'session/new' ? { sessionId: 's1' } : {}), models: { availableModels: [{ modelId: 'm1[low]' }, { modelId: 'm1[ultra]' }] }, configOptions: cfg() });
    return up({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'review', description: 'd', input: { hint: 'h' } }] });
  }
  if (m.method === 'session/set_config_option') return ok({ configOptions: cfg(m.params.value) });
  if (m.method === 'session/set_mode') return ok({});
  if (m.method === 'session/cancel') return waiting === null && turn !== null && end('cancelled');
  if (m.method === undefined) { // 許可の答え
    waiting = null;
    if (m.result.outcome.optionId !== 'allow_once') return end('cancelled');
    up({ sessionUpdate: 'tool_call_update', toolCallId: 't1', _meta: { terminal_output_delta: { data: 'hel' } } });
    up({ sessionUpdate: 'tool_call_update', toolCallId: 't1', _meta: { terminal_output_delta: { data: 'lo' } } });
    up({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
    up({ sessionUpdate: 'agent_message_chunk', messageId: 'b', content: { type: 'text', text: 'done' } });
    return end('end_turn');
  }
  if (m.method !== 'session/prompt') return;
  turn = m.id; const text = m.params.prompt.at(-1).text;
  if (text === 'die') process.exit(3);
  if (text === 'hang') return;
  up({ sessionUpdate: 'agent_message_chunk', messageId: 'x', content: { type: 'text', text: 'child' } }, 'other');
  up({ sessionUpdate: 'agent_thought_chunk', messageId: 'r', content: { type: 'text', text: 'think' } });
  up({ sessionUpdate: 'agent_message_chunk', messageId: 'a', content: { type: 'text', text: 'Hel' } });
  up({ sessionUpdate: 'agent_message_chunk', messageId: 'a', content: { type: 'text', text: 'lo' } });
  if (text === 'hi') return end('end_turn');
  up({ sessionUpdate: 'tool_call', toolCallId: 'guardian_assessment:1', kind: 'think', title: 'Guardian Review', status: 'in_progress' });
  up({ sessionUpdate: 'tool_call_update', toolCallId: 'guardian_assessment:1', status: 'completed' });
  up({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute', title: 'echo', status: 'in_progress', rawInput: { command: "bash -lc 'echo hello'" } });
  waiting = 'p1';
  send({ id: 'p1', method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 't1', title: 'echo', status: 'pending' },
    options: [{ optionId: 'allow_once', name: 'y', kind: 'allow_once' }, { optionId: 'cancel', name: 'n', kind: 'reject_once' }] } });
});
`;

function start(opts: { canUseTool?: CanUseTool; needsLogin?: boolean; notInstalled?: boolean; resume?: string; mode?: 'auto' | 'plan' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mori-codex-'));
  const script = path.join(dir, 'fake.mjs');
  const log = path.join(dir, 'log');
  const login = path.join(dir, 'login');
  fs.writeFileSync(script, FAKE);
  fs.writeFileSync(log, '');
  const prompt = new AsyncQueue<SDKUserMessage>();
  const q = codexQuery({
    prompt,
    cwd: dir,
    mode: opts.mode ?? 'auto',
    resume: opts.resume,
    canUseTool: opts.canUseTool ?? (async () => ({ behavior: 'deny', message: '' })),
    env: opts.notInstalled ? { PATH: '' } : ({ ...process.env } as Record<string, string>),
    launch: opts.notInstalled ? undefined : { command: process.execPath, args: [script, log, ...(opts.needsLogin ? [login] : [])] },
  });
  const it = q[Symbol.asyncIterator]();
  const say = (text: string) => prompt.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null } as SDKUserMessage);
  /** 次の result まで読む。 */
  const turn = async () => {
    const msgs: any[] = [];
    for (;;) {
      const { value, done } = await it.next();
      if (done) return msgs;
      msgs.push(value as SDKMessage);
      if (value.type === 'result') return msgs;
    }
  };
  const sent = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method?: string; params?: any; result?: any });
  return { q, say, turn, sent, login };
}

const blocks = (msgs: any[]) => msgs.filter((m) => m.type === 'assistant' || m.type === 'user').flatMap((m) => m.message.content);

describe('codexQuery', () => {
  it('本文・思考・一覧を SDK の形へ写す。別セッション (サブエージェント) の通知は混ぜない', async () => {
    const { q, say, turn, sent } = start();
    expect(await q.supportedModels()).toMatchObject([
      { value: 'm1', displayName: 'M1', supportedEffortLevels: ['low', 'ultra'] },
      { value: 'm2', supportedEffortLevels: ['low', 'high'] },
    ]);
    say('hi');
    const msgs = await turn();
    expect(msgs.find((m) => m.subtype === 'init')).toMatchObject({ session_id: 's1', model: 'm1', permissionMode: 'auto' });
    expect(msgs.find((m) => m.subtype === 'commands_changed').commands).toEqual([{ name: 'review', description: 'd', argumentHint: 'h' }]);
    expect(blocks(msgs)).toEqual([{ type: 'thinking', thinking: 'think' }, { type: 'text', text: 'Hello' }]);
    expect(msgs.at(-1)).toMatchObject({ subtype: 'success', modelUsage: { m1: { contextWindow: 1000 } } });
    expect(sent().find((m) => m.method === 'session/set_mode')?.params.modeId).toBe('agent');
    q.close();
  });

  it('許可したコマンドは出力つきで終わる。自動の安全確認は見せない', async () => {
    const asked: unknown[] = [];
    const { q, say, turn, sent } = start({
      canUseTool: async (name, input, { suggestions }) => (asked.push([name, input, suggestions?.length]), { behavior: 'allow', updatedInput: input }),
    });
    say('run');
    expect(blocks(await turn()).slice(2)).toEqual([
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo hello' } },
      { type: 'tool_result', tool_use_id: 't1', content: 'hello', is_error: false },
      { type: 'text', text: 'done' },
    ]);
    expect(asked).toEqual([['Bash', { command: 'echo hello' }, 0]]);
    expect(sent().at(-1)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow_once' } });
    q.close();
  });

  it('拒否すると、実行中のままのツールを残さずにターンが終わる', async () => {
    const { q, say, turn } = start();
    say('run');
    const msgs = await turn();
    expect(blocks(msgs).at(-1)).toMatchObject({ type: 'tool_result', tool_use_id: 't1', is_error: true });
    expect(msgs.at(-1).subtype).toBe('success');
    q.close();
  });

  it('停止すると、答え待ちの許可を取り下げて cancelled を返す', async () => {
    let signal: AbortSignal | undefined;
    const { q, say, turn, sent } = start({
      canUseTool: (_n, _i, o) => new Promise((resolve) => {
        signal = o.signal;
        o.signal.addEventListener('abort', () => resolve({ behavior: 'deny', message: '' }));
        void q.interrupt();
      }),
    });
    say('run');
    expect((await turn()).at(-1).subtype).toBe('success');
    expect(signal?.aborted).toBe(true);
    expect(sent().find((m) => m.result)?.result).toEqual({ outcome: { outcome: 'cancelled' } });
    q.close();
  });

  it('未ログインは案内を出して終わり、ログイン後の次の指示で始まる', async () => {
    const { q, say, turn, login } = start({ needsLogin: true });
    say('hi');
    const failed = await turn();
    expect(failed.map((m) => m.subtype)).toEqual(['local_command_output', 'error_during_execution']);
    expect(failed[0].content).toContain('codex-acp login');
    fs.writeFileSync(login, '');
    say('hi');
    expect((await turn()).at(-1).subtype).toBe('success');
    q.close();
  });

  it('codex-acp が無ければ、入れ方を案内して終わる', async () => {
    const { q, say, turn } = start({ notInstalled: true });
    say('hi');
    const msgs = await turn();
    expect(msgs[0].content).toContain('npm install -g @agentclientprotocol/codex-acp');
    expect(msgs.at(-1).subtype).toBe('error_during_execution');
    q.close();
  });

  it('プロセスが落ちても、次の指示で同じ会話を再開する', async () => {
    const { q, say, turn, sent } = start();
    say('die');
    expect((await turn()).at(-1).subtype).toBe('error_during_execution');
    say('hi');
    expect((await turn()).at(-1).subtype).toBe('success');
    expect(sent().find((m) => m.method === 'session/resume')?.params.sessionId).toBe('s1');
    q.close();
  });

  it('再開でもモードを入れ直す。プランは collaboration_mode も切り替え、抜けると戻す', async () => {
    const { q, sent } = start({ resume: 's1', mode: 'plan' });
    await q.supportedCommands();
    await q.setPermissionMode('acceptEdits');
    const modes = sent().filter((m) => m.method?.startsWith('session/set_') || m.method === 'session/resume').map((m) => m.params.modeId ?? m.params.value ?? 'resume');
    expect(modes).toEqual(['resume', 'plan', 'read-only', 'default', 'workspace-write']);
    await expect(q.setPermissionMode('bypassPermissions')).rejects.toThrow();
    q.close();
  });

  it('ターン中に送った指示は次のターンで送り、終わりは 1 回だけ伝える', async () => {
    const { q, say, turn, sent } = start();
    say('hi');
    say('hi');
    expect((await turn()).filter((m) => m.subtype === 'init')).toHaveLength(2);
    expect(sent().filter((m) => m.method === 'session/prompt')).toHaveLength(2);
    q.close();
  });
});