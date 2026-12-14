import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { ReactRenderer, useEditor, EditorContent } from "@tiptap/react";
import { Suggestion } from "@tiptap/suggestion";
import { Extension, Node } from "@tiptap/core";
import { NodeSelection, Plugin } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import {
  Table,
  TableRow,
  TableCell,
  TableHeader,
} from "@tiptap/extension-table";
import Underline from "@tiptap/extension-underline";
import { TextStyle } from "@tiptap/extension-text-style";
import Color from "@tiptap/extension-color";
import Placeholder from "@tiptap/extension-placeholder";
import Link from "@tiptap/extension-link";
import Image from "@tiptap/extension-image";
import TurndownService from "turndown";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { invoke } from "@tauri-apps/api/core";
import { listen, emitTo, type UnlistenFn } from "@tauri-apps/api/event";
import { cursorPosition, getCurrentWindow } from "@tauri-apps/api/window";
import { isTauriRuntime } from "../repository";
import { markdownToHtml } from "../utils/markdown";
import { openExternal } from "../utils/openExternal";
import {
  imageToMarkdown,
  readClipboardImageDataUrl,
  readClipboardText,
  writeClipboardImage,
  writeClipboardText,
} from "../utils/clipboard";
import { currentWorkArea, type WorkArea } from "../window/tauriWindow";
import {
  CTX_MENU_COMMAND_EVENT,
  CTX_MENU_WIN_H,
  CTX_MENU_WIN_W,
  hideCtxMenuWindow,
  openCtxMenu,
  type CtxCommand,
  type CtxMenuState,
  type CtxSelectedImage,
} from "../window/ctxMenuWindow";
import {
  BoldOutlined,
  CodeOutlined,
  ItalicOutlined,
  LinkOutlined,
  OrderedListOutlined,
  PictureOutlined,
  RedoOutlined,
  StrikethroughOutlined,
  TableOutlined,
  UnderlineOutlined,
  UndoOutlined,
  UnorderedListOutlined,
  SmileOutlined,
  EditOutlined,
} from "@ant-design/icons";
import { ColorPicker, Modal, Segmented, Select } from "antd";
import EmojiPicker, { type EmojiAnchor } from "./EmojiPicker";
import { DoodleBoard } from "./DoodleBoard";
import { FONT_COLORS, STANDARD_COLORS, DEFAULT_PICKER_COLOR } from "../utils/editorColors";
import {
  ContextMenuPanel,
  type CtxMenuAction,
} from "./ContextMenuPanel";
import { countMarkdownWords } from "../utils/markdown";
import { jumpToEntry, unwrapEscapedWikiLinks } from "../utils/noteLinks";
import { NOTE_WINDOW_OPEN_REF_EVENT } from "../window/noteWindow";

interface MarkdownEditorProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  /** 可引用的便签清单（排除当前条目）：工具条「插入便签引用」弹窗的数据源 */
  linkTargets?: Array<{ id: string; title: string }>;
  /** 可插入的已有涂鸦清单：工具条「插入涂鸦 → 选已有」页签的数据源；空则隐藏该页签 */
  doodleTargets?: Array<{ id: string; title: string; content: string }>;
}

/** 字号扩展：基于 TextStyle 的内联样式（TipTap v3 兼容实现） */
const FontSize = Extension.create({
  name: "fontSize",
  addGlobalAttributes() {
    return [
      {
        types: ["textStyle"],
        attributes: {
          fontSize: {
            default: null,
            parseHTML: (element: HTMLElement) => element.style.fontSize || null,
            renderHTML: (attributes: Record<string, unknown>) =>
              attributes.fontSize
                ? { style: `font-size: ${attributes.fontSize as string}` }
                : {},
          },
        },
      },
    ];
  },
});

/** 文本拖拽移动：选中文字后按住拖动到新位置（保留原格式，可撤销） */
function createTextDragPlugin(): Plugin {
  let dragging = false;
  let dragFrom = 0;
  let dragTo = 0;
  return new Plugin({
    props: {
      handleDOMEvents: {
        dragstart(view, event) {
          const { selection } = view.state;
          if (!selection.empty) {
            dragging = true;
            dragFrom = selection.from;
            dragTo = selection.to;
            const dt = event.dataTransfer;
            if (dt) dt.effectAllowed = "move";
          }
        },
        dragend() {
          dragging = false;
        },
      },
      handleDrop(view, event) {
        if (!dragging) return false;
        const pos = view.posAtCoords({
          left: event.clientX,
          top: event.clientY,
        });
        if (!pos) return false;
        const target = pos.pos;
        if (target >= dragFrom && target <= dragTo) return false;
        const { state } = view;
        const slice = state.doc.slice(dragFrom, dragTo);
        const len = dragTo - dragFrom;
        const insertAt = target > dragTo ? target - len : target;
        const tr = state.tr.delete(dragFrom, dragTo);
        tr.insert(insertAt, slice.content);
        tr.scrollIntoView();
        view.dispatch(tr);
        dragging = false;
        event.preventDefault();
        return true;
      },
    },
  });
}

/** 文本拖拽移动扩展（挂到编辑器的插件列表） */
const TextDrag = Extension.create({
  name: "textDrag",
  addProseMirrorPlugins() {
    return [createTextDragPlugin()];
  },
});

/* ---------------- @ 触发便签引用候选（@tiptap/suggestion） ---------------- */

interface MentionItem {
  id: string;
  title: string;
}

const MENTION_POPUP_MAX_H = 190;

/** @ 候选列表：↑↓/Enter/Esc 由 render 的 onKeyDown 转发到这里 */
const MentionList = forwardRef<
  { onKeyDown: (event: KeyboardEvent) => boolean },
  { items: MentionItem[]; command: (item: MentionItem) => void }
>((props, ref) => {
  const [index, setIndex] = useState(0);
  useEffect(() => {
    setIndex(0);
  }, [props.items]);
  useImperativeHandle(ref, () => ({
    onKeyDown: (event) => {
      const count = props.items.length;
      if (event.key === "ArrowDown" && count > 0) {
        setIndex((prev) => (prev + 1) % count);
        return true;
      }
      if (event.key === "ArrowUp" && count > 0) {
        setIndex((prev) => (prev - 1 + count) % count);
        return true;
      }
      if (event.key === "Enter") {
        if (props.items[index]) props.command(props.items[index]);
        return true;
      }
      return false;
    },
  }));
  if (props.items.length === 0) {
    return (
      <div className="px-2 py-1.5 text-[12px] leading-[20px] text-[var(--text-muted)]">
        无匹配便签，Esc 关闭
      </div>
    );
  }
  return (
    <div>
      {props.items.map((item, i) => (
        <button
          key={item.id}
          type="button"
          className={`block w-full truncate rounded-[6px] px-2 py-1 text-left text-[12px] leading-[20px] text-[var(--text)] transition hover:bg-[var(--hover-fill)] ${
            i === index ? "bg-[var(--hover-fill)]" : ""
          }`}
          onMouseEnter={() => setIndex(i)}
          onMouseDown={(event) => {
            // 阻止编辑器失焦，由 command 完成替换
            event.preventDefault();
            props.command(item);
          }}
        >
          {item.title || "无标题"}
        </button>
      ))}
    </div>
  );
});
MentionList.displayName = "MentionList";

