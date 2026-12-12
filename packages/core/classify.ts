/**
 * 规则分类器：从自然语言里抽台账条目（正则 + 句式）。
 * 原则是「宁缺毋滥」——抽错比抽不到更糟，人随时可以手补。
 * 平台侧不做任何模型调用。
 */
import { clip } from '../platform/encoding.ts';
import type { LedgerKind } from '../protocol/types.ts';

export type ClassifyMatch = {
  kind: LedgerKind;
  /** 命中的规则名，便于排查误判 */
  rule: string;
  confidence: 'high' | 'medium';
  excerpt: string;
};

type Rule = {
  kind: LedgerKind;
  name: string;
  pattern: RegExp;
  confidence: 'high' | 'medium';
};

/** 优先级从高到低：越具体越先判，避免「决定」吃掉「待决定」。 */
const RULES: Rule[] = [
  { kind: 'blocker', name: '阻塞', pattern: /(阻塞|卡住|卡死|blocked|无法继续|跑不起来|报错未解决|数据缺失)/, confidence: 'high' },
  { kind: 'pending', name: '待办未验证', pattern: /(待定|待验证|待确认|未验证|尚未验证|暂定|TODO|todo)/, confidence: 'high' },
  { kind: 'decision', name: '决定', pattern: /(决定(?!因素|权)|否决|不采用|选定|定为|改用|最终采用)/, confidence: 'high' },
  { kind: 'decision', name: '采用', pattern: /(采用\s*[\u4e00-\u9fa5A-Za-z0-9_\-]+)/, confidence: 'medium' },
  { kind: 'result', name: '结果数值', pattern: /(结果|误差|精度|准确率|得分|RMSE|RMS|R2|MSE)\s*(为|是|达到|达|约|＝|=|:|：)?\s*-?\d/, confidence: 'high' },
  { kind: 'param', name: '参数取值', pattern: /(学习率|超参数|参数|阈值|迭代次数|随机种子|种子|batch[_ ]?size|epochs?)\s*[^。\n]{0,12}?(设为|设置为|取|＝|=)\s*-?\d/i, confidence: 'high' },
  { kind: 'symbol', name: '符号定义', pattern: /(记作|记为|令\s*\S{1,12}\s*表示|符号\s*\S{1,12}\s*(表示|记作|定义为))/, confidence: 'high' },
  { kind: 'assumption', name: '假设', pattern: /(假设(?!检验)(?!性)|假定|不妨设|设\s*\S{1,16}\s*为)/, confidence: 'high' },
];

/** 否定/元讨论：出现这些词就放弃抽取（避免把「没有卡住」当阻塞）。 */
const SUPPRESSORS = /(没有|并未|不存在|不是|无需|无需假设|是否|假设检验|如果不|假如|假设性)/;

/** 把一段话切成句子（中文标点 + 换行）。 */
export function splitSentences(text: string): string[] {
  return String(text ?? '')
    .split(/[。！？!?\n\r]+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** 单句分类；命中返回第一条规则。 */
export function classifyText(text: string): ClassifyMatch | null {
  const value = String(text ?? '').trim();
  if (value.length < 4) return null;
  for (const rule of RULES) {
    const match = rule.pattern.exec(value);
    if (match === null) continue;
    if (SUPPRESSORS.test(value)) {
      // 只有明确带了数值的结论才允许穿过抑制词
      if (!(rule.kind === 'result' && /\d/.test(match[0]))) continue;
    }
    return {
      kind: rule.kind,
      rule: rule.name,
      confidence: rule.confidence,
      excerpt: clip(value, 160),
    };
  }
  return null;
}

export type LedgerCandidate = {
  kind: LedgerKind;
  body: string;
  refs: string[];
  rule: string;
};

/**
 * 从一条消息里抽候选台账条目，最多 limit 条。
 * refs 由调用方提供（快照号/文件/任务），没有引用的候选不会进台账。
 */
export function extractCandidates(
  text: string,
  refs: string[],
  options: { limit?: number; minConfidence?: 'high' | 'medium' } = {},
): LedgerCandidate[] {
  if (refs.length === 0) return [];
  const limit = options.limit ?? 3;
  const minConfidence = options.minConfidence ?? 'medium';
  const rank = { high: 2, medium: 1 };
  const out: LedgerCandidate[] = [];
  const seen = new Set<string>();
  for (const sentence of splitSentences(text)) {
    const match = classifyText(sentence);
    if (match === null) continue;
    if (rank[match.confidence] < rank[minConfidence]) continue;
    const key = `${match.kind}:${sentence}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: match.kind, body: match.excerpt, refs: [...refs], rule: match.rule });
    if (out.length >= limit) break;
  }
  return out;
}

/** 结构化消息 → 台账候选（消息类型本身也是信号）。 */
export function candidatesFromMessage(
  message: { kind?: string; text: string; refs?: string[] },
): LedgerCandidate[] {
  const refs = message.refs ?? [];
  const base = extractCandidates(message.text, refs);
  const explicit = mapExplicitKind(message.kind);
  if (explicit !== null && refs.length > 0) {
    const exists = base.some((item) => item.kind === explicit);
    if (!exists) {
      base.push({ kind: explicit, body: clip(message.text.trim(), 160), refs, rule: '消息类型' });
    }
  }
  return base;
}

function mapExplicitKind(kind?: string): LedgerKind | null {
  switch (kind) {
    case 'decision':
      return 'decision';
    case 'blocker':
      return 'blocker';
    case 'task':
      return 'pending';
    default:
      return null;
  }
}
