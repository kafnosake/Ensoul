import * as fs from 'fs';
import { appPath, userDataPath } from './paths';
import * as path from 'path';

import { workspaceRoot } from './fsapi';
import type { SkillInfo } from '../shared/types';
import { t } from '../shared/i18n';

/**
 * 技能：一个目录里的若干份说明，每份是 `SKILL.md`（或根上的一个 `.md`）。
 *
 * 为什么是这个形态 —— 整套机制里唯一重要的设计决定：
 * 技能正文往往很长（接线细节、踩过的坑、成串的约束），全塞进系统提示就等于
 * 每一轮都在为这次用不上的知识付费。所以系统提示里只放「名字 + 一句话描述」，
 * 模型觉得对得上，再用 use_skill 工具把正文取回来。
 *
 * frontmatter 只认三个键，别的键不解析也不报错：
 *
 *   ---
 *   name: comfyui-draw
 *   description: 用 ComfyUI 画图时怎么连、怎么选模型
 *   whenToUse: 用户说要画图 / 出图 / 换模型时
 *   ---
 *
 * 没有 frontmatter 一样能用：目录名当名字，整份当正文。
 *
 * ── 多根（root / rank 那套）────────────────────────────────────────────
 *
 * 技能不是一个目录，是**一串目录**，优先级从高到低：
 *
 *   1. `<工作区>/.ensoul/skills`  这个项目自己的
 *   2. 插件自报的那些（见下面 addSkillRoot）—— 各插件按自己的规矩摆放技能库
 *   3. 应用数据中的 .ensoul/skills
 *   4. `<应用目录>/skills`         软件自带，兜底
 *
 * 重名时**先出现的赢**，后面的整条忽略（不会出现两个同名技能打架）。
 * 每次用都是重新扫盘 —— 刚写好的技能立刻可见。
 *
 * 为什么插件那几根要由插件自己报：某本技能库落在哪个目录，是**那个插件的知识**。
 * 核心写死一份"还认这几个目录"的名单，等于每加一个插件都得回来改核心，而且
 * 核心也就顺带知道了那些插件叫什么 —— 两样都不该。
 */

const ENTRY = 'SKILL.md';

/** 应用目录里那个兜底根 */
export function skillsDir(): string {
  return appPath('skills');
}

export interface SkillRoot {
  /** 绝对路径 */
  path: string;
  /** 给人看的来源，写进 SkillInfo.source */
  source: string;
  /** 越小越优先 */
  rank: number;
}

/**
 * 插件自报的技能根 —— 插件装载时调 addSkillRoot 登记，核心不认识具体目录名。
 * rank 决定它排在哪儿（越小越优先），跟内置那几根同一把尺子。
 */
const pluginRoots: SkillRoot[] = [];

/** 登记一根（同一个绝对路径只认第一次；插件重载时重复调不会叠加） */
export function addSkillRoot(dir: string, source: string, rank = 40): void {
  if (!dir) return;
  const p = path.resolve(dir);
  if (pluginRoots.some((r) => r.path === p)) return;
  pluginRoots.push({ path: p, source, rank });
}

/** 撤掉某一批（按来源标签前缀认领）—— 插件被停用/卸掉时把它的根一并收走 */
export function dropSkillRoots(fromSource: string): void {
  const key = String(fromSource || "").trim();
  if (!key) return;
  for (let i = pluginRoots.length - 1; i >= 0; i--) {
    if (pluginRoots[i].source.startsWith(key)) pluginRoots.splice(i, 1);
  }
}

/** 现在一共扫了哪些目录（设置面板要显示这个） */
export function skillRoots(): SkillRoot[] {
  const roots: SkillRoot[] = [];
  const push = (dir: string, source: string, rank: number) => {
    if (!dir) return;
    roots.push({ path: path.resolve(dir), source, rank });
  };

  const ws = workspaceRoot();
  if (ws) {
    push(path.join(ws, '.ensoul', 'skills'), t('工作区 .ensoul'), 10);
  }

  push(userDataPath('.ensoul', 'skills'), t('用户 Ensoul 技能'), 55);
  // 插件自报的那些：核心只管"有这几根、按 rank 排"，它们叫什么、在哪儿由插件说
  for (const r of pluginRoots) push(r.path, r.source, r.rank);
  push(skillsDir(), t('软件自带'), 60);

  return roots.sort((a, b) => a.rank - b.rank);
}


