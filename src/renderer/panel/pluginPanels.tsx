/// <reference types="vite/client" />
import * as React from 'react';
import { BUILTIN_KINDS, defaultLook, defaultSpec } from '../../shared/types';
import type { PanelFaceProps, PluginPanelInfo, PluginPanelDecl } from '../../shared/types';
import { api } from '../core/api';
import { workspaceNow } from '../core/useWorkspace';
import { lazyChunk } from '../core/lazy-chunk';
import { panelType, registerPanelType, unregisterPanelType, type PanelTypeDef } from './registry';

/**
 * 插件自带面板的**管理器**。
 *
 * 这一层存在的理由只有一个：**加一种插件面板，不用再回来改核心的 registry.tsx**。
 *
 * 分工是死的，就在这里：
 *
 *   plugins/<名>/index.js    声明"我有一种面板"——纯数据（要过 IPC，函数过不去）
 *   plugins/<名>/panel.tsx   这张脸——渲染层组件，下面 glob 在**构建时**收走
 *   plugins/<名>/panel.css   这点皮——同上，收走就随包走
 *
 * 核心只干装配：声明 + 脸 → 注册表里的一项；插件被停用/删掉就卸下来。
 *
 * ── 两条边界，写清楚免得后来的人白试 ──────────────────────────────────
 *
 * · **工作区插件（<工作区>/.ensoul/plugins）带不了脸。** glob 是构建期定下来的，
 *   一个运行期才出现的目录不可能被打进渲染包里。工作区插件照样能加工具、加提示、
 *   写自己的状态，只是不能自带界面 —— 要脸就放进软件自带的 plugins/。
 *
 * · **撞内置 kind 的声明一律忽略**（内置赢，见 BUILTIN_KINDS）：插件不该把"对话"
 *   变成别的东西。撞上已经装了脸的别的插件，同样先到先得。
 */

type Face = React.ComponentType<PanelFaceProps>;
type BodyProps = Parameters<PanelTypeDef['body']>[0];
const loaders = import.meta.glob<{ default: Face }>('/plugins/*/panel.tsx');
// 部分插件样式也用于窗口外壳，继续按原顺序加载。
import.meta.glob('/plugins/*/panel.css', { eager: true });

function createFace(load: () => Promise<{ default: Face }>) {
  let ready: Face | undefined;
  let pending: ReturnType<typeof load> | undefined;
  const preload = () => pending ??= load().then(mod => {
    ready = mod.default;
    return mod;
  }).catch(error => {
    pending = undefined;
    throw error;
  });
  const Lazy = lazyChunk(preload);
  function Component({ panel, setText, patchNote }: BodyProps) {
    const id = panel.id;
    const workspace = workspaceNow()?.workspace;
    // 许多插件用 fs 订阅读数。面板和工作区不变时，外壳重绘不应重启订阅。
    const fs = React.useMemo<PanelFaceProps['fs']>(() => ({
      read: rel => api.fs.read(rel, id),
      readJson: rel => api.fs.readJson(rel, id),
      write: (rel, text) => api.fs.write(rel, text, id),
      list: (rel, ...options) => api.fs.list(rel, id, ...options),
    }), [id, workspace]);
    const patch = React.useCallback<PanelFaceProps['patch']>(value => void api.panel.patch(id, value), [id]);
    // 截图窗会预载面板。普通窗口首次挂载后保持同一组件，刷新属性不会重置插件的本地状态。
    const [Mounted] = React.useState<Face>(() => ready ?? Lazy);
    return <React.Suspense fallback={<div className="body-blank" aria-busy="true" />}>
      <Mounted panel={panel} setText={setText} patch={patch} fs={fs} {...(patchNote && { patchNote })} />
    </React.Suspense>;
  }
  return { Component, preload };
}

const faces = new Map<string, ReturnType<typeof createFace>>();
function faceOf(name: string) {
  const load = loaders[`/plugins/${name}/panel.tsx`];
  if (!load) return;
  let face = faces.get(name);
  if (!face) faces.set(name, face = createFace(load));
  return face;
}

const installed = new Map<string, { name: string; signature: string; face: ReturnType<typeof createFace> }>();

/** 截图窗等目标面板的代码到齐，向用户显示的窗口则在面板内按需加载。 */
export function preloadPanelFace(kind: string) {
  return installed.get(kind)?.face.preload();
}

function makeDef(decl: PluginPanelDecl, Face: React.ComponentType<BodyProps>): PanelTypeDef {
  return {
    kind: decl.kind,
    label: decl.label,
    hint: decl.hint,
    keepAlive: decl.keepAlive === true,
    floatBare: decl.floatBare === true,
    create: () => ({
      kind: decl.kind,
      title: decl.title ?? decl.label,
      // 默认跟内置工具面板一致：不带会话栏（需要时用户点标签上的对话图标就开）
      look: { ...defaultLook(), showChat: false, ...decl.look },
      spec: { ...defaultSpec('chat'), body: decl.body ?? 'messages', text: decl.text ?? '' },
    }),
    body: props => <Face {...props} />,
  };
}

/**
 * 按插件清单装/卸面板类型。**幂等**：清单没变就什么都不做，返回这次动了几种。
 * 外壳挂载时、以及插件启停之后都可以放心调。
 */
export function installPluginPanels(plugins: PluginPanelInfo[]): number {
  const want = new Map<string, { decl: PluginPanelDecl; face: ReturnType<typeof createFace>; name: string }>();

  for (const info of plugins) {
    const decl = info.panel;
    if (!decl || !info.enabled) continue;
    const face = faceOf(info.name);
    if (!face) {
      console.warn(`[插件 ${info.name}] 声明了面板 ${decl.kind}，但 plugins/${info.name}/panel.tsx 没找到 —— 没有脸，装不上`);
      continue;
    }
    // 主 kind + 它认的旧名，一起装 —— 老存档里存的是旧 kind，改名了也得开得出来
    for (const kind of [decl.kind, ...(decl.aliases ?? [])]) {
      if ((BUILTIN_KINDS as readonly string[]).includes(kind) || want.has(kind) || (panelType(kind) && !installed.has(kind))) {
        console.warn(`[插件 ${info.name}] 面板类型 ${kind} 已被占用（内置或别的插件），这条声明忽略`);
        continue;
      }
      want.set(kind, { decl: { ...decl, kind }, face, name: info.name });
    }
  }

  let changed = 0;
  // 先卸：插件没了、被停用了，它那一种面板就该消失
  for (const kind of [...installed.keys()]) {
    if (want.has(kind)) continue;
    unregisterPanelType(kind);
    installed.delete(kind);
    changed++;
  }
  // 再装：同一插件同样的声明就不重装（免得每轮都 emit 一次、把界面刷一遍）
  for (const [kind, w] of want) {
    const print = JSON.stringify(w.decl) + '|' + kind;
    const current = installed.get(kind);
    if (current?.name === w.name && current.signature === print) continue;
    installed.set(kind, { name: w.name, signature: print, face: w.face });
    registerPanelType(makeDef(w.decl, w.face.Component));
    changed++;
  }
  return changed;
}

/** 外壳挂一次：拉插件清单 → 装配 */
export async function refreshPluginPanels(): Promise<number> {
  try {
    const navigation = globalThis.performance?.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
    let panels: PluginPanelInfo[] | undefined;
    try {
      panels = await api.ext.panels?.(navigation?.type === 'reload');
    } catch { /* 旧主进程还没有这条通道。 */ }
    return installPluginPanels(panels ?? (await api.ext.list()).plugins ?? []);
  } catch (e) {
    console.warn('插件面板装配失败：', e);
    return 0;
  }
}
