import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  App as AntdApp,
  Alert,
  Button,
  Badge,
  Checkbox,
  Modal,
  Drawer,
  Popconfirm,
} from "antd";
import {
  AppstoreOutlined,
  PlusOutlined,
  RestOutlined,
  UnorderedListOutlined,
} from "@ant-design/icons";
import { Sparkles } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEntryStore } from "./store/useEntryStore";
import { useWindowStore } from "./store/useWindowStore";
import { useThemeStore } from "./store/useThemeStore";
import { useAssistantStore } from "./store/useAssistantStore";
import { useUiStore } from "./store/useUiStore";
import { useViewport } from "./hooks/useViewport";
import {
  applyAlwaysOnTop,
  currentWorkArea,
  getBounds,
  isMaximized,
  isMinimized,
  isProgrammaticMoveRecent,
  isCursorInsideWindow,
  isStorableBounds,
  loadBoundsFromStorage,
  onWindowMoved,
  onWindowResized,
  restoreBounds,
  saveBoundsToStorage,
} from "./window/tauriWindow";
import {
  acquireExpandLock,
  collapseToStripAnimated,
  detectDockEdge,
  detectDockTarget,
  EXPAND_SETTLE_MS,
  isCollapsedStrip,
  recedeStripForExpand,
  releaseExpandLock,
  unpinStrip,
} from "./window/edgeDock";
import { prewarmCtxMenuWindow } from "./window/ctxMenuWindow";
import {
  SPOTLIGHT_CREATE_EVENT,
  SPOTLIGHT_JUMP_EVENT,
  hideSpotlightWindow,
  prewarmSpotlightWindow,
  toggleSpotlightWindow,
} from "./window/spotlightWindow";
import {
  NOTE_WINDOW_OPEN_REF_EVENT,
  NOTE_WINDOW_PATCH_EVENT,
  NOTE_WINDOW_PATCH_RESULT_EVENT,
  NOTE_WINDOW_REMOVE_EVENT,
  closeNoteWindow,
  getOpenNoteIds,
  restoreNoteWindows,
  syncNoteWindow,
} from "./window/noteWindow";
import { jumpToEntry, resolveNoteRefByTitle } from "./utils/noteLinks";
import { isPseudoMaximized } from "./window/maximize";
import {
  loadCloseBehavior,
  saveCloseBehavior,
  type CloseBehavior,
} from "./window/closeBehavior";
import { toMinuteStart } from "./utils/format";
import { ENTRY_KIND_COLOR, ENTRY_KIND_LABEL } from "./utils/entryLabels";
import { startReminderScheduler } from "./reminder/scheduler";
import { startSummaryScheduler } from "./services/dailySummary";
import { isTauriRuntime } from "./repository";
import { resetDatabaseCache } from "./repository/db";
import { EntryWriteError, isEntryWriteError } from "./repository/errors";
import { flushActiveEditor } from "./editor/editorRegistry";
import type { AlarmItem, Entry, EntryKind, NewEntryInput, TodoEntry } from "./types/entry";
import type { EntryTemplate } from "./types/template";
import { buildTemplateInput } from "./services/entryTemplates";
import { TitleBar } from "./components/TitleBar";
import { usePomodoro } from "./hooks/usePomodoro";
import { CategoryTabs } from "./components/CategoryTabs";
import { SearchBar } from "./components/SearchBar";
import { EntryList } from "./components/EntryList";
import { DetailPane } from "./components/DetailPane";
import { DockBar } from "./components/DockBar";
import { FocusReviewDialog } from "./components/FocusReviewDialog";
import { CalendarPane } from "./components/CalendarPane";
import { CreateKindDialog } from "./components/CreateKindDialog";
import { TrashPane } from "./components/TrashPane";
import { AssistantPanel } from "./components/AssistantPanel";
import {
  readTrashAutoCleanEnabled,
  TRASH_RETENTION_DAYS,
} from "./utils/trashAutoClean";

/** 移动事件停止多久后再判定贴边收纳，避免读到拖拽中的旧坐标 */
const DOCK_DEBOUNCE_MS = 160;

/** 本程序下发位置/尺寸后的忽略窗口（毫秒）：这段时间内的移动事件视为自己造成的，不做收纳判定 */
const PROGRAMMED_MOVE_MS = 900;

/** 指针离开窗口后延迟收回窄条（毫秒）：吸收擦过边缘阴影的瞬时移出，指针回到窗口即取消 */
const DOCK_LEAVE_COLLAPSE_MS = 320;

/** 托盘单击去抖窗口（毫秒）：双击会产生连续两次 Click + 一次 DoubleClick，
 *  窗口内的第二次 Click 在此忽略，交给 DoubleClick 分支统一「显示 + 展开」，
 *  否则表现为 折→展→折 来回闪 */
const TRAY_TOGGLE_DEBOUNCE_MS = 300;

/** antd 主题主色统一为 MEMORA 品牌色；分类色只用于 --kind-accent 局部点缀 */
const KIND_COLOR = ENTRY_KIND_COLOR;

/** 窄屏视图切换选项：网格 / 列表 */
const ENTRY_VIEW_OPTIONS = [
  { value: "grid", label: "网格视图", icon: <AppstoreOutlined /> },
  { value: "list", label: "列表视图", icon: <UnorderedListOutlined /> },
] as const;

/** 废纸篓计数徽标：固定正圆，两位数起缩小字号避免被数字撑成椭圆 */
const trashBadgeStyles = (count: number) => ({
  indicator: {
    width: 16,
    height: 16,
    lineHeight: "16px",
    paddingInline: 0,
    borderRadius: "50%",
    fontSize: count > 9 ? 9 : 10,
  },
});

/** 暗色玻璃变体 CSS 变量已收敛到 styles/memora-bridge.css，由 data-theme 驱动 */

