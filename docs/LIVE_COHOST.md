# Live cohost: Buff, Shanny and Rev

This expansion adds an explicitly started conversation mode to the existing live puppet host. Buff can keep his microphone open, speak to either character, and interrupt a reply by speaking again. Shanny and Rev stay on the seated stage between turns. Skyfall writes their dialogue; the conversation controller owns listening, turn admission, interruption and recovery.

The first milestone is a reliable three-way conversation. Autonomous remarks, independent idle acting, conversational long-term memory, and interleaving paid donations or chat are later work. The existing donation show remains available through its original controls.

## Producer setup

Use the existing real-character launcher and private `producer.local.json` profile. This source expansion depends on the already provisioned Unity player, OmniVoice voices, local Whisper service and character notes. It does not download models, replace rigs, deploy to the MSI, or start a paid API service.

The implementation extends the dedicated `Strange-Machinery/shanny-rev-live-puppet` repository from Buff handoff branch `rd/buff-msi-http-tailscale-handoff-20261021`, pinned at `c3af26b3e6d2d54c32f7b01eab8a72b9d2590d57`. Reconcile any newer installed MSI source before applying the expansion; the historical source snapshot does not establish what is currently installed on that computer.

Run a warm, local Skyfall server with a llama.cpp-compatible chat-completions endpoint. Use the actual model alias that server exposes. Add this `cohost` object to the existing private producer profile, changing the example port and model alias to the installed values:

```json
{
  "cohost": {
    "skyfall": {
      "baseUrl": "http://127.0.0.1:8080/v1",
      "model": "REPLACE_WITH_YOUR_INSTALLED_SKYFALL_ALIAS",
      "timeoutMs": 10000,
      "maxTokens": 256
    },
    "allowFallback": false,
    "quietMs": 250,
    "leaseMs": 5000,
    "replyStartMs": 20000
  }
}
```

This is a profile fragment, not a replacement for the existing machine-specific settings. Keep the file private and outside commits. `baseUrl` accepts loopback HTTP or HTTPS with `/`, `/v1`, `/v1/`, or `/v1/chat/completions`; URL credentials, query strings and external hosts are rejected. The model is mandatory and is never inferred from a filename.

`allowFallback: true` permits the existing **local MSI Qwen** completion only when Skyfall fails. It does not select the V620 route. Both attempts share `timeoutMs`: when fallback is enabled, the primary gets up to 70% of that total budget and Qwen gets the time remaining. There is at most one request to each provider, with no rewrite loop. Caller cancellation never causes fallback. The producer status reports the accepted route and sanitized failure counters.

The ordinary donation writer is unchanged, and its existing local Qwen startup is still part of the real host. Merely configuring Skyfall does not activate microphone capture or switch the donation show to Skyfall.

Optional `cohost.examples` contains up to three cohost-specific `{input, response}` examples. Responses must pass the cohost's shorter contract; do not copy three- or four-line donation examples into this field. Omitting it uses the existing private character notes without examples.

Start the real host through the existing launcher (`python python/easy_testing.py --real` in the configured checkout), connect the native stage and OBS source as usual, then open the producer/Buff control page. The local producer page can capture microphone audio over loopback; remote capture uses the existing private HTTPS sharing origin.

## Buff's controls

1. Use headphones and choose the desired microphone in the **Microphone** selector.
2. Wait for the current performance to finish, then press **Start live cohost**. The browser asks for microphone permission, the host warms the cohost writer, and the characters take their seated position. No microphone segment is sent before the cohost session is active. A busy stage rejects cohost startup before changing donation intake or audio gates.
3. Speak normally in short turns. Say a character's name when directing a question to that character. Keep each turn under 15 seconds, including the brief pause at the end.
4. Speak again to interrupt. The controller revokes the prior reply before waiting for the next transcript. The characters listen until the new spoken turn finishes.
5. Use **Mute microphone** to end cohost capture and cancel the current response. Press **Start live cohost** to resume with a new session. The global **STOP** also ends cohost mode. **Shut up** interrupts the current reply while leaving cohost listening enabled.

