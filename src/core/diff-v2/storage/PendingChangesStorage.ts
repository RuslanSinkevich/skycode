import { EventEmitter } from 'node:events';
import type { DiffStateStorage } from './DiffStore';

type PendingChangesContext = { readonly workspaceState: DiffStateStorage };
import * as path from 'path';
import { Logger } from "@/shared/services/Logger"

/**
 * Структура сохранённого pending change
 */
export interface StoredPendingChange {
  id: string;
  fsPath: string;
  lineNumber: number;
  removedLines: string[];
  addedLines: string[];
  timestamp: number;
  checkpointId?: string;
  /**
   * [SKYCODE] Задача, чей агент сделал это изменение. Нужна барy внизу чата: без неё он
   * показывал все правки workspace сразу, поэтому в новой вкладке висели файлы от прошлой.
   * Записи без taskId (старые, либо сделанные когда активной задачи не было) видны всегда —
   * иначе их было бы нечем принять.
   */
  taskId?: string;
}

/**
 * Статистика изменений для файла
 */
export interface FileChangeStats {
  fsPath: string;
  fileName: string;
  addedCount: number;
  removedCount: number;
  changesCount: number;
}

const STORAGE_KEY = 'skycode.pendingChanges.ui'; // Different key from StateStorage to avoid conflicts

/**
 * Хранилище pending changes в workspaceState
 * Обеспечивает persistence между сессиями VS Code, привязанное к конкретному workspace
 */
export class PendingChangesStorage {
  private static _instance: PendingChangesStorage | null = null;
  private _context: PendingChangesContext | null = null;
  private readonly changes = new EventEmitter();

  readonly onDidChange = (listener: () => unknown): { dispose(): void } => {
    const wrapped = () => {
      try {
        void Promise.resolve(listener()).catch((error) => Logger.error('[PendingChangesStorage] Listener failed:', error));
      } catch (error) {
        Logger.error('[PendingChangesStorage] Listener failed:', error);
      }
    };
    this.changes.on('change', wrapped);
    return { dispose: () => { this.changes.off('change', wrapped); } };
  };

  // In-memory cache + coalesced persist (same pattern as DiffStore)
  private _cache: StoredPendingChange[] | null = null;
  private _dirty = false;
  private _persistScheduled = false;
  private _changeScheduled = false;

  private constructor() {}

  private schedulePersist(): void {
    if (this._persistScheduled) { return; }
    this._persistScheduled = true;
    queueMicrotask(() => {
      this._persistScheduled = false;
      if (this._dirty && this._context) {
        this._context.workspaceState.update(STORAGE_KEY, this._cache ?? []);
        this._dirty = false;
      }
    });
  }

  private scheduleChangeEvent(): void {
    if (this._changeScheduled) { return; }
    this._changeScheduled = true;
    queueMicrotask(() => {
      this._changeScheduled = false;
      this.changes.emit('change');
    });
  }

  static getInstance(): PendingChangesStorage {
    if (!PendingChangesStorage._instance) {
      PendingChangesStorage._instance = new PendingChangesStorage();
    }
    return PendingChangesStorage._instance;
  }

  /**
   * Инициализация с контекстом расширения
   */
  initialize(context: PendingChangesContext): void {
    this._context = context;
    Logger.log('[PendingChangesStorage] Initialized (workspace-scoped)');
  }

  private ensureInitialized(): void {
    if (!this._context) {
      throw new Error('[PendingChangesStorage] Not initialized. Call initialize() first.');
    }
  }

  /**
   * Получить все сохранённые pending changes (для текущего workspace)
   */
  getAll(): StoredPendingChange[] {
    this.ensureInitialized();
    if (!this._cache) {
      const data = this._context!.workspaceState.get<StoredPendingChange[]>(STORAGE_KEY, []);
      if (!Array.isArray(data)) {
        Logger.warn('[PendingChangesStorage] Invalid data in storage, resetting to empty array');
        this._cache = [];
        this._dirty = true;
        this.schedulePersist();
      } else {
        this._cache = data;
      }
    }
    return this._cache;
  }

  /**
   * Получить pending changes для конкретного файла
   */
  getByFile(fsPath: string): StoredPendingChange[] {
    const all = this.getAll();
    const normalizedPath = fsPath.toLowerCase();
    return all.filter(c => c.fsPath.toLowerCase() === normalizedPath);
  }

  /**
   * Получить pending change по ID
   */
  getById(id: string): StoredPendingChange | undefined {
    return this.getAll().find(c => c.id === id);
  }

