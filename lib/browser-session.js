/**
 * The BrowserSession class shell: per-instance state and construction.
 * Behaviour lives in lib/session/*.js and is composed in lib/browser.js.
 * @module dsh-browser-cockpit/lib/browser-session
 */

import os from 'node:os'
import path from 'node:path'
import * as S from './session/symbols.js'
import { DEFAULT_HEIGHT, DEFAULT_WIDTH, clamp, parseAllowedHosts, parseSecrets } from './session/helpers.js'

/**
 * One page under agent and human control.
 *
 * Keep the explicit semicolons on these computed class fields. Without one,
 * JavaScript reads the next `[S.k...]` line as a member access on the previous
 * field's value, which turns initialization into a runtime error.
 */
export class BrowserSession {
  [S.kOptions];
  [S.kState];
  [S.kChild];
  [S.kConn];
  [S.kSessionId];
  [S.kTargetId];
  [S.kActivePortFile];
  [S.kRefs] = new Map();
  [S.kConsole] = [];
  [S.kConsoleKeys] = new Map();
  [S.kInitializedPages] = new Map();
  [S.kEnabledPages] = new Set();
  [S.kRequests] = new Map();
  [S.kNetwork] = new Map();
  [S.kNetworkActivityAt] = 0;
  // A manual dialog belongs to the page that opened it: conversation pages keep
  // it on their record, so switching tabs or conversations cannot lose it. The
  // legacy slot only serves direct BrowserSession callers without a record.
  [S.kLegacyDialog] = null;
  [S.kLegacyDialogWaiters] = new Set();
  // Manual dialogs raised by a followed popup before any conversation owns its
  // page. Keyed by page session so adoption can never cross conversations.
  [S.kPendingDialogs] = new Map();
  // Popup page targets attached before the delayed follow runs, so a dialog
  // they raise immediately is observed before Page.enable would be too late.
  [S.kPrimedPages] = new Map();
  [S.kSwitchChain] = Promise.resolve();
  [S.kDiscoveryConnection];
  [S.kCrashed] = false;
  [S.kSeq] = 0;
  [S.kLaunchPromise];
  [S.kClosing] = false;
  [S.kDisposed] = false;
  [S.kRoutes] = new Map();
  [S.kRouteSeq] = 0;
  [S.kFetchEnabled] = false;
  [S.kDownloads] = new Map();
  [S.kDownloadSeq] = 0;
  [S.kDownloadPath];
  [S.kIdleTimer];
  [S.kIdleTimeoutMs];
  [S.kSecrets] = [];
  [S.kDroppedSecretNames] = [];
  [S.kRedactions] = new Set();
  [S.kAllowedHosts] = [];
  [S.kAllowFileUrls] = false;
  [S.kStorageStateDir];
  [S.kUploadRoots] = [];
  [S.kUploadRootsResolver] = null;
  [S.kStorageStateRoots] = [];
  [S.kScreencastFrame] = null;
  [S.kScreencastAt] = 0;
  [S.kScreencastRefs] = 0;
  [S.kScreencastActive] = false;
  [S.kScreencastListeners] = new Set();
  [S.kScreencastMetadata] = {};
  [S.kScreencastAckTimers] = new Map();
  [S.kScreencastQuality] = 58;
  [S.kPerfInjectedSessions] = new Set();
  // Main-frame id per attached page session. Fetch.requestPaused also fires for
  // child iframe documents; only the main document may navigate the whole page.
  [S.kMainFrameIds] = new Map();
  // Page session -> conversation session id. Background pages keep this mapping
  // after another conversation becomes active, so their Fetch and dialog events
  // still reach the owning record.
  [S.kPageOwners] = new Map();
  [S.kSessionTabs] = new Map();
  // Every page target owned by a conversation. A session can own several tabs;
  // #sessionTabs only remembers which one is current.
  [S.kTabOwners] = new Map();
  [S.kSessionCache] = new Map();
  [S.kActiveSessionId] = null;
  [S.kActionChain] = Promise.resolve();
  [S.kContexts] = new Map();
  [S.kSessionTitleResolver] = null;
  [S.kConversationResolver] = null;
  [S.kSelfOrigins] = new Set();

  /**
   * @param {{ browserPath?: string, headless?: boolean, width?: number, height?: number, profileDir?: string, timeoutMs?: number, dialogBehavior?: 'dismiss' | 'accept' | 'manual', followNewTabs?: boolean, idleTimeoutMs?: number, downloadDir?: string, storageStateDir?: string, uploadRoots?: string[], uploadRootsResolver?: (sessionId: string | null) => string[] | Promise<string[]>, storageStateRoots?: string[], secrets?: object | Array<object>, allowedHosts?: string | string[], allowFileUrls?: boolean }} [options]
   */
  constructor(options = {}) {
    this[S.kOptions] = {
      browserPath: options.browserPath,
      headless: options.headless !== false,
      width: clamp(options.width ?? DEFAULT_WIDTH, 320, 3840),
      height: clamp(options.height ?? DEFAULT_HEIGHT, 240, 2160),
      profileDir: options.profileDir,
      timeoutMs: options.timeoutMs ?? 20000,
      dialogBehavior: options.dialogBehavior === 'accept' || options.dialogBehavior === 'manual' ? options.dialogBehavior : 'dismiss',
      followNewTabs: options.followNewTabs !== false,
      idleTimeoutMs: options.idleTimeoutMs === undefined ? 300000 : clamp(options.idleTimeoutMs, 0, 86400000),
      downloadDir: typeof options.downloadDir === 'string' ? options.downloadDir : undefined,
    }
    this[S.kIdleTimeoutMs] = this[S.kOptions].idleTimeoutMs
    const parsedSecrets = parseSecrets(options.secrets)
    this[S.kSecrets] = parsedSecrets.secrets
    this[S.kDroppedSecretNames] = parsedSecrets.dropped
    this[S.kAllowedHosts] = parseAllowedHosts(options.allowedHosts)
    this[S.kAllowFileUrls] = options.allowFileUrls === true
    this[S.kStorageStateDir] = typeof options.storageStateDir === 'string' && options.storageStateDir !== ''
      ? path.resolve(options.storageStateDir)
      : path.join(os.homedir(), '.dsh', 'browser-control', 'state')
    const defaultStateRoots = [this[S.kStorageStateDir]]
    // An explicit uploadRoots list always wins. Without one, roots are resolved
    // per upload from the conversation's DSH working directory (injected by the
    // Host) plus the download directory, so the defaults follow the project
    // instead of whatever cwd the Host process happened to start in.
    this[S.kUploadRoots] = Array.isArray(options.uploadRoots) && options.uploadRoots.length > 0
      ? options.uploadRoots.map((entry) => path.resolve(String(entry)))
      : []
    this[S.kUploadRootsResolver] = typeof options.uploadRootsResolver === 'function' ? options.uploadRootsResolver : null
    this[S.kStorageStateRoots] = Array.isArray(options.storageStateRoots) && options.storageStateRoots.length > 0
      ? options.storageStateRoots.map((entry) => path.resolve(String(entry)))
      : defaultStateRoots.map((entry) => path.resolve(entry))
    this[S.kState] = {
      phase: 'stopped',
      url: '',
      title: '',
      width: this[S.kOptions].width,
      height: this[S.kOptions].height,
      error: null,
      startedAt: null,
    }
  }
}