/**
 * Markdown → 编辑器 HTML 入口：
 * 1. 还原 turndown 落盘时被转义的 \[\[ \]\]（历史数据兜底）；
 * 2. 把完整的 [[标题]] 序列替换为原子引用节点的 HTML（span[data-type=note-memora-ref]），
 *    经 NoteMentionRef.parseHTML 解析为整块原子节点。
 * 编辑器内不存在隐藏括号字符，光标行为与普通文本完全一致。
 */
function toEditorHtml(md: string): string {
  return markdownToHtml(unwrapEscapedWikiLinks(md)).replace(
    /\[\[([^[\]\n]+)\]\]/g,
    (_match, title: string) =>
      `<span data-type="note-memora-ref" data-title="${title.replace(
        /"/g,
        "&quot;"
      )}">@${title}</span>`
  );
}

/**
 * 便签引用原子节点（编辑态显示 @标题 胶囊）：
 * atom:true → 整块选中/删除，光标永远在节点前或节点后，不存在"卡进胶囊里"的问题；
 * 存储仍是 [[标题]]：onUpdate 输出的 HTML 经 turndown 规则（noteMemoraRef）转回 [[标题]]。
 * - 单击胶囊：标题能解析到已有便签 → 跳转（小窗编辑态转发主窗口）；解析不到 → 不拦截。
 */
const NoteMentionRef = Node.create<{
  bridge: { current: { targets: MentionItem[] } } | null;
}>({
  name: "noteMentionRef",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addOptions() {
    return { bridge: null };
  },
  addAttributes() {
    return {
      title: {
        default: "",
        parseHTML: (element) => element.getAttribute("data-title") ?? "",
      },
    };
  },
  parseHTML() {
    return [{ tag: 'span[data-type="note-memora-ref"]' }];
  },
  renderHTML({ node }) {
    return [
      "span",
      {
        "data-type": "note-memora-ref",
        "data-title": node.attrs.title as string,
        class: "note-mention-ref",
      },
      `@${node.attrs.title as string}`,
    ];
  },
  renderText({ node }) {
    return `@${node.attrs.title as string}`;
  },
});

/**
 * @ 触发的便签引用候选（官方 @tiptap/suggestion）：
 * 输入 @ 弹出候选 → 继续输入过滤 → ↑↓ 选择、Enter 插入、Esc 由插件自带 exit 关闭；
 * 选中后在光标处把「@查询」替换为 [[标题]]，展示态渲染为可点击的双向链接胶囊。
 */
const NoteMention = Extension.create<{
  bridge: { current: { targets: MentionItem[] } } | null;
}>({
  name: "noteMention",
  addOptions() {
    return { bridge: null };
  },
  addProseMirrorPlugins() {
    const bridge = this.options.bridge;
    if (!bridge) return [];
    return [
      Suggestion<MentionItem>({
        editor: this.editor,
        char: "@",
        // 光标前存在未闭合的 [[ 时不触发（防止把候选插进已有语法中间造成 [[a[[b]] 嵌套损坏）
        allow: ({ state, range }) => {
          const before = state.doc.textBetween(
            Math.max(0, range.from - 300),
            range.from,
            "\n",
            "\n"
          );
          return before.lastIndexOf("[[") <= before.lastIndexOf("]]");
        },
        items: ({ query }) => {
          const q = query.trim().toLowerCase();
          return bridge.current.targets
            .filter((item) => !q || item.title.toLowerCase().includes(q))
            .slice(0, 8);
        },
        command: ({ editor, range, props }) => {
          editor
            .chain()
            .focus()
            .deleteRange(range)
            .insertContent([
              { type: "noteMentionRef", attrs: { title: props.title } },
              { type: "text", text: " " },
            ])
            .run();
        },
        render: () => {
          let renderer: ReactRenderer<{
            onKeyDown: (event: KeyboardEvent) => boolean;
          }> | null = null;
          let popup: HTMLDivElement | null = null;
          const position = (rect: DOMRect | null | undefined): void => {
            if (!popup || !rect) return;
            const below =
              rect.bottom + MENTION_POPUP_MAX_H + 8 < window.innerHeight;
            popup.style.left = `${Math.min(
              rect.left,
              Math.max(8, window.innerWidth - 238)
            )}px`;
            popup.style.top = `${
              below ? rect.bottom + 4 : Math.max(4, rect.top - MENTION_POPUP_MAX_H - 4)
            }px`;
          };
          return {
            onStart: (props) => {
              renderer = new ReactRenderer(MentionList, {
                props: { items: props.items, command: props.command },
                editor: props.editor,
              });
              popup = document.createElement("div");
              popup.style.position = "fixed";
              popup.style.zIndex = "999";
              popup.style.width = "230px";
              popup.style.overflow = "hidden";
              popup.style.borderRadius = "10px";
              popup.style.border = "1px solid var(--border)";
              popup.style.background = "var(--card-bg)";
              popup.style.padding = "4px";
              popup.style.boxShadow = "0 4px 16px rgba(0,0,0,.18)";
              popup.appendChild(renderer.element);
              document.body.appendChild(popup);
              position(props.clientRect?.());
            },
            onUpdate: (props) => {
              renderer?.updateProps({
                items: props.items,
                command: props.command,
              });
              position(props.clientRect?.());
            },
            onKeyDown: (props) => renderer?.ref?.onKeyDown(props.event) ?? false,
            onExit: () => {
              renderer?.destroy();
              renderer = null;
              popup?.remove();
              popup = null;
            },
          };
        },
      }),
    ];
  },
});

/** 粘贴图片：剪贴板中的 image 文件 → 读取为 base64 dataURL → 插入编辑器 */
const PasteImage = Extension.create({
  name: "pasteImage",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          handlePaste(view, event) {
            const items = Array.from(event.clipboardData?.items ?? []);
            const imageItem = items.find((item) =>
              item.type.startsWith("image/")
            );
            if (!imageItem) return false;
            const file = imageItem.getAsFile();
            if (!file) return false;
            const reader = new FileReader();
            reader.onload = () => {
              const src = reader.result as string;
              const { tr } = view.state;
              const pos = view.state.selection.from;
              tr.insert(pos, view.state.schema.nodes.image.create({ src }));
              view.dispatch(tr);
              view.focus();
            };
            reader.readAsDataURL(file);
            return true;
          },
        },
      }),
    ];
  },
});

