import { readFileSync, writeFileSync } from "node:fs";

const path = "E:/ws-project/NextBot/server/src/external-model/chat-thread-store.ts";
const raw = readFileSync(path, "utf8");
const CRLF = raw.includes("\r\n");
let s = CRLF ? raw.replace(/\r\n/g, "\n") : raw;
const before = s.length;
let edits = 0;

function rep(oldStr, newStr, label) {
  const idx = s.indexOf(oldStr);
  if (idx < 0) throw new Error(`missing anchor: ${label}`);
  const cnt = s.split(oldStr).length - 1;
  if (cnt !== 1) throw new Error(`anchor not unique (${cnt}): ${label}`);
  s = s.slice(0, idx) + newStr + s.slice(idx + oldStr.length);
  edits++;
}
function cut(startMarker, endMarker, label) {
  const a = s.indexOf(startMarker);
  if (a < 0) throw new Error(`missing cut start: ${label}`);
  const b = s.indexOf(endMarker, a + startMarker.length);
  if (b < 0) throw new Error(`missing cut end: ${label}`);
  s = s.slice(0, a) + s.slice(b);
  edits++;
}

// A. 删除 isSessionRecapMessage .. separateRecapMessages 整块
cut(
  "function isSessionRecapMessage(msg: ChatCompletionMessageParam | undefined): boolean {",
  "function annotateMessageIfNeeded(",
  "recap helper block",
);

// B. annotateMessageIfNeeded 简化为纯时间戳标注
cut(
  "function annotateMessageIfNeeded(",
  "/**\n * 恢复/落盘补帧专用",
  "annotateMessageIfNeeded old body",
);
rep(
  "/**\n * 恢复/落盘补帧专用",
  `function annotateMessageIfNeeded(
  msg: ChatCompletionMessageParam,
  at: Date,
  now: Date = new Date(),
): ChatCompletionMessageParam {
  return annotateMessageTimeMeta(msg, at);
}

/**
 * 恢复/落盘补帧专用`,
  "annotateMessageIfNeeded simplified",
);

// C. annotateMessageWithOwnTimeOrKeep
rep(
  `  const at = extractMessageTimestamp(msg);
  // P0-B：无帧 recap 也走标注路径（角色迁移 assistant→system 在其中发生）。
  if (!at) {
    if (isSessionRecapMessage(msg)) return annotateMessageIfNeeded(msg, now, now);
    return msg;
  }
  return annotateMessageIfNeeded(msg, at, now);`,
  `  const at = extractMessageTimestamp(msg);
  if (!at) return msg;
  return annotateMessageIfNeeded(msg, at, now);`,
  "annotateMessageWithOwnTimeOrKeep",
);

// D. migrateLegacyAssistantInternalFrame
rep(
  `  if (msg.role !== "assistant") return msg;
  // recap 有自己的 P0-B 迁移路径（annotateMessageIfNeeded 内含相对标签换算），
  // 在这里短路会让标签迁移失效——recap 原样放行，交给既有路径。
  if (isSessionRecapMessage(msg)) return msg;
  const content = typeof msg.content === "string" ? msg.content : "";`,
  `  if (msg.role !== "assistant") return msg;
  const content = typeof msg.content === "string" ? msg.content : "";`,
  "migrateLegacyAssistantInternalFrame",
);

// E. removeTransientSystemMessages
rep(
  `      // P0-B：recap 摘要消息现在也是 system 角色（index>0）——它是持久上下文不是
      // transient 指令，必须豁免，否则每轮收口都会被这里清掉（静默失忆）。
      // 2026-10-13 根修扩面：动作台账（[动作台账]…）等以内部帧标签起头的 system
      // 上下文同样豁免——这正是 2026-09-08 占位帧被迫选 assistant 角色的原因
      // （当时 system 中间消息会被这里清掉），assistant 通道清零后此闸必须放开。
      const content = typeof msg.content === "string" ? msg.content : "";
      if (isSessionRecapMessage(msg) || isInternalFrameText(content)) msgs[write++] = msg;`,
  `      // 动作台账（[动作台账]…）等以内部帧标签起头的 system 上下文豁免清理。
      const content = typeof msg.content === "string" ? msg.content : "";
      if (isInternalFrameText(content)) msgs[write++] = msg;`,
  "removeTransientSystemMessages",
);

// F. 删除 DeferredRecapEnhance + recap 字段/方法，保留 system provider 注释
cut(
  "/** 延后应用的增量摘要增强结果（见 `ChatThreadStore.deferredRecapEnhance`）。 */",
  "  /**\n   * 可选的「会话首条 system」提供者。",
  "deferred recap block",
);

// G. trimThread 简化
cut(
  "    // 2026-12-30：默认改为硬截断",
  "  /**\n   * 硬截断模式（2026-12-30）",
  "trimThread old branches",
);
// 把 cut 掉的结尾补回：直接在 endMarker 前插入简化调用 + 闭合
rep(
  "  /**\n   * 硬截断模式（2026-12-30）",
  `    // 短期上下文唯一策略：按条数硬截断 + token 兜底（增量摘要已下线）。
    this.trimByTruncation(msgs, config, sessionId);
  }

  /**
   * 硬截断模式（2026-12-30）`,
  "trimThread simplified body",
);

