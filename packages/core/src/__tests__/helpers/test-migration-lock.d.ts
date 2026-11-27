/** Run a test migration section under the shared PostgreSQL cluster advisory lock. */
export declare function withTestMigrationLock<T>(
  run: () => Promise<T>,
  connectionString?: string,
): Promise<T>;
