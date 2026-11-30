import { Modal, Popconfirm } from "antd";
import {
  BellOutlined,
  CheckSquareOutlined,
  EditOutlined,
  FileTextOutlined,
} from "@ant-design/icons";
import { useState } from "react";
import type { ReactNode } from "react";
import type { EntryKind } from "../types/entry";
import type { EntryTemplate } from "../types/template";
import {
  deleteCustomTemplate,
  getAllTemplates,
} from "../services/entryTemplates";

interface CreateKindDialogProps {
  open: boolean;
  onClose: () => void;
  onCreate: (kind: EntryKind) => void;
  /** 从模板创建（可选）：传入时展示模板区；未传入时保持原纯类型选择行为 */
  onCreateTemplate?: (template: EntryTemplate) => void;
}

interface KindOption {
  kind: EntryKind;
  label: string;
  desc: string;
  icon: ReactNode;
}

/** 新建便签的类型选项（文案与入口处分类主题色一致） */
const KIND_OPTIONS: KindOption[] = [
  {
    kind: "note",
    label: "备忘",
    desc: "纯文本 / Markdown 编辑，自动统计字数",
    icon: <FileTextOutlined />,
  },
  {
    kind: "reminder",
    label: "提醒",
    desc: "闹钟时间 / 提醒模式 / 提醒方式",
    icon: <BellOutlined />,
  },
  {
    kind: "todo",
    label: "待办",
    desc: "子任务清单，完成后自动归档",
    icon: <CheckSquareOutlined />,
  },
  {
    kind: "draw",
    label: "涂鸦",
    desc: "手写画板，随手涂画 / 记草图",
    icon: <EditOutlined />,
  },
];

const KIND_LABEL: Record<EntryKind, string> = {
  note: "备忘",
  reminder: "提醒",
  todo: "待办",
  draw: "涂鸦",
};

/**
 * 新建便签类型选择：点「+」新建时弹出，
 * 用户显式选择 备忘 / 提醒 / 待办 / 涂鸦 后创建对应类型条目并进入详情。
 * 底部「从模板创建」区：内置模板 + 详情页「存为模板」保存的自定义模板；
 * 每次打开重读模板列表，详情页刚保存的自定义模板立即可见。
 */
export function CreateKindDialog({
  open,
  onClose,
  onCreate,
  onCreateTemplate,
}: CreateKindDialogProps) {
  // 本次会话内已删除的模板 id：删除后立刻从列表消失（存储同步清理，重开对话框自然一致）
  const [deletedIds, setDeletedIds] = useState<string[]>([]);
  const templateList = (open ? getAllTemplates() : []).filter(
    (tpl) => !deletedIds.includes(tpl.id),
  );

  const removeTemplate = (id: string): void => {
    deleteCustomTemplate(id);
    setDeletedIds((prev) => [...prev, id]);
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      title="新建便签"
      centered
      footer={null}
      width={360}
      styles={{ body: { maxHeight: "calc(100vh - 140px)", overflowY: "auto" } }}
    >
      <div className="create-kind-options">
        {KIND_OPTIONS.map((option) => (
          <button
            key={option.kind}
            type="button"
            className={`create-kind-option kind-${option.kind}`}
            onClick={() => onCreate(option.kind)}
          >
            <span className="create-kind-icon">{option.icon}</span>
            <span className="create-kind-text">
              <span className="create-kind-label">{option.label}</span>
              <span className="create-kind-desc">{option.desc}</span>
            </span>
          </button>
        ))}
      </div>
      {onCreateTemplate && (
        <div className="mt-3 border-t border-solid border-[var(--border)] p-2.5">
          <div className="mb-1.5 flex items-center justify-between px-1">
            <span className="text-[11px] font-medium text-[var(--text-muted)]">
              从模板创建
            </span>
            <span className="text-[10.5px] leading-none text-[var(--text-muted)]">
              详情页「存为模板」可添加自定义
            </span>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {templateList.map((tpl) => (
              <div key={tpl.id} className="relative">
                <button
                  type="button"
                  title={`创建${KIND_LABEL[tpl.kind]}：${tpl.name}`}
                  onClick={() => onCreateTemplate(tpl)}
                  className="flex h-[52px] w-full items-center gap-2 rounded-[10px] border border-solid border-[var(--control-border)] bg-[var(--field)] px-2.5 text-left transition hover:border-[var(--border)] hover:bg-[var(--hover-fill)]"
                >
                  <span className="shrink-0 text-[18px] leading-none">
                    {tpl.icon}
                  </span>
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="truncate text-[12px] font-medium leading-none text-[var(--text)]">
                      {tpl.name}
                    </span>
                    <span className="text-[9px] leading-none text-[var(--text-muted)]">
                      {KIND_LABEL[tpl.kind]}
                      {tpl.builtin ? "" : " · 自定义"}
                    </span>
                  </span>
                </button>
                {!tpl.builtin && (
                  <Popconfirm
                    title="删除模板"
                    description={`「${tpl.name}」将被移除，已创建的便签不受影响。`}
                    okText="删除"
                    cancelText="取消"
                    okButtonProps={{ danger: true }}
                    onConfirm={() => removeTemplate(tpl.id)}
                  >
                    <button
                      type="button"
                      title="删除此模板"
                      onClick={(event) => event.stopPropagation()}
                      className="absolute right-1 top-1 flex h-[16px] w-[16px] items-center justify-center rounded-full bg-[var(--hover-fill)] text-[10px] leading-none text-[var(--text-muted)] transition hover:bg-[var(--border)] hover:text-[var(--text)]"
                    >
                      ×
                    </button>
                  </Popconfirm>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </Modal>
  );
}
