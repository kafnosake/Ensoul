import { PINYIN_CHARS, PINYIN_SEGS } from './pinyin-table';

/**
 * 中文名字的**拼音模糊搜索**：打全拼、打首字母、打一半，都能找到。
 *
 * ── 为什么要有这个 ──────────────────────────────────────────────────
 * 输入框里敲 `#` 挑面板、敲 `@` 挑部门/预设，名单上全是中文标题。原来的筛选是
 * 纯子串匹配 —— 人想找「组件栏样式修复」，得先打出「组件」两个字；只记得读音
 * （"zujian"）就一个字都筛不出来。而名字本来就该按**怎么念**找得到。
 *
 * ── 为什么自带一张表，不装拼音库 ────────────────────────────────────
 * 这个软件要能离线跑、且安装包不因为一个输入框弹层胖几百 KB。表本身是
 * GB2312 一级字库（3755 个常用字）—— 它在国标里就按拼音字母序排，同音字连续成段，
 * 于是「字 → 音节」只要一张字串 + 一串段起点（见 `pinyin-table.ts`，由
 * `scripts/gen-pinyin-table.py` 生成）。整表 3 KB 文本，查表是二分。
 *
 * 覆盖范围说清楚：**只覆盖常用字**。生僻字（二级字库，按部首排）不在表里，
 * 它们不会让搜索出错 —— 只是搜不到拼音，明文照常能匹配。
 */

/** 汉字 → 音节。首次用到才建（3755 条，一次二分建完，之后纯查表） */
let table: Map<string, string> | null = null;

function loadTable(): Map<string, string> {
  if (table) return table;
  const segs: { at: number; syl: string }[] = [];
  for (const part of PINYIN_SEGS.split(';')) {
    const comma = part.indexOf(',');
    if (comma <= 0) continue;
    const at = Number(part.slice(0, comma));
    if (!Number.isFinite(at)) continue;
    segs.push({ at, syl: part.slice(comma + 1) });
  }
  const out = new Map<string, string>();
  let si = 0;
  for (let i = 0; i < PINYIN_CHARS.length; i += 1) {
    // 段起点 ≤ i 的最后那一段就是第 i 个字的音节
    while (si + 1 < segs.length && segs[si + 1].at <= i) si += 1;
    const ch = PINYIN_CHARS[i];
    if (ch && segs[si]) out.set(ch, segs[si].syl);
  }
  table = out;
  return out;
}

/** 是不是汉字（表里只收 BMP 的 CJK 统一汉字，判断用它同一段范围就够） */
const CJK = /[\u3400-\u9fff]/;

/** 一个字的无声调拼音；不是汉字、或在表里没有（生僻字）→ 空串 */
export function syllableOf(ch: string): string {
  return loadTable().get(ch) ?? '';
}

/**
 * 一整串的两种拼音形态：
 *   · `full`     —— 逐字音节连起来（"新面板" → `xinmianban`）
 *   · `initials` —— 每字一个首字母（"新面板" → `xmb`）
 *
 * 非汉字字符（字母、数字、空格、标点）**进 full 原样参与**（小写）：这样
 * 搜索 `svgdaoru` 可以命中「SVG导入」。initials 只包含汉字音节的首字母。
 */
export function pinyinOf(text: string): { full: string; initials: string } {
  let full = '';
  let initials = '';
  for (const ch of String(text ?? '')) {
    if (CJK.test(ch)) {
      const syl = syllableOf(ch);
      if (syl) {
        full += syl;
        initials += syl[0];
      } else {
        // 生僻字：拼音这一路指望不上，别把它混进去制造假命中
        full += ch.toLowerCase();
        initials += ch;
      }
    } else {
      const low = ch.toLowerCase();
      if (/[a-z0-9]/.test(low)) full += low;
    }
  }
  return { full, initials };
}

/**
 * 匹配分数：**0 = 不匹配**，越大越像。用来排序，也用来判断"这一条算不算命中"。
 *
 * 打分顺序（也就是人自己筛名单时会用的那个顺序）：
 *   1. 开头就是这几个字（"新面" → 「新面板」）最好找；
 *   2. 明文出现在中间也算，稍次；
 *   3. 拼音首字母从头命中（`xmb`）；
 *   4. 全拼从头命中（`xinmian`）；
 *   5. 拼音首字母 / 全拼出现在中间。
 *
 * 查询里带汉字但不完全一致时（"新面ba" 这种混打）**不走拼音**：那条路要
 * 逐字对齐才不乱，而收益极小 —— 明文匹配已经覆盖了真实用法。
 */
export function matchScore(text: string, query: string): number {
  const src = String(text ?? '');
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return 1;
  if (!src) return 0;

  const low = src.toLowerCase();
  const at = low.indexOf(q);
  if (at >= 0) {
    // 开头命中 > 整串命中 > 中间命中
    return 1000 + (at === 0 ? 300 : 0) + (low.length === q.length ? 200 : 0);
  }

  // 拼音这一路只接受**纯字母**查询，且至少两个字母：单字母在中文里几乎没有区分力
  // （"a" 几乎出现在每个全拼里，"x" 是好几块面板的首字母），拿它筛只会满屏噪声。
  // 带数字/符号的查询也不是拼音 —— 那是"我要找这个字符串"。
  if (!/^[a-z]{2,}$/.test(q)) return 0;

  const { full, initials } = pinyinOf(src);
  if (initials && initials.startsWith(q)) return 900;
  if (full && full.startsWith(q)) return 880;
  if (initials && initials.includes(q)) return 700;
  if (full && full.includes(q)) return 600;
  return 0;
}

/**
 * 按分数排一遍（同分的保持原顺序 —— 面板名册本身就有"先开的在前"的意思）。
 *
 * 为什么不在调用方各排各的：`#` 那张表是「标题 > 种类」，`@` 那张是
 * 「名字 > 说明 > 归属」—— 权重不同，所以那张表各自算好分数再交给这里排。
 */
export function sortByScore<T>(items: T[], score: (it: T) => number): T[] {
  return items
    .map((it, i) => ({ it, i, s: score(it) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.it);
}
