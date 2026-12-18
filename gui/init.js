const plugin = require("@opencode/plugin");

const RPC_ID = "opencode-voice-plugin";
const SPINNER = ["◐", "◓", "◑", "◒"];
const START_GRACE_MS = 7000;
const SILENCE_MS = 5000;
const MAX_CAPTURE_MS = 120000;
const SAMPLE_RATE = 16000;
const CHANNELS = 1;

const NOISE_WORD = /^(music|applause|laughter|noise|silence|inaudible|sound|sounds|beep|beeping)$/i;
const HALLUCINATION = /^(thank you for watching|thanks for watching|please subscribe.*|subtitles? by .*)$/i;

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function withTimeout(value, ms) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("timeout"));
    }, ms);
    Promise.resolve(value).then(
      (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      },
      (cause) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(cause);
      },
    );
  });
}

function messageOf(error) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && typeof error.message === "string") return error.message;
  return String(error);
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function speechWords(text) {
  const stripped = text
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/[\u266A\u266B\u266C\u2669]/g, " ")
    .replace(/[^A-Za-z0-9\u00C0-\u024F\u0400-\u04FF\u0600-\u06FF\u0900-\u097F\u4E00-\u9FFF'\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped || HALLUCINATION.test(stripped)) return [];
  return stripped.split(" ").filter((word) => word && !NOISE_WORD.test(word));
}

function usableSpeech(text) {
  return speechWords(text).length >= 2;
}

function asBytes(value) {
  if (!value || typeof value === "string") return null;
  if (typeof value.length !== "number") return null;
  if (typeof value.BYTES_PER_ELEMENT === "number") return value;
  try {
    return new Uint8Array(value);
  } catch {
    return null;
  }
}

function bytesToBase64(bytes) {
  const src = asBytes(bytes);
  if (!src || src.length === 0) return "";
  const chunks = [];
  const len = src.length;
  for (let start = 0; start < len; start += 3000) {
    const end = Math.min(len, start + 3000);
    let part = "";
    for (let index = start; index < end; index += 3) {
      const b0 = src[index] & 255;
      const has1 = index + 1 < len;
      const has2 = index + 2 < len;
      const b1 = has1 ? src[index + 1] & 255 : 0;
      const b2 = has2 ? src[index + 2] & 255 : 0;
      const triple = (b0 << 16) | (b1 << 8) | b2;
      part +=
        B64_CHARS.charAt((triple >> 18) & 63) +
        B64_CHARS.charAt((triple >> 12) & 63) +
        (has1 ? B64_CHARS.charAt((triple >> 6) & 63) : "=") +
        (has2 ? B64_CHARS.charAt(triple & 63) : "=");
    }
    chunks.push(part);
  }
  return chunks.join("");
}

function writeAscii(target, offset, text) {
  for (let index = 0; index < text.length; index += 1) {
    target[offset + index] = text.charCodeAt(index);
  }
}

function writeU16(target, offset, value) {
  target[offset] = value & 255;
  target[offset + 1] = (value >>> 8) & 255;
}

function writeU32(target, offset, value) {
  target[offset] = value & 255;
  target[offset + 1] = (value >>> 8) & 255;
  target[offset + 2] = (value >>> 16) & 255;
  target[offset + 3] = (value >>> 24) & 255;
}

function buildWavFromPcm(body) {
  const tail = asBytes(body);
  const bodyLen = tail ? tail.length - (tail.length % 2) : 0;
  if (bodyLen <= 0) return null;
  const out = new Uint8Array(44 + bodyLen);
  writeAscii(out, 0, "RIFF");
  writeU32(out, 4, 36 + bodyLen);
  writeAscii(out, 8, "WAVE");
  writeAscii(out, 12, "fmt ");
  writeU32(out, 16, 16);
  writeU16(out, 20, 1);
  writeU16(out, 22, CHANNELS);
  writeU32(out, 24, SAMPLE_RATE);
  writeU32(out, 28, SAMPLE_RATE * CHANNELS * 2);
  writeU16(out, 32, CHANNELS * 2);
  writeU16(out, 34, 16);
  writeAscii(out, 36, "data");
  writeU32(out, 40, bodyLen);
  for (let index = 0; index < bodyLen; index += 1) out[44 + index] = tail[index];
  return out;
}

function eventPayload(event) {
  const data = event && event.data;
  if (!data || typeof data !== "object") return {};
  if (
    data.data &&
    typeof data.data === "object" &&
    data.state === undefined &&
    data.text === undefined
  ) {
    return data.data;
  }
  return data;
}

function rpcErrorText(res, body) {
  if (body && typeof body === "object") {
    const err = body.error;
    if (typeof err === "string" && err) return err;
    if (err && typeof err === "object") {
      if (typeof err.message === "string" && err.message) return err.message;
      if (typeof err.type === "string" && err.type) return err.type;
    }
    if (typeof body.message === "string" && body.message) return body.message;
    if (typeof body._tag === "string" && body._tag) return body._tag;
  }
  if (res && typeof res.error === "string" && res.error) return res.error;
  if (res && typeof res.text === "string" && res.text) return res.text.slice(0, 300);
  return "Voice request failed";
}

module.exports = plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions");
  const Server = ctx.GetService("Server");
  const Toast = ctx.GetService("Toast");
  const Audio = ctx.GetService("Audio");
  const Composer = ctx.GetService("Composer");

  const changed = ctx.CreateSignal();

  let disposed = false;
  let mode = "idle";
  let conversation = false;
  let conversationProject = "";
  let output = true;
  let outputBusy = false;
  let error = "";
  let starting = false;
  let startingKind = "conversation";
  let tick = 0;

  let captureActive = false;
  let capKind = "conversation";
  let capProject = "";
  let capHandle = null;
  let capLevelConn = null;
  let capSilenceTimer = 0;
  let capStopping = false;
  let capDiscard = false;
  let capStartedAt = 0;
  let capSpeechStarted = false;
  let capSpeechStartedAt = 0;
  let capLastVoiceAt = 0;
  let capLevel = 0;
  let capLevelAt = 0;
  let capServerId = "";
  let capDirectory = "";

  let turnActive = false;
  let turnToken = 0;
  let listenTimer = 0;
  let scopeCheckTimer = 0;
  let lastProjectKey = "";

  const spinner = () => SPINNER[Math.floor(tick / 2) % SPINNER.length] || "◐";

  function rpcTimeoutFor(method) {
    if (method === "transcribe") return 180;
    return 20;
  }

  async function rpc(method, input, session, extraOptions) {
    const opts = {};
    if (session && session.serverId) opts.server = session.serverId;
    if (session && session.directory) opts.directory = session.directory;
    if (extraOptions) {
      const keys = Object.keys(extraOptions);
      for (let index = 0; index < keys.length; index += 1) {
        const key = keys[index];
        if (extraOptions[key] !== undefined) opts[key] = extraOptions[key];
      }
    }
    if (opts.timeout === undefined) opts.timeout = rpcTimeoutFor(method);
    const useOpts = Object.keys(opts).length > 0 ? opts : undefined;
    const res = await Server.RpcAsync(RPC_ID, method, input || {}, useOpts);
    const body = res && res.json;
    if (!res || !res.ok) throw new Error(rpcErrorText(res, body));
    if (body && typeof body === "object") {
      if (body.output !== undefined) return body.output;
      if (body.data && typeof body.data === "object" && body.data.output !== undefined) {
        return body.data.output;
      }
      return body;
    }
    return body;
  }

  function notify(message, variant) {
    const tone = variant || "default";
    try {
      Toast.Show({
        title: "Voice",
        description: message,
        variant: tone === "success" ? "success" : tone === "error" ? "error" : "default",
        duration: tone === "error" ? 8 : 4,
      });
    } catch (cause) {
      console.error("[voice] toast failed", cause);
    }
  }

  function currentSession() {
    try {
      return Sessions.Routed() || null;
    } catch {
      return null;
    }
  }

  function snapshotSession(session) {
    if (!session) return null;
    return { id: session.id, serverId: session.serverId, directory: session.directory };
  }

  function projectKey(session) {
    if (!session || !session.serverId || !session.directory) return "";
    return session.serverId + "\n" + session.directory;
  }

  function setMode(next) {
    if (mode === next) return;
    mode = next;
    changed.Fire();
  }

  function conversationActive() {
    const scope = conversationProject;
    return conversation && scope !== "" && projectKey(currentSession()) === scope;
  }

  function projectMovedFrom(project) {
    const current = projectKey(currentSession());
    return current !== "" && current !== project;
  }

  function maybeListen(delayMs) {
    if (disposed || !conversation) return;
    const wait = typeof delayMs === "number" ? delayMs : 700;
    if (listenTimer) clearTimeout(listenTimer);
    listenTimer = setTimeout(() => {
      listenTimer = 0;
      if (disposed || !conversation) return;
      const scope = conversationProject;
      if (!scope) return;
      const key = projectKey(currentSession());
      if (key === "") {
        maybeListen(500);
        return;
      }
      if (key !== scope) return;
      if (turnActive || captureActive || capStopping || starting) return;
      if (mode !== "idle") return;
      task.spawn(() => startListening("conversation"));
    }, wait);
  }

  function checkConversationScope() {
    if (disposed || !conversation) return;
    const scope = conversationProject;
    if (!scope) return;
    const key = projectKey(currentSession());
    if (key === "") return;
    if (key !== scope) {
      if (scopeCheckTimer) return;
      scopeCheckTimer = setTimeout(() => {
        scopeCheckTimer = 0;
        if (disposed || !conversation || conversationProject !== scope) return;
        const latest = projectKey(currentSession());
        if (latest === "" || latest === scope) return;
        conversation = false;
        conversationProject = "";
        changed.Fire();
        task.spawn(() => stopCapture(true));
        turnActive = false;
        turnToken += 1;
        void rpc("stop", {}, currentSession()).catch(() => {});
        if (mode === "speaking" || mode === "working") setMode("idle");
        notify("Conversation mode stopped. It runs in one project at a time.", "default");
      }, 600);
      return;
    }
    if (scopeCheckTimer) {
      clearTimeout(scopeCheckTimer);
      scopeCheckTimer = 0;
    }
    if (!turnActive && !captureActive && !capStopping && !starting && mode === "idle") {
      maybeListen(300);
    }
  }

  function onSessionChanged() {
    const key = projectKey(currentSession());
    if (key === lastProjectKey) return;
    lastProjectKey = key;
    checkConversationScope();
  }

  function checkCapture() {
    if (!captureActive || disposed) return;
    const now = Date.now();
    const rms = now - capLevelAt < 500 ? capLevel : 0;
    if (rms > 0.02) {
      if (!capSpeechStarted) capSpeechStartedAt = now;
      capSpeechStarted = true;
      capLastVoiceAt = now;
    }
    if (!capSpeechStarted) {
      if (capKind === "conversation") {
        if (now - capStartedAt > MAX_CAPTURE_MS) void stopCapture(true);
      } else if (now - capStartedAt > START_GRACE_MS) {
        void stopCapture(true);
      }
      return;
    }
    if (now - capLastVoiceAt > SILENCE_MS) {
      void stopCapture(false);
      return;
    }
    if (now - capSpeechStartedAt > MAX_CAPTURE_MS) void stopCapture(false);
  }

  function activateCapture(handle, kind, sessionSnapshot) {
    capHandle = handle;
    capKind = kind;
    const session = sessionSnapshot || currentSession();
    capProject = projectKey(session);
    capServerId = session && session.serverId ? session.serverId : "";
    capDirectory = session && session.directory ? session.directory : "";
    capDiscard = false;
    capStopping = false;
    captureActive = true;
    capStartedAt = Date.now();
    capSpeechStarted = false;
    capSpeechStartedAt = 0;
    capLastVoiceAt = capStartedAt;
    capLevel = 0;
    capLevelAt = 0;
    try {
      capLevelConn = handle.Level.Connect((level) => {
        capLevel = typeof level === "number" && Number.isFinite(level) ? level : 0;
        capLevelAt = Date.now();
      });
    } catch (cause) {
      capLevelConn = null;
      console.error("[voice] level meter unavailable", cause);
    }
    capSilenceTimer = setInterval(() => {
      checkCapture();
    }, 100);
    setMode("listening");
    changed.Fire();
  }

  async function stopCapture(discard) {
    if (discard) capDiscard = true;
    if (capStopping) return;
    if (!captureActive && !capHandle) {
      capDiscard = false;
      if (discard && mode !== "speaking" && mode !== "working") setMode("idle");
      return;
    }
    capStopping = true;
    captureActive = false;
    if (capSilenceTimer) {
      clearInterval(capSilenceTimer);
      capSilenceTimer = 0;
    }
    if (capLevelConn) {
      try {
        capLevelConn.Disconnect();
      } catch {}
      capLevelConn = null;
    }
    const handle = capHandle;
    capHandle = null;
    const discardNow = capDiscard;
    const kind = capKind;
    const project = capProject;
    const route = { serverId: capServerId, directory: capDirectory };
    if (discardNow) {
      capDiscard = false;
      if (handle) {
        try {
          handle.Cancel();
        } catch {}
      }
      capStopping = false;
      if (mode !== "speaking" && mode !== "working") setMode("idle");
      maybeListen();
      return;
    }
    let bytes = null;
    if (handle) {
      try {
        bytes = await handle.StopAsync();
      } catch (cause) {
        console.error("[voice] stop capture failed", cause);
      }
    }
    capStopping = false;
    if (disposed) return;
    if (capDiscard) {
      capDiscard = false;
      if (mode !== "speaking" && mode !== "working") setMode("idle");
      maybeListen();
      return;
    }
    const wav = buildWavFromPcm(bytes);
    if (!wav) {
      setMode("idle");
      maybeListen();
      return;
    }
    await transcribeWav(wav, kind, project, route);
  }

  async function transcribeWav(wav, kind, project, route) {
    if (disposed) return;
    if (!wav || wav.length === 0) {
      setMode("idle");
      maybeListen();
      return;
    }
    if (kind === "conversation") {
      if (projectMovedFrom(project)) {
        setMode("idle");
        notify("Voice input was discarded because the project changed.", "default");
        return;
      }
      if (!conversation) {
        setMode("idle");
        return;
      }
    }
    setMode("transcribing");
    error = "";
    try {
      const audio = bytesToBase64(wav);
      if (disposed) return;
      const result = await rpc("transcribe", { audio, format: "wav" }, route);
      if (disposed) return;
      const text = result && typeof result.text === "string" ? result.text.trim() : "";
      if (!usableSpeech(text)) {
        setMode("idle");
        notify("No speech was detected.", "default");
        maybeListen();
        return;
      }
      if (kind === "conversation") {
        if (projectMovedFrom(project)) {
          setMode("idle");
          notify("Voice input was discarded because the project changed.", "default");
          return;
        }
        if (!conversation) {
          setMode("idle");
          return;
        }
      }
      changed.Fire();
      if (kind === "conversation") {
        await sendPrompt(text);
      } else {
        try {
          Composer.InsertText(text + " ");
          Composer.Focus();
        } catch (cause) {
          console.error("[voice] composer insert failed", cause);
        }
        setMode("idle");
        notify(text, "success");
      }
    } catch (cause) {
      setMode("idle");
      error = messageOf(cause);
      changed.Fire();
      notify("Transcription failed: " + error, "error");
      if (kind === "conversation" && conversation) maybeListen(1500);
    }
  }

  function endTurn() {
    turnActive = false;
    if (mode === "working" || mode === "speaking") setMode("idle");
    if (conversation) maybeListen();
  }

  async function waitForTurn(session) {
    const token = turnToken;
    const startedAt = Date.now();
    let sawBusy = false;
    let idleSince = 0;
    for (let attempt = 0; attempt < 900; attempt += 1) {
      await delay(500);
      if (disposed || token !== turnToken || !turnActive) return;
      let live = null;
      try {
        live = Sessions.Get(session.id, session.serverId);
      } catch {
        live = null;
      }
      if (!live) continue;
      const status = live.status;
      const busy =
        !!live.busy ||
        status === "busy" ||
        status === "waiting-permission" ||
        status === "waiting-question";
      if (busy) {
        sawBusy = true;
        idleSince = 0;
        continue;
      }
      if (!sawBusy && Date.now() - startedAt < 2500) continue;
      if (!idleSince) idleSince = Date.now();
      let speaking = false;
      let serverBusy = false;
      try {
        const value = await rpc("status", { source: "turn" }, session, { timeout: 8 });
        speaking = !!(value && value.speaking);
        serverBusy = !!(value && value.busy);
      } catch {}
      if (disposed || token !== turnToken || !turnActive) return;
      if (speaking || serverBusy) {
        if (speaking && mode !== "speaking") {
          setMode("speaking");
        }
        idleSince = 0;
        continue;
      }
      if (mode === "speaking") {
        endTurn();
        return;
      }
      const settleMs = output ? 2500 : 400;
      if (Date.now() - idleSince >= settleMs) {
        endTurn();
        return;
      }
    }
    endTurn();
  }

  async function sendPrompt(text) {
    const session = currentSession();
    if (!session) {
      setMode("idle");
      notify("Open a session before using voice mode.", "default");
      if (conversation) maybeListen(500);
      return;
    }
    const snapshot = snapshotSession(session);
    turnToken += 1;
    turnActive = true;
    setMode("working");
    try {
      await rpc("prompt", { sessionID: snapshot.id, text }, snapshot);
      task.spawn(() => waitForTurn(snapshot));
    } catch (cause) {
      turnActive = false;
      setMode("idle");
      notify("Could not send the transcript: " + messageOf(cause), "error");
    }
  }

  function handleSpeechEvent(data) {
    if (disposed) return;
    const state = data && data.state;
    if (state === "speaking") {
      if (captureActive) {
        const kind = capKind;
        task.spawn(() => stopCapture(true));
        if (kind === "dictation") {
          notify("Recording stopped because a reply started speaking.", "default");
        }
      }
      if (mode !== "speaking") setMode("speaking");
      return;
    }
    if (state === "idle") {
      if (mode === "speaking") {
        turnActive = false;
        setMode("idle");
        maybeListen();
      }
    }
  }

  async function stopSpeaking() {
    const wasSpeaking = mode === "speaking";
    if (wasSpeaking) {
      turnActive = false;
      turnToken += 1;
    }
    try {
      await rpc("stop", {}, currentSession());
    } catch {}
    if (wasSpeaking && (mode === "speaking" || mode === "working")) setMode("idle");
    maybeListen(200);
  }

  async function interruptForDictation() {
    turnActive = false;
    turnToken += 1;
    try {
      await rpc("stop", {}, currentSession());
    } catch {}
    if (mode === "speaking" || mode === "working") setMode("idle");
    await delay(120);
    if (!disposed) await startListening("dictation");
  }

  function toggleMic() {
    if (starting) return;
    if (captureActive) {
      if (capKind === "conversation") {
        conversation = false;
        conversationProject = "";
        changed.Fire();
        task.spawn(() => stopCapture(true));
      } else {
        task.spawn(() => stopCapture(false));
      }
      return;
    }
    if (mode === "speaking" || mode === "working") {
      task.spawn(() => interruptForDictation());
      return;
    }
    conversation = false;
    conversationProject = "";
    changed.Fire();
    task.spawn(() => startListening("dictation"));
  }

  function toggleConversation() {
    const session = currentSession();
    const scope = projectKey(session);
    const activeHere = conversation && scope !== "" && conversationProject === scope;
    if (activeHere) {
      const wasActive = mode === "speaking" || mode === "working";
      conversation = false;
      conversationProject = "";
      changed.Fire();
      task.spawn(() => stopCapture(true));
      if (wasActive) {
        turnActive = false;
        turnToken += 1;
        void rpc("stop", {}, session).catch(() => {});
        if (mode === "speaking" || mode === "working") setMode("idle");
      }
      notify("Conversation mode off.", "default");
      return;
    }
    if (!scope) {
      notify("Open a project before using conversation mode.", "default");
      return;
    }
    if (conversation) {
      void rpc("stop", {}, session).catch(() => {});
      task.spawn(() => stopCapture(true));
      turnActive = false;
      turnToken += 1;
      if (mode === "speaking" || mode === "working") setMode("idle");
    }
    if (captureActive && capKind === "dictation") {
      task.spawn(() => stopCapture(true));
    }
    conversationProject = scope;
    conversation = true;
    changed.Fire();
    notify(
      output ? "Conversation mode on. Speak naturally." : "Conversation mode on. Spoken replies are muted.",
      output ? "success" : "default",
    );
    if (mode === "idle" && !captureActive && !capStopping && !starting) {
      task.spawn(() => startListening("conversation"));
    }
  }

  async function startListening(kind) {
    if (disposed || starting || captureActive || capStopping) return;
    if (kind === "conversation" && !conversationActive()) return;
    if (mode === "transcribing" || mode === "speaking" || mode === "working") return;
    const session = currentSession();
    if (!session) {
      if (kind === "conversation") maybeListen(500);
      else notify("Open a session before using voice mode.", "default");
      return;
    }
    const snapshot = snapshotSession(session);
    starting = true;
    startingKind = kind;
    error = "";
    changed.Fire();
    try {
      let liveSession = null;
      try {
        liveSession = Sessions.Get(snapshot.id, snapshot.serverId) || session;
      } catch {
        liveSession = session;
      }
      const status = liveSession && liveSession.status;
      const busy =
        !!liveSession &&
        (!!liveSession.busy ||
          status === "busy" ||
          status === "waiting-permission" ||
          status === "waiting-question");
      if (disposed) return;
      if (busy) {
        if (kind === "conversation") maybeListen(1200);
        else notify("Wait until the current turn finishes.", "default");
        return;
      }
      let speechActive = false;
      try {
        const value = await withTimeout(rpc("status", { source: "check" }, snapshot), 3000);
        speechActive = !!(value && (value.speaking || value.busy));
      } catch {}
      if (disposed) return;
      if (speechActive) {
        if (kind === "conversation") maybeListen(800);
        else notify("Wait until the spoken reply finishes.", "default");
        return;
      }
      try {
        await withTimeout(
          rpc("dictate", { sessionID: snapshot.id, silent: kind === "dictation" }, snapshot),
          3000,
        );
      } catch {}
      if (disposed) return;
      if (mode === "speaking" || mode === "working" || (kind === "conversation" && !conversationActive())) {
        if (kind === "conversation") maybeListen(800);
        return;
      }
      const handle = await Audio.StartCaptureAsync({
        sampleRate: SAMPLE_RATE,
        channels: CHANNELS,
        format: "pcm16",
        maxSeconds: Math.round(MAX_CAPTURE_MS / 1000),
      });
      if (!handle) throw new Error("Microphone capture is unavailable.");
      if (
        disposed ||
        task.signal.aborted ||
        mode === "speaking" ||
        mode === "working" ||
        capStopping ||
        (kind === "conversation" && !conversationActive())
      ) {
        try {
          handle.Cancel();
        } catch {}
        if (kind === "conversation") maybeListen(800);
        return;
      }
      starting = false;
      startingKind = kind;
      activateCapture(handle, kind, snapshot);
    } catch (cause) {
      captureActive = false;
      setMode("idle");
      notify("Microphone unavailable: " + messageOf(cause), "error");
    } finally {
      if (starting) starting = false;
      changed.Fire();
    }
  }

  async function toggleOutput() {
    if (outputBusy) return;
    const next = !output;
    outputBusy = true;
    changed.Fire();
    try {
      const result = await rpc("configure", { enabled: next }, currentSession());
      output = !!result.enabled;
      changed.Fire();
      if (!result.enabled) {
        await rpc("stop", {}, currentSession()).catch(() => {});
        if (mode === "speaking" || mode === "working") {
          turnActive = false;
          turnToken += 1;
          setMode("idle");
          maybeListen();
        }
      }
      notify(result.enabled ? "Spoken replies on." : "Spoken replies off.", result.enabled ? "success" : "default");
    } catch (cause) {
      notify("Could not change voice output: " + messageOf(cause), "error");
    } finally {
      outputBusy = false;
      changed.Fire();
    }
  }

  async function speakTest() {
    try {
      await rpc("configure", { enabled: true }, currentSession());
      output = true;
      changed.Fire();
      await rpc("speak", { text: "Voice is ready. Talk to me whenever you like." }, currentSession());
    } catch (cause) {
      notify("Could not speak: " + messageOf(cause), "error");
    }
  }

  Server.OnEvent("rpc.opencode-voice-plugin.speech").Connect((event) => {
    handleSpeechEvent(eventPayload(event));
  });
  Sessions.RoutedChanged.Connect(() => {
    onSessionChanged();
  });
  Sessions.Changed.Connect(() => {
    onSessionChanged();
  });
  lastProjectKey = projectKey(currentSession());

  ctx.AddComposerPill({
    id: "output",
    order: 9,
    show: () => {
      if (outputBusy) {
        return {
          label: spinner() + " Voice",
          icon: "voice-speaker",
          tone: "warning",
          title: "Spoken replies: updating",
        };
      }
      const view = {
        label: output ? "Voice on" : "Voice off",
        icon: output ? "voice-speaker" : "voice-speaker-off",
        title: output ? "Spoken replies on. Click to mute." : "Spoken replies off. Click to turn on.",
      };
      if (!output) view.tone = "warning";
      return view;
    },
    run: () => {
      task.spawn(() => toggleOutput());
    },
  });

  ctx.AddComposerPill({
    id: "mic",
    order: 10,
    show: () => {
      const loading = (starting && startingKind === "dictation") || (mode === "transcribing" && capKind === "dictation");
      if (loading) {
        const label =
          mode === "transcribing" && capKind === "dictation"
            ? spinner() + " Transcribing"
            : spinner() + " Starting";
        return {
          label,
          icon: "voice-mic",
          tone: "warning",
          title: mode === "transcribing" && capKind === "dictation" ? "Dictate: transcribing" : "Dictate: starting",
        };
      }
      if (mode === "listening" && capKind === "dictation") {
        return {
          label: "Listening",
          icon: "voice-mic",
          tone: "danger",
          title: "Dictate: listening",
        };
      }
      const view = {
        label: "Dictate",
        icon: "voice-mic",
        title: error ? "Dictate error: " + error : "Dictate a message",
      };
      if (error) view.tone = "danger";
      return view;
    },
    run: () => {
      if (error) {
        error = "";
        changed.Fire();
        return;
      }
      toggleMic();
    },
  });

  ctx.AddComposerPill({
    id: "conversation",
    order: 11,
    show: () => {
      const loading =
        (starting && startingKind === "conversation") ||
        (mode === "transcribing" && capKind === "conversation") ||
        mode === "working";
      if (loading) {
        let label = spinner() + " Starting";
        if (mode === "working") label = spinner() + " Working";
        else if (mode === "transcribing") label = spinner() + " Transcribing";
        return {
          label,
          icon: "voice-wave",
          tone: "warning",
          title: "Voice conversation mode",
        };
      }
      if (mode === "speaking") {
        return {
          label: "Speaking",
          icon: "voice-wave",
          tone: "success",
          title: "Stop speaking",
        };
      }
      if (mode === "listening" && capKind === "conversation") {
        return {
          label: "Listening",
          icon: "voice-wave",
          tone: "danger",
          title: "Voice conversation mode",
        };
      }
      return {
        label: "Conversation",
        icon: "voice-wave",
        title: conversation ? "Voice conversation mode" : "Start voice conversation mode",
      };
    },
    run: () => {
      if (mode === "speaking") {
        task.spawn(() => stopSpeaking());
        return;
      }
      toggleConversation();
    },
  });

  ctx.AddCommand({
    id: "talk",
    title: "Voice: talk now",
    description: "Record one spoken request and put it in the composer",
    keywords: "voice microphone speech dictate",
    bind: "mod+shift+m",
    section: "prompt",
    editable: true,
    run: () => {
      toggleMic();
    },
  });

  ctx.AddCommand({
    id: "conversation",
    title: "Voice: toggle conversation mode",
    description: "Listen, transcribe, send, and speak replies in a loop",
    keywords: "voice conversation hands free",
    bind: "mod+shift+u",
    section: "prompt",
    editable: true,
    run: () => {
      toggleConversation();
    },
  });

  ctx.AddCommand({
    id: "output",
    title: "Voice: toggle spoken replies",
    description: "Turn automatic reading of answers on or off",
    keywords: "voice mute unmute speak",
    run: () => {
      task.spawn(() => toggleOutput());
    },
  });

  ctx.AddCommand({
    id: "stop",
    title: "Voice: stop speaking",
    description: "Stop the current spoken reply",
    keywords: "voice stop silence",
    run: () => {
      task.spawn(() => stopSpeaking());
    },
  });

  ctx.AddCommand({
    id: "test",
    title: "Voice: speak a test sentence",
    description: "Check that Kokoro playback works",
    keywords: "voice test audio",
    run: () => {
      task.spawn(() => speakTest());
    },
  });

  const spinnerTimer = setInterval(() => {
    if (disposed) return;
    if (starting || mode === "transcribing" || mode === "working" || outputBusy) {
      tick += 1;
      changed.Fire();
    }
  }, 150);

  const statusTimer = setInterval(() => {
    if (disposed) return;
    const session = currentSession();
    if (!session) return;
    if (mode !== "idle" && mode !== "speaking") return;
    const snapshot = snapshotSession(session);
    task.spawn(async () => {
      try {
        const value = await rpc("status", { source: "gui-poll" }, snapshot, { timeout: 8 });
        if (disposed) return;
        const active = !!value.speaking || !!value.busy;
        if (!active && mode === "speaking") {
          turnActive = false;
          setMode("idle");
          maybeListen();
        } else if (!!value.speaking && mode === "idle") {
          setMode("speaking");
        }
      } catch {}
    });
  }, 2000);

  task.spawn(async () => {
    try {
      const status = await rpc("status", { source: "gui" }, currentSession());
      if (disposed) return;
      output = !!status.enabled;
      if (status.speaking && mode === "idle") {
        mode = "speaking";
      }
      changed.Fire();
      if (!status.modelReady) {
        notify("Local transcription is not ready. Check the Whisper model.", "default");
      }
    } catch (cause) {
      console.error("[voice] initial status failed", cause);
    }
  });

  ctx.Disposing.Connect(() => {
    if (disposed) return;
    disposed = true;
    clearInterval(spinnerTimer);
    clearInterval(statusTimer);
    if (listenTimer) {
      clearTimeout(listenTimer);
      listenTimer = 0;
    }
    if (scopeCheckTimer) {
      clearTimeout(scopeCheckTimer);
      scopeCheckTimer = 0;
    }
    if (capSilenceTimer) {
      clearInterval(capSilenceTimer);
      capSilenceTimer = 0;
    }
    if (capLevelConn) {
      try {
        capLevelConn.Disconnect();
      } catch {}
      capLevelConn = null;
    }
    if (capHandle) {
      try {
        capHandle.Cancel();
      } catch {}
      capHandle = null;
    }
  });
});
