// A server's transfer workers, kept across stages and runs, so a run after the first starts none; a sweep ends idle ones.
import { workerScript } from "../../lib/trusted";
import type { WorkerPool } from "../types";

export function createWorkerPool(): WorkerPool & {
  drain(): void;
  sweep(): void;
  close(): void;
} {
  const idle = new Map<string, Worker[]>();
  let reusable = new WeakSet<Worker>();
  let closed = false;
  let taken = false;
  const drain = () => {
    reusable = new WeakSet();
    for (const workers of idle.values()) for (const worker of workers) worker.terminate();
    idle.clear();
  };
  return {
    take(script) {
      if (closed) throw new Error("Server connection closed");
      taken = true;
      const worker =
        idle.get(script)?.pop() ?? new Worker(workerScript(script), { type: "module" });
      reusable.add(worker);
      return worker;
    },
    give(script, worker) {
      if (!reusable.delete(worker)) return worker.terminate();
      const workers = idle.get(script) ?? [];
      idle.set(script, workers);
      workers.push(worker);
    },
    drain,
    sweep() {
      if (!taken) drain();
      taken = false;
    },
    close() {
      closed = true;
      drain();
    },
  };
}
