import { randomUUID } from "node:crypto";
import type { ResolvedOptions } from "./options.js";

export type TaskStatus = "running" | "completed" | "failed" | "cancelled";

export interface SessionModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface OrchestratorSessionInfo {
  id: string;
  model?: SessionModelRef;
  location: { directory: string };
  outcome?: "succeeded" | "failed" | "interrupted";
}

export interface OrchestratorEvent {
  type: string;
  data?: {
    sessionID?: string;
    error?: { message?: string };
    reason?: string;
  };
}

export interface OrchestratorContext {
  agent: {
    list(): Promise<{ data: ReadonlyArray<{ id: string }> }>;
  };
  session: {
    create(input: {
      title?: string | null;
      agent?: string | null;
      model?: SessionModelRef | null;
      location?: { directory: string } | null;
      permissions?: ReadonlyArray<{
        action: string;
        resource: string;
        effect: "allow" | "deny" | "ask";
      }> | null;
    }): Promise<OrchestratorSessionInfo>;
    get(input: { sessionID: string }): Promise<OrchestratorSessionInfo>;
    prompt(input: {
      sessionID: string;
      text: string;
      delivery?: "steer" | "queue";
    }): Promise<unknown>;
    context(input: { sessionID: string }): Promise<ReadonlyArray<unknown>>;
    interrupt(input: { sessionID: string }): Promise<unknown>;
    remove(input: { sessionID: string }): Promise<void>;
  };
  event?: {
    subscribe(options: {
      types?: ReadonlyArray<string>;
      signal?: AbortSignal;
    }): AsyncIterable<OrchestratorEvent>;
  };
}

export interface OrchestratorHost {
  pushSpeech(text: string, tag?: string): void;
  stopSpeech(): void;
  debug(text: string): void;
}

export interface OrchestratorActionSpawn {
  type: "spawn";
  agent?: "plan" | "build";
  title: string;
  prompt: string;
}

export interface OrchestratorActionCancel {
  type: "cancel";
  task_id: string;
}

export interface OrchestratorActionEdit {
  type: "edit";
  task_id: string;
  instruction: string;
  title?: string;
}

export interface OrchestratorActionAnswer {
  type: "answer";
  task_id: string;
  answer: string;
}

export type OrchestratorAction =
  | OrchestratorActionSpawn
  | OrchestratorActionCancel
  | OrchestratorActionEdit
  | OrchestratorActionAnswer;

export interface OrchestratorReply {
  reply: string;
  actions: OrchestratorAction[];
}

export interface OrchestratorHistoryTurn {
  role: "user" | "assistant";
  text: string;
}

export interface OrchestratorTask {
  id: string;
  title: string;
  prompt: string;
  agent: string;
  sessionID: string;
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
  result?: string;
  error?: string;
  directory: string;
  model?: SessionModelRef;
  finalizing?: boolean;
}

interface PendingTurn {
  settling: boolean;
  resolve: (text: string) => void;
  reject: (error: unknown) => void;
}

interface UserTurn {
  abort: AbortController;
  ephemeralSessionID?: string;
}

interface SummaryTurn {
  abort: AbortController;
  ephemeralSessionID?: string;
  taskID: string;
}

export interface AskResult {
  ok: boolean;
  error?: string;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function clip(value: string | undefined, max: number): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function buildOrchestratorPrompt(input: {
  userText: string;
  history: OrchestratorHistoryTurn[];
  tasks: OrchestratorTask[];
}): string {
  const board = input.tasks
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 8)
    .map((task) => ({
      id: task.id,
      title: clip(task.title, 100),
      agent: task.agent,
      status: task.status,
      result: clip(task.result, 500),
      error: clip(task.error, 300),
    }));

