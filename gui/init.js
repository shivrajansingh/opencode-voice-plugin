const plugin = require("@opencode/plugin");

const RPC_ID = "opencode-voice-plugin";
const SPINNER = ["◐", "◓", "◑", "◒"];
const START_GRACE_MS = 7000;
const SILENCE_MS = 5000;
const MAX_CAPTURE_MS = 120000;
const SAMPLE_RATE = 16000;
const CHANNELS = 1;
const BARGE_TAIL_SECONDS = 1.5;

const NOISE_WORD = /^(music|applause|laughter|noise|silence|inaudible|sound|sounds|beep|beeping)$/i;
const HALLUCINATION = /^(thank you for watching|thanks for watching|please subscribe.*|subtitles? by .*)$/i;

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LOOKUP = [];
for (let index = 0; index < 128; index += 1) B64_LOOKUP[index] = -1;
for (let index = 0; index < B64_CHARS.length; index += 1) B64_LOOKUP[B64_CHARS.charCodeAt(index)] = index;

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

function base64ToBytes(text) {
  if (typeof text !== "string" || !text) return null;
  let clean = "";
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 61 || (code < 128 && B64_LOOKUP[code] >= 0)) clean += text.charAt(index);
  }
  if (!clean) return null;
  let padding = 0;
  if (clean.charCodeAt(clean.length - 1) === 61) padding += 1;
  if (clean.length > 1 && clean.charCodeAt(clean.length - 2) === 61) padding += 1;
  const outLen = Math.floor((clean.length * 3) / 4) - padding;
  if (outLen <= 0) return null;
  const out = new Uint8Array(outLen);
  let outPos = 0;
  for (let index = 0; index < clean.length; index += 4) {
    const c0 = B64_LOOKUP[clean.charCodeAt(index)] || 0;
    const c1 = index + 1 < clean.length ? B64_LOOKUP[clean.charCodeAt(index + 1)] || 0 : 0;
    const c2 = index + 2 < clean.length ? B64_LOOKUP[clean.charCodeAt(index + 2)] : -1;
    const c3 = index + 3 < clean.length ? B64_LOOKUP[clean.charCodeAt(index + 3)] : -1;
    const triple = (c0 << 18) | (c1 << 12) | ((c2 > 0 ? c2 : 0) << 6) | (c3 > 0 ? c3 : 0);
    if (outPos < outLen) out[outPos++] = (triple >> 16) & 255;
    if (outPos < outLen) out[outPos++] = (triple >> 8) & 255;
    if (outPos < outLen) out[outPos++] = triple & 255;
  }
  return out;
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

function buildWavFromPcm(prefix, body) {
  const head = asBytes(prefix);
  const tail = asBytes(body);
  const prefixLen = head ? head.length - (head.length % 2) : 0;
  const bodyLen = tail ? tail.length - (tail.length % 2) : 0;
  const dataLen = prefixLen + bodyLen;
  if (dataLen <= 0) return null;
  const out = new Uint8Array(44 + dataLen);
  writeAscii(out, 0, "RIFF");
  writeU32(out, 4, 36 + dataLen);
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
  writeU32(out, 40, dataLen);
  let position = 44;
  for (let index = 0; index < prefixLen; index += 1) out[position + index] = head[index];
  position += prefixLen;
  for (let index = 0; index < bodyLen; index += 1) out[position + index] = tail[index];
  return out;
}

function tailPcm(bytes, seconds) {
  const source = asBytes(bytes);
  if (!source || source.length < 2) return null;
  const aligned = source.length - (source.length % 2);
  const maxBytes = Math.floor(seconds * SAMPLE_RATE * CHANNELS * 2);
  const usableMax = maxBytes - (maxBytes % 2);
  const length = Math.min(aligned, usableMax);
  if (length <= 0) return null;
  const out = new Uint8Array(length);
  const start = aligned - length;
  for (let index = 0; index < length; index += 1) out[index] = source[start + index];
  return out;
}

