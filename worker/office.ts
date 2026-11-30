import { DurableObject } from 'cloudflare:workers';
import Anthropic from '@anthropic-ai/sdk';
import { BOSS, STAFF, TYPES, SIZES, staffById, type OfficeEvent, type Snapshot, type Task, type TaskSize, type TaskType } from '../shared/roster';
import { DEFAULT_MODEL, demoRoute, demoWork, doWork, firstTurn, heuristicPick, routeTask, type Turn, type WorkResult } from './agents';

export interface Env {
  OFFICE: DurableObjectNamespace<Office>;
  ASSETS: Fetcher;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_BASE_URL?: string;
  OFFICE_PASSCODE?: string;
  AGENT_TOKEN?: string;
  CLAUDE_MODEL?: string;
  MAX_PARALLEL?: string;
}

interface TaskContext {
  history: Turn[];
  deliverable: string;
  decisions: string[];
}

const MAX_EVENTS = 80;
const KEEP_DONE = 60;
const ALARM_BUDGET_MS = 10 * 60 * 1000;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const rid = () => crypto.randomUUID().slice(0, 8);

/**
 * One Durable Object holds the whole office: task list, event log, and the
 * WebSocket connections of everyone watching. Its alarm runs the agents:
 * the manager routes new tasks, and each employee works one task at a time.
 */
