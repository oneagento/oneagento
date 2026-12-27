# ADR 0024 — Desktop tools through the operating system's programs (P7-05)

Date: 2026-12-17 · Status: **Accepted** (follows ADR 0020 and 0023; implements spec 07
TCAT-064, TCAT-093–095; answers spec 07 Q4; decision N12)

## Context

Python's `screenshot` (in `image_tools.py`) and `record_audio`, `play_audio` and `speak` (in
`audio_tools.py`) use native Python packages: `mss`, `sounddevice` + `scipy`, and gTTS for
`speak`. Spec 07 §8 marks all of these as desktop-only risks. Decision N12 and spec 07 Q4 say
these tools exist only on a desktop and never in the Docker image.

The Node options in spec 07 §8 are packages that wrap OS programs (`screenshot-desktop`,
`node-record-lpcm16` with sox, `play-sound`) or native modules (`speaker`). The programs they
call are on the machine anyway, and ffmpeg is already used by the video and audio plugins.

## Decisions

1. **New optional plugin `@oneagento/tools-desktop`** with four tools: `screenshot`,
   `record_audio`, `play_audio` and `speak`. It has no native modules and no npm dependencies
   beyond the workspace; `platform.ts` calls OS programs with argument lists, never a shell:

   | | macOS | Linux | Windows |
   |---|---|---|---|
   | screenshot | `screencapture -x [-D n]` | `grim` (Wayland), `gnome-screenshot`, `scrot`, ImageMagick `import` | PowerShell + System.Drawing |
   | record | ffmpeg `avfoundation` `:default` | ffmpeg `pulse` (if `pactl`), else `alsa` | ffmpeg `dshow`; the device must be configured |
   | play (WAV) | `afplay` | `paplay`, `aplay`, `ffplay` | PowerShell `SoundPlayer` |
   | own voice | `say` (WAV) | `espeak-ng`, `espeak` | PowerShell System.Speech |

   - PowerShell scripts read their values from environment variables, so no text is ever
     quoted into code.
   - `desktop_tools.screenshot_command` and `player_command` replace a program (an argv with
     `{file}` and `{monitor}`); `record_device` picks the microphone.
2. **Desktop only (Q4, N12):**
   - `agentoFeature(context)` receives the run mode. In server mode, or when the plugin
     detects a container (`/.dockerenv`, `/run/.containerenv`, `$container`), it reports
     `disabled` with the reason and registers no tools.
   - The config section is still registered, so a shared agento.yaml validates everywhere.
   - layer-check already keeps `plugins/` out of the Dockerfile.
3. **Approvals as in Python:**
   - `screenshot` (`rw`, high) and `record_audio` (`rw`, high, the microphone) ask every time,
     and the prompt shows their arguments.
   - `play_audio` (`w`, mid) and `speak` (`w`, mid) are only audible in the room, so they do
     not ask.
   - Untrusted callers are offered none of the four (they use the default untrusted tool
     scope, read-only and low risk).
4. **`screenshot`:**
   - The image is shown to the model (an `inline` media part, as `read_image` does).
   - It is also stored and sent to the person, as Python's artifact was.
   - It is saved as `<screenshot_dir>/screenshot_<stamp>.png`, or `output_path` with `.png`.
   - The workspace path is checked before anything is captured (D15).
   - Monitor 0 is all screens where the program can do that; on macOS it is the main screen.
5. **`record_audio`:**
   - The length must be greater than 0 and at most `max_record_seconds` (300).
   - ffmpeg records 44.1 kHz mono 16-bit WAV (TCAT-093) and the output is always `.wav`.
   - The reported length is read from the WAV header.
6. **`play_audio`:**
   - Takes a workspace path, an egress-checked URL, or an attachment `med_…` id.
   - WAV plays as it is; anything else is converted to WAV by ffmpeg first, so one simple
     player per OS is enough.
   - The length comes from the WAV header.
7. **`speak`:**
   - `speak_with: auto` uses the configured speech model (ADR 0023) if there is one, else the
     computer's own voice. `model` and `system` force one of the two.
   - The audio is saved as `<audio_dir>/speak_<stamp>.<ext>`, then played.
   - The computer's voice is local and costs nothing, so speaking works without any provider
     and sends nothing to a third party. This fixes D23 for `speak`.
   - The spec's `language` argument is kept only for espeak voices.
8. **`agento doctor`** lists which tools are ready, names the missing program for each one
   that is not, and says which voice `speak` will use.

## Consequences

- **First use on macOS:** the system asks to allow Screen Recording (screenshot) and the
  microphone (record_audio) for the terminal app. Until access is allowed, a screenshot may
  show only the desktop picture. If no file is made at all, the error names the setting.
- **Windows:** recording needs `record_device` set (ffmpeg cannot pick the default dshow
  microphone).
- **Live run on 2026-12-17:**
  - `doctor` reported the tools in desktop mode and "off in server mode" with `--mode server`.
  - With the player and screenshot programs replaced by copies (so nothing was captured or
    heard), the agent spoke "Dinner is ready" with `say`, producing a 1 s WAV.
  - It took a "screenshot" after approval in `agento chat`; the stand-in returned the invoice
    test picture, and the vision model read the number 4217 from it.
- **Not run by the agent:** real screen capture, microphone recording and sound. They capture
  the owner's screen and room, so they are left for the owner's hand test (T7.6).
- No Python tests exist for these tools, so parity is unchanged.