function clientSpeechChunks(text) {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  const sentences = cleaned.match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) || [cleaned];
  const chunks = [];
  let current = "";
  for (let index = 0; index < sentences.length; index += 1) {
    let sentence = sentences[index].trim();
    while (sentence.length > 240) {
      if (current) {
        chunks.push(current.trim());
        current = "";
      }
      chunks.push(sentence.slice(0, 240).trim());
      sentence = sentence.slice(240).trim();
    }
    if (!sentence) continue;
    const joined = current ? current + " " + sentence : sentence;
    if (joined.length > 240) {
      if (current) chunks.push(current.trim());
      current = sentence;
    } else {
      current = joined;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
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

  const options = ctx.options || {};
  const configuredTimeout = Number(options.orchestratorTimeoutMs);
  const orchestratorTimeoutSeconds = Math.min(
    300,
    Math.max(120, Math.ceil((Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 90000) / 1000) + 30),
  );

  const changed = ctx.CreateSignal();

  let disposed = false;
  let mode = "idle";
  let conversation = false;
  let conversationProject = "";
  let output = true;
  let orchestratorOn = false;
  let outputBusy = false;
  let heard = "";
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
  let capPrefix = null;
  let capStartedAt = 0;
  let capSpeechStarted = false;
  let capSpeechStartedAt = 0;
  let capLastVoiceAt = 0;
  let capLevel = 0;
  let capLevelAt = 0;
  let capServerId = "";
  let capDirectory = "";

  let clientPlaying = false;
  let clientToken = 0;
  let clientQueue = [];
  let clientAudioDone = null;

  let bargeGen = 0;
  let bargeStarting = false;
  let bargeActive = false;
  let bargeTransition = false;
  let bargeHandle = null;
  let bargeLevelConn = null;
  let bargeTimer = 0;
  let bargeLevel = 0;
  let bargeLevelAt = 0;
  let bargeStartedAt = 0;
  let bargeCalibrated = false;
  let bargeBaselinePeak = 0;
  let bargeThreshold = 0.04;
  let bargeLoudFrames = 0;

  let turnActive = false;
  let turnToken = 0;
  let listenTimer = 0;
  let scopeCheckTimer = 0;
  let lastProjectKey = "";

  const spinner = () => SPINNER[Math.floor(tick / 2) % SPINNER.length] || "◐";

  function rpcTimeoutFor(method) {
    if (method === "orchestrate") return orchestratorTimeoutSeconds;
    if (method === "transcribe") return 180;
    if (method === "audio") return 90;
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

  function captureRoute() {
    return { serverId: capServerId, directory: capDirectory };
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
      if (disposed || !conversation || bargeTransition) return;
      const scope = conversationProject;
      if (!scope) return;
      const key = projectKey(currentSession());
      if (key === "") {
        maybeListen(500);
        return;
      }
      if (key !== scope) return;
      if (turnActive || captureActive || capStopping || starting || bargeActive || bargeStarting) return;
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
        stopBargeMonitor();
        cancelClientSpeech();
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
    if (
      !turnActive &&
      !captureActive &&
      !capStopping &&
      !starting &&
      !bargeActive &&
      !bargeStarting &&
      !bargeTransition &&
      mode === "idle"
    ) {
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
      if (!capSpeechStarted) {
        capSpeechStartedAt = now;
        if (conversationActive() && orchestratorOn) {
          void rpc("stop", {}, captureRoute()).catch(() => {});
        }
      }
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

  function activateCapture(handle, kind, prefix, initiallyActive, sessionSnapshot) {
    capHandle = handle;
    capKind = kind;
    const session = sessionSnapshot || currentSession();
    capProject = projectKey(session);
    capServerId = session && session.serverId ? session.serverId : "";
    capDirectory = session && session.directory ? session.directory : "";
    capPrefix = prefix || null;
    capDiscard = false;
    capStopping = false;
    captureActive = true;
    capStartedAt = Date.now();
    capSpeechStarted = !!initiallyActive;
    capSpeechStartedAt = initiallyActive ? capStartedAt : 0;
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
    const prefix = capPrefix;
    capPrefix = null;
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
    const wav = buildWavFromPcm(prefix, bytes);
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
      heard = text;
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
          startBargeMonitor();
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
    if (orchestratorOn) {
      try {
        const result = await rpc("orchestrate", { sessionID: snapshot.id, text }, snapshot);
        if (!result || !result.ok) {
          throw new Error((result && result.error) || "The orchestrator is unavailable.");
        }
        turnActive = false;
        if (mode === "working") setMode("idle");
        if (conversation) maybeListen(150);
      } catch (cause) {
        turnActive = false;
        setMode("idle");
        notify("Could not reach the orchestrator: " + messageOf(cause), "error");
        if (conversation) maybeListen(1200);
      }
      return;
    }
    try {
      await rpc("prompt", { sessionID: snapshot.id, text }, snapshot);
      task.spawn(() => waitForTurn(snapshot));
    } catch (cause) {
      turnActive = false;
      setMode("idle");
      notify("Could not send the transcript: " + messageOf(cause), "error");
    }
  }

  async function fetchClientAudio(text) {
    const res = await rpc("audio", { text }, currentSession(), { timeout: 90 });
    if (!res || typeof res.audio !== "string" || !res.audio) return null;
    const bytes = base64ToBytes(res.audio);
    return bytes && bytes.length ? bytes : null;
  }

  function playClientBytes(bytes, token) {
    return new Promise((resolve) => {
      if (token !== clientToken) {
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (clientAudioDone === finish) clientAudioDone = null;
        if (settled) return;
        settled = true;
        resolve();
      };
      clientAudioDone = finish;
      let playback;
      try {
        playback = Audio.PlayBytesAsync(bytes, "audio/wav", { volume: 1 });
      } catch {
        finish();
        return;
      }
      Promise.resolve(playback).then(finish, finish);
    });
  }

  function finishClientSpeech(token) {
    if (token !== clientToken) return;
    stopBargeMonitor();
    clientPlaying = false;
    clientAudioDone = null;
    void rpc("playback", { state: "idle" }, currentSession()).catch(() => {});
    if (disposed) return;
    if (mode === "speaking") {
      turnActive = false;
      setMode("idle");
      if (conversation) maybeListen();
    }
  }

  async function runClientSpeech() {
    if (clientPlaying) return;
    clientPlaying = true;
    const token = ++clientToken;
    setMode("speaking");
    void rpc("playback", { state: "speaking" }, currentSession()).catch(() => {});
    startBargeMonitor();
    try {
      while (token === clientToken && clientQueue.length > 0 && !disposed) {
        const item = clientQueue.shift();
        if (!item) break;
        const chunks = clientSpeechChunks(item.text);
        if (chunks.length === 0) continue;
        let pending = fetchClientAudio(chunks[0]).catch(() => null);
        for (let index = 0; index < chunks.length; index += 1) {
          if (token !== clientToken) return;
          const bytes = await pending;
          if (token !== clientToken) return;
          const nextChunk = chunks[index + 1];
          pending = nextChunk ? fetchClientAudio(nextChunk).catch(() => null) : Promise.resolve(null);
          if (!bytes) continue;
          if (token !== clientToken) return;
          await playClientBytes(bytes, token);
          if (token !== clientToken) return;
        }
      }
    } catch (cause) {
      console.error("[voice] client playback failed", cause);
    } finally {
      if (token === clientToken) finishClientSpeech(token);
    }
  }

  function cancelClientSpeech() {
    const active = clientPlaying || clientAudioDone !== null || clientQueue.length > 0;
    if (!active) {
      stopBargeMonitor();
      return;
    }
    clientToken += 1;
    clientQueue.length = 0;
    clientPlaying = false;
    stopBargeMonitor();
    try {
      Audio.Stop();
    } catch {}
    const done = clientAudioDone;
    clientAudioDone = null;
    if (done) done();
    void rpc("playback", { state: "idle" }, currentSession()).catch(() => {});
  }

  function stopBargeMonitor() {
    bargeGen += 1;
    bargeStarting = false;
    if (bargeTimer) {
      clearInterval(bargeTimer);
      bargeTimer = 0;
    }
    if (bargeLevelConn) {
      try {
        bargeLevelConn.Disconnect();
      } catch {}
      bargeLevelConn = null;
    }
    const handle = bargeHandle;
    bargeHandle = null;
    bargeActive = false;
    bargeCalibrated = false;
    if (handle) {
      try {
        handle.Cancel();
      } catch {}
    }
  }

  function detachBargeHandle() {
    bargeGen += 1;
    bargeStarting = false;
    if (bargeTimer) {
      clearInterval(bargeTimer);
      bargeTimer = 0;
    }
    if (bargeLevelConn) {
      try {
        bargeLevelConn.Disconnect();
      } catch {}
      bargeLevelConn = null;
    }
    const handle = bargeHandle;
    bargeHandle = null;
    bargeActive = false;
    bargeCalibrated = false;
    return handle;
  }

  function checkBarge() {
    if (!bargeActive || disposed) return;
    const now = Date.now();
    const rms = now - bargeLevelAt < 400 ? bargeLevel : 0;
    if (!bargeCalibrated) {
      bargeBaselinePeak = Math.max(bargeBaselinePeak, rms);
      if (now - bargeStartedAt > 550) {
        bargeCalibrated = true;
        bargeThreshold = Math.max(0.04, Math.min(0.22, bargeBaselinePeak * 1.8));
      }
      return;
    }
    if (rms > bargeThreshold) bargeLoudFrames += 1;
    else bargeLoudFrames = Math.max(0, bargeLoudFrames - 1);
    if (bargeLoudFrames >= 3) {
      task.spawn(() => triggerBargeIn());
    }
  }

  function startBargeMonitor() {
    if (
      disposed ||
      bargeActive ||
      bargeStarting ||
      bargeTransition ||
      !conversationActive() ||
      !output ||
      mode !== "speaking"
    ) {
      return;
    }
    const gen = ++bargeGen;
    bargeStarting = true;
    task.spawn(async () => {
      let handle = null;
      try {
        handle = await Audio.StartCaptureAsync({
          sampleRate: SAMPLE_RATE,
          channels: CHANNELS,
          format: "pcm16",
          maxSeconds: 300,
        });
      } catch {
        handle = null;
      }
      if (
        gen !== bargeGen ||
        disposed ||
        bargeActive ||
        bargeTransition ||
        !conversationActive() ||
        !output ||
        mode !== "speaking" ||
        !handle
      ) {
        if (handle) {
          try {
            handle.Cancel();
          } catch {}
        }
        if (gen === bargeGen) bargeStarting = false;
        return;
      }
      bargeStarting = false;
      bargeActive = true;
      bargeHandle = handle;
      bargeStartedAt = Date.now();
      bargeCalibrated = false;
      bargeBaselinePeak = 0;
      bargeThreshold = 0.04;
      bargeLoudFrames = 0;
      bargeLevel = 0;
      bargeLevelAt = 0;
      try {
        bargeLevelConn = handle.Level.Connect((level) => {
          bargeLevel = typeof level === "number" && Number.isFinite(level) ? level : 0;
          bargeLevelAt = Date.now();
        });
      } catch (cause) {
        bargeLevelConn = null;
        console.error("[voice] barge level meter unavailable", cause);
      }
      bargeTimer = setInterval(() => {
        checkBarge();
      }, 90);
    });
  }

  async function triggerBargeIn() {
    if (disposed || bargeTransition) return;
    bargeTransition = true;
    if (listenTimer) {
      clearTimeout(listenTimer);
      listenTimer = 0;
    }
    const monitorHandle = detachBargeHandle();
    clientToken += 1;
    clientQueue.length = 0;
    clientPlaying = false;
    try {
      Audio.Stop();
    } catch {}
    const done = clientAudioDone;
    clientAudioDone = null;
    if (done) done();
    turnActive = false;
    turnToken += 1;
    const session = snapshotSession(currentSession());
    void rpc("playback", { state: "idle" }, session).catch(() => {});
    void rpc("stop", {}, session).catch(() => {});
    let prefix = null;
    if (monitorHandle) {
      try {
        prefix = tailPcm(await monitorHandle.StopAsync(), BARGE_TAIL_SECONDS);
      } catch {
        try {
          monitorHandle.Cancel();
        } catch {}
      }
    }
    if (disposed || !conversationActive() || projectKey(currentSession()) === "") {
      bargeTransition = false;
      setMode("idle");
      maybeListen(300);
      return;
    }
    const snapshot = snapshotSession(currentSession());
    starting = true;
    startingKind = "conversation";
    error = "";
    changed.Fire();
    try {
      const handle = await Audio.StartCaptureAsync({
        sampleRate: SAMPLE_RATE,
        channels: CHANNELS,
        format: "pcm16",
        maxSeconds: Math.round(MAX_CAPTURE_MS / 1000),
      });
      if (!handle) throw new Error("Microphone capture is unavailable.");
      if (disposed || !conversationActive() || mode === "working") {
        try {
          handle.Cancel();
        } catch {}
        starting = false;
        bargeTransition = false;
        if (!disposed) {
          setMode("idle");
          maybeListen(300);
        }
        return;
      }
      starting = false;
      activateCapture(handle, "conversation", prefix, true, snapshot);
      bargeTransition = false;
      changed.Fire();
    } catch (cause) {
      starting = false;
      bargeTransition = false;
      setMode("idle");
      notify("Microphone unavailable: " + messageOf(cause), "error");
      maybeListen(1200);
    }
  }

  function handleSpeechEvent(data) {
    if (disposed) return;
    const state = data && data.state;
    if (state === "speaking") {
      if (clientPlaying) return;
      if (captureActive) {
        const kind = capKind;
        task.spawn(() => stopCapture(true));
        if (kind === "dictation") {
          notify("Recording stopped because a reply started speaking.", "default");
        }
      }
      if (bargeTransition) return;
      if (mode !== "speaking") setMode("speaking");
      startBargeMonitor();
      return;
    }
    if (state === "idle") {
      if (clientPlaying || bargeTransition) return;
      if (mode === "speaking") {
        stopBargeMonitor();
        turnActive = false;
        setMode("idle");
        maybeListen();
      }
    }
  }

  function handleSpeakEvent(data) {
    if (disposed) return;
    const text = data && typeof data.text === "string" ? data.text.trim() : "";
    if (!text || !output) return;
    if (captureActive) {
      const kind = capKind;
      task.spawn(() => stopCapture(true));
      if (kind === "dictation") {
        notify("Recording stopped because a reply started speaking.", "default");
      }
    }
    clientQueue.push({ text, tag: typeof data.tag === "string" ? data.tag : "" });
    if (!clientPlaying) task.spawn(() => runClientSpeech());
    else setMode("speaking");
  }

  async function stopSpeaking() {
    const wasSpeaking = mode === "speaking" || clientPlaying;
    stopBargeMonitor();
    cancelClientSpeech();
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
    stopBargeMonitor();
    cancelClientSpeech();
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
      const wasActive = mode === "speaking" || mode === "working" || clientPlaying;
      stopBargeMonitor();
      cancelClientSpeech();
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
      stopBargeMonitor();
      cancelClientSpeech();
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
    if (mode === "idle" && !captureActive && !capStopping && !starting && !bargeTransition) {
      task.spawn(() => startListening("conversation"));
    }
  }

  async function startListening(kind) {
    if (disposed || starting || captureActive || capStopping || bargeTransition) return;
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
        bargeTransition ||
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
      activateCapture(handle, kind, null, false, snapshot);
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
      if (typeof result.orchestrator === "boolean") orchestratorOn = result.orchestrator;
      changed.Fire();
      if (!result.enabled) {
        stopBargeMonitor();
        cancelClientSpeech();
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
  Server.OnEvent("rpc.opencode-voice-plugin.speak").Connect((event) => {
    handleSpeakEvent(eventPayload(event));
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
        if (typeof value.orchestrator === "boolean" && value.orchestrator !== orchestratorOn) {
          orchestratorOn = value.orchestrator;
          changed.Fire();
        }
        if (clientPlaying || bargeActive || bargeTransition || bargeStarting) return;
        const active = !!value.speaking || !!value.busy;
        if (!active && mode === "speaking") {
          stopBargeMonitor();
          turnActive = false;
          setMode("idle");
          maybeListen();
        } else if (!!value.speaking && mode === "idle") {
          setMode("speaking");
          startBargeMonitor();
        } else if (!!value.speaking && mode === "speaking") {
          startBargeMonitor();
        }
      } catch {}
    });
  }, 2000);

  task.spawn(async () => {
    try {
      const status = await rpc("status", { source: "gui" }, currentSession());
      if (disposed) return;
      output = !!status.enabled;
      if (typeof status.orchestrator === "boolean") orchestratorOn = status.orchestrator;
      if (status.speaking && mode === "idle") {
        mode = "speaking";
        startBargeMonitor();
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
    if (bargeTimer) {
      clearInterval(bargeTimer);
      bargeTimer = 0;
    }
    if (capLevelConn) {
      try {
        capLevelConn.Disconnect();
      } catch {}
      capLevelConn = null;
    }
    if (bargeLevelConn) {
      try {
        bargeLevelConn.Disconnect();
      } catch {}
      bargeLevelConn = null;
    }
    if (capHandle) {
      try {
        capHandle.Cancel();
      } catch {}
      capHandle = null;
    }
    if (bargeHandle) {
      try {
        bargeHandle.Cancel();
      } catch {}
      bargeHandle = null;
    }
    clientToken += 1;
    clientQueue.length = 0;
    clientPlaying = false;
    const done = clientAudioDone;
    clientAudioDone = null;
    if (done) done();
    try {
      Audio.Stop();
    } catch {}
    void rpc("playback", { state: "idle" }, currentSession()).catch(() => {});
  });
});
