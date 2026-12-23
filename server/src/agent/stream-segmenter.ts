import { stripSentencesAlreadySaid } from "../utils/text.js";
import { canonicalizeDisplayMarkers } from "../utils/protocol-markers.js";
import {
  BUBBLE_SPLIT_LINE_RE as SPLIT_LINE_RE,
  BUBBLE_SPLIT_TOKEN as SPLIT_TOKEN,
  couldBecomeBubbleSplitLine,
  parseDeliveryEvents,
} from "./delivery-form.js";

/** 分段推送的附加元数据：bubble="new" 表示开启一个新气泡（客户端新建一条消息），
 *  "continue" 表示追加到当前末气泡（残差/迟到段不开新泡）。 */
export type StreamSegmentEmitMeta = { bubble?: "new" | "continue" };

/**
 * StreamSegmenter —— 主回复统一分段器（信息块分段 + 节奏停顿 + 增量去重）
 *
 * 设计动机（GPT live 式真人节奏，2026-08-20 合并为单一模块，080-24 去垫词旁路）：
 * - 不再有独立的垫词(interim)气泡：主回复首分句被"按住"，先作为正文第一段发出，
 *   停顿一个间隔后再接其余信息块，保留"先应一句、稍作停顿、再详细说"的真人节奏；
 *   全部相别统一为 stream，前端同一气泡里分段递进。
 * - 按"信息块"（同话题连贯短句）分段，而非机械逐句分段：能在一个气泡里放完的
 *   内容不强拆，避免内容冗余；只有话题转换 / 段落换行 / 列表编号 / 达到目标长度
 *   时才切新块。
 * - 段落间增量去重：每个块在推送前剔除与已推送句级重复的内容，保证层层递进不重复；
 *   首个信息块还会针对已发出的首句再做一次去重（修复"首句与正文开头复读"）。
 * - 重量上限：正文块数封顶，超限内容并入一个尾部块，防止分段过多造成"刷屏"。
 * - 首段做结论锚：开头的第一个信息块承载直接回应/结论，不因细碎切分被打散；
 *   后续块才展开细节——先结论后论据，天然递进。
 *
 * 关键正确性约束（杜绝"首句 + 正文 + done 全文"反复）：
 * 1. 首个分句先被按住，确认主回复还有后续才带间隔发出；否则并入正文单块。
 * 2. 每次发射前用累积的已推送文本做句级去重，残留重复句直接剔除。
 */
export type StreamSegmenterOptions = {
  /** 块间停顿（毫秒），用于模拟真人说话节奏。默认 100ms。 */
  pauseMs?: number;
  /** 最小句子长度（字符），低于该长度的纯标点碎片不单独成块。默认 6。 */
  minSegmentChars?: number;
  /** 首句正文段与其后信息块之间的间隔（毫秒），
   *  模拟真人先应一句、稍作停顿再开口细说的节奏。默认 800ms。 */
  interimReplyGapMs?: number;
  /**
   * 是否启用信息块分段。默认 true。
   * - true：按信息块切分（同话题短句合并），逐块推送（带块间停顿），模拟真人聊天节奏。
   * - false：不透传分段，全部内容累积后在 flushFinal 一次性推为 stream 段。
   */
  segmentationEnabled?: boolean;
  /** 信息块目标字符数：同话题短句一直累积到接近该长度才切新块。默认 56。 */
  blockCharTarget?: number;
  /** 正文信息块数量上限（重量上限）：超出后剩余内容并入尾部块。默认 4。 */
  maxStreamSegments?: number;
  /**
   * 是否按住首个分句做"先应一句"裁决。默认 true（文字聊天节奏）。
   * 语音模式必须关闭：按住首句会让第一段文本延迟到第二块才发出，
   * 直接拖慢 TTS 首句开播；关闭后首句随到随发。
   */
  holdFirstSentence?: boolean;
  /**
   * 气泡拆分模式（消息即气泡）：按模型**显式写下的消息边界**切泡——
   * 相邻两条消息之间单独一行写 `<<<SPLIT>>>`（= 按下"发送"）；不写分隔符
   * 就等于整轮只发一条消息 = 一个整段气泡，**永不拆**。
   * （2026-12-22 协议定稿 v2：模型只回答"这条回复我是一条说完，还是分几条发"，
   *  不需要也不可能去分类内容；换行/句号/空行/列表/表格/代码块全部只是同一条
   *  消息内部的正文排版，服务端一概不据此切泡。）
   */
  bubbleMode?: boolean;
  /** 气泡拆分模式：相邻两泡之间的停顿下限/上限（毫秒）。默认 400~1500。 */
  bubbleGapMinMs?: number;
  bubbleGapMaxMs?: number;
  /** 气泡拆分模式：泡间停顿按**即将发出的泡**的可见字数动态计算
   *  （2026-11-06 用户定稿「每条信息根据字数动态隔一点时间」）：
   *  每字毫秒数 × 可见字数 + 抖动，再夹在 min~max 之间。默认 22ms/字
   *  ——12 字短泡约 0.4s、30 字约 0.7s、长泡封顶 1.5s，像真人打字连发。 */
  bubbleGapPerCharMs?: number;
  /**
   * 气泡拆分模式：单轮气泡数上限（可选防刷屏阀），超出后剩余内容并入末气泡。
   * 默认不限——2026-12-11 用户定稿：剩余内容必须继续成泡发完，不允许把第 4
   * 泡之后的全部内容塞进同一泡。
   */
  maxBubbles?: number;
};

