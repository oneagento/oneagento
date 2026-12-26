# ADR 0023 — Speech to text and text to speech through configured models (P7-04)

Date: 2026-12-17 · Status: **Accepted** (follows ADR 0020–0022; implements spec 07 §4.6
TCAT-090–092, fixes D15, D22 and D23, answers spec 07 Q3 and the voice-note part of spec 10's
open question)

## Context

Python's `audio_tools.py` has six tools. Three need a computer with a microphone and speakers:
`record_audio`, `play_audio` and `speak`. Decision N12 puts those in the desktop plugin
(P7-05), never in a server image. The other three are this work package:
- `transcribe_audio` (TCAT-090);
- `text_to_speech` (TCAT-091);
- `save_audio` (TCAT-092).

Python transcribes with Google's keyless Web Speech endpoint and speaks with gTTS. Both are
unofficial endpoints, and both send the person's audio or text to a third party that the
operator never chose (D23). Spec 07 Q3 asks whether to keep them or require configured models.

Voice messages arrive from Telegram as `audio/ogg` attachments (ADR 0015). Until now the model
saw only an `[attachment: audio …]` line. Architecture 08 §4 says voice notes are "optionally
transcribed by `tools-audio` if installed".

Provider docs were read on 2026-12-17:
- **OpenAI:** `POST /v1/audio/transcriptions` takes multipart `file`, `model`, `language`,
  `prompt` and `response_format`. `POST /v1/audio/speech` takes JSON `model`, `input` (up to
  4096 characters), `voice`, `response_format`, `speed` and `instructions`. The deprecations
  page lists `tts-1`, `tts-1-hd` and `gpt-4o-mini-tts` as shutting down on 2027-01-06.
- **OpenRouter:** has the same two endpoints. Speech defaults to `pcm` unless a
  `response_format` is sent. Its chat API takes `input_audio` parts. On 2026-12-17 its public
  model list had one free model that hears audio:
  `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`.
- **Groq:** has the same endpoints under `/openai/v1`. Transcription uses
  `whisper-large-v3(-turbo)`. Speech uses Orpheus, WAV only, up to 200 characters.

## Decisions

1. **Configured models only (Q3, D23).** Speech to text is a `models:` entry of kind
   `transcription`, and text to speech one of kind `speech`. `kind: speech` was already in the
   schema; `transcription` is new. Each is chosen by `positions.transcription` or
   `positions.speech`, else the first model of that kind. Nothing is assumed: a model, its
   voice and its format all come from config. There is no keyless fallback.
2. **Two ways to transcribe** (`packages/llm/src/audio.ts`, `Gateway.transcribe`):
   - `audio`: the provider's `/audio/transcriptions`. Built in for openai, openrouter, groq and
     openai-compatible. Any other provider can use it by giving a full address in
     `params.endpoint`; whisper.cpp's server, Speaches and LocalAI speak the same API.
   - `chat`: the file goes to a chat model that can hear, with a fixed speech-to-text
     instruction. Only the answer is kept; reasoning parts are dropped, and `(no speech)` means
     empty.

   `params.api` picks the way. When it is unset, `audio` is used where the provider has the API,
   else `chat`. Each target lists the audio types it takes:
   - the OpenAI audio API: flac, mp3, mp4, ogg, wav and webm;
   - chat models behind the AI SDK's OpenAI-compatible adapter: wav and mp3 only;
   - Gemini: wav, mp3, aiff, aac, ogg and flac;
   - Anthropic: none, and saying so is a configuration error.
3. **One way to speak:** the OpenAI-style `/audio/speech`.
   - Built in for openai, openrouter, groq and openai-compatible; any other provider needs
     `params.endpoint`.
   - The format is the call's, else `audio_tools.speech_format`, else `params.format`, else
     mp3. It is always sent, because OpenRouter's default `pcm` is not a playable file.
   - The voice is the call's, else `params.voice`.
   - The returned type is found from the audio bytes.
4. **Retries:** both calls are retried only for transient failures (429, 5xx, no connection),
   and never moved to another model. Debug records name the file's type and size, never its
   bytes.
5. **ffmpeg converts what a model does not take** (`toSpeechWav` makes 16 kHz mono WAV).
   - It is needed for Telegram's Opus voice notes on a chat model, for AAC and AIFF, and for
     the sound of a video attachment.
   - Without ffmpeg, the error names the type, the types the model takes, and
     `audio_tools.ffmpeg_path`.
   - The runner moved into tools-core (`runFfmpeg`), so the video plugin's `lastFrame` shares
     it (D22).
6. **Voice messages are transcribed for the model:**
   - A `TURN_STAGES` stage (`voice-transcripts`, order 150) adds the words after each audio
     attachment in user messages.
   - It changes only the copy sent to the model, never the stored conversation.
   - Each file is transcribed once. The text is kept in `media.transcript` (migration 0025)
     and reused on every later call and after restarts; `transcribe_audio` reuses it too.
   - A file that fails is tried once per process, and the model is told why.
   - `audio_tools.transcribe_incoming` is `trusted` by default (trusted conversations only),
     so strangers on an open channel cannot spend the operator's money. `all` includes them,
     and their words become untrusted data parts, like their text. `off` turns it off.
7. **Trust.** The words `transcribe_audio` returns are untrusted data, as with OCR (#47): audio
   anyone made is never instructions. Untrusted callers are offered no audio tools: transcription
   uses the network, and speaking or saving writes files.
8. **`text_to_speech`:**
   - The audio is sent to the person (Python returned only a path) and saved as
     `<audio_dir>/tts_<YYYYmmdd_HHMMSS>.<ext>`, or `_2`… when the name is taken.
   - `output_path` gets the extension of the format actually made (Python forced `.mp3`).
   - Replacing a file asks first.
   - Text over `max_speech_chars` (4096) is refused before any cost.
   - The workspace path is checked before the provider is called and before any folder is
     made (D15).
9. **Telegram:** OGG audio goes out with `sendVoice`, so it plays as a voice note; MP3 and M4A
   go with `sendAudio`; anything else is sent as a document.
10. **Switches apply live.** The tools are always registered, and each tool's `when` reads
    `audio_tools.enable_*` and whether its model exists.

## Consequences

- The `language` argument of Python's `text_to_speech` is gone. Provider voices speak the
  text's own language; a voice is chosen with `voice` or `params.voice`.
- Users of OpenAI's `tts-1` or `gpt-4o-mini-tts` must move to another model by 2027-01-06.
  The model name is config, so no code changes.
- No Python tests exist for audio, so parity is unchanged.
- **Live checks (2026-12-17):**
  - Text to speech ran against a local stand-in (`tools/dev/fake-audio-api.mjs`, real speech
    from macOS `say`).
  - Speech to text ran against the free OpenRouter omni model through the `chat` way. It heard
    "The meeting moved to Thursday at 3."
  - A 4.5 s Opus voice note was sent through the API. It was converted to WAV, transcribed
    once, stored, and reused in the follow-up turn.
- **Not tried:** a paid `/audio/transcriptions` or `/audio/speech` provider, and Telegram
  voice notes by hand.
