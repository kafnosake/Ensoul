/**
 * 给每个 JSX 元素打上「它在源码哪一行」—— 构建时注入 `data-src`。
 *
 * ## 为什么非做不可
 *
 * 界面元素标记（ui/MarkerLayer.tsx）要回答的核心问题是「**我该去哪儿改**」。
 * 但从 DOM 上只能拿到类名和选择器 —— 模型还得自己 grep 类名、再在几十个同名类里
 * 认哪个是它。标记真正的价值不在「指出是哪个元素」，而在**直接给出文件:行号**。
 *
 * 生产包里本来没有这个信息：Babel 的 `_debugSource` 只在开发模式挂、且在组件 fiber
 * 上而不是 DOM 上。所以与其运行时反推，不如构建时写进属性：
 * `data-src="src/renderer/panel/PanelSurface.tsx:129"`。
 *
 * ## 为什么走 AST 而不是文本扫描
 *
 * 试过文本扫描（找 `<` + 小写标签名），立刻撞上 `a < b`、`arr[i<0]`、模板串里的
 * `<div>`、以及 JSX 表达式里的 `=>`。要覆盖这些情况，就等于把 JSX 语法再实现一遍。
 * Babel 本来就在链子上（@vitejs/plugin-react 在用），借它一趟最省事也最稳。
 *
 * ## 只注入「有意义的元素」
 *
 * 每个 `<div>` 都注入会让产物明显变大。判据与 marker.ts 的 meaningful() 对齐：
 * 有 className、或是可交互标签（button / input / textarea / a / select / label /
 * summary / img）、或有 role —— 那才是「作者给过名字的东西」。
 */

import path from 'node:path';
import type { Plugin } from 'vite';

/** 可交互的标签：它们哪怕没有 className 也是一个"东西" */
const INTERACTIVE = new Set([
  'button',
  'a',
  'input',
  'select',
  'textarea',
  'label',
  'summary',
  'img',
  'video',
  'canvas',
]);

/** 这些文件的元素不注入（它们本身就长在界面上，但改它们不会改变界面形状） */
const SKIP_FILES = [/\.css\.tsx?$/, /vite-plugin-/, /\.config\./];

export function jsxSourcePlugin(): Plugin {
  let root = process.cwd();
  let babel: typeof import('@babel/core') | null = null;

  return {
    name: 'ensoul-jsx-source',
    // 必须晚于 @vitejs/plugin-react 的 esbuild 转换：我们要的是原始 TSX，
    // 而 plugin-react 用 babel 处理 JSX 时会把标签结构改写（自动运行时要重排）。
    // enforce: 'pre' 让我们先拿到未处理的 TSX —— 只加属性、不动结构，两边不打架。
    enforce: 'pre',

    configResolved(cfg) {
      root = cfg.root;
    },

    transform(code, id) {
      if (!id.endsWith('.tsx') && !id.endsWith('.jsx')) return null;
      if (id.includes('node_modules')) return null;
      if (SKIP_FILES.some((re) => re.test(id))) return null;
      // 已经带了标记就不再进（热更新时同一文件会被反复经过）
      if (code.includes('data-src')) return null;

      if (!babel) {
        // 延迟到真正用的时候才 require：vite 配置求值阶段拿它太早
        babel = require('@babel/core');
      }

      const rel = path.relative(root, id).replace(/\\/g, '/');
      let touched = 0;

      const result = babel!.transformSync(code, {
        filename: id,
        // 只做语法解析与打印，不做任何语义转换 —— 后面 plugin-react 还要正常跑
        babelrc: false,
        configFile: false,
        parserOpts: {
          plugins: ['jsx', 'typescript', 'decorators-legacy', 'classProperties'],
        },
        plugins: [
          {
            visitor: {
              JSXOpeningElement(p: any) {
                const name = p.node.name;
                // 只认小写标签名：大写是组件，注入到组件上不会落到 DOM
                if (!name || name.type !== 'JSXIdentifier') return;
                const tag: string = name.name;
                if (!/^[a-z]/.test(tag)) return;

                const attrs: any[] = p.node.attributes ?? [];
                const has = (n: string) => attrs.some((a: any) => a.name?.name === n);
                if (has('data-src')) return;

                const meaningful = has('className') || has('role') || INTERACTIVE.has(tag);
                if (!meaningful) return;

                const line = p.node.loc?.start.line ?? 0;
                if (!line) return;

                attrs.push({
                  type: 'JSXAttribute',
                  name: { type: 'JSXIdentifier', name: 'data-src' },
                  value: { type: 'StringLiteral', value: `${rel}:${line}` },
                });
                touched += 1;
              },
            },
          },
        ],
        // 保留代码格式相关信息交给 vite 的 sourcemap
        sourceMaps: true,
        retainLines: false,
        compact: false,
      });

      if (!result || !result.code || !touched) return null;
      return { code: result.code, map: result.map as any };
    },
  };
}