// H. trimByTruncation 去 recap 清理
rep(
  `    // 清掉旧线程遗留的 [session-recap]（以及任何延后待合并的增强结果）：截断模式下不再注入。
    const { body } = separateRecapMessages(msgs.slice(1));
    if (sessionId) this.deferredRecapEnhance.delete(sessionId);
    const truncated = trimPreservingToolPairs(body, config.maxMessages);`,
  `    // 清掉旧线程遗留的 [session-recap] 摘要消息（机制已下线）。
    const body = dropLegacyRecapMessages(msgs.slice(1));
    const truncated = trimPreservingToolPairs(body, config.maxMessages);`,
  "trimByTruncation",
);

// I. 删除整个 trimByRecentWindow 方法
cut(
  "  /**\n   * 滑动窗口 + 增量摘要（2026-09-05",
  "  /**\n   * 条内压缩：",
  "trimByRecentWindow",
);

// J. smartTrimByTokens：去 recap 分支 + separateRecap
rep(
  `    const sys = msgs[0];
    const separated = separateRecapMessages(msgs.slice(1));
    const rest = separated.body;
    const recentMessages = rest.slice(-config.preserveRecentTurns * 2);`,
  `    const sys = msgs[0];
    const rest = dropLegacyRecapMessages(msgs.slice(1));
    const recentMessages = rest.slice(-config.preserveRecentTurns * 2);`,
  "smartTrim rest",
);

// 删除 smartTrimByTokens 里 recap 分支到方法结尾（保留 appendTurn 前的注释）
const a = s.indexOf("    if (chatContextMode() === \"truncate\") {");
if (a < 0) throw new Error("missing smartTrim recap branch");
const endMarker = "\n  appendTurn(";
const b = s.indexOf(endMarker, a);
if (b < 0) throw new Error("missing appendTurn after smartTrim");
s = s.slice(0, a) + `    msgs.length = 0;
    msgs.push(sys);
    msgs.push(
      ...sanitizeToolCallMessageChain([...preservedOlder, ...recentMessages], "[chat-thread-store-trim]"),
    );
  }
` + s.slice(b);
edits++;

// K. compressOversized 去 recap 跳过
rep(`      if (text.includes("[session-recap]")) continue; // recap 内容不动\n`, "", "compressOversized recap skip");

// L. appendTurn 去 recap echo 拦截
rep(
  `    // recap 回显不落库（2026-10-12）：appendTurn 是非工具分支的落库口，复读正文
    // 在这里整轮丢弃（真实链路里 user 消息已由 provider 在流式开始时写入线程，
    // 这里只负责不让回显正文成为 assistant 消息）。
    if (isRecapEchoText(trimmed)) {
      console.log("[chat-thread-store] appendTurn: dropped recap echo assistant text");
      return;
    }
`,
  "",
  "appendTurn recap echo",
);

// M. clearSession 清理
rep(
  `    this.history.delete(sessionId);
    this.deferredRecapEnhance.delete(sessionId);
    this.recapEnhanceSeq.delete(sessionId);
    this.persistence?.deleteSession(sessionId);`,
  `    this.history.delete(sessionId);
    this.persistence?.deleteSession(sessionId);`,
  "clearSession",
);

// N. restore 路径：旧 recap echo 剔除 → 遗留摘要清理
rep(
  `    // 存量自愈（2026-10-12）：落库时已被回显污染的线程（无 [session-recap] 标签的
    // 摘要复述正文）在恢复路径一次性剔除，重启即净，不再需要手工清库。
    dropRecapEchoMessages(t);`,
  `    // 存量净化：旧增量摘要遗留的 [session-recap]/回显消息在恢复路径一次性剔除。
    const purged = dropLegacyRecapMessages(t);
    if (purged.length !== t.length) {
      t.length = 0;
      t.push(...purged);
    }`,
  "restore purge",
);

// O. afterTurnCompleted
rep(
  `        const known = readMessageTimestampMeta(msg) ?? extractMessageTimestamp(msg);
        // P0-B：recap 恒无单点时刻（无帧无 meta），若按「无时刻即原样返回」会让
        // 角色迁移（assistant→system）永远不触发——recap 无条件走标注路径。
        if (!known && isSessionRecapMessage(msg)) {
          return annotateMessageIfNeeded(msg, now, now);
        }
        return known ? annotateMessageTimeMeta(msg, known) : msg;`,
  `        const known = readMessageTimestampMeta(msg) ?? extractMessageTimestamp(msg);
        return known ? annotateMessageTimeMeta(msg, known) : msg;`,
  "afterTurnCompleted recap branch",
);
rep(
  `    // recap 回显剔除（2026-10-12）：工具循环回写/非工具分支 push 进线程的 assistant
    // 正文若整块是摘要复述（见 isRecapEchoText 注释的事故链路），在轮次收口处拦下，
    // 不让它成为「模型下一轮看到的自己说过的话」——这是回显自我维持循环的根源断点。
    dropRecapEchoMessages(msgs);`,
  `    // 存量净化：剔除旧摘要/回显遗留消息。
    const purgedLegacy = dropLegacyRecapMessages(msgs);
    if (purgedLegacy.length !== msgs.length) {
      msgs.length = 0;
      msgs.push(...purgedLegacy);
    }`,
  "afterTurnCompleted echo drop",
);

writeFileSync(path, CRLF ? s.replace(/\n/g, "\r\n") : s, "utf8");
console.log({ edits, removedChars: before - s.length, newLength: s.length });
