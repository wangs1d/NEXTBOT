import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/services/digital_human_state_store.dart";

/// 数字人状态镜像（服务端 FSM 权威）的语义单测：
/// 快照对齐、序号防回退、flush 会话号丢弃、空闲帧永远放行。
void main() {
  late DigitalHumanStateStore store;

  setUp(() {
    DigitalHumanStateStore.instance.resetForTest();
    store = DigitalHumanStateStore.instance;
  });

  test("ready 快照无条件对齐服务端状态", () {
    store.applyStateChanged("thinking", 3);
    store.applySnapshot("speaking", 7);
    expect(store.currentState, "speaking");
    expect(store.seq.value, 7);
  });

  test("state_changed 单调推进，旧序号事件被忽略", () {
    store.applyStateChanged("thinking", 2);
    store.applyStateChanged("speaking", 3);
    store.applyStateChanged("idle", 2); // 乱序/重放的旧事件
    expect(store.currentState, "speaking");
    store.applyStateChanged("idle", 4);
    expect(store.currentState, "idle");
  });

  test("flush 后旧会话说话帧丢弃，空闲帧永远放行", () {
    store.applyFlush(5);
    expect(store.shouldDropFrame(5), isTrue);
    expect(store.shouldDropFrame(4), isTrue); // 更早的会话也丢弃
    expect(store.shouldDropFrame(6), isFalse); // 新会话放行
    expect(store.shouldDropFrame(0), isFalse); // 空闲帧（utt=0）放行
  });

  test("flush 会话号单调取大（多次 barge-in）", () {
    store.applyFlush(3);
    store.applyFlush(9);
    store.applyFlush(7); // 回退无效
    expect(store.shouldDropFrame(8), isTrue);
    expect(store.shouldDropFrame(10), isFalse);
  });
}
