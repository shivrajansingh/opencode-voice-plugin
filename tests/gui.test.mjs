import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { Voice } from '../dist/rpc.js';

const source = readFileSync(new URL('../gui/init.js', import.meta.url), 'utf8');
const wait = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSignal() {
  const listeners = new Set();
  return {
    Connect(callback) {
      listeners.add(callback);
      return {
        Connected: true,
        Disconnect() {
          listeners.delete(callback);
        },
      };
    },
    Once() {},
    Wait() {},
    Fire(...args) {
      for (const listener of [...listeners]) listener(...args);
    },
  };
}

function createHarness() {
  const state = {
    enabled: true,
    speaking: false,
    busy: false,
    orchestrator: true,
    orchestrating: false,
  };
  const rpcCalls = [];
  const eventSignals = new Map();
  const pills = new Map();
  const commands = new Map();
  const composer = [];
  let focused = false;
  let transcribeText = 'hello world';
  let routed = {
    id: 'ses_1',
    serverId: 'local',
    directory: '/project',
    busy: false,
    status: 'idle',
  };
  const audioHandles = [];
  let audioStopCalls = 0;
  let toastCount = 0;
  const taskErrors = [];

  const task = {
    signal: new AbortController().signal,
    spawn(fn, ...args) {
      try {
        const value = fn(...args);
        if (value && typeof value.then === 'function') {
          value.catch((error) => taskErrors.push(error));
        }
      } catch (error) {
        taskErrors.push(error);
      }
      return { cancel() {} };
    },
    delay() {
      return { cancel() {} };
    },
    wait() {
      return Promise.resolve(0);
    },
    cancel() {},
  };

  const Audio = {
    async StartCaptureAsync(opts) {
      const level = makeSignal();
      const handle = {
        opts,
        level,
        stopped: false,
        cancelled: false,
        bytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
        Level: level,
        async StopAsync() {
          handle.stopped = true;
          return handle.bytes;
        },
        Cancel() {
          handle.cancelled = true;
        },
        Recording() {
          return !handle.stopped && !handle.cancelled;
        },
      };
      audioHandles.push(handle);
      return handle;
    },
    Stop() {
      audioStopCalls += 1;
    },
    async PlayBytesAsync() {
      return true;
    },
  };

  const Server = {
    OnEvent(prefix) {
      if (!eventSignals.has(prefix)) eventSignals.set(prefix, makeSignal());
      return eventSignals.get(prefix);
    },
    async RpcAsync(rpcId, method, input, options) {
      rpcCalls.push({ rpcId, method, input, options });
      let output;
      if (method === 'status') {
        output = {
          enabled: state.enabled,
          voice: 'af_heart',
          speed: 1,
          speaking: state.speaking,
          busy: state.busy,
          orchestrator: state.orchestrator,
          orchestrating: state.orchestrating,
          player: 'afplay',
          modelReady: true,
          model: 'model',
          guiLoads: 1,
        };
      } else if (method === 'configure') {
        if (typeof input.enabled === 'boolean') state.enabled = input.enabled;
        output = { enabled: state.enabled };
      } else if (method === 'dictate') {
        output = { ok: true };
      } else if (method === 'transcribe') {
        output = { text: transcribeText };
      } else if (method === 'stop') {
        state.speaking = false;
        output = { stopped: true };
      } else if (method === 'playback') {
        output = { ok: true };
      } else if (method === 'prompt' || method === 'speak') {
        output = { ok: true };
      } else if (method === 'orchestrate') {
        output = { ok: true };
      } else if (method === 'audio') {
        output = { audio: '', rate: 1 };
      } else {
        output = {};
      }
      return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
    },
  };

  const Sessions = {
    Routed() {
      return routed;
    },
    Get(id, serverId) {
      return routed && routed.id === id && routed.serverId === serverId ? routed : null;
    },
    RoutedChanged: makeSignal(),
    Changed: makeSignal(),
  };

  const Composer = {
    InsertText(text) {
      composer.push(text);
    },
    Focus() {
      focused = true;
    },
  };

  const Toast = {
    Show() {
      toastCount += 1;
      return { Dismiss() {}, Update() {} };
    },
    Info() {
      toastCount += 1;
      return { Dismiss() {}, Update() {} };
    },
    Success() {
      toastCount += 1;
      return { Dismiss() {}, Update() {} };
    },
    Error() {
      toastCount += 1;
      return { Dismiss() {}, Update() {} };
    },
  };

  const disposing = makeSignal();
  const services = { Sessions, Server, Toast, Audio, Composer };
  let setup;

  const ctx = {
    options: { orchestratorTimeoutMs: 90000 },
    GetService(name) {
      if (!services[name]) throw new Error(`Missing service ${name}`);
      return services[name];
    },
    CreateSignal() {
      let version = 0;
      const signal = makeSignal();
      return {
        ...signal,
        Fire(...args) {
          version += 1;
          signal.Fire(...args);
        },
        Version() {
          return version;
        },
      };
    },
    AddComposerPill(spec) {
      pills.set(spec.id, spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddCommand(spec) {
      commands.set(spec.id, spec);
      return { Withdraw() {}, Refresh() {} };
    },
    Disposing: disposing,
  };

  const module = { exports: {} };
  const sandbox = {
    require(id) {
      if (id === '@opencode/plugin') {
        return {
          defineWindow(fn) {
            setup = fn;
            return { setup: fn };
          },
        };
      }
      throw new Error(`Unexpected require: ${id}`);
    },
    module,
    exports: module.exports,
    task,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
  };
  vm.runInNewContext(source, sandbox, { filename: 'gui/init.js' });
  assert.equal(typeof setup, 'function');
  setup(ctx);

  return {
    state,
    rpcCalls,
    eventSignals,
    pills,
    commands,
    composer,
    audioHandles,
    taskErrors,
    get focused() {
      return focused;
    },
    get audioStopCalls() {
      return audioStopCalls;
    },
    get toastCount() {
      return toastCount;
    },
    get routed() {
      return routed;
    },
    set routed(value) {
      routed = value;
    },
    set transcribeText(value) {
      transcribeText = value;
    },
    emit(prefix, data) {
      const signal = eventSignals.get(prefix);
      if (signal) signal.Fire({ type: prefix, data });
    },
    clickPill(id) {
      const pill = pills.get(id);
      assert.ok(pill, `pill ${id} exists`);
      pill.run({ sessionId: routed.id, directory: routed.directory });
    },
    label(id) {
      const pill = pills.get(id);
      assert.ok(pill, `pill ${id} exists`);
      const view = pill.show({ sessionId: routed.id, directory: routed.directory });
      return view && view.label;
    },
    dispose() {
      disposing.Fire('reload');
    },
  };
}

test('packages a psychoscript plugin.toml gui entrypoint', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.exports['./gui-experimental'], './gui/plugin.toml');
  assert.ok(pkg.files.includes('gui'));
  assert.ok(existsSync(new URL('../gui/plugin.toml', import.meta.url)));
  assert.ok(existsSync(new URL('../gui/init.js', import.meta.url)));
  assert.ok(existsSync(new URL('../gui/icons/voice-mic.svg', import.meta.url)));
  assert.ok(existsSync(new URL('../gui/icons/voice-speaker.svg', import.meta.url)));
  assert.ok(existsSync(new URL('../gui/icons/voice-speaker-off.svg', import.meta.url)));
  assert.ok(existsSync(new URL('../gui/icons/voice-wave.svg', import.meta.url)));
  const manifest = readFileSync(new URL('../gui/plugin.toml', import.meta.url), 'utf8');
  assert.match(manifest, /^id = "voice"$/m);
  assert.match(manifest, /^contract = "1\.21"$/m);
  assert.match(manifest, /^entry = "init\.js"$/m);
  assert.match(manifest, /capabilities = \["server-write", "microphone"\]/);
  assert.ok(Voice.methods.prompt);
});

