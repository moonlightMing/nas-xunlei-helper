<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { message } from 'ant-design-vue';
import { bytes } from '@/utils/format';
import { copyText } from '@/utils/clipboard';
import type { ListTasksResponse, TaskActionResponse, TaskSummary } from '@/utils/messaging';
import { schedulePopupFit } from '@/utils/popupFit';
import {
  DEFAULT_TASK_SORT_MAP,
  filterTasks,
  normalizeTaskSortPreferenceMap,
  nextTaskSortPreferenceMap,
  sortTasks,
  TASK_SORT_FIELDS_BY_SCOPE,
  taskSortLabel,
  taskSortMenuLabel,
  type TaskSortField,
  type TaskSortPreferenceMap,
  type TaskScope,
} from '@/utils/taskSort';
import { getSendErrorMeta, type SendErrorCode } from '@/utils/sendErrors';
import { PHASE_PAUSABLE, PHASE_RESUMABLE, type XunleiPhase } from '@/utils/xunleiApi';

const PHASE_LABELS: Record<string, string> = {
  PHASE_TYPE_PENDING: '等待中',
  PHASE_TYPE_RUNNING: '下载中',
  PHASE_TYPE_PAUSED: '已暂停',
  PHASE_TYPE_ERROR: '失败',
  PHASE_TYPE_COMPLETE: '已完成',
};

const PHASE_TONES: Record<string, string> = {
  PHASE_TYPE_RUNNING: 'running',
  PHASE_TYPE_PENDING: 'pending',
  PHASE_TYPE_PAUSED: 'paused',
  PHASE_TYPE_ERROR: 'error',
  PHASE_TYPE_COMPLETE: 'done',
};

const scopeOptions = [
  { label: '进行中', value: 'ing' },
  { label: '已完成', value: 'done' },
];

/** 任务列表排序偏好的独立存储键，不进 nas_xunlei_settings（属弹窗 UI 偏好，非功能配置） */
const SORT_STORAGE_KEY = 'nas_xunlei_task_sort';
// 两个页签各自记忆偏好；服务端原序即创建时间倒序，不设「默认顺序」项

const scope = ref<'ing' | 'done'>('ing');
const tasks = ref<TaskSummary[]>([]);
/** 搜索关键词：按任务名或保存路径过滤，两个页签共用，弹窗关闭即失（不持久化） */
const keyword = ref('');
/** 状态筛选：仅「进行中」页签显示（已完成页签全是完成态，筛了无意义）；值保留，切回页签时恢复 */
const statusFilter = ref<'' | XunleiPhase>('');
/** 「进行中」页签的状态筛选选项，「全部」即空串默认项，文案与列表状态标签一致 */
const STATUS_FILTER_OPTIONS: { label: string; value: '' | XunleiPhase }[] = [
  { label: '全部', value: '' },
  { label: '下载中', value: 'PHASE_TYPE_RUNNING' },
  { label: '等待中', value: 'PHASE_TYPE_PENDING' },
  { label: '已暂停', value: 'PHASE_TYPE_PAUSED' },
  { label: '失败', value: 'PHASE_TYPE_ERROR' },
];
/** 总速度上抛给 App.vue，显示在「下载任务/发送链接」页签行右侧 */
const emit = defineEmits<{ (e: 'total-speed', value: number): void }>();
const sortMap = ref<TaskSortPreferenceMap>({
  ing: { ...DEFAULT_TASK_SORT_MAP.ing },
  done: { ...DEFAULT_TASK_SORT_MAP.done },
});
const scopeSort = computed(() => sortMap.value[scope.value as TaskScope]);
const displayTasks = computed(() =>
  sortTasks(filterTasks(tasks.value, keyword.value, statusFilter.value), scopeSort.value),
);
/** 列表被关键词/状态全部滤掉时的空态文案（两者都空时不会走到空态分支） */
const noMatchText = computed(() => {
  const kw = keyword.value.trim();
  const hasStatus = statusFilter.value !== '';
  if (kw && hasStatus) return `没有匹配「${kw}」且符合状态筛选的任务`;
  if (kw) return `没有匹配「${kw}」的任务`;
  return '没有符合状态筛选的任务';
});
const sortButtonLabel = computed(() => taskSortLabel(scopeSort.value.field, scopeSort.value.dir));
const sortFields = computed(() => TASK_SORT_FIELDS_BY_SCOPE[scope.value as TaskScope]);
const loading = ref(false);
const errorText = ref('');
const errorCode = ref<string>('');
/** 服务端建议的刷新间隔（秒），夹在 2-10 之间 */
const intervalSeconds = ref(3);
const pendingIds = ref<Set<string>>(new Set());

