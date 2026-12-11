import { lookupFlyaiFoodPicks } from "../server/src/skills/travel-planning/travel-live-pricing.js";

const picks = await lookupFlyaiFoodPicks("三亚", 8);
console.log(
  JSON.stringify(
    picks.map((p) => ({
      name: p.name,
      venue: p.venue,
      photos: p.photos?.length ?? 0,
      intro: p.intro,
      booking: Boolean(p.bookingUrl),
    })),
    null,
    2,
  ),
);
