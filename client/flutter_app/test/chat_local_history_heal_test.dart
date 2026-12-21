/// 本地历史 ID 统一与自愈回归（2026-12-20，主流单消息 ID 体系）。
///
/// 规范：本轮第 1 条助手消息 = `assistant-<uid>`，后续 = `assistant-<uid>-b2/-b3…`。
/// 旧的 `-b1` / `-bf` / `-hist-N` 别名读盘时必须归并/重写为规范 id 并删旧行。
library;

import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/models/chat_models.dart";
import "package:nextbot/core/utils/chat_local_history_heal.dart";

void main() {
  ChatMessage msg(
    String id,
    String text, {
    String role = "assistant",
    int order = 1000,
  }) =>
      ChatMessage(
        messageId: id,
        sessionId: "main",
        role: role,
        text: text,
        timestamp: DateTime.fromMillisecondsSinceEpoch(order),
        order: order,
      );

  test("规范 id 生成：首条=基础 id，后续=-b2/-b3（绝不生成 -b1）", () {
    expect(canonicalAssistantBubbleId("msg-1", 0), "assistant-msg-1");
    expect(canonicalAssistantBubbleId("msg-1", 1), "assistant-msg-1-b2");
    expect(canonicalAssistantBubbleId("msg-1", 2), "assistant-msg-1-b3");
    expect(assistantBaseIdOfAny("assistant-msg-1-b1"), "assistant-msg-1");
    expect(assistantBaseIdOfAny("assistant-msg-1-b2"), "assistant-msg-1");
    expect(assistantBaseIdOfAny("assistant-msg-1-bf"), "assistant-msg-1");
    expect(assistantBaseIdOfAny("assistant-msg-1-hist-0"), "assistant-msg-1");
    expect(assistantAnchorUidOfId("v1"), "");
  });

  test("旧别名去重：旧基础 id 与 -b1 同文共存 → 只留规范基础 id，删掉 -b1", () {
    final ({
      List<ChatMessage> kept,
      List<String> removedIds,
      List<ChatMessage> rewrites,
    }) r = healDuplicateAssistantVariants(<ChatMessage>[
      msg("msg-1", "读给你听", role: "user"),
      msg("assistant-msg-1-b1", "大哥，这段话我给你读一遍。"),
      msg("assistant-msg-1", "大哥，这段话我给你读一遍。"),
      msg("v1", ""),
    ]);
    expect(r.kept.map((ChatMessage m) => m.messageId).toList(),
        <String>["msg-1", "assistant-msg-1", "v1"]);
    expect(r.removedIds, <String>["assistant-msg-1-b1"]);
    expect(r.rewrites, isEmpty);
  });

  test("旧回填 -hist-N 与 -b1 同文 → 归并为规范基础 id 并重写落库", () {
    final ({
      List<ChatMessage> kept,
      List<String> removedIds,
      List<ChatMessage> rewrites,
    }) r = healDuplicateAssistantVariants(<ChatMessage>[
      msg("assistant-u1-hist-0", "嗯，我在。"),
      msg("assistant-u1-b1", "嗯，我在。"),
    ]);
    expect(r.kept.map((ChatMessage m) => m.messageId).toList(),
        <String>["assistant-u1"]);
    expect(r.removedIds.toSet(),
        <String>{"assistant-u1-hist-0", "assistant-u1-b1"});
    expect(r.rewrites.map((ChatMessage m) => m.messageId).toList(),
        <String>["assistant-u1"]);
  });

  test("真·分泡不误伤：旧 -b1/-b2 同文两条都保留，并重排成基础 id 与 -b2", () {
    final ({
      List<ChatMessage> kept,
      List<String> removedIds,
      List<ChatMessage> rewrites,
    }) r = healDuplicateAssistantVariants(<ChatMessage>[
      msg("assistant-u1-b1", "好。", order: 1000),
      msg("assistant-u1-b2", "好。", order: 2000),
    ]);
    expect(r.kept.map((ChatMessage m) => m.messageId).toList(),
        <String>["assistant-u1", "assistant-u1-b2"]);
    expect(r.removedIds, <String>["assistant-u1-b1"]);
    expect(r.rewrites.length, 1);
  });

  test("同轮不同正文：旧基础 id 与 -b1 都保留并按时间线重排为规范 id", () {
    final ({
      List<ChatMessage> kept,
      List<String> removedIds,
      List<ChatMessage> rewrites,
    }) r = healDuplicateAssistantVariants(<ChatMessage>[
      msg("assistant-u1", "第一句", order: 1000),
      msg("assistant-u1-b1", "第二句", order: 2000),
    ]);
    expect(r.kept.map((ChatMessage m) => m.messageId).toList(),
        <String>["assistant-u1", "assistant-u1-b2"]);
    expect(r.removedIds, <String>["assistant-u1-b1"]);
    expect(r.kept.map((ChatMessage m) => m.text).toList(),
        <String>["第一句", "第二句"]);
  });

  test("新规范 id 已是唯一形态：无改写无删除，同文分泡保留", () {
    final ({
      List<ChatMessage> kept,
      List<String> removedIds,
      List<ChatMessage> rewrites,
    }) r = healDuplicateAssistantVariants(<ChatMessage>[
      msg("assistant-u1", "好。", order: 1000),
      msg("assistant-u1-b2", "好。", order: 2000),
    ]);
    expect(r.kept.length, 2);
    expect(r.removedIds, isEmpty);
    expect(r.rewrites, isEmpty);
  });

  test("旧追加泡 -bf 单条 → 重写为规范基础 id", () {
    final ({
      List<ChatMessage> kept,
      List<String> removedIds,
      List<ChatMessage> rewrites,
    }) r = healDuplicateAssistantVariants(<ChatMessage>[
      msg("assistant-u1-bf", "成稿正文。"),
    ]);
    expect(r.kept.single.messageId, "assistant-u1");
    expect(r.removedIds, <String>["assistant-u1-bf"]);
    expect(r.rewrites.single.messageId, "assistant-u1");
  });
}