// The flow of `search` and `read` in the CLI (SPEC "Background process"): ask the live process; otherwise answer
// in-process and start one for the next call. The process never makes a call fail. It costs no time when it is absent, and
// costs one extra in-process run (possibly spending allowance twice) when it took the request and failed to answer it.
import { askDaemon, type AskOptions, type DaemonTarget } from "./client.ts";

export interface AnswerPlan<T> {
  /** Why the process is not used (see `bypassReason`), or null. */
  bypass: string | null;
  target: DaemonTarget;
  ask: AskOptions<T>;
  inProcess(): Promise<T>;
  print(response: T): void;
  /** Starts a background process without waiting for it. */
  start(): void;
}

/** Prints the answer first and only then starts a process, so starting one never delays the caller. */
export async function answerWithDaemon<T>(plan: AnswerPlan<T>): Promise<void> {
  const fromDaemon = plan.bypass === null ? await askDaemon(plan.target, plan.ask) : null;
  plan.print(fromDaemon ?? (await plan.inProcess()));
  if (plan.bypass === null && fromDaemon === null) plan.start();
}
