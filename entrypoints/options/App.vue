<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { message, Modal } from 'ant-design-vue';
import { listHistory, watchHistory, type SendHistoryEntry } from '@/utils/history';
import type {
  DiagnoseCheck,
  ListDirResponse,
  OpenXunleiResponse,
  SendLinksResponse,
  TestConnectionResponse,
} from '@/utils/messaging';
import type { DirItem } from '@/utils/xunleiAutomation';
import AvMatchPanel from './components/AvMatchPanel.vue';
import {
  DEFAULT_SETTINGS,
  DOWNLOAD_MODE_LABELS,
  ensureSettingsLoaded,
  getSettings,
  resetSettings,
  saveSettings,
  SEND_MODE_LABELS,
  validateDownloadPath,
  validateXunleiUrl,
  type XunleiSettings,
} from '@/utils/settings';
import {
  INLINE_BUTTON_STYLES,
  INLINE_BUTTON_STYLE_LABELS,
  INLINE_BUTTON_STYLE_NOTES,
  renderInlineButtonContent,
  type InlineButtonStyle,
} from '@/utils/inlineButtonRender';

interface DirNode {
  key: string;
  title: string;
  id: string;
  path: string;
  realPath?: string;
  writable: boolean;
  isLeaf?: boolean;
  children?: DirNode[];
}

const AUTO_SAVE_DELAY_MS = 300;

/** 样式预览卡片：用与 content script 完全相同的渲染函数画出实物观感 */
function mountPreview(style: InlineButtonStyle, el: unknown): void {
  if (!(el instanceof HTMLButtonElement)) return;
  renderInlineButtonContent(el, style, { forPreview: true });
  el.disabled = true;
  el.style.pointerEvents = 'none';
}

const loading = ref(true);
const saving = ref(false);
const savedRecently = ref(false);
const testing = ref(false);
const form = reactive<XunleiSettings>({ ...DEFAULT_SETTINGS });
const urlTouched = ref(false);
/** 手动添加下载位置的输入行 */
const newPath = ref('');
const newPathTouched = ref(false);

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let savedFlashTimer: ReturnType<typeof setTimeout> | null = null;
let savePending = false;

const urlError = computed(() => (urlTouched.value ? validateXunleiUrl(form.xunleiUrl) : null));
const newPathError = computed(() =>
  newPathTouched.value && newPath.value.trim() ? validateDownloadPath(newPath.value) : null,
);
const saveHint = computed(() => {
  if (saving.value) return '保存中…';
  return savedRecently.value ? '已自动保存' : '修改后自动保存';
});

const diagnoseChecks = ref<DiagnoseCheck[]>([]);
const diagnoseError = ref('');

const dirModalOpen = ref(false);
const dirLoading = ref(false);
const dirTreeData = ref<DirNode[]>([]);

const activeTab = ref<string | number>('settings');

const history = ref<SendHistoryEntry[]>([]);
const historyLoading = ref(false);
const clearingHistory = ref(false);
const retryingId = ref<string | null>(null);
let unwatchHistory: (() => void) | null = null;

const showOnboarding = computed(() => !loading.value && !form.xunleiUrl.trim());
const monitorDisabled = computed(() => !form.monitorDownloads);

onMounted(async () => {
  unwatchHistory = watchHistory((entries) => {
    history.value = entries;
  });
  window.addEventListener('pagehide', handlePageHide);
  try {
    await ensureSettingsLoaded();
    Object.assign(form, getSettings());
  } finally {
    loading.value = false;
  }
  await loadHistory();
});

onBeforeUnmount(() => {
  unwatchHistory?.();
  unwatchHistory = null;
  window.removeEventListener('pagehide', handlePageHide);
  if (saveTimer) clearTimeout(saveTimer);
  if (savedFlashTimer) clearTimeout(savedFlashTimer);
});

function handlePageHide(): void {
  flushPendingSave();
}

watch(form, scheduleSave, { deep: true });

/* 切走页签后旧面板会被加上 aria-hidden，焦点留在其中（如开关）会触发浏览器可访问性警告 */
watch(activeTab, () => {
  void nextTick(() => {
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.closest('.ant-tabs-tabpane[aria-hidden="true"]')) {
      focused.blur();
    }
  });
});

/** 设置项不含 avMatch（由番号匹配 tab 独立保存），避免用旧快照覆盖 */
function buildSavePayload(): Partial<XunleiSettings> {
  const payload: Partial<XunleiSettings> = { ...form };
  delete payload.avMatch;
  payload.xunleiUrl = form.xunleiUrl.trim();
  payload.downloadPaths = form.downloadPaths.map((path) => path.trim()).filter(Boolean);
  // 与列表首项同步，避免清空列表后被旧 downloadPath 单值迁移回来
  payload.downloadPath = payload.downloadPaths[0] ?? '';
  return payload;
}

