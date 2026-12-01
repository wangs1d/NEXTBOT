import "package:flutter/widgets.dart";

/// Rebuild only when the selected immutable value changes (records work well).
class SelectedBuilder<T> extends StatefulWidget {
  const SelectedBuilder(
      {super.key,
      required this.listenable,
      required this.select,
      required this.builder});
  final Listenable listenable;
  final T Function() select;
  final Widget Function(BuildContext, T) builder;
  @override
  State<SelectedBuilder<T>> createState() => _SelectedBuilderState<T>();
}

class _SelectedBuilderState<T> extends State<SelectedBuilder<T>> {
  late T _selected;
  @override
  void initState() {
    super.initState();
    _selected = widget.select();
    widget.listenable.addListener(_changed);
  }

  void _changed() {
    final T next = widget.select();
    if (next != _selected) {
      setState(() {
        _selected = next;
      });
    }
  }

  @override
  void didUpdateWidget(covariant SelectedBuilder<T> oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(oldWidget.listenable, widget.listenable)) {
      oldWidget.listenable.removeListener(_changed);
      widget.listenable.addListener(_changed);
    }
    _selected = widget.select();
  }

  @override
  void dispose() {
    widget.listenable.removeListener(_changed);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => widget.builder(context, _selected);
}
