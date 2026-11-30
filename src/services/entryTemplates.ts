import type { NewEntryInput } from '../types/entry'
import type { EntryTemplate } from '../types/template'

/**
 * 条目模板服务：内置模板 + 用户自定义模板（localStorage）。
 * 自定义模板在详情页「存为模板」生成；上限 20 个，防止 localStorage 膨胀。
 */

const STORAGE_KEY = 'bianqian.templates.v1'
const MAX_CUSTOM_TEMPLATES = 20

/** 内置模板：常用待办清单 / 日记等结构化便签，代码提供，不可删除 */
export const BUILTIN_TEMPLATES: EntryTemplate[] = [
  {
    id: 'builtin-diary',
    name: '今日日记',
    icon: '📔',
    kind: 'note',
    title: '日记 · {{date}} {{weekday}}',
    content: '## 今天做了什么\n\n- \n\n## 收获与思考\n\n- \n\n## 明日计划\n\n- \n',
    tags: ['日记'],
    paper: 'ruled',
    builtin: true,
  },
  {
    id: 'builtin-daily-todo',
    name: '每日待办',
    icon: '✅',
    kind: 'todo',
    title: '{{date}} 待办',
    content: '',
    items: ['今日最重要的一件事', '其次要推进的', '收尾与复盘'],
    tags: ['待办'],
    builtin: true,
  },
  {
    id: 'builtin-shopping',
    name: '购物清单',
    icon: '🛒',
    kind: 'todo',
    title: '购物清单',
    content: '',
    items: ['牛奶', '鸡蛋', '蔬菜水果', '日用品'],
    tags: ['购物'],
    builtin: true,
  },
  {
    id: 'builtin-travel',
    name: '出行清单',
    icon: '🧳',
    kind: 'todo',
    title: '出行清单',
    content: '',
    items: ['证件（身份证 / 护照）', '充电器与数据线', '换洗衣物', '洗漱包', '雨伞', '电脑与配件'],
    tags: ['出行'],
    builtin: true,
  },
  {
    id: 'builtin-weekly-report',
    name: '工作周报',
    icon: '📊',
    kind: 'note',
    title: '周报 · {{iso}}',
    content:
      '## 本周完成\n\n- \n\n## 数据 / 进展\n\n- \n\n## 下周计划\n\n- \n\n## 需要的协调与支持\n\n- \n',
    tags: ['周报'],
    builtin: true,
  },
  {
    id: 'builtin-meeting',
    name: '会议记录',
    icon: '🗓️',
    kind: 'note',
    title: '会议记录 · {{date}}',
    content:
      '**时间：** \n\n**与会人：** \n\n## 议题与讨论\n\n- \n\n## 结论\n\n- \n\n## 待办（谁 · 什么时候）\n\n- \n',
    tags: ['会议'],
    builtin: true,
  },
]

/** 自定义模板读取：解析失败或数据损坏时回退空数组（存储不可用属预期内场景） */
export function loadCustomTemplates(): EntryTemplate[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isTemplateLike)
  } catch {
    return []
  }
}

/** 保存自定义模板：同名覆盖更新（用户改模板内容后重存），否则追加；超上限拒绝 */
export function saveCustomTemplate(template: Omit<EntryTemplate, 'id' | 'builtin'>): {
  ok: boolean
  reason?: 'limit'
} {
  const templates = loadCustomTemplates()
  const existing = templates.findIndex((item) => item.name === template.name)
  if (existing >= 0) {
    templates[existing] = { ...template, id: templates[existing].id, builtin: false }
  } else {
    if (templates.length >= MAX_CUSTOM_TEMPLATES) return { ok: false, reason: 'limit' }
    templates.push({ ...template, id: `custom-${crypto.randomUUID()}`, builtin: false })
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(templates))
    return { ok: true }
  } catch {
    return { ok: false }
  }
}

/** 删除自定义模板：内置模板直接忽略 */
export function deleteCustomTemplate(id: string): void {
  try {
    const templates = loadCustomTemplates().filter(
      (item) => item.id !== id && item.builtin !== true,
    )
    localStorage.setItem(STORAGE_KEY, JSON.stringify(templates))
  } catch {
    // 存储不可用时静默跳过
  }
}

/** 全部可用模板：内置在前，自定义按保存顺序在后 */
export function getAllTemplates(): EntryTemplate[] {
  return [...BUILTIN_TEMPLATES, ...loadCustomTemplates()]
}

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

/** 标题占位符替换：{{date}}=M月d日，{{weekday}}=周X，{{iso}}=YYYY-MM-DD */
export function applyTitlePlaceholders(title: string, now: number): string {
  const date = new Date(now)
  const month = date.getMonth() + 1
  const day = date.getDate()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return title
    .replaceAll('{{date}}', `${month}月${day}日`)
    .replaceAll('{{weekday}}', WEEKDAY_LABELS[date.getDay()])
    .replaceAll('{{iso}}', `${date.getFullYear()}-${pad(month)}-${pad(day)}`)
}

export interface TemplateCreateResult {
  kind: EntryTemplate['kind']
  input: NewEntryInput
}

/**
 * 模板 → 新建输入：替换标题占位符、组装 items/tags/外观。
 * 提醒类模板不带闹钟时间（时间特异性强），由调用方锚定默认触发时间
 * （主窗口 = 现在 + 1 小时；日历 = 锚定日 09:00）。
 */
export function buildTemplateInput(template: EntryTemplate, now: number): TemplateCreateResult {
  const input: NewEntryInput = {
    title: applyTitlePlaceholders(template.title, now),
    content: template.content,
    ...(template.items && template.kind === 'todo' ? { items: template.items } : {}),
    ...(template.tags ? { tags: template.tags } : {}),
    ...(template.color && template.color !== 'plain' ? { color: template.color } : {}),
    ...(template.paper && template.paper !== 'plain' ? { paper: template.paper } : {}),
  }
  return { kind: template.kind, input }
}

/** 宽松校验：localStorage 数据字段缺失/类型不对时丢弃该条，不让脏数据崩界面 */
function isTemplateLike(value: unknown): value is EntryTemplate {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Partial<EntryTemplate>
  const kindOk =
    item.kind === 'note' || item.kind === 'todo' || item.kind === 'reminder' || item.kind === 'draw'
  return (
    typeof item.id === 'string' &&
    item.id.startsWith('custom-') &&
    typeof item.name === 'string' &&
    item.name.length > 0 &&
    typeof item.icon === 'string' &&
    kindOk &&
    typeof item.title === 'string' &&
    typeof item.content === 'string'
  )
}
