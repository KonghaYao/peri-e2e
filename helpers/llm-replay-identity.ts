export interface ReplayCallContext {
  owner: string;
  execution: string;
  call: string;
  attempt: number;
  purpose: string;
  parent?: { owner: string; execution: string; call: string; tool_call: string; slot?: string };
}

interface FollowEvidence {
  after: string;
  anchor: string;
  verify(body: any): boolean;
}

interface IdentityRun {
  snapshot(): { calls: Array<{ state: string; identity: Pick<ReplayCallContext, "owner" | "execution" | "purpose" | "call"> }> };
  bindIdentity(binding: { field: "owner" | "execution" | "call"; live: string; canonical: string; owner?: string; execution?: string; anchor: string }): void;
}

/**
 * 将已知根会话中显式输入及有真实投递证据的后继尝试分别命名。
 * 每个 owner 同时只有一个 armed 动作，旧 execution 的映射不会在取消后复用。
 */
export class ScenarioIdentity {
  private readonly owners = new Map<string, string>();
  private readonly ownerAnchors = new Map<string, string>();
  private readonly executions = new Map<string, string>();
  private readonly armed = new Map<string, { action: string; purpose: string; call: string }>();
  private readonly queued = new Map<string, Array<{ action: string; purpose: string; call: string }>>();
  private readonly active = new Map<string, string>();
  private readonly following = new Map<string, FollowEvidence & { action: string }>();
  private readonly checking = new Map<string, FollowEvidence & { action: string }>();
  private readonly anchors = new Map<string, string>();
  readonly seen: ReplayCallContext[] = [];

  constructor(owners: ReadonlyArray<{ live: string; canonical: string }>) {
    for (const owner of owners) {
      this.registerOwner(owner.live, owner.canonical);
    }
  }

  registerOwner(live: string, canonical: string, anchor = "ACP session/new result"): void {
    if (!live || !canonical || !anchor || this.owners.has(live) || [...this.owners.values()].includes(canonical)) throw new Error("duplicate or invalid scenario owner");
    this.owners.set(live, canonical);
    this.ownerAnchors.set(live, anchor);
  }

  ownerBindings(): Array<{ live: string; canonical: string; anchor: string }> {
    return [...this.owners].map(([live, canonical]) => ({ live, canonical, anchor: this.ownerAnchors.get(live)! }));
  }

  register(live: string, canonical: string, anchor: string): void { this.registerOwner(live, canonical, anchor); }

  arm(owner: string, action: string, options: { purpose?: string; call?: string } = {}): void {
    if (!this.owners.has(owner) || this.armed.has(owner) || this.active.has(owner)) throw new Error(`owner cannot arm action: ${owner}`);
    this.armed.set(owner, { action, purpose: options.purpose ?? "reason", call: options.call ?? "reason:1" });
  }

  /** Only for explicitly submitted FIFO user inputs on one known owner, never global arrival order. */
  queue(owner: string, action: string, options: { purpose?: string; call?: string } = {}): void {
    if (!this.owners.has(owner) || (!this.active.has(owner) && !this.armed.has(owner))) throw new Error(`queue requires an existing owner action: ${owner}`);
    if (this.following.has(owner) || this.checking.has(this.owners.get(owner)!)) throw new Error("queued input would compete with a task delivery");
    const queue = this.queued.get(owner) ?? [];
    queue.push({ action, purpose: options.purpose ?? "reason", call: options.call ?? "reason:1" });
    this.queued.set(owner, queue);
  }

  /** Arm one new attempt on an existing owner before releasing a specific task/event gate. */
  follow(owner: string, action: string, evidence: FollowEvidence): void {
    const canonical = this.owners.get(owner);
    if (!canonical || !action || !evidence.after || !evidence.anchor || typeof evidence.verify !== "function" ||
        this.active.get(owner) !== evidence.after || this.queued.get(owner)?.length || this.armed.has(owner) ||
        this.following.has(owner) || this.checking.has(canonical) ||
        this.anchors.has(JSON.stringify([owner, action]))) {
      throw new Error(`cannot arm task delivery ${action} after ${evidence.after} on ${owner}`);
    }
    this.following.set(owner, { ...evidence, action });
  }

  /** The proxy resolves headers before reading the body. Verify evidence before matching or recording it. */
  verifyRequest({ context, request }: { context: ReplayCallContext; request: { body: Buffer } }): void {
    const follow = this.checking.get(context.owner);
    if (!follow) return;
    if (context.execution !== follow.action || context.call !== "reason:1" || context.attempt !== 1 ||
        follow.verify(JSON.parse(request.body.toString("utf8"))) !== true) {
      throw new Error(`missing task delivery evidence for ${context.owner}/${follow.action}: ${follow.anchor}`);
    }
    this.checking.delete(context.owner);
  }

  finish(owner: string): void {
    if (this.following.has(owner) || this.checking.has(this.owners.get(owner)!)) throw new Error(`missing task delivery: ${owner}`);
    if (this.armed.has(owner)) throw new Error(`action finished without a model request: ${owner}`);
    if (this.queued.get(owner)?.length) throw new Error(`queued actions finished without model requests: ${owner}`);
    if (!this.active.delete(owner)) throw new Error(`no active action: ${owner}`);
  }

  resolve = async (context: ReplayCallContext, run: IdentityRun): Promise<void> => {
    const owner = this.owners.get(context.owner);
    if (!owner) throw new Error(`unknown root owner in this scenario: ${context.owner}`);
    run.bindIdentity({ field: "owner", live: context.owner, canonical: owner, anchor: this.ownerAnchors.get(context.owner)! });
    const key = JSON.stringify([context.owner, context.execution]);
    let execution = this.executions.get(key);
    const follow = this.following.get(context.owner);
    if (this.checking.has(owner)) throw new Error(`competing request before task delivery verification: ${owner}`);
    if (follow) {
      const calls = run.snapshot().calls.filter(call => call.identity.owner === owner);
      const previous = calls.filter(call => call.identity.execution === follow.after && call.identity.purpose === "reason");
      if (execution || context.parent || context.purpose !== "reason" || context.call !== "reason:1" ||
          context.attempt !== 1 || previous.at(-1)?.state !== "complete" ||
          calls.some(call => ["reserved", "streaming"].includes(call.state))) {
        throw new Error(`invalid or competing task attempt for ${owner}/${follow.action}`);
      }
      execution = follow.action;
      this.executions.set(key, execution);
      this.anchors.set(JSON.stringify([context.owner, execution]), `delivery after ${follow.after}: ${follow.anchor}`);
      this.following.delete(context.owner);
      this.checking.set(owner, follow);
      this.active.set(context.owner, execution);
    } else if (!execution) {
      const armed = this.armed.get(context.owner) ?? this.queued.get(context.owner)?.[0];
      if (!armed || context.purpose !== armed.purpose || context.call !== armed.call) {
        throw new Error(`unbound execution without unique armed root action: ${JSON.stringify(context)}`);
      }
      execution = armed.action;
      this.executions.set(key, execution);
      if (!this.armed.delete(context.owner)) this.queued.get(context.owner)!.shift();
      this.active.set(context.owner, execution);
      this.anchors.set(JSON.stringify([context.owner, execution]), `explicit user input ${execution}`);
    } else if (this.active.get(context.owner) !== execution) {
      throw new Error(`stale execution on ${owner}/${execution}`);
    }
    run.bindIdentity({ field: "execution", owner, live: context.execution, canonical: execution,
      anchor: this.anchors.get(JSON.stringify([context.owner, execution]))! });
    this.seen.push(structuredClone(context));
  };
}