/** 句子 / 段落边界：中文/英文句末标点与换行。 */
const SEGMENT_BOUNDARY_RE = /[。！？!?；;\n]/u;

/** 话题转换连词：句首命中则视为开启新的信息块。 */
const TOPIC_SHIFT_RE =
  /^(而|但|另|不过|然而|且|同时|另外|此外|还有|至于|再|继而|接着|然后|随后|最后|首先|其次|总之|综上|因此|所以|于是|结果|关于|对于|说到|回到|总而言之|换句话说)/u;

/** 列表 / 编号起始：句首命中则视为独立信息块。 */
const LIST_ITEM_BREAK_RE =
  /^\s*(?:[（(]?\d+[\.、)）]|[一二三四五六七八九十]+[\.、)）]|[-*•])\s*/u;

/** 分泡协议分隔符（v2 · 消息即气泡）：单独一行写这个标记 = 「下一条消息开始了」。
 *  这是全协议唯一的分泡信号；不写 = 整轮一条消息 = 一个整段气泡。
 *  （常量与定稿剥离共用 delivery-form.ts 的同一份口径。） */
const BUBBLE_SPLIT_TOKEN = SPLIT_TOKEN;
const BUBBLE_SPLIT_LINE_RE = SPLIT_LINE_RE;

/** 一行还没写完时的提前放行量：尾巴已不可能成为分隔符行、且够长或停在
 *  句读标点时，先把这一行流出去（保 TTFT，不必等整行/整条写完）。 */
const BUBBLE_PARTIAL_FLUSH_CHARS = 24;
const BUBBLE_PARTIAL_FLUSH_TAIL_RE = /[。！？!?；;：:，,]$/u;

/** 可见字符（字母/数字/汉字），用于气泡长度裁决——标点与空白不计。 */
const BUBBLE_VISIBLE_CHAR_RE = /[\p{L}\p{N}]/u;
/** 独占一行的协议块起始标记（下一步建议/卡片/媒体块等）：由出口 streamMarkerGuard
 *  整块吞掉、对用户不可见。分泡时遇到此类行不补发前面扣留的换行，避免气泡末尾
 *  残留空行（如文档末尾「…\n\n[NEXT_UP_START]…」被吞掉块后留下 "\n\n"）。 */
const INVISIBLE_BLOCK_START_LINE_RE =
  /^\[(?:NEXT_UP|AGENT_RESULT_CARD|DATA_BRIEF|VIDEO_MEDIA|CONTENT_SUMMARY_V2|CHAT_MEDIA|IMAGE_RESULT)_START\]$/u;

