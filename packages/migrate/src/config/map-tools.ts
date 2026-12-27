import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { isDict } from './pyconfig.ts';
import type { Dict } from './pyconfig.ts';
import { bool, clamp, num, str, strList } from './ctx.ts';
import type { ConvertCtx } from './ctx.ts';
import { mapGroups } from './map-agents.ts';

/**
 * Memory, knowledge, compaction, skills and the tool sections (ADR 0029 decisions 5 and 7).
 * Python's image and audio tools were built in and on by default; in Node they are plugins,
 * and listing the plugin is the switch.
 */

const copyIf = (ctx: ConvertCtx, from: string, to: string, fn: (v: unknown) => unknown = (v) => v): void => {
  if (ctx.has(from)) ctx.set(to, fn(ctx.get(from, undefined)));
};

/** A Python path (already absolute when it started with `./`) → absolute, against the Python root. */
const pyPath = (ctx: ConvertCtx, p: string): string => (isAbsolute(p) ? p : resolve(ctx.root, p));

/** Inside the Python workspace → the same place in the Node workspace (the data import copies it). */
function workspaceRelative(ctx: ConvertCtx, p: string): string | undefined {
  const rel = relative(join(ctx.root, 'workspace'), pyPath(ctx, p));
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : rel === '' ? '.' : undefined;
}

export function kbId(id: string): string {
  let out = id.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^[^a-z0-9]+/, '').slice(0, 63);
  if (!out) out = 'kb';
  return out;
}