let timer: ReturnType<typeof setTimeout> | null = null;
/** 卸载后不再排下一轮轮询，避免在途请求返回时又把定时器拉起来 */
let unmounted = false;

/**
 * 操作后服务端状态机更新有滞后（PATCH 返回 ok 后立刻回读仍可能是旧 phase），
 * 乐观值在保护窗内不被轮询数据冲掉；服务端跟上后解除保护，窗口过期则如实显示服务端状态。
 */
const OPTIMISTIC_TTL_MS = 10_000;
const optimisticPhase = new Map<string, { phase: XunleiPhase; at: number }>();
const optimisticDeleted = new Map<string, number>();

const reconcileTasks = (incoming: TaskSummary[]): TaskSummary[] => {
  const now = Date.now();
  for (const [id, exp] of optimisticPhase) if (now - exp.at > OPTIMISTIC_TTL_MS) optimisticPhase.delete(id);
  for (const [id, at] of optimisticDeleted) if (now - at > OPTIMISTIC_TTL_MS) optimisticDeleted.delete(id);
  let list = incoming;
  if (optimisticDeleted.size) list = list.filter((t) => !optimisticDeleted.has(t.id));
  if (optimisticPhase.size) {
    list = list.map((t) => {
      const exp = optimisticPhase.get(t.id);
      if (!exp) return t;
      if (t.phase === exp.phase) {
        optimisticPhase.delete(t.id); // 服务端已跟上，解除保护
        return t;
      }
      return { ...t, phase: exp.phase };
    });
  }
  return list;
};

const statusTone = (phase: string): string => PHASE_TONES[phase] ?? 'pending';

const messageTone = (phase: string): string => {
  if (phase === 'PHASE_TYPE_PAUSED') return 'warn';
  return 'info';
};

/** 失败任务的悬停原因（迅雷 message 字段原文）；非失败或无内容时不显示 tooltip */
const failureTip = (task: TaskSummary): string | undefined =>
  task.phase === 'PHASE_TYPE_ERROR' && task.message ? task.message : undefined;

/** 点击任务名复制完整名称（通常即资源名/番号名），便于贴去其它工具查询 */
const copyTaskName = (task: TaskSummary) => {
  void copyText(task.name);
};

/** 复制任务原始下载链接（磁力 / 直链）；本地任务没有 url 时按钮不渲染 */
const copyTaskLink = (task: TaskSummary) => {
  if (!task.url) return;
  void copyText(task.url, '下载链接');
};

/** 进行中页签所有下载中任务的速度之和（字节/秒），等待 / 暂停 / 失败任务不计入 */
const totalSpeed = computed(() =>
  tasks.value.reduce((sum, task) => (task.phase === 'PHASE_TYPE_RUNNING' ? sum + task.speed : sum), 0),
);

watch(totalSpeed, (value) => emit('total-speed', value), { immediate: true });

const statText = (task: TaskSummary): string => {
  const percent = `${Math.max(0, Math.min(100, Math.round(task.progress)))}%`;
  if (task.phase === 'PHASE_TYPE_COMPLETE') return bytes(task.totalSize);
  if (task.phase === 'PHASE_TYPE_RUNNING') {
    return `${percent} · ${bytes(task.speed)}/s · ${bytes(task.totalSize)}`;
  }
  return `${percent} · ${bytes(task.checkedSize)} / ${bytes(task.totalSize)}`;
};