test('registers three composer pills and five commands', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());
  await wait();
  assert.deepEqual([...h.pills.keys()], ['output', 'mic', 'conversation']);
  assert.equal(h.label('output'), 'Voice on');
  assert.equal(h.label('mic'), 'Dictate');
  assert.equal(h.label('conversation'), 'Conversation');
  assert.equal(h.pills.get('output').order, 9);
  assert.equal(h.pills.get('mic').order, 10);
  assert.equal(h.pills.get('conversation').order, 11);
  assert.deepEqual([...h.commands.keys()], ['talk', 'conversation', 'output', 'stop', 'test']);
  assert.equal(h.commands.get('talk').bind, 'mod+shift+m');
  assert.equal(h.commands.get('conversation').bind, 'mod+shift+u');
  assert.ok(h.rpcCalls.some((call) => call.method === 'status' && call.input.source === 'gui'));
  assert.deepEqual(h.taskErrors, []);
  h.dispose();
});

test('toggles spoken replies and sends configure', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());
  await wait();
  h.clickPill('output');
  await wait();
  assert.equal(h.state.enabled, false);
  assert.equal(h.label('output'), 'Voice off');
  const configure = h.rpcCalls.filter((call) => call.method === 'configure');
  assert.equal(configure.at(-1).input.enabled, false);
  h.clickPill('output');
  await wait();
  assert.equal(h.state.enabled, true);
  assert.equal(h.label('output'), 'Voice on');
  h.dispose();
});

