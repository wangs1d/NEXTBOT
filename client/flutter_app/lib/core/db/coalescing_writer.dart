import "dart:async";

/// Coalesces bursts while preserving the durability contract of every caller.
class CoalescingWriter {
  CoalescingWriter(this.write, {this.delay = const Duration(milliseconds: 20)});
  final Future<void> Function() write;
  final Duration delay;
  final List<Completer<void>> _pending = <Completer<void>>[];
  Timer? _timer;
  bool _running = false;

  Future<void> request() {
    final Completer<void> result = Completer<void>();
    _pending.add(result);
    _schedule();
    return result.future;
  }

  void _schedule() {
    if (_running || _timer != null || _pending.isEmpty) return;
    _timer = Timer(delay, () {
      _timer = null;
      unawaited(_drain());
    });
  }

  Future<void> _drain() async {
    if (_running || _pending.isEmpty) return;
    _running = true;
    final List<Completer<void>> batch = List<Completer<void>>.of(_pending);
    _pending.clear();
    try {
      await write();
      for (final Completer<void> caller in batch) {
        caller.complete();
      }
    } catch (error, stack) {
      for (final Completer<void> caller in batch) {
        caller.completeError(error, stack);
      }
    } finally {
      _running = false;
      _schedule();
    }
  }
}