/* 下载位置列表：增删与设为默认（挪到首位） */
function handleAddPath(): void {
  const path = newPath.value.trim();
  newPathTouched.value = true;
  const error = validateDownloadPath(path);
  if (error || !path) {
    message.warning(error || '请先填写路径');
    return;
  }
  if (form.downloadPaths.includes(path)) {
    message.info('该位置已在列表中');
    return;
  }
  form.downloadPaths.push(path);
  newPath.value = '';
  newPathTouched.value = false;
}

function handleRemovePath(index: number): void {
  form.downloadPaths.splice(index, 1);
}

function handleSetDefaultPath(index: number): void {
  if (index <= 0 || index >= form.downloadPaths.length) return;
  const [path] = form.downloadPaths.splice(index, 1);
  if (!path) return;
  form.downloadPaths.unshift(path);
}

function snapshotWithoutAvMatch(input: Partial<XunleiSettings>): string {
  const copy: Partial<XunleiSettings> = { ...input };
  delete copy.avMatch;
  return JSON.stringify(copy);
}

function scheduleSave(): void {
  if (loading.value) return;
  savePending = true;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void persistSettings();
  }, AUTO_SAVE_DELAY_MS);
}

/** 只冲刷用户刚做出但尚未落盘的改动，不覆盖其它上下文写入的设置 */
function flushPendingSave(): void {
  if (!savePending) return;
  void persistSettings();
}

async function persistSettings(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (loading.value) return;
  const payload = buildSavePayload();
  if (snapshotWithoutAvMatch(payload) === snapshotWithoutAvMatch(getSettings())) {
    savePending = false;
    return;
  }
  savePending = false;

  saving.value = true;
  try {
    await saveSettings(payload);
    savedRecently.value = true;
    if (savedFlashTimer) clearTimeout(savedFlashTimer);
    savedFlashTimer = setTimeout(() => {
      savedRecently.value = false;
      savedFlashTimer = null;
    }, 1600);
  } catch {
    message.error('设置保存失败，请重试');
  } finally {
    saving.value = false;
  }
}

async function loadHistory(): Promise<void> {
  historyLoading.value = true;
  try {
    history.value = await listHistory();
  } finally {
    historyLoading.value = false;
  }
}

const handleTestConnection = async () => {
  const urlError = validateXunleiUrl(form.xunleiUrl);
  if (urlError) {
    message.warning(urlError);
    return;
  }
  const pathError = form.downloadPaths.map(validateDownloadPath).find(Boolean);
  if (pathError) {
    message.warning(pathError);
    return;
  }

  testing.value = true;
  diagnoseChecks.value = [];
  diagnoseError.value = '';
  try {
    const response = (await chrome.runtime.sendMessage({
      type: 'diagnostics',
      action: 'testConnection',
      data: {
        url: form.xunleiUrl.trim(),
        downloadPath: form.downloadPath.trim() || undefined,
      },
    })) as TestConnectionResponse | undefined;

    if (!response) {
      diagnoseError.value = '后台无响应，请重试';
      message.error(diagnoseError.value);
      return;
    }
    diagnoseChecks.value = response.checks ?? [];
    if (response.ok) message.success('连接正常');
    else message.warning(response.message || '测试未通过，请查看下方结果');
  } catch (error) {
    diagnoseError.value = (error as Error).message || '测试连接失败';
    message.error(diagnoseError.value);
  } finally {
    testing.value = false;
  }
};

const handleOpenXunlei = async () => {
  const urlError = validateXunleiUrl(form.xunleiUrl);
  if (urlError) {
    message.warning(urlError);
    return;
  }
  try {
    const response = (await chrome.runtime.sendMessage({
      type: 'xunlei',
      action: 'open',
      data: { url: form.xunleiUrl.trim() },
    })) as OpenXunleiResponse | undefined;
    if (response && !response.ok) {
      message.warning(response.message || '打开迅雷页面失败');
    }
  } catch (error) {
    message.error((error as Error).message || '打开迅雷页面失败');
  }
};

const handleReset = () => {
  Modal.confirm({
    title: '恢复默认设置？',
    content:
      '将清空 NAS 迅雷地址、默认下载位置、通知/任务监控设置以及番号匹配规则，并将下载模式重置为「确认后下载」。发送记录不会被清除。',
    okText: '恢复默认',
    okType: 'danger',
    cancelText: '取消',
    onOk: async () => {
      await resetSettings();
      Object.assign(form, getSettings());
      diagnoseChecks.value = [];
      diagnoseError.value = '';
      message.success('已恢复默认设置');
    },
  });
};

function toDirNode(item: DirItem): DirNode {
  const note = item.note ? `（${item.note}）` : '';
  return {
    key: item.id,
    title: `${item.name || item.path}${note}${item.writable ? '' : '（不可写）'}`,
    id: item.id,
    path: item.path,
    realPath: item.realPath,
    writable: item.writable,
    isLeaf: false,
  };
}

