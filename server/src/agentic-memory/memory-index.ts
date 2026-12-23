/** The application owns extraction, authority and retention; an index owns none. */
export interface MemoryIndexItem {
  id: string;
  memory: string;
  metadata?: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
  score?: number;
}

export interface MemoryIndexQuery {
  filters?: Record<string, unknown>;
  topK?: number;
  offset?: number;
}

export interface MemoryIndex {
  readonly provider?: string;
  add(messages: Array<{ role: string; content: string }>, options: {
    userId: string; metadata?: Record<string, unknown>; infer?: boolean;
  }): Promise<{ results?: MemoryIndexItem[] }>;
  search(query: string, options?: MemoryIndexQuery): Promise<{ results?: MemoryIndexItem[] }>;
  getAll(options?: MemoryIndexQuery): Promise<{ results?: MemoryIndexItem[] }>;
  /** `actorId` 可选：传入时只删除归属于该 actor 的行（防御性隔离，未命中抛错/无变化） */
  delete(id: string, actorId?: string): Promise<unknown>;
  update(id: string, text: string, actorId?: string): Promise<unknown>;
  /** 可选：按 id 取单条（只读投影的 O(1) 归属校验/删除前读取原文用；传 actorId 时只返回归属该 actor 的行） */
  getById?(id: string, actorId?: string): Promise<MemoryIndexItem | null>;
}
