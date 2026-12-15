import { randomBytes } from "node:crypto";
import { AppError } from "../errors.js";

/**
 * Long-running DSM background tasks (copy/move/delete/search) started by a
 * user. DSM task ids are never handed to the browser: the browser gets an
 * opaque id that only resolves for the app session that started the task, so
 * one user can't poll or cancel another's task. Status calls still go to DSM
 * with the owner's own session. In memory only; a restart forgets tasks
 * (DSM keeps running them).
 */
export type TaskKind = "copy" | "move" | "delete" | "search" | "dirsize" | "bigfiles";

export interface Task {
  id: string;
  owner: string;
  username: string;
  kind: TaskKind;
  dsmTaskId: string;
  createdAt: number;
  label: string;
  /** Delete tasks: what is being deleted, to drop folder locks once done. */
  paths?: string[];
  /** Searches inside an encrypted folder: answered from its index, no DSM task. */
  results?: { name: string; path: string; isDir: boolean; size?: number; modifiedAt?: number }[];
}

const MAX_PER_SESSION = 20;
const MAX_AGE_MS = 6 * 3_600_000;

export class TaskRegistry {
  private readonly tasks = new Map<string, Task>();
  constructor(private readonly now: () => number = Date.now) {}

  add(t: Omit<Task, "id" | "createdAt">): Task {
    const mine = [...this.tasks.values()].filter((x) => x.owner === t.owner);
    if (mine.length >= MAX_PER_SESSION) {
      // Forget the oldest; DSM keeps running it, we just stop tracking.
      this.tasks.delete(mine.sort((a, b) => a.createdAt - b.createdAt)[0]!.id);
    }
    const task: Task = { ...t, id: randomBytes(16).toString("base64url"), createdAt: this.now() };
    this.tasks.set(task.id, task);
    return task;
  }

  get(id: string, owner: string, kinds?: TaskKind[]): Task {
    const t = this.tasks.get(id);
    if (!t || t.owner !== owner || (kinds && !kinds.includes(t.kind))) {
      throw new AppError("NOT_FOUND", "That task doesn't exist or has finished.");
    }
    return t;
  }

  remove(id: string): void {
    this.tasks.delete(id);
  }

  dropOwner(owner: string): void {
    for (const [id, t] of this.tasks) if (t.owner === owner) this.tasks.delete(id);
  }

  sweep(): void {
    const cutoff = this.now() - MAX_AGE_MS;
    for (const [id, t] of this.tasks) if (t.createdAt < cutoff) this.tasks.delete(id);
  }
}
