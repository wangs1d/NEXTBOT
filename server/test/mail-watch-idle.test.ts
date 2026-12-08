/**
 * MailWatchService IDLE 常驻连接单元测试。
 *
 * 覆盖事件驱动改造的核心行为：
 *   - 支持 IDLE 的客户端走常驻连接：首轮基线 → EXISTS 推送只处理新增邮件 → 幂等
 *   - 连接断开后如实进入 reconnect 模式，stop() 彻底退出
 *   - 不支持 IDLE 的客户端回落 fallback-poll（原有低频轮询调度）
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MailWatchService,
  type IncomingMail,
  type MailWatchClient,
  type MailWatchFetchedMail,
} from "../src/services/mail-watch-service.js";

/** 支持 IDLE 的假客户端：可手动触发 exists / close 事件。 */
class IdleMailbox {
  mails: MailWatchFetchedMail[] = [];
  connectCount = 0;
  logoutCount = 0;
  private existsCbs: Array<() => void> = [];
  private closeCbs: Array<(err?: Error) => void> = [];

  readonly client: MailWatchClient = {
    connect: async () => {
      this.connectCount += 1;
    },
    logout: async () => {
      this.logoutCount += 1;
    },
    mailboxOpen: async () => ({ uidValidity: 42n, exists: this.mails.length }),
    fetchRecentMessages: async (limit: number) => this.mails.slice(-limit),
    markSeen: async () => {},
    onExists: (cb) => {
      this.existsCbs.push(cb);
    },
    onClose: (cb) => {
      this.closeCbs.push(cb);
    },
    noop: async () => {},
  };

  add(uid: number, subject = "新邮件", textSnippet?: string): void {
    this.mails.push({ uid, from: "a@example.com", to: "me@example.com", subject, textSnippet });
  }

  emitExists(): void {
    for (const cb of [...this.existsCbs]) cb();
  }

  emitClose(err?: Error): void {
    for (const cb of [...this.closeCbs]) cb(err);
  }
}

function makeService(mailbox: IdleMailbox, received: IncomingMail[]): MailWatchService {
  return new MailWatchService({
    clientFactory: () => mailbox.client,
    onNewMessage: (mail) => {
      received.push(mail);
    },
    env: {
      MAIL_WATCH_ENABLED: "1",
      MAIL_WATCH_HOST: "imap.example.com",
      MAIL_WATCH_USER: "me@example.com",
      MAIL_WATCH_PASS: "secret",
    },
    persistPath: join(tmpdir(), `mail-watch-idle-${Date.now()}-${Math.random()}`, "uids.json"),
  });
}

async function waitFor(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("IDLE 常驻连接：首轮基线 → EXISTS 推送处理新增邮件 → 重复推送幂等", async () => {
  const mailbox = new IdleMailbox();
  mailbox.add(1, "历史邮件");
  const received: IncomingMail[] = [];
  const service = makeService(mailbox, received);

  service.start();
  await waitFor(() => service.status().mode === "idle");
  assert.equal(received.length, 0, "首轮只记基线，不把历史邮件当新消息");

  mailbox.add(2, "新邮件");
  mailbox.emitExists();
  // EXISTS 去抖 1s 后拉取
  await waitFor(() => received.length === 1);
  assert.equal(received[0].uid, 2);

  mailbox.emitExists();
  await sleep(1_300);
  assert.equal(received.length, 1, "重复 EXISTS 不重复回调（UID 幂等）");

  service.stop();
  assert.equal(service.status().running, false);
  assert.equal(service.status().mode, null);
  assert.ok(mailbox.logoutCount >= 1, "stop 时主动断开常驻连接");
});

test("连接断开：如实进入 reconnect 模式并记账；stop 后退出且不重连", async () => {
  const mailbox = new IdleMailbox();
  const received: IncomingMail[] = [];
  const service = makeService(mailbox, received);

  service.start();
  await waitFor(() => service.status().mode === "idle");

  mailbox.emitClose(new Error("socket reset by peer"));
  assert.equal(service.status().mode, "reconnect");
  assert.equal(service.status().consecutiveFailures, 1);
  assert.match(service.status().lastError ?? "", /socket reset/);

  service.stop();
  assert.equal(service.status().running, false);
  assert.equal(service.status().mode, null);
});

test("客户端不支持 IDLE：回落 fallback-poll 低频轮询", async () => {
  const legacy: MailWatchClient = {
    connect: async () => {},
    logout: async () => {},
    mailboxOpen: async () => ({ uidValidity: 7n, exists: 0 }),
    fetchRecentMessages: async () => [],
    markSeen: async () => {},
  };
  const service = new MailWatchService({
    clientFactory: () => legacy,
    env: {
      MAIL_WATCH_ENABLED: "1",
      MAIL_WATCH_HOST: "imap.example.com",
      MAIL_WATCH_USER: "me@example.com",
      MAIL_WATCH_PASS: "secret",
    },
    persistPath: join(tmpdir(), `mail-watch-fallback-${Date.now()}`, "uids.json"),
  });

  service.start();
  await waitFor(() => service.status().mode === "fallback-poll");
  assert.ok(service.status().lastPollAt, "降级路径仍完成第一轮拉取");
  service.stop();
});
