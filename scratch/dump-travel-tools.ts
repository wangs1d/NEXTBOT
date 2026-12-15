/**
 * 临时：dump travel 族全部 skill 的 action/参数契约（用于设计复合工具）。
 */
const prog = new Proxy({}, { get: () => new Proxy(() => {}, { get: () => () => {} }) }) as any;

async function main(): Promise<void> {
  const { createTravelPlanningBuiltinSkills } = await import(
    "../server/src/skills/travel-planning/travel-planning-skills.js"
  );
  const { createTravelCommuteBuiltinSkills } = await import(
    "../server/src/skills/travel-planning/travel-commute-skills.js"
  );

  const groups: Array<[string, any[]]> = [
    ["planning", createTravelPlanningBuiltinSkills({ travelPlanningService: prog } as any)],
    [
      "commute",
      createTravelCommuteBuiltinSkills({ travelPlanningService: prog, weatherService: prog } as any),
    ],
  ];

  try {
    const mod: any = await import("../server/src/skills/builtin/arrival-concierge-skills.js");
    const key = Object.keys(mod).find((k) => /^create.*BuiltinSkills$/.test(k));
    if (key) groups.push(["arrival", mod[key](prog)]);
  } catch (e) {
    console.log("[arrival skip]", (e as Error).message.slice(0, 80));
  }

  for (const [group, skills] of groups) {
    for (const s of skills) {
      const m = s.metadata;
      const params = (m.parameters ?? [])
        .map((p: any) => `${p.name}${p.required ? "*" : ""}:${p.type}${p.enum ? `[${p.enum.join("/")}]` : ""}`)
        .join(", ");
      console.log(`\n[${group}] ${m.name}  v${m.version}`);
      console.log(`  params: ${params}`);
      const outs = Object.keys(m.outputSchema ?? {});
      console.log(`  out: ${outs.join(",")}`);
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