async function fetchDir(parentId: string, parentPath: string): Promise<ListDirResponse> {
  const response = (await chrome.runtime.sendMessage({
    type: 'diagnostics',
    action: 'listDir',
    data: {
      url: form.xunleiUrl.trim(),
      parentId: parentId || undefined,
      parentPath: parentPath || undefined,
    },
  })) as ListDirResponse | undefined;

  if (!response) throw new Error('后台无响应，请重试');
  if (!response.ok) throw new Error(response.message || '读取迅雷目录失败');
  return response;
}

const handleOpenDirPicker = async () => {
  const urlError = validateXunleiUrl(form.xunleiUrl);
  if (urlError) {
    message.warning(urlError);
    return;
  }

  dirModalOpen.value = true;
  dirLoading.value = true;
  dirTreeData.value = [];
  try {
    const { items, via } = await fetchDir('', '');
    dirTreeData.value = items.map(toDirNode);
    // 接口直连失败时后台复用迅雷标签页读取；如实说明，避免用户困惑多了个迅雷标签页
    if (via === 'dom') message.info('接口直连不可用，已在后台迅雷标签页读取目录');
    if (!items.length) message.info('迅雷中没有可用的下载目录');
  } catch (error) {
    message.error((error as Error).message || '读取迅雷目录失败');
  } finally {
    dirLoading.value = false;
  }
};

const loadDirChildren = async (node: any): Promise<void> => {
  const data = (node?.dataRef ?? node) as DirNode | undefined;
  if (!data?.id) return;
  try {
    const { items } = await fetchDir(data.id, data.path);
    data.children = items.map(toDirNode);
    if (!items.length) data.isLeaf = true;
    dirTreeData.value = [...dirTreeData.value];
  } catch (error) {
    data.isLeaf = true;
    message.error((error as Error).message || '读取子目录失败');
  }
};

const handleSelectDir = (_keys: unknown, info: { node?: unknown }): void => {
  const data = ((info.node as { dataRef?: DirNode })?.dataRef ?? info.node) as
    | DirNode
    | undefined;
  if (!data) return;
  if (!data.path) {
    message.warning('未能读取该目录路径，请重试');
    return;
  }
  if (data.writable === false) {
    message.warning('该目录不可写，请选择其它目录');
    return;
  }
  if (form.downloadPaths.includes(data.path)) {
    message.info('该位置已在列表中');
  } else {
    form.downloadPaths.push(data.path);
    message.success(`已添加 ${data.path}`);
  }
  dirModalOpen.value = false;
  void persistSettings();
};

const sendHistoryLinks = async (item: SendHistoryEntry, force: boolean): Promise<void> => {
  const response = (await chrome.runtime.sendMessage({
    type: 'download',
    action: 'sendLinks',
    data: { links: item.links, source: 'history', force },
  })) as SendLinksResponse | undefined;

  if (!response) {
    message.error('后台无响应，请重试');
    return;
  }
  // 重复资源被拦：给出与 popup 一致的「仍然发送」二级确认，而不是只提示
  if (!force && response.paused && response.code === 'duplicate-task') {
    Modal.confirm({
      title: 'NAS 上已有相同资源的任务',
      content: `${response.message}。重复发送会顶掉旧任务记录（已下载文件保留，新任务会落到带序号的目录）。`,
      okText: '仍然发送',
      okType: 'danger',
      cancelText: '取消',
      onOk: async () => {
        await sendHistoryLinks(item, true);
      },
    });
    return;
  }
  if (response.code === 'busy' || response.paused) {
    message.warning(response.message);
  } else if (response.ok) {
    message.success(response.message);
  } else {
    message.error(response.message);
  }
};

const handleHistoryRetry = async (item: SendHistoryEntry): Promise<void> => {
  if (!item.links.length || retryingId.value) return;
  retryingId.value = item.id;
  try {
    await sendHistoryLinks(item, false);
  } catch (error) {
    message.error((error as Error).message || '重试失败');
  } finally {
    retryingId.value = null;
  }
};

const handleClearHistory = () => {
  Modal.confirm({
    title: '清空发送记录？',
    content: '将删除本机保存的所有发送记录，不影响已有下载任务。',
    okText: '清空',
    okType: 'danger',
    cancelText: '取消',
    onOk: async () => {
      clearingHistory.value = true;
      try {
        // 清空走 background 的单一写入队列，避免与监控回写互相覆盖
        await chrome.runtime.sendMessage({ type: 'history', action: 'clear' });
        history.value = [];
        message.success('已清空发送记录');
      } finally {
        clearingHistory.value = false;
      }
    },
  });
};

