import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { CanUseTool, PermissionMode, PermissionResult, PermissionUpdate, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { AsyncQueue } from './asyncQueue.js';
import { envGet, selfNodeEnv, terminalEnv } from './childEnv.js';

/**
 * Codex のセッションを、Agent SDK の Query と同じ形で見せるアダプター。
 *
 * Codex とは ACP (Agent Client Protocol、stdio 上の NDJSON な JSON-RPC) で話す。相手は公式の
 * `@agentclientprotocol/codex-acp`。届いた通知を SDKMessage の形へ写すので、保存・タイムライン・
 * 許可カード・状態の判定は AgentSessionManager のものがそのまま働く。
 *
 * ペイロードの形は codex-acp 2.18.0 での実測 (2026-12-26、モックのモデル)。
 */

export const CODEX_INSTALL = 'npm install -g @agentclientprotocol/codex-acp';
const CODEX_LOGIN = 'codex-acp login';
const AUTH_REQUIRED = -32000;
const OUTPUT_MAX = 64_000; // 1 コマンドの出力をメモリーに溜める上限 (表示側でさらに切る)
const STDERR_TAIL = 2_000;

interface Launch {
  command: string;
  args: string[];
}

/**
 * PATH から codex-acp を探す。同梱しないのは、Codex 本体込みで約 500MB あるため (LSP と同じく検出だけする)。
 * Windows の npm global が置くのは `.cmd` で、shell 無しでは起動できない。実体の index.js を自分の node で動かす。
 */
export function resolveCodexAcp(
  env: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
  exists: (abs: string) => boolean = fs.existsSync,
): Launch | null {
  const win = platform === 'win32';
  for (const raw of (envGet(env, 'PATH') ?? '').split(win ? ';' : ':')) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    if (win) {
      const script = path.join(dir, 'node_modules', '@agentclientprotocol', 'codex-acp', 'dist', 'index.js');
      if (exists(script)) return { command: process.execPath, args: [script] };
    }
    // Windows の .exe は mise 等の shim
    const bin = path.join(dir, win ? 'codex-acp.exe' : 'codex-acp');
    if (exists(bin)) return { command: bin, args: [] };
  }
  return null;
}

// ---- ACP の値 (使う分だけ) ----

interface ConfigOption {
  id: string;
  category?: string;
  currentValue?: unknown;
  options?: { value: string; name?: string; description?: string }[];
}

interface ContentItem {
  type?: string;
  content?: { type?: string; text?: string };
  path?: string;
  oldText?: string | null;
  newText?: string;
}

export interface AcpToolCall {
  toolCallId: string;
  title?: string;
  kind?: string;
  status?: string;
  content?: ContentItem[] | null;
  rawInput?: unknown;
  _meta?: { terminal_output_delta?: { data?: unknown }; terminal_output?: { data?: unknown } };
}

interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

interface SessionUpdate extends Partial<Omit<AcpToolCall, 'content'>> {
  sessionUpdate: string;
  messageId?: string | null;
  content?: unknown;
  entries?: { content: string; status: string }[];
  availableCommands?: { name: string; description?: string; input?: { hint?: string } | null }[];
  configOptions?: ConfigOption[];
  used?: number;
  size?: number;
}

const contentText = (content: AcpToolCall['content']): string =>
  (content ?? [])
    .map((c) => (c.type === 'content' && c.content?.type === 'text' ? (c.content.text ?? '') : ''))
    .filter(Boolean)
    .join('\n');