/** 极小 frontmatter 解析：只为了拿 name / description / whenToUse，不引依赖 */
export function parseFront(text: string): { meta: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  /**
   * 正在收的那一段 YAML **块标量**（`description: >-` / `|`，值写在下面几行缩进里）。
   *
    * 将以下缩进内容收集为块标量的值，避免技能说明显示为字面的 `>-`。
    * 折行内容按 YAML 规则用空格连接。
   */
  let open = '';
  let buf: string[] = [];
  const flush = () => {
    if (open) meta[open] = buf.join(' ').replace(/\s+/g, ' ').trim();
    open = '';
    buf = [];
  };
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim()) {
      if (open) buf.push('');
      continue;
    }
    if (open && /^[ \t]/.test(line)) {
      buf.push(line.trim());
      continue;
    }
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    if (!k) continue;
    flush();
    const raw = line.slice(i + 1).trim();
    // `>-` / `|` / `|-` / `>+`：值不在这一行，在下面那几行
    if (/^[|>][-+]?$/.test(raw)) {
      open = k;
      buf = [];
      continue;
    }
    meta[k] = raw.replace(/^["']|["']$/g, '');
  }
  flush();
  return { meta, body: text.slice(m[0].length) };
}

/**
 * 一条 skill 说明到底"能不能用来判断"。
 *
 * 两种要判成空：
 *   · 空的；
 *   · **同义反复** —— 说明里只有技能名和"执行与 XX 相关的任务时""Use when …"这类套话，
 *     读完仍然不知道为什么该取它。这种说明比空着更坏：它占着字，却给不出判断依据，
 *     模型在清单上看到一整排「执行与 canvas-design 相关的任务时」，最后的选择是**一个都不取**。
 */
function usableDesc(raw: string): string {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return looksCircular(s, '') ? '' : s;
}

/** 这段说明是不是"只有名字 + 套话"（没有名字可比时只判套话本身） */
function looksCircular(text: string, name: string): boolean {
  let s = text.toLowerCase();
  const n = String(name ?? '').toLowerCase().trim();
  if (n) {
    // 去掉名字本身（含二级路径的末段）再看剩下什么
    for (const piece of [n, ...n.split('/').filter(Boolean)]) {
      s = s.split(piece).join(' ');
    }
  }
  s = s.replace(/[\s:，,。.\-—_]/g, '');
  if (!s) return true;
  // 剩下的全是这些套话，等于什么也没说
  const filler = [
    '执行与相关的任务时', '执行与相关的任务', '用于执行与相关的任务时', '相关的任务时',
    'use when', 'use it when', 'use this when', 'usewhen', '执行相关任务时', '相关任务时',
  ];
  return filler.some((f) => s === f);
}

/** 正文里的第一个一级标题（`# xxx`），拿来兜底当说明 */
function firstHeading(text: string): string {
  const body = parseFront(text).body || text;
  for (const line of body.split(/\r?\n/)) {
    const m = /^#+\s*(.+?)\s*#*\s*$/.exec(line);
    if (m && m[1].length >= 3 && m[1].length <= 60) return m[1].trim();
  }
  return '';
}

