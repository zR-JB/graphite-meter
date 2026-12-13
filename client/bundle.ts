// The app's bundles, shared by the build and the screenshot pipeline: the workers first, so the app can name them.
import type { BunPlugin } from "bun";
import { basename, join, relative, sep } from "node:path";

const workerNames = ["clock", "lane", "session", "probe"] as const;
export type WorkerName = (typeof workerNames)[number];

export interface Facts {
  profile: "dev" | "prod";
  version: string | null;
  revision: string;
}

export async function bundles(
  outdir: string,
  { profile, version, revision }: Facts,
  plugins: BunPlugin[] = [],
) {
  const options = {
    outdir,
    minify: true,
    target: "browser",
    naming: "assets/[name]-[hash].[ext]",
    metafile: true,
  } as const;
  const asset = (path: string) => `/${relative(outdir, path).split(sep).join("/")}`;
  const workerDir = join(import.meta.dir, "src/engine/workers");
  const workerSources = workerNames.map((name) => join(workerDir, `${name}.ts`));
  const workers = await Bun.build({ ...options, entrypoints: workerSources });
  const urls: Record<string, string> = {};
  for (const output of workers.outputs)
    if (output.kind === "entry-point")
      urls[basename(output.path).replace(/-[^-]+\.js$/, "")] = asset(output.path);
  for (const name of workerNames) if (!urls[name]) throw new Error(`Missing worker ${name}`);
  const define = {
    WORKERS: JSON.stringify(urls),
    "BUILD.profile": JSON.stringify(profile),
    "BUILD.version": JSON.stringify(version),
    "BUILD.revision": JSON.stringify(revision),
    "BUILD.clientVersion": JSON.stringify(version ? `v${version}` : revision),
  };
  // Fonts keep their names under fonts/: the sign-in pages load two of them before the app exists.
  const app = await Bun.build({
    ...options,
    entrypoints: [join(import.meta.dir, "src/main.tsx")],
    define,
    external: ["/fonts/*"],
    plugins,
  });
  return { workers, app };
}
