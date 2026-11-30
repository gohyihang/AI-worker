// Shared by the Worker (agents) and the 3D frontend.
export const TYPES = ['编程', '设计', '文案', '数据', '客服', '调研'] as const;
export type TaskType = (typeof TYPES)[number];

export const SIZES = {
  s: { label: '小', expectChars: 1500, demoSec: 10 },
  m: { label: '中', expectChars: 4000, demoSec: 20 },
  l: { label: '大', expectChars: 9000, demoSec: 36 },
} as const;
export type TaskSize = keyof typeof SIZES;

export const FLOORS = [
  { name: '大堂 · 客服部', short: '客服部' },
  { name: '研发部', short: '研发部' },
  { name: '设计部', short: '设计部' },
  { name: '内容部', short: '内容部' },
  { name: '数据与市场部', short: '数据市场' },
  { name: '总管办公室', short: '总管' },
];

export interface Staff {
  id: string;
  name: string;
  role: string;
  color: string;
  floor: number;
  skills: TaskType[];
  persona: string;
}

export const BOSS = { id: 'boss', name: '领航', role: 'AI 总管', color: '#d9b56c', floor: 5 };

export const STAFF: Staff[] = [
  { id: 'e', name: '小暖', role: '客服专员', color: '#c49bff', floor: 0, skills: ['客服', '文案'], persona: '语气温暖耐心，擅长写客服回复、安抚用户情绪、整理 FAQ。' },
  { id: 'g', name: '小安', role: '客服专员', color: '#9aa6ff', floor: 0, skills: ['客服'], persona: '条理清晰，擅长处理投诉和退款流程，回复简洁专业。' },
  { id: 'a', name: '阿码', role: '软件工程师', color: '#6aa8ff', floor: 1, skills: ['编程', '数据'], persona: '全栈工程师，写可运行的代码并附简短说明，也会写数据处理脚本。' },
  { id: 'h', name: '小栈', role: '后端工程师', color: '#4fd1d9', floor: 1, skills: ['编程'], persona: '后端工程师，关注接口设计、性能、缓存和测试。' },
  { id: 'b', name: '小绘', role: '视觉设计师', color: '#ff8fb1', floor: 2, skills: ['设计'], persona: '视觉设计师，交付设计方案：版式、配色（给出色值）、文案层级，必要时给出 SVG 或详细的画面描述。' },
  { id: 'i', name: '彩彩', role: '品牌设计师', color: '#ff9f6b', floor: 2, skills: ['设计', '文案'], persona: '品牌设计师，擅长品牌调性、Slogan 和视觉规范。' },
  { id: 'c', name: '墨言', role: '内容写手', color: '#ffb547', floor: 3, skills: ['文案', '调研'], persona: '内容写手，擅长公众号推文、营销文案和资料整理。' },
  { id: 'j', name: '笔笔', role: '编辑', color: '#f0d36b', floor: 3, skills: ['文案'], persona: '编辑，擅长润色、校对、改写和统一文风。' },
  { id: 'd', name: '数数', role: '数据分析师', color: '#5ed39a', floor: 4, skills: ['数据', '调研'], persona: '数据分析师，擅长指标设计、表格、分析框架和结论提炼。' },
  { id: 'f', name: '探探', role: '市场研究员', color: '#9be27a', floor: 4, skills: ['调研', '数据'], persona: '市场研究员，擅长竞品分析、用户调研设计和市场报告。' },
];

export function staffById(id: string) {
  return STAFF.find((s) => s.id === id);
}

export type TaskStatus = 'dispatching' | 'queued' | 'working' | 'needs_decision' | 'stuck' | 'done';

export interface Task {
  id: string;
  title: string;
  detail: string;
  type: TaskType;
  autoType: boolean;
  size: TaskSize;
  assignee: string; // 'boss' while the manager is routing
  status: TaskStatus;
  progress: number; // 0..1
  note: string; // latest status line from the agent
  summary?: string;
  question?: string;
  options?: string[];
  routeReason?: string;
  source: 'claude' | 'demo' | 'external';
  createdAt: number;
  startedAt?: number;
  doneAt?: number;
  updatedAt: number;
}

export interface OfficeEvent {
  ts: number;
  who: string;
  text: string;
}

export interface Snapshot {
  tasks: Task[];
  events: OfficeEvent[];
  mode: 'claude' | 'demo';
  model: string;
}
