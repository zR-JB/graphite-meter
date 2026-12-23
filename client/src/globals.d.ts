// Constants the build defines (build.ts).
declare const BUILD: {
  profile: "dev" | "prod";
  version: string | null;
  revision: string;
  clientVersion: string;
};
/** Chromium's WebSocket whose writes wait for the network. */
declare const WebSocketStream: new (
  url: string,
  options: { signal: AbortSignal },
) => {
  opened: Promise<{ writable: WritableStream<Uint8Array> }>;
  closed: Promise<{ closeCode: number; reason: string }>;
};
declare const WORKERS: Readonly<Record<import("../bundle").WorkerName, string>>;
declare module "*.css";