  const history = input.history
    .slice(-10)
    .map((turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${clip(turn.text, 400)}`)
    .join("\n");

  return [
    "BACKGROUND TASKS:",
    JSON.stringify(board, null, 2),
    "",
    "RECENT CONVERSATION:",
    history || "(none)",
    "",
    `USER: ${input.userText.trim()}`,
  ].join("\n");
}

function parseJsonObject(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("No JSON object found.");
  }
  return JSON.parse(trimmed.slice(start, end + 1));
}

export function parseOrchestratorReply(text: string): OrchestratorReply {
  let parsed: unknown;
  try {
    parsed = parseJsonObject(text);
  } catch (error) {
    const plain = clip(
      text
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/[{}]/g, " ")
        .replace(/\s+/g, " "),
      2000,
    );
    if (plain && !/^[[\]":,\s]+$/.test(plain)) {
      return { reply: plain, actions: [] };
    }
    throw new Error(
      error instanceof Error && error.message === "No JSON object found."
        ? "The orchestrator returned an invalid response."
        : messageOf(error),
    );
  }

  const record = (parsed ?? {}) as { reply?: unknown; actions?: unknown };
  const reply = typeof record.reply === "string" ? clip(record.reply, 2000) : "";
  const actions: OrchestratorAction[] = [];

  if (Array.isArray(record.actions)) {
    for (const raw of record.actions) {
      if (!raw || typeof raw !== "object") continue;
      const action = raw as Record<string, unknown>;
      const type = typeof action.type === "string" ? action.type.toLowerCase() : "";
      const taskID =
        typeof action.task_id === "string"
          ? action.task_id.trim()
          : typeof action.taskId === "string"
            ? action.taskId.trim()
            : "";

      if (type === "spawn") {
        const prompt = typeof action.prompt === "string" ? action.prompt.trim().slice(0, 8000) : "";
        if (!prompt) continue;
        actions.push({
          type: "spawn",
          agent: action.agent === "plan" ? "plan" : "build",
          title: clip(typeof action.title === "string" ? action.title : undefined, 100) || "Background task",
          prompt,
        });
      } else if (type === "cancel" || type === "revoke") {
        if (taskID) actions.push({ type: "cancel", task_id: taskID });
      } else if (type === "edit") {
        const instructionRaw =
          typeof action.instruction === "string"
            ? action.instruction
            : typeof action.prompt === "string"
              ? action.prompt
              : typeof action.text === "string"
                ? action.text
                : "";
        const instruction = instructionRaw.trim().slice(0, 4000);
        if (!taskID || !instruction) continue;
        const title = typeof action.title === "string" ? clip(action.title, 100) : undefined;
        actions.push({ type: "edit", task_id: taskID, instruction, ...(title ? { title } : {}) });
      } else if (type === "answer") {
        const answer = typeof action.answer === "string" ? action.answer.trim().slice(0, 4000) : "";
        if (taskID && answer) actions.push({ type: "answer", task_id: taskID, answer });
      }
    }
  }

  if (!reply && actions.length === 0) {
    throw new Error("The orchestrator returned no reply.");
  }

  return { reply: reply || "Okay.", actions };
}

function lastAssistantText(messages: ReadonlyArray<unknown>): string {
  const list = messages as ReadonlyArray<{
    type?: string;
    content?: ReadonlyArray<{ type?: string; text?: string }>;
  }>;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index];
    if (!message || message.type !== "assistant") continue;
    const text = (message.content ?? [])
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text?.trim() ?? "")
      .filter(Boolean)
      .join("\n")
      .trim();
    if (text) return text;
  }
  return "";
}

function subagentPrompt(prompt: string): string {
  return [
    "You are a background subagent working for the voice orchestrator.",
    "Complete this task autonomously. Do not spawn subagents; do the work yourself.",
    "If you need input, state one concise question in your final message; otherwise explain any blocker in your final message.",
    "",
    `Task: ${prompt}`,
  ].join("\n");
}

export class OrchestratorController {
  private options: ResolvedOptions;
  private readonly host: OrchestratorHost;
  private ctx?: OrchestratorContext;
  private readonly tasks = new Map<string, OrchestratorTask>();
  private readonly taskBySession = new Map<string, string>();
  private readonly history: OrchestratorHistoryTurn[] = [];
  private readonly pendingTurns = new Map<string, PendingTurn>();
  private readonly summaryQueue: string[] = [];
  private userTurn?: UserTurn;
  private summaryTurn?: SummaryTurn;
  private summaryRunning = false;
  private turnCounter = 0;
  private agentReady: boolean | undefined;
  private agentCheckedAt = 0;
  private eventsStarted = false;
  private eventAbort?: AbortController;
  private disposed = false;

  constructor(options: ResolvedOptions, host: OrchestratorHost) {
    this.options = options;
    this.host = host;
  }

  setOptions(options: ResolvedOptions): void {
    this.options = options;
  }

  async attach(ctx: OrchestratorContext): Promise<void> {
    this.ctx = ctx;
    await this.refreshAgent();
    this.startEvents(ctx);
  }

  detach(): void {
    this.eventAbort?.abort();
    this.eventAbort = undefined;
    this.eventsStarted = false;
  }

  private startEvents(ctx: OrchestratorContext): void {
    if (this.eventsStarted || !ctx.event) return;
    this.eventsStarted = true;
    const controller = new AbortController();
    this.eventAbort = controller;
    const signal = controller.signal;
    void (async () => {
      try {
        for await (const event of ctx.event!.subscribe({
          types: ["session.idle", "session.execution.failed", "session.execution.interrupted"],
          signal,
        })) {
          const sessionID = event.data?.sessionID;
          if (!sessionID) continue;
          if (event.type === "session.idle") {
            void this.handleSessionFinished(sessionID);
          } else if (event.type === "session.execution.failed") {
            void this.handleSessionFailed(sessionID, event.data?.error?.message ?? "The task failed.");
          } else if (event.type === "session.execution.interrupted") {
            void this.handleSessionInterrupted(sessionID);
          }
        }
      } catch (error) {
        if (!signal.aborted) this.host.debug(`orchestrator event stream stopped: ${messageOf(error)}`);
      }
    })();
  }

  private async refreshAgent(): Promise<boolean> {
    if (!this.options.orchestrator) {
      this.agentCheckedAt = Date.now();
      this.agentReady = false;
      return false;
    }
    if (!this.ctx) {
      this.agentReady = undefined;
      return false;
    }
    try {
      const result = await this.ctx.agent.list();
      this.agentReady = result.data.some((agent) => agent.id === this.options.orchestratorAgent);
      this.agentCheckedAt = Date.now();
      if (!this.agentReady) {
        this.host.debug(`orchestrator agent missing; agents=${result.data.map((agent) => agent.id).join(",")}`);
      }
    } catch (error) {
      this.host.debug(`could not inspect agents: ${messageOf(error)}`);
      this.agentReady = undefined;
    }
    return this.agentReady === true;
  }

  async available(force = false): Promise<boolean> {
    if (!this.options.orchestrator || !this.ctx) return false;
    const age = Date.now() - this.agentCheckedAt;
    if (!force && this.agentReady === true && age < 10_000) return true;
    if (!force && this.agentReady === false && age < 1_500) return false;
    return this.refreshAgent();
  }

  get busy(): boolean {
    return Boolean(this.userTurn || this.summaryTurn || this.summaryRunning);
  }

  listTasks(): OrchestratorTask[] {
    return [...this.tasks.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async ask(ctx: OrchestratorContext, sessionID: string, text: string): Promise<AskResult> {
    if (this.disposed) return { ok: false, error: "The orchestrator is not running." };
    if (!this.options.orchestrator) return { ok: false, error: "The orchestrator is disabled." };
    this.ctx = ctx;
    let ready = await this.available(true);
    for (let attempt = 0; !ready && attempt < 12; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      ready = await this.available(true);
    }
    if (!ready) {
      return { ok: false, error: `The orchestrator agent "${this.options.orchestratorAgent}" is not configured.` };
    }
    const trimmed = text.trim();
    if (!trimmed) return { ok: false, error: "The voice prompt is empty." };

    let info: OrchestratorSessionInfo;
    try {
      info = await ctx.session.get({ sessionID });
    } catch (error) {
      return { ok: false, error: `Session not found: ${messageOf(error)}` };
    }

    this.cancelUserTurn();
    this.cancelSummaries();
    this.host.stopSpeech();

    const turn: UserTurn = { abort: new AbortController() };
    this.userTurn = turn;
    void this.runUserTurn(info, trimmed, turn);
    return { ok: true };
  }

  interrupt(): void {
    this.cancelUserTurn();
    this.cancelSummaries();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelUserTurn();
    this.cancelSummaries();
    this.detach();
  }

  private cancelUserTurn(): void {
    const turn = this.userTurn;
    this.userTurn = undefined;
    if (!turn) return;
    turn.abort.abort();
    if (turn.ephemeralSessionID) void this.disposeSession(turn.ephemeralSessionID);
  }

  private cancelSummaries(): void {
    this.summaryQueue.length = 0;
    const turn = this.summaryTurn;
    this.summaryTurn = undefined;
    if (!turn) return;
    turn.abort.abort();
    if (turn.ephemeralSessionID) void this.disposeSession(turn.ephemeralSessionID);
  }

  private async disposeSession(sessionID: string): Promise<void> {
    const ctx = this.ctx;
    if (!ctx) return;
    await ctx.session.interrupt({ sessionID }).catch(() => {});
    await ctx.session.remove({ sessionID }).catch(() => {});
  }

  private remember(role: "user" | "assistant", text: string): void {
    this.history.push({ role, text });
    if (this.history.length > 12) this.history.splice(0, this.history.length - 12);
  }

  async handleSessionFinished(sessionID: string): Promise<boolean> {
    const pending = this.pendingTurns.get(sessionID);
    if (pending) {
      void this.settlePending(sessionID, pending);
      return true;
    }
    const taskID = this.taskBySession.get(sessionID);
    if (!taskID) return false;
    const task = this.tasks.get(taskID);
    if (!task) return true;
    if (task.status !== "running" || task.finalizing) return true;
    task.finalizing = true;
    try {
      const ctx = this.ctx;
      const info = ctx ? await ctx.session.get({ sessionID }).catch(() => undefined) : undefined;
      const messages = ctx ? await ctx.session.context({ sessionID }).catch(() => []) : [];
      const result = lastAssistantText(messages);
      if (info?.outcome === "failed" || info?.outcome === "interrupted") {
        task.status = "failed";
        task.error =
          info.outcome === "interrupted" ? "The task was interrupted." : result || "The task failed.";
        task.result = undefined;
      } else {
        task.status = "completed";
        task.result = result;
        task.error = undefined;
      }
      task.updatedAt = Date.now();
      this.host.debug(`task finished: ${task.id} ${task.status} result=${clip(task.result ?? task.error, 200)}`);
      if (task.status === "completed" || task.status === "failed") this.enqueueSummary(task.id);
    } finally {
      task.finalizing = false;
    }
    return true;
  }

  private async settlePending(sessionID: string, pending: PendingTurn): Promise<void> {
    if (pending.settling) return;
    pending.settling = true;
    let text = "";
    let failure: unknown;
    try {
      const messages = this.ctx ? await this.ctx.session.context({ sessionID }) : [];
      text = lastAssistantText(messages);
    } catch (error) {
      failure = error;
    }
    if (this.pendingTurns.get(sessionID) === pending) this.pendingTurns.delete(sessionID);
    if (failure) pending.reject(failure);
    else pending.resolve(text);
  }

  async handleSessionFailed(sessionID: string, message: string): Promise<boolean> {
    const pending = this.pendingTurns.get(sessionID);
    if (pending) {
      if (this.pendingTurns.get(sessionID) === pending) this.pendingTurns.delete(sessionID);
      pending.reject(new Error(message));
      return true;
    }
    const taskID = this.taskBySession.get(sessionID);
    if (!taskID) return false;
    const task = this.tasks.get(taskID);
    if (!task || task.status !== "running" || task.finalizing) return true;
    task.status = "failed";
    task.error = message || "The task failed.";
    task.result = undefined;
    task.updatedAt = Date.now();
    this.enqueueSummary(task.id);
    return true;
  }

  async handleSessionInterrupted(sessionID: string): Promise<boolean> {
    const pending = this.pendingTurns.get(sessionID);
    if (pending) {
      if (this.pendingTurns.get(sessionID) === pending) this.pendingTurns.delete(sessionID);
      pending.reject(new Error("The request was interrupted."));
      return true;
    }
    const taskID = this.taskBySession.get(sessionID);
    if (!taskID) return false;
    const task = this.tasks.get(taskID);
    if (!task || task.status !== "running" || task.finalizing) return true;
    task.status = "failed";
    task.error = "The task was interrupted.";
    task.result = undefined;
    task.updatedAt = Date.now();
    this.enqueueSummary(task.id);
    return true;
  }

  private enqueueSummary(taskID: string): void {
    const task = this.tasks.get(taskID);
    if (!task || task.status === "cancelled") return;
    if (!this.summaryQueue.includes(taskID)) this.summaryQueue.push(taskID);
    this.pumpSummaries();
  }

  private pumpSummaries(): void {
    if (this.disposed || this.summaryRunning || this.userTurn || this.summaryQueue.length === 0) return;
    this.summaryRunning = true;
    void (async () => {
      try {
        while (!this.disposed && !this.userTurn && this.summaryQueue.length > 0) {
          const taskID = this.summaryQueue.shift();
          if (!taskID) break;
          const task = this.tasks.get(taskID);
          if (!task || task.status === "cancelled") continue;
          const summary = await this.runSummaryTurn(task);
          if (!summary || this.disposed || this.userTurn) continue;
          if (this.tasks.get(taskID) !== task || (task.status as string) === "cancelled") continue;
          this.remember("assistant", summary);
          this.host.pushSpeech(summary, "task-summary");
        }
      } finally {
        this.summaryRunning = false;
        if (!this.disposed && !this.userTurn && this.summaryQueue.length > 0) this.pumpSummaries();
      }
    })();
  }

  private async runSummaryTurn(task: OrchestratorTask): Promise<string> {
    const turn: SummaryTurn = { abort: new AbortController(), taskID: task.id };
    this.summaryTurn = turn;
    try {
      const state = task.status === "failed" ? "TASK FAILED" : "TASK COMPLETED";
      const report =
        (task.status === "failed" ? task.error : task.result)?.trim() || "No report.";
      const userText = [
        state,
        `Title: ${task.title}`,
        `Agent: ${task.agent}`,
        "Report:",
        report,
      ].join("\n");
      const prompt = buildOrchestratorPrompt({
        userText,
        history: this.history,
        tasks: this.listTasks(),
      });
      const info: OrchestratorSessionInfo = {
        id: task.sessionID,
        model: task.model,
        location: { directory: task.directory },
      };
      const raw = await this.runEphemeral(info, prompt, "Voice task summary", turn);
      if (turn.abort.signal.aborted) return "";
      const reply = parseOrchestratorReply(raw);
      this.host.debug(`task summary: ${clip(reply.reply, 240)}`);
      return reply.reply.trim();
    } catch (error) {
      if (turn.abort.signal.aborted) return "";
      this.host.debug(`task summary failed: ${messageOf(error)}`);
      return task.status === "failed"
        ? `${task.title} did not finish. The details are in the task board.`
        : `${task.title} is complete. The result is in the task board.`;
    } finally {
      if (this.summaryTurn === turn) this.summaryTurn = undefined;
    }
  }

  private async runUserTurn(
    info: OrchestratorSessionInfo,
    text: string,
    turn: UserTurn,
  ): Promise<void> {
    try {
      const prompt = buildOrchestratorPrompt({
        userText: text,
        history: this.history,
        tasks: this.listTasks(),
      });
      this.host.debug(`orchestrator user turn: ${clip(text, 160)}`);
      const raw = await this.runEphemeral(info, prompt, "Voice orchestrator", turn);
      if (turn.abort.signal.aborted || this.userTurn !== turn) return;
      const reply = parseOrchestratorReply(raw);
      this.host.debug(
        `orchestrator reply: ${clip(reply.reply, 240)} actions=${JSON.stringify(
          reply.actions.map((action) => ({
            type: action.type,
            ...(action.type === "spawn" ? { agent: action.agent, title: action.title } : {}),
            ...("task_id" in action ? { task_id: action.task_id } : {}),
          })),
        )}`,
      );
      this.remember("user", text);
      this.remember("assistant", reply.reply);
      for (const action of reply.actions) {
        if (turn.abort.signal.aborted || this.userTurn !== turn) return;
        try {
          await this.executeAction(action, info);
        } catch (error) {
          this.host.debug(`orchestrator action failed: ${messageOf(error)}`);
        }
      }
      if (turn.abort.signal.aborted || this.userTurn !== turn) return;
      if (reply.reply.trim()) this.host.pushSpeech(reply.reply.trim(), "orchestrator");
    } catch (error) {
      if (turn.abort.signal.aborted || this.userTurn !== turn) return;
      this.host.debug(`orchestrator turn failed: ${messageOf(error)}`);
      this.host.pushSpeech("I could not reach the orchestrator. Please try again.", "orchestrator-error");
    } finally {
      if (this.userTurn === turn) {
        this.userTurn = undefined;
        this.pumpSummaries();
      }
    }
  }

  private async runEphemeral(
    info: OrchestratorSessionInfo,
    promptText: string,
    title: string,
    turn: { abort: AbortController; ephemeralSessionID?: string },
  ): Promise<string> {
    const ctx = this.ctx;
    if (!ctx) throw new Error("The orchestrator is not attached.");
    const session = await ctx.session.create({
      title,
      agent: this.options.orchestratorAgent,
      model: info.model ?? undefined,
      location: { directory: info.location.directory },
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
    });
    const sessionID = session.id;
    turn.ephemeralSessionID = sessionID;
    if (turn.abort.signal.aborted) {
      await this.disposeSession(sessionID);
      throw new Error("aborted");
    }
    try {
      return await new Promise<string>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let settled = false;
        const pending: PendingTurn = {
          settling: false,
          resolve: (text) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(text);
          },
          reject: (error) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(error instanceof Error ? error : new Error(messageOf(error)));
          },
        };
        const onAbort = () => pending.reject(new Error("aborted"));
        const cleanup = () => {
          if (timer !== undefined) clearTimeout(timer);
          turn.abort.signal.removeEventListener("abort", onAbort);
          if (this.pendingTurns.get(sessionID) === pending) this.pendingTurns.delete(sessionID);
        };
        this.pendingTurns.set(sessionID, pending);
        turn.abort.signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(
          () => pending.reject(new Error("The orchestrator did not respond in time.")),
          this.options.orchestratorTimeoutMs,
        );
        void ctx.session.prompt({ sessionID, text: promptText }).catch((error) => pending.reject(error));
      });
    } finally {
      await this.disposeSession(sessionID);
    }
  }

  private async executeAction(action: OrchestratorAction, info: OrchestratorSessionInfo): Promise<void> {
    if (action.type === "spawn") {
      await this.spawnTask(action, info);
    } else if (action.type === "cancel") {
      await this.cancelTask(action.task_id);
    } else if (action.type === "edit") {
      await this.editTask(action);
    } else if (action.type === "answer") {
      await this.answerTask(action);
    }
  }

  private async spawnTask(
    action: Extract<OrchestratorAction, { type: "spawn" }>,
    info: OrchestratorSessionInfo,
  ): Promise<void> {
    const ctx = this.ctx;
    if (!ctx) throw new Error("The orchestrator is not attached.");
    const prompt = action.prompt.trim();
    if (!prompt) throw new Error("A task needs a prompt.");
    const agent = action.agent === "plan" ? "plan" : "build";
    const title = clip(action.title, 100) || "Background task";
    const id = `task_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const session = await ctx.session.create({
      title: `[Voice task] ${title}`,
      agent,
      model: info.model ?? undefined,
      location: { directory: info.location.directory },
    });
    const now = Date.now();
    const task: OrchestratorTask = {
      id,
      title,
      prompt,
      agent,
      sessionID: session.id,
      status: "running",
      createdAt: now,
      updatedAt: now,
      directory: info.location.directory,
      model: info.model,
    };
    this.tasks.set(id, task);
    this.taskBySession.set(session.id, id);
    this.host.debug(`task spawned: ${id} ${agent} "${title}" session=${session.id}`);
    try {
      await ctx.session.prompt({ sessionID: session.id, text: subagentPrompt(prompt) });
    } catch (error) {
      task.status = "failed";
      task.error = messageOf(error);
      task.updatedAt = Date.now();
      this.enqueueSummary(task.id);
      throw error;
    }
  }

  private async cancelTask(taskID: string): Promise<void> {
    const task = this.tasks.get(taskID);
    if (!task) throw new Error(`Task not found: ${taskID}`);
    task.status = "cancelled";
    task.updatedAt = Date.now();
    const index = this.summaryQueue.indexOf(taskID);
    if (index !== -1) this.summaryQueue.splice(index, 1);
    if (this.summaryTurn?.taskID === taskID) {
      const turn = this.summaryTurn;
      this.summaryTurn = undefined;
      turn.abort.abort();
    }
    await this.ctx?.session.interrupt({ sessionID: task.sessionID }).catch(() => {});
  }

  private async editTask(action: Extract<OrchestratorAction, { type: "edit" }>): Promise<void> {
    const ctx = this.ctx;
    if (!ctx) throw new Error("The orchestrator is not attached.");
    const task = this.tasks.get(action.task_id);
    if (!task) throw new Error(`Task not found: ${action.task_id}`);
    const instruction = action.instruction.trim();
    if (!instruction) throw new Error("An edit needs an instruction.");
    const wasRunning = task.status === "running";
    task.prompt = `${task.prompt}\n\nUpdate: ${instruction}`;
    if (action.title) task.title = clip(action.title, 100) || task.title;
    task.status = "running";
    task.result = undefined;
    task.error = undefined;
    task.updatedAt = Date.now();
    this.clearTaskSummary(task.id);
    await ctx.session.prompt({
      sessionID: task.sessionID,
      text: `Update from the orchestrator: ${instruction}`,
      ...(wasRunning ? { delivery: "steer" as const } : {}),
    });
  }

  private async answerTask(action: Extract<OrchestratorAction, { type: "answer" }>): Promise<void> {
    const ctx = this.ctx;
    if (!ctx) throw new Error("The orchestrator is not attached.");
    const task = this.tasks.get(action.task_id);
    if (!task) throw new Error(`Task not found: ${action.task_id}`);
    const answer = action.answer.trim();
    if (!answer) throw new Error("An answer is empty.");
    const wasRunning = task.status === "running";
    task.status = "running";
    task.error = undefined;
    task.updatedAt = Date.now();
    this.clearTaskSummary(task.id);
    await ctx.session.prompt({
      sessionID: task.sessionID,
      text: `Answer from the user via the orchestrator: ${answer}`,
      ...(wasRunning ? { delivery: "steer" as const } : {}),
    });
  }

  private clearTaskSummary(taskID: string): void {
    const index = this.summaryQueue.indexOf(taskID);
    if (index !== -1) this.summaryQueue.splice(index, 1);
    if (this.summaryTurn?.taskID === taskID) {
      const turn = this.summaryTurn;
      this.summaryTurn = undefined;
      turn.abort.abort();
    }
  }
}
