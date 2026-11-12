/**
 * Completion notices on Telegram carry the whole result, not a 300-character
 * summary. The Telegram half runs the real connector over a fake Bot API: the
 * notice is one `sendMessage` call for the host, and the connector is what
 * turns it into messages Telegram accepts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-full-notice-'));
const storeDir = path.join(root, 'store');
const groupsDir = path.join(root, 'groups');
for (const dir of [storeDir, groupsDir]) fs.mkdirSync(dir, { recursive: true });
// Keep the real config module from persisting a session secret in the repo.
process.env.WEB_SESSION_SECRET ??= 'automation-full-notice-test-secret';

const api = vi.hoisted(() => ({
  sendMessage: vi.fn(async (..._args: unknown[]) => ({})),
  getMe: vi.fn(async () => ({ id: 1, username: 'notice_bot' })),
  config: { use: vi.fn() },
  stop: null as (() => void) | null,
}));

vi.mock('grammy', () => ({
  Bot: class {
    api = {
      config: api.config,
      getMe: api.getMe,
      sendMessage: api.sendMessage,
    };
    on() {
      return this;
    }
    start(options: { onStart?: () => void }) {
      options.onStart?.();
      return new Promise<void>((resolve) => {
        api.stop = resolve;
      });
    }
    stop() {
      api.stop?.();
      api.stop = null;
    }
  },
  InputFile: class {},
}));
vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  DATA_DIR: root,
  STORE_DIR: storeDir,
  GROUPS_DIR: groupsDir,
  TIMEZONE: 'Asia/Shanghai',
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const store = await import('../src/automation-store.js');
const scheduler = await import('../src/automation-scheduler.js');
const { createAutomationCore } = await import('../src/automation-service.js');
const harness = await import('./automation-harness.js');
const { logger } = await import('../src/logger.js');
const { CHANNEL_PREFIXES } = await import('../src/channel-prefixes.js');
const { createTelegramConnection } = await import('../src/telegram.js');
const { TELEGRAM_MESSAGE_LIMIT } = await import('../src/telegram-outbound.js');
const { retryUnscopedImSend } = await import('../src/im-send-retry-policy.js');

import type { AutomationActor } from '../src/automation-contract.js';
import type { AutomationEngine } from '../src/automation-scheduler.js';

const WS = 'web:fullnotice';
const OWNER = 'owner-1';
const TELEGRAM = `${CHANNEL_PREFIXES.telegram}91157619`;
const web: AutomationActor = { kind: 'web', userId: OWNER, isAdmin: true };
const NOTE = '…（全文见会话）';
const MAX = 12_000;

beforeAll(() => {
  process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP = '1';
  db.initDatabase();
  harness.seedWorkspace(db, { jid: WS, owner: OWNER, host: true });
});

afterAll(() => {
  db.closeDatabase();
  delete process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP;
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  store.deleteAutomations(store.listAutomations({}).map((a) => a.id));
});

/** A report of `paragraphs` numbered paragraphs, a few hundred characters each. */
function report(paragraphs: number): string {
  return Array.from(
    { length: paragraphs },
    (_, i) =>
      `**${i + 1}. 第 ${i + 1} 台主机** ` +
      `pm-hedge.service 仍在重启循环，journal 第 ${i + 1} 段：`.repeat(6),
  ).join('\n\n');
}