function formatTime(at: number): string {
  return new Date(at).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function statusTag(item: SendHistoryEntry): { color: string; text: string } {
  if (item.status === 'running') return { color: 'blue', text: '发送中' };
  if (item.status === 'paused') return { color: 'orange', text: '已暂停' };
  if (item.status === 'ok') return { color: 'green', text: '成功' };
  if (item.status === 'partial') return { color: 'orange', text: '路径未生效' };
  return { color: 'red', text: '失败' };
}

function historyTone(status: SendHistoryEntry['status']): string {
  if (status === 'running') return 'running';
  if (status === 'ok') return 'done';
  if (status === 'failed') return 'error';
  return 'paused';
}

function matchText(item: SendHistoryEntry): string {
  const match = item.match;
  if (!match) return '';
  const skipLabels: Record<string, string> = {
    'too-many-files': '文件过多',
    'empty-tree': '文件列表为空',
    disabled: '未启用',
  };
  if (match.skipped === 'no-file-list') return '番号匹配：无 BT 文件列表，已跳过';
  if (match.skipped) return `番号匹配：已跳过（${skipLabels[match.skipped] ?? match.skipped}）`;
  const codeText = match.codes.length ? ` · ${match.codes.slice(0, 2).join('、')}` : '';
  const base = `番号匹配：${match.matchedGroups}/${match.totalGroups} 个任务，番号勾选 ${match.selectedFiles}/${match.totalFiles} 个文件${codeText}`;
  if (match.status === 'partial' || match.status === 'empty') {
    return `${base}${match.policy === 'fallback' ? ' · 未匹配任务保留原勾选' : ' · 已暂停'}`;
  }
  return base;
}

function modeLabel(mode: SendHistoryEntry['mode']): string {
  return DOWNLOAD_MODE_LABELS[mode];
}

function monitorText(item: SendHistoryEntry): string {
  const monitor = item.monitor;
  if (!monitor) return '';
  const parts = [`任务监控：${monitor.completed} 完成 / ${monitor.failed} 失败 / 共 ${monitor.total} 个`];
  if (monitor.status === 'active') parts.push('监控中');
  else if (monitor.reason) parts.push(monitor.reason);
  return parts.join(' · ');
}
</script>

<template>
  <div class="page">
    <a-spin :spinning="loading">
      <div class="card">
        <header class="header">
          <img src="/icons/48.png" alt="logo" class="logo" />
          <div>
            <h1 class="title">NAS 迅雷助手</h1>
            <p class="subtitle">将浏览器中的下载链接一键发送到 NAS 迅雷远程下载</p>
          </div>
        </header>

        <a-tabs v-model:activeKey="activeTab" class="tabs">
          <a-tab-pane key="settings" tab="设置">
            <a-alert v-if="showOnboarding" type="info" show-icon class="onboarding">
              <template #message>三步开始使用</template>
              <template #description>
                1. 填写 NAS 迅雷地址；2. 点击「打开迅雷页面」并完成登录；
                3. 在任意网页右键链接/选中文本，或打开工具栏弹窗发送。
              </template>
            </a-alert>

            <a-form layout="vertical" class="form">
              <a-form-item required>
                <template #label><span class="label">NAS 迅雷地址</span></template>
                <a-input
                  v-model:value="form.xunleiUrl"
                  placeholder="http://192.168.5.2:2345/webman/3rdparty/pan-xunlei-com/index.cgi/#/home"
                  :status="urlError ? 'error' : undefined"
                  allow-clear
                  @blur="urlTouched = true"
                />
                <template #extra>
                  <span v-if="urlError" class="error-text">{{ urlError }}</span>
                  <span v-else class="extra">
                    迅雷 NAS 套件（群晖 webman/3rdparty/pan-xunlei-com）的 Web 页面地址；发送前请先在浏览器登录一次迅雷。
                  </span>
                </template>
              </a-form-item>

              <a-form-item>
                <template #label><span class="label">下载位置</span></template>
                <div class="paths-box">
                  <div v-if="!form.downloadPaths.length" class="paths-empty">
                    未配置下载位置，发送时使用迅雷当前默认目录。
                  </div>
                  <ul v-else class="paths-list">
                    <li
                      v-for="(path, index) in form.downloadPaths"
                      :key="path"
                      :class="{ 'is-default': index === 0 }"
                    >
                      <span class="path-text" :title="path">{{ path }}</span>
                      <span class="path-actions">
                        <span v-if="index === 0" class="default-tag">默认</span>
                        <a-button
                          v-if="index > 0"
                          size="small"
                          type="text"
                          class="mini-btn"
                          @click="handleSetDefaultPath(index)"
                        >
                          设为默认
                        </a-button>
                        <a-button
                          size="small"
                          type="text"
                          danger
                          class="mini-btn"
                          @click="handleRemovePath(index)"
                        >
                          删除
                        </a-button>
                      </span>
                    </li>
                  </ul>
                  <div class="path-row">
                    <a-input
                      v-model:value="newPath"
                      placeholder="/downloads/movies"
                      :status="newPathError ? 'error' : undefined"
                      allow-clear
                      @blur="newPathTouched = true"
                      @keydown.enter.prevent="handleAddPath"
                    />
                    <a-button @click="handleAddPath">添加</a-button>
                    <a-button @click="handleOpenDirPicker">从迅雷选择</a-button>
                  </div>
                </div>
                <template #extra>
                  <span v-if="newPathError" class="error-text">{{ newPathError }}</span>
                  <span v-else class="extra">
                    第一个为默认位置；配置多个后发送时可在弹窗临时选用其它。路径是迅雷面板中显示的路径（如
                    /downloads/movies），不是 NAS 宿主机路径。目录需已在迅雷中存在，插件不会自动建目录；
                    「从迅雷选择」展示迅雷完整目录树（默认下载目录 + 全部磁盘挂载点）。
                  </span>
                </template>
              </a-form-item>

              <a-form-item>
                <template #label><span class="label">发送通道</span></template>
                <a-radio-group v-model:value="form.sendMode">
                  <a-radio-button value="dom">{{ SEND_MODE_LABELS.dom }}</a-radio-button>
                  <a-radio-button value="api">{{ SEND_MODE_LABELS.api }}</a-radio-button>
                </a-radio-group>
                <template #extra>
                  <span class="extra">
                    <template v-if="form.sendMode === 'api'">
                      直接调用迅雷套件的 drive/v1 接口建任务：不打开迅雷页面、不抢焦点、不模拟点击。
                      磁力/种子会先解析文件树再按番号规则勾选，勾选结果作为接口参数下发；严格模式下未命中的任务单独暂停，
                      不会连累同一批里的其它链接。「确认后下载」会打开扩展自己的确认窗口。鉴权用套件首页下发的短期令牌，插件不保存账号密码。
                    </template>
                    <template v-else>
                      打开迅雷页面并模拟「新建任务 → 填链接 → 解析 → 立即下载」，兼容性最好，支持番号匹配与确认后再下载。
                    </template>
                  </span>
                </template>
              </a-form-item>

              <a-form-item>
                <template #label><span class="label">下载模式</span></template>
                <a-radio-group v-model:value="form.downloadMode">
                  <a-radio-button value="confirm">{{ DOWNLOAD_MODE_LABELS.confirm }}</a-radio-button>
                  <a-radio-button value="immediate">{{ DOWNLOAD_MODE_LABELS.immediate }}</a-radio-button>
                </a-radio-group>
                <template #extra>
                  <span class="extra">
                    <template v-if="form.sendMode === 'api' && form.downloadMode === 'immediate'">
                      解析完成后直接调用接口创建任务并开始下载，不打开任何页面。
                    </template>
                    <template v-else-if="form.sendMode === 'api'">
                      解析完成后打开扩展自己的确认窗口：可核对/勾选文件、编辑任务名、选择保存目录，
                      点击「立即下载」后才创建任务。关闭窗口不会创建下载。
                    </template>
                    <template v-else-if="form.downloadMode === 'immediate'">
                      发送后自动解析链接并点击「立即下载」，全程无需在迅雷页面操作。
                    </template>
                    <template v-else>
                      发送后自动解析链接并停留在迅雷下载确认框，已预选保存位置，可编辑文件名或保存位置后再手动点击「立即下载」。
                    </template>
                  </span>
                </template>
              </a-form-item>

              <div class="switch-row" :class="{ disabled: form.sendMode === 'api' }">
                <div>
                  <div class="switch-label">发送前刷新迅雷页面</div>
                  <div class="switch-extra">
                    {{
                      form.sendMode === 'api'
                        ? '接口模式不打开页面，此开关暂不生效。'
                        : '开启后发送前会刷新迅雷页，保证干净状态；关闭可减少打断，但页面有未处理弹窗时会拦截发送。'
                    }}
                  </div>
                </div>
                <a-switch v-model:checked="form.reloadBeforeSend" :disabled="form.sendMode === 'api'" />
              </div>

              <div class="section-title">页面注入</div>

              <div class="switch-row">
                <div>
                  <div class="switch-label">下载链接「直接下载」按钮</div>
                  <div class="switch-extra">
                    默认关闭。开启后在网页的磁力 / 种子 / ed2k / 常见下载直链上悬浮显示按钮，点击按当前默认设置直接创建任务（不弹确认框、不切换到迅雷页面），结果在页面右下角提示；迅雷页面自身不显示，未配置地址时也不会注入。
                  </div>
                </div>
                <a-switch v-model:checked="form.inlineDownloadButton" />
              </div>

              <div class="switch-row" :class="{ disabled: !form.inlineDownloadButton }">
                <div>
                  <div class="switch-label">按钮样式</div>
                  <div class="switch-extra">
                    按钮跟随链接内文字末尾显示（绝对定位，不占页面布局、不改变原有排版）：卡片链接跟在标题文字后面，正文行内链接跟在链接文字后面。点击下方卡片选择样式，预览即实际按钮观感；宽样式（文字 / 图标加文字）更醒目，行内链接上会遮住紧随其后的文字。
                  </div>
                </div>
              </div>
              <div class="style-grid" :class="{ disabled: !form.inlineDownloadButton }">
                <div
                  v-for="style in INLINE_BUTTON_STYLES"
                  :key="style"
                  class="style-card"
                  :class="{ active: form.inlineButtonStyle === style }"
                  role="button"
                  tabindex="0"
                  @click="form.inlineDownloadButton && (form.inlineButtonStyle = style)"
                  @keydown.enter.prevent="form.inlineDownloadButton && (form.inlineButtonStyle = style)"
                >
                  <button :ref="(el) => mountPreview(style, el)" type="button" class="style-preview" tabindex="-1" />
                  <span class="style-name">{{ INLINE_BUTTON_STYLE_LABELS[style] }}</span>
                  <span class="style-note">{{ INLINE_BUTTON_STYLE_NOTES[style] }}</span>
                </div>
              </div>

              <div class="section-title">通知与任务监控</div>

              <div class="switch-row">
                <div>
                  <div class="switch-label">图标任务数角标</div>
                  <div class="switch-extra">在浏览器工具栏图标上显示进行中的下载任务数，约每分钟自动刷新；NAS 暂时不可达时保持上次数值。</div>
                </div>
                <a-switch v-model:checked="form.badgeTaskCount" />
              </div>

              <div class="switch-row">
                <div>
                  <div class="switch-label">发送成功通知</div>
                  <div class="switch-extra">默认关闭，避免每次发送都打扰；结果仍会显示在弹窗和发送记录中。</div>
                </div>
                <a-switch v-model:checked="form.notifyOnSendSuccess" />
              </div>

              <div class="switch-row">
                <div>
                  <div class="switch-label">发送失败通知</div>
                  <div class="switch-extra">失败时弹桌面通知，可一键打开设置、打开迅雷或重试。</div>
                </div>
                <a-switch v-model:checked="form.notifyOnSendFailure" />
              </div>

              <div class="switch-row">
                <div>
                  <div class="switch-label">保存路径未生效时通知</div>
                  <div class="switch-extra">任务已发送但默认路径未应用时提醒，避免静默落到迅雷当前目录。</div>
                </div>
                <a-switch v-model:checked="form.notifyOnPathFallback" />
              </div>

              <div class="switch-row">
                <div>
                  <div class="switch-label">下载任务监控</div>
                  <div class="switch-extra">
                    发送后每分钟检查一次任务状态。页面自动化需保持迅雷页面打开，接口直连不依赖页面；最多监控 24 小时，失败/完成结果会写入发送记录。
                  </div>
                </div>
                <a-switch v-model:checked="form.monitorDownloads" />
              </div>

              <div class="switch-row" :class="{ disabled: monitorDisabled }">
                <div>
                  <div class="switch-label">下载失败通知</div>
                  <div class="switch-extra">任务下载失败时通知，默认开启。需先开启任务监控。</div>
                </div>
                <a-switch v-model:checked="form.notifyOnDownloadFailure" :disabled="monitorDisabled" />
              </div>

              <div class="switch-row" :class="{ disabled: monitorDisabled }">
                <div>
                  <div class="switch-label">下载完成通知</div>
                  <div class="switch-extra">任务下载完成时通知，默认关闭。需先开启任务监控。</div>
                </div>
                <a-switch v-model:checked="form.notifyOnDownloadComplete" :disabled="monitorDisabled" />
              </div>

              <a-form-item class="actions">
                <a-space wrap>
                  <a-button :loading="testing" @click="handleTestConnection">测试连接</a-button>
                  <a-button @click="handleOpenXunlei">打开迅雷页面</a-button>
                  <a-button danger @click="handleReset">恢复默认</a-button>
                  <span class="autosave-hint">{{ saveHint }}</span>
                </a-space>
              </a-form-item>

              <div v-if="diagnoseError" class="diagnose-error">{{ diagnoseError }}</div>
              <div v-if="diagnoseChecks.length" class="diagnose">
                <div v-for="check in diagnoseChecks" :key="check.key" class="diagnose-row">
                  <a-tag :color="check.ok ? 'green' : 'red'">{{ check.ok ? '通过' : '失败' }}</a-tag>
                  <span class="diagnose-label">{{ check.label }}</span>
                  <span class="diagnose-detail">{{ check.detail }}</span>
                </div>
              </div>
            </a-form>
          </a-tab-pane>

          <a-tab-pane key="avMatch" tab="番号匹配">
            <AvMatchPanel :active="activeTab === 'avMatch'" />
          </a-tab-pane>

          <a-tab-pane key="history" tab="发送记录">
            <div class="card-head">
              <p class="history-subtitle">最近 50 条，仅保存在本机；失败记录可一键重试。</p>
              <a-button
                size="small"
                danger
                :disabled="!history.length"
                :loading="clearingHistory"
                @click="handleClearHistory"
              >
                清空记录
              </a-button>
            </div>

            <a-empty v-if="!history.length && !historyLoading" description="暂无发送记录" />
            <a-spin v-else :spinning="historyLoading">
              <ul class="history-list">
                <li v-for="item in history" :key="item.id" class="history-item">
                  <div class="history-head">
                    <span class="status" :class="historyTone(item.status)">
                      <i class="status-dot" />
                      {{ statusTag(item).text }}
                    </span>
                    <span class="history-time">{{ formatTime(item.at) }}</span>
                    <span class="history-meta">{{ item.linkCount }} 个链接 · {{ modeLabel(item.mode) }}</span>
                    <a-button
                      v-if="item.links.length"
                      type="link"
                      size="small"
                      class="history-retry"
                      :loading="retryingId === item.id"
                      @click="handleHistoryRetry(item)"
                    >
                      重试
                    </a-button>
                  </div>
                  <div class="history-message">{{ item.message }}</div>
                  <div v-if="item.match" class="history-extra">{{ matchText(item) }}</div>
                  <div v-if="item.monitor" class="history-extra is-monitor">{{ monitorText(item) }}</div>
                </li>
              </ul>
            </a-spin>
          </a-tab-pane>
        </a-tabs>
      </div>
    </a-spin>

    <a-modal
      v-model:open="dirModalOpen"
      title="选择迅雷下载目录"
      :width="560"
      :footer="null"
    >
      <a-spin :spinning="dirLoading">
        <div class="dir-tree-scroll">
          <div v-if="!dirTreeData.length && !dirLoading" class="dir-empty">
            未读取到目录。请检查 NAS 迅雷地址是否正确、迅雷是否可访问。
          </div>
          <a-tree
            v-if="dirTreeData.length"
            :tree-data="dirTreeData"
            :load-data="loadDirChildren"
            block-node
            @select="handleSelectDir"
          />
        </div>
      </a-spin>
      <div class="dir-tip">只能选择已存在的目录；不可写目录已标注，插件不会自动创建目录。</div>
    </a-modal>
  </div>
</template>

<style scoped>
.page {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 20px;
  padding: 48px 16px;
  background: #f5f6f8;
}

.page :deep(.ant-spin-nested-loading) {
  width: 100%;
  max-width: 760px;
}

.card {
  width: 760px;
  max-width: 100%;
  height: fit-content;
  background: #fff;
  border-radius: 12px;
  padding: 30px 34px;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.08);
}

