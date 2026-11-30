import Anthropic from '@anthropic-ai/sdk';
import { BOSS, FLOORS, SIZES, STAFF, TYPES, staffById, type Task, type TaskType } from '../shared/roster';

export const DEFAULT_MODEL = 'claude-opus-5-5';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

export interface Turn {
  role: 'user' | 'assistant';
  content: string;
}

export interface RouteResult {
  assignee: string;
  type: TaskType;
  reason: string;
}

export interface WorkResult {
  outcome: 'done' | 'needs_decision' | 'stuck';
  summary: string;
  deliverable: string;
  question: string;
  options: string[];
  raw: string; // assistant JSON, kept so a decision can resume the conversation
}

export interface Progress {
  (p: { progress?: number; note?: string }): void;
}

/** Picks the fitting employee with the lightest load. Used in demo mode and when the manager's call fails. */
export function heuristicPick(type: TaskType, load: (id: string) => number): string {
  const fit = STAFF.filter((s) => s.skills.includes(type));
  const pool = fit.length ? fit : STAFF;
  return pool.slice().sort((a, b) => load(a.id) - load(b.id))[0].id;
}

function textOf(msg: Anthropic.Beta.BetaMessage): string {
  return msg.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

// ---------------- Manager (领航) ----------------

const ROUTE_SCHEMA = {
  type: 'object',
  properties: {
    assignee: { type: 'string', enum: STAFF.map((s) => s.id) },
    type: { type: 'string', enum: [...TYPES] },
    reason: { type: 'string', description: '一句话说明为什么派给这位员工，给老板看' },
  },
  required: ['assignee', 'type', 'reason'],
  additionalProperties: false,
};

export async function routeTask(
  client: Anthropic,
  model: string,
  task: Task,
  load: (id: string) => number,
): Promise<RouteResult> {
  const roster = STAFF.map(
    (s) =>
      `- id=${s.id} ${s.name}（${s.role}，${s.floor + 1}F ${FLOORS[s.floor].name}）擅长：${s.skills.join('、')}；手上未完成任务 ${load(s.id)} 项。${s.persona}`,
  ).join('\n');
  const msg = await client.beta.messages.create({
    model,
    max_tokens: 4000,
    betas: [FALLBACK_BETA],
    fallbacks: 'default',
    output_config: { effort: 'low', format: { type: 'json_schema', schema: ROUTE_SCHEMA } },
    system:
      `你是${BOSS.name}，一家 AI 公司的总管，负责把老板交来的任务派给最合适的员工。` +
      '优先选择技能对口的人；对口的人里选手上任务最少的。' +
      (task.autoType ? '同时判断任务属于哪个类型。' : `老板已指定任务类型为「${task.type}」，type 字段原样返回。`) +
      '\n\n员工名单：\n' +
      roster,
    messages: [
      {
        role: 'user',
        content: `任务：${task.title}${task.detail ? `\n补充说明：${task.detail}` : ''}\n工作量：${SIZES[task.size].label}`,
      },
    ],
  });
  if (msg.stop_reason === 'refusal') throw new Error('总管拒绝了这个任务');
  const parsed = JSON.parse(textOf(msg)) as RouteResult;
  if (!staffById(parsed.assignee)) throw new Error('总管选了不存在的员工');
  if (!task.autoType) parsed.type = task.type;
  return parsed;
}

// ---------------- Employees ----------------

const WORK_SCHEMA = {
  type: 'object',
  properties: {
    outcome: {
      type: 'string',
      enum: ['done', 'needs_decision', 'stuck'],
      description: 'done=已完成交付；needs_decision=必须由老板拍板才能继续；stuck=无法完成',
    },
    summary: { type: 'string', description: '一句话汇报，给老板看' },
    deliverable: { type: 'string', description: '完整交付物，Markdown。needs_decision 时可放已完成的部分' },
    question: { type: 'string', description: 'needs_decision 时要老板决定的问题，否则留空' },
    options: {
      type: 'array',
      items: { type: 'string' },
      description: 'needs_decision 时给 2-4 个选项，否则空数组',
    },
  },
  required: ['outcome', 'summary', 'deliverable', 'question', 'options'],
  additionalProperties: false,
};

export function firstTurn(task: Task): Turn {
  return {
    role: 'user',
    content:
      `老板（经${BOSS.name}分派）交给你一项任务。\n任务：${task.title}` +
      (task.detail ? `\n补充说明：${task.detail}` : '') +
      `\n类型：${task.type}　工作量：${SIZES[task.size].label}` +
      (task.routeReason ? `\n总管的派单理由：${task.routeReason}` : ''),
  };
}

export async function doWork(
  client: Anthropic,
  model: string,
  task: Task,
  history: Turn[],
  onProgress: Progress,
): Promise<WorkResult> {
  const s = staffById(task.assignee)!;
  const expect = SIZES[task.size].expectChars;
  const stream = client.beta.messages.stream({
    model,
    max_tokens: 32000,
    betas: [FALLBACK_BETA],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: WORK_SCHEMA } },
    system:
      `你是${s.name}，AI 员工总部 ${s.floor + 1}F ${FLOORS[s.floor].name}的${s.role}。${s.persona}\n` +
      '用中文直接完成老板交代的工作，交付物要完整、可以直接使用，不要只给提纲。' +
      '你不能上网，也不能访问公司内部系统；需要的事实如果不确定，就基于常识给出合理假设并在交付物里注明。' +
      '只有当缺少的信息会让交付物明显做错、而且无法用合理假设代替时，才用 needs_decision 问老板，并给出选项。' +
      '实在无法完成时用 stuck，并在 summary 说明原因。',
    messages: history,
  });
  let phase = '';
  stream.on('streamEvent', (ev) => {
    if (ev.type === 'content_block_start') {
      const t = ev.content_block.type;
      if (t === 'thinking' && phase !== 'thinking') {
        phase = 'thinking';
        onProgress({ note: '思考中…' });
      } else if (t === 'text' && phase !== 'text') {
        phase = 'text';
        onProgress({ note: '正在写交付物…' });
      }
    }
  });
  stream.on('text', (_d, snap) => {
    onProgress({ progress: Math.min(0.95, 0.1 + (snap.length / expect) * 0.85) });
  });
  const msg = await stream.finalMessage();
  if (msg.stop_reason === 'refusal') {
    return { outcome: 'stuck', summary: '这个任务触发了安全限制，没法继续', deliverable: '', question: '', options: [], raw: '' };
  }
  if (msg.stop_reason === 'max_tokens') {
    return { outcome: 'stuck', summary: '交付物太长，写到一半超出了长度上限', deliverable: '', question: '', options: [], raw: '' };
  }
  const raw = textOf(msg);
  const r = JSON.parse(raw) as Omit<WorkResult, 'raw'>;
  return { ...r, raw };
}

