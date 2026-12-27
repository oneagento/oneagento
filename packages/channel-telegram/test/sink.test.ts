import { describe, expect, it } from 'vitest';
import type { Notification } from '@oneagento/store';
import { TelegramApi } from '../src/api.ts';
import { telegramSink } from '../src/feature.ts';
import { FakeTelegram } from './fake-telegram.ts';

const alert = { id: 'ntf_1', level: 'critical', text: 'Disk full' } as Notification;

describe('the notifier\'s telegram sink (spec 15, ADR 0015 §10)', () => {
  // TST-1098
  it('sends the alert to the configured chat', async () => {
    const tg = new FakeTelegram();
    const sink = telegramSink(() => new TelegramApi({ token: tg.token, fetch: tg.fetch }))({ chat_id: '100' });
    expect(await sink.deliver(alert, '⚠️ [CRITICAL] Disk full\n\nReply `/continue ntf_1` for full incident context.')).toEqual({ ok: true });
    expect(tg.sent()[0]?.params).toMatchObject({ chat_id: '100', text: '⚠️ [CRITICAL] Disk full\n\nReply <code>/continue ntf_1</code> for full incident context.' });
  });

  // TST-1099: Python failed with "not registered" when the channel was not running. This sink
  // needs only the token, so it fails, with the reason, when it has no token or cannot send.
  it('reports a failure, with the reason, when it cannot send', async () => {
    const noToken = telegramSink(() => 'no bot token: set channels.telegram.bot_token')({ chat_id: '100' });
    expect(await noToken.deliver(alert, 'x')).toEqual({ ok: false, error: 'no bot token: set channels.telegram.bot_token' });

    const tg = new FakeTelegram();
    tg.failures.set('sendMessage', [[403, 'Forbidden: bot was blocked by the user']]);
    const blocked = telegramSink(() => new TelegramApi({ token: tg.token, fetch: tg.fetch }))({ chat_id: '100' });
    expect(await blocked.deliver(alert, 'x')).toEqual({ ok: false, error: 'Telegram 403: Forbidden: bot was blocked by the user' });
    expect(await telegramSink(() => new TelegramApi({ token: tg.token, fetch: tg.fetch }))({}).deliver(alert, 'x')).toMatchObject({ ok: false, error: expect.stringContaining('no chat_id') });
  });
});
