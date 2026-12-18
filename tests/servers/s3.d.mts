import type { TestServer } from "./serve.mjs";

export function s3Server(options?: {
  port?: number;
  random?: () => number;
  bucket?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  pageSize?: number;
}): Promise<TestServer>;
