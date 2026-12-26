# ADR 0022 — Video generation as background jobs (P7-03)

Date: 2026-12-17 · Status: **Accepted** (follows ADR 0020 and 0021; implements spec 07 §4.5,
architecture 04 §7 for `provider_job`, answers spec 07 Q9)

## Context

Python has four video tools: `generate_video`, `continue_video`, `edit_video` and
`upscale_video` (spec 07 TCAT-080…088). Each one submits a job to a provider, then polls it
inside the tool call until the video is done. That can take up to `poll_timeout_seconds`
(600 s), and the whole turn waits that long. Python knows four providers:
- OpenRouter's `/api/v1/videos`;
- OpenAI Sora, through `client.video.generations`;
- Google Veo, through google-genai;
- a generic HTTP job API, described by control keys.

Spec 07 redesign note 6 and Q9 ask whether provider jobs should become background jobs.
Architecture 04 §7 already has the primitive for that:
- a tool can return a `pending` result of kind `provider_job` with `suspend: false`;
- the turn goes on, and the call stays in `pending_tool_calls`;
- a `tool_resume` command later patches the result in place.

Nothing used `suspend: false` until now.

The provider docs were read on 2026-12-17:
- OpenRouter's video API is current. Submit returns `id` and `polling_url`, which may be on a
  regional host such as `eu.openrouter.ai`. A finished job lists `unsigned_urls`, which are
  downloaded with the key. Terminal statuses are `completed`, `failed`, `cancelled` and
  `expired`. Inputs are `frame_images` and `input_references`. There is no `n` field and no
  top-level negative prompt.
- OpenAI's deprecations page says the Videos API and the Sora 2 models were shut down on
  2026-09-24.
- Google's docs say the Veo preview in the Gemini API has been shut down. Its successor
  (Gemini Omni) is a synchronous call with a different shape.

## Decisions

1. **Video models are `models:` entries of kind `video`.**
   - Generation uses `positions.video_gen`, else the first video model.
   - `edit_video` and `upscale_video` need `positions.video_edit` and
     `positions.video_upscale`. They have no fallback, just as Python needed `edit_model_id`
     and `upscale_model_id`.
   - Python's `model_id`, `edit_model_id` and `upscale_model_id` become those three positions.
   - Entry fields map like this: `size` becomes `params.size` (the default resolution);
     `extra_params` becomes `params.extra`; `base_url` becomes the provider's `base_url` or
     `params.endpoint`.
   - Python's `duration` and `aspect_ratio` entry defaults go in `params.extra`. Extra fields
     fill gaps and never replace what a call sets, so they act as defaults.
2. **Two provider shapes are built in** (`packages/llm/src/videos.ts`):
   - `openrouter`, for providers of type `openrouter`;
   - `http`, for any model with `params.endpoint`. It uses Python's control keys in
     `params.extra`: `task_id_field`, `poll_base_url`, `status_field`, `done_values`,
     `failed_values`, `output_url_field` and `continue_url`.
   - The generic shape also accepts an answer that already holds the video, with no task id.
   - TCAT-082 (Sora) and TCAT-083 (Veo) are not ported, because both APIs are gone.
     OpenRouter reaches those model families, and a new API can use the generic shape.
3. **A video call does not hold the turn.**
   - The tool submits the job, so a refusal or a bad key comes back at once. It queues a
     `videogen.poll` job in the stored job queue and returns a `provider_job` pending result
     with `suspend: false`.
   - The agent answers ("it is on its way"), and the person can keep talking.
   - The plugin's worker polls each job at its own pace: 30 s for OpenRouter, 10 s for others,
     or `poll_interval_seconds`. TCAT-080's timeout message is kept.
   - When the job ends, the worker downloads and stores the video, then sends `tool_resume`.
   - The queue is in the database, so a restart carries on polling.
   - A call that was already answered, or whose conversation was closed, is dropped quietly.
   - `JobQueue.reschedule` puts a still-running job back without counting a failed attempt.
4. **The model is told in a new turn, as an engine event** (engine change, architecture 04 §7).
   - When a non-suspending call resolves, the hub patches its result and then runs a turn
     whose input is a `system_event` of kind `tool_resumed`: "The earlier generate_video call
     has finished." followed by the result text.
   - Before this change the hub started a turn with no input. The newest message was then the
     model's own earlier reply, which some providers reject.
   - If a suspending call is still waiting, the hub runs no turn. The patched result is in the
     history for when that call resolves.
5. **Keys go only to the provider's host.**
   - The key is sent to the provider's own host and its subdomains, such as OpenRouter's
     regional hosts.
   - A `polling_url` or output address on another host is never polled with the key; the
     provider's own address is used instead.
   - A download that redirects to storage is followed without the key.
   - Jobs store the model id, never the key; each poll resolves the key again.
   - Debug capture replaces pictures and videos in request bodies with their length.
6. **Inputs come from the workspace (D3).**
   - `start_image`, `end_image` and `source_video_path` are resolved through the jail. An
     https address is passed on.
   - Pictures must really be pictures, judged by their bytes.
   - Source videos are capped by `max_source_mb`, and downloads by `max_video_mb`.
7. **`continue_video` never quietly becomes text-to-video (D9).**
   - The last frame is taken with `ffmpeg -sseof -1`, run with an argument list and a 30 s
     limit.
   - Without the frame, only the generic shape gets the whole video, with a note saying so.
     OpenRouter gets an error that names `ffmpeg_path`.
8. **The person always gets the video (D10).**
   - It is stored as an outbound media item and delivered from the `tool.resumed` event,
     whether or not a copy is saved under `output_dir`.
   - The patched result tells the model where the copy is.
   - `upscale_factor` is checked (1.5–4).
   - Edit and upscale poll at their own model's pace.
9. **Fields the provider does not take are not sent.**
   - OpenRouter makes one video per request: `n > 1` is refused there, with a message saying
     so.
   - `negative_prompt` is not an OpenRouter field. It is dropped with a note, and
     `params.extra` can still pass one through `provider.options`.
   - `edit_video` sends the video as an `input_references` `video_url` with `task: "edit"`.
     `upscale_video` sends it the same way, with `upscale_factor` and `creativity: 0`.
   - Neither form has been tried against a real editing or upscaling model, which costs money.
     `params.extra` can add fields a model needs.
10. **The terminal shows the result when it comes.**
    - `agento task` prints the first answer, then `(waiting for generate_video to finish…)`.
      It waits for the job (up to its deadline plus a minute), then prints the follow-up and
      the file line before exiting.
    - `agento chat` shows the follow-up when it arrives and lists its files then, without
      waiting for the next message.
    - Telegram sends MP4 videos up to 50 MB with `sendVideo`, so they play in the chat; other
      videos go as documents.

## Consequences

- No turn waits for a provider job: the 10-minute turn Python could have is gone.
- A video that finishes while the session is busy is queued in the session inbox like any
  other command.
- Doctor reports which video tools are offered and with which model, and what to add when no
  model is configured.
- Video tools write files and cost money, so like `generate_image` they are never offered to
  untrusted callers. They need no approval, as in Python.
- The shell's background-task tool does not list video jobs. In the live run the model once
  asked it and was told there were none, which did no harm.
- Models still copy values into calls: in the live run the model sent `duration: 5`,
  `aspect_ratio: "16:9"` and a negative prompt nobody asked for. OpenRouter refuses values a
  model does not support (HTTP 400), and the tool returns that line, so the model can try
  again.
- Not tried yet:
  - a real (paid) video provider, which needs the owner's OK to spend;
  - Discord delivery of a large video. Discord's upload limit of 10 MB applies, and the
    channel says when a file is too large.
