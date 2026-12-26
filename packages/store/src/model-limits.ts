import type { Db } from './driver.ts';

export interface ModelLimitRecord {
  /** Identifies a model at a provider (see ModelInfoService.key). */
  key: string;
  kind: 'learned' | 'discovered';
  entryId: string;
  maxInputTokens: number;
  maxOutputTokens?: number;
  limitIncludesOutput?: boolean;
  /** Where it came from: the provider API used, or the overflow that taught it. */
  detail: string;
  observedAt: number;
}

/** Context windows that outlive a restart: learned from overflows, discovered from providers. */
export class ModelLimitsRepo {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  async load(): Promise<ModelLimitRecord[]> {
    return (await this.db.selectFrom('model_limits').selectAll().execute()).map((r) => ({
      key: r.key, kind: r.kind as ModelLimitRecord['kind'], entryId: r.entry_id, maxInputTokens: r.max_input_tokens,
      ...(r.max_output_tokens !== null ? { maxOutputTokens: r.max_output_tokens } : {}),
      ...(r.limit_includes_output !== null ? { limitIncludesOutput: r.limit_includes_output === 1 } : {}),
      detail: r.detail, observedAt: r.observed_at,
    }));
  }

  async save(r: ModelLimitRecord): Promise<void> {
    const row = {
      key: r.key, kind: r.kind, entry_id: r.entryId, max_input_tokens: r.maxInputTokens, max_output_tokens: r.maxOutputTokens ?? null,
      limit_includes_output: r.limitIncludesOutput === undefined ? null : r.limitIncludesOutput ? 1 : 0, detail: r.detail, observed_at: r.observedAt,
    };
    await this.db.insertInto('model_limits').values(row).onConflict((oc) => oc.columns(['key', 'kind']).doUpdateSet(row)).execute();
  }

  /** Forgets everything recorded for a key, or for an entry id. */
  async delete(match: { key?: string; entryId?: string }): Promise<number> {
    let q = this.db.deleteFrom('model_limits');
    if (match.key) q = q.where('key', '=', match.key);
    else if (match.entryId) q = q.where('entry_id', '=', match.entryId);
    else return 0;
    return Number((await q.executeTakeFirst()).numDeletedRows);
  }
}