test('dictates audio, sends wav to transcribe, and inserts text', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());
  await wait();
  h.clickPill('mic');
  await wait();
  assert.equal(h.audioHandles.length, 1);
  assert.equal(h.audioHandles[0].opts.format, 'pcm16');
  assert.equal(h.audioHandles[0].opts.sampleRate, 16000);
  assert.equal(h.label('mic'), 'Listening');
  assert.ok(h.rpcCalls.some((call) => call.method === 'dictate' && call.input.silent === true));

  h.audioHandles[0].level.Fire(0.08);
  await wait();
  h.clickPill('mic');
  await wait(60);

  assert.equal(h.audioHandles[0].stopped, true);
  const transcribe = h.rpcCalls.find((call) => call.method === 'transcribe');
  assert.ok(transcribe);
  assert.equal(transcribe.input.format, 'wav');
  const wav = Buffer.from(transcribe.input.audio, 'base64');
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString(), 'WAVE');
  assert.equal(wav.length, 44 + 8);
  assert.deepEqual(h.composer, ['hello world ']);
  assert.equal(h.focused, true);
  assert.equal(h.label('mic'), 'Dictate');
  assert.deepEqual(h.taskErrors, []);
  h.dispose();
});

test('conversation mode listens and stops speaking', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());
  await wait();
  h.clickPill('conversation');
  await wait();
  assert.equal(h.audioHandles.length, 1);
  assert.equal(h.label('conversation'), 'Listening');
  assert.ok(h.rpcCalls.some((call) => call.method === 'dictate' && call.input.silent === false));

  h.state.speaking = true;
  h.emit('rpc.opencode-voice-plugin.speech', { state: 'speaking' });
  await wait();
  assert.equal(h.label('conversation'), 'Speaking');
  assert.equal(h.label('output'), 'Voice on');

  h.clickPill('conversation');
  await wait();
  assert.equal(h.state.speaking, false);
  assert.ok(h.rpcCalls.some((call) => call.method === 'stop'));
  assert.equal(h.label('conversation'), 'Conversation');
  assert.deepEqual(h.taskErrors, []);
  h.dispose();
});

test('barge monitor starts while speaking and cancels when speech ends', async (t) => {
  const h = createHarness();
  t.after(() => h.dispose());
  await wait();
  h.clickPill('conversation');
  await wait();
  const captureCount = h.audioHandles.length;
  h.emit('rpc.opencode-voice-plugin.speech', { state: 'speaking' });
  await wait();
  assert.equal(h.label('conversation'), 'Speaking');
  assert.equal(h.audioHandles.length, captureCount + 1);
  assert.equal(h.audioHandles.at(-1).opts.maxSeconds, 300);
  h.emit('rpc.opencode-voice-plugin.speech', { state: 'idle' });
  await wait();
  assert.equal(h.audioHandles.at(-1).cancelled, true);
  assert.equal(h.label('conversation'), 'Conversation');
  assert.deepEqual(h.taskErrors, []);
  h.dispose();
});
