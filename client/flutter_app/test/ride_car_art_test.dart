import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/chat/ride_car_art.dart";

void main() {
  test("滴滴真实品类名映射到对应体态", () {
    expect(rideCarStyleFor("特惠快车"), RideCarStyle.hatch);
    expect(rideCarStyleFor("惊喜特价"), RideCarStyle.hatch);
    expect(rideCarStyleFor("花小猪打车"), RideCarStyle.hatch);
    expect(rideCarStyleFor("快车"), RideCarStyle.sedan);
    expect(rideCarStyleFor("滴滴特快"), RideCarStyle.sedan);
    expect(rideCarStyleFor("拼车"), RideCarStyle.hatch);
    expect(rideCarStyleFor("专车"), RideCarStyle.comfort);
    expect(rideCarStyleFor("舒适型专车"), RideCarStyle.comfort);
    expect(rideCarStyleFor("优享"), RideCarStyle.comfort);
    expect(rideCarStyleFor("行政级专车"), RideCarStyle.luxury);
    expect(rideCarStyleFor("豪华车"), RideCarStyle.luxury);
    expect(rideCarStyleFor("六座商务专车"), RideCarStyle.mpv);
    expect(rideCarStyleFor("出租车"), RideCarStyle.taxi);
    expect(rideCarStyleFor("快的新出租"), RideCarStyle.taxi);
  });
}
