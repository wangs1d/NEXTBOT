// 「目标」tab（Muse 式单页三区）契约测试（2026-12-12）。
//
// 这页的价值全在「能操作」上，所以测试盯的是行为而不是布局：
//   1. 三区分段（目标 / 想法 / 活动）都在，且默认落在目标区
//   2. 目标列表点卡片 → 进详情页；详情页点步骤 → 发 done（不顺手推进下一步）
//   3. 想法卡「让它去办」把正文复制走并回到对话 tab
//   4. 服务端出错时有错误态与重试，不白屏
// 网络用注入的 http.Client 假响应，不碰真服务端。
library;

import "dart:convert";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:http/testing.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";
import "package:nextbot/mobile_ui/mobile_goal_detail_page.dart";
import "package:nextbot/mobile_ui/mobile_goal_mode_page.dart";

import "helpers/temp_path_provider.dart";

/// 构造一个「按路径路由、并记录每次请求」的假客户端。
MockClient makeClient({
  Map<String, dynamic>? goals,
  Map<String, dynamic>? ideas,
  Map<String, dynamic>? detail,
  Map<String, dynamic>? stepsResponse,
  Map<String, dynamic>? activities,
  Map<String, dynamic>? delegateResponse,
  List<http.Request>? log,
  int goalsStatus = 200,
}) {
  return MockClient((http.Request req) async {
    log?.add(req);
    final String path = req.url.path;
    Map<String, dynamic> body;
    int status = 200;
    if (path.endsWith("/goals/view")) {
      status = goalsStatus;
      body = goals ??
          <String, dynamic>{
            'ok': true,
            'view': <String, dynamic>{'items': <dynamic>[]},
          };
    } else if (path.endsWith("/goals/ideas")) {
      body = ideas ?? <String, dynamic>{'ok': true, 'ideas': <dynamic>[]};
    } else if (path.endsWith("/goals/delegate")) {
      body = delegateResponse ??
          <String, dynamic>{'ok': true, 'taskId': 'task-1'};
    } else if (path.endsWith("/steps")) {
      body = stepsResponse ?? <String, dynamic>{'ok': true, 'detail': detail};
    } else if (path.endsWith("/goals/advance")) {
      body = <String, dynamic>{'ok': true, 'outcome': 'awaiting_confirm'};
    } else if (path.contains("/goals/")) {
      body = detail ?? <String, dynamic>{'ok': false, 'error': 'not found'};
    } else if (path.endsWith("/agent/activities")) {
      body = activities ?? <String, dynamic>{'ok': true, 'activities': <dynamic>[]};
    } else {
      body = <String, dynamic>{'ok': true};
    }
    return http.Response(jsonEncode(body), status,
        headers: <String, String>{
          'content-type': 'application/json; charset=utf-8',
        });
  });
}

Map<String, dynamic> makeGoalItem({
  String id = 'g1',
  String title = '三个月内搬到东站附近',
  String progress = '1/3 步，当前「筛房源」进行中',
  bool needsUser = false,
  String criteria = '房源、合同、搬家时间都落定',
}) =>
    <String, dynamic>{
      'source': 'goal',
      'id': id,
      'title': title,
      'status': 'watching',
      'kind': 'plan',
      'progress': progress,
      'needsUser': needsUser,
      'successCriteria': criteria,
    };

Map<String, dynamic> makeDetailBody({List<Map<String, dynamic>>? steps}) =>
    <String, dynamic>{
      'ok': true,
      'detail': <String, dynamic>{
        'goalId': 'g1',
        'title': '三个月内搬到东站附近',
        'status': 'watching',
        'successCriteria': '房源、合同、搬家时间都落定',
        'verdict': null,
        'progress': '1/3 步',
        'steps': steps ??
            <Map<String, dynamic>>[
              <String, dynamic>{
                'id': 's1',
                'index': 1,
                'title': '明确预算与通勤',
                'status': 'done',
              },
              <String, dynamic>{
                'id': 's2',
                'index': 2,
                'title': '筛房源并挑 5 个候选',
                'status': 'todo',
              },
              <String, dynamic>{
                'id': 's3',
                'index': 3,
                'title': '约看房',
                'status': 'todo',
                'sensitivity': 'act_external',
              },
            ],
        'lastReport': <String, dynamic>{
          'text': '预算按 3500 记下了',
          'at': 1791822106372,
        },
      },
    };

Widget _app(Widget child) => MaterialApp(home: child);