  /**
   * Получить pending changes для конкретного checkpoint
   */
  getByCheckpointId(checkpointId: string): StoredPendingChange[] {
    const all = this.getAll();
    return all.filter(c => c.checkpointId === checkpointId);
  }

  /**
   * Добавить новый pending change
   */
  async add(change: StoredPendingChange): Promise<void> {
    this.ensureInitialized();
    const all = this.getAll();

    const idx = all.findIndex(c => c.id === change.id);
    if (idx !== -1) {
      all[idx] = change;
    } else {
      all.push(change);
    }

    this._dirty = true;
    this.schedulePersist();
    this.scheduleChangeEvent();
  }

  /**
   * Удалить pending change по ID
   */
  async remove(id: string): Promise<void> {
    this.ensureInitialized();
    const all = this.getAll();
    const idx = all.findIndex(c => c.id === id);

    if (idx !== -1) {
      all.splice(idx, 1);
      this._dirty = true;
      this.schedulePersist();
      this.scheduleChangeEvent();
    }
  }

  /**
   * Удалить все pending changes для файла
   */
  async removeByFile(fsPath: string): Promise<void> {
    this.ensureInitialized();
    const all = this.getAll();
    const normalizedPath = fsPath.toLowerCase();
    const before = all.length;
    // Filter in-place by rebuilding the cache array
    const filtered = all.filter(c => c.fsPath.toLowerCase() !== normalizedPath);

    if (filtered.length !== before) {
      this._cache = filtered;
      this._dirty = true;
      this.schedulePersist();
      this.scheduleChangeEvent();
    }
  }

  /**
   * Очистить все pending changes
   */
  async clear(): Promise<void> {
    this.ensureInitialized();
    this._cache = [];
    await this._context!.workspaceState.update(STORAGE_KEY, []);
    this.changes.emit('change');
  }

  /**
   * Обновить позицию (lineNumber) для pending change
   */
  updatePosition(id: string, newLineNumber: number): void {
    this.ensureInitialized();
    const all = this.getAll();
    const index = all.findIndex(c => c.id === id);

    if (index !== -1) {
      all[index].lineNumber = newLineNumber;
      this._dirty = true;
      this.schedulePersist();
    }
  }

  /**
   * [SKYCODE] Относится ли запись к указанной задаче.
   *
   * `taskId === undefined` у аргумента означает «нет активной задачи» — тогда видны только
   * записи без привязки. Записи без привязки видны при любой активной задаче: иначе старые
   * (сделанные до появления этого поля) остались бы навсегда невидимыми в баре.
   */
  private belongsToTask(change: StoredPendingChange, taskId?: string): boolean {
    if (change.taskId === undefined) {
      return true;
    }
    return change.taskId === taskId;
  }

  /**
   * Получить статистику по файлам. С `taskId` — только изменения этой задачи.
   */
  getFileStats(taskId?: string): FileChangeStats[] {
    const all = this.getAll().filter((c) => this.belongsToTask(c, taskId));
    const statsMap = new Map<string, FileChangeStats>();

    for (const change of all) {
      const key = change.fsPath.toLowerCase();
      let stats = statsMap.get(key);

      if (!stats) {
        stats = {
          fsPath: change.fsPath,
          fileName: path.basename(change.fsPath),
          addedCount: 0,
          removedCount: 0,
          changesCount: 0
        };
        statsMap.set(key, stats);
      }

      stats.addedCount += change.addedLines.length;
      stats.removedCount += change.removedLines.length;
      stats.changesCount += 1;
    }

    return Array.from(statsMap.values()).sort((a, b) =>
      a.fileName.localeCompare(b.fileName)
    );
  }

  /**
   * Получить общую статистику. С `taskId` — только по изменениям этой задачи.
   */
  getTotalStats(taskId?: string): { files: number; added: number; removed: number } {
    const fileStats = this.getFileStats(taskId);
    return {
      files: fileStats.length,
      added: fileStats.reduce((sum, f) => sum + f.addedCount, 0),
      removed: fileStats.reduce((sum, f) => sum + f.removedCount, 0)
    };
  }

  /**
   * Получить список уникальных файлов с pending changes
   */
  getFilesWithChanges(taskId?: string): string[] {
    const all = this.getAll().filter((c) => this.belongsToTask(c, taskId));
    const files = new Set<string>();
    for (const change of all) {
      files.add(change.fsPath);
    }
    return Array.from(files);
  }
}

// Export singleton getter
export function getPendingChangesStorage(): PendingChangesStorage {
  return PendingChangesStorage.getInstance();
}