const schedule = () => {
  if (timer) clearTimeout(timer);
  if (unmounted) return;
  const delay = Math.min(10, Math.max(2, intervalSeconds.value)) * 1000;
  timer = setTimeout(() => void load(true), delay);
};

/** 静默轮询失败时保留旧列表，只叠加错误提示，避免列表闪空再恢复 */
const load = async (silent = false) => {
  if (!silent) loading.value = true;
  try {
    const response = (await chrome.runtime.sendMessage({
      type: 'tasks',
      action: 'list',
      data: { tab: scope.value, limit: 50 },
    })) as ListTasksResponse | undefined;
    if (!response) {
      errorText.value = '后台无响应，请确认扩展已重载';
      errorCode.value = 'unknown';
      if (!silent) tasks.value = [];
      return;
    }
    if (!response.ok) {
      errorText.value = response.message || '读取下载任务失败';
      errorCode.value = response.code ?? 'unknown';
      if (!silent) tasks.value = [];
      return;
    }
    errorText.value = '';
    errorCode.value = '';
    tasks.value = reconcileTasks(response.tasks);
    if (response.expiresIn) intervalSeconds.value = response.expiresIn;
  } catch (error) {
    errorText.value = (error as Error).message || '读取下载任务失败';
    errorCode.value = 'unknown';
    if (!silent) tasks.value = [];
  } finally {
    loading.value = false;
    schedule();
    // 钉住状态下任务增减只改变列表内部滚动量、不触发 body 尺寸变化，需手动安排复核
    schedulePopupFit();
  }
};

const runAction = async (task: TaskSummary, action: 'operate' | 'delete', phase?: XunleiPhase) => {
  if (pendingIds.value.has(task.id)) return;
  pendingIds.value = new Set(pendingIds.value).add(task.id);
  try {
    const data = action === 'delete' ? { ids: [task.id] } : { id: task.id, phase };
    const response = (await chrome.runtime.sendMessage({
      type: 'tasks',
      action,
      data,
    })) as TaskActionResponse | undefined;
    if (!response?.ok) {
      message.error(response?.message || (action === 'delete' ? '删除失败' : '操作失败'));
      return;
    }
    message.success(response.message ?? '已处理');
    // 乐观更新：先按操作结果改本地状态让界面跟手；登记保护窗避免随后的刷新
    // 用服务端滞后状态把界面冲回去（服务端状态机更新有几秒延迟）
    if (action === 'delete') {
      tasks.value = tasks.value.filter((t) => t.id !== task.id);
      optimisticDeleted.set(task.id, Date.now());
    } else if (phase) {
      tasks.value = tasks.value.map((t) => (t.id === task.id ? { ...t, phase } : t));
      optimisticPhase.set(task.id, { phase, at: Date.now() });
    }
    await load(true);
  } catch (error) {
    message.error((error as Error).message || '操作失败');
  } finally {
    const next = new Set(pendingIds.value);
    next.delete(task.id);
    pendingIds.value = next;
  }
};

const handleOpenXunlei = async () => {
  await chrome.runtime.sendMessage({ type: 'xunlei', action: 'open' });
  window.close();
};

/** 进行中页签内可暂停 / 可继续的任务数，为 0 时批量按钮禁用（与单任务按钮同一套判断） */
const pausableCount = computed(() => tasks.value.filter((t) => PHASE_PAUSABLE.includes(t.phase)).length);
const resumableCount = computed(() => tasks.value.filter((t) => PHASE_RESUMABLE.includes(t.phase)).length);

const bulkBusy = ref<'' | 'pause' | 'resume'>('');

