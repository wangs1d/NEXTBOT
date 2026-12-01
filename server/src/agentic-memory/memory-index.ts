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
  delete(id: string): Promise<unknown>;
  update(id: string, text: string): Promise<unknown>;
}