/** 表格 DOM → GFM 管道表格文本：单元格内容递归 turndown（保留行内代码/加粗等），竖线转义、换行转 <br> */
function tableToMarkdown(
  table: HTMLTableElement,
  turndown: TurndownService
): string {
  const rows = Array.from(table.rows).map((row) => Array.from(row.cells));
  if (!rows.length) return "";
  const cellText = (cell: HTMLTableCellElement): string =>
    unescapeWikiBrackets(
      turndown
        .turndown(cell.innerHTML)
        .replace(/\s*\n\s*/g, "<br>")
        .replace(/\|/g, "\\|")
        .trim()
    );
  const line = (cells: HTMLTableCellElement[]): string =>
    `| ${cells.map(cellText).join(" | ")} |`;
  const [header, ...body] = rows;
  const separator = `| ${header.map(() => "---").join(" | ")} |`;
  return [line(header), separator, ...body.map(line)].join("\n") + "\n\n";
}

/** 粘贴 Markdown：剪贴板纯文本命中 Markdown 语法特征时，先解析为 HTML 再插入成真实节点（标题/列表/代码块/表格等） */
const PasteMarkdown = Extension.create({
  name: "pasteMarkdown",
  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin({
        props: {
          handlePaste(_view, event) {
            const text = event.clipboardData?.getData("text/plain") ?? "";
            if (!text || !looksLikeMarkdown(text)) return false;
            const html = toEditorHtml(text);
            if (!html) return false;
            editor.chain().focus().insertContent(html).run();
            return true;
          },
        },
      }),
    ];
  },
});

/** turndown 默认会转义 `[`/`]`，把双向链接写成 \[\[标题\]\] 落盘；这里把双括号序列还原 */
function unescapeWikiBrackets(md: string): string {
  return md.replace(/\\\[\\\[/g, "[[").replace(/\\\]\\\]/g, "]]");
}

/** HTML → markdown：turndown；带内联样式 span 与下划线转为内嵌 HTML 保留 */
function createTurndown(): TurndownService {
  const turndown = new TurndownService({
    headingStyle: "atx",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
  });
  // 编辑器内原子引用节点 → 存储态 [[标题]]（turndown 默认会把方括号转义，
  // 外层 htmlToMarkdown 的 unescapeWikiBrackets 再统一还原）
  turndown.addRule("noteMemoraRef", {
    filter: (node) =>
      node.nodeName === "SPAN" &&
      node.getAttribute("data-type") === "note-memora-ref",
    replacement: (_content, node) =>
      `[[${node.getAttribute("data-title") ?? ""}]]`,
  });
  turndown.addRule("styledInline", {
    filter: (node) =>
      (node.nodeName === "SPAN" && node.getAttribute("style") !== null) ||
      node.nodeName === "U",
    replacement: (content, node) => {
      if (node.nodeName === "U") return `<u>${content}</u>`;
      const style = node.getAttribute("style");
      return style ? `<span style="${style}">${content}</span>` : content;
    },
  });
  turndown.addRule("gfmTable", {
    filter: "table",
    replacement: (_content, node) =>
      tableToMarkdown(node as HTMLTableElement, turndown),
  });
  return turndown;
}

/**
 * 判断剪贴板文本是否"看起来是 Markdown"：命中任一块级语法
 * （标题/列表/引用/代码围栏/表格/分隔线）或行内语法（**加粗**、`行内代码`）即认为可转换。
 * 仅作粘贴识别用，宁可少判不误判：纯普通文本一律走原样插入。
 */