Starting cohost pauses the automatic donation intake and reaction queue. Already accepted pending purchases remain in the durable queue; they are not reclassified as microphone turns. While cohost owns the conversation, ordinary donation/test/rain/animation controls cannot start a competing performance. Mute cohost first, then explicitly enable the existing donation control to return to the donation show. It does not restart automatically when cohost stops.

Only one control page owns the active microphone session. Another page sees that cohost is active and can use the global STOP, but cannot acquire a second microphone session. Closing the owning page, losing the microphone, or losing its heartbeat suspends cohost; recovery requires a new explicit start.

## What the conversation does

The browser performs local energy-based voice detection. Defaults are approximately 80 ms of voiced audio before a speech-start event, a 200 ms pre-roll, and 600 ms of silence to close a segment. A completed segment becomes a bounded mono PCM WAV and is sent privately to the existing resident Whisper recognizer. This is sentence/utterance capture, not streaming partial-transcript inference.

The controller requires an ordered speech-start and speech-end pair, a current microphone session, and a monotonically increasing utterance sequence. Duplicate audio, delayed transcripts, old session packets and stale model results cannot admit another turn. A quiet holdoff runs before response admission. Starting new speech revokes the prior reply, requests cancellation of its ASR/model/voice work, and closes the audience audio gate immediately at the controller; actual audible interruption includes network, native-player and browser polling latency.

The existing resident OmniVoice protocol does not interrupt an inference already running inside its worker. That computation can finish before the worker accepts the next job, but its revoked audio is discarded and cannot play. This expansion preserves the warm worker; it does not claim instantaneous inference cancellation or eliminate that possible delay before the next voice.

Skyfall receives Buff's finalized input, the private character treatment and a small in-memory context. The writer can choose Shanny alone, Rev alone, or both, with **one or two spoken sentences total**. Each sentence is limited to 24 words and 220 characters. Replies must use valid actors and actor-specific moods. Stage commands, extra control fields, thinking text, malformed JSON and truncated provider results fail closed. Voice preparation begins only after the complete dialogue plan validates.

The native gateway still decides when audio has actually started and finished. A second line is released only after the first line's playback-finished receipt. Finished lines enter the current conversation history; cancelled or unfinished speech is not treated as a completed reply. Short host fragments interrupted before a completed answer can be combined with the next turn, bounded to three recent fragments and 1,000 input characters.

Cohost has a persistent presentation. Human speech clears captions and mutes character audio without hiding the seated characters. WebRTC and HTTP stage receivers enforce a small public audio gate containing only `enabled`, `generation` and `allow_audio`. HTTP playback also checks the generation attached to buffered media so old audio cannot reappear after an interruption or mode change.

## Privacy and failure behavior

Microphone audio travels only through the existing authenticated control connection to the producer. Skyfall and optional Qwen fallback use loopback on that computer. The application does not put Buff's transcript in the public popup, captions, audio-gate state, upload response, or session status. Public captions contain character dialogue. Character replies naturally reflect the meaning of what Buff said; this is not a guarantee that a character will never repeat a word from his prompt.

The upload route creates a private temporary WAV for Whisper and removes its directory when transcription finishes or fails. Raw host context is bounded in memory and cleared when cohost is disabled; cohost history entries are cleared then as well. No transcript archive or long-term memory store is added. Existing producer-owned model/runtime diagnostics remain local.

| Condition | Result |
| --- | --- |
| Buff speaks during a reply | The old turn is invalidated, the audience audio gate closes, and the next utterance owns the floor. |
| Repeated speech-start packet | It is deduplicated; concurrent starts share the same pending native interruption transition. |
| No microphone heartbeat for the configured lease | Cohost suspends and the session stops. A delayed heartbeat cannot revive it. |
| Microphone track ends or browser capture stops | The browser tears down capture and reports the loss; the server also has its lease watchdog. |
| Utterance exceeds 15 seconds | That clip is discarded; it is not split into a backlog of responses. Finish speaking and try a shorter turn. |
| Whisper fails or exceeds its deadline | No transcript is published or spoken. The controller returns to listening with a short diagnostic. |
| Model output is invalid | No invalid line is released; the response fails closed. |
| A reply never starts before `replyStartMs` | The delayed reply is cancelled, and the controller listens for a fresh turn. |
| Stage disconnects or stops | Cohost suspends. It does not silently continue without the stage. |
| STOP arrives during startup, ASR, writing, synthesis or playback | Pending work loses authority; its later completion cannot restart the show. |