const runBulkAction = async (phase: 'PHASE_TYPE_PAUSED' | 'PHASE_TYPE_RUNNING') => {
  if (bulkBusy.value) return;
  bulkBusy.value = phase === 'PHASE_TYPE_PAUSED' ? 'pause' : 'resume';
  try {
    const response = (await chrome.runtime.sendMessage({
      type: 'tasks',
      action: 'operate-all',
      data: { phase },
    })) as TaskActionResponse | undefined;
    if (!response?.ok) {
      message.error(response?.message || '操作失败');
      return;
    }
    message.success(response.message ?? '已处理');
    // 乐观更新：只对服务端已受理的任务应用目标状态，登记保护窗避免被滞后轮询冲回
    const succeeded = response.succeededIds ?? [];
    if (succeeded.length) {
      const hit = new Set(succeeded);
      tasks.value = tasks.value.map((t) => (hit.has(t.id) ? { ...t, phase } : t));
      for (const id of succeeded) optimisticPhase.set(id, { phase, at: Date.now() });
    }
    await load(true);
  } catch (error) {
    message.error((error as Error).message || '操作失败');
  } finally {
    bulkBusy.value = '';
  }
};

const errorMeta = () => (errorCode.value ? getSendErrorMeta(errorCode.value as SendErrorCode) : null);

const restoreSortPref = async () => {
  try {
    const stored = await chrome.storage.local.get(SORT_STORAGE_KEY);
    sortMap.value = normalizeTaskSortPreferenceMap(stored?.[SORT_STORAGE_KEY]);
  } catch {
    // 读不到偏好就用默认排序，不阻塞列表加载
  }
};

const handleSortMenuClick = ({ key }: { key: string | number }) => {
  sortMap.value = nextTaskSortPreferenceMap(sortMap.value, scope.value as TaskScope, key as TaskSortField);
  void chrome.storage.local
    .set({ [SORT_STORAGE_KEY]: sortMap.value })
    .catch(() => undefined); // 写失败退化为仅本次弹窗内生效
};

onMounted(() => {
  void restoreSortPref();
  void load();
});
onBeforeUnmount(() => {
  unmounted = true;
  if (timer) clearTimeout(timer);
});
</script>