export function mapMemory(ctx: ConvertCtx): void {
  copyIf(ctx, 'memory.enabled', 'memory.enabled', (v) => bool(v, true));
  copyIf(ctx, 'memory.max_save_length', 'memory.max_save_length', (v) => clamp(Math.trunc(num(v, 500)), 50, 4000));
  copyIf(ctx, 'memory.auto_feed_top_k', 'memory.auto_feed.top_k', (v) => clamp(Math.trunc(num(v, 3)), 0, 20));
  copyIf(ctx, 'memory.auto_feed_min_score', 'memory.auto_feed.min_score', (v) => clamp(num(v, 0.3), 0, 1));
  if (ctx.has('memory.auto_feed_category')) {
    const c = str(ctx.get('memory.auto_feed_category', 'all'));
    ctx.set('memory.auto_feed.category', ['all', 'facts', 'history'].includes(c) ? c : 'all');
  }
  copyIf(ctx, 'memory.facts.reconcile', 'memory.facts.reconcile', (v) => (['similarity', 'llm', 'off'].includes(str(v)) ? v : 'similarity'));
  copyIf(ctx, 'memory.facts.duplicate_threshold', 'memory.facts.duplicate_threshold', (v) => clamp(num(v, 0.92), 0, 1));
  if (ctx.has('summarizer.save_to_memory')) {
    const on = bool(ctx.get('summarizer.save_to_memory', true), true);
    ctx.set('memory.from_summaries', { save_summary: on, extract_facts: on });
  }
  const size = clamp(Math.trunc(num(ctx.get('memory.rag.chunk_size', 500), 500)), 50, 20000);
  let overlap = Math.max(0, Math.trunc(num(ctx.get('memory.rag.chunk_overlap', 50), 50)));
  if (overlap >= size) {
    overlap = Math.floor(size / 10);
    ctx.note('warn', 'memory.rag.chunk_overlap', `was not smaller than chunk_size; set to ${overlap}`);
  }
  if (ctx.has('memory.rag.chunk_size')) ctx.set('memory.chunk_size', size);
  if (ctx.has('memory.rag.chunk_overlap') || overlap !== 50) ctx.set('memory.chunk_overlap', overlap);
  const r = ctx.dict('memory.rag.retrieval');
  if (Object.keys(r).length) {
    const out: Dict = {};
    if (['hybrid', 'vector', 'keyword'].includes(str(r.mode))) out.mode = r.mode;
    if (r.vector_weight !== undefined) out.vector_weight = Math.max(0, num(r.vector_weight, 0.7));
    if (r.text_weight !== undefined) out.text_weight = Math.max(0, num(r.text_weight, 0.3));
    if (r.candidate_multiplier !== undefined) out.candidate_multiplier = Math.max(1, Math.trunc(num(r.candidate_multiplier, 4)));
    if (isDict(r.recency)) out.recency = { enabled: bool(r.recency.enabled, false), half_life_days: Math.max(0.01, num(r.recency.half_life_days, 30)) };
    if (isDict(r.mmr)) out.mmr = { enabled: bool(r.mmr.enabled, false), lambda: clamp(num(r.mmr.lambda_mult ?? r.mmr.lambda, 0.7), 0, 1) };
    ctx.set('memory.retrieval', out);
  }
  const backend = str(ctx.get('memory.backend', 'jsonl'));
  if (backend !== 'rag') ctx.note('info', 'memory.backend', `Python searched its ${backend} memory by word overlap; Node searches by words (BM25) until an embedding model is set, so memory.auto_feed.min_score may need tuning`);

  // Knowledge bases, and the legacy watched folders (CFG-073).
  const bases: Dict[] = [];
  const ids = new Set<string>();
  const add = (b: Dict, key: string) => {
    const pyId = str(b.id);
    let id = kbId(pyId);
    for (let i = 2; ids.has(id); i++) id = `${kbId(pyId).slice(0, 60)}-${i}`;
    ids.add(id);
    ctx.kbIds.set(pyId, id);
    const out: Dict = { id };
    if (str(b.description)) out.description = str(b.description);
    out.sources = strList(b.sources).map((p) => pyPath(ctx, p));
    if (b.watch === true) out.watch = true;
    const em = str(b.embedding_model);
    if (em) {
      const node = ctx.modelIds.get(`embedding:${em}`);
      if (node) out.embedding_model = node;
      else ctx.note('warn', `${key}.embedding_model`, `'${em}' was not converted (no Node equivalent); this base uses the default embedding model`);
    }
    if (num(b.chunk_size, 0) > 0) out.chunk_size = Math.trunc(num(b.chunk_size, 0));
    if (num(b.chunk_overlap, -1) >= 0) out.chunk_overlap = Math.trunc(num(b.chunk_overlap, -1));
    const ext = strList(b.extensions);
    if (ext.length) out.extensions = ext;
    // Python split every file as plain text; Node's `auto` splits Markdown by heading (other chunk ids).
    out.chunker = 'text';
    const collection = str(b.collection ?? b.collection_name);
    if (collection && /^[A-Za-z0-9_.-]+$/.test(collection)) out.collection = collection;
    else if (id !== pyId && /^[A-Za-z0-9_.-]+$/.test(`kb_${pyId}`)) out.collection = `kb_${pyId}`;
    if (id !== pyId) ctx.note('info', key, `id '${pyId}' became '${id}' (Node ids are lowercase)`);
    bases.push(out);
  };
  ctx.get<unknown[]>('knowledge.bases', []).forEach((b, i) => isDict(b) && str(b.id) && add(b, `knowledge.bases[${i}]`));
  if (ctx.get('memory.rag.watch.enabled', false) === true) {
    ctx.get<unknown[]>('memory.rag.watch.directories', []).forEach((d, i) => {
      const entry = typeof d === 'string' ? { path: d } : isDict(d) ? d : undefined;
      if (!entry || !str(entry.path)) return;
      const path = pyPath(ctx, str(entry.path));
      const id = str(entry.collection) || basename(path);
      if (ctx.kbIds.has(id)) return;
      add({ id, description: `Files from ${path}`, sources: [path], watch: true, collection: id }, `memory.rag.watch.directories[${i}]`);
    });
  }
  if (bases.length) ctx.set('knowledge.bases', bases);
  copyIf(ctx, 'knowledge.top_k', 'knowledge.top_k', (v) => clamp(Math.trunc(num(v, 5)), 1, 20));
}