function looksLikeMarkdown(text: string): boolean {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const isTableSeparator = (line: string): boolean =>
    /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(line);
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (/^#{1,6}\s+\S/.test(t)) return true; // 标题
    if (/^([-*+]|\d{1,3}[.)])\s+\S/.test(t)) return true; // 无序/有序列表
    if (/^>\s?\S/.test(t)) return true; // 引用
    if (/^(```|~~~)/.test(t)) return true; // 代码围栏
    if (/^\s*([-*_]\s*){3,}$/.test(t)) return true; // 分隔线 ---
    if (
      /\|/.test(t) &&
      /^\s*\|.*\|\s*$/.test(t) &&
      lines.some(isTableSeparator)
    )
      return true; // 表格（需同时存在分隔行）
    if (/\*\*[^*\n]+\*\*/.test(t) || /(^|[\s(])`[^`\n]+`/.test(t))
      return true; // 行内加粗 / 行内代码
  }
  return false;
}

/**
 * 所见即所得富文本 Markdown 编辑器（TipTap）：
 * 顶部工具条（标题/加粗/斜体/删除线/下划线/颜色/字号/列表/引用/代码/链接/撤销重做）
 * + 底部字数统计。
 * 数据仍以 Markdown 文本存储：外部 value 为 Markdown，编辑实时转回 Markdown；
 * 颜色/字号/下划线等富文本扩展属性以内嵌 HTML（span/u）形式保留在 Markdown 中。
 */
export function MarkdownEditor({
  value,
  onChange,
  placeholder,
  linkTargets = [],
  doodleTargets = [],
}: MarkdownEditorProps) {
  const [colorOpen, setColorOpen] = useState(false);
  /** 「插入便签引用」弹窗：开关与选中的便签 id */
  const [noteLinkOpen, setNoteLinkOpen] = useState(false);
  const [noteLinkDraft, setNoteLinkDraft] = useState<string | undefined>(
    undefined
  );
  /** @ 触发的引用候选：targets 用 ref 承载（Suggestion 的 items 回调每次实时读取） */
  const mentionBridge = useRef<{ targets: MentionItem[] }>({
    targets: linkTargets,
  });
  mentionBridge.current.targets = linkTargets;
  /** 工具栏 antd 拾色器当前颜色（打开时读取选区颜色，拖动时跟随）；初值用不透明色，避免 cleared 颜色触发警告 */
  const [colorValue, setColorValue] = useState<string>(DEFAULT_PICKER_COLOR);
  /** 手写涂鸦弹窗开关与画布产出的 PNG dataURL */
  const [doodleOpen, setDoodleOpen] = useState(false);
  const [doodleData, setDoodleData] = useState("");
  /** 涂鸦弹窗页签：画新涂鸦 / 选已有涂鸦（后者仅在有候选时显示） */
  const [doodleTab, setDoodleTab] = useState<"draw" | "pick">("draw");
  /** 「选已有涂鸦」页签当前选中的涂鸦条目 id */
  const [doodlePickId, setDoodlePickId] = useState<string | undefined>(
    undefined
  );
  /** 表情选择面板锚点（工具栏按钮 / 右键菜单项触发），null 表示面板关闭 */
  const [emojiAnchor, setEmojiAnchor] = useState<EmojiAnchor | null>(null);
  // 右键上下文菜单（浏览器环境页面内回退；Tauri 环境为独立窗口）
  const [ctxMenu, setCtxMenu] = useState<{ top: number; left: number } | null>(
    null
  );
  const editorRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastHtmlRef = useRef<string>("");
  /** 标记「刚刚是用户输入触发的 onChange」，同步 effect 据此跳过 setContent，避免光标跳走 */
  const isInternalUpdate = useRef(false);
  const turndown = useMemo(() => createTurndown(), []);
  const htmlToMarkdown = (html: string): string =>
    unescapeWikiBrackets(turndown.turndown(html || ""));

  /** 打开图片预览：创建独立图片查看器窗口（Tauri 环境），浏览器预览退化为新标签页 */
  const openImagePreview = async (
    images: string[],
    index: number
  ): Promise<void> => {
    if (!isTauriRuntime()) {
      window.open(images[index], "_blank");
      return;
    }
    try {
      const key = `image-preview-${Date.now()}`;
      // 图片数据（base64）常有数 MB，超过 localStorage 5MB 配额；
      // 先写入 Rust 内存中转，预览窗口按 key 取走。
      await invoke("set_image_preview_payload", {
        key,
        payload: JSON.stringify({ images, index }),
      });
      const params = new URLSearchParams({
        imagePreview: "1",
        key,
      });
      new WebviewWindow(key, {
        // 独立轻量入口（imagePreview.html）：只打包查看器所需代码，秒开；
        // visible:false 隐藏创建，首帧渲染完成后再 show，避免加载期白屏
        url: `imagePreview.html?${params.toString()}`,
        width: 900,
        height: 650,
        minWidth: 400,
        minHeight: 300,
        center: true,
        decorations: false,
        transparent: false,
        alwaysOnTop: false,
        resizable: true,
        skipTaskbar: false,
        focus: true,
        visible: false,
        title: "图片预览",
      });
    } catch (error) {
      console.error("打开图片预览失败", error);
      window.open(images[index], "_blank");
    }
  };

  /** 正文点击：便签引用胶囊跳转；图片开独立预览；超链接走系统浏览器打开（阻止默认行为，避免 WebView2 整窗导航/opener 权限报错） */
  const handleBodyClick = (event: React.MouseEvent): void => {
    const target = event.target as HTMLElement;
    // 便签引用原子胶囊：标题可解析 → 跳转（小窗编辑态转发主窗口）；不可解析不拦截
    const refEl = target.closest('[data-type="note-memora-ref"]');
    if (refEl) {
      const title = (refEl.getAttribute("data-title") ?? "").trim();
      const hit = mentionBridge.current.targets.find(
        (item) => item.title.trim() === title
      );
      if (hit) {
        event.preventDefault();
        event.stopPropagation();
        if (getCurrentWindow().label.startsWith("note-")) {
          void emitTo("main", NOTE_WINDOW_OPEN_REF_EVENT, {
            id: hit.id,
          }).catch(() => undefined);
        } else {
          jumpToEntry(hit.id);
        }
      }
      return;
    }
    const linkEl = target.closest("a");
    if (linkEl) {
      const href = linkEl.getAttribute("href") ?? "";
      if (/^https?:\/\//i.test(href)) {
        event.preventDefault();
        event.stopPropagation();
        void openExternal(href);
      }
      return;
    }
    const imgEl = target.closest("img");
    if (imgEl) {
      event.preventDefault();
      event.stopPropagation();
      const root = editorRef.current;
      const imgs = root ? Array.from(root.querySelectorAll("img")) : [];
      const idx = imgs.indexOf(imgEl);
      const sources = imgs.map(
        (img) => img.currentSrc || img.getAttribute("src") || ""
      );
      if (idx >= 0 && sources[idx]) {
        void openImagePreview(sources, idx);
      }
    }
  };

  /**
   * 打开右键菜单窗口（应用启动后预热的常驻窗口，见 window/ctxMenuWindow）：
   * 同步快照选区与格式状态 → 并行读取光标/窗口几何 → 事件通知菜单窗口定位显示。
   * 窗口创建失败或未就绪时回退为页面内菜单。
   */
  const openCtxMenuWindow = async (
    clientX: number,
    clientY: number
  ): Promise<void> => {
    // 快照必须在任何 await 之前完成：等待 IPC 期间选区/焦点可能变化
    const selectedImage = getSelectedImage();
    const selectedText = selectedImage?.markdown ?? getSelectedText();
    const bold = toolActive("bold");
    const strike = toolActive("strike");
    const italic = toolActive("italic");
    const underline = toolActive("underline");
    const color = currentTextColor();

    // 系统级光标位置（物理像素，首选）与主窗口几何（兜底定位/边界）并行读取，
    // 减少右键到菜单出现的等待
    const [cursor, geom] = await Promise.all([
      cursorPosition().catch(() => null),
      (async () => {
        try {
          const current = getCurrentWindow();
          const [scale, area, inner] = await Promise.all([
            current.scaleFactor(),
            currentWorkArea(),
            current.innerPosition(),
          ]);
          return { scale, area, inner };
        } catch {
          return { scale: 1, area: null as WorkArea | null, inner: null };
        }
      })(),
    ]);

    // 兜底定位（cursorPosition 失败时）：主窗口内容区位置（物理像素）+ 视口内偏移 × 缩放比，
    // 换算后钳制在当前显示器工作区内。
    let posX = cursor?.x ?? 0;
    let posY = cursor?.y ?? 0;
    if (!cursor) {
      const { scale, area, inner } = geom;
      posX = (inner?.x ?? 0) + Math.round(clientX * scale);
      posY = (inner?.y ?? 0) + Math.round(clientY * scale);
      if (area) {
        posX = Math.min(
          Math.max(posX, area.x),
          area.x + Math.max(0, area.width - Math.round(CTX_MENU_WIN_W * scale))
        );
        posY = Math.min(
          Math.max(posY, area.y),
          area.y + Math.max(0, area.height - Math.round(CTX_MENU_WIN_H * scale))
        );
      }
    }

    const snapshot: CtxMenuState = {
      // 命令回传定向到本窗口（小窗编辑态与主窗口详情可能同时存在）
      sourceLabel: getCurrentWindow().label,
      selectedText,
      selectedImage,
      bold,
      strike,
      italic,
      underline,
      color,
      // 定位信息：鼠标物理坐标 + 点击所在显示器工作区（主窗口就在该显示器上）
      cursorX: posX,
      cursorY: posY,
      workArea: geom.area,
    };

    if (await openCtxMenu(snapshot)) return;
    console.error("打开右键菜单窗口失败，回退为页面内菜单");
    showInPageCtxMenu(clientX, clientY);
  };

  /** 页面内右键菜单（浏览器环境回退 / 独立窗口创建失败时兜底） */
  const showInPageCtxMenu = (clientX: number, clientY: number): void => {
    // 面板实际渲染尺寸（内容固定，实测约 165×267；留少量余量避免贴边被裁）
    const menuWidth = 170;
    const menuHeight = 272;
    let left = clientX;
    let top = clientY;
    // 右边界放不下 → 向左翻转（面板右缘贴近鼠标）
    if (left + menuWidth > window.innerWidth) left = clientX - menuWidth;
    // 下边界放不下 → 向上翻转（面板底缘贴近鼠标）
    if (top + menuHeight > window.innerHeight) top = clientY - menuHeight;
    // 左/上边界兜底钳制：面板比视口还大时贴住边缘，保证尽可能完整可见
    left = Math.min(
      Math.max(left, 0),
      Math.max(0, window.innerWidth - menuWidth)
    );
    top = Math.min(
      Math.max(top, 0),
      Math.max(0, window.innerHeight - menuHeight)
    );
    setCtxMenu({ top, left });
  };

  /** 右键菜单：Tauri 环境创建独立菜单窗口（参考图片预览窗口）；浏览器环境保留页面内菜单 */
  const handleContextMenu = (event: React.MouseEvent): void => {
    event.preventDefault();
    selectImageAtEvent(event.target);
    if (isTauriRuntime()) {
      void openCtxMenuWindow(event.clientX, event.clientY);
      return;
    }
    showInPageCtxMenu(event.clientX, event.clientY);
  };

  /** 关闭页面内右键菜单（点击别处 / Esc） */
  const closeCtxMenu = (): void => {
    setCtxMenu(null);
  };

  /** 独立菜单窗口命令：菜单窗口点击后通过 Tauri 事件回传，主窗口执行编辑动作 */
  const executeWindowCommand = (command: CtxCommand): void => {
    switch (command.cmd) {
      case "copy":
        // 菜单窗口已写入剪贴板，主窗口无需重复写（期间可能已失焦）
        break;
      case "cut":
        // 菜单窗口已写好剪贴板；主窗口只删除选区，避免失焦窗口重复写剪贴板失败导致剪切无效
        editor?.chain().focus().deleteSelection().run();
        break;
      case "paste":
        if (command.imageSrc) {
          editor?.chain().focus().setImage({ src: command.imageSrc }).run();
        } else if (command.value) {
          editor?.chain().focus().insertContent(command.value).run();
        }
        break;
      case "selectAll":
        editor?.chain().focus().selectAll().run();
        break;
      case "bold":
        run(() => editor?.chain().focus().toggleBold().run());
        break;
      case "strike":
        run(() => editor?.chain().focus().toggleStrike().run());
        break;
      case "italic":
        run(() => editor?.chain().focus().toggleItalic().run());
        break;
      case "underline":
        run(() => editor?.chain().focus().toggleUnderline().run());
        break;
      case "color":
        // 实时取色（拾色器拖动中），不抢焦点
        if (command.value) editor?.commands.setColor(command.value);
        break;
      case "colorClear":
        editor?.commands.unsetColor();
        break;
      case "colorCommit":
        editor?.chain().focus().setColor(command.value).run();
        break;
      case "colorClearCommit":
        editor?.chain().focus().unsetColor().run();
        break;
      case "size":
        if (command.value) applyFontSize(command.value);
        break;
      case "sizeDefault":
        applyFontSize(null);
        break;
      case "insertImage":
        fileInputRef.current?.click();
        break;
      case "insertEmoji":
        // 菜单窗口内选中表情后回传，直接插入光标处
        if (command.value)
          editor?.chain().focus().insertContent(command.value).run();
        break;
      case "info":
        break;
    }
  };

  /** 页面内右键菜单动作执行（浏览器环境回退；Tauri 环境命令走 executeWindowCommand） */
  const handleInPageAction = (action: CtxMenuAction): void => {
    switch (action.type) {
      case "copy":
        void copySelection();
        break;
      case "cut":
        void cutSelection();
        break;
      case "paste":
        void pasteFromClipboard();
        break;
      case "selectAll":
        editor?.chain().focus().selectAll().run();
        break;
      case "bold":
        run(() => editor?.chain().focus().toggleBold().run());
        break;
      case "strike":
        run(() => editor?.chain().focus().toggleStrike().run());
        break;
      case "italic":
        run(() => editor?.chain().focus().toggleItalic().run());
        break;
      case "underline":
        run(() => editor?.chain().focus().toggleUnderline().run());
        break;
      case "color":
        // 实时取色，不关闭菜单
        editor?.commands.setColor(action.value);
        return;
      case "colorClear":
        // 实时清色，不关闭菜单
        editor?.commands.unsetColor();
        return;
      case "colorCommit":
        editor?.chain().focus().setColor(action.value).run();
        break;
      case "colorClearCommit":
        editor?.chain().focus().unsetColor().run();
        break;
      case "size":
        applyFontSize(action.value);
        break;
      case "sizeDefault":
        applyFontSize(null);
        break;
      case "insertImage":
        fileInputRef.current?.click();
        break;
      case "insertEmoji":
        // 面板内直接选中的表情，插入光标处
        editor?.chain().focus().insertContent(action.emoji).run();
        break;
      case "info":
        return; // 快捷键介绍：仅展示
    }
    closeCtxMenu();
  };

  // 卸载（切换条目 / 关闭）时兜底隐藏仍开着的常驻菜单窗口（不销毁，下次复用）
  useEffect(() => {
    return () => {
      void hideCtxMenuWindow();
    };
  }, []);

  /** 插入表情到光标处并关闭面板 */
  const insertEmoji = (emoji: string): void => {
    editor?.chain().focus().insertContent(emoji).run();
    setEmojiAnchor(null);
  };

  /** 标记加载失败的图片，便于 CSS 显示破损占位（error 不冒泡，用捕获阶段监听） */
  useEffect(() => {
    const root = editorRef.current;
    if (!root) return;
    const onError = (event: Event): void => {
      if (event.target instanceof HTMLImageElement) {
        event.target.classList.add("md-img-broken");
      }
    };
    root.addEventListener("error", onError, true);
    return () => root.removeEventListener("error", onError, true);
  }, []);

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3] },
        // StarterKit v3 已内置 link / underline，这里关掉，改用下方显式配置的实例
        // （Link.openOnClick=false），避免重复注册产生 duplicate extension 警告
        link: false,
        underline: false,
      }),
      Underline,
      TextStyle,
      Color,
      FontSize,
      Placeholder.configure({
        placeholder:
          placeholder ??
          "写点什么… 支持 # 标题、**加粗**、- 列表、> 引用、```代码```",
      }),
      Link.configure({ openOnClick: false }),
      Image.configure({ allowBase64: true }),
      // GFM 表格：Markdown 管道表 ↔ 编辑器表格节点（列宽拖拽关闭，保持便签轻量）
      Table.configure({ resizable: false, allowTableNodeSelection: true }),
      TableRow,
      TableCell,
      TableHeader,
      TextDrag,
      PasteImage,
      PasteMarkdown,
      NoteMention.configure({ bridge: mentionBridge }),
      NoteMentionRef.configure({ bridge: mentionBridge }),
    ],
    content: toEditorHtml(value),
    onUpdate: ({ editor: current }) => {
      const html = current.getHTML();
      lastHtmlRef.current = html;
      isInternalUpdate.current = true;
      onChange(htmlToMarkdown(html));
    },
    editorProps: {
      attributes: {
        class: "md-prose",
        spellcheck: "false",
      },
    },
  });

  /** 监听独立菜单窗口命令（Tauri 环境；编辑器就绪后注册一次） */
  useEffect(() => {
    if (!isTauriRuntime() || !editor) return;
    let unlisten: UnlistenFn | undefined;
    let disposed = false;
    void listen<CtxCommand>(CTX_MENU_COMMAND_EVENT, (event) => {
      executeWindowCommand(event.payload);
    }).then((un) => {
      if (disposed) un();
      else unlisten = un;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- editor 就绪后仅需注册一次；命令处理依赖主窗口稳定引用
  }, [editor]);

  // 外部 Markdown 变化（切换条目 / 外部落盘）→ 同步进编辑器（跳过自身回写）
  useEffect(() => {
    if (!editor) return;
    // 自己输入触发的 value 变化，跳过同步，避免 setContent 重置光标
    if (isInternalUpdate.current) {
      isInternalUpdate.current = false;
      return;
    }
    const nextHtml = toEditorHtml(value);
    if (nextHtml !== editor.getHTML()) {
      editor.commands.setContent(nextHtml, { emitUpdate: false });
    }
  }, [value, editor]);

  /* eslint-disable react-hooks/exhaustive-deps --
     value 是有意为之的依赖：它随每次击键更新（onUpdate → onChange → 父组件 state → props），
     作为刷新信号驱动重算 editor.getText()，实现字数/行数实时统计 */
  const wordCount = useMemo(
    () => countMarkdownWords(editor?.getText() ?? ""),
    [editor, value]
  );
  const lineCount = useMemo(
    // getText 默认块间分隔符是 "\n\n"，会把每个段落间多算一个空行（回车一次行号 +2）；
    // 显式改为 "\n" 使 split 后的行数 = 段落数 = 实际行数
    () => (editor?.getText({ blockSeparator: "\n" }) ?? "").split("\n").length,
    [editor, value]
  );
  /* eslint-enable react-hooks/exhaustive-deps */

  const run = (fn: () => void): void => {
    fn();
    editor?.commands.focus();
  };

  /** 清除文字颜色（工具栏“默认”按钮 / 拾色器 allowClear） */
  const clearColor = (): void => {
    editor?.chain().focus().unsetColor().run();
    setColorOpen(false);
  };

  const applyFontSize = (size: string | null): void => {
    if (size) {
      editor?.chain().focus().setMark("textStyle", { fontSize: size }).run();
    } else {
      editor?.chain().focus().setMark("textStyle", { fontSize: null }).run();
    }
  };

  /** 右键图片时尚未形成 NodeSelection，则先选中该图片；已在多选区内则保留原选区 */
  const selectImageAtEvent = (target: EventTarget | null): void => {
    if (!editor || !(target instanceof HTMLElement)) return;
    const img = target.closest("img");
    if (!img || !editor.view.dom.contains(img)) return;

    const domSelection = window.getSelection();
    if (
      domSelection &&
      !domSelection.isCollapsed &&
      domSelection.rangeCount > 0 &&
      domSelection.containsNode(img, true)
    ) {
      return;
    }

    const pos = editor.view.posAtDOM(img, 0);
    const node = editor.state.doc.nodeAt(pos);
    if (node?.type.name !== "image") return;

    const nodeSelection = NodeSelection.create(editor.state.doc, pos);
    if (!editor.state.selection.eq(nodeSelection)) {
      editor.view.dispatch(editor.state.tr.setSelection(nodeSelection));
    }
  };

  /** 取当前 NodeSelection 中的图片快照；非图片选区返回 null */
  const getSelectedImage = (): CtxSelectedImage | null => {
    if (!editor) return null;
    const { selection } = editor.state;
    if (
      !(selection instanceof NodeSelection) ||
      selection.node.type.name !== "image"
    ) {
      return null;
    }

    const src = String(selection.node.attrs.src ?? "");
    if (!src) return null;
    const alt = String(selection.node.attrs.alt ?? "");
    const rawTitle = selection.node.attrs.title;
    const title = rawTitle ? String(rawTitle) : undefined;
    return {
      src,
      alt,
      title,
      markdown: imageToMarkdown(src, alt, title),
    };
  };

  /** 取当前编辑器选区纯文本（比 window.getSelection 更可靠，且不依赖焦点状态） */
  const getSelectedText = (): string => {
    if (!editor) return "";
    const { selection } = editor.state;
    if (selection instanceof NodeSelection) {
      if (selection.node.type.name === "image") {
        return imageToMarkdown(
          String(selection.node.attrs.src ?? ""),
          String(selection.node.attrs.alt ?? "")
        );
      }
      return selection.node.textContent;
    }
    const { from, to } = selection;
    if (from === to) return "";
    return editor.state.doc.textBetween(from, to, "\n");
  };

  /** 复制：图片写系统位图/Markdown，文本写入剪贴板（Tauri 走插件，网页兜底 Clipboard API） */
  const copySelection = async (): Promise<void> => {
    const image = getSelectedImage();
    if (image) {
      await writeClipboardImage(image.src, image.markdown);
      return;
    }

    const text = getSelectedText();
    if (!text) return;
    await writeClipboardText(text);
  };

  /** 剪切：复制成功后删除编辑器内选区，写入失败则不删除 */
  const cutSelection = async (): Promise<void> => {
    const image = getSelectedImage();
    if (image) {
      if (await writeClipboardImage(image.src, image.markdown)) {
        editor?.chain().focus().deleteSelection().run();
      }
      return;
    }

    const text = getSelectedText();
    if (!text) return;
    if (await writeClipboardText(text)) {
      editor?.chain().focus().deleteSelection().run();
    }
  };

  /** 粘贴：优先文本/Markdown，其次剪贴板位图（Tauri 走插件，网页兜底 Clipboard API） */
  const pasteFromClipboard = async (): Promise<void> => {
    const text = await readClipboardText();
    if (text) {
      // Markdown 文本 → 先解析为 HTML 再插入，落成真实节点（直接 insertContent 会被当纯文本，星号井号原样显示）
      if (looksLikeMarkdown(text)) {
        editor?.chain().focus().insertContent(toEditorHtml(text)).run();
        return;
      }
      editor?.chain().focus().insertContent(text).run();
      return;
    }

    const imageSrc = await readClipboardImageDataUrl();
    if (imageSrc) {
      editor?.chain().focus().setImage({ src: imageSrc }).run();
    }
  };

  const onImageFile = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      editor
        ?.chain()
        .focus()
        .setImage({ src: reader.result as string })
        .run();
    };
    reader.readAsDataURL(file);
  };

  const toolActive = (name: string): boolean => editor?.isActive(name) ?? false;
  const headingActive = (level: number): boolean =>
    editor?.isActive("heading", { level }) ?? false;

  /**
   * 当前文字颜色（拾色器初始值）：优先取显式设置的 textStyle 颜色，否则取渲染后的
   * 继承文字色（随主题变化）。返回值始终是不透明颜色——「无颜色」若以 undefined
   * 传给 disabledAlpha 的拾色器，antd 会按 alpha=0 处理并打 dev 警告。
   */
  const currentTextColor = (): string => {
    const explicit = editor?.getAttributes("textStyle").color as
      | string
      | undefined;
    if (explicit) return explicit;
    const root = editorRef.current;
    const inherited = root ? getComputedStyle(root).color : "";
    return inherited || DEFAULT_PICKER_COLOR;
  };

  /** 顶部工具条按钮（含特殊渲染项：type=color 渲染 antd 拾色器，type=clear 渲染清除按钮） */
  const triggerFileInput = (): void => {
    fileInputRef.current?.click();
  };
  /** 把 PNG（新画导出或已有涂鸦原图）插入光标处（与插入图片共用 Image 扩展） */
  const insertDoodleImage = (src: string): void => {
    editor?.chain().focus().setImage({ src }).run();
    setDoodleOpen(false);
  };
  const insertDoodle = (): void => {
    if (doodleTab === "pick") {
      const picked = doodleTargets.find((item) => item.id === doodlePickId);
      if (!picked?.content) return;
      insertDoodleImage(picked.content);
      return;
    }
    if (!doodleData) return;
    insertDoodleImage(doodleData);
  };
  const tools: Array<{
    key: string;
    title: string;
    label?: React.ReactNode;
    active?: boolean;
    onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void;
    type?: "button" | "color" | "clear";
  }> = [
    {
      key: "undo",
      title: "撤销",
      label: <UndoOutlined />,
      onClick: () => run(() => editor?.commands.undo()),
    },
    {
      key: "redo",
      title: "重做",
      label: <RedoOutlined />,
      onClick: () => run(() => editor?.commands.redo()),
    },
    {
      key: "h1",
      title: "一级标题",
      label: "H1",
      active: headingActive(1),
      onClick: () =>
        run(() => editor?.chain().focus().toggleHeading({ level: 1 }).run()),
    },
    {
      key: "h2",
      title: "二级标题",
      label: "H2",
      active: headingActive(2),
      onClick: () =>
        run(() => editor?.chain().focus().toggleHeading({ level: 2 }).run()),
    },
    {
      key: "h3",
      title: "三级标题",
      label: "H3",
      active: headingActive(3),
      onClick: () =>
        run(() => editor?.chain().focus().toggleHeading({ level: 3 }).run()),
    },
    {
      key: "bold",
      title: "加粗",
      label: <BoldOutlined />,
      active: toolActive("bold"),
      onClick: () => run(() => editor?.chain().focus().toggleBold().run()),
    },
    {
      key: "italic",
      title: "斜体",
      label: <ItalicOutlined />,
      active: toolActive("italic"),
      onClick: () => run(() => editor?.chain().focus().toggleItalic().run()),
    },
    {
      key: "strike",
      title: "删除线",
      label: <StrikethroughOutlined />,
      active: toolActive("strike"),
      onClick: () => run(() => editor?.chain().focus().toggleStrike().run()),
    },
    {
      key: "underline",
      title: "下划线",
      label: <UnderlineOutlined />,
      active: toolActive("underline"),
      onClick: () => run(() => editor?.chain().focus().toggleUnderline().run()),
    },
    {
      key: "bullet",
      title: "无序列表",
      label: <UnorderedListOutlined />,
      active: toolActive("bulletList"),
      onClick: () =>
        run(() => editor?.chain().focus().toggleBulletList().run()),
    },
    {
      key: "ordered",
      title: "有序列表",
      label: <OrderedListOutlined />,
      active: toolActive("orderedList"),
      onClick: () =>
        run(() => editor?.chain().focus().toggleOrderedList().run()),
    },
    {
      key: "quote",
      title: "引用",
      label: "❝",
      active: toolActive("blockquote"),
      onClick: () =>
        run(() => editor?.chain().focus().toggleBlockquote().run()),
    },
    {
      key: "code",
      title: "代码块",
      label: <CodeOutlined />,
      active: toolActive("codeBlock"),
      onClick: () => run(() => editor?.chain().focus().toggleCodeBlock().run()),
    },
    {
      key: "table",
      title: "插入表格",
      label: <TableOutlined />,
      active: toolActive("table"),
      onClick: () =>
        run(() =>
          editor
            ?.chain()
            .focus()
            .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
            .run()
        ),
    },
    {
      key: "emoji",
      title: "插入表情",
      label: <SmileOutlined />,
      active: !!emojiAnchor,
      onClick: (event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        setEmojiAnchor({
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        });
      },
    },
    {
      key: "image",
      title: "插入图片（也可 Ctrl+V 粘贴）",
      label: <PictureOutlined />,
      onClick: triggerFileInput,
    },
    // 无可引用清单（如小窗编辑态）时不显示，避免死入口
    ...(linkTargets.length > 0
      ? [
          {
            key: "noteLink",
            title: "插入便签引用（[[标题]]，点击可互相跳转）",
            label: <LinkOutlined />,
            active: noteLinkOpen,
            onClick: () => {
              setNoteLinkDraft(undefined);
              setNoteLinkOpen(true);
            },
          },
        ]
      : []),
    {
      key: "doodle",
      title: "插入涂鸦（新画或选已有）",
      label: <EditOutlined />,
      onClick: () => {
        setDoodleTab("draw");
        setDoodleData("");
        setDoodlePickId(undefined);
        setDoodleOpen(true);
      },
    },
    { key: "color", type: "color", title: "文字颜色（antd 拾色器）" },
    { key: "clearColor", type: "clear", title: "清除文字颜色" },
  ];

  return (
    <div className="md-editor" ref={editorRef} data-tauri-drag-region="false">
      <div className="md-editor-bar">
        <div className="md-editor-tools">
          {/* oxlint-disable react/refs -- tools 数组在渲染期构建，其中 onClick 回调仅在用户点击时读取 ref（触发文件选择），并非渲染期访问 */}
          {tools.map((tool) => {
            // 特殊渲染：antd 拾色器
            if (tool.type === "color") {
              return (
                <ColorPicker
                  key={tool.key}
                  open={colorOpen}
                  onOpenChange={(open) => {
                    setColorOpen(open);
                    if (open) {
                      setColorValue(currentTextColor());
                    }
                  }}
                  value={colorValue}
                  format="hex"
                  disabledAlpha
                  allowClear
                  presets={[
                    { label: "常用色", colors: FONT_COLORS.map((c) => c.value) },
                    { label: "标准色", colors: STANDARD_COLORS },
                  ]}
                  onChange={(value) => {
                    if (value.cleared) {
                      editor?.commands.unsetColor();
                      return;
                    }
                    const hex = value.toHexString();
                    setColorValue(hex);
                    editor?.commands.setColor(hex);
                  }}
                  onChangeComplete={(value) => {
                    if (value.cleared) {
                      editor?.chain().focus().unsetColor().run();
                    } else {
                      editor
                        ?.chain()
                        .focus()
                        .setColor(value.toHexString())
                        .run();
                    }
                    setColorOpen(false);
                  }}
                  onClear={clearColor}
                >
                  <button
                    type="button"
                    className={`md-tool md-color-trigger${
                      colorOpen ? " active" : ""
                    }`}
                    title={tool.title}
                    onMouseDown={(event) => event.preventDefault()}
                  >
                    A
                  </button>
                </ColorPicker>
              );
            }
            // 特殊渲染：清除文字颜色
            if (tool.type === "clear") {
              return (
                <button
                  key={tool.key}
                  type="button"
                  className="md-color-clear"
                  title={tool.title}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={clearColor}
                >
                  默认
                </button>
              );
            }
            // 普通按钮
            return (
              <button
                key={tool.key}
                type="button"
                className={`md-tool${tool.active ? " active" : ""}`}
                title={tool.title}
                onMouseDown={(event) => event.preventDefault()}
                onClick={tool.onClick}
              >
                {tool.label}
              </button>
            );
          })}
          {/* oxlint-enable react/refs */}
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          style={{ display: "none" }}
          onChange={onImageFile}
        />
      </div>

      <div
        className="md-editor-body"
        onClick={handleBodyClick}
        onContextMenu={handleContextMenu}
      >
        <EditorContent editor={editor} />
      </div>

      <div className="md-editor-status">
        <span>Markdown</span>
        <span>
          {wordCount} 字 · {lineCount} 行
        </span>
      </div>

      {/* 右键上下文菜单 - 挂载到 body，不被编辑器容器的 overflow 截断
          （浏览器环境回退为页面内菜单；Tauri 环境为独立菜单窗口，功能与样式完全一致） */}
      {ctxMenu &&
        createPortal(
          <>
            <div
              className="md-ctx-mask"
              onClick={closeCtxMenu}
              onContextMenu={(e) => {
                e.preventDefault();
                closeCtxMenu();
              }}
            />
            <ContextMenuPanel
              active={{
                bold: toolActive("bold"),
                strike: toolActive("strike"),
                italic: toolActive("italic"),
                underline: toolActive("underline"),
              }}
              colorValue={currentTextColor()}
              style={{ top: ctxMenu.top, left: ctxMenu.left }}
              onAction={handleInPageAction}
            />
          </>,
          document.body
        )}

      {/* 表情选择面板（portal 到 body，独立于右键菜单） */}
      <EmojiPicker
        anchor={emojiAnchor}
        onClose={() => setEmojiAnchor(null)}
        onPick={insertEmoji}
      />


      {/* 插入涂鸦：页签切换「画新涂鸦」（详情画板）/「选已有涂鸦」（涂鸦条目缩略图网格），
          插入时都以 PNG 图片加入正文 */}
      <Modal
        open={doodleOpen}
        onCancel={() => setDoodleOpen(false)}
        title="插入涂鸦"
        centered
        width="min(560px, calc(100vw - 24px))"
        okText="插入"
        cancelText="取消"
        okButtonProps={{
          disabled: doodleTab === "pick" ? !doodlePickId : !doodleData,
        }}
        onOk={insertDoodle}
        destroyOnHidden
      >
        {doodleTargets.length > 0 && (
          <Segmented
            block
            className="mb-2"
            value={doodleTab}
            options={[
              { label: "画新涂鸦", value: "draw" },
              { label: `选已有涂鸦（${doodleTargets.length}）`, value: "pick" },
            ]}
            onChange={(v) => setDoodleTab(v as "draw" | "pick")}
          />
        )}
        {doodleTab === "draw" ? (
          <>
            <div className="flex flex-col" style={{ height: "min(400px, 55vh)" }}>
              <DoodleBoard value="" onChange={setDoodleData} />
            </div>
            <div className="mt-1 text-[11px] leading-snug text-[var(--text-muted)]">
              画好后点「插入」，涂鸦会以图片形式加入正文。
            </div>
          </>
        ) : doodleTargets.length > 0 ? (
          <div
            className="grid grid-cols-3 gap-2 overflow-y-auto"
            style={{ maxHeight: "min(400px, 55vh)" }}
          >
            {doodleTargets.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setDoodlePickId(item.id)}
                className={`flex flex-col gap-1 rounded-lg border border-solid p-1.5 transition ${
                  doodlePickId === item.id
                    ? "border-[var(--note)] bg-[var(--hover-fill)]"
                    : "border-[var(--border)] hover:border-[var(--note)]"
                }`}
              >
                <img
                  src={item.content}
                  alt={item.title || "手写涂鸦"}
                  draggable={false}
                  className="h-[110px] w-full rounded bg-[var(--hover-fill)] object-contain"
                />
                <span className="truncate text-center text-[11px] leading-[16px] text-[var(--text)]">
                  {item.title || "无标题"}
                </span>
              </button>
            ))}
          </div>
        ) : (
          <div className="flex h-[160px] flex-col items-center justify-center gap-1 text-[12px] text-[var(--text-muted)]">
            <span>还没有可用的涂鸦条目</span>
            <span>切换到「画新涂鸦」现场画一个吧</span>
          </div>
        )}
      </Modal>

      {/* 插入便签引用：选便签 → 光标处插入 [[标题]]；展示态渲染为可点击胶囊（双向链接） */}
      <Modal
        open={noteLinkOpen}
        onCancel={() => setNoteLinkOpen(false)}
        title="插入便签引用"
        centered
        width={320}
        okText="插入"
        cancelText="取消"
        okButtonProps={{ disabled: !noteLinkDraft }}
        onOk={() => {
          const target = linkTargets.find((item) => item.id === noteLinkDraft);
          if (!target) return;
          editor
            ?.chain()
            .focus()
            .insertContent([
              { type: "noteMentionRef", attrs: { title: target.title } },
              { type: "text", text: " " },
            ])
            .run();
          setNoteLinkOpen(false);
        }}
        destroyOnHidden
      >
        <Select
          className="w-full"
          placeholder="选择要引用的便签"
          value={noteLinkDraft}
          onChange={(value) => setNoteLinkDraft(value)}
          options={linkTargets.map((item) => ({
            value: item.id,
            label: item.title,
          }))}
          showSearch
          optionFilterProp="label"
          notFoundContent="暂无其他便签"
        />
      </Modal>
    </div>
  );
}
