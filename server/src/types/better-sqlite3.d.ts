/**
 * better-sqlite3 的最小 ambient 类型声明。
 *
 * better-sqlite3 v12 自身不附带 .d.ts，且项目未引入 @types/better-sqlite3。
 * 此声明覆盖 tool-registry 分级存储（store.ts）实际用到的同步 API 表面，
 * 与官方 @types/better-sqlite3 形状保持兼容（安装后会自动合并）。
 */

declare module "better-sqlite3" {
  export type SqliteValue = null | number | string | Buffer;

  export interface StatementBinding {
    [key: string]: SqliteValue;
  }

  export interface RunResult {
    changes: number;
    lastInsertRowid: number | bigint;
  }

  export interface Statement<T = unknown> {
    run(...params: SqliteValue[]): RunResult;
    run(params: StatementBinding): RunResult;
    get<T2 = T>(...params: SqliteValue[]): T2 | undefined;
    get<T2 = T>(params: StatementBinding): T2 | undefined;
    all<T2 = T>(...params: SqliteValue[]): T2[];
    all<T2 = T>(params: StatementBinding): T2[];
    iterate<T2 = T>(...params: SqliteValue[]): Iterable<T2>;
    iterate<T2 = T>(params: StatementBinding): Iterable<T2>;
    pluck<T2 = T>(toggle?: boolean): this;
    expand<T2 = T>(toggle?: boolean): this;
    raw<T2 = T>(toggle?: boolean): this;
    bind(...params: SqliteValue[]): this;
    bind(params: StatementBinding): this;
  }

  /**
   * `db.transaction(fn)` 的返回值**同时是可调用函数和命名空间**：
   * `tx(...args)` 以 BEGIN 执行，`tx.exclusive(...args)` 以 BEGIN EXCLUSIVE 执行。
   * 三者都是"调用即执行"（见 lib/methods/transaction.js 的 wrapTransaction），
   * 不是返回新的 transaction 对象，因此泛型参数与返回值保持一致。
   */
  export interface Transaction<T, A extends unknown[] = []> {
    (...args: A): T;
    readonly database: Database;
    readonly deferred: Transaction<T, A>;
    readonly immediate: Transaction<T, A>;
    readonly exclusive: Transaction<T, A>;
  }

  export interface Database {
    prepare<Param = StatementBinding, Result = unknown>(
      sql: string,
    ): Statement<Result>;
    exec(sql: string): this;
    pragma(source: string, options?: { simple?: boolean }): unknown;
    close(): void;
    transaction<T, A extends unknown[] = []>(
      fn: (...args: A) => T,
    ): Transaction<T, A>;
  }

  export interface DatabaseOptions {
    readonly?: boolean;
    fileMustExist?: boolean;
    timeout?: number;
    verbose?: (message?: unknown) => void;
  }

  /** 构造器对象：`new Database(filename, options?)` 打开 / 创建一个 SQLite 文件。 */
  export interface DatabaseConstructor {
    new (filename: string, options?: DatabaseOptions): Database;
  }

  const Database: DatabaseConstructor;
  export default Database;
}