<template>
  <div class="tasks">
    <div class="toolbar">
      <span class="toolbar-left">
        <a-segmented
          v-model:value="scope"
          :options="scopeOptions"
          size="small"
          @change="void load(true)"
        />
        <template v-if="scope === 'ing'">
          <a-button
            class="bulk-btn"
            :class="{ 'is-busy': bulkBusy === 'resume' }"
            size="small"
            title="全部开始：继续所有已暂停 / 失败的任务"
            aria-label="全部开始"
            :disabled="resumableCount === 0 || bulkBusy !== ''"
            @click="void runBulkAction('PHASE_TYPE_RUNNING')"
          >
            <svg v-if="bulkBusy === 'resume'" class="ico spinner" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="9" />
            </svg>
            <svg v-else class="ico" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M8.5 6v12c0 .8.9 1.3 1.6.9l9.5-6c.6-.4.6-1.3 0-1.7l-9.5-6c-.7-.5-1.6 0-1.6.8z" />
            </svg>
          </a-button>
          <a-button
            class="bulk-btn"
            :class="{ 'is-busy': bulkBusy === 'pause' }"
            size="small"
            title="全部暂停：暂停所有下载中 / 等待中的任务"
            aria-label="全部暂停"
            :disabled="pausableCount === 0 || bulkBusy !== ''"
            @click="void runBulkAction('PHASE_TYPE_PAUSED')"
          >
            <svg v-if="bulkBusy === 'pause'" class="ico spinner" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="9" />
            </svg>
            <svg v-else class="ico" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M9.5 5.5v13M14.5 5.5v13" />
            </svg>
          </a-button>
        </template>
      </span>
      <span class="toolbar-actions">
        <a-dropdown :trigger="['click']" placement="bottomRight">
          <a-button size="small" title="排序方式，再次点击当前项可切换升 / 降序">
            {{ sortButtonLabel }}
          </a-button>
          <template #overlay>
            <a-menu :selected-keys="[scopeSort.field]" @click="handleSortMenuClick">
              <a-menu-item v-for="field in sortFields" :key="field">
                {{ taskSortMenuLabel(field, scopeSort) }}
              </a-menu-item>
            </a-menu>
          </template>
        </a-dropdown>
        <a-button size="small" :loading="loading" @click="void load()">刷新</a-button>
      </span>
    </div>

    <!-- 列表为空时不渲染搜索行：没有可搜的对象，空弹窗也少占一行 -->
    <div v-if="tasks.length > 0" class="search-row">
      <a-input
        v-model:value="keyword"
        class="search"
        size="small"
        placeholder="搜索任务名或路径"
        allow-clear
      >
        <template #prefix>
          <svg class="search-ico" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="11" cy="11" r="6.5" />
            <path d="M15.8 15.8 20 20" />
          </svg>
        </template>
      </a-input>
      <!-- 状态筛选只在「进行中」页签出现（已完成页签全是完成态）；
           「全部」是显式默认项，不提供清空按钮 -->
      <a-select
        v-if="scope === 'ing'"
        class="status-filter"
        size="small"
        :value="statusFilter"
        :options="STATUS_FILTER_OPTIONS"
        title="按状态筛选任务"
        @change="(value: unknown) => (statusFilter = value as '' | XunleiPhase)"
      />
    </div>

    <a-alert v-if="errorText" type="warning" show-icon class="error">
      <template #message>{{ errorText }}</template>
      <template #description>
        <span>{{ errorMeta()?.hint }}</span>
        <a v-if="tasks.length === 0" class="link" @click="handleOpenXunlei">打开迅雷页面</a>
      </template>
    </a-alert>

    <a-spin :spinning="loading && tasks.length === 0">
      <p v-if="!errorText && !loading && tasks.length === 0" class="empty">
        {{ scope === 'ing' ? '暂无进行中的任务' : '暂无已完成任务' }}
      </p>
      <!-- 过滤是本地即时计算，有任务但全被关键词/状态滤掉时如实提示（loading/error 期间也成立） -->
      <p v-else-if="tasks.length > 0 && displayTasks.length === 0" class="empty">
        {{ noMatchText }}
      </p>
      <ul v-else class="list">
        <li
          v-for="task in displayTasks"
          :key="task.id"
          class="item"
          :class="{ 'is-complete': task.phase === 'PHASE_TYPE_COMPLETE' }"
        >
          <div class="item-head">
            <span class="name" :title="`${task.name}（点击复制）`" @click="copyTaskName(task)">{{ task.name }}</span>
            <!-- 失败原因来自迅雷任务的 message 字段，仅在失败且有内容时悬停显示 -->
            <a-tooltip :title="failureTip(task)">
              <span class="status" :class="statusTone(task.phase)">
                <i class="status-dot" />
                {{ PHASE_LABELS[task.phase] ?? task.phase }}
              </span>
            </a-tooltip>
            <span class="actions">
              <button
                v-if="task.url"
                type="button"
                class="act"
                title="复制下载链接"
                aria-label="复制下载链接"
                @click="copyTaskLink(task)"
              >
                <svg class="ico" viewBox="0 0 24 24" aria-hidden="true">
                  <rect x="9" y="9" width="11" height="11" rx="2" />
                  <path d="M5.5 15H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v.5" />
                </svg>
              </button>
              <button
                v-if="task.phase === 'PHASE_TYPE_RUNNING' || task.phase === 'PHASE_TYPE_PENDING'"
                type="button"
                class="act"
                :class="{ 'is-busy': pendingIds.has(task.id) }"
                title="暂停"
                aria-label="暂停"
                :disabled="pendingIds.has(task.id)"
                @click="void runAction(task, 'operate', 'PHASE_TYPE_PAUSED')"
              >
                <svg v-if="pendingIds.has(task.id)" class="ico spinner" viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="12" cy="12" r="9" />
                </svg>
                <svg v-else class="ico" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M9.5 5.5v13M14.5 5.5v13" />
                </svg>
              </button>
              <button
                v-else-if="task.phase === 'PHASE_TYPE_PAUSED' || task.phase === 'PHASE_TYPE_ERROR'"
                type="button"
                class="act"
                :class="{ 'is-busy': pendingIds.has(task.id) }"
                title="继续"
                aria-label="继续"
                :disabled="pendingIds.has(task.id)"
                @click="void runAction(task, 'operate', 'PHASE_TYPE_RUNNING')"
              >
                <svg v-if="pendingIds.has(task.id)" class="ico spinner" viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="12" cy="12" r="9" />
                </svg>
                <svg v-else class="ico" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M8.5 6v12c0 .8.9 1.3 1.6.9l9.5-6c.6-.4.6-1.3 0-1.7l-9.5-6c-.7-.5-1.6 0-1.6.8z" />
                </svg>
              </button>
              <a-popconfirm
                title="删除后迅雷会同时移除已下载的文件，确定？"
                ok-text="删除"
                cancel-text="取消"
                @confirm="void runAction(task, 'delete')"
              >
                <button
                  type="button"
                  class="act danger"
                  :class="{ 'is-busy': pendingIds.has(task.id) }"
                  title="删除"
                  aria-label="删除"
                  :disabled="pendingIds.has(task.id)"
                >
                  <svg v-if="pendingIds.has(task.id)" class="ico spinner" viewBox="0 0 24 24" aria-hidden="true">
                    <circle cx="12" cy="12" r="9" />
                  </svg>
                  <svg v-else class="ico" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M4.5 6.6h15" />
                    <path d="M10 6.6V5.4c0-.8.6-1.4 1.4-1.4h1.2c.8 0 1.4.6 1.4 1.4v1.2" />
                    <path d="M6.6 6.6l.9 12c.06.9.8 1.6 1.7 1.6h5.6c.9 0 1.64-.7 1.7-1.6l.9-12" />
                    <path d="M10 10.6v6.2M14 10.6v6.2" />
                  </svg>
                </button>
              </a-popconfirm>
            </span>
          </div>
          <a-progress
            v-if="task.phase !== 'PHASE_TYPE_COMPLETE'"
            :percent="Math.max(0, Math.min(100, task.progress))"
            size="small"
            :show-info="false"
            :status="task.phase === 'PHASE_TYPE_ERROR' ? 'exception' : 'active'"
          />
          <div class="item-meta">
            <span class="stat">{{ statText(task) }}</span>
            <span v-if="task.realPath" class="path" :title="task.realPath">{{ task.realPath }}</span>
          </div>
          <!-- 失败原因在右上状态 tag 悬停展示，这里不再重复整行红字 -->
          <div
            v-if="task.message && task.phase !== 'PHASE_TYPE_COMPLETE' && task.phase !== 'PHASE_TYPE_ERROR'"
            class="message"
            :class="messageTone(task.phase)"
          >
            {{ task.message }}
          </div>
        </li>
      </ul>
    </a-spin>
  </div>
