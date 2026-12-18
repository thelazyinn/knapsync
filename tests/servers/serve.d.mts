export type TestServer = {
  url: string;
  files: Map<string, { bytes: Uint8Array; etag: string }>;
  faults: { refused?: number; old?: number; cut?: number; silent?: number };
  requests: { method: string; url: string; body: Uint8Array }[];
  close(): Promise<void>;
};