export function mapCompaction(ctx: ConvertCtx): void {
  const s = ctx.dict('summarizer');
  const mode = str(s.trigger_mode, 'message_count');
  if (s.enabled === false || mode === 'never') ctx.set('compaction.enabled', false);
  else ctx.note('info', 'summarizer.trigger_mode', `Python summarized by ${mode === 'context_cap' ? `a ${num(s.context_cap_tokens, 6000)}-token cap` : `every ${num(s.summarize_every_n_messages, 8)} messages`}; Node summarizes when a conversation reaches 75% of the model's window (compaction.trigger_percent)`);
  if (str(s.instructions)) ctx.set('compaction.instructions', str(s.instructions));
  if (s.failure_backoff !== undefined) ctx.set('compaction.failure_backoff', bool(s.failure_backoff, true));
  if (s.agent_tool_enabled !== undefined) ctx.set('compaction.agent_tool', bool(s.agent_tool_enabled, false));
  if (Array.isArray(s.hooks)) {
    const hooks = strList(s.hooks).filter((h) => h === 'state_snapshot');
    const unknown = strList(s.hooks).filter((h) => h !== 'state_snapshot');
    if (unknown.length) ctx.note('info', 'summarizer.hooks', `${unknown.join(', ')}: unknown to Node; left out`);
    ctx.set('compaction.hooks', hooks);
  }
  // Per-channel and heartbeat overrides: only `never` and the instructions have a Node meaning.
  const override = (o: unknown, key: string): Dict | undefined => {
    if (!isDict(o)) return undefined;
    const out: Dict = {};
    if (str(o.trigger_mode) === 'never') out.enabled = false;
    if (str(o.instructions)) out.instructions = str(o.instructions);
    const lost = ['summarize_every_n_messages', 'context_cap_tokens', 'keep_recent_messages', 'model_id'].filter((k) => o[k] !== undefined && o[k] !== null);
    if (lost.length) ctx.note('info', key, `${lost.join(', ')}: no Node equivalent (compaction works on a share of the window)`);
    return Object.keys(out).length ? out : undefined;
  };
  const byChannel: Dict = {};
  for (const ch of ['web', 'cli', 'mcp', 'telegram', 'discord']) {
    const o = override(ctx.get(`channels.${ch}.summarizer_override`, undefined), `channels.${ch}.summarizer_override`);
    if (o) byChannel[ch] = o;
  }
  for (const ch of ['network', 'a2a']) if (ctx.has(`channels.${ch}.summarizer_override`)) ctx.note('info', `channels.${ch}.summarizer_override`, 'no per-channel compaction setting for this channel in Node');
  if (Object.keys(byChannel).length) ctx.set('compaction.by_channel', byChannel);
  // Python's heartbeat default is trigger_mode never (config_models.py:1211).
  const hb = override(ctx.has('heartbeat.summarizer_override') ? ctx.get('heartbeat.summarizer_override', {}) : { trigger_mode: 'never' }, 'heartbeat.summarizer_override');
  if (hb) ctx.set('compaction.by_kind', { heartbeat: hb });
}

/** Python's two jails (file and shell tools) → Node's one `workspace.roots` (H7). */
function mapWorkspace(ctx: ConvertCtx): void {
  const files = ctx.has('file_ops_tools.confine_to') ? strList(ctx.get('file_ops_tools.confine_to', [])) : [join(ctx.root, 'workspace')];
  const shell = ctx.has('command_tools.confine_to') ? strList(ctx.get('command_tools.confine_to', [])) : [join(ctx.root, 'workspace')];
  let roots: string[];
  if (!files.length && !shell.length) {
    roots = [];
    ctx.note('warn', 'file_ops_tools.confine_to', 'Python let the file and shell tools reach any path; so does the converted config (workspace.roots: [])');
  } else {
    if (!files.length || !shell.length) ctx.note('warn', 'command_tools.confine_to', 'one of the file or shell tools was unconfined in Python; Node has one list for both, so both are now confined');
    roots = [...new Set([...shell, ...files].map((p) => pyPath(ctx, p)))];
  }
  const mapped = roots.map((p) => {
    const rel = workspaceRelative(ctx, p);
    return rel === '.' ? './workspace' : rel ? `./workspace/${rel}` : p;
  });
  const isDefault = mapped.length === 1 && mapped[0] === './workspace';
  if (!isDefault) ctx.set('workspace.roots', mapped);
  if (str(ctx.get('security.file_tools_confine_to', ''))) ctx.note('info', 'security.file_tools_confine_to', 'image, audio and send_file tools are confined to workspace.roots in Node');
}

/** Python tool settings that copy one to one (same names). */
const SAME: Record<string, string[]> = {
  file_ops_tools: ['enabled', 'enable_write', 'enable_edit', 'enable_append', 'enable_delete', 'enable_move', 'enable_copy', 'enable_search', 'max_file_size_bytes'],
  command_tools: ['enabled', 'shell', 'default_timeout_ms', 'max_timeout_ms', 'max_output_chars', 'enable_background', 'enable_monitor', 'max_background_tasks', 'monitor_batch_seconds', 'monitor_max_events', 'auto_approve', 'deny', 'block_foreground_sleep'],
  send_file_tool: ['enabled', 'max_file_size_bytes'],
};

