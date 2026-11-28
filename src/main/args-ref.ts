/**
 * 参数里的 `{ __ref, chars, note }` 指针 —— **执行前还原成真正的文本**。
 *
 * `chat-core.ts` 会将超长工具参数保存为引用，保持历史和缓存前缀稳定。
 * 模型可能从历史中复制引用并将它重新传入工具。若把旧式对象引用直接传给
 * 期望字符串的工具，隐式转换会得到 `[object Object]`，因此执行前需还原正文。
 *
 * 校订两条：
 *   1. 进就还原（本文件）：任何工具的参数里出现指针对象，先在盘上读出原文替回去，
 *      再交给工具执行 —— 模型写错了形状也照样跑对；
 *   2. 出就说清（chat-core 的 note 文案）：指针旁边明写"这是存档用的，别再照抄"。
 */

import * as fs from 'fs';
import * as path from 'path';
import { panelSpaceDir, safePath } from './fsapi';

/** 单份原文的读取上限：指针存的本来就是"放不进历史的长串"，别让它把内存撑爆 */
const REF_MAX_BYTES = 512 * 1024;
/** 递归深度上限：参数是 JSON，深不到哪里去，有这个数只是防畸形输入 */
const REF_MAX_DEPTH = 24;

/**
 * 现在的压缩形状是**字符串标记**：`⟦ref:.ensoul/panels/<id>/arg-refs/<hash>.txt:1234⟧`。
 *
 * 旧版本的对象引用可能被模型复制，并被工具隐式转换为 `[object Object]`。
 * 字符串标记可由还原层识别，无法还原时仍保留可读的文本形式。
 */
const REF_MARKER = /^⟦ref:(.+):(\d+)⟧$/;

/** 把标记串拆回 { 路径, 字数 }；不是标记就返回 null */
function parseRefMarker(text: string): { ref: string; chars: number } | null {
  const m = REF_MARKER.exec(text);
  if (!m) return null;
  return { ref: m[1], chars: Number(m[2]) };
}

/**
 * 这是不是一个「参数指针」。
 *
 * 判据刻意收得很紧：**只有** `__ref` 是字符串、且其余键只可能是 `chars` / `note`
 * 的对象才算。普通业务参数（哪怕恰好有个叫 ref 的字段）一律不动 —— 还原错了比不还原更糟。
 */
export function isArgRef(v: any): boolean {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  if (typeof (v as any).__ref !== 'string' || !(v as any).__ref) return false;
  return Object.keys(v).every((k) => k === '__ref' || k === 'chars' || k === 'note');
}

/** 一次还原的账：还原了哪几份、哪几份读不出来 */
export interface ArgRefReport {
  resolved: { ref: string; chars: number }[];
  failed: string[];
}

/**
 * 把一份指针读回原文。
 *
 * 落点只认两种：工作区相对的路径（canonicalToolArgs 写的就是这个），
 * 以及同一份文件名在面板私有空间 `arg-refs/` 下的兜底（路径被移动过时还能找回）。
 * 都读不到就记一次失败，**不抛** —— 上层据此给模型一句说得清的交代。
 */
function readRef(ref: string, hintDirs: string[]): string | null {
  const tries: string[] = [ref];
  const base = path.posix.basename(ref);
  for (const d of hintDirs) {
    const clean = String(d || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (clean) tries.push(`${clean}/arg-refs/${base}`);
  }
  for (const rel of tries) {
    try {
      const abs = safePath(rel);
      if (!fs.existsSync(abs)) continue;
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > REF_MAX_BYTES) continue;
      return fs.readFileSync(abs, 'utf8');
    } catch {
      /* 越界 / 没权限 / 读坏了 —— 换下一个候选，别让一次失败打断整个调用 */
    }
  }
  return null;
}

/**
 * 递归还原：把参数树里的指针对象全部换成原文文本。
 *
 * 返回**新的**参数对象（原对象不被就地改），以及还原账。
 * 读不出来的指针**原样留着**（不静默丢掉）—— 工具那边的报错会让模型知道要重来一次。
 */
export function resolveArgRefs(
  args: any,
  opts: { panelId?: string; hintDirs?: string[] } = {},
): { value: any; report: ArgRefReport } {
  const report: ArgRefReport = { resolved: [], failed: [] };
  const hints = [opts.panelId ? panelSpaceDir(opts.panelId) : '', ...(opts.hintDirs ?? [])].filter(Boolean);
  if (!args || typeof args !== 'object') return { value: args, report };

  const walk = (node: any, depth: number): any => {
    if (depth > REF_MAX_DEPTH) return node;
    if (typeof node === 'string') {
      const marker = parseRefMarker(node);
      if (!marker) return node;
      const text = readRef(marker.ref, hints);
      if (text === null) {
        report.failed.push(marker.ref);
        return node;
      }
      report.resolved.push({ ref: marker.ref, chars: text.length });
      return text;
    }
    if (Array.isArray(node)) return node.map((it) => walk(it, depth + 1));
    if (!node || typeof node !== 'object') return node;
    if (isArgRef(node)) {
      const text = readRef(String(node.__ref), hints);
      if (text === null) {
        report.failed.push(String(node.__ref));
        return node;
      }
      report.resolved.push({ ref: String(node.__ref), chars: text.length });
      return text;
    }
    const out: any = {};
    for (const k of Object.keys(node)) out[k] = walk(node[k], depth + 1);
    return out;
  };

  const value = walk(args, 0);
  if (report.resolved.length) {
    console.warn(
      `[参数标记] 还原了 ${report.resolved.length} 段被压缩成 ⟦ref:…⟧ 的参数（模型照抄了存档形状）：`,
      report.resolved.map((r) => `${r.ref}(${r.chars}字)`).join('、'),
    );
  }
  return { value, report };
}

/**
 * 参数里还残留着指针、或者被压成了 `[object Object]` —— 给模型的那句话。
 *
 * 为什么要单独一条：这两种情况都说明"上一次调用没按真文本写"，不说清楚的话
 * 模型只会再试一次同样的形状，白烧一轮钱还画出一张无关的图。
 */
export function argRefWarning(report: ArgRefReport): string {
  if (!report.failed.length) return '';
  return (
    '\n\n⚠ 这次参数里有 ' +
    `${report.failed.length} 段是「__ref 指针」，但原文读不出来：` +
    report.failed.map((r) => String(r).slice(0, 80)).join('、') +
    '。**指针只是存档显示的占位，不要照抄它** —— 请把真正的文本直接写在参数里，' +
    '或者先用 read_file 把原文读回来再重试。'
  );
}