.header {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-bottom: 12px;
}

.logo {
  width: 48px;
  height: 48px;
}

.title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  color: rgba(0, 0, 0, 0.88);
}

.subtitle {
  margin: 4px 0 0;
  font-size: 13px;
  color: rgba(0, 0, 0, 0.45);
}

.tabs :deep(.ant-tabs-nav) {
  margin-bottom: 16px;
}

.onboarding {
  margin-bottom: 20px;
}

.label {
  font-weight: 500;
}

.extra {
  font-size: 12px;
  line-height: 1.6;
  color: rgba(0, 0, 0, 0.45);
  white-space: normal;
}

.path-row {
  display: flex;
  gap: 8px;
}

.path-row .ant-input {
  flex: 1;
}

/* 下载位置列表：默认行高亮，路径等宽字体便于读长路径 */
.paths-box {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
}

.paths-empty {
  padding: 10px 12px;
  border: 1px dashed #d9d9d9;
  border-radius: 8px;
  font-size: 12px;
  color: rgba(0, 0, 0, 0.45);
}

.paths-list {
  margin: 0;
  padding: 4px;
  list-style: none;
  border: 1px solid #f0f0f0;
  border-radius: 8px;
  background: #fafafa;
}

.paths-list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 10px;
  border-radius: 6px;
}

