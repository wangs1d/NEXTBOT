import "package:flutter/foundation.dart" show ValueListenable, ValueNotifier;

/// 数字人对话状态（服务端 FSM 权威，本端只镜像）。
///
/// avatar-talk-service 的对话状态机（idle / listening / thinking / speaking）
/// 经 `/ws` 的 `state_changed` 推送带序号事件；重连时由 `ready` 里的状态
/// 快照直接对齐。画面本身仍由帧流驱动，这里的状态供 UI 联动
/// （状态文案、情绪球、灵动岛四态等）订阅。
///
/// barge-in 治理：服务端打断语音时广播 `flush {utterance_id}`，晚于该
/// 会话号的说话帧全部作废——空闲帧（utterance_id == 0）不受影响。
class DigitalHumanStateStore {
  DigitalHumanStateStore._();

  static final DigitalHumanStateStore instance = DigitalHumanStateStore._();

  final ValueNotifier<String> _state = ValueNotifier<String>("idle");
  final ValueNotifier<int> _seq = ValueNotifier<int>(0);

  /// 当前对话状态名（idle / listening / thinking / speaking）。
  ValueListenable<String> get state => _state;

  String get currentState => _state.value;

  /// 最近一次 state_changed 的序号（单调递增，重连后由快照重置）。
  ValueListenable<int> get seq => _seq;

  /// 服务端已 flush 的最大会话号；`<=` 它的说话帧丢弃。
  int _blockedUtt = 0;

  /// 连接建立（ready）：无条件对齐服务端快照。
  void applySnapshot(String stateName, int seqValue) {
    _state.value = stateName;
    _seq.value = seqValue;
  }

  /// state_changed：旧序号事件忽略（乱序/重放防护）。
  void applyStateChanged(String stateName, int seqValue) {
    if (_seq.value > 0 && seqValue < _seq.value) return;
    _state.value = stateName;
    _seq.value = seqValue;
  }

  /// flush：记录被打断的会话号（单调取大）。
  void applyFlush(int utteranceId) {
    if (utteranceId > _blockedUtt) _blockedUtt = utteranceId;
  }

  /// 说话帧是否该丢弃（空闲帧 utterance_id == 0 永远放行）。
  bool shouldDropFrame(int utteranceId) =>
      utteranceId != 0 && utteranceId <= _blockedUtt;

  /// 测试注入：重置到初始态。
  void resetForTest() {
    _state.value = "idle";
    _seq.value = 0;
    _blockedUtt = 0;
  }
}