/** 围栏行（``` 或 ~~~，行首允许空白）。 */
const FENCE_LINE_RE = /^[ \t]*(`{3,}|~{3,})/;

/**
 * 泡内空白段折叠（2026-11-13 P0-B，真机取证：单泡中间隔一个空段）：
 *
 * 单条真人消息内部不该有空行——空行间隙只会出现在「多条消息」之间，
 * 而多条消息的边界已由切泡逻辑处理。泡内空行的三个来源：
 * 1. maxBubbles 封顶后，剩余多段全文经 flushFinal 以 "continue" 整块并入
 *    末泡，原文段落间空行原样保留；
 * 2. stripSentencesAlreadySaid 删掉残差中间已说过的句子，残留换行留下空行；
 * 3. 出口收口残差 feed 进末泡时携带原文空行。
 * 统一在 emit 前把「换行 + 空白 + 换行」折叠成单个换行：泡内多行内容
 * （markdown 列表/表格行，单换行分隔）不受影响，纯空白行被剥掉。
 */
function collapseIntraBubbleBlankLines(text: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    const m = FENCE_LINE_RE.exec(line);
    if (fence) {
      // 围栏内部原样保留（代码块的空行是内容）
      out.push(line);
      if (m && m[1][0] === fence[0]) fence = null;
      continue;
    }
    if (m) {
      fence = m[1][0] === "`" ? "```" : "~~~";
      out.push(line);
      continue;
    }
    // 段间空行整行丢弃（join 后即单换行）；连续空行同理。
    if (line.trim() === "") continue;
    out.push(line);
  }
  return out.join("\n");
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class StreamSegmenter {
  /** 当前气泡块未消费的正文缓冲（chat 段残留 / document 段待发内容）。 */
  private buffer = "";
  /** 待解析的原始流（含形态声明与正文，按事件序消费）。 */
  private rawInput = "";
  /** 末尾跨 delta 的未完成形态声明前缀（等下一段补齐，不作正文）。 */
  private declTail = "";
  /** 当前正在累积的信息块（同话题连贯内容，尚未到切块时机）。 */
  private blockBuffer = "";
  /** 超出重量上限后并入的尾部块（最后一次性输出）。 */
  private tailBuffer = "";
  private minSegmentChars: number;
  private pauseMs: number;
  /** 垫词与真实回复正文之间的间隔 */
  private interimReplyGapMs: number;
  /** 是否启用信息块分段 */
  private segmentationEnabled: boolean;
  /** 是否按住首句（holdFirstSentence=false 时为 false，首句随到随发） */
  private holdFirstSentence: boolean;
  /** 信息块目标字符数 */
  private blockCharTarget: number;
  /** 正文信息块数量上限 */
  private maxStreamSegments: number;
  /** 气泡拆分模式：信息块升级为独立气泡（真·分绿泡）。 */
  private bubbleMode: boolean;
  /** 气泡拆分模式：相邻两泡之间的停顿区间（毫秒）。 */
  private bubbleGapMinMs: number;
  private bubbleGapMaxMs: number;
  /** 气泡拆分模式：泡间停顿的每字毫秒数（按泡长动态）。 */
  private bubbleGapPerCharMs: number;
  /** 气泡拆分模式：单轮气泡数上限（默认 Infinity，即不限）。 */
  private maxBubbles: number;
  /** 已推送的气泡数。 */
  private bubbleCount = 0;
  /** 分泡协议：当前消息尚未流出的原始文本。 */
  private splitBuf = "";
  /** 分泡协议：当前行是否已流出过片段（同一行续写直接拼接，不再补换行）。 */
  private splitLineOpen = false;
  /** 分泡协议：当前消息是否已开泡（决定下一帧是 new 开泡还是 continue 续写）。 */
  private splitMsgHasContent = false;
  /** 分泡协议：已扣留、尚未流出的换行数（行尾/空行）。等下一行正文到达才补发，
   *  这样气泡末尾的换行在遇到分隔符或流结束时被直接丢弃，不残留进气泡。 */
  private pendingNewlines = 0;
  /** 串行队列：保证 feed 的异步停顿不交错、乱序 */
  private chain: Promise<void> = Promise.resolve();
  private disposed = false;
  /** 首个分句：先按住，等判定主回复是否还有其他内容再决定如何分发（垫词候选）。 */
  private heldFirst: string | null = null;
  /** 垫词是否已裁决并消耗。保证整条回复只产生一个垫词：
   *  首句按为空后，后续信息块的句首不再被重复当成垫词候选。 */
  private interimDone = false;
  /** 已推送正文块的数量（用于重量上限）。 */
  private streamBlockCount = 0;
  /** 累积的已推送文本，用于句级增量去重。 */
  private emittedText = "";

  constructor(
    private readonly emit: (
      segment: string,
      phase: "interim" | "stream",
      meta?: StreamSegmentEmitMeta,
    ) => void,
    opts: StreamSegmenterOptions = {},
  ) {
    this.pauseMs = opts.pauseMs ?? 100;
    this.minSegmentChars = opts.minSegmentChars ?? 6;
    this.interimReplyGapMs = opts.interimReplyGapMs ?? 800;
    this.segmentationEnabled = opts.segmentationEnabled ?? true;
    this.blockCharTarget = opts.blockCharTarget ?? 56;
    this.maxStreamSegments = opts.maxStreamSegments ?? 4;
    this.holdFirstSentence = opts.holdFirstSentence ?? true;
    this.bubbleMode = opts.bubbleMode ?? false;
    this.bubbleGapMinMs = opts.bubbleGapMinMs ?? 400;
    this.bubbleGapMaxMs = opts.bubbleGapMaxMs ?? 1500;
    this.bubbleGapPerCharMs = opts.bubbleGapPerCharMs ?? 22;
    this.maxBubbles = opts.maxBubbles ?? Number.POSITIVE_INFINITY;
    // holdFirstSentence=false → 首句随到随发：interimDone 置位使首句按住逻辑
    // 全程短路（flushCompleteBlocks 不按住、dispatchSegment/flushFinal 走普通分支）
    this.interimDone = !this.holdFirstSentence;
    // 气泡拆分模式天然随到随发，首句按住逻辑强制短路
    if (this.bubbleMode) {
      this.holdFirstSentence = false;
      this.interimDone = true;
    }
  }

  /**
   * 喂入新的流式 delta，累积并按信息块切分，逐块推送给 emit。
   * 未闭合的半截文本留在缓冲/当前块中，等待后续 delta 或 flushFinal。
   * 异步串行：块间停顿走 setTimeout，不阻塞事件循环。
   */
  feed(delta: string): void {
    if (!delta || this.disposed) return;
    // 气泡模式直接续写 rawInput：未成形的声明前缀由 flushCompleteBubbles 留在
    // rawInput 里等下一段补齐（不能挪到 declTail 让 feed 在调用时拼——真模型
    // 流式下 feed 会与链上的异步 flush 并发，挪出去的前缀会被后续空 flush 清掉）。
    if (this.bubbleMode) this.rawInput += delta;
    else this.buffer += this.declTail + delta;
    this.declTail = "";
    this.chain = this.chain
      .then(() => this.flushComplete())
      .catch((err) => {
        console.error("[StreamSegmenter] feed 异常:", err);
      });
  }

  /**
   * 主回复流结束时调用：把缓冲中剩余的文本（含当前块与尾部块）作为最后内容推送。
   * - 启用分段时：裁决首句垫词 + 推送剩余正文
   * - 禁用分段时：整个缓冲作为 single stream 段直接推送
   * 这里是"垫词 + done 全文"重复的最后防线，统一做句级去重。
   */
  async flushFinal(): Promise<void> {
    await this.chain;
    if (this.disposed) return;
    this.declTail = "";
    const rest = (this.buffer + this.blockBuffer).trim();
    this.buffer = "";
    this.blockBuffer = "";

    const combined = (rest + this.tailBuffer).trim();
    this.tailBuffer = "";

    if (!this.segmentationEnabled) {
      // 不分段模式：整个缓冲作为一段 stream 发出，无首句裁决
      if (combined) this.emit(combined, "stream");
      return;
    }

    // 气泡拆分模式：流尾把未闭合的最后一条消息收口。
    // 无分隔符就整轮一条消息（一个整段泡）；有分隔符则每条消息各自成泡；
    // 正在成形/未闭合的分隔符半截已被按住，不会被误当正文流出。
    if (this.bubbleMode) {
      await this.flushSplitBuffer(true);
      this.rawInput = "";
      return;
    }

    // 分段模式：裁决首句 + 推送剩余正文
    if (this.heldFirst !== null) {
      const first = this.heldFirst;
      this.heldFirst = null;
      this.interimDone = true;
      if (first === combined) {
        // 整段回复只有这一句：作为单个正文气泡发出，避免首句重复
        this.trackEmitted(first);
        this.emit(first, "stream");
      } else {
        // 有首个分句 + 剩余内容 → 首个先作正文段发出，间隔后剩余作正文（再做句级去重）
        const body = stripSentencesAlreadySaid(first, combined).trim();
        this.trackEmitted(first);
        this.emit(first, "stream");
        if (this.interimReplyGapMs > 0) {
          await sleep(this.interimReplyGapMs);
          if (this.disposed) return;
        }
        if (body) {
          this.trackEmitted(body);
          this.emit(body, "stream");
        }
      }
      return;
    }

    if (combined) {
      // 同泡分段递进模式（P0-B）：尾段残差同样剥掉泡内空行——空白段只该
      // 出现在消息之间，单泡内部只有单换行。
      const deduped = collapseIntraBubbleBlankLines(
        stripSentencesAlreadySaid(this.emittedText, combined).trim(),
      );
      if (deduped) {
        this.trackEmitted(deduped);
        this.emit(deduped, "stream");
      }
    }
  }

  /**
   * 等待"当前已喂入内容"分发完毕（不断流、不丢弃缓冲，可继续 feed）。
   *
   * 用途：工具边界处的确定性屏障。分段器分发是**异步串行**的（feed 只入链，
   * 真正的 emit 在 chain 上跑，还含块间停顿），若在工具开始执行时直接打
   * "过程话阶段结束"的标记，仍在链上的过程话会在标记之后才 emit ——
   * 发言模型就会把过程话误判成结论，塌缩裁决随之失效。
   * 加这道屏障后，边界标记严格晚于已喂入文本的出站，过程话/结论划分确定。
   */
  async awaitPending(): Promise<void> {
    await this.chain;
  }

  /**
   * 工具边界重置（2026-12-20 协议分层）：工具调用前流出的文本属于本轮
   * 过程预览（瞬态），不参与正式回答的分段/去重/形态裁决。调用方先
   * awaitPending() 再调用本方法，工具返回后的最终回答从干净状态重新分段。
   */
  resetForToolBoundary(): void {
    this.buffer = "";
    this.rawInput = "";
    this.blockBuffer = "";
    this.tailBuffer = "";
    this.declTail = "";
    this.heldFirst = null;
    this.interimDone = !this.holdFirstSentence;
    this.bubbleCount = 0;
    this.splitBuf = "";
    this.splitLineOpen = false;
    this.splitMsgHasContent = false;
    this.pendingNewlines = 0;
    this.emittedText = "";
    this.streamBlockCount = 0;
  }

  /** 丢弃缓冲并停止后续推送（例如 turn 过期）。 */
  discard(): void {
    this.disposed = true;
    this.buffer = "";
    this.rawInput = "";
    this.blockBuffer = "";
    this.tailBuffer = "";
    this.heldFirst = null;
    this.interimDone = !this.holdFirstSentence;
    this.splitBuf = "";
    this.splitLineOpen = false;
    this.splitMsgHasContent = false;
    this.pendingNewlines = 0;
    this.declTail = "";
  }

  /** feed 链的分发入口：气泡拆分模式走切泡循环，否则走信息块循环。 */
  private flushComplete(): Promise<void> {
    if (!this.segmentationEnabled) return Promise.resolve();
    if (this.bubbleMode) return this.flushCompleteBubbles();
    return this.flushCompleteBlocks();
  }

  /** 气泡拆分模式：按「显式消息边界」逐条分发（模型写一条、服务端发一泡）。
   *
   * 分泡协议 v2（2026-12-22 定稿 —— 消息即气泡）：
   * - 全协议只有一个分泡信号：模型想分条时，在相邻两条消息之间**单独一行**
   *   写 `<<<SPLIT>>>`（= 按下"发送"）。换行、句号、空行、标题、列表、表格、
   *   代码块都只是同一条消息内部的正文排版，服务端一概不据此切泡。
   * - 不写分隔符 = 整轮一条消息 = 一个整段气泡，永不拆（翻译/讲解/清单/照录
   *   天然落在这里，不需要任何内容分类规则）。
   * - 每条消息独立成泡：首帧 new 开泡、后续帧 continue 续写（流式逐步显现）；
   *   泡间按泡长动态停顿（bubblePauseMs），首泡之前零停顿（TTFT 不受影响）。
   * - 封顶（显式配置 maxBubbles）：达到上限后分隔符只作消息边界丢弃，后续
   *   消息以单换行并入末泡（continue）。
   */
  private async flushSplitBuffer(final: boolean): Promise<void> {
    while (!this.disposed) {
      const buf = this.splitBuf;
      if (!buf) break;
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const line = buf.slice(0, nl);
        if (BUBBLE_SPLIT_LINE_RE.test(line)) {
          this.splitBuf = buf.slice(nl + 1);
          this.closeSplitMessage();
          continue;
        }
        this.splitBuf = buf.slice(nl + 1);
        await this.consumeSplitLine(line);
        continue;
      }
      if (final) {
        this.splitBuf = "";
        if (BUBBLE_SPLIT_LINE_RE.test(buf)) {
          this.closeSplitMessage();
          break;
        }
        await this.consumeSplitLine(buf);
        break;
      }
      // 流式中：未换行的尾巴若仍可能是分隔符行的前半截 → 按住等后续，
      // 绝不把分隔符碎片当正文流出；否则（已不可能成为分隔符）到提前量
      // （够长或停在句读标点）就先流出，保 TTFT，不必等整条写完。
      if (this.couldBecomeSplitLine(buf)) break;
      const tail = buf.trimEnd();
      if (
        !tail ||
        (buf.length < BUBBLE_PARTIAL_FLUSH_CHARS &&
          !BUBBLE_PARTIAL_FLUSH_TAIL_RE.test(tail))
      ) {
        break;
      }
      this.splitBuf = "";
      const chunk = this.splitLineOpen
        ? buf
        : (this.splitMsgHasContent ? "\n".repeat(this.pendingNewlines) : "") + buf;
      this.splitLineOpen = true;
      this.pendingNewlines = 0;
      await this.emitSplitChunk(chunk);
    }
  }

  /** 消费一条已完整读到的行（可能由「提前流出的前半截 + 续写」组成）。
   *  行尾换行与空行先记入 pendingNewlines，等下一行正文到达才补发：
   *  气泡末尾的换行因此自然被丢弃，不残留进气泡正文。 */
  private async consumeSplitLine(line: string): Promise<void> {
    if (this.splitLineOpen) {
      // 同一行续写：上一帧已流出前半截，直接拼接，不补换行
      this.splitLineOpen = false;
      if (line !== "") {
        this.pendingNewlines = 1;
        await this.emitSplitChunk(line);
      } else {
        this.pendingNewlines = 1;
      }
      return;
    }
    if (!line.trim()) {
      // 空行：已开泡才累计为待发换行；消息开头的空行直接忽略
      if (this.splitMsgHasContent) this.pendingNewlines += 1;
      return;
    }
    // 出口 guard 会整块吞掉的协议标记行：原样传给下游（让它进入丢弃态），
    // 但不补发扣留的换行、也不动 pendingNewlines——块若在文末，空行随之丢弃
    if (this.splitMsgHasContent && INVISIBLE_BLOCK_START_LINE_RE.test(canonicalizeDisplayMarkers(line.trim()))) {
      await this.emitSplitChunk(line);
      return;
    }
    const prefix = this.splitMsgHasContent ? "\n".repeat(this.pendingNewlines) : "";
    this.pendingNewlines = 1;
    await this.emitSplitChunk(prefix + line);
  }

  /** 未换行的尾巴是否仍可能是分隔符行（允许前导空白/全角/空白/装饰变体）。 */
  private couldBecomeSplitLine(tail: string): boolean {
    return couldBecomeBubbleSplitLine(tail);
  }

  /** 消息边界：关闭当前消息，下一条内容以 new 泡重新开；
   *  已达 maxBubbles 上限则忽略边界，后续内容并入当前末泡。 */
  private closeSplitMessage(): void {
    if (this.bubbleCount < this.maxBubbles) {
      this.splitLineOpen = false;
      this.splitMsgHasContent = false;
      this.pendingNewlines = 0;
    }
  }

  /** 向当前消息流出一段文本：消息首帧开新泡（带泡间停顿），其后 continue 续写。 */
  private async emitSplitChunk(chunk: string): Promise<void> {
    if (!chunk || this.disposed) return;
    if (!this.splitMsgHasContent) {
      // 分隔符之间只有空白不构成一条消息（空行不成泡）
      if (!chunk.trim()) return;
      if (this.bubbleCount > 0) {
        await sleep(this.bubblePauseMs(this.splitMessageLookahead(chunk)));
        if (this.disposed) return;
      }
      this.bubbleCount += 1;
      this.splitMsgHasContent = true;
      this.emit(chunk, "stream", { bubble: "new" });
      return;
    }
    this.emit(chunk, "stream", { bubble: "continue" });
  }

  /** 估算当前消息总量（首帧 + 尚未流出的剩余正文，到下一个分隔行为止），
   *  用于按泡长算泡间停顿——首帧先到也能按整条消息的动态长度停顿。 */
  private splitMessageLookahead(chunk: string): string {
    const rest = this.splitBuf;
    if (!rest) return chunk;
    const lines = rest.split("\n");
    let end = 0;
    for (const line of lines) {
      if (BUBBLE_SPLIT_LINE_RE.test(line)) break;
      end += line.length + 1;
    }
    return chunk + rest.slice(0, end);
  }

  /**
   * 泡间停顿（2026-11-06 用户定稿）：按**即将发出的这条泡**的可见字数动态
   * 计算——字多的泡前停久一点（像真人打字），字少的停顿短，再叠加随机抖动
   * 去机械感。夹在 bubbleGapMinMs~bubbleGapMaxMs 之间。
   */
  private bubblePauseMs(text: string): number {
    let visible = 0;
    for (const ch of text) if (BUBBLE_VISIBLE_CHAR_RE.test(ch)) visible += 1;
    const raw = visible * this.bubbleGapPerCharMs + Math.floor(Math.random() * 150);
    return Math.max(this.bubbleGapMinMs, Math.min(this.bubbleGapMaxMs, raw));
  }

  /** 气泡拆分模式：消费事件流里的正文片段（形态声明由解析器剥离，不参与分泡——
   *  分不分条只由模型写没写分隔符决定，与交付形态无关）。 */
  private async flushCompleteBubbles(): Promise<void> {
    if (this.disposed) return;
    // 未完的声明前缀留在 rawInput 尾部等后续 delta 补齐（见 feed 注释——
    // 不挪到 declTail，避免并发 feed/flush 竞态把 "[RENDER_HINT:" 前缀弄丢，
    // 残下的 "chat]\n..." 会被当成正文流进气泡）。
    const { events, pendingTail } = parseDeliveryEvents(this.rawInput);
    this.rawInput = pendingTail;
    for (const ev of events) {
      if (this.disposed) return;
      if (ev.kind !== "text") continue;
      this.splitBuf += ev.text;
      await this.flushSplitBuffer(false);
    }
  }
  /** 按信息块逐块分发：每个完整语义块单独作为一段，串行、带块间停顿。
   *  禁用分段时直接返回，不切块。 */
  private async flushCompleteBlocks(): Promise<void> {
    if (!this.segmentationEnabled) return;
    while (!this.disposed) {
      const brk = this.findBoundary(this.buffer);
      if (brk < 0) break; // 暂无完整句子
      const sentence = this.buffer.slice(0, brk + 1);
      this.buffer = this.buffer.slice(brk + 1);
      const raw = sentence.trim();
      if (!raw) continue;
      // 纯标点/无实际内容的碎片（如单个"。"或"！"）不单独成块，直接跳过；
      // 含汉字/字母/数字的短句（如"好的。"）是真实短句，照常参与信息块。
      if (
        raw.length < this.minSegmentChars &&
        !/[A-Za-z0-9\u4e00-\u9fa5]/.test(raw)
      ) {
        continue;
      }
      // 首个分句先按住为首句正文段（仅整条回复一次），等后续内容确认后再带间隔发出
      if (this.heldFirst === null && !this.interimDone) {
        this.heldFirst = raw;
        continue;
      }
      // 判定是否切新块（话题转换 / 段落换行 / 列表编号 / 块已达到目标长度）
      const shouldBreak = this.shouldBreakBlock(this.blockBuffer, raw);
      if (shouldBreak) {
        await this.emitCurrentBlock();
        if (this.disposed) return;
        this.blockBuffer = raw;
      } else {
        this.blockBuffer += raw;
      }
      // 首句直出（2026-09-28）：尚未推送任何内容时，首个完整句不等
      // blockCharTarget 累积立即成块发出——TTFT 从「第二块边界/flushFinal」
      // 提前到「首个完整句边界」；后续块仍按目标长度/话题边界切分。
      const firstOutPending =
        this.streamBlockCount === 0 && this.emittedText === "";
      // 块达到目标长度 → 提前终结当前块（同话题内容也控制单块体量）
      if (firstOutPending || this.blockBuffer.length >= this.blockCharTarget) {
        await this.emitCurrentBlock();
        if (this.disposed) return;
      }
    }
  }

  /** 判断是否应开启新的信息块。 */
  private shouldBreakBlock(acc: string, next: string): boolean {
    if (!acc) return false;
    // 段落换行
    if (/^\s*\n/.test(next)) return true;
    // 列表项 / 编号起始
    if (LIST_ITEM_BREAK_RE.test(next)) return true;
    // 话题转换连词起始
    if (TOPIC_SHIFT_RE.test(next)) return true;
    return false;
  }

  /** 把当前累积的信息块发射出去（去重 + 重量上限裁决 + 停顿）。 */
  private async emitCurrentBlock(): Promise<void> {
    const raw = this.blockBuffer.trim();
    this.blockBuffer = "";
    if (!raw) return;
    const deduped = stripSentencesAlreadySaid(this.emittedText, raw).trim();
    if (!deduped) return;
    if (this.pauseMs > 0) {
      await sleep(this.pauseMs);
      if (this.disposed) return;
    }
    await this.dispatchSegment(deduped);
  }

  /**
   * 分发一个信息块：
   * - 首个分句（heldFirst）先作为正文第一段发出，间隔后再接当前正文块，
   *   保留"先应一句、停顿、再详细说"的节奏；全部统一为 stream 相别，不另开垫词气泡。
   * - 其余信息块按顺序发为正文(stream)；
   * - 首正文块会针对已发出的首句再做一次句级去重，消除"首句与正文开头重复"。
   * - 超过重量上限的正文并入尾部块，最后一次性输出（防刷屏）。
   */
  private async dispatchSegment(segment: string): Promise<void> {
    // 有被按住的首句 → 先发首句正文段，停顿后再发当前正文块
    if (this.heldFirst !== null) {
      const first = this.heldFirst;
      this.heldFirst = null;
      this.interimDone = true;
      this.trackEmitted(first);
      this.emit(first, "stream");
      if (this.interimReplyGapMs > 0) {
        await sleep(this.interimReplyGapMs);
        if (this.disposed) return;
      }
      // 关键去重：segment 在 emitCurrentBlock 里的去重是基于首句被 track 之前的
      // emittedText（当时为空），未覆盖首句本身。这里针对 first 二次去重，
      // 避免"好的。"等首句在下一段落开头原样复现。
      const body = stripSentencesAlreadySaid(first, segment).trim();
      if (!body) {
        // 正文与首句完全重复（整段复述）→ 不再另行发一段
        this.streamBlockCount++;
        return;
      }
      this.trackEmitted(body);
      this.emit(body, "stream");
      this.streamBlockCount++;
      return;
    }
    // 重量上限：正文块数已达上限 → 并入尾部块，不再单开气泡
    if (this.streamBlockCount >= this.maxStreamSegments) {
      this.tailBuffer += segment;
      return;
    }
    this.trackEmitted(segment);
    this.emit(segment, "stream");
    this.streamBlockCount++;
  }

  /** 从缓冲中找第一个完整句子的边界下标（不含则 -1）。
   *
   * 硬边界：句号/感叹号/问号/分号/换行（。！？!?；;\n）—— 命中即切。
   * 软边界：当缓冲长度 > COMMA_SOFT_LEN、且前缀里已有 >= COMMA_SOFT_COUNT 个逗号时，
   * 逗号（，,）也算边界。真人说话会在长句中间换气，逗号软边界能把超长并列、
   * 列表说明（"1.xxx，2.yyy，3.zzz"）等更自然地拆开，而不是一口气吞下几十字。
   */

  /** 把新文本并入已推送文本，用于句级增量去重。 */
  private trackEmitted(text: string): void {
    if (!text) return;
    this.emittedText = this.emittedText ? `${this.emittedText} ${text}` : text;
  }

  private findBoundary(buf: string): number {
    const COMMA_SOFT_LEN = 40;
    const COMMA_SOFT_COUNT = 2;
    let commaCount = 0;
    for (let i = 0; i < buf.length; i++) {
      const ch = buf[i];
      if (SEGMENT_BOUNDARY_RE.test(ch)) return i;
      if (ch === "，" || ch === ",") {
        commaCount += 1;
        if (i + 1 >= COMMA_SOFT_LEN && commaCount >= COMMA_SOFT_COUNT) return i;
      }
    }
    return -1;
  }
}