Use headphones for the first rehearsal. Energy VAD and browser echo cancellation are not speaker recognition: loud room noise or the characters coming through speakers can trigger detection. This implementation does not claim acoustic echo cancellation or distinguish multiple people sharing the same microphone.

## Verification and first MSI rehearsal

Run the existing suite plus the cohost tests from the checkout:

```powershell
npm test
python -m unittest discover -s python -p test_live_episode_delivery.py -v
python -m unittest discover -s python -p test_cohost_whisper.py -v
```

The writer tests use synthetic prompts and mocked HTTP. Controller tests use deterministic sessions and clocks, including cancellation, sequence ordering, privacy, microphone expiry, startup STOP and pending donation ownership. Browser and voice tests exercise the corresponding capture and cancellation code. The composed `cohost-e2e` test runs the real host components, gateway, authenticated panel, stage-media server and conversation flow over loopback HTTP: it fetches prepared PCM audio and verifies ordered playback receipts, interruption, persistent presentation, private-input handling and STOP. Model/Whisper results, voice PCM and native/OBS receipts remain synthetic. These tests do not measure the MSI's Skyfall/Whisper/OmniVoice speed, voice likeness, physical microphone behavior, Unity visuals, or what Buff hears through OBS.

The December 2, 2026 source verification on Linux with Node 24.22.3 and Python 3.12.16 passed all **456 JavaScript tests**, the **8 existing voice-selection tests**, and **7 new microphone/Whisper boundary tests**, with no failures. The unchanged source baseline passed 366 JavaScript tests before this expansion. The Python microphone tests use actual WAV files at all seven accepted sample rates and a fake recognition engine. The CI matrix runs Node 22 and 24 on Ubuntu and Windows, including the new Python tests. A physical browser/device rehearsal and the installed native stage remain separate acceptance checks.

For the first rehearsal, use the existing private stage with paid intake paused. Confirm a short Buff → Shanny reply, then a direct question to Rev, then a two-character exchange. Interrupt once during writing, once during the first voice, and once between two voices; listen for old speech resurfacing. Try **Shut up**, **Mute microphone**, and **STOP**. Disconnect and reopen the control page to confirm it requires Start again. Finally switch back to donation mode and verify that pending accepted donations remain available.

Record first audible reply latency and interruption latency on the actual listener/OBS output. The defaults are software budgets, not demonstrated performance. If a scene takes too long, the new cancellation and expiry paths prevent it from playing after the conversation has moved on; they do not make local inference faster.

## Source map

| Area | Files |
| --- | --- |
| Floor ownership, utterance identity and watchdogs | `src/live-cohost.mjs` |
| Skyfall routing and bounded dialogue | `src/providers/cohost-completion.mjs`, `src/cohost-director.mjs` |
| Existing host and playback integration | `src/real-host.mjs`, `src/conversation-session.mjs`, `src/live-server.mjs` |
| Authenticated actions and private temporary audio | `src/remote-panel.mjs` |
| Continuous capture and operator controls | `src/remote-web/cohost-mic.js`, `src/remote-web/cohost-panel.js`, `src/remote-web/panel.js` |
| Persistent presentation and buffered-audio revocation | `src/stage-media.mjs`, `src/http-stage-media.mjs`, `src/remote-web/http-stage-protocol.js`, `src/remote-web/http-stage-player.js`, `src/remote-web/stage-page.js` |

The provider-neutral conversation and cancellation boundaries are also the extension points for later listener acting and carefully bounded autonomous contributions. Those behaviors should use the same floor owner and playback receipts instead of creating another independent speaking loop.