.paths-list li + li {
  border-top: 1px solid #f0f0f0;
}

.paths-list li.is-default {
  background: #f0f7ff;
}

.path-text {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 13px;
  font-family: ui-monospace, SFMono-Regular, Consolas, 'Courier New', monospace;
  color: rgba(0, 0, 0, 0.88);
}

.default-tag {
  flex-shrink: 0;
  padding: 0 6px;
  border: 1px solid #91caff;
  border-radius: 4px;
  font-size: 12px;
  font-family: inherit;
  line-height: 22px;
  color: #1677ff;
  background: #e6f4ff;
}

.path-actions {
  display: flex;
  flex-shrink: 0;
  gap: 2px;
}

.mini-btn {
  padding: 0 6px;
  font-size: 12px;
  height: 24px;
}

.section-title {
  margin: 8px 0 2px;
  padding-top: 18px;
  border-top: 1px solid #f0f0f0;
  font-size: 15px;
  font-weight: 600;
  color: rgba(0, 0, 0, 0.88);
}

.switch-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
  padding: 12px 0;
  border-bottom: 1px solid #fafafa;
}

.switch-row.disabled {
  opacity: 0.62;
}

.switch-label {
  font-size: 14px;
  font-weight: 500;
  color: rgba(0, 0, 0, 0.85);
}

