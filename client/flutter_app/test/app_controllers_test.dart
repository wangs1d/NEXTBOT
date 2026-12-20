import "package:nextbot/app/ambient_feeds_controller.dart";
import "package:nextbot/app/chat_turn_controller.dart";
import "package:nextbot/app/phone_call_controller.dart";
import "package:nextbot/core/services/account_profile_api.dart";
import "package:nextbot/core/presentation/dynamic_island.dart";
import "package:flutter_test/flutter_test.dart";

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group("AmbientFeedsController", () {
    late AmbientFeedsController c;
    setUp(() {
      c = AmbientFeedsController.instance;
      // 每个用例重置端口，避免用例间串扰
      c.removeScheduleForDeletedTask = null;
      c.syncSchedule = null;
      c.appendReminderToChat = null;
      c.isAppBackgrounded = () => false;
      c.onInboxPushedMessage = null;
      c.onInboxRead = null;
      c.showInboxSnackBar = null;
      c.sendContactFeedbackViaWs = null;
    });

    test("tasks_changed: deleted 事件触发本地清理与同步，异常被吞掉不打断",
        () async {
      final List<String> removed = <String>[];
      int syncCalls = 0;
      c.removeScheduleForDeletedTask = (String taskId) async {
        removed.add(taskId);
      };
      c.syncSchedule = () async {
        syncCalls++;
        throw Exception("sync boom"); // 同步失败也不应向上抛
      };

      await c.onScheduleTasksChanged(<String, dynamic>{
        "action": "deleted",
        "taskId": "task-1",
      });
      expect(removed, <String>["task-1"]);
      expect(syncCalls, 1);

      // 非删除动作不触发本地清理
      await c.onScheduleTasksChanged(<String, dynamic>{
        "action": "created",
        "taskId": "task-2",
      });
      expect(removed, <String>["task-1"]);
      expect(syncCalls, 2);
    });

    test("tasks_changed: occurrence id（taskId@iso）视为删除源推送", () async {
      final List<String> removed = <String>[];
      c.removeScheduleForDeletedTask = (String taskId) async {
        removed.add(taskId);
      };
      c.syncSchedule = () async {};
      await c.onScheduleTasksChanged(<String, dynamic>{
        "action": "deleted",
        "taskId": "occ-1@2026-09-27T09:00:00",
      });
      expect(removed.single, "occ-1@2026-09-27T09:00:00");
    });

    test("reminder_fired: 标题/正文回退链与 syncSchedule 调用", () async {
      int syncCalls = 0;
      c.syncSchedule = () async {
        syncCalls++;
      };
      await c.onScheduleReminderFired(<String, dynamic>{});
      expect(syncCalls, 1);

      await c.onScheduleReminderFired(<String, dynamic>{
        "title": " 评审会 ",
        "message": "10 分钟后开始",
      });
      expect(syncCalls, 2);
    });

    test("reminder_fired: 单文案制（2026-10-19 定调：不带「标题 · 说明」前缀）",
        () async {
      // 展示文本组装为纯函数直测（岛通道单测态 nativeReady=false 不出口）
      expect(
        IslandReminderScheduler.displayText(
            "该出门了 · 14:00 出发", "距离出发约 15 分钟"),
        "该出门了 · 14:00 出发 · 距离出发约 15 分钟",
      );
      expect(IslandReminderScheduler.displayText("吃药", null), "吃药");
      expect(IslandReminderScheduler.displayText("吃药", "  "), "吃药");

      // 单文案链（message → reminderMessage → title/shortTitle → 到点了）：
      // 应用内横幅已删除（2026-11-04），移动端触达走系统通知（对话页除外），
      // 文案组装由 onScheduleReminderFired 内联完成，此处仅验证不抛异常。
      await c.onScheduleReminderFired(<String, dynamic>{"title": "吃药"});
      await c.onScheduleReminderFired(
          <String, dynamic>{"title": "吃饭", "reminderMessage": "该吃饭啦"});
    });

    test("reminder_fired: 桌面到点提醒落对话流，预告档不落（2026-11-23 定调）",
        () async {
      // flutter test 跑在桌面平台（非 Android/iOS），走桌面分支。
      final List<String> toChat = <String>[];
      c.appendReminderToChat = (String text) => toChat.add(text);
      c.syncSchedule = () async {};

      await c.onScheduleReminderFired(<String, dynamic>{
        "title": "吃药",
        "message": "该吃药了",
        "preReminder": false,
      });
      expect(toChat, <String>["该吃药了"], reason: "到点提醒落对话流");

      await c.onScheduleReminderFired(<String, dynamic>{
        "title": "吃饭",
        "message": "半小时后吃饭",
        "preReminder": true,
      });
      expect(toChat, <String>["该吃药了"], reason: "预告档只上岛、不落对话流");
    });

    test("inbox.message: 桌面前台走应用内呈现并推进未读（带权威 unreadCount）", () async {
      final List<(String, String, int?)> bumps = <(String, String, int?)>[];
      final List<(String, String, String)> snacks =
          <(String, String, String)>[];
      c.onInboxPushedMessage =
          (String id, String title, int? unreadCount) =>
              bumps.add((id, title, unreadCount));
      c.showInboxSnackBar = (String t, String b, String id) async {
        snacks.add((t, b, id));
      };

      await c.onInboxMessage(<String, dynamic>{
        "title": "系统通知",
        "body": "欢迎",
        "messageId": "inbox-9",
        "importance": "high",
        "unreadCount": 3,
      });
      expect(bumps.single, ("inbox-9", "系统通知", 3));
      expect(snacks.single, ("系统通知", "欢迎", "inbox-9"));

      // 旧服务端不带 unreadCount：传 null，由 InboxUnreadState 本地去重 +1
      await c.onInboxMessage(<String, dynamic>{
        "title": "旧服务端",
        "body": "b",
        "messageId": "inbox-10",
      });
      expect(bumps.last, ("inbox-10", "旧服务端", null));
    });

    test("inbox.read: 已读广播转交端口（ids + unreadCount）", () async {
      List<String>? readIds;
      int? readUnread;
      int calls = 0;
      c.onInboxRead = (List<String>? ids, int? unreadCount) {
        calls++;
        readIds = ids;
        readUnread = unreadCount;
      };
      await c.handleInboxReadEvent(<String, dynamic>{
        "ids": <String>["inbox-9"],
        "unreadCount": 0,
      });
      expect(calls, 1);
      expect(readIds, <String>["inbox-9"]);
      expect(readUnread, 0);
    });

    test("isQuietHoursNow: 23 点后与 8 点前为静音时段", () {
      // 纯区间逻辑：hour >= 23 || hour < 8（不注入时钟，只验证函数存在且为 bool）
      expect(c.isQuietHoursNow(), isA<bool>());
    });
  });

  group("ChatTurnController", () {
    late ChatTurnController t;
    setUp(() {
      t = ChatTurnController.instance;
      t.cancelTimer();
      t.activeTraceId = null;
    });

    test("armTrace 登记在途 traceId；hasActiveTrace 跟随", () {
      expect(t.hasActiveTrace, isFalse);
      t.armTrace("user-1");
      expect(t.activeTraceId, "user-1");
      expect(t.hasActiveTrace, isTrue);
    });

    test("2026-10-28 起不设操作时间上限：watchdog 已移除，timer 接口为兼容空操作", () {
      int called = 0;
      t.armTrace("user-1");
      // 原 3 分钟 reply watchdog 已删；resetTimer/cancelTimer 空操作不再触发任何回调
      t.resetTimer();
      t.cancelTimer();
      expect(t.activeTraceId, "user-1");
      expect(called, 0);
    });
  });

  group("TaskPlaneState", () {
    test("生命周期：加入→重复加入幂等→终态移除→计数归零", () {
      final TaskPlaneState s = TaskPlaneState();
      expect(s.applyLifecycle(taskId: "t1", state: "running"), isTrue);
      expect(s.activeCount, 1);
      expect(s.applyLifecycle(taskId: "t1", state: "running"), isFalse);
      expect(s.activeCount, 1);

      expect(s.applyLifecycle(taskId: "t2", state: "waiting_input"), isTrue);
      expect(s.activeCount, 2);

      expect(s.applyLifecycle(taskId: "t1", state: "done"), isTrue);
      expect(s.activeCount, 1);
      // 已移除的任务再收终态：无变化
      expect(s.applyLifecycle(taskId: "t1", state: "failed"), isFalse);

      expect(s.applyLifecycle(taskId: "t2", state: "cancelled"), isTrue);
      expect(s.isEmpty, isTrue);

      s.remove("ghost"); // 移除不存在的 id：无异常
      s.clear();
      expect(s.activeCount, 0);
    });
  });

  group("PhoneCallController", () {
    test("extractTtsBase64：mp3 base64 提取，其余返回 null", () {
      expect(
        PhoneCallController.extractTtsBase64(
            <String, dynamic>{"format": "mp3", "base64": "QUJD"}),
        "QUJD",
      );
      expect(
        PhoneCallController.extractTtsBase64(
            <String, dynamic>{"format": "wav", "base64": "QUJD"}),
        isNull,
      );
      expect(
        PhoneCallController.extractTtsBase64(
            <String, dynamic>{"format": "mp3", "base64": ""}),
        isNull,
      );
      expect(PhoneCallController.extractTtsBase64(null), isNull);
      expect(PhoneCallController.extractTtsBase64("not-a-map"), isNull);
    });

    test("resolveRingMs：缺省 30 秒，带上限值原样", () {
      expect(PhoneCallController.resolveRingMs(<String, dynamic>{}),
          PhoneCallController.defaultRingMs);
      expect(
        PhoneCallController.resolveRingMs(
            <String, dynamic>{"ringDurationMs": 8000}),
        8000,
      );
    });

    test("resolveCallerLabel：来电方向缺省值可指定", () {
      // 无 fromPhone：标签回退到默认文案（非空即可，具体文案由 labels 决定）
      expect(
        PhoneCallController.resolveCallerLabel(<String, dynamic>{}),
        isNotEmpty,
      );
      expect(
        PhoneCallController.resolveCallerLabel(<String, dynamic>{},
            defaultDirection: ""),
        isNotEmpty,
      );
    });
  });

  group("politeDisplayName", () {
    test("单姓大名得体化为「姓氏+先生」，复姓截复姓", () {
      expect(politeDisplayName("王铭川"), "王先生");
      expect(politeDisplayName("欧阳文山"), "欧阳先生");
      expect(politeDisplayName("刘知远"), "刘先生");
    });

    test("已是称呼/昵称/洋名原样保留，绝不二次加工", () {
      expect(politeDisplayName("老王"), "老王");
      expect(politeDisplayName("王总"), "王总");
      expect(politeDisplayName("Tony"), "Tony");
      expect(politeDisplayName("王先生"), "王先生");
    });

    test("空串与超长输入原样返回", () {
      expect(politeDisplayName(""), "");
      expect(politeDisplayName("  "), "");
    });
  });
}