/** `"C:\…\pwsh.exe" -Command 'echo hi'` / `/bin/zsh -lc 'echo hi'` から中身だけを出す。違う形ならそのまま。 */
export function unwrapShell(command: string): string {
  const m = /^(?:"[^"]*[\\/])?(?:[^\s"']*[\\/])?(?:pwsh|powershell|bash|zsh|sh)(?:\.exe)?"?(?:\s+-\w+)+\s+'([\s\S]*)'$/i.exec(command.trim());
  // 引用符のエスケープを含むものは、戻し方がシェルごとに違うので触らない
  return m && !m[1].includes("'") ? m[1] : command;
}

/** ACP のツール呼び出し → UI が専用の表示を持つツール名と入力。 */
export function toolUse(call: AcpToolCall): { name: string; input: Record<string, unknown> } {
  const diffs = (call.content ?? []).filter((c) => c.type === 'diff');
  if (diffs.length === 1) {
    const [d] = diffs;
    return typeof d.oldText === 'string'
      ? { name: 'Edit', input: { file_path: d.path, old_string: d.oldText, new_string: d.newText ?? '' } }
      : { name: 'Write', input: { file_path: d.path, content: d.newText ?? '' } };
  }
  if (diffs.length > 1) {
    return {
      name: 'MultiEdit',
      input: {
        file_path: diffs.map((d) => d.path).join(', '),
        edits: diffs.map((d) => ({ old_string: d.oldText ?? '', new_string: d.newText ?? '' })),
      },
    };
  }
  const raw = call.rawInput && typeof call.rawInput === 'object' ? (call.rawInput as Record<string, unknown>) : {};
  if (call.kind === 'execute') {
    return { name: 'Bash', input: { command: typeof raw.command === 'string' ? unwrapShell(raw.command) : (call.title ?? '') } };
  }
  return { name: call.title || call.kind || 'Tool', input: raw };
}

/** 許可の答えを選択肢へ写す。該当が無ければ null (= 取り消しとして返す。勝手に許可しない)。 */
export function pickOption(options: PermissionOption[], decision: 'allow' | 'always' | 'deny'): PermissionOption | null {
  const of = (kind: string) => options.find((o) => o.kind === kind) ?? null;
  if (decision === 'deny') return of('reject_once') ?? of('reject_always');
  if (decision === 'allow') return of('allow_once');
  // ボタンは「常に許可 (セッション)」。セッション限りの選択肢があればそれを使う
  return options.find((o) => o.kind === 'allow_always' && o.optionId === 'allow_for_session') ?? of('allow_always');
}

/** Mori の許可モード → Codex のモード。フルアクセスは、Claude の bypassPermissions と同じ理由で出さない。 */
const CODEX_MODE: Partial<Record<PermissionMode, string>> = {
  default: 'read-only',
  acceptEdits: 'workspace-write',
  plan: 'read-only',
  auto: 'agent',
};

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export interface CodexQueryOptions {
  prompt: AsyncIterable<SDKUserMessage>;
  cwd: string;
  mode: PermissionMode;
  /** 続きを始める Codex の会話 ID */
  resume?: string;
  canUseTool: CanUseTool;
  /** テスト用。既定は PATH から探した codex-acp */
  launch?: Launch;
  env?: Record<string, string>;
}

export function codexQuery(options: CodexQueryOptions): Query {
  // AgentSessionManager が使うメソッドだけを持つ (setMaxThinkingTokens と enableRemoteControl は Codex に無い)
  return new CodexQuery(options) as unknown as Query;
}

class CodexQuery implements AsyncIterable<SDKMessage> {
  private readonly out = new AsyncQueue<SDKMessage>();
  private child: ChildProcess | null = null;
  private stderr = '';
  private nextId = 0;
  private readonly calls = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  /** 接続 (起動からモードの適用まで)。失敗・切断で null に戻り、次の指示がやり直す */
  private ready: Promise<void> | null = null;
  private closed = false;

  private sessionId: string | null;
  /** 会話が Codex 側に残っているか (一度も指示していない会話は再開できない) */
  private resumable: boolean;
  private mode: PermissionMode;
  private config: ConfigOption[] = [];
  /** `gpt-6.3-astra[low]` の形の一覧。モデルごとの effort はここにしか無い */
  private modelIds: string[] = [];
  private commands: { name: string; description: string; argumentHint: string }[] = [];

  private readonly prompts: SDKUserMessage[] = [];
  private running = false;
  /** 書きかけの本文 / 思考。区切りが来たら 1 ブロックとして確定する */
  private block: { type: 'text' | 'thinking'; id: string | null; text: string } | null = null;
  private readonly tools = new Map<string, AcpToolCall & { output: string; shown: boolean }>();
  /** 答えを待っている許可要求 (JSON-RPC の id ごと) */
  private readonly asking = new Map<number | string, AbortController>();
  private usage = { used: 0, size: 0 };

  constructor(private readonly options: CodexQueryOptions) {
    this.sessionId = options.resume ?? null;
    this.resumable = Boolean(options.resume);
    this.mode = options.mode;
    // モデルとコマンドの一覧を最初の指示より前に出すため、先に繋いでおく。失敗 (未インストール・未ログイン) は最初の指示で伝える
    this.connect().catch(() => {});
    void this.readPrompts();
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return this.out[Symbol.asyncIterator]();
  }

  // ---- AgentSessionManager が呼ぶ Query のメソッド ----

  async supportedCommands() {
    await this.connect();
    return this.commands;
  }

  async supportedModels() {
    await this.connect();
    const fallback = (this.option('thought_level')?.options ?? []).map((o) => o.value);
    return (this.option('model')?.options ?? []).map((m) => {
      const own = this.modelIds.filter((id) => id.startsWith(`${m.value}[`)).map((id) => id.slice(m.value.length + 1, -1));
      const levels = own.length > 0 ? own : fallback;
      return {
        value: m.value,
        resolvedModel: m.value,
        displayName: m.name ?? m.value,
        description: m.description ?? '',
        supportsEffort: levels.length > 0,
        supportedEffortLevels: levels,
      };
    });
  }

  async getSettings() {
    await this.connect();
    const model = this.model();
    return { applied: { model, effort: this.option('thought_level')?.currentValue ?? null }, effective: { model } };
  }

  async setModel(model: string) {
    await this.setConfig('model', model);
  }

  async applyFlagSettings({ effortLevel }: { effortLevel: string }) {
    await this.setConfig('thought_level', effortLevel);
  }

  async setPermissionMode(mode: PermissionMode) {
    const prev = this.mode;
    this.mode = mode;
    try {
      await this.ready;
    } catch {
      return; // 繋がらなかった。次に繋いだときに適用される
    }
    if (!this.child) return; // 同上 (まだ繋いでいない)
    try {
      await this.applyMode();
    } catch (err) {
      this.mode = prev;
      throw err;
    }
  }

  async interrupt() {
    if (this.sessionId) this.send({ method: 'session/cancel', params: { sessionId: this.sessionId } });
    this.withdraw();
  }

  close() {
    this.closed = true;
    this.withdraw();
    this.disconnect();
    this.out.close();
  }

  // ---- 接続 ----

  private connect(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('セッションが終了しています'));
    if (!this.ready) {
      const ready = this.start().catch((err: unknown) => {
        if (this.ready === ready) this.disconnect();
        throw err;
      });
      this.ready = ready;
    }
    return this.ready;
  }

  private async start(): Promise<void> {
    const env = this.options.env ?? terminalEnv();
    const launch = this.options.launch ?? resolveCodexAcp(env);
    if (!launch) throw new Error(`codex-acp が見つかりません。ターミナルで \`${CODEX_INSTALL}\` を実行してから、もう一度送ってください。`);
    const child = spawn(launch.command, launch.args, {
      cwd: this.options.cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: selfNodeEnv(env, launch.command),
    });
    this.child = child;
    this.stderr = '';
    child.stdin.on('error', () => {}); // 相手が先に死んだときの EPIPE。exit で扱う
    child.stderr.on('data', (d: Buffer) => (this.stderr = (this.stderr + d.toString('utf8')).slice(-STDERR_TAIL)));
    child.on('error', (err) => this.onExit(child, err.message));
    child.on('exit', (code) => this.onExit(child, `codex-acp が終了しました (code ${code})\n${this.stderr}`.trim()));
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      if (this.child === child) this.onLine(line);
    });

    await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'mori', version: '0' },
    });
    const base = { cwd: this.options.cwd, mcpServers: [] };
    const resuming = this.resumable && this.sessionId;
    // 応答の直後に同じ塊で通知が続くので、session id は応答を読んだその場で控える
    await this.request(resuming ? 'session/resume' : 'session/new', resuming ? { ...base, sessionId: this.sessionId } : base, (res) => {
      this.sessionId = resuming ? this.sessionId : res.sessionId;
      this.config = res.configOptions ?? [];
      this.modelIds = (res.models?.availableModels ?? []).map((m: { modelId: string }) => m.modelId);
    });
    // 実測: 再開した会話は、前のモードに関わらず read-only で始まる。頼んだモードを必ず入れ、入らなければ始めない
    await this.applyMode();
  }

  private async applyMode(): Promise<void> {
    const modeId = CODEX_MODE[this.mode];
    if (!modeId) throw new Error(`Codex では使えないモードです: ${this.mode}`);
    const collaboration = this.config.find((o) => o.id === 'collaboration_mode');
    const wanted = this.mode === 'plan' ? 'plan' : 'default';
    if (this.mode === 'plan' && !collaboration) throw new Error('この codex-acp はプランモードに対応していません');
    // 権限を決める set_mode を後にする。途中で失敗しても、表示しているモードより広い権限にはならない
    if (collaboration && collaboration.currentValue !== wanted) await this.setConfig('collaboration_mode', wanted);
    await this.request('session/set_mode', { sessionId: this.sessionId, modeId });
  }

  private option(key: string): ConfigOption | undefined {
    return this.config.find((o) => o.category === key || o.id === key);
  }

  private model(): string | null {
    const value = this.option('model')?.currentValue;
    return typeof value === 'string' ? value : null;
  }

  private async setConfig(key: string, value: string): Promise<void> {
    if (key !== 'collaboration_mode') await this.connect(); // collaboration_mode は接続の途中で入れる
    const configId = this.option(key)?.id;
    if (!configId) throw new Error(`Codex の設定がありません: ${key}`);
    const res = await this.request('session/set_config_option', { sessionId: this.sessionId, configId, value });
    if (Array.isArray(res?.configOptions)) this.config = res.configOptions;
  }

  private disconnect(): void {
    const child = this.child;
    this.child = null;
    this.ready = null;
    for (const call of this.calls.values()) call.reject(new Error('codex-acp との接続が切れました'));
    this.calls.clear();
    if (!child) return;
    // stdin を閉じると、アダプターが Codex 本体ごと片付ける。応じなければ止める
    child.stdin?.end();
    const timer = setTimeout(() => child.kill(), 3_000);
    timer.unref();
    child.once('exit', () => clearTimeout(timer));
  }

  private onExit(child: ChildProcess, message: string): void {
    if (this.child !== child) return;
    for (const call of this.calls.values()) call.reject(new Error(message));
    this.calls.clear();
    this.withdraw();
    this.disconnect();
  }

  // ---- JSON-RPC ----

  private send(msg: object): void {
    if (this.child?.stdin?.writable) this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  }

  private request(method: string, params: object, onResult?: (result: any) => void): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.child) return reject(new Error('codex-acp に接続していません'));
      const id = ++this.nextId;
      this.calls.set(id, {
        resolve: (value) => {
          onResult?.(value);
          resolve(value);
        },
        reject,
      });
      this.send({ id, method, params });
    });
  }

  private onLine(line: string): void {
    let msg: { id?: number | string; method?: string; params?: any; result?: unknown; error?: { code: number; message: string } };
    try {
      msg = JSON.parse(line);
    } catch {
      return; // stdout に紛れたログ
    }
    if (msg.method === undefined) {
      const call = this.calls.get(msg.id as number);
      this.calls.delete(msg.id as number);
      if (msg.error) call?.reject(new RpcError(msg.error.code, msg.error.message));
      else call?.resolve(msg.result);
    } else if (msg.id !== undefined) {
      if (msg.method === 'session/request_permission') void this.onPermission(msg.id, msg.params);
      else this.send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
    } else if (msg.method === 'session/update') {
      // サブエージェントは別の session id で流れてくる。親の会話には混ぜない
      if (msg.params?.sessionId === this.sessionId) this.onUpdate(msg.params.update);
    } else if (msg.method === '$/cancel_request') {
      this.asking.get(msg.params?.requestId)?.abort();
    }
  }

  // ---- 指示とターン ----

  private async readPrompts(): Promise<void> {
    for await (const msg of this.options.prompt) {
      this.prompts.push(msg);
      if (!this.running) void this.runTurns();
    }
  }

  /** 溜まっている指示を順に送る。ターン中に届いた指示は次のターンになり、result は全部終わってから 1 回だけ出す。 */
  private async runTurns(): Promise<void> {
    this.running = true;
    const startedAt = Date.now();
    let subtype = 'success';
    for (let msg = this.prompts.shift(); msg && !this.closed; msg = this.prompts.shift()) {
      try {
        subtype = await this.turn(msg);
      } catch (err) {
        if (this.closed) break;
        subtype = 'error_during_execution';
        const auth = err instanceof RpcError && err.code === AUTH_REQUIRED;
        this.emit({
          type: 'system',
          subtype: 'local_command_output',
          content: auth
            ? `Codex にログインしていません。ターミナルで \`${CODEX_LOGIN}\` を実行してから、もう一度送ってください。`
            : `Codex: ${err instanceof Error ? err.message : String(err)}`,
        });
        // ログインし直した後の指示が新しい認証で始まるように、プロセスごとやり直す
        if (auth) this.disconnect();
      }
      this.endTurn();
    }
    this.running = false;
    const model = this.model();
    this.emit({
      type: 'result',
      subtype,
      duration_ms: Date.now() - startedAt,
      ...(model && this.usage.size > 0 ? { modelUsage: { [model]: { contextWindow: this.usage.size } } } : {}),
    });
  }

  private async turn(msg: SDKUserMessage): Promise<string> {
    await this.connect();
    this.emit({ type: 'system', subtype: 'init', session_id: this.sessionId, model: this.model(), permissionMode: this.mode });
    const content = msg.message.content;
    const prompt = (typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content).flatMap((b): object[] =>
      b.type === 'text'
        ? [{ type: 'text', text: b.text }]
        : b.type === 'image' && b.source.type === 'base64'
          ? [{ type: 'image', mimeType: b.source.media_type, data: b.source.data }]
          : [],
    );
    this.resumable = true;
    const res = await this.request('session/prompt', { sessionId: this.sessionId, prompt });
    // 停止と拒否はどちらも cancelled で終わる。利用者が自分で止めたものなので、エラーにはしない
    return res?.stopReason === 'end_turn' || res?.stopReason === 'cancelled' ? 'success' : String(res?.stopReason);
  }

  private endTurn(): void {
    this.withdraw();
    this.flush();
    // 実測: 拒否した編集には終わりの通知が来ない。実行中の表示を残さない
    for (const call of [...this.tools.values()]) this.finishTool(call, true);
  }

  // ---- 通知 → SDKMessage ----

  private emit(msg: object): void {
    this.out.push(msg as SDKMessage);
  }

  private emitAssistant(block: object): void {
    this.emit({
      type: 'assistant',
      message: { model: this.model() ?? undefined, content: [block], ...(this.usage.used > 0 ? { usage: { input_tokens: this.usage.used } } : {}) },
    });
  }

  private flush(): void {
    const block = this.block;
    this.block = null;
    if (!block?.text) return;
    this.emitAssistant(block.type === 'text' ? { type: 'text', text: block.text } : { type: 'thinking', thinking: block.text });
  }

  private onUpdate(update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const text = (update.content as { text?: unknown } | undefined)?.text;
        if (typeof text !== 'string') return;
        const type = update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'thinking';
        const id = update.messageId ?? null;
        if (this.block && (this.block.type !== type || this.block.id !== id)) this.flush();
        this.block ??= { type, id, text: '' };
        this.block.text += text;
        this.emit({
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: type === 'text' ? { type: 'text_delta', text } : { type: 'thinking_delta', thinking: text } },
        });
        return;
      }
      case 'tool_call':
      case 'tool_call_update':
        this.onTool(update as SessionUpdate & AcpToolCall);
        return;
      case 'plan':
        this.flush();
        this.emitAssistant({
          type: 'tool_use',
          id: randomUUID(),
          name: 'TodoWrite',
          input: { todos: (update.entries ?? []).map((e) => ({ content: e.content, status: e.status, activeForm: e.content })) },
        });
        return;
      case 'usage_update':
        this.usage = { used: update.used ?? 0, size: update.size ?? 0 };
        return;
      case 'config_option_update':
        this.config = update.configOptions ?? this.config;
        return;
      case 'available_commands_update':
        this.commands = (update.availableCommands ?? []).map((c) => ({
          name: c.name,
          description: c.description ?? '',
          argumentHint: c.input?.hint ?? '',
        }));
        this.emit({ type: 'system', subtype: 'commands_changed', commands: this.commands });
        return;
    }
  }

  private onTool(update: AcpToolCall): void {
    let call = this.tools.get(update.toolCallId);
    if (!call) {
      if (!update.title) return; // 終わった呼び出しへの追加の通知
      this.flush();
      call = { toolCallId: update.toolCallId, output: '', shown: false };
      this.tools.set(update.toolCallId, call);
    }
    const { _meta: meta, ...fields } = update;
    Object.assign(call, fields);
    const data = meta?.terminal_output_delta?.data ?? meta?.terminal_output?.data;
    if (typeof data === 'string' && call.output.length < OUTPUT_MAX) call.output += data;
    // 自動モードでは、すべての操作に安全確認 (Guardian) の呼び出しが付く。止められたときだけ見せる
    if (!call.toolCallId.startsWith('guardian_assessment:')) this.showTool(call);
    if (call.status === 'completed') this.finishTool(call, false);
    else if (call.status === 'failed') this.finishTool(call, true);
  }

  private showTool(call: AcpToolCall & { shown: boolean }): void {
    if (call.shown) return;
    call.shown = true;
    this.emitAssistant({ type: 'tool_use', id: call.toolCallId, ...toolUse(call) });
  }

  private finishTool(call: AcpToolCall & { output: string; shown: boolean }, isError: boolean): void {
    this.tools.delete(call.toolCallId);
    if (!call.shown && !isError) return;
    this.showTool(call);
    this.emit({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: call.toolCallId, content: call.output || contentText(call.content), is_error: isError }],
      },
    });
  }

  // ---- 許可 ----

  private async onPermission(id: number | string, params: { toolCall: AcpToolCall; options: PermissionOption[] }): Promise<void> {
    const cancelled = { outcome: { outcome: 'cancelled' } };
    const abort = new AbortController();
    this.asking.set(id, abort);
    // 編集の要求には差分が付かない。先に届いている呼び出しの内容と合わせて見せる
    const call = { ...this.tools.get(params.toolCall.toolCallId), ...params.toolCall };
    const { name, input } = toolUse(call);
    const always = pickOption(params.options, 'always');
    const description = [
      typeof input.file_path === 'string' ? input.file_path : contentText(call.content),
      // コマンドの「常に許可」はセッション限りではなく、Codex の規則として残る。何を許すのかを必ず見せる
      always && always.optionId !== 'allow_for_session' ? `常に許可 = ${always.name}` : '',
    ].filter(Boolean).join('\n');
    let result: PermissionResult | null = null;
    try {
      result = await this.options.canUseTool(name, input, {
        signal: abort.signal,
        toolUseID: call.toolCallId,
        requestId: String(id),
        ...(description ? { description } : {}),
        // 中身は使わない。「常に許可」を出すかどうかと、選ばれたかどうかだけを運ぶ
        suggestions: always ? [ALWAYS] : [],
      });
    } catch {
      // 答えを得られなかった = 取り消し
    }
    this.asking.delete(id);
    const option =
      result && !abort.signal.aborted
        ? pickOption(params.options, result.behavior !== 'allow' ? 'deny' : result.updatedPermissions?.length ? 'always' : 'allow')
        : null;
    this.send({ id, result: option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : cancelled });
  }

  /** 答え待ちの許可要求をすべて取り下げる。 */
  private withdraw(): void {
    for (const abort of this.asking.values()) abort.abort();
  }
}

const ALWAYS: PermissionUpdate = { type: 'addRules', rules: [], behavior: 'allow', destination: 'session' };
