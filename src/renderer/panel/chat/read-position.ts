export interface ChatReadingPosition {
  key: string;
  delta: number;
  from: number;
}

// 本窗口的阅读位置，只记条目标识和布局坐标。
const positions = new Map<string, ChatReadingPosition>();
const LIMIT = 40;

export function readChatPosition(scope: string): ChatReadingPosition | null {
  return positions.get(scope) ?? null;
}

export function rememberChatPosition(scope: string, position: ChatReadingPosition | null): void {
  if (!scope) return;
  positions.delete(scope);
  if (!position) return;
  positions.set(scope, position);
  if (positions.size > LIMIT) {
    const oldest = positions.keys().next().value;
    if (oldest !== undefined) positions.delete(oldest);
  }
}