/** 一个根里的一份技能：目录 + SKILL.md，或者根上的一个 .md 文件，支持二级分类 */
function readOne(
  file: string,
  dir: string,
  root: SkillRoot,
  fallbackName: string,
  category?: string,
): SkillInfo | null {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null; // 读不出来的不算技能
  }
  const { meta } = parseFront(text);
  const name = (meta.name || fallbackName).trim();
  if (!name) return null;
  /**
   * 说明没写、或写了等于没写（"执行与 XXX 相关的任务时"这种同义反复）时，
   * 退到**正文第一个标题**当说明。
   *
   * 为什么要这一步：清单是模型判断"该不该取这条技能"的唯一依据。而清单里的说明
   * 一旦是空的，那一行就退化成「canvas-design：（没写说明）」—— 模型判不出该不该取，
   * 于是干脆一律不取。宁可用标题（它至少写着这份技能在讲什么），也不要空着。
   */
  const head = firstHeading(text);
  const desc = usableDesc(meta.description || '') || (head && !looksCircular(head, name) ? head : '');
  return {
    name,
    description: desc,
    whenToUse: meta.whenToUse || '',
    dir,
    category: meta.category || category,
    file,
    bytes: Buffer.byteLength(text, 'utf8'),
    enabled: true,
    source: root.source,
    root: root.path,
  };
}

/** 扫一遍所有技能根。每次重新读盘 —— 刚写好的技能立刻可见，不用重启。支持二级目录分类 */
export function scanSkills(disabled: string[] = []): SkillInfo[] {
  const out: SkillInfo[] = [];
  const seen = new Set<string>();

  for (const root of skillRoots()) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(root.path, { withFileTypes: true });
    } catch {
      continue; // 没有这个目录不是错误
    }

    // 同一根里按名字排序，扫出来的顺序才是稳定的
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const e of entries) {
      if (e.name.startsWith('.')) continue;

      if (e.isDirectory()) {
        // 1. 先看这个目录自身是不是一个技能（如 skills/troubleshoot/SKILL.md 或 skills/frontend/SKILL.md 领域导航）
        const topHit = readOne(path.join(root.path, e.name, ENTRY), e.name, root, e.name);
        if (topHit) {
          const key = topHit.name.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            topHit.enabled = !disabled.includes(topHit.name);
            out.push(topHit);
          }
        }

        // 2. 检查二级分类子目录（支持 skills/<领域>/<细则>/SKILL.md 或 skills/<领域>/<细则>.md）
        try {
          const subEntries = fs.readdirSync(path.join(root.path, e.name), { withFileTypes: true });
          subEntries.sort((a, b) => a.name.localeCompare(b.name));
          for (const sub of subEntries) {
            if (sub.name.startsWith('.')) continue;
            let subHit: SkillInfo | null = null;
            if (sub.isDirectory()) {
              const subSkillFile = path.join(root.path, e.name, sub.name, ENTRY);
              subHit = readOne(subSkillFile, `${e.name}/${sub.name}`, root, `${e.name}/${sub.name}`, e.name);
            } else if (sub.isFile() && sub.name.toLowerCase().endsWith('.md')) {
              const baseName = sub.name.replace(/\.md$/i, '');
              // 排除自身的根说明
              if (baseName.toUpperCase() !== 'SKILL' && baseName.toUpperCase() !== 'README' && baseName.toUpperCase() !== 'INDEX') {
                const subSkillFile = path.join(root.path, e.name, sub.name);
                subHit = readOne(subSkillFile, `${e.name}/${baseName}`, root, `${e.name}/${baseName}`, e.name);
              }
            }
            if (!subHit) continue;
            const subKey = subHit.name.toLowerCase();
            if (!seen.has(subKey)) {
              seen.add(subKey);
              subHit.enabled = !disabled.includes(subHit.name);
              out.push(subHit);
            }
          }
        } catch {
          // 读取子目录失败忽略
        }
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) {
        const baseName = e.name.replace(/\.md$/i, '');
        const hit = readOne(path.join(root.path, e.name), baseName, root, baseName);
        if (hit) {
          const key = hit.name.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            hit.enabled = !disabled.includes(hit.name);
            out.push(hit);
          }
        }
      }
    }
  }

  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 参考件里那一段：只有名字和一句话，绝不带正文。
 *
 * 两道封顶都是**按账**定的，不是手抖：
 *   · 上一版 desc 封 500 字 —— 44 个技能实测 8,621 字符 / **4,490 token**，
 *     而它是 refs 那条历史消息，**每一轮请求都要重发**。比常驻工具表还贵。
 *   · 这一版封 48 字：够说清"这是什么"，正文照旧一个字不少 ——
 *     真要用哪个就 use_skill 取全文。
 * `whenToUse` 现在**跟 description 一起给**（从前只在说明空着时才补一句）。
 * 为什么要改：清单是模型判断"该不该取这条技能"的唯一依据，而它偏偏把**触发时机**
 * 丢掉了 —— 于是「canvas-design：执行与 canvas-design 相关的任务时」这种同义反复
 * 也照样在表里，模型根本判不出这活该不该取它，最后就一律不取。
 * 只有和说明明显重叠时才省掉那一句，省下的钱比"判不出来"的代价小得多。
 */
