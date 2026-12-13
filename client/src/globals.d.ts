// Constants the build defines (build.ts).
declare const BUILD: {
  profile: "dev" | "prod";
  version: string | null;
  revision: string;
  clientVersion: string;
};
declare const WORKERS: Readonly<Record<import("../bundle").WorkerName, string>>;
declare module "*.css";
