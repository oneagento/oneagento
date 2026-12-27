# ADR 0021 — Image generation (P7-02)

Date: 2026-12-17 · Status: **Accepted** (follows ADR 0020; implements spec 05 §4.3, spec 07 §4.4)

## Context

Python's `generate_image` tool makes images with a model from a separate registry,
`image_gen_models.registry`. That registry repeats the provider fields (`provider`, `base_url`,
`api_key`) in each entry. It knows three client kinds (spec 05 LLM-041):
- `openai`: the OpenAI SDK;
- `gemini`: the google-genai SDK (Imagen);
- anything else: a plain HTTP POST to the entry's own `base_url`.

The images are returned twice. The model gets text or an `image_url` block, depending on
`image_gen_tools.return_mode`. The person gets the images as a tool "artifact" that the session
stores and delivers.

The Node build already has one model registry. Each `models:` entry has a `kind` (`chat`,
`embedding`, `image`, …) and points at a shared `providers:` entry. Positions pick a model for
each use, and the compat API's `/engine/image-gen-models` routes already store image models
that way (`kind: image`, `positions.image_gen`).

## Decisions

1. **Image models are `models:` entries of kind `image`.** There is no separate registry.
   - The model is `positions.image_gen` if set, else the first image model (LLM-040).
   - Python's `image_gen_tools.model_id` becomes `positions.image_gen`.
   - Python's entry fields `size`, `quality` and `extra_params` become `params.size`,
     `params.quality` and `params.extra`. `params.endpoint` is new.
   - There are no defaults for size and quality. Python's `standard` default is a DALL·E value
     that OpenAI's gpt-image models reject, so an unset value means the provider's own default.

2. **Generation lives in the gateway** (`Gateway.generateImage`, `packages/llm/src/images.ts`).
   Providers, secrets, retries and debug capture are then the same as for chat. Each provider
   descriptor says how it makes images (`ProviderDescriptor.images`):
   - `openai`: `POST <base>/images/generations` with `{model, prompt, n, size?, quality?,
     ...extra}`, reading `b64_json`, or `url`, which is then fetched. Used for openai,
     openai-compatible, ollama, ollama-cloud and xai.
   - `http`: `POST` to one address with `{model, prompt, n, ...extra}`. It expects
     `{data:[{b64_json, media_type?}]}` back. This is Python's generic client and OpenRouter's
     Images API (`<base>/images`, checked 2026-12-17: 69 models).
   - `sdk`: an AI SDK image model, for gemini (Gemini image models via `generateContent`) and
     bedrock.
   - A model with `params.endpoint` (a full URL, or a path under the provider's address) is
     generic (`http`) whatever its provider. This is how a provider without a built-in image API
     is used. Without it, such a model is reported with what it needs (TCAT-070, TST-0661).
   - Groq, NVIDIA and Anthropic have no built-in image API.

3. **Size and quality are sent only when set**, by the call or by the entry.
   - OpenRouter's Images API rejects any field a model does not list, so sending a default
     would break most of its models (TST-0667).
   - For `sdk` providers, `quality` goes only to Bedrock. A size that is not `WIDTHxHEIGHT`, and
     anything else the provider ignores, comes back to the model as a note.

4. **The real format comes from the bytes** (PNG, JPEG, WebP, GIF, AVIF, SVG). Providers often
   say PNG for everything. The declared `media_type` is used only when the bytes are not
   recognised.

5. **No double charges.**
   - A failure before anything is made is retried with the chat retry policy: 429, 5xx, or no
     connection.
   - A timeout is never retried (`image_gen_tools.timeout_seconds`, default 120 s, as in
     TCAT-071), since the provider may have made and charged for images it never returned.
   - There is never a fallback to another model.
   - `n` above `max_images_per_call` is refused before any request.
   - The SDK path splits `n` into calls of the model's own size; Gemini makes one image per call.

6. **`generate_image` is in an optional plugin, `@oneagento/tools-imagegen`.**
   - It is offered only while an image model is configured. This is checked live through the
     tool's `when`, so adding a model at runtime makes the tool appear (TST-0669/0670).
     `agento doctor` says what to add when there is none.
   - Its permission is `auto` (no approval), as in Python, and its modes are `w, net`. So it is
     never offered to untrusted callers; that is a change from Python, where any caller who had
     the tool could spend the owner's money.

7. **The images always reach the person; `return_mode` decides what the model gets.**
   - Each image is stored in the media store (owner, conversation, outbound). Its media part is
     delivered by the channels as a file of the reply, the same path as other tool files. This
     replaces Python's artifact (TST-0673).
   - `path` (the default): the model gets a line saying the images were made and sent, the saved
     paths, and an attachment line per image. A model that cannot see images is safe (TST-0671).
   - `inline`: each image also comes with `[Generated image: …]` and is marked `inline`. A
     vision model sees it, through the follow-up message from ADR 0020. For other models the
     gateway leaves the attachment line (TST-0674).

8. **Copies go into the workspace, never outside it.**
   - With `enable_save_to_disk` (default on), each image is written to
     `<output_dir>/gen_<YYYYmmdd_HHMMSS>_image_<i>.<ext>`.
   - `output_dir` is resolved through the workspace jail; Python used the process folder,
     checked against an optional jail.
   - A second image in the same second gets a `_2` suffix and never replaces the first.
   - Each saved file and the provider call go in the turn's ledger.

9. **A terminal says where a reply's files are.**
   - `agento task` and `agento chat` list each file a reply carries: name, type, size and its
     path in the media store. Before this, a CLI user could not see that a picture was made.
   - The engine's `Reply` and the API's `Reply` (`POST /api/v2/messages` with `wait`) now carry
     `files`.

## Consequences

- The compat routes `/engine/image-gen-models` (stores `kind: image` and `positions.image_gen`)
  and the plugin read the same configuration.
- Python's `image_gen_models` / `image_gen_tools.model_id` keys have no Node equivalent of that
  name. Moving a Python config means writing the model under `models:` (recorded here; there is
  no automatic config migration).
- `tools/dev/fake-image-api.mjs` is a local stand-in image API, so T7.3 can be tried without
  spending money.
