/* Global ambient declarations for Tauri v2, iOS/Android native bridges, and core domain models. */

interface CategoryItem {
  id: string;
  name: string;
  color: string;
}

interface TaskItem {
  id: string;
  title: string;
  time: string | null;
  detail: string;
  completed: boolean;
  notified?: boolean;
  projectId: string | null;
  tagIds: string[];
  createdAt: number;
}

interface RecurringItem extends TaskItem {
  streak: number;
  lastCompletedDate: string | null;
}

interface MemoState {
  text: string;
  expanded: boolean;
  persisted?: boolean;
}

interface AppSettings {
  alwaysOnTop: boolean;
  showOnDesktop: boolean;
  clickThrough: boolean;
  memoEnabled: boolean;
  appearance: 'system' | 'light' | 'dark';
  opacity: number;
  customBg: string | null;
  shadowEnabled: boolean;
  remindersEnabled: boolean;
  themeId: string;
  /** Per-theme opacity overrides keyed by theme id. The default theme uses `opacity`. */
  themeOpacity?: Record<string, number>;
}

interface ThemePreset {
  id: string;
  name: string;
  /** Forced light/dark, or null to follow settings.appearance. */
  appearance: 'light' | 'dark' | null;
  /** Forced surface, or null for the platform default. */
  surface: 'flat' | null;
  /** Whether the user's custom background color applies. */
  customBg: boolean;
  /** Default surface opacity, or null to use settings.opacity. */
  opacity: number | null;
}

interface AppState {
  schemaVersion: number;
  selectedDay: 'today' | 'tomorrow' | 'dayAfterTomorrow';
  lastActiveDate: string;
  itemsByDay: Record<'today' | 'tomorrow' | 'dayAfterTomorrow', TaskItem[]>;
  recurringItems: RecurringItem[];
  projects: CategoryItem[];
  tags: CategoryItem[];
  colorCounters: { projects: number; tags: number };
  memo: MemoState;
  settings: AppSettings;
}

interface PlatformProfile {
  id: 'macos' | 'windows' | 'ios' | 'android' | 'linux' | 'web';
  family: 'desktop' | 'mobile' | 'web';
  visualStyle: 'macos-glass' | 'windows-fluent' | 'ios-hig' | 'android-material' | 'web-clean';
  capabilities: {
    windowControls: boolean;
    liquidGlass: boolean;
    desktopPin: boolean;
    clickThrough: boolean;
    autostart: boolean;
    miniBar: boolean;
    nativeUpdates: boolean;
    backupNative: boolean;
    lanSync: boolean;
    webdavSync: boolean;
    desktopShortcuts: boolean;
  };
  interaction: {
    shortcutModifier: string;
    quickCaptureShortcut: string;
    rowActionMode: 'hover-overlay' | 'menu-only';
    modalPresentation: 'centered' | 'bottom-sheet' | 'material-dialog';
    toastPlacement: 'bottom-center' | 'bottom-snackbar';
    trayLabel: string;
  };
}

interface TauriCoreApi {
  invoke: (cmd: string, args?: Record<string, any>) => Promise<any>;
}

interface TauriEventApi {
  listen: (event: string, handler: (event: { payload: any }) => void) => Promise<() => void>;
}

interface TauriWindowHandle {
  startDragging?: () => Promise<void>;
  startResizeDragging?: (direction: string) => Promise<void>;
  setAlwaysOnTop?: (alwaysOnTop: boolean) => Promise<void>;
  setIgnoreCursorEvents?: (ignore: boolean) => Promise<void>;
  setShadow?: (shadow: boolean) => Promise<void>;
  show?: () => Promise<void>;
  unminimize?: () => Promise<void>;
  setFocus?: () => Promise<void>;
  outerPosition?: () => Promise<{ x: number; y: number }>;
  outerSize?: () => Promise<{ width: number; height: number }>;
  innerSize?: () => Promise<{ width: number; height: number }>;
  scaleFactor?: () => Promise<number>;
  setPosition?: (pos: any) => Promise<void>;
  setSize?: (size: any) => Promise<void>;
  setMinSize?: (size: any) => Promise<void>;
  setMaxSize?: (size: any) => Promise<void>;
  setResizable?: (resizable: boolean) => Promise<void>;
  currentMonitor?: () => Promise<any>;
  availableMonitors?: () => Promise<any[]>;
}

interface TauriGlobal {
  core?: TauriCoreApi;
  event?: TauriEventApi;
  window?: {
    getCurrentWindow?: () => TauriWindowHandle;
    currentMonitor?: () => Promise<any>;
    availableMonitors?: () => Promise<any[]>;
    LogicalSize?: new (w: number, h: number) => any;
    LogicalPosition?: new (x: number, y: number) => any;
    PhysicalSize?: new (w: number, h: number) => any;
    PhysicalPosition?: new (x: number, y: number) => any;
  };
  opener?: {
    openUrl?: (url: string) => Promise<void>;
  };
  notification?: {
    isPermissionGranted?: () => Promise<boolean>;
    requestPermission?: () => Promise<string>;
    sendNotification?: (opts: { title: string; body: string }) => Promise<void> | void;
  };
  globalShortcut?: {
    register?: (shortcut: string, handler: (event: any) => void) => Promise<void>;
    unregister?: (shortcut: string) => Promise<void>;
  };
  dialog?: {
    save?: (opts: any) => Promise<string | null>;
    open?: (opts: any) => Promise<string | string[] | null>;
  };
  fs?: {
    writeTextFile?: (path: string, content: string) => Promise<void>;
    readTextFile?: (path: string) => Promise<string>;
  };
  autostart?: {
    isEnabled?: () => Promise<boolean>;
    enable?: () => Promise<void>;
    disable?: () => Promise<void>;
  };
}

interface Window {
  __TAURI__?: TauriGlobal;
  __TAURI_INTERNALS__?: Record<string, any>;
  __pendingDeepLinks?: string[];
  __earlyDeepLinkListener?: (e: CustomEvent<string>) => void;
  __floatingTodoHandleBack?: () => boolean;
  __nativeKeyboardInset?: number;
  AndroidBridge?: {
    setTheme?: (theme: string) => void;
    exportBackup?: (json: string) => string | boolean | null;
    importBackup?: () => string | null;
  };
  webkit?: {
    messageHandlers?: Record<string, { postMessage: (msg: any) => void }>;
  };
}