export class Office extends DurableObject<Env> {
  private tasks = new Map<string, Task>();
  private events: OfficeEvent[] = [];
  private running = new Map<string, Promise<void>>();
  private alarmRunning = false;
  private wake: (() => void) | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const stored = await ctx.storage.list<Task>({ prefix: 'task:' });
      let resume = false;
      for (const t of stored.values()) {
        // Anything mid-flight when the object was evicted starts over.
        if (t.status === 'working' && t.source !== 'external') {
          t.status = 'queued';
          t.progress = 0;
          t.note = '重新开始';
          resume = true;
        }
        if (t.status === 'dispatching' || t.status === 'queued') resume = true;
        this.tasks.set(t.id, t);
      }
      this.events = (await ctx.storage.get<OfficeEvent[]>('events')) ?? [];
      if (resume) await ctx.storage.setAlarm(Date.now() + 500);
    });
  }

  private get demo() {
    return !this.env.ANTHROPIC_API_KEY;
  }
  private get model() {
    return this.env.CLAUDE_MODEL || DEFAULT_MODEL;
  }
  private client() {
    // ANTHROPIC_BASE_URL is optional, e.g. a Cloudflare AI Gateway URL for logs and spend limits.
    return new Anthropic({ apiKey: this.env.ANTHROPIC_API_KEY, baseURL: this.env.ANTHROPIC_BASE_URL || undefined });
  }
  private maxParallel() {
    if (this.demo) return STAFF.length;
    const n = Number(this.env.MAX_PARALLEL);
    return Number.isFinite(n) && n > 0 ? n : 3;
  }

  // ---------- state helpers ----------

  private load = (id: string) =>
    [...this.tasks.values()].filter((t) => t.assignee === id && t.status !== 'done').length;

  private async save(t: Task) {
    t.updatedAt = Date.now();
    this.tasks.set(t.id, t);
    await this.ctx.storage.put(`task:${t.id}`, t);
    this.markDirty();
  }

  private async log(who: string, text: string) {
    this.events.push({ ts: Date.now(), who, text });
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    await this.ctx.storage.put('events', this.events);
    this.markDirty();
  }

  private snapshot(): Snapshot {
    const all = [...this.tasks.values()].sort((a, b) => a.createdAt - b.createdAt);
    const done = all.filter((t) => t.status === 'done');
    const keepDone = new Set(done.slice(-KEEP_DONE).map((t) => t.id));
    return {
      tasks: all.filter((t) => t.status !== 'done' || keepDone.has(t.id)),
      events: this.events.slice(-30),
      mode: this.demo ? 'demo' : 'claude',
      model: this.demo ? '演示模式' : this.model,
    };
  }

  private markDirty() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      const msg = JSON.stringify({ type: 'snapshot', data: this.snapshot() });
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.send(msg);
        } catch {
          /* socket already closed */
        }
      }
    }, 200);
  }

  // ---------- scheduler (runs inside the alarm) ----------

  private kick() {
    if (this.alarmRunning) this.wake?.();
    else this.ctx.storage.setAlarm(Date.now());
  }

  async alarm() {
    this.alarmRunning = true;
    const started = Date.now();
    try {
      for (;;) {
        if (Date.now() - started < ALARM_BUDGET_MS) this.schedule();
        if (this.running.size === 0) break;
        const woke = new Promise<void>((r) => (this.wake = r));
        await Promise.race([...this.running.values(), woke]);
        this.wake = null;
      }
    } finally {
      this.alarmRunning = false;
      this.wake = null;
    }
    // Ran out of time budget with work still waiting: continue in a fresh alarm.
    const waiting = [...this.tasks.values()].some((t) => t.status === 'dispatching' || t.status === 'queued');
    if (waiting) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  private schedule() {
    for (const t of this.tasks.values()) {
      if (t.status === 'dispatching' && !this.running.has(t.id)) this.track(t.id, this.dispatch(t));
    }
    const busy = new Set(
      [...this.tasks.values()].filter((t) => t.status === 'working').map((t) => t.assignee),
    );
    let working = [...this.running.keys()].filter((id) => this.tasks.get(id)?.status === 'working').length;
    const queued = [...this.tasks.values()]
      .filter((t) => t.status === 'queued' && !this.running.has(t.id))
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const t of queued) {
      if (working >= this.maxParallel()) break;
      if (busy.has(t.assignee)) continue;
      busy.add(t.assignee);
      working++;
      t.status = 'working';
      this.track(t.id, this.work(t));
    }
  }

  private track(id: string, p: Promise<void>) {
    const wrapped = p
      .catch((e) => console.error('job failed', id, e))
      .finally(() => this.running.delete(id));
    this.running.set(id, wrapped);
  }

  private async dispatch(t: Task) {
    await this.log(BOSS.name, `收到任务「${t.title}」，正在挑人`);
    let r;
    try {
      r = this.demo ? await demoRoute(t, this.load) : await routeTask(this.client(), this.model, t, this.load);
    } catch (e) {
      const type = t.autoType ? '文案' : t.type;
      r = { assignee: heuristicPick(type, this.load), type, reason: `总管暂时联系不上（${errText(e)}），按技能和忙闲自动分派` };
    }
    const s = staffById(r.assignee)!;
    Object.assign(t, { assignee: s.id, type: r.type, routeReason: r.reason, status: 'queued', note: '等待开工' });
    await this.save(t);
    await this.log(BOSS.name, `把「${t.title}」派给${s.name}：${r.reason}`);
    this.kick();
  }

  private async work(t: Task) {
    const s = staffById(t.assignee)!;
    const ctx = (await this.ctx.storage.get<TaskContext>(`ctx:${t.id}`)) ?? { history: [], deliverable: '', decisions: [] };
    if (ctx.history.length === 0) ctx.history.push(firstTurn(t));
    Object.assign(t, { status: 'working', progress: 0.05, note: '开工', startedAt: Date.now() });
    await this.save(t);
    await this.log(s.name, `开始做「${t.title}」`);

    let lastSave = 0;
    const onProgress = (p: { progress?: number; note?: string }) => {
      if (p.progress !== undefined) t.progress = Math.max(t.progress, p.progress);
      if (p.note) t.note = p.note;
      t.updatedAt = Date.now();
      this.markDirty();
      if (Date.now() - lastSave > 3000) {
        lastSave = Date.now();
        void this.ctx.storage.put(`task:${t.id}`, t);
      }
    };

    let r: WorkResult;
    try {
      r = this.demo
        ? await demoWork(t, ctx.history, onProgress)
        : await doWork(this.client(), this.model, t, ctx.history, onProgress);
    } catch (e) {
      r = { outcome: 'stuck', summary: `调用 AI 出错：${errText(e)}`, deliverable: '', question: '', options: [], raw: '' };
    }

    if (r.raw) ctx.history.push({ role: 'assistant', content: r.raw });
    if (r.deliverable) ctx.deliverable = r.deliverable;
    await this.ctx.storage.put(`ctx:${t.id}`, ctx);

    t.summary = r.summary;
    if (r.outcome === 'done') {
      Object.assign(t, { status: 'done', progress: 1, note: '已完成', doneAt: Date.now(), question: undefined, options: undefined });
      await this.log(s.name, `完成「${t.title}」：${r.summary}`);
    } else if (r.outcome === 'needs_decision') {
      Object.assign(t, { status: 'needs_decision', note: '等老板拍板', question: r.question || r.summary, options: r.options });
      await this.log(s.name, `「${t.title}」需要你决定：${t.question}`);
    } else {
      Object.assign(t, { status: 'stuck', note: r.summary || '卡住了' });
      await this.log(s.name, `「${t.title}」卡住了：${t.note}`);
    }
    await this.save(t);
  }

  // ---------- HTTP / WebSocket ----------

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const parts = url.pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean);
    const m = req.method;

    if (parts[0] === 'ws') {
      if (req.headers.get('upgrade') !== 'websocket') return json({ error: 'expected websocket' }, 426);
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].send(JSON.stringify({ type: 'snapshot', data: this.snapshot() }));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (parts[0] === 'state' && m === 'GET') return json(this.snapshot());

    if (parts[0] === 'tasks') {
      if (parts.length === 1 && m === 'POST') return this.createTask(await req.json());
      if (parts[1] === 'done' && m === 'DELETE') return this.clearDone();
      const t = parts[1] ? this.tasks.get(parts[1]) : undefined;
      if (!t) return json({ error: '找不到这个任务' }, 404);
      if (parts.length === 2 && m === 'GET') {
        const ctx = await this.ctx.storage.get<TaskContext>(`ctx:${t.id}`);
        return json({ task: t, deliverable: ctx?.deliverable ?? '', decisions: ctx?.decisions ?? [] });
      }
      if (parts[2] === 'decision' && m === 'POST') return this.decide(t, await req.json());
      if (parts[2] === 'retry' && m === 'POST') return this.retry(t);
    }

    if (parts[0] === 'agents' && parts[2] === 'status' && m === 'POST') return this.externalStatus(parts[1], await req.json());

    return json({ error: 'not found' }, 404);
  }

  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer) {
    if (msg === 'ping') ws.send('pong');
  }
  async webSocketClose(ws: WebSocket, code: number) {
    try {
      ws.close(code, 'bye');
    } catch {
      /* already closed */
    }
  }

  private async createTask(body: { title?: string; detail?: string; type?: string; size?: string; assignee?: string }) {
    const title = String(body.title ?? '').trim().slice(0, 120);
    if (!title) return json({ error: '请填写任务内容' }, 400);
    const autoType = !TYPES.includes(body.type as TaskType);
    const size = (body.size && body.size in SIZES ? body.size : 'm') as TaskSize;
    const who = body.assignee && staffById(body.assignee) ? body.assignee : BOSS.id;
    const now = Date.now();
    const t: Task = {
      id: rid(),
      title,
      detail: String(body.detail ?? '').trim().slice(0, 2000),
      type: autoType ? '文案' : (body.type as TaskType),
      autoType,
      size,
      assignee: who,
      status: who === BOSS.id ? 'dispatching' : 'queued',
      progress: 0,
      note: who === BOSS.id ? '总管分派中' : '等待开工',
      source: this.demo ? 'demo' : 'claude',
      createdAt: now,
      updatedAt: now,
    };
    await this.save(t);
    await this.log('老板', `新任务「${title}」交给${who === BOSS.id ? BOSS.name : staffById(who)!.name}`);
    this.kick();
    return json({ task: t });
  }

  private async decide(t: Task, body: { answer?: string }) {
    const answer = String(body.answer ?? '').trim().slice(0, 1000);
    if (t.status !== 'needs_decision') return json({ error: '这个任务现在不需要决定' }, 409);
    if (!answer) return json({ error: '请给出决定' }, 400);
    const ctx = (await this.ctx.storage.get<TaskContext>(`ctx:${t.id}`)) ?? { history: [firstTurn(t)], deliverable: '', decisions: [] };
    ctx.decisions.push(answer);
    ctx.history.push({ role: 'user', content: `老板的决定：${answer}\n请据此继续完成任务。` });
    await this.ctx.storage.put(`ctx:${t.id}`, ctx);
    Object.assign(t, { status: t.source === 'external' ? 'working' : 'queued', note: '收到决定，继续', question: undefined, options: undefined });
    await this.save(t);
    await this.log('老板', `对「${t.title}」的决定：${answer}`);
    this.kick();
    return json({ task: t });
  }

  private async retry(t: Task) {
    if (t.status !== 'stuck') return json({ error: '只有卡住的任务可以重试' }, 409);
    Object.assign(t, { status: t.assignee === BOSS.id ? 'dispatching' : 'queued', progress: 0, note: '重试' });
    await this.save(t);
    this.kick();
    return json({ task: t });
  }

  private async clearDone() {
    const ids = [...this.tasks.values()].filter((t) => t.status === 'done').map((t) => t.id);
    for (const id of ids) this.tasks.delete(id);
    await this.ctx.storage.delete(ids.flatMap((id) => [`task:${id}`, `ctx:${id}`]));
    this.markDirty();
    return json({ removed: ids.length });
  }

  /**
   * Lets an agent running anywhere else push its own status, e.g.
   * POST /api/agents/a/status {"status":"started","title":"修复登录页"}
   * Statuses: started | progress | done | stuck | needs_decision
   */
  private async externalStatus(
    agentId: string,
    body: { taskId?: string; title?: string; status?: string; note?: string; progress?: number; question?: string; options?: string[]; result?: string },
  ) {
    const s = staffById(agentId);
    if (!s) return json({ error: '没有这个员工' }, 404);
    let t = body.taskId ? this.tasks.get(body.taskId) : undefined;
    if (!t) {
      if (body.status !== 'started') return json({ error: '先用 status=started 创建任务' }, 400);
      const now = Date.now();
      t = {
        id: rid(), title: String(body.title ?? '外部任务').slice(0, 120), detail: '', type: s.skills[0], autoType: false, size: 'm',
        assignee: s.id, status: 'working', progress: 0, note: '开工', source: 'external', createdAt: now, startedAt: now, updatedAt: now,
      };
      await this.log(s.name, `开始做「${t.title}」`);
    }
    const note = body.note ? String(body.note).slice(0, 200) : undefined;
    if (typeof body.progress === 'number') t.progress = Math.max(0, Math.min(1, body.progress));
    switch (body.status) {
      case 'started':
      case 'progress':
        Object.assign(t, { status: 'working', note: note ?? t.note });
        break;
      case 'done':
        Object.assign(t, { status: 'done', progress: 1, note: '已完成', summary: note, doneAt: Date.now() });
        await this.log(s.name, `完成「${t.title}」`);
        break;
      case 'stuck':
        Object.assign(t, { status: 'stuck', note: note ?? '卡住了' });
        await this.log(s.name, `「${t.title}」卡住了：${t.note}`);
        break;
      case 'needs_decision':
        Object.assign(t, { status: 'needs_decision', note: '等老板拍板', question: body.question ?? note ?? '需要你决定', options: body.options ?? [] });
        await this.log(s.name, `「${t.title}」需要你决定：${t.question}`);
        break;
      default:
        return json({ error: 'status 必须是 started / progress / done / stuck / needs_decision' }, 400);
    }
    if (body.result) {
      const ctx = (await this.ctx.storage.get<TaskContext>(`ctx:${t.id}`)) ?? { history: [], deliverable: '', decisions: [] };
      ctx.deliverable = String(body.result);
      await this.ctx.storage.put(`ctx:${t.id}`, ctx);
    }
    await this.save(t);
    return json({ task: t });
  }
}

function errText(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError) return 'API Key 无效';
  if (e instanceof Anthropic.RateLimitError) return '请求太频繁或额度不足';
  if (e instanceof Anthropic.APIConnectionError) return '连不上 Claude API';
  if (e instanceof Anthropic.APIError) return `API ${e.status ?? ''} ${e.message}`.slice(0, 160);
  return e instanceof Error ? e.message.slice(0, 160) : String(e);
}