export default function App() {
  // 使用 Context 版 message，提示可继承动态主题（静态 message 拿不到 ConfigProvider）
  const { message } = AntdApp.useApp();
  const docked = useWindowStore((state) => state.docked);
  // 收纳出场动画进行中：仍渲染主界面（播放 dock-out-*），播完才换窄条
  const collapsing = useWindowStore((state) => state.collapsing);
  const dockedEdge = useWindowStore((state) => state.dockedEdge);
  // 主界面滑入方向提示（托盘/快捷键展开时 dockedEdge 已清空，据此仍播放滑入动画）
  const slideFromEdge = useWindowStore((state) => state.slideFromEdge);
  const currentKind = useEntryStore((state) => state.currentKind);
  const filter = useEntryStore((state) => state.filter);
  const view = useEntryStore((state) => state.view);
  const entries = useEntryStore((state) => state.entries);
  const initialized = useEntryStore((state) => state.initialized);
  const trash = useEntryStore((state) => state.trash);
  const moveToTrash = useEntryStore((state) => state.moveToTrash);
  const selectedId = useEntryStore((state) => state.selectedId);
  const setSelectedId = useEntryStore((state) => state.setSelectedId);
  const opacity = useWindowStore((state) => state.opacity);
  const resolvedTheme = useThemeStore((state) => state.resolvedTheme);
  // 窄屏展示偏好（网格 / 列表）；宽屏固定贴纸墙，不读取该偏好
  const entryView = useUiStore((state) => state.entryView);
  const setEntryView = useUiStore((state) => state.setEntryView);
  // 贴纸墙「智能归整」：清空自由摆放坐标，回到默认的最近编辑网格
  const clearWallPositions = useUiStore((state) => state.clearWallPositions);
  // 响应式视口：窄窗口（<620px）切换单栏（列表 ↔ 详情）
  const { isNarrow } = useViewport();
  // 番茄钟状态在 App 顶层常驻持有：收纳窄条态会卸载 TitleBar（提前 return DockBar），
  // 若状态放标题栏，收纳再展开计时会复位；放这里则收纳期间计时继续走
  const pomodoro = usePomodoro();
  // 专注轮结束 → 勾选面板：轮次监听也放在 App 常驻层（TitleBar 收纳期间被卸载，
  // 放那里会导致收纳期间完成的轮次既不弹、展开后也不补弹）。
  // 收纳窄条态只置位不渲染弹窗（窄条宽度弹不开），展开后随主界面补弹
  const [focusReviewOpen, setFocusReviewOpen] = useState(false);
  const linkedTodo = useMemo<TodoEntry | null>(() => {
    const entry = pomodoro.linkedEntryId
      ? entries.find((item) => item.id === pomodoro.linkedEntryId)
      : undefined;
    return entry?.kind === "todo" ? entry : null;
  }, [entries, pomodoro.linkedEntryId]);
  const linkedTodoPending = linkedTodo?.items.some((item) => !item.done) ?? false;
  const completedRoundsRef = useRef(pomodoro.state.rounds);
  useEffect(() => {
    if (pomodoro.state.rounds > completedRoundsRef.current && linkedTodoPending) {
      setFocusReviewOpen(true);
    }
    completedRoundsRef.current = pomodoro.state.rounds;
  }, [pomodoro.state.rounds, linkedTodoPending]);
  // 电脑 / 手机模式切换（窗口跨 620px 断点）的内容过渡：
  // 变更 key 让内容层重挂载并播放一次淡入动画（view-mode-enter），
  // 首次挂载（animKey=0）不加动画类，不影响启动 / 收纳展开的既有动效
  const [modeAnimKey, setModeAnimKey] = useState(0);
  const prevNarrowRef = useRef(isNarrow);
  useEffect(() => {
    if (prevNarrowRef.current === isNarrow) return;
    prevNarrowRef.current = isNarrow;
    setModeAnimKey((key) => key + 1);
  }, [isNarrow]);
  // 窄窗口单栏模式：是否正在查看详情（true 时列表页被详情替换）
  // 详情视图迁移到 useUiStore：AI 便签引用跳转需要同时置位 selectedId 与 detailView
  const detailView = useUiStore((state) => state.detailView);
  const setDetailView = useUiStore((state) => state.setDetailView);
  // 快速记录弹窗（全局快捷键 Ctrl+Shift+N / 标题栏闪电按钮）
  const [quickOpen, setQuickOpen] = useState(false);
  // 「+ 新建」的类型选择弹窗
  const [createOpen, setCreateOpen] = useState(false);
  // 废纸篓视图：开启后左侧列表区域替换为 TrashPane（不持久化，重启回到列表）
  const [trashOpen, setTrashOpen] = useState(false);
  // 数据库只读保护 / 加载失败：保留已有条目并显式提示，不伪装成空列表
  const dbFault = useEntryStore((state) => state.dbFault);
  const loadError = useEntryStore((state) => state.loadError);
  const reminderIssues = useEntryStore((state) => state.reminderIssues);
  // 点 X 的三选一（继续到托盘 / 退出并停止提醒 / 取消），记住后不再弹
  const [closeRequestOpen, setCloseRequestOpen] = useState(false);
  const [rememberClose, setRememberClose] = useState(true);
  const [gateRetrying, setGateRetrying] = useState(false);
  // 到期提醒汇总：启动后只弹一个汇总面板，避免多个置顶弹窗同时出现
  const [overdueItems, setOverdueItems] = useState<
    Array<{ entry: Entry; alarm: AlarmItem }>
  >([]);
  const overdueShownRef = useRef(false);

  // 主题由 useThemeStore 统一解析（浅色 / 深色 / 跟随系统），与背景透明度互不影响；
  // 颜色令牌全部走 CSS（data-theme），这里只按主题决定透明度保底值
  const darkGlass = resolvedTheme === "dark";

  // 分层不透明度：面板跟随滑条，标题结构层与文字衬底保留下限，避免低透明度下失读。
  // 暗色主题深底浅字本身对比度高：下限放宽（0.15/0.2/0.25），透明度随滑条平滑变化；
  // 亮色主题白底深字：保底下限较高（0.3/0.5/0.6），防止低透明度下白底细字失读。
  const panelAlpha = darkGlass
    ? Math.max(opacity, 0.15)
    : Math.max(opacity, 0.3);
  const chromeAlpha = darkGlass
    ? Math.max(opacity, 0.2)
    : Math.max(opacity, 0.5);
  const surfaceAlpha = darkGlass
    ? Math.max(opacity, 0.25)
    : Math.max(opacity, 0.6);
  // AI 面板为覆盖层：保底更高的不透明衬底，避免背后列表文字透过玻璃干扰阅读
  const assistantAlpha = Math.max(chromeAlpha, 0.86);

  // 点 X 的退出语义：先落盘，再按用户选择继续到托盘或退出；取消则什么都不做
  const closeBusyRef = useRef(false);
  const applyCloseBehavior = async (behavior: CloseBehavior): Promise<void> => {
    if (closeBusyRef.current) return;
    closeBusyRef.current = true;
    try {
      const saved = await flushActiveEditor();
      if (!saved) {
        message.error("当前便签尚未保存，已取消操作。请先处理保存失败。");
        return;
      }
      if (behavior === "tray") {
        await getCurrentWindow().hide();
      } else {
        await invoke("quit_app");
      }
    } catch (error) {
      message.error(
        error instanceof Error ? error.message : "保存失败，已取消操作"
      );
    } finally {
      closeBusyRef.current = false;
    }
  };

  const handleCloseRequested = async (): Promise<void> => {
    const remembered = loadCloseBehavior();
    if (remembered) {
      await applyCloseBehavior(remembered);
      return;
    }
    setRememberClose(true);
    setCloseRequestOpen(true);
  };

  const handleCloseChoice = async (behavior: CloseBehavior): Promise<void> => {
    if (rememberClose) saveCloseBehavior(behavior);
    setCloseRequestOpen(false);
    await applyCloseBehavior(behavior);
  };

  // 分类主题色同步到 :root：下拉/弹窗等 portal 元素在 main 外，取不到 main 内联的 --kind-accent。
  // 计算逻辑与渲染层 kindClass 保持一致（显式选中 → 第一条兜底 → currentKind）
  useEffect(() => {
    const kind =
      (selectedId && entries.find((entry) => entry.id === selectedId)?.kind) ||
      entries[0]?.kind ||
      currentKind;
    document.documentElement.style.setProperty(
      "--kind-accent",
      KIND_COLOR[kind]
    );
  }, [selectedId, currentKind, entries]);

  // 预热 Markdown 右键菜单 / 快捷搜索窗口：启动稳定后隐藏创建一次，首次唤起也无需等待窗口加载。
  // Rust 数据加载不依赖页面，故延时创建，避免与首屏渲染争抢资源。
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const timer = window.setTimeout(prewarmCtxMenuWindow, 1200);
    const timer2 = window.setTimeout(prewarmSpotlightWindow, 1800);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(timer2);
    };
  }, []);

  // 便签小窗数据同步：entries 任意变化（含小窗自身补丁回写）即把对应条目
  // 最新值推给已打开的小窗；条目消失（移入废纸篓 / 彻底删除）时销毁其小窗
  useEffect(() => {
    if (!isTauriRuntime()) return;
    for (const id of getOpenNoteIds()) {
      const entry = entries.find((item) => item.id === id);
      if (entry) void syncNoteWindow(entry);
      else void closeNoteWindow(id);
    }
  }, [entries]);

  // 启动数据加载完成后重开上次会话遗留的便签小窗（条目已删除的自动清理）
  useEffect(() => {
    if (!initialized || !isTauriRuntime()) return;
    void restoreNoteWindows();
  }, [initialized]);

  // 启动后到期提醒汇总：只弹一个面板列出全部已到期项，用户逐条查看 / 处理
  useEffect(() => {
    if (!initialized || overdueShownRef.current) return;
    overdueShownRef.current = true;
    const now = Date.now();
    const items: Array<{ entry: Entry; alarm: AlarmItem }> = [];
    for (const entry of entries) {
      if (entry.kind !== "reminder" || entry.done) continue;
      for (const alarm of entry.alarms) {
        if (!alarm.notified && alarm.remindAt <= now) {
          items.push({ entry, alarm });
        }
      }
    }
    if (items.length > 0) setOverdueItems(items);
  }, [initialized, entries]);

  useEffect(() => {
    // 启动时加载本机条目 + 废纸篓计数（角标展示）
    // loadAll 内部吞掉异常且不置 initialized，这里据实判定成败供启动页收尾
    const dataReady = useEntryStore
      .getState()
      .loadAll()
      .then(() =>
        useEntryStore.getState().initialized
          ? null
          : "本地便签数据读取失败，界面可能为空。可在设置 → 数据管理中恢复备份后重启。",
      );
    // 废纸篓计数加载后执行自动清理（deletedAt 超过保留期的彻底删除，开关默认开）
    void useEntryStore
      .getState()
      .loadTrash()
      .then(() => {
        if (!readTrashAutoCleanEnabled()) return;
        return useEntryStore
          .getState()
          .purgeExpiredTrash(TRASH_RETENTION_DAYS)
          .catch((error) => {
            console.error("废纸篓自动清理失败", error);
          });
      });
    // 启动到期提醒轮询，返回的清理函数随组件卸载执行
    const stopScheduler = startReminderScheduler();
    // 启动 AI 日/周总结调度器（内部 30s 轮询，未开启时每轮空转）
    const stopSummary = startSummaryScheduler();
    // 恢复上次保存的置顶状态；背景透明度由 CSS 变量直接生效
    void applyAlwaysOnTop(useWindowStore.getState().alwaysOnTop);
    // 首次启动按配置默认尺寸（422×540）打开；之后每次启动恢复上次会话保存的尺寸/位置
    // （仅自由悬浮态；收纳窄条不恢复，避免被吸附坐标干扰）。
    // 透明窗口最大化渲染异常（任务栏有图标但界面空白）：
    // 若上次退出/双击拖拽区后窗口处于最大化，启动时统一还原为普通尺寸。
    // Rust 启动时已斗篷窗口（防 WebView2 首帧前白屏）：这里等位置恢复、
    // 最大化还原完成后再揭开——窗口出现时已在本该出现的位置且首帧就绪，
    // 无白屏也无位置跳变；5 秒兜底由 Rust 侧负责
    if (isTauriRuntime()) {
      void invoke("splash_report", {
        progress: 0.8,
        status: "正在读取本地便签…",
      }).catch(() => undefined);
      const ready = (async () => {
        const savedBounds = loadBoundsFromStorage();
        if (savedBounds) await restoreBounds(savedBounds);
        const maximized = await getCurrentWindow()
          .isMaximized()
          .catch(() => false);
        if (maximized) await getCurrentWindow().unmaximize();
      })();
      void ready
        .catch(() => undefined)
        .then(() => invoke("set_window_cloaked", { cloaked: false }))
        // 启动页在主窗口揭开且数据落地后才关闭：早关会露出仍在斗篷中的空窗
        .then(async () => {
          const error = await dataReady;
          await invoke("splash_finish", { error });
        })
        .catch(() => undefined);
    }

    let disposed = false;
    let dockTimer: number | undefined;
    let detachMoved: () => void = () => undefined;
    let detachResized: () => void = () => undefined;
    let detachOpenNote: () => void = () => undefined;
    let detachTrayCreate: () => void = () => undefined;
    let detachTrayAssistant: () => void = () => undefined;
    let detachTrayToggle: () => void = () => undefined;
    let detachSecondInstance: () => void = () => undefined;
    let detachQuickCapture: () => void = () => undefined;
    let detachToggleWindow: () => void = () => undefined;
    let detachWindowShown: () => void = () => undefined;
    let detachSpotlight: () => void = () => undefined;
    let detachSpotlightJump: () => void = () => undefined;
    let detachSpotlightCreate: () => void = () => undefined;
    let detachNotePatch: () => void = () => undefined;
    let detachNoteRemove: () => void = () => undefined;
    let detachNoteOpenRef: () => void = () => undefined;
    let detachFocusShown: () => void = () => undefined;
    let detachCloseRequest: () => void = () => undefined;

    // 收纳窄条态不渲染列表与弹窗：托盘 / 提醒唤起前先展开回普通窗口。
    // drawer 式展开：窄条先滑进边缘收起（同时保证撑窗瞬间上一帧全透明防闪），
    // 窗口原子撑大后主界面从同侧滑入。先撑窗口再换界面——反过来的话，
    // 撑开失败时就变成「主界面画在窄条宽度的窗口里」的挤扁状态。
    // 返回 Promise：托盘单击的「隐藏+收纳」分支要等展开完成后再 show，
    // 避免窄条先闪一帧；其余调用方保持 fire-and-forget 不受影响
    const expandIfDocked = (): Promise<void> => {
      if (!acquireExpandLock()) return Promise.resolve();
      return (async () => {
        try {
          let winState = useWindowStore.getState();
          let edge = winState.dockedEdge;
          let docked = winState.docked;
          // 状态自愈：展开/收纳竞态可能留下「窗口已是窄条尺寸、docked 却是 false」
          // 的脏状态（表现为贴边后便签消失、显示主窗口也无反应）。
          // 按当前几何重建收纳会话再展开；正常尺寸的窗口不命中此分支，行为不变
          if (!docked) {
            const bounds = await getBounds();
            const area = await currentWorkArea();
            const stripShaped =
              !!bounds &&
              (isCollapsedStrip(bounds, "left") ||
                isCollapsedStrip(bounds, "top"));
            if (bounds && area && stripShaped) {
              const detected = detectDockEdge(bounds, area);
              edge =
                detected ??
                (isCollapsedStrip(bounds, "left") ? "left" : "top");
              docked = true;
              useWindowStore.getState().setDock(edge, bounds, true);
              winState = useWindowStore.getState();
            } else if (bounds && area) {
              // 窗口整个落在工作区外（收纳/竞态残留）：夹回可见区即完成「重新显示」
              const outside =
                bounds.x + bounds.width <= area.x ||
                bounds.x >= area.x + area.width ||
                bounds.y + bounds.height <= area.y ||
                bounds.y >= area.y + area.height;
              if (outside) {
                await restoreBounds(bounds, EXPAND_SETTLE_MS);
                return;
              }
            }
          }
          if (!docked) return;
          if (edge) await recedeStripForExpand(edge);
          const bounds = winState.restoredBounds ?? (await getBounds());
          // restoreBounds 回读确认窗口真的撑开了才换界面：撑不开就恢复窄条，
          // 否则主界面会画在窄条宽度的窗口里，挤成一条没法操作
          if (bounds && (await restoreBounds(bounds, EXPAND_SETTLE_MS))) {
            // 结束收纳会话（鼠标移出不再收回），但保留滑入方向供主界面播放动画
            winState.setSlideFrom(edge);
            winState.clearDock();
            window.setTimeout(
              () => useWindowStore.getState().setSlideFrom(null),
              600,
            );
          } else {
            unpinStrip();
          }
        } finally {
          releaseExpandLock();
        }
      })();
    };

    // 提醒弹窗「进入便签」：主窗口聚焦，选中对应条目并切到该分类；收纳态先展开
    if (isTauriRuntime()) {
      const promise = listen<{ entryId: string; alarmId?: string }>(
        "reminder:open-note",
        (event) => {
          const { entryId } = event.payload;
          const entryState = useEntryStore.getState();
          const entry = entryState.entries.find((item) => item.id === entryId);
          if (entry) {
            entryState.setFilter(entry.kind);
            entryState.setSelectedId(entryId);
          }
          expandIfDocked();
          void getCurrentWindow().setFocus();
        }
      );
      promise.then((detach) => {
        detachOpenNote = detach;
      });
    }

    // 托盘菜单「新建便签」：主窗口已由 Rust 显示聚焦，前端弹出类型选择弹窗
    if (isTauriRuntime()) {
      const trayPromise = listen("tray:create-entry", () => {
        expandIfDocked();
        setCreateOpen(true);
      });
      trayPromise.then((detach) => {
        detachTrayCreate = detach;
      });
      // 托盘菜单「AI 助手」：主窗口已由 Rust 显示聚焦，前端打开助手面板
      const trayAssistantPromise = listen("tray:open-assistant", () => {
        expandIfDocked();
        useAssistantStore.getState().openPanel();
      });
      trayAssistantPromise.then((detach) => {
        detachTrayAssistant = detach;
      });
      // 托盘左键单击（任务栏图标）：显示/隐藏切换的判定挪到前端——
      // 只有前端知道收纳态，收纳时点击图标应弹出展开而不是把窄条隐藏掉
      let lastToggleAt = 0;
      const trayTogglePromise = listen("tray:toggle-main", async () => {
        // 双击去抖：第二次 Click 在窗口内忽略，由 DoubleClick 分支统一显示+展开
        const now = Date.now();
        if (now - lastToggleAt < TRAY_TOGGLE_DEBOUNCE_MS) return;
        lastToggleAt = now;
        const winState = useWindowStore.getState();
        const win = getCurrentWindow();
        // 收纳窄条态（含窄条被隐藏的情况）：单击 = 显示 + 自动展开，不做隐藏切换。
        // 隐藏态下先在后台把窗口撑回正常尺寸再 show：直接 show 会让窄条
        // 先闪一帧、随后才被展开替换
        if (winState.docked) {
          await expandIfDocked();
          void win.unminimize();
          void win.show();
          void win.setFocus();
          return;
        }
        // 与原 Rust 侧判定一致：可见性读取失败按可见处理，最小化读取失败按未最小化处理
        const visible = await win.isVisible().catch(() => true);
        const minimized = await win.isMinimized().catch(() => false);
        if (visible && !minimized) {
          void win.hide();
        } else {
          void win.unminimize();
          void win.show();
          void win.setFocus();
          // 窗口若处于「窄条尺寸但 docked=false」的脏状态（展开/收纳竞态残留），
          // 顺带自愈展开；正常尺寸时空操作
          expandIfDocked();
        }
      });
      trayTogglePromise.then((detach) => {
        detachTrayToggle = detach;
      });
      // 单实例二次启动：Rust 已聚焦主窗口，前端兜底再聚焦一次；收纳窄条态先展开
      const secondPromise = listen("app:second-instance", () => {
        expandIfDocked();
        void getCurrentWindow().setFocus();
      });
      secondPromise.then((detach) => {
        detachSecondInstance = detach;
      });
      // 透明无边框窗口在 Windows 上 hide→show 后，WebView2 有时不重绘
      // （窗口已可见但画面空白，任务栏有图标、界面不出现）。
      // 托盘/快捷键/二次启动恢复显示都会带来焦点事件，收到后强制刷新一次合成层。
      const focusPromise = getCurrentWindow().onFocusChanged(
        ({ payload: focused }) => {
          if (!focused) return;
          requestAnimationFrame(() => {
            document.documentElement.style.transform = "translateZ(0)";
            requestAnimationFrame(() => {
              document.documentElement.style.transform = "";
            });
          });
        }
      );
      focusPromise.then((detach) => {
        detachFocusShown = detach;
      });
      // 点 X / Alt+F4：Rust 端拦截后直接隐藏到系统托盘，前端无需处理
      // 全局快捷键唤起快速记录（Rust global-shortcut Ctrl+Shift+N）
      // 收纳窄条态不渲染主界面与弹窗：先展开回普通窗口，quickOpen 状态保留，
      // 展开完成后快速记录弹窗随主界面一起出现
      const quickPromise = listen("global:quick-capture", () => {
        expandIfDocked();
        setQuickOpen(true);
      });
      quickPromise.then((detach) => {
        detachQuickCapture = detach;
      });
      // 全局快捷键 Ctrl+Shift+F：Spotlight 式快捷搜索小窗的显示/隐藏切换
      const spotlightPromise = listen("global:spotlight", () => {
        void toggleSpotlightWindow();
      });
      spotlightPromise.then((detach) => {
        detachSpotlight = detach;
      });
      // 搜索窗口回车/点击：跳转主窗口对应便签（切到该分类、清筛选、进详情）
      const spotlightJumpPromise = listen<{ entryId: string }>(
        SPOTLIGHT_JUMP_EVENT,
        (event) => {
          const { entryId } = event.payload;
          const entryState = useEntryStore.getState();
          const entry = entryState.entries.find((item) => item.id === entryId);
          if (entry) {
            entryState.setFilter(entry.kind);
            entryState.setSearch("");
            entryState.setTagFilter(null);
            entryState.setSelectedId(entryId);
          }
          useUiStore.getState().setDetailView(true);
          expandIfDocked();
          void getCurrentWindow().setFocus();
        }
      );
      spotlightJumpPromise.then((detach) => {
        detachSpotlightJump = detach;
      });
      // 搜索窗口无匹配结果回车：用输入文字新建备忘并进详情
      const spotlightCreatePromise = listen<{ title: string }>(
        SPOTLIGHT_CREATE_EVENT,
        (event) => {
          const title = event.payload.title.trim();
          if (!title) return;
          void useEntryStore
            .getState()
            .addEntry({ title, content: "" }, "note")
            .then((entry) => {
              if (!entry) return;
              const entryState = useEntryStore.getState();
              entryState.setFilter("note");
              entryState.setSearch("");
              entryState.setTagFilter(null);
              entryState.setSelectedId(entry.id);
              useUiStore.getState().setDetailView(true);
              expandIfDocked();
              void getCurrentWindow().setFocus();
            })
            .catch((error) => {
              message.error(
                error instanceof Error ? `新建便签失败：${error.message}` : "新建便签失败"
              );
            });
        }
      );
      spotlightCreatePromise.then((detach) => {
        detachSpotlightCreate = detach;
      });
      // 便签小窗点击正文 [[引用]]：小窗没有全量条目清单，转发到这里按 id/标题解析，
      // 跳转主窗口对应便签并进详情；主窗口可能被隐藏/最小化，先唤起再聚焦
      const noteOpenRefPromise = listen<{ id?: string; title?: string }>(
        NOTE_WINDOW_OPEN_REF_EVENT,
        (event) => {
          const { id, title } = event.payload ?? {};
          let targetId = id ?? "";
          if (!targetId && title) {
            targetId =
              resolveNoteRefByTitle(
                useEntryStore.getState().entries,
                title
              )?.id ?? "";
          }
          if (!targetId) return;
          jumpToEntry(targetId);
          expandIfDocked();
          const win = getCurrentWindow();
          void win.unminimize().catch(() => undefined);
          void win.show();
          void win.setFocus();
        }
      );
      noteOpenRefPromise.then((detach) => {
        detachNoteOpenRef = detach;
      });
      // 便签小窗内编辑回传：DetailPane 网关回传任意 patch，走统一 updateEntry 落盘；
      // 主窗口落盘完成后按 requestId 回执，小窗只有收到成功结果才显示「已保存」
      const notePatchPromise = listen<{
        id: string;
        patch: Partial<Entry>;
        expectedVersion?: number;
        requestId?: string;
        windowLabel?: string;
      }>(NOTE_WINDOW_PATCH_EVENT, (event) => {
        const { id, patch, expectedVersion, requestId, windowLabel } =
          event.payload;
        const target = windowLabel ?? `note-${id}`;
        void (async () => {
          try {
            const stored = await useEntryStore
              .getState()
              .updateEntry(id, patch, expectedVersion);
            if (requestId) {
              await emitTo(target, NOTE_WINDOW_PATCH_RESULT_EVENT, {
                requestId,
                entry: stored,
              }).catch(() => undefined);
            }
          } catch (error) {
            const writeError = isEntryWriteError(error)
              ? error
              : new EntryWriteError(
                  "io",
                  error instanceof Error ? error.message : String(error)
                );
            if (requestId) {
              await emitTo(target, NOTE_WINDOW_PATCH_RESULT_EVENT, {
                requestId,
                code: writeError.code,
                message: writeError.message,
                entry: writeError.latest ?? undefined,
              }).catch(() => undefined);
            }
          }
        })();
      });
      notePatchPromise.then((detach) => {
        detachNotePatch = detach;
      });
      // 便签小窗内发起删除：主窗口移入废纸篓，entries 同步联动关闭小窗
      const noteRemovePromise = listen<{ id: string }>(
        NOTE_WINDOW_REMOVE_EVENT,
        (event) => {
          void useEntryStore
            .getState()
            .moveToTrash(event.payload.id)
            .catch((error) => {
              message.error(
                error instanceof Error ? error.message : "移入废纸篓失败"
              );
            });
        }
      );
      noteRemovePromise.then((detach) => {
        detachNoteRemove = detach;
      });
      // 点 X / Alt+F4：Rust 只拦截并转发，由前端按用户选择继续到托盘或退出
      const closeRequestPromise = listen("app:close-requested", () => {
        void handleCloseRequested();
      });
      closeRequestPromise.then((detach) => {
        detachCloseRequest = detach;
      });
      // 全局快捷键 Ctrl+Shift+Space：窗口可见且聚焦时隐藏；收纳窄条态改为展开
      const togglePromise = listen("global:toggle-window", () => {
        const winState = useWindowStore.getState();
        if (winState.docked) {
          expandIfDocked();
          void getCurrentWindow().setFocus();
          return;
        }
        void getCurrentWindow().hide();
      });
      togglePromise.then((detach) => {
        detachToggleWindow = detach;
      });
      // 窗口隐藏时按下快捷键：Rust 已显示并聚焦，前端负责把收纳窄条展开
      const shownPromise = listen("global:window-shown", () => {
        expandIfDocked();
      });
      shownPromise.then((detach) => {
        detachWindowShown = detach;
      });
    }
    // 网页/预览环境兜底：Ctrl+Shift+N 同样唤起（bu 预览与 Web 兜底仓储可用）
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.ctrlKey || event.metaKey) &&
        event.shiftKey &&
        (event.key === "N" || event.key === "n")
      ) {
        event.preventDefault();
        setQuickOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);

    const scheduleDock = () => {
      window.clearTimeout(dockTimer);
      dockTimer = window.setTimeout(() => {
        const state = useWindowStore.getState();
        if (!state.edgeDocking || state.docked) return;
        // 只看用户拖拽：本程序刚下发过位置/尺寸（悬停展开、启动恢复），
        // 由此产生的移动事件不算「拖到边缘」，否则展开后马上又收回去
        if (isProgrammaticMoveRecent(PROGRAMMED_MOVE_MS)) return;
        void detectDockTarget().then(async (scan) => {
          if (!scan || disposed) return;
          const state = useWindowStore.getState();
          // 停手但没贴边：用户把窗口拖离了边缘，结束收纳会话（此后移出窗口不再收回窄条）
          if (!scan.edge) {
            state.clearDock();
            return;
          }
          // 先置收纳态再缩窗：缩窗触发的 move/resize 事件到达时 docked 已为 true，
          // 既不会把窄条尺寸写进启动恢复存储，也不会再排一轮检测
          // （collapseToStripAnimated 内部先 setDock 再播出场动画、最后缩窗）
          if (useWindowStore.getState().collapsing) return;
          const started = await collapseToStripAnimated(
            scan.edge,
            scan.bounds,
            scan.workArea,
          );
          // 展开流程持锁期间收纳被拒：回滚收纳态，避免「docked=true 但窗口
          // 还是正常尺寸」导致 DockBar 渲染成一大块色板
          if (!started) state.clearDock();
        });
      }, DOCK_DEBOUNCE_MS);
    };

    // 移动：贴边收纳判定 + 保存边界（供下次启动恢复）；收纳窄条态不覆盖保存的位置。
    // 最小化时 Windows 会把窗口矩形挪到屏幕外（-25600）并缩成窄条，这类脏边界既不落盘也不收纳。
    // 双击标题栏的伪最大化（程序化撑满工作区）也不落盘：保持最大化前的矩形，
    // 否则下次启动会恢复成撑满工作区的大窗口
    void onWindowMoved(async (bounds) => {
      if (!isStorableBounds(bounds)) return;
      const area = await currentWorkArea();
      if (!area || !isPseudoMaximized(bounds, area)) {
        if (!useWindowStore.getState().docked) saveBoundsToStorage(bounds);
      }
      scheduleDock();
    }).then((detach) => {
      detachMoved = detach;
    });
    // 尺寸变化：保存边界（供下次启动恢复）。最大化状态落盘会让下次启动恢复成
    // 异常大窗口（透明窗口渲染异常），故最大化时不落盘。
    // WebView2 在程序化改尺寸（IPC 下发）后偶尔不重排：视口停在旧尺寸，
    // 页面元素按错误宽度布局（表现为尺寸突然低于设定值，拖拽边框才恢复）。
    // 这里对每次尺寸变化合并触发一次合成层刷新，等价于拖拽时的强制重排兜底
    let refreshPending = false;
    void onWindowResized(async (bounds) => {
      if (!refreshPending) {
        refreshPending = true;
        requestAnimationFrame(() => {
          document.documentElement.style.transform = "translateZ(0)";
          requestAnimationFrame(() => {
            document.documentElement.style.transform = "";
            refreshPending = false;
          });
        });
      }
      // 最小化检测：Windows 最小化时窗口矩形缩成约 160×28（IsIconic 为真）。
      // 收纳窄条被点任务栏按钮会最小化到屏幕外——这正是「贴边后便签消失」的路径；
      // 按需求改为弹出展开：任务栏点击收纳态便签 = 显示 + 自动展开。
      // 普通窗口的最小化保持系统默认行为，不干预
      if (bounds.width <= 200 && bounds.height <= 60) {
        if (await isMinimized()) {
          if (useWindowStore.getState().docked) {
            void (async () => {
              const win = getCurrentWindow();
              await win.unminimize();
              await expandIfDocked();
              await win.setFocus();
            })();
          }
          return;
        }
      }
      if (!isStorableBounds(bounds)) return;
      if (useWindowStore.getState().docked) return;
      const maximized = await isMaximized();
      // 伪最大化（程序化撑满工作区）同样不落盘，理由同上：保住最大化前的矩形
      const area = await currentWorkArea();
      if (
        !maximized &&
        (!area || !isPseudoMaximized(bounds, area))
      ) {
        saveBoundsToStorage(bounds);
      }
    }).then((detach) => {
      detachResized = detach;
    });

    return () => {
      disposed = true;
      stopScheduler();
      stopSummary();
      window.clearTimeout(dockTimer);
      window.removeEventListener("keydown", onKeyDown);
      detachMoved();
      detachResized();
      detachOpenNote();
      detachTrayCreate();
      detachTrayAssistant();
      detachTrayToggle();
      detachSecondInstance();
      detachQuickCapture();
      detachToggleWindow();
      detachWindowShown();
      detachFocusShown();
      detachSpotlight();
      detachSpotlightJump();
      detachSpotlightCreate();
      detachNotePatch();
      detachNoteRemove();
      detachNoteOpenRef();
      detachCloseRequest();
      void hideSpotlightWindow();
    };
  }, []);

  // 窄条展开后「鼠标移出窗口就收回」：展开时窄条组件已卸载，没人再监听它的 mouseleave，
  // 所以这一半逻辑挂在窗口级——指针离开文档可视区即收回，回到窗口则取消这次收回。
  useEffect(() => {
    if (!dockedEdge || docked) return;
    const root = document.documentElement;
    let timer: number | undefined;
    const cancel = () => {
      if (timer === undefined) return;
      window.clearTimeout(timer);
      timer = undefined;
    };
    const collapse = () => {
      timer = undefined;
      const state = useWindowStore.getState();
      const edge = state.dockedEdge;
      const bounds = state.restoredBounds;
      if (!edge || !bounds || state.docked || !state.edgeDocking) return;
      void (async () => {
        const workArea = await currentWorkArea();
        const latest = useWindowStore.getState();
        // 取工作区期间会话变了（托盘展开、拖离边缘）：不再下发
        if (!workArea || latest.docked || latest.dockedEdge !== edge) return;
        // 收纳出场动画进行中（另一条路径已在收）：不重入
        if (latest.collapsing) return;
        // 伪移出校验：右键菜单等独立子窗口显示在光标处盖住主窗口时，
        // 主窗口也会收到 mouseleave，但光标其实还在窗口矩形内——
        // 此时不收纳（右键菜单操作不影响展开态）；真正把指针移出窗口才收回
        if (await isCursorInsideWindow()) return;
        const started = await collapseToStripAnimated(edge, bounds, workArea);
        // 展开流程持锁期间收纳被拒：回到「已展开、保留会话」的原状态
        if (!started) useWindowStore.getState().setDock(edge, bounds, false);
      })();
    };
    const onLeave = () => {
      cancel();
      timer = window.setTimeout(collapse, DOCK_LEAVE_COLLAPSE_MS);
    };
    root.addEventListener("mouseleave", onLeave);
    root.addEventListener("mouseenter", cancel);
    return () => {
      cancel();
      root.removeEventListener("mouseleave", onLeave);
      root.removeEventListener("mouseenter", cancel);
    };
  }, [dockedEdge, docked]);

  // 选中项由列表派生：显式选中失效（删除 / 外部变更）时自动回落第一条，无需 effect 同步。
  const selectedEntry =
    (selectedId && entries.find((entry) => entry.id === selectedId)) ||
    entries[0] ||
    null;
  // 分类点缀色跟随当前详情条目分类；未选中时跟随最后使用的分类
  const kindClass = selectedEntry ? selectedEntry.kind : currentKind;

  if (docked && !collapsing) return <DockBar />;

  // 新建：弹出类型选择（备忘 / 提醒 / 待办），用户显式选择后创建
  const handleCreate = (): void => {
    setCreateOpen(true);
  };

  // 按选定类型创建并进入详情（窄窗口直接进详情页）
  const handleCreateWithKind = async (kind: EntryKind): Promise<void> => {
    const input: NewEntryInput = { title: "", content: "" };
    if (kind === "reminder")
      input.remindAt = toMinuteStart(Date.now() + 3600_000);
    try {
      const entry = await useEntryStore.getState().addEntry(input, kind);
      setCreateOpen(false);
      if (entry) {
        setSelectedId(entry.id);
        setDetailView(true);
      }
    } catch (error) {
      message.error(
        error instanceof Error ? error.message : "新建便签失败，请重试"
      );
    }
  };

  // 从模板创建：模板服务组装标题（含日期占位符）/正文/子任务/外观，进入详情
  const handleCreateWithTemplate = async (
    template: EntryTemplate
  ): Promise<void> => {
    const { kind, input } = buildTemplateInput(template, Date.now());
    // 模板不携带闹钟时间（时间特异性强）：提醒类模板锚定默认触发时间（现在 + 1 小时）
    if (kind === "reminder") input.remindAt = toMinuteStart(Date.now() + 3600_000);
    try {
      const entry = await useEntryStore.getState().addEntry(input, kind);
      setCreateOpen(false);
      if (entry) {
        setSelectedId(entry.id);
        setDetailView(true);
      }
    } catch (error) {
      message.error(
        error instanceof Error ? error.message : "从模板新建失败，请重试"
      );
    }
  };

  /** 切换 / 离开当前条目之前落盘，失败时保留编辑内容并阻止切换 */
  const guardUnsaved = async (): Promise<boolean> => {
    try {
      const saved = await flushActiveEditor();
      if (!saved) {
        message.error("当前便签尚未保存，已保留编辑内容，请先处理保存失败");
        return false;
      }
      return true;
    } catch (error) {
      message.error(
        error instanceof Error ? error.message : "当前便签保存失败"
      );
      return false;
    }
  };

  // 删除 = 移入废纸篓（软删除），可从废纸篓恢复
  const handleRemove = (id: string): void => {
    void (async () => {
      if (!(await guardUnsaved())) return;
      try {
        await moveToTrash(id);
        setSelectedId(null);
        setDetailView(false);
      } catch (error) {
        message.error(
          error instanceof Error ? error.message : "移入废纸篓失败，请重试"
        );
      }
    })();
  };

  // 打开废纸篓视图：拉取最新内容并退出详情
  const handleOpenTrash = (): void => {
    void (async () => {
      if (!(await guardUnsaved())) return;
      setTrashOpen(true);
      setDetailView(false);
      void useEntryStore.getState().loadTrash();
    })();
  };

  const handleCloseTrash = (): void => {
    setTrashOpen(false);
  };

  const handleEmptyTrash = (): void => {
    void useEntryStore
      .getState()
      .emptyTrash()
      .then(() => message.success("废纸篓已清空"))
      .catch((error) => {
        message.error(
          error instanceof Error ? error.message : "清空废纸篓失败，请重试"
        );
      });
  };

  // 窄窗口：点条目进入详情（宽窗口忽略 detailView，两栏同显）
  const handleSelect = (id: string): void => {
    void (async () => {
      if (!(await guardUnsaved())) return;
      setSelectedId(id);
      setDetailView(true);
    })();
  };

  const handleBackToList = (): void => {
    void (async () => {
      if (!(await guardUnsaved())) return;
      setDetailView(false);
    })();
  };

  // 智能归整：撤销自由摆放，按当前排序（默认最近编辑）重新铺成整齐网格
  const handleTidyWall = (): void => {
    clearWallPositions();
    message.success("已按最近编辑重新归整");
  };

  const retryDbGate = async (): Promise<void> => {
    setGateRetrying(true);
    try {
      resetDatabaseCache();
      await invoke("db_gate_retry");
      await useEntryStore.getState().retryLoad();
    } catch (error) {
      message.error(
        error instanceof Error ? error.message : "重试连接数据库失败"
      );
    } finally {
      setGateRetrying(false);
    }
  };

  const handleOpenOverdue = (entry: Entry): void => {
    setOverdueItems([]);
    useEntryStore.getState().setFilter(entry.kind);
    setSelectedId(entry.id);
    setDetailView(true);
  };

  const handleConfirmOverdue = async (
    item: { entry: Entry; alarm: AlarmItem }
  ): Promise<void> => {
    try {
      await useEntryStore
        .getState()
        .confirmAlarm(item.entry.id, item.alarm.id);
      setOverdueItems((items) =>
        items.filter(
          (current) =>
            !(
              current.entry.id === item.entry.id &&
              current.alarm.id === item.alarm.id
            )
        )
      );
    } catch (error) {
      message.error(
        error instanceof Error ? error.message : "标记已处理失败，请重试"
      );
    }
  };

  const handleConfirmAllOverdue = async (): Promise<void> => {
    const results = await Promise.allSettled(
      overdueItems.map((item) =>
        useEntryStore.getState().confirmAlarm(item.entry.id, item.alarm.id)
      )
    );
    const failed = results.filter(
      (result) => result.status === "rejected"
    ).length;
    setOverdueItems((items) =>
      items.filter((_, index) => results[index]?.status === "rejected")
    );
    if (failed > 0) {
      message.error(`${failed} 条提醒处理失败，已保留在汇总中，请重试`);
    } else {
      message.success("到期提醒已全部标记处理");
    }
  };

  if (dbFault) {
    return (
      <main className="app-shell kind-note flex items-center justify-center p-6">
        <div className="w-full max-w-[420px] rounded-[var(--memora-radius)] border border-solid border-[var(--border)] bg-[var(--card-bg)] p-5 text-[var(--text)] shadow-[var(--memora-shadow)]">
          <h2 className="m-0 text-[15px] font-semibold">
            数据库暂不可用，已进入只读保护
          </h2>
          <p className="mt-2 mb-1 text-[12px] leading-relaxed text-[var(--text-muted)]">
            {dbFault.message ?? "数据库检查或迁移失败，为避免数据损坏已停止写入。"}
          </p>
          <p className="mt-0 mb-1 text-[11px] break-all text-[var(--text-muted)]">
            数据库路径：{dbFault.dbPath}
          </p>
          {dbFault.preMigrationBackup && (
            <p className="mt-0 mb-1 text-[11px] break-all text-[var(--text-muted)]">
              迁移前备份：{dbFault.preMigrationBackup}
            </p>
          )}
          <p className="mt-2 mb-3 text-[12px] leading-relaxed text-[var(--text-muted)]">
            现有数据未被删除。可点击重试；若仍失败，请在设置 → 数据管理中恢复备份后重启应用。
          </p>
          <div className="flex items-center justify-end gap-2">
            <Button
              size="small"
              loading={gateRetrying}
              onClick={() => void retryDbGate()}
            >
              重试连接
            </Button>
          </div>
        </div>
      </main>
    );
  }

  if (loadError && entries.length === 0) {
    return (
      <main className="app-shell kind-note flex items-center justify-center p-6">
        <div className="w-full max-w-[420px] rounded-[var(--memora-radius)] border border-solid border-[var(--border)] bg-[var(--card-bg)] p-5 text-[var(--text)] shadow-[var(--memora-shadow)]">
          <h2 className="m-0 text-[15px] font-semibold">本地便签读取失败</h2>
          <p className="mt-2 mb-1 text-[12px] leading-relaxed text-[var(--text-muted)]">
            {loadError.message}
          </p>
          <p className="mt-2 mb-3 text-[12px] leading-relaxed text-[var(--text-muted)]">
            本地数据未被删除；可重试读取，或到 设置 → 数据管理 恢复备份后重启应用。
          </p>
          <div className="flex items-center justify-end gap-2">
            <Button
              size="small"
              onClick={() => void useEntryStore.getState().retryLoad()}
            >
              重试
            </Button>
          </div>
        </div>
      </main>
    );
  }

  // 展开时 <main> 是重新挂载的，dock-in-* 动画随挂载自动播放一次，不需要计时器清理
  return (
    <>
      <main
        className={`app-shell kind-${kindClass} relative${
          collapsing && dockedEdge
            ? ` dock-out-${dockedEdge}`
            : dockedEdge
              ? ` dock-in-${dockedEdge}`
              : slideFromEdge
                ? ` dock-in-${slideFromEdge}`
                : ""
        }`}
        data-tauri-drag-region="deep"
        style={
          {
            "--panel-alpha": panelAlpha,
            "--chrome-alpha": chromeAlpha,
            "--surface-alpha": surfaceAlpha,
            "--assistant-alpha": assistantAlpha,
          } as CSSProperties
        }
      >
        <TitleBar quickOpen={quickOpen} setQuickOpen={setQuickOpen} pomodoro={pomodoro} />
        {loadError && (
          <Alert
            type="warning"
            showIcon
            closable
            className="mx-2 mt-1 shrink-0"
            message="本地数据可能不是最新"
            description={loadError.message}
            action={
              <Button
                size="small"
                type="text"
                onClick={() => void useEntryStore.getState().retryLoad()}
              >
                重试
              </Button>
            }
          />
        )}
        {reminderIssues.length > 0 && (
          <Alert
            type="error"
            showIcon
            closable
            className="mx-2 mt-1 shrink-0"
            message={`${reminderIssues.length} 条提醒触达失败`}
            description={reminderIssues
              .slice(0, 2)
              .map((issue) => issue.message)
              .join("；")}
            action={
              <Button
                size="small"
                type="text"
                onClick={() => useEntryStore.getState().clearReminderIssues()}
              >
                知道了
              </Button>
            }
          />
        )}
        <div
          key={modeAnimKey}
          className={`app-body${isNarrow ? " app-body-narrow" : ""}${
            modeAnimKey > 0 ? " view-mode-enter" : ""
          }`}
        >
          {isNarrow ? (
            detailView ? (
              <DetailPane
                entry={selectedEntry}
                onRemove={handleRemove}
                onBack={handleBackToList}
              />
            ) : (
              <aside
                className={`note-list-pane p-x-2${view === "calendar" ? " calendar-mode" : ""}`}
              >
                {view === "calendar" ? (
                  <>
                    <CategoryTabs />
                    <CalendarPane onSelect={handleSelect} />
                  </>
                ) : trashOpen ? (
                  <TrashPane onBack={handleCloseTrash} />
                ) : (
                  <>
                    <div className="flex items-center">
                      <CategoryTabs />
                      <SearchBar />
                    </div>
                    <div className="list-header w-full">
                      <span className="list-title">
                        {filter === "all" ? "全部笔记" : ENTRY_KIND_LABEL[filter]}
                      </span>
                      <div
                        className="flex shrink-0 items-center gap-0.5 rounded-[var(--memora-radius)] bg-[var(--hover-fill)] p-0.5"
                        role="group"
                        aria-label="切换列表展示模式"
                        data-tauri-drag-region="false"
                      >
                        {ENTRY_VIEW_OPTIONS.map((option) => {
                          const active = entryView === option.value;
                          return (
                            <button
                              key={option.value}
                              type="button"
                              title={option.label}
                              aria-label={option.label}
                              aria-pressed={active}
                              className={`flex h-6 w-6 items-center justify-center rounded-[var(--memora-radius-sm)] border-0 text-[12px] transition-colors duration-150 ${
                                active
                                  ? "bg-[var(--card-bg)] text-[var(--text)] shadow-[var(--memora-shadow)]"
                                  : "bg-transparent text-[var(--text-muted)] hover:text-[var(--text)]"
                              }`}
                              onClick={() => setEntryView(option.value)}
                            >
                              {option.icon}
                            </button>
                          );
                        })}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Badge
                          count={trash.length}
                          size="small"
                          offset={[-3, 3]}
                          title={`废纸篓（${trash.length} 条）`}
                          styles={trashBadgeStyles(trash.length)}
                        >
                          <Button
                            type="text"
                            shape="circle"
                            size="small"
                            icon={<RestOutlined />}
                            title="废纸篓"
                            onClick={handleOpenTrash}
                          />
                        </Badge>
                        <Button
                          type="primary"
                          shape="circle"
                          size="small"
                          icon={<PlusOutlined />}
                          title="新建一条"
                          onClick={handleCreate}
                        />
                      </div>
                    </div>
                    <EntryList onSelect={handleSelect} mode={entryView} />
                  </>
                )}
              </aside>
            )
          ) : view === "calendar" ? (
            <>
              <aside className="note-list-pane p-x-2 calendar-mode">
                <CategoryTabs />
                <CalendarPane onSelect={handleSelect} />
              </aside>
              <DetailPane entry={selectedEntry} onRemove={handleRemove} />
            </>
          ) : (
            <>
              <section
                className="wall-pane"
                data-tauri-drag-region="false"
                aria-label="便签贴纸墙"
              >
                <header className="wall-toolbar">
                  <span className="wall-hint">
                    <span className="wall-hint-dot" aria-hidden="true" />
                    便签贴纸墙 · 按住卡片拖到任意位置
                  </span>
                  <div className="wall-toolbar-actions">
                    <Badge
                      count={trash.length}
                      size="small"
                      offset={[-2, 5]}
                      title={`废纸篓（${trash.length} 条）`}
                      styles={trashBadgeStyles(trash.length)}
                    >
                      <button
                        type="button"
                        className="wall-tool-btn"
                        title="废纸篓"
                        aria-label="废纸篓"
                        onClick={handleOpenTrash}
                      >
                        <RestOutlined />
                      </button>
                    </Badge>
                    <button
                      type="button"
                      className="wall-tool-btn"
                      title="按最近编辑重新归整"
                      onClick={handleTidyWall}
                    >
                      <Sparkles size={13} />
                      <span>智能归整</span>
                    </button>
                    <button
                      type="button"
                      className="wall-new-btn"
                      title="贴新便签"
                      onClick={handleCreate}
                    >
                      <PlusOutlined />
                      <span>贴新便签</span>
                    </button>
                  </div>
                </header>
                <div className="wall-filters">
                  <CategoryTabs />
                  <SearchBar />
                </div>
                <EntryList onSelect={handleSelect} mode="wall" />
              </section>
              {detailView && selectedEntry && (
                <Modal
                  open
                  onCancel={handleBackToList}
                  footer={null}
                  centered
                  width={680}
                  destroyOnHidden
                  className="wall-detail-modal"
                >
                  <div
                    className="wall-detail-dialog"
                    data-tauri-drag-region="false"
                  >
                    <DetailPane
                      entry={selectedEntry}
                      onRemove={handleRemove}
                    />
                  </div>
                </Modal>
              )}
              <Drawer
                open={trashOpen}
                onClose={handleCloseTrash}
                placement="right"
                size={420}
                destroyOnHidden
                rootClassName="trash-drawer"
                title={
                  <span className="flex items-center gap-2">
                    废纸篓
                    <span className="text-[11px] font-normal text-[var(--text-muted)]">
                      {trash.length} 条
                    </span>
                  </span>
                }
                extra={
                  <Popconfirm
                    title="清空废纸篓"
                    description="将彻底删除全部条目，不可恢复"
                    okText="清空"
                    cancelText="取消"
                    okButtonProps={{ danger: true }}
                    onConfirm={handleEmptyTrash}
                    disabled={trash.length === 0}
                  >
                    <Button
                      type="text"
                      danger
                      size="small"
                      disabled={trash.length === 0}
                    >
                      清空
                    </Button>
                  </Popconfirm>
                }
              >
                <TrashPane onBack={handleCloseTrash} embedded />
              </Drawer>
            </>
          )}
        </div>
        <AssistantPanel />
      </main>
      <CreateKindDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreate={(kind) => void handleCreateWithKind(kind)}
        onCreateTemplate={(template) =>
          void handleCreateWithTemplate(template)
        }
      />
      <Modal
        open={overdueItems.length > 0}
        title={`有 ${overdueItems.length} 条提醒已到期`}
        closable
        mask={{ closable: false }}
        onCancel={() => setOverdueItems([])}
        footer={[
          <Button key="later" onClick={() => setOverdueItems([])}>
            稍后处理
          </Button>,
          <Button
            key="all"
            type="primary"
            onClick={() => void handleConfirmAllOverdue()}
          >
            全部标记已处理
          </Button>,
        ]}
      >
        <div className="flex max-h-[360px] flex-col gap-2 overflow-y-auto">
          {overdueItems.map(({ entry, alarm }) => (
            <div
              key={`${entry.id}:${alarm.id}`}
              className="flex items-center justify-between gap-2 rounded-[var(--memora-radius-sm)] border border-solid border-[var(--border)] p-2"
            >
              <div className="min-w-0">
                <div className="truncate text-[12.5px] font-medium">
                  {entry.title || "提醒"}
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  {new Date(alarm.remindAt).toLocaleString("zh-CN", {
                    month: "2-digit",
                    day: "2-digit",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  size="small"
                  type="text"
                  onClick={() => handleOpenOverdue(entry)}
                >
                  查看
                </Button>
                <Button
                  size="small"
                  onClick={() => void handleConfirmOverdue({ entry, alarm })}
                >
                  已处理
                </Button>
              </div>
            </div>
          ))}
        </div>
      </Modal>
      <Modal
        open={closeRequestOpen}
        title="要退出 MEMORA 吗？"
        closable
        mask={{ closable: false }}
        onCancel={() => setCloseRequestOpen(false)}
        footer={[
          <Button key="cancel" onClick={() => setCloseRequestOpen(false)}>
            取消
          </Button>,
          <Button
            key="tray"
            onClick={() => void handleCloseChoice("tray")}
          >
            最小化到托盘
          </Button>,
          <Button
            key="exit"
            type="primary"
            onClick={() => void handleCloseChoice("exit")}
          >
            退出并停止提醒
          </Button>,
        ]}
      >
        <p className="mt-0 mb-3 text-[12px] leading-relaxed text-[var(--text-muted)]">
          最小化到托盘会继续在后台运行，提醒仍会按时触发；退出将停止全部提醒。
        </p>
      <Checkbox
        checked={rememberClose}
        onChange={(event) => setRememberClose(event.target.checked)}
      >
        记住我的选择（可在设置中恢复询问）
      </Checkbox>
      </Modal>
      {/* 专注轮结束勾选面板：App 常驻层持有（收纳期间置位，展开后补弹） */}
      {focusReviewOpen && linkedTodo && (
        <FocusReviewDialog
          open
          entry={linkedTodo}
          onClose={() => setFocusReviewOpen(false)}
        />
      )}
    </>
  );
}