.switch-extra {
  margin-top: 2px;
  font-size: 12px;
  line-height: 1.6;
  color: rgba(0, 0, 0, 0.45);
}

.switch-row .ant-switch {
  flex-shrink: 0;
  margin-top: 2px;
}

/** 内联按钮样式选择器：预览卡片网格（预览 = 实物渲染） */
.style-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 4px 0 12px;
  border-bottom: 1px solid #fafafa;
}

.style-grid.disabled {
  opacity: 0.55;
}

.style-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  width: 148px;
  padding: 12px 8px 10px;
  border: 1px solid #d9d9d9;
  border-radius: 8px;
  background: #fff;
  cursor: pointer;
  transition: border-color 0.2s ease, background 0.2s ease;
}

.style-card:hover {
  border-color: #91caff;
}

.style-card.active {
  border-color: #1677ff;
  background: #f0f8ff;
}

.style-grid.disabled .style-card {
  cursor: not-allowed;
}

.style-preview {
  pointer-events: none;
}

.style-name {
  font-size: 13px;
  font-weight: 500;
  color: rgba(0, 0, 0, 0.85);
}

.style-card.active .style-name {
  color: #1677ff;
}

.style-note {
  font-size: 12px;
  line-height: 16px;
  color: rgba(0, 0, 0, 0.45);
  text-align: center;
}

