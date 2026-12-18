import type { TestServer } from "./serve.mjs";

export function webdavServer(options?: {
  port?: number;
  random?: () => number;
  name?: string;
  password?: string;
}): Promise<TestServer & { denials: number; password: string; folders: Set<string> }>;