/** A world with one fresh-session automation created from the chat `route`. */
function world(
  route: string,
  overrides: Parameters<typeof harness.createFakeRuntime>[0] = {},
) {
  const clock = new harness.FakeClock(Date.parse('2026-11-13T00:00:00Z'));
  const runtime = harness.createFakeRuntime(overrides);
  const core = createAutomationCore(runtime.deps, {
    now: clock.now,
    scriptIdleTimeoutMs: () => 5_000,
  });
  const engine = core.scheduler as AutomationEngine;
  const service = core.service;
  const owner: AutomationActor = {
    kind: 'owner_turn',
    userId: OWNER,
    isAdmin: true,
    workspaceJid: WS,
    sessionJid: `${WS}#agent:chat`,
    sourceRouteJid: route,
  };
  runtime.sessions.add(`${WS}#agent:chat`);
  const automation = service.create(owner, {
    workspaceJid: WS,
    ...harness.draft({ name: '安全巡检', schedule: { kind: 'manual' } }),
  });
  const settle = async (
    outcome: Parameters<typeof service.runSink.onRunInputSettled>[1],
  ) => {
    clock.advance(60_000);
    const run = await service.runNow(web, automation.id);
    await engine.idle();
    service.runSink.onRunInputSettled(run.id, outcome);
    await new Promise((resolve) => setImmediate(resolve));
    return run;
  };
  const texts = () => runtime.notices.map((n) => n.text);
  return { runtime, settle, texts };
}

describe('completion notices on Telegram carry the whole result', () => {
  test('the cap is a named constant of 12000 characters', () => {
    expect(scheduler.AUTOMATION_NOTICE_FULL_TEXT_MAX).toBe(MAX);
  });

  test('a long result is told in full, starting on a line of its own', async () => {
    const w = world(TELEGRAM);
    const result = report(20);
    expect(result.length).toBeGreaterThan(TELEGRAM_MESSAGE_LIMIT);
    expect(result.length).toBeLessThan(MAX);

    await w.settle({ status: 'success', resultText: result });

    expect(w.runtime.notices).toEqual([
      { routeJid: TELEGRAM, text: `自动化「安全巡检」已完成：\n\n${result}` },
    ]);
  });

  test('a one-line result keeps the one-line notice', async () => {
    const w = world(TELEGRAM);
    await w.settle({ status: 'success', resultText: '  四台主机均正常  ' });
    await w.settle({ status: 'success', resultText: null });
    expect(w.texts()).toEqual([
      '自动化「安全巡检」已完成：四台主机均正常',
      '自动化「安全巡检」已完成，结果见会话',
    ]);
  });

  test('a result at the cap is whole; one past it is cut with a pointer to the session', async () => {
    const w = world(TELEGRAM);
    const atCap = '甲'.repeat(MAX);
    await w.settle({ status: 'success', resultText: atCap });
    await w.settle({ status: 'success', resultText: `${atCap}乙` });
    await w.settle({
      status: 'success',
      resultText: `${report(60)}\n\n结尾不应出现`,
    });

    const [whole, onePast, long] = w.texts();
    expect(whole).toBe(`自动化「安全巡检」已完成：${atCap}`);
    expect(onePast).toBe(`自动化「安全巡检」已完成：${atCap}${NOTE}`);
    const head = '自动化「安全巡检」已完成：\n\n';
    expect(long.startsWith(head)).toBe(true);
    expect(long.endsWith(NOTE)).toBe(true);
    expect(long).not.toContain('结尾不应出现');
    expect(long.slice(head.length, -NOTE.length)).toBe(
      report(60).slice(0, MAX),
    );
  });

  test('the cut never leaves half of a surrogate pair', async () => {
    const w = world(TELEGRAM);
    // The pair straddles the cap: its high half is character 12000.
    await w.settle({
      status: 'success',
      resultText: `${'a'.repeat(MAX - 1)}😀${'b'.repeat(50)}`,
    });
    expect(w.texts()).toEqual([
      `自动化「安全巡检」已完成：${'a'.repeat(MAX - 1)}${NOTE}`,
    ]);
  });

  test('failure and recovery notices keep their wording', async () => {
    const w = world(TELEGRAM);
    const error = `ssh 超时：${'x'.repeat(400)}`;
    await w.settle({ status: 'failed', error });
    await w.settle({ status: 'success', resultText: '恢复了' });
    expect(w.texts()).toEqual([
      `自动化「安全巡检」运行失败：${error}`,
      '自动化「安全巡检」已恢复正常',
      '自动化「安全巡检」已完成：恢复了',
    ]);
  });

  test('a notice the channel does not accept is logged, not lost silently', async () => {
    const w = world(TELEGRAM, {
      sendAutomationNotice: async () => {
        throw new Error('渠道没有确认收到自动化通知');
      },
    });
    await w.settle({ status: 'success', resultText: report(20) });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      'Sending an automation notice failed',
    );
  });
});