const DESC_MAX = 48;
const WHEN_MAX = 30;

export function skillDigest(disabled: string[] = [], compact = false): string {
  const list = scanSkills(disabled).filter((s) => s.enabled);
  if (!list.length) return '';
  if (compact && list.length > 8) return t('用 use_skill 按名称取正文，或按用途关键词查找。');
  const clip = (text: string, max: number): string => {
    const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  };
  return list
    .map((s) => {
      const raw = clip(t(s.description) || '', DESC_MAX);
      const whenRaw = t(s.whenToUse ?? '') || '';
      const when = clip(whenRaw, WHEN_MAX);
      // 说明本身已经把"什么时候用"说完了（同一句的前半段）就不再重复一遍
      const same = when && raw && raw.startsWith(when.replace(/…$/, '').slice(0, 10));
      // 「执行与 canvas-design 相关的任务时」这类套话等于没说，贴上去只是让这一行更看不懂
      const circular = !!whenRaw && looksCircular(whenRaw, s.name);
      const desc = raw || t('（没写说明）');
      const tail = when && !same && !circular ? t('〔何时用：{w}〕', { w: when }) : '';
      return `- ${s.name}：${desc}${tail ? ' ' + tail : ''}`;
    })
    .join('\n');
}

/** 取正文。支持完整路径名或短名命中，名字对不上时把现有的列出来，模型好自己纠正。 */
export function readSkill(name: string, disabled: string[] = []): string {
  const list = scanSkills(disabled).filter(s => s.enabled);
  const rawWant = String(name ?? '').trim();
  const want = rawWant.toLowerCase();

  if (!want) {
    const have = list.map((s) => s.name).join('、') || '（一个技能都没有）';
    return `没有这个技能：${t('（没给名字）')}\n现有的：${have}`;
  }

  let hit =
    list.find((s) => s.name.toLowerCase() === want) ??
    list.find((s) => s.dir.toLowerCase() === want) ??
    // 二级技能容错：允许通过短名匹配，如 comfyui-draw 匹配 design/comfyui-draw
    list.find((s) => s.name.split('/').pop()?.toLowerCase() === want) ??
    list.find((s) => s.dir.split('/').pop()?.toLowerCase() === want) ??
    list.find((s) => s.name.toLowerCase().endsWith('/' + want)) ??
    list.find((s) => s.dir.toLowerCase().endsWith('/' + want));

  if (!hit) {
    const terms = want.split(/\s+/).filter(Boolean);
    const matches = list.filter(s => {
      const text = [s.name, s.description, s.whenToUse].join(' ').toLowerCase();
      return terms.every(term => text.includes(term));
    });
    if (matches.length === 1) hit = matches[0];
    else if (matches.length > 1) return [t('请选择确切的技能名称再调用 use_skill。'),
      ...matches.slice(0, 12).map(s => s.name + ' — ' + s.description.replace(/\s+/g, ' ').slice(0, 80))].join('\n');
  }
  if (!hit) {
    const have = list.map((s) => s.name).join('、') || '（一个技能都没有）';
    return `没有这个技能：${rawWant}\n现有的：${have}`;
  }
  try {
    return fs.readFileSync(hit.file, 'utf8');
  } catch (e: any) {
    return `技能读不出来：${e?.message ?? e}`;
  }
}
