# opencode-voice-plugin

Spoken replies and local voice input for [OpenCode](https://opencode.ai).

Text-to-speech uses a [Kokoro](https://github.com/remsky/Kokoro-FastAPI) service; the
default is a local one at `http://localhost:8880`.
Speech-to-text runs locally with Whisper, so your microphone audio never leaves the
machine.

When a session finishes, the plugin reads the final assistant reply aloud. Replies from
subagent sessions stay silent by default. In the desktop app, three controls in the
row directly above the composer show when the plugin is listening, transcribing, or
speaking: a speaker pill for spoken replies, a microphone pill for dictation, and a
waveform pill for hands-free conversation mode.

## Features

- Voice orchestrator mode: conversation turns go to a dedicated OpenCode orchestrator agent that answers directly or delegates work to background plan/build subagent sessions, and reports back when tasks finish.
- Background task control: the orchestrator can spawn tasks, revoke a running task, edit or steer a task's instructions, and answer a task's question.
- Orchestrator grounding: the prompt requires the orchestrator to never guess and never claim work is done unless the task board or report proves it.
- Barge-in: while an orchestrator reply plays in conversation mode, start speaking to stop the speaker immediately and record your interruption; clicking the Speaking pill or pressing the talk shortcut also stops playback at once.
- Faster playback with `playbackRate` (for example `1.25`) on top of Kokoro's `speed` option.
- Speaks the final assistant message whenever a session goes idle.
- Speaks completed subagent replies only when `speakSubagents` is enabled.
- Speaks each reply exactly once, even when OpenCode loads the plugin for more than one location.
- Speaks in short batches of at most two sentences and prepares the next batch while the
  current one plays, so audio starts sooner and continues without long gaps.
- Adds three pill controls in the row directly above the composer, each with an icon
  and a short label: a speaker for spoken replies, a microphone for dictation, and a
  waveform for conversation mode.
- The speaker pill switches spoken replies on and off. Turning it off stops current
  playback immediately and remembers the choice across restarts.
- The microphone pill records one request, writes the transcript into the composer,
  and keeps the next reply silent. It does not auto-send. Recording ends after five
  seconds of silence.
- The waveform pill starts the hands-free loop: listen, transcribe, send, speak the
  answer, and listen again. Each turn is transcribed after five seconds of silence.
  Conversation mode belongs to one project; switching to another project turns it off.
- Idle pills read **Voice on**, **Dictate**, and **Conversation**. A spinner appears
  while the plugin starts or waits for the server. Red **Listening** shows while
  recording; green **Speaking** shows while a reply is read aloud.
- Adds keyboard shortcuts and command-palette entries for talk, voice mode, spoken
  replies, stop, and a test sentence.
- Adds a `voice_speak` tool so agents can read short messages aloud.
- Avoids a duplicate when an agent already spoke its reply through `voice_speak`.
- Adds a `/voice` command for `on`, `off`, `status`, `test`, `repeat`, `stop`,
  `voice <id>`, and `speed <value>`.
- Cleans Markdown, code blocks, paths, URLs, tables, and emoji before speaking.
- Chunks long replies at sentence boundaries.
- Remembers the enabled state, voice, and speed between restarts.
- Uses the same Kokoro HTTP API as the rest of the harness:
  `POST /v1/audio/speech` on `http://localhost:8880`.

## Requirements

- OpenCode 2.6.3 or newer. The composer pills and voice mode need the desktop app.
- For orchestrator mode (on by default), an agent named `voice-orchestrator` in your
  OpenCode configuration. See `examples/opencode.jsonc` for the required agent prompt.
- A reachable Kokoro service. The default is `http://localhost:8880`. If the service
  is reachable from the internet, set `apiKey` and require it on the server, so only
  you can use it.
- One supported audio player:
  - macOS: `afplay`
  - Linux: `mpv`, `ffplay`, `paplay`, `aplay`, `play`, or `cvlc`
  - Windows: PowerShell (`System.Media.SoundPlayer`)
- For voice input: `ffmpeg`, `whisper-cli`, and a Whisper `ggml` model.
- Node.js 20 or newer for building.

The plugin finds the model from `whisperModel`, `WHISPER_MODEL`, or the model cache
used by the OpenCode Custom Harness:

```text
~/Library/Caches/opencode-harness/ggml-tiny.en.bin
```

## Install

Build the server part (the desktop GUI is a zero-build Psychoscript plugin loaded
directly from the package):

```bash
cd opencode-voice-plugin
npm install
npm run build
```

Then add the local package to your OpenCode configuration, either globally in
`~/.config/opencode/opencode.jsonc` or per project in `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-voice-plugin",
      "options": {
        "baseUrl": "http://localhost:8880",
        "voice": "af_heart",
        "speed": 1
      }
    }
  ]
}
```

OpenCode reloads plugins when the configuration changes. A local package path is
rescanned when it loads. If the GUI export was added or changed in an already loaded
package, quit and reopen OpenCode once so it rereads the package exports.

On first run, OpenCode asks you to enable the **Voice** GUI plugin and lists the two
capabilities it requests: session control (`server-write`, used to call the voice RPC)
and microphone access. You can also enable, disable, or reload it in **Settings >
Extensions > Plugins**. Editing the plugin files changes their fingerprint, so OpenCode
asks again.

## Using voice input

OpenCode places these three pills in the row directly above the text area. The
plugin API does not expose the text area's right edge, so this is the closest
supported position.

- **Speaker pill (spoken replies):** click the speaker to mute or unmute all spoken
  replies. Muting stops the current audio and clears anything waiting to play. A muted
  speaker means replies stay silent even in conversation mode. The choice is saved.
- **Microphone pill (dictation):** click the microphone, speak, and pause. After
  five seconds of silence the transcript is inserted into the composer so you can
  edit it. The plugin does not send it automatically, and the next reply is not
  spoken. Click the microphone again to finish early.
- **Waveform pill (conversation):** click the waveform, or press
  `Cmd/Ctrl+Shift+U`. Speak naturally. The plugin waits for five seconds of silence,
  transcribes the turn, sends it, speaks the answer, and listens again. Conversation
  mode runs in one project at a time. Switching to another project stops it there, so
  audio and transcripts cannot cross projects.
- **Pill states:** idle pills read **Voice on**, **Dictate**, and **Conversation**. A
  spinner means the plugin is starting or waiting for the server. **Voice off** means
  spoken replies are off. Red **Listening** means it is recording. Green **Speaking**
  means audio is actually playing.
- **Short sounds are ignored.** A recording needs at least two words to count as
  speech. Music, noise, and single sounds are dropped instead of sent, and
  conversation mode keeps listening.
- **Long turns:** recording stops at two minutes as a safety limit, even if speech
  continues.
- **Stop listening:** click the active icon or press the talk shortcut again.
- **Stop speaking / barge-in:** in conversation mode, just start talking while the
  orchestrator reply is playing. The speaker stops immediately and your interruption
  is recorded. You can also click the green **Speaking** button, click the microphone
  button, or press the talk shortcut; playback stops at once and listening resumes.
- **Mic shortcut:** `Cmd/Ctrl+Shift+M`.

The first microphone use asks macOS for permission. Allow OpenCode in
**System Settings > Privacy & Security > Microphone**.

## Voice orchestrator

When `orchestrator` is enabled and the `voice-orchestrator` agent exists, each
conversation-mode request runs in a short-lived OpenCode orchestrator session:

1. The orchestrator receives the current `BACKGROUND TASKS` board, recent
   conversation, and the user's request.
2. It returns JSON with a natural spoken `reply` and optional `actions`:
   - `spawn` (`agent`: `plan` or `build`, `title`, `prompt`) starts a background
     OpenCode task session and returns immediately.
   - `cancel` (`task_id`) revokes a task and interrupts its session.
   - `edit` (`task_id`, `instruction`, optional `title`) steers a running task with
     `delivery: "steer"` or resumes a finished one with new instructions.
   - `answer` (`task_id`, `answer`) replies to a task that asked a question.
3. Its short `reply` is spoken with Kokoro immediately, while tasks keep running.
4. When a task finishes, the plugin sends `TASK COMPLETED` or `TASK FAILED` with the
   report and board to a fresh orchestrator session, then speaks its natural summary.

The orchestrator runs independently of background tasks, so while one task is
running you can ask another question: it answers directly only when certain, and
otherwise spawns another subagent. The shipped prompt forbids guessing and forbids
claiming a task is complete unless the board says so.

In conversation mode, starting to speak while an orchestrator reply plays stops the
speaker, cancels pending orchestrator/summary turns on the server, keeps the start of
your interruption, and sends the new request through the orchestrator. When
`playbackRate` is `1` and `clientPlayback` is on, the reply plays inside the OpenCode
window; for other rates the server player handles playback at the requested rate.

## Options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | Enable automatic speech at startup. The speaker button, `/voice on`, and `/voice off` override and persist it. |
| `baseUrl` | string | `http://localhost:8880` | Kokoro service base URL. |
| `apiKey` | string | unset | Optional bearer token sent to Kokoro. |
| `model` | string | `kokoro` | Model name sent to `/v1/audio/speech`. |
| `voice` | string | `af_heart` | Kokoro voice ID, for example `af_heart`, `af_bella`, or `am_adam`. |
| `speed` | number | `1` | Kokoro speech speed sent to the TTS service, from `0.5` to `2`. |
| `playbackRate` | number | `1` | Local playback rate for faster speech, from `0.5` to `2.5`. Use `1.25` for noticeably faster replies even when the Kokoro proxy ignores `speed`. |
| `orchestrator` | boolean | `true` | Route conversation-mode turns through the voice orchestrator and background tasks. Falls back to normal prompts without the orchestrator agent. |
| `orchestratorAgent` | string | `voice-orchestrator` | Agent ID used for orchestrator turns and task summaries. |
| `orchestratorTimeoutMs` | number | `90000` | Maximum wait for an orchestrator reply before speaking an error. |
| `clientPlayback` | boolean | `true` | Play orchestrator replies and task summaries in the OpenCode window with local Kokoro audio when `playbackRate` is `1`, so barge-in can cancel the speaker instantly. Other playback rates use the server audio player, as does a disconnected window. |
| `speakOnIdle` | boolean | `true` | Speak the final assistant reply when a session becomes idle. |
| `speakSubagents` | boolean | `false` | Speak final replies from child (subagent) sessions. Off by default. |
| `announceFinished` | boolean | `false` | Say "Finished." when a parent session ends with no text. |
| `subagentPrefix` | string | `Subtask finished.` | Prefix added to subagent replies. Set to `""` to disable. |
| `minChars` | number | `2` | Skip cleaned replies shorter than this. |
| `maxChars` | number | `3000` | Maximum cleaned characters spoken per reply. |
| `chunkChars` | number | `260` | Maximum characters sent to Kokoro per request. Speech is also capped at two sentences per request. |
| `player` | string | `auto` | Playback command, or `auto` to detect one. |
| `playerArgs` | string[] | `[]` | Extra arguments passed to the player before the file path. |
| `timeoutMs` | number | `60000` | Per-request Kokoro timeout. |
| `ignoreTitles` | string[] | `[]` | Skip sessions whose title contains any of these fragments. |
| `whisperModel` | string | unset | Path to a Whisper `ggml` model. Overrides `WHISPER_MODEL`. |
| `whisperLanguage` | string | `en` | Whisper language code. |
| `debug` | boolean | `false` | Write `[voice]` debug lines to the OpenCode server log. |

## Commands

| Command | What it does |
| --- | --- |
| `/voice` or `/voice status` | Show whether voice is on, the current voice, speed, service, and player. |
| `/voice on` | Enable automatic speech and persist it. |
| `/voice off` | Disable automatic speech, stop playback, and persist it. |
| `/voice test` | Speak a test sentence. |
| `/voice repeat` | Speak the latest assistant reply again. |
| `/voice stop` | Stop the current utterance and clear the queue. |
| `/voice voice af_bella` | Change the Kokoro voice. |
| `/voice speed 1.1` | Change the speed, from `0.5` to `2`. |

## Tool

`voice_speak` accepts one field:

```json
{ "text": "The deployment finished successfully." }
```

Normal replies are spoken automatically. The tool is for short messages while work is
still running. If an agent uses it for the same text as its final reply, the plugin
skips the automatic repeat.

## Logs

The plugin writes small operational files to the system temp directory under
`opencode-voice-plugin/`:

- `speech.log`: one line per queued item and Kokoro request.
- `debug.log`: setup and idle details when `debug` is `true`.
- `settings.json`: the current on/off state, voice, and speed.
- `locks/`: one short-lived marker per spoken reply, used to avoid duplicates.

Transcription audio is written to a temporary folder, converted, transcribed, and
deleted. The GUI sends the recording to the local server over the OpenCode RPC
channel; it is not uploaded.

## How it works

The server part registers an `experimental.idle` session hook. When a session
finishes model work, it reads the latest assistant text, cleans it, and appends it to
a single playback queue. If a session still has subagents running, the parent waits;
each child speaks its own reply when it finishes, and the parent speaks its final
summary afterwards. A `session.idle` event listener is used automatically when the
idle hook is unavailable.

The desktop GUI part is a Psychoscript plugin with its own `plugin.toml` manifest. It
adds the three composer pills and records through the host `Audio` capture service as
PCM, wraps it as WAV, sends the audio to the server over the typed RPC, and either
inserts the transcript or sends it as the next prompt. The server emits `speaking` and
`idle` RPC events, which drive the pills and the conversation loop, and `speak` events
for window playback when the playback rate is `1`. Dictation mode tells the server to
keep the next reply silent. While a reply plays in conversation mode, the GUI monitors
the microphone level for barge-in and stops playback when you start speaking.

OpenCode can load a local plugin for both the project and its `.opencode`
directory. The plugin shares one runtime and one speech queue across those
instances, and uses a lock file so each reply is spoken once.

Speech is generated with `POST /v1/audio/speech` using `response_format: "wav"`,
written to the system temp directory, played once, and deleted.

## Troubleshooting

- **No audio.** Run `/voice status` to see the detected player. Install `afplay`
  (macOS), `mpv` or `ffplay` (Linux), or set `player` explicitly.
- **Kokoro errors.** Check `curl http://localhost:8880/health` and set
  `debug: true`, then inspect the OpenCode server log.
- **No voice pills.** Voice output still works from the server part. The pills need
  OpenCode Desktop 2.6.3 or newer. Enable the **Voice** plugin in **Settings >
  Extensions > Plugins**, or quit and reopen OpenCode after updating the package. If
  it is disabled, the server log shows why.
- **Microphone is blocked.** Approve the plugin's **microphone** capability when
  OpenCode asks, allow OpenCode in macOS **Privacy & Security > Microphone**, then
  reload the plugin.
- **No transcript.** Check `whisper-cli`, `ffmpeg`, and the model path. The status RPC
  reports whether the model is ready.
- **Speech is too long.** Lower `maxChars` or raise `minChars`.
- **Subagents are too chatty.** Child session replies are skipped by default. Leave
  `speakSubagents: false` unless you want them read aloud.
- **Do not speak a helper session.** Add part of its title to `ignoreTitles`.
- **No audio in `opencode run`.** A non-interactive run can exit before playback
  finishes. Use the desktop app, TUI, or a running server.

## Smoke tests

```bash
npm run smoke
npm run smoke:stt
```

`smoke` synthesizes one sentence through Kokoro and plays it with the detected player.
`smoke:stt` records a sentence with macOS `say`, transcribes it locally, and prints
the text.

## Related

The plugin uses the same hosted Kokoro service as the OpenCode Custom Harness, and its
design was informed by `@semirhuduti/opencode-tts-voice`.

## License

MIT