describe('every other channel keeps the 300-character summary', () => {
  test.each(
    Object.entries(CHANNEL_PREFIXES).filter(([type]) => type !== 'telegram'),
  )('%s', async (_type, prefix) => {
    const route = `${prefix}chat-1`;
    const w = world(route);
    const result = report(20);
    await w.settle({ status: 'success', resultText: result });
    await w.settle({ status: 'success', resultText: 'a\nb' });
    expect(w.runtime.notices).toEqual([
      {
        routeJid: route,
        text: `自动化「安全巡检」已完成：${result.slice(0, 300)}…`,
      },
      { routeJid: route, text: '自动化「安全巡检」已完成：a\nb' },
    ]);
  });
});

describe('the Telegram connector splits a full-text notice', () => {
  let connection: ReturnType<typeof createTelegramConnection> | null = null;

  afterEach(async () => {
    if (connection) {
      await connection.disconnect();
      connection = null;
    }
  });

  async function connect() {
    connection = createTelegramConnection({ botToken: 'test-token' });
    expect(
      await connection.connect({
        onNewChat: vi.fn(),
        isChatAuthorized: () => true,
      }),
    ).toBe(true);
    return connection;
  }

  /** The longest notice the scheduler can produce for `result`. */
  async function noticeFor(result: string): Promise<string> {
    const w = world(TELEGRAM);
    await w.settle({ status: 'success', resultText: result });
    return w.texts()[0];
  }

  test('a notice at the cap goes out as several messages, each within the Bot API limit', async () => {
    const notice = await noticeFor(`${report(60)}\n\n溢出`);
    expect(notice.length).toBeGreaterThan(MAX);
    const conn = await connect();

    await conn.sendMessage('91157619', notice);

    const sent = api.sendMessage.mock.calls.map((call) => String(call[1]));
    expect(sent.length).toBeGreaterThanOrEqual(4);
    for (const html of sent) {
      expect(html.length).toBeGreaterThan(0);
      expect(html.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_LIMIT);
    }
    // Nothing is dropped between the pieces: every paragraph number of the
    // part that fits is there, in order, and the pointer closes the last one.
    const joined = sent.join('\n');
    const numbers = [...joined.matchAll(/<b>(\d+)\. 第/g)].map((m) =>
      Number(m[1]),
    );
    const expected = [...notice.matchAll(/\*\*(\d+)\. 第/g)].map((m) =>
      Number(m[1]),
    );
    expect(expected.length).toBeGreaterThan(20);
    expect(numbers).toEqual(expected);
    expect(sent.at(-1)!.endsWith(NOTE)).toBe(true);
    expect(sent[0].startsWith('自动化「安全巡检」已完成：')).toBe(true);
  });

  test('a piece Telegram refuses fails the notice without resending the pieces already sent', async () => {
    const notice = await noticeFor(report(20));
    const conn = await connect();
    // A refusal the connector cannot recover from. (Not "message is too
    // long": the connector resends a piece refused for that as plain text.)
    api.sendMessage.mockResolvedValueOnce({}).mockRejectedValueOnce(
      Object.assign(new Error('403: Forbidden: bot was blocked by the user'), {
        error_code: 403,
        description: 'Forbidden: bot was blocked by the user',
      }),
    );

    // The host's notice path: no outbox, bounded retry of pre-accept failures.
    const result = await retryUnscopedImSend(
      () => conn.sendMessage('91157619', notice),
      { sleep: async () => {} },
    );

    expect(result.ok).toBe(false);
    expect(result.outcome).toBe('uncertain');
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
  });
});