void main() {
  setUp(() {
    PathProviderPlatform.instance = TempPathProviderPlatform();
  });

  testWidgets("三区分段都在，默认落目标区；空态给出「去对话里说」",
      (WidgetTester tester) async {
    await tester.pumpWidget(_app(MobileGoalModePage(client: makeClient())));
    await tester.pumpAndSettle();

    expect(find.text("目标"), findsWidgets);
    expect(find.text("想法"), findsOneWidget);
    expect(find.text("已完成"), findsOneWidget);
    expect(find.textContaining("还没有在办目标"), findsOneWidget);
  });

  testWidgets("目标区只列在办；已完成区收 done / expired，且不请求活动台账",
      (WidgetTester tester) async {
    final List<http.Request> log = <http.Request>[];
    final MockClient client = makeClient(
      goals: <String, dynamic>{
        'ok': true,
        'view': <String, dynamic>{
          'items': <dynamic>[
            makeGoalItem(id: 'g1', title: '三个月内搬到东站附近'),
            <String, dynamic>{
              ...makeGoalItem(id: 'g2', title: '学会做红烧肉'),
              'status': 'done',
              'progress': '3/3 步',
            },
            <String, dynamic>{
              ...makeGoalItem(id: 'g3', title: '每天晨跑'),
              'status': 'expired',
            },
          ],
        },
      },
      log: log,
    );
    await tester.pumpWidget(_app(MobileGoalModePage(client: client)));
    await tester.pumpAndSettle();

    // 目标区只见在办那一条
    expect(find.text("三个月内搬到东站附近"), findsOneWidget);
    expect(find.text("学会做红烧肉"), findsNothing);
    expect(find.text("每天晨跑"), findsNothing);

    await tester.tap(find.text("已完成"));
    await tester.pumpAndSettle();
    // 已完成区收两条，且在办那条不出现
    expect(find.text("学会做红烧肉"), findsOneWidget);
    expect(find.text("每天晨跑"), findsOneWidget);
    expect(find.text("三个月内搬到东站附近"), findsNothing);
    expect(find.text("已过期"), findsOneWidget);
    // 已完成卡不出「继续推进 / 去拍板」按钮
    expect(find.text("继续推进"), findsNothing);
    expect(find.text("去拍板"), findsNothing);
    // 不再依赖活动台账接口
    expect(log.where((r) => r.url.path.contains("activities")), isEmpty);
  });

  testWidgets("目标卡片可点进详情页，详情页列出步骤与上次汇报",
      (WidgetTester tester) async {
    final MockClient client = makeClient(
      goals: <String, dynamic>{
        'ok': true,
        'view': <String, dynamic>{
          'items': <dynamic>[makeGoalItem()],
        },
      },
      detail: makeDetailBody(),
    );
    await tester.pumpWidget(_app(MobileGoalModePage(
      client: client,
      onCreateGoal: () {},
    )));
    await tester.pumpAndSettle();

    expect(find.text("三个月内搬到东站附近"), findsOneWidget);
    await tester.tap(find.text("三个月内搬到东站附近"));
    await tester.pumpAndSettle();

    expect(find.byType(MobileGoalDetailPage), findsOneWidget);
    expect(find.text("筛房源并挑 5 个候选"), findsOneWidget);
    expect(find.text("上次汇报"), findsOneWidget);
    // 外部操作步骤要有可见提示（它会被确认闸拦下，不是卡住了）
    expect(find.text("外部操作"), findsOneWidget);
    // 未完成 → 底部按钮是「继续推进」
    expect(find.text("继续推进"), findsOneWidget);
  });

  testWidgets("点未完成步骤 → 发 done；不改状态以外的动作（不自动推进）",
      (WidgetTester tester) async {
    final List<http.Request> log = <http.Request>[];
    final MockClient client = makeClient(
      detail: makeDetailBody(),
      stepsResponse: makeDetailBody(steps: <Map<String, dynamic>>[
        <String, dynamic>{
          'id': 's1',
          'index': 1,
          'title': '明确预算与通勤',
          'status': 'done',
        },
        <String, dynamic>{
          'id': 's2',
          'index': 2,
          'title': '筛房源并挑 5 个候选',
          'status': 'done',
        },
        <String, dynamic>{
          'id': 's3',
          'index': 3,
          'title': '约看房',
          'status': 'todo',
          'sensitivity': 'act_external',
        },
      ]),
      log: log,
    );
    await tester.pumpWidget(
        _app(MobileGoalDetailPage(goalId: 'g1', client: client)));
    await tester.pumpAndSettle();

    await tester.tap(find.text("筛房源并挑 5 个候选"));
    await tester.pumpAndSettle();

    final List<http.Request> steps =
        log.where((r) => r.url.path.endsWith("/steps")).toList();
    expect(steps, hasLength(1), reason: "一次点击只发一个步骤操作请求");
    final Map<String, dynamic> body =
        jsonDecode(steps.single.body) as Map<String, dynamic>;
    expect(body['op'], 'done');
    expect(body['stepId'], 's2');
    // 关键纪律：页面上勾完不会顺手派发后台任务（没有 /goals/advance 请求）
    expect(log.where((r) => r.url.path.endsWith("/goals/advance")), isEmpty);
  });

  testWidgets("点已完成步骤 → 重新打开（reopen）", (WidgetTester tester) async {
    final List<http.Request> log = <http.Request>[];
    final MockClient client = makeClient(detail: makeDetailBody(), log: log);
    await tester.pumpWidget(
        _app(MobileGoalDetailPage(goalId: 'g1', client: client)));
    await tester.pumpAndSettle();

    await tester.tap(find.text("明确预算与通勤"));
    await tester.pumpAndSettle();

    final http.Request req =
        log.firstWhere((r) => r.url.path.endsWith("/steps"));
    final Map<String, dynamic> body =
        jsonDecode(req.body) as Map<String, dynamic>;
    expect(body['op'], 'reopen');
    expect(body['stepId'], 's1');
  });

  testWidgets("想法卡「让它去办」→ 一键派发（POST /goals/delegate），留在本页",
      (WidgetTester tester) async {
    int backToChat = 0;
    final List<http.Request> log = <http.Request>[];
    final MockClient client = makeClient(
      ideas: <String, dynamic>{
        'ok': true,
        'ideas': <dynamic>[
          <String, dynamic>{
            'id': 'act_1',
            'title': '东站附近有个新盘周四开看房预约',
            'kind': 'interest_share',
            'createdAt': DateTime.now().millisecondsSinceEpoch,
            'readAt': null,
          },
        ],
      },
      log: log,
    );
    await tester.pumpWidget(_app(MobileGoalModePage(
      client: client,
      initialSection: GoalSection.ideas,
      onCreateGoal: () => backToChat += 1,
    )));
    await tester.pumpAndSettle();

    expect(find.textContaining("东站附近有个新盘"), findsOneWidget);
    await tester.tap(find.text("让它去办"));
    await tester.pumpAndSettle();

    final List<http.Request> calls =
        log.where((r) => r.url.path.endsWith("/goals/delegate")).toList();
    expect(calls, hasLength(1), reason: "一键派发要真的把委托发到服务端");
    final Map<String, dynamic> body =
        jsonDecode(calls.single.body) as Map<String, dynamic>;
    expect(body['text'], contains("东站附近有个新盘"));
    expect(backToChat, 0, reason: "一键派发留在本页，不再把用户赶回对话");
    // 派出去的这条从想法列表移除（已经变成「在办」）
    expect(find.textContaining("东站附近有个新盘"), findsNothing);
    expect(find.textContaining("已经接下"), findsOneWidget);
  });

  testWidgets("派发失败 → 想法留在原地并说明原因（不假装成功）",
      (WidgetTester tester) async {
    final MockClient client = makeClient(
      ideas: <String, dynamic>{
        'ok': true,
        'ideas': <dynamic>[
          <String, dynamic>{
            'id': 'act_2',
            'title': '订周四的看房',
            'kind': 'life_reminder',
            'createdAt': DateTime.now().millisecondsSinceEpoch,
            'readAt': null,
          },
        ],
      },
      delegateResponse: <String, dynamic>{
        'ok': false,
        'error': '任务没派出去：额度已用完或后台通道不可用，稍后再试',
      },
    );
    await tester.pumpWidget(_app(MobileGoalModePage(
      client: client,
      initialSection: GoalSection.ideas,
      onCreateGoal: () {},
    )));
    await tester.pumpAndSettle();

    await tester.tap(find.text("让它去办"));
    await tester.pumpAndSettle();

    expect(find.textContaining("额度已用完"), findsOneWidget);
    // 失败的委托不能把想法吞掉：用户还能再点一次
    expect(find.text("订周四的看房"), findsOneWidget);
    expect(find.text("让它去办"), findsOneWidget);
  });

  testWidgets("服务端报错 → 显示错误态与重试按钮，不白屏",
      (WidgetTester tester) async {
    await tester.pumpWidget(_app(MobileGoalModePage(
      client: makeClient(goalsStatus: 500),
    )));
    await tester.pumpAndSettle();

    expect(find.textContaining("加载失败"), findsOneWidget);
    expect(find.text("重试"), findsOneWidget);
  });
}
