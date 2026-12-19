import type { TestServer } from "./serve.mjs";

export type DriveFaults = {
  rateLimit403?: number;
  rateLimit429?: number;
  storageFull?: number;
  expired?: number;
  forbidden?: number;
};

export type DriveTestServer = TestServer & {
  readonly apiUrl: string;
  readonly uploadUrl: string;
  readonly units: number;
  resetUnits(): void;
  driveFaults: DriveFaults;
  addDuplicate(name: string, bytes: Uint8Array, modifiedTime?: string): string;
  countByName(name: string): number;
  callsTo(part: string): number;
};

export function driveServer(options?: {
  port?: number;
  random?: () => number;
  token?: string;
  pageSize?: number;
}): Promise<DriveTestServer>;
