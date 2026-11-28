import * as path from 'path';
import { requireWorkspaceDirectory } from './fsapi';
import type { MigrationReport } from './storage';

interface MigrationSteps {
  migrateLegacy(root: string): void;
  prepare(root: string): void;
  migrate(root: string): Promise<Pick<MigrationReport, 'errors' | 'reportFile'>>;
}

/** 插件的存储声明和当前工作区由整个主进程共享。切换和启动扫描必须互斥。 */
export class WorkspaceMigration {
  private active = false;

  constructor(private readonly steps: MigrationSteps) {}

  private begin() {
    if (this.active) throw new Error('工作区正在迁移，请稍后再试');
    this.active = true;
  }

  private async migrate(root: string) {
    this.steps.migrateLegacy(root);
    this.steps.prepare(root);
    const report = await this.steps.migrate(root);
    if (report.errors.length) {
      const detail = report.errors.map(item => `${item.source}: ${item.error}`).join('; ');
      throw new Error(`应用数据迁移失败：${detail}`);
    }
    return report;
  }

  async open(
    root: string,
    previous: string,
    busy: () => number,
    activate: (root: string) => string,
    afterActivate?: (root: string) => void,
  ) {
    const ensureIdle = () => {
      if (busy()) throw new Error('请先结束当前任务，再切换工作区');
    };
    this.begin();
    try {
      const selected = requireWorkspaceDirectory(root);
      if (previous && path.relative(previous, selected) === '') return previous;
      ensureIdle();

      let activeRoot: string;
      try {
        await this.migrate(selected);
        ensureIdle();
        // 提交根目录时再检查一次，避免把迁移期间移走的目录设为当前项目。
        activeRoot = activate(selected);
      } catch (error) {
        this.steps.prepare(previous);
        throw error;
      }
      afterActivate?.(activeRoot);
      return activeRoot;
    } finally {
      this.active = false;
    }
  }

  async start(current: string, recent: string[], exists: (root: string) => boolean) {
    this.begin();
    try {
      for (const root of new Set([current, ...recent])) {
        if (!exists(root)) continue;
        try {
          const report = await this.migrate(root);
          console.log(`[数据迁移] ${root}: ${report.reportFile}`);
        } catch (error) {
          if (path.resolve(root) === path.resolve(current)) throw error;
          console.warn('[数据迁移] 最近工作区未完成迁移：', root, error);
        }
      }
    } finally {
      try { this.steps.prepare(current); }
      finally { this.active = false; }
    }
  }
}
