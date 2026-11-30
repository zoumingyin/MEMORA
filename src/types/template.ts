import type { EntryKind, PaperColor, PaperStyle } from './entry'

/**
 * 条目模板：一键创建常用结构便签（待办清单 / 日记 / 周报等）。
 * 内置模板由代码提供；自定义模板由用户在详情页「存为模板」生成，
 * 存 localStorage（bianqian.templates.v1），与 SQLite 数据无关。
 */
export interface EntryTemplate {
  /** 稳定 id：内置模板 'builtin-<name>'，自定义模板 'custom-<uuid>' */
  id: string
  /** 模板名（列表展示，可含占位符说明，不做替换） */
  name: string
  /** 图标（emoji 字符，界面原样展示） */
  icon: string
  /** 创建的条目类型 */
  kind: EntryKind
  /** 新条目标题；支持占位符 {{date}} {{weekday}} {{iso}}（见 applyTitlePlaceholders） */
  title: string
  /** 新条目正文（Markdown） */
  content: string
  /** 待办预置子任务文本（仅 kind='todo'） */
  items?: string[]
  /** 新条目标签 */
  tags?: string[]
  /** 纸张底色（undefined = plain 跟随主题） */
  color?: PaperColor
  /** 纸张纹理（undefined = plain 素白） */
  paper?: PaperStyle
  /** 内置标记：内置模板不可删除 */
  builtin?: boolean
}