.switch-row .ant-radio-group {
  flex-shrink: 0;
  margin-top: 2px;
}

.actions {
  margin-top: 20px;
  margin-bottom: 0;
}

.autosave-hint {
  font-size: 12px;
  color: rgba(0, 0, 0, 0.45);
}

.error-text {
  font-size: 12px;
  line-height: 1.6;
  color: #cf1322;
}

.diagnose {
  margin-top: 16px;
  padding: 12px 14px;
  background: #fafafa;
  border-radius: 8px;
}

.diagnose-error {
  margin-top: 14px;
  color: #cf1322;
  font-size: 13px;
}

.diagnose-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 4px 0;
  font-size: 13px;
}

.diagnose-label {
  width: 90px;
  flex-shrink: 0;
  color: rgba(0, 0, 0, 0.65);
}

.diagnose-detail {
  color: rgba(0, 0, 0, 0.45);
  word-break: break-all;
}

.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 12px;
}

.history-subtitle {
  margin: 0;
  font-size: 12px;
  color: rgba(0, 0, 0, 0.45);
}

/* 卡片式记录列表，与 popup 任务列表同一视觉语言 */
.history-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.history-item {
  padding: 9px 12px 8px;
  border: 1px solid #f0f0f0;
  border-radius: 10px;
  background: #fafbfc;
}

.history-head {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.status {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 20px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 1;
  white-space: nowrap;
}

.status-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
}

.status.running {
  color: #0958d9;
  background: #e8f1ff;
}

.status.done {
  color: #389e0d;
  background: #f0f9eb;
}

.status.paused {
  color: #d46b08;
  background: #fff4e6;
}

.status.error {
  color: #cf1322;
  background: #fff1f0;
}

.history-time {
  flex: none;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: rgba(0, 0, 0, 0.45);
}

.history-meta {
  margin-left: auto;
  flex: none;
  font-size: 12px;
  color: rgba(0, 0, 0, 0.45);
  white-space: nowrap;
}

.history-retry {
  flex: none;
  height: auto;
  padding: 0 4px;
}

.history-message {
  margin-top: 6px;
  font-size: 13px;
  line-height: 1.6;
  color: rgba(0, 0, 0, 0.75);
  word-break: break-all;
}

.history-extra {
  margin-top: 2px;
  font-size: 12px;
  color: rgba(0, 0, 0, 0.45);
}

.history-extra.is-monitor {
  color: #1677ff;
}

.dir-empty {
  padding: 24px 0;
  text-align: center;
  color: rgba(0, 0, 0, 0.45);
}

/* 目录树限高内部滚动：子目录再多也不会把弹窗撑爆 */
.dir-tree-scroll {
  max-height: 55vh;
  overflow-y: auto;
  padding-right: 2px;
}

.dir-tip {
  margin-top: 14px;
  font-size: 12px;
  color: rgba(0, 0, 0, 0.45);
}
</style>