</template>

<style scoped>
.tasks {
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 1 1 auto;
  /* 弹窗被限高、#app 钉到视口高度后，这里必须可收缩才能把压缩传给列表 */
  min-height: 0;
  min-width: 0;
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-shrink: 0;
}

.toolbar-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}

/* 换页签走静默加载（load(true)），刷新按钮只在手动点击时转 spinner——
   切页签过程工具栏没有任何宽度变化，排序按钮不会被推挤 */

/* 页签与批量按钮编成左组贴左对齐，按钮组贴右；左组可收缩，
   超高倍缩放的窄弹窗里不撑爆工具栏（总速度已上移到页签行右侧） */
.toolbar-left {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  flex: 0 1 auto;
  min-width: 0;
}

/* 批量按钮 busy 时图标换成 3/4 圆弧旋转（同任务行操作）。
   不用 antd :loading——它会在自绘图标旁再插一个转圈节点，按钮变宽且图标被挤出 */
.bulk-btn .spinner circle {
  stroke-dasharray: 42 14;
}

.bulk-btn.is-busy .ico {
  animation: act-spin 0.7s linear infinite;
}

/* 搜索行独占一行：工具栏在超高倍缩放下已经很挤（总速度为此移到页签行），
   不再把输入框塞进工具栏与前两组争宽；状态筛选贴右，输入框吃剩余宽度 */
.search-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  min-width: 0;
}

.search {
  flex: 1 1 auto;
  min-width: 0;
}

.status-filter {
  flex: none;
  width: 86px;
}

.search :deep(.ant-input-prefix) {
  margin-inline-end: 6px;
  color: rgba(0, 0, 0, 0.3);
}