export function mapTools(ctx: ConvertCtx): void {
  for (const [section, keys] of Object.entries(SAME)) for (const k of keys) copyIf(ctx, `${section}.${k}`, `${section}.${k}`);
  // Python auto-approved git reads; in Node they ask (spec 07 D18), since git runs programs a repository's config names.
  if (ctx.has('command_tools.auto_approve')) {
    const rules = strList(ctx.get('command_tools.auto_approve', []));
    const git = rules.filter((r) => /^git(\s|:|$)/.test(r.trim()));
    if (git.length) {
      ctx.set('command_tools.auto_approve', rules.filter((r) => !git.includes(r)));
      ctx.note('warn', 'command_tools.auto_approve', `${git.join(', ')} now ask first: git runs programs a repository's own config names (core.fsmonitor, diff.external), so an untrusted repo could run code. Add them back if you trust every repository in the workspace`);
    }
  }
  if (ctx.has('command_tools.env_mode')) {
    // As in Python: anything but "inherit" is scoped.
    ctx.set('command_tools.env_mode', ctx.get('command_tools.env_mode', 'scoped') === 'inherit' ? 'inherit' : 'scoped');
  }
  const env = ctx.dict('command_tools.env');
  if (Object.keys(env).length) ctx.note('warn', 'command_tools.env', `Node's shell tool has no extra environment variables (${Object.keys(env).join(', ')}); not carried over`);
  mapWorkspace(ctx);
  copyIf(ctx, 'security.egress_allow_hosts', 'egress.allow_hosts', (v) => strList(v));

  // Skills: Python's default folder list differs from Node's.
  copyIf(ctx, 'skills.enabled', 'skills.enabled', (v) => bool(v, true));
  ctx.set('skills.skills_dirs', (ctx.has('skills.skills_dirs') ? strList(ctx.get('skills.skills_dirs', [])) : [join(ctx.root, 'skills')]).map((p) => pyPath(ctx, p)));
  for (const k of ['always_inject', 'prompt_skill_trigger', 'self_config_enabled']) copyIf(ctx, `skills.${k}`, `skills.${k}`);
  if (ctx.has('skills.self_config_always_allow')) {
    const known = ['set_position_model', 'add_model_reference', 'toggle_tool', 'add_mcp_client_live'];
    const all = strList(ctx.get('skills.self_config_always_allow', []));
    const bad = all.filter((x) => !known.includes(x));
    if (bad.length) ctx.note('warn', 'skills.self_config_always_allow', `${bad.join(', ')}: unknown to Node; left out`);
    ctx.set('skills.self_config_always_allow', all.filter((x) => known.includes(x)));
  }

  const d = ctx.dict('tools.deferred');
  if (Object.keys(d).length) {
    const out: Dict = {};
    if (d.enabled !== undefined) out.enabled = bool(d.enabled, false);
    if (d.core_groups !== undefined) out.core_groups = mapGroups(ctx, strList(d.core_groups), 'tools.deferred.core_groups');
    if (d.always_load !== undefined) out.always_load = strList(d.always_load);
    if (d.max_catalog_chars !== undefined) out.max_catalog_chars = Math.max(500, Math.trunc(num(d.max_catalog_chars, 6000)));
    if (str(d.rebind_mode) === 'next_turn') ctx.note('info', 'tools.deferred.rebind_mode', 'Node always loads tools within the turn');
    if (d.heartbeat_always_load !== undefined) ctx.note('info', 'tools.deferred.heartbeat_always_load', "Node's heartbeat agent always has its own tools");
    ctx.set('tools.deferred', out);
  }
  const overrides = ctx.get<unknown[]>('tool_policy.overrides', []);
  if (Array.isArray(overrides) && overrides.length) ctx.note('warn', 'tool_policy.overrides', 'not carried over: Node sets permissions per MCP server tool (mcp.clients[].tools) and built-in tools have fixed ones');

  const presets = Object.keys(ctx.get<Dict | undefined>('tool_policy.presets', undefined) ?? {});
  if (presets.length) ctx.note('warn', 'tool_policy.presets', `not carried over: Node has no named tool lists (${presets.join(', ')}); write the tools on each agent (agents.catalog[].tools; ADR 0031)`);

  // Plugins: Python's image and audio tools default to on, generation to off.
  const image = ctx.get('image_tools.enabled', true) !== false;
  const audio = ctx.get('audio_tools.enabled', true) !== false;
  const desktop: Dict = {};
  if (image) {
    ctx.plugins.add('@oneagento/tools-image');
    for (const k of ['enable_save', 'enable_ocr']) copyIf(ctx, `image_tools.${k}`, `image_tools.${k}`);
    if (ctx.get('image_tools.enable_screenshot', true) !== false) desktop.enable_screenshot = true;
    const dir = str(ctx.get('image_tools.screenshot_dir', ''));
    const rel = dir ? workspaceRelative(ctx, dir) : undefined;
    if (rel && rel !== '.') desktop.screenshot_dir = rel;
  }
  if (audio) {
    ctx.plugins.add('@oneagento/tools-audio');
    for (const k of ['enable_transcribe', 'enable_tts', 'enable_save']) copyIf(ctx, `audio_tools.${k}`, `audio_tools.${k}`);
    for (const k of ['enable_record', 'enable_play', 'enable_speak']) if (ctx.get(`audio_tools.${k}`, true) !== false) desktop[k] = true;
    const dir = str(ctx.get('audio_tools.audio_dir', ''));
    const rel = dir ? workspaceRelative(ctx, dir) : undefined;
    if (rel && rel !== '.') {
      ctx.set('audio_tools.audio_dir', rel);
      desktop.audio_dir = rel;
    }
    ctx.note('action', 'audio_tools', 'Python used built-in speech libraries; Node needs models of kind transcription and speech (models: with kind: transcription / speech) before the audio tools appear');
  }
  if (Object.keys(desktop).length) {
    ctx.plugins.add('@oneagento/tools-desktop');
    // Each turned-off feature is written; the rest keep Node's defaults (on).
    const out: Dict = {};
    for (const k of ['enable_screenshot', 'enable_record', 'enable_play', 'enable_speak']) out[k] = desktop[k] === true;
    if (desktop.screenshot_dir) out.screenshot_dir = desktop.screenshot_dir;
    if (desktop.audio_dir) out.audio_dir = desktop.audio_dir;
    ctx.set('desktop_tools', out);
  }
  if (ctx.get('image_gen_tools.enabled', false) === true) {
    ctx.plugins.add('@oneagento/tools-imagegen');
    for (const k of ['enable_save_to_disk', 'return_mode']) copyIf(ctx, `image_gen_tools.${k}`, `image_gen_tools.${k}`);
    copyIf(ctx, 'image_gen_tools.max_images_per_call', 'image_gen_tools.max_images_per_call', (v) => clamp(Math.trunc(num(v, 1)), 1, 10));
    const rel = ctx.has('image_gen_tools.output_dir') ? workspaceRelative(ctx, str(ctx.get('image_gen_tools.output_dir', ''))) : undefined;
    if (rel && rel !== '.') ctx.set('image_gen_tools.output_dir', rel);
    else if (ctx.has('image_gen_tools.output_dir')) ctx.note('info', 'image_gen_tools.output_dir', 'outside the workspace; Node keeps generated images in the workspace (generated_images)');
  }
  if (ctx.get('video_gen_tools.enabled', false) === true) {
    ctx.plugins.add('@oneagento/tools-videogen');
    copyIf(ctx, 'video_gen_tools.enable_save_to_disk', 'video_gen_tools.enable_save_to_disk');
    copyIf(ctx, 'video_gen_tools.max_duration_seconds', 'video_gen_tools.max_duration_seconds', (v) => clamp(Math.trunc(num(v, 20)), 1, 600));
    copyIf(ctx, 'video_gen_tools.poll_timeout_seconds', 'video_gen_tools.poll_timeout_seconds', (v) => clamp(Math.trunc(num(v, 600)), 30, 86400));
    ctx.set('video_gen_tools.poll_interval_seconds', Math.max(0, num(ctx.get('video_gen_tools.poll_interval_seconds', 10), 10)));
    const rel = ctx.has('video_gen_tools.output_dir') ? workspaceRelative(ctx, str(ctx.get('video_gen_tools.output_dir', ''))) : undefined;
    if (rel && rel !== '.') ctx.set('video_gen_tools.output_dir', rel);
  }

  // Sub-agent limits (the per-agent switch is in map-agents).
  copyIf(ctx, 'sub_agents.default_timeout_s', 'sub_agents.default_timeout_s', (v) => clamp(num(v, 300), 10, 3600));
  copyIf(ctx, 'sub_agents.max_report_chars', 'sub_agents.max_report_chars', (v) => Math.max(500, Math.trunc(num(v, 8000))));
  if (ctx.get('channels.cli.tui', false) === true) ctx.plugins.add('@oneagento/tui');
}
