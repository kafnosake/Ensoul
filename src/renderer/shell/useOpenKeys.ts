import { useState } from 'react';

/**
 * 一列可展开的行共用的一套状态：**开几条显示几条**，互不顶掉。
 * 以前是「一次只展开一个」，结果想对照两条说明就得来回点。
 */
export function useOpenKeys() {
  const [keys, setKeys] = useState<string[]>([]);
  return {
    has: (k: string) => keys.includes(k),
    toggle: (k: string) => setKeys((ks) => (ks.includes(k) ? ks.filter((x) => x !== k) : [...ks, k])),
    drop: (k: string) => setKeys((ks) => ks.filter((x) => x !== k)),
    /** 删掉第 i 条之后，比它大的下标整体上移一位 */
    shiftAfterDrop: (i: number) =>
      setKeys((ks) => ks.filter((k) => Number(k) !== i).map((k) => (Number(k) > i ? String(Number(k) - 1) : k))),
  };
}