.search-ico {
  display: block;
  width: 13px;
  height: 13px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.error {
  margin-bottom: 0;
  flex-shrink: 0;
}

.link {
  margin-left: 6px;
}

/* auto 上下边距让空提示在拉伸后的面板里垂直居中（a-spin 有两层包装需要一起拉伸）。
   basis 必须 auto：弹窗高度按内容自适应，basis 0 会让内容高度对自动计高不可见，
   弹窗被冻结在初始高度，列表提前出现内部滚动条 */
.tasks :deep(.ant-spin-nested-loading),
.tasks :deep(.ant-spin-container) {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.empty {
  margin: auto 0;
  padding: 24px 0;
  text-align: center;
  font-size: 13px;
  color: rgba(0, 0, 0, 0.35);
}

/* 弹性吃满面板剩余高度并在列表内部滚动（文档级已在 style.css 禁滚）；
   basis auto 让任务自然高度参与弹窗自动计高（弹窗随之长高），
   340px 上限之后才在列表内部滚动；弹窗被限高时剩余空间不足 340px，
   随 #app 钉住进一步压缩，保证列表底边与页脚始终可达 */
.list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  /* 底部内边距让滚动到列表末尾时最后一张卡片不贴着容器下边缘 */
  padding: 0 0 8px;
  list-style: none;
  flex: 1 1 auto;
  min-height: 0;
  max-height: 340px;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
}

.item {
  /* 保持自然高度不被列表容器压缩（压缩会裁内容而不是出滚动条） */
  flex: none;
  min-width: 0;
  overflow: hidden;
  padding: 9px 12px 8px;
  border: 1px solid #f0f0f0;
  border-radius: 10px;
  background: #fafbfc;
}

.item-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
  color: rgba(0, 0, 0, 0.88);
  cursor: pointer;
}

.status {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 20px;
  padding: 0 8px;
  border-radius: 6px;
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

.status.pending {
  color: #8c8c8c;
  background: #f2f3f5;
}

.status.paused {
  color: #d46b08;
  background: #fff4e6;
}

.status.error {
  color: #cf1322;
  background: #fff1f0;
}

.status.done {
  color: #389e0d;
  background: #f0f9eb;
}

.item :deep(.ant-progress.ant-progress-line) {
  margin-inline-end: 0;
}

.item :deep(.ant-progress) {
  margin-top: 7px;
}

.item :deep(.ant-progress-inner) {
  background: rgba(0, 0, 0, 0.06);
}

.item-meta {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  margin-top: 3px;
  font-size: 12px;
  color: rgba(0, 0, 0, 0.45);
}

.stat {
  flex: none;
  font-variant-numeric: tabular-nums;
}

.path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: right;
  color: rgba(0, 0, 0, 0.35);
}

.item.is-complete .item-meta {
  margin-top: 8px;
}

.message {
  margin-top: 4px;
  font-size: 12px;
}

.message.info {
  color: rgba(0, 0, 0, 0.45);
}

.message.warn {
  color: #d46b08;
}

/* 操作收进标题行右上角：默认灰、悬停才显色，删除保持二次确认 */
.actions {
  flex: none;
  display: inline-flex;
  gap: 2px;
  margin-left: 2px;
}

.act {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: rgba(0, 0, 0, 0.35);
  cursor: pointer;
  transition:
    background-color 0.15s,
    color 0.15s;
}

.act:hover:not(:disabled) {
  background: rgba(0, 0, 0, 0.05);
  color: rgba(0, 0, 0, 0.65);
}

.act:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* 操作进行中：图标换成 3/4 圆弧旋转（r=9 周长约 56.5，42/14 取四分之三弧） */
.act .spinner circle {
  stroke-dasharray: 42 14;
}

.act.is-busy .ico {
  animation: act-spin 0.7s linear infinite;
}

@keyframes act-spin {
  to {
    transform: rotate(360deg);
  }
}

.act.danger:hover:not(:disabled) {
  background: #fff1f0;
  color: #cf1322;
}

.ico {
  display: block;
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
}
</style>