// ---------------- Demo mode (no API key) ----------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function demoRoute(task: Task, load: (id: string) => number): Promise<RouteResult> {
  await sleep(1500);
  const type = task.autoType ? guessType(task.title) : task.type;
  const assignee = heuristicPick(type, load);
  return { assignee, type, reason: `（演示）${staffById(assignee)!.name}擅长${type}，手上任务最少` };
}

function guessType(title: string): TaskType {
  const rules: [RegExp, TaskType][] = [
    [/代码|接口|bug|修复|测试|部署|程序|脚本/i, '编程'],
    [/设计|海报|logo|配色|界面|草图/i, '设计'],
    [/数据|报表|周报|分析|统计/, '数据'],
    [/客服|回复|退款|投诉|工单/, '客服'],
    [/调研|竞品|市场|研究/, '调研'],
  ];
  return rules.find(([re]) => re.test(title))?.[1] ?? '文案';
}

export async function demoWork(task: Task, history: Turn[], onProgress: Progress): Promise<WorkResult> {
  const total = SIZES[task.size].demoSec * 1000;
  const steps = 20;
  onProgress({ note: '（演示）思考中…' });
  for (let i = 1; i <= steps; i++) {
    await sleep(total / steps);
    onProgress({ progress: i / steps, note: i > 4 ? '（演示）正在写交付物…' : undefined });
  }
  const decided = history.length > 1;
  if (!decided && Math.random() < 0.2) {
    return {
      outcome: 'needs_decision',
      summary: '有一处需要老板拍板',
      deliverable: '',
      question: `「${task.title}」想先确认风格：偏正式还是偏轻松？`,
      options: ['偏正式', '偏轻松', '你来定'],
      raw: '{"outcome":"needs_decision"}',
    };
  }
  return {
    outcome: 'done',
    summary: `「${task.title}」已完成（演示模式，没有调用 AI）`,
    deliverable: `# ${task.title}\n\n这是演示模式生成的占位结果。设置 ANTHROPIC_API_KEY 后，员工会用 Claude 真正完成任务。` +
      (decided ? `\n\n老板的决定：${history[history.length - 1].content}` : ''),
    question: '',
    options: [],
    raw: '',
  };
}
