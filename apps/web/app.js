/**
 * 团队协作工作台（v2.2）：固定一屏、无整页滚动。
 *
 * 这版的重点是"人话"和"别丢东西"：
 *  - 提交队列、审批人选择会存在浏览器本地，切会话回来不丢
 *  - 消息里只讲相对路径，不讲快照 id
 *  - 已读即消失，也可以手动删除
 *  - 变动日志 = 提交 + 退回，一条一行
 */
import { escapeHtml, shortPath, pathListText, timeText, dateTimeText, sizeText } from './lib/format.js';

const state = {
  center: null,
  projectId: null,
  /** 提交队列：path -> {path,status,add,del,manual} */
  queue: new Map(),
  /** 选中的审批人 memberId */
  reviewers: new Set(),
  messages: [],
  members: [],
  jobs: [],
  repo: null,
  log: [],
  /** 本机出借中的租约（别人征集过来的任务） */
  leases: [],
  picker: { path: '', entries: [], parent: null, selected: new Set() },
};

const $ = (id) => document.getElementById(id);

/* ------------------------------ 基础 ------------------------------ */

async function api(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text === '' ? null : JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!response.ok) {
    const error = new Error(data?.error ?? `HTTP ${response.status}`);
    error.data = data;
    error.status = response.status;
    throw error;
  }
  return data;
}

let toastTimer = null;
function toast(message, isError = false) {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3500);
}

function memberName(memberId) {
  const found = state.members.find((member) => member.memberId === memberId);
  return found?.displayName ?? memberId ?? '—';
}

function displayPath(value) {
  const text = String(value ?? '');
  const repo = state.repo;
  if (repo === null || typeof repo.workspaceDir !== 'string') return text;
  const base = repo.workspaceDir.split(/[\\/]/).filter(Boolean).pop() ?? '';
  if (base === '') return text;
  const sub = typeof repo.subdir === 'string' && repo.subdir !== '' ? repo.subdir.replaceAll('/', '\\') + '\\' : '';
  const path = text.replaceAll('/', '\\');
  return path.startsWith(`${base}\\`) ? path : `${base}\\${sub}${path}`;
}
/* ------------------------------ 弹层 ------------------------------ */

function askModal(spec) {
  return new Promise((resolve) => {
    const modal = $('modal');
    const body = $('modal-body');
    $('modal-title').textContent = spec.title;
    const note = spec.note ? `<div class="diff-note">${spec.note}</div>` : '';
    body.innerHTML =
      note +
      (spec.fields ?? [])
        .map((field) => {
          if (field.type === 'select') {
            const options = (field.options ?? [])
              .map(
                (option) =>
                  `<option value="${escapeHtml(option.value)}"${option.value === field.value ? ' selected' : ''}>${escapeHtml(option.label)}</option>`,
              )
              .join('');
            return `<label class="field">${escapeHtml(field.label)}<select data-field="${escapeHtml(field.id)}">${options}</select></label>`;
          }
          if (field.type === 'textarea') {
            return `<label class="field">${escapeHtml(field.label)}<textarea data-field="${escapeHtml(field.id)}" rows="${Number(field.rows) || 3}" placeholder="${escapeHtml(field.placeholder ?? '')}">${escapeHtml(field.value ?? '')}</textarea></label>`;
          }
          const type = field.type === 'password' ? 'password' : 'text';
          return `<label class="field">${escapeHtml(field.label)}<input type="${type}" data-field="${escapeHtml(field.id)}" placeholder="${escapeHtml(field.placeholder ?? '')}" value="${escapeHtml(field.value ?? '')}" autocomplete="off" /></label>`;
        })
        .join('');
    $('modal-confirm').textContent = spec.confirmLabel ?? '确定';
    modal.classList.remove('hidden');

    const cleanup = (value) => {
      modal.classList.add('hidden');
      body.innerHTML = '';
      $('modal-confirm').removeEventListener('click', onConfirm);
      $('modal-cancel').removeEventListener('click', onCancel);
      modal.removeEventListener('click', onBackdrop);
      resolve(value);
    };
    const collect = () => {
      const result = {};
      for (const element of body.querySelectorAll('[data-field]')) result[element.dataset.field] = element.value;
      return result;
    };
    const onConfirm = () => cleanup(collect());
    const onCancel = () => cleanup(null);
    const onBackdrop = (event) => {
      if (event.target === modal) cleanup(null);
    };
    $('modal-confirm').addEventListener('click', onConfirm);
    $('modal-cancel').addEventListener('click', onCancel);
    modal.addEventListener('click', onBackdrop);
  });
}

/** 只读信息弹层（HTML 内容，自带转义由调用方负责）。 */
function showInfoModal(title, html, confirmLabel = '关闭') {
  return new Promise((resolve) => {
    const modal = $('modal');
    const body = $('modal-body');
    $('modal-title').textContent = title;
    body.innerHTML = html;
    $('modal-confirm').textContent = confirmLabel;
    modal.classList.remove('hidden');
    const cleanup = () => {
      modal.classList.add('hidden');
      body.innerHTML = '';
      $('modal-confirm').removeEventListener('click', cleanup);
      $('modal-cancel').removeEventListener('click', cleanup);
      modal.removeEventListener('click', onBackdrop);
      resolve();
    };
    const onBackdrop = (event) => {
      if (event.target === modal) cleanup();
    };
    $('modal-confirm').addEventListener('click', cleanup);
    $('modal-cancel').addEventListener('click', cleanup);
    modal.addEventListener('click', onBackdrop);
  });
}

async function confirmAction(title, confirmLabel = '确定') {
  const result = await askModal({ title, confirmLabel, fields: [] });
  return result !== null;
}

/* ------------------------------ 本地持久化（提交流程不丢） ------------------------------ */

const storageKey = (suffix) => (state.projectId === null ? null : `tp.${suffix}.${state.projectId}`);

function saveDraft() {
  const key = storageKey('draft');
  if (key === null) return;
  try {
    localStorage.setItem(
      key,
      JSON.stringify({
        queue: [...state.queue.values()],
        reviewers: [...state.reviewers],
        message: $('commit-message').value,
      }),
    );
  } catch {
    // 存不了就算了，不影响使用
  }
}

function loadDraft() {
  const key = storageKey('draft');
  if (key === null) return;
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return;
    const data = JSON.parse(raw);
    if (Array.isArray(data.queue)) {
      for (const item of data.queue) {
        if (typeof item?.path === 'string' && item.path !== '') {
          state.queue.set(item.path, {
            path: item.path,
            status: item.status ?? 'modified',
            add: item.add ?? 0,
            del: item.del ?? 0,
            manual: item.manual !== false,
          });
        }
      }
    }
    if (Array.isArray(data.reviewers)) {
      for (const id of data.reviewers) if (typeof id === 'string') state.reviewers.add(id);
    }
    const message = $('commit-message');
    if (message !== null && typeof data.message === 'string') message.value = data.message;
  } catch {
    // 草稿损坏就当没有
  }
}

/* ------------------------------ 加载 ------------------------------ */

/**
 * 进入工作台 = "这些新消息我看到了"：只推进红点确认水位，**不标记已读**。
 * 消息是否已读由用户手动点「已读」决定，两者分开。
 */
let ackLock = false;
async function ackOnEnter(center) {
  if (ackLock) return;
  if (center.hasNew !== true) return;
  ackLock = true;
  try {
    await api('POST', '/api/center/ack', {
      lamport: center.latestLamport ?? 0,
      eventCount: center.latestEventCount ?? 0,
    });
    await loadCenter();
  } catch {
    // 确认失败不影响使用
  } finally {
    ackLock = false;
  }
}

async function loadCenter() {
  const center = await api('GET', '/api/center');
  const firstLoad = state.projectId === null && center.top.projectId !== '';
  state.center = center;
  state.projectId = center.top.projectId || null;
  state.members = center.members ?? [];
  state.messages = center.messages ?? [];

  const joined = state.projectId !== null;
  $('welcome').classList.toggle('hidden', joined);
  $('app').classList.toggle('hidden', !joined);
  if (!joined) {
    $('project-name').textContent = '未加入项目';
    return;
  }
  if (firstLoad) loadDraft();
  // 工作台在前台可见时，每次刷新都确认一次红点（不必等手动已读）
  void ackOnEnter(center);
  renderTop(center);
  renderCommit(center);
  renderCompute(center);
  renderMembers(center);
  renderMessages(center);
  void loadJobs();
  void loadLog();
}

async function loadJobs() {
  try {
    const data = await api('GET', '/api/compute/jobs');
    state.jobs = data.jobs ?? [];
    state.leases = data.leases ?? [];
    if (state.center !== null) renderCompute(state.center);
  } catch {
    state.jobs = [];
    state.leases = [];
  }
}

async function loadLog() {
  if (state.projectId === null) return;
  try {
    const data = await api('GET', `/api/projects/${state.projectId}/log?limit=80`);
    state.log = data.entries ?? [];
    renderLog();
  } catch {
    // 日志是展示项，失败不打断主界面
  }
}

async function loadRepo() {
  try {
    const data = await api('GET', '/api/repo');
    state.repo = data.repo ?? null;
  } catch {
    state.repo = null;
  }
  // 仓库信息决定日志里的路径前缀，拿到后补渲染一次
  if (state.log.length > 0) renderLog();
}

async function refresh() {
  try {
    await loadCenter();
  } catch (error) {
    toast(`状态加载失败：${error.message}`, true);
  }
}

/* ------------------------------ 顶栏 ------------------------------ */

function renderTop(center) {
  const sync = center.top.sync ?? {};
  const syncError = typeof sync.lastError === 'string' && sync.lastError !== '' ? sync.lastError : '';
  // 写失败（如上传被拒）时连接仍是 connected，但用户必须能看到"同步异常"
  $('conn-dot').className = `dot ${sync.connection === 'connected' && syncError === '' ? 'ok' : 'bad'}`;
  $('conn-dot').title = syncError;
  $('project-name').textContent = center.top.projectName;
  $('online-text').textContent = `在线 ${center.top.online}/${center.top.total}${syncError ? ' · 同步异常' : ''}`;
  $('online-text').title = syncError;

  // 算力没开时状态没有意义：固定显示「正常」，芯片不可点
  const computeOn = center.compute?.enabled === true;
  for (const chip of $('presence-chips').querySelectorAll('.chip')) {
    const wanted = computeOn ? center.me.presence : 'present';
    chip.classList.toggle('active', chip.dataset.presence === wanted);
    chip.classList.toggle('disabled', !computeOn);
    chip.title = '';
  }
}

/* ------------------------------ 提交 ------------------------------ */

function renderCommit(center) {
  const changed = center.changes.items ?? [];
  const changedMap = new Map(changed.map((item) => [item.path, item]));
  for (const [path, item] of state.queue) {
    const latest = changedMap.get(path);
    if (latest !== undefined && item.manual !== true) {
      item.status = latest.status;
      item.add = latest.add;
      item.del = latest.del;
    }
  }

  const total = center.changes.total ?? changed.length;
  $('changes-count').textContent =
    (total > changed.length ? `${total} 个改动（显示 ${changed.length}）` : `${total} 个改动`) +
    (state.queue.size > 0 ? ` · 已选 ${state.queue.size}` : '');

  renderReviewerButton();

  const box = $('commit-queue');
  if (state.queue.size === 0) {
    box.innerHTML = '<div class="empty">提交队列是空的。点右上「+ 选择文件」挑文件，或「加入全部改动」。</div>';
    return;
  }
  box.innerHTML = [...state.queue.values()]
    .map((item) => {
      const badge = item.manual ? '手动' : item.status === 'added' ? '新增' : item.status === 'deleted' ? '删除' : '修改';
      const tone = item.manual ? 'modified' : item.status;
      const stat = item.manual ? '' : `<span class="file-stat">+${item.add ?? 0}/-${item.del ?? 0}</span>`;
      return `<div class="queue-item">
        <span class="badge ${tone}">${badge}</span>
        <span class="file-path" title="${escapeHtml(item.path)}">${escapeHtml(shortPath(item.path, 64))}</span>
        ${stat}
        <button class="file-diff" data-remove="${escapeHtml(item.path)}" title="从队列移除">×</button>
      </div>`;
    })
    .join('');
}

/* ------------------------------ 审批人下拉 ------------------------------ */

function renderReviewerButton() {
  const button = $('reviewer-button');
  const chosen = state.members.filter((member) => state.reviewers.has(member.memberId));
  button.textContent =
    chosen.length === 0 ? '审批人（选填）' : `审批人：${chosen.map((member) => member.displayName).join('、')}`;
  button.title = chosen.length === 0 ? '不选审批人则直接合入主干' : chosen.map((member) => member.displayName).join('、');
}

function renderReviewerMenu() {
  const menu = $('reviewer-menu');
  const candidates = state.members.filter((member) => !member.isMe);
  menu.innerHTML =
    candidates.length === 0
      ? '<div class="empty">项目里还没有别的成员</div>'
      : candidates
          .map(
            (member) => `<label class="dropdown-item">
              <input type="radio" name="tp-reviewer" data-reviewer="${escapeHtml(member.memberId)}"${state.reviewers.has(member.memberId) ? ' checked' : ''} />
              <span class="member-name">${escapeHtml(member.displayName)}${member.role === 'leader' ? '（队长）' : ''}</span>
            </label>`,
          )
          .join('');
}

/* ------------------------------ 文件选择器 ------------------------------ */

async function openPicker(relPath = '') {
  try {
    const data = await api('GET', `/api/projects/${state.projectId}/files?path=${encodeURIComponent(relPath)}`);
    state.picker.path = data.path ?? '';
    state.picker.parent = data.parent ?? null;
    state.picker.entries = data.entries ?? [];
    renderPicker();
    $('picker').classList.remove('hidden');
  } catch (error) {
    toast(`打开目录失败：${error.message}`, true);
  }
}

function renderPicker() {
  const picker = state.picker;
  $('picker-path').textContent = picker.path === '' ? '/' : `/${picker.path}`;
  $('picker-up').disabled = picker.parent === null;
  $('picker-selected').textContent = `已选 ${picker.selected.size} 个`;
  $('picker-list').innerHTML =
    picker.entries.length === 0
      ? '<div class="empty">这个目录是空的。</div>'
      : picker.entries
          .map((entry) => {
            if (entry.kind === 'dir') {
              return `<div class="picker-row" data-dir="${escapeHtml(entry.path)}">
                <span class="picker-icon">▸</span>
                <span class="file-path">${escapeHtml(entry.name)}/</span>
                <button class="btn tiny ghost picker-dir-add" data-add-dir="${escapeHtml(entry.path)}" title="把这个文件夹里的所有文件加入提交队列">整个加入</button>
              </div>`;
            }
            const checked = picker.selected.has(entry.path) || state.queue.has(entry.path);
            return `<div class="picker-row${checked ? ' selected' : ''}" data-pick="${escapeHtml(entry.path)}">
              <input type="checkbox" ${checked ? 'checked' : ''} />
              <span class="file-path">${escapeHtml(entry.name)}</span>
              <span class="file-stat">${sizeText(entry.size)}</span>
            </div>`;
          })
          .join('');
}

/** 把一个文件夹（递归）里的所有文件加入提交队列。 */
async function addWholeFolder(relDir) {
  try {
    const data = await api('GET', `/api/projects/${state.projectId}/files?path=${encodeURIComponent(relDir)}&recursive=1`);
    const files = data.files ?? [];
    if (files.length === 0) {
      toast('这个文件夹里没有文件可提交（空文件夹不进仓库）', true);
      return;
    }
    addToQueue(files);
    toast(`已加入 ${files.length} 个文件（文件夹 ${data.path || '/'}）`);
  } catch (error) {
    toast(`加入文件夹失败：${error.message}`, true);
  }
}

function addToQueue(paths) {
  for (const raw of paths) {
    const path = String(raw).replaceAll('\\', '/').replace(/^\.?\//, '');
    if (path === '' || state.queue.has(path)) continue;
    state.queue.set(path, { path, status: 'modified', add: 0, del: 0, manual: true });
  }
  if (state.center !== null) renderCommit(state.center);
  saveDraft();
}

function addAllChanges() {
  if (state.center === null) return;
  const items = state.center.changes.items ?? [];
  for (const item of items) {
    state.queue.set(item.path, { path: item.path, status: item.status, add: item.add, del: item.del, manual: false });
  }
  renderCommit(state.center);
  saveDraft();
  if (items.length === 0) toast('当前没有检测到改动，可以用「+ 选择文件」加入新文件');
}

/** 提交：说明可空（后端自动生成），审批人可空（空则直接合入）。 */
async function submitChanges() {
  if (state.queue.size === 0) return toast('提交队列是空的，先选文件', true);
  const message = $('commit-message').value.trim();
  const paths = [...state.queue.keys()];
  try {
    const result = await api('POST', `/api/projects/${state.projectId}/submit`, {
      paths,
      message: message === '' ? undefined : message,
      reviewers: state.reviewers.size > 0 ? [...state.reviewers] : undefined,
    });
    if (result.status === 'accepted') toast(`已提交 ${paths.length} 个文件，已合入主干`);
    else if (result.status === 'pending') toast(`已提交 ${paths.length} 个文件，等待审批`);
    else toast(result.message ?? '有冲突，已上报负责人', true);
    state.queue.clear();
    state.reviewers.clear();
    $('commit-message').value = '';
    saveDraft();
    await refresh();
    await loadRepo();
  } catch (error) {
    toast(`提交失败：${error.message}`, true);
  }
}

/* ------------------------------ 算力（只展示本机代持任务） ------------------------------ */

function renderCompute(center) {
  const enabled = center.compute.enabled;
  $('compute-state').textContent = enabled ? '已启用' : '未启用';
  $('btn-compute-toggle').textContent = enabled ? '停用' : '启用';
  const body = $('compute-body');
  if (!enabled) {
    body.innerHTML = '<div class="empty">本机算力出借未启用。</div>';
    return;
  }
  const leases = state.leases ?? [];
  const borrowing = center.compute.borrowing ?? [];
  const jobs = state.jobs.filter((job) => job.status === 'running' || job.status === 'paused');
  const pendingRequests = (center.compute.myRequests ?? []).filter((item) => item.status === 'pending');
  if (leases.length === 0 && borrowing.length === 0 && jobs.length === 0 && pendingRequests.length === 0) {
    body.innerHTML = '<div class="empty">当前没有出借、借到或征集中的算力任务。</div>';
    return;
  }
  const leaseBlocks = leases.map((lease) => {
    const minutes = Math.max(0, Math.round(lease.remainingMs / 60000));
    return `<div class="compute-block">
      <div class="compute-line">
        <span class="compute-title" title="${escapeHtml(lease.purpose)}">出借给 ${escapeHtml(lease.borrowerName)}：${escapeHtml(shortPath(lease.purpose, 30))}</span>
        <button class="btn tiny ghost" data-revoke-lease="${escapeHtml(lease.leaseId)}">终止</button>
      </div>
      <div class="compute-sub">CPU ${lease.cpu} 核 · 内存 ${Math.round(lease.memoryMb / 1024)}GB · GPU — · 剩 ${minutes} 分钟</div>
    </div>`;
  });
  const myRequests = (center.compute.myRequests ?? []).filter((item) => item.status === 'pending');
  const requestBlocks = myRequests.map((item) => {
    const to = item.to === null ? '全队' : memberName(item.to);
    return `<div class="compute-block">
      <div class="compute-line">
        <span class="compute-title" title="${escapeHtml(item.purpose)}">征集中（${escapeHtml(to)}）：${escapeHtml(shortPath(item.purpose, 26))}</span>
        <button class="btn tiny ghost" data-cancel-request="${escapeHtml(item.requestId)}">撤回</button>
      </div>
      <div class="compute-sub">CPU ${item.cpu} 核 · 内存 ${Math.round(item.memoryMb / 1024)}GB · 等待回应</div>
    </div>`;
  });
  const borrowBlocks = borrowing.map((lease) => {
    const minutes = Math.max(0, Math.round(lease.remainingMs / 60000));
    return `<div class="compute-block">
      <div class="compute-line">
        <span class="compute-title" title="${escapeHtml(lease.purpose)}">借用 ${escapeHtml(lease.peerName)} 的算力：${escapeHtml(shortPath(lease.purpose, 26))}</span>
        <button class="btn tiny ghost" data-revoke-lease="${escapeHtml(lease.leaseId)}">结束</button>
      </div>
      <div class="compute-sub">CPU ${lease.cpu} 核 · 内存 ${Math.round(lease.memoryMb / 1024)}GB · 剩余 ${minutes} 分钟</div>
    </div>`;
  });
  const jobBlocks = jobs.map((job) => {
    const cpu = job.estimate === null || job.estimate === undefined ? '—' : `${job.estimate.cpuPercent}%`;
    const memory = job.estimate === null || job.estimate === undefined ? '—' : `${job.estimate.memoryPercent}%`;
    const gpu = job.gpuPercent === null || job.gpuPercent === undefined ? '—' : `${job.gpuPercent}%`;
    const name = String(job.command ?? '').split(' ')[0];
    return `<div class="compute-block">
      <div class="compute-line">
        <span class="compute-title" title="${escapeHtml(job.command ?? '')}">${escapeHtml(shortPath(name, 40))}</span>
        <span class="compute-sub">${job.status === 'paused' ? '已挂起' : '运行中'}</span>
        <button class="btn tiny ghost" data-kill-job="${escapeHtml(job.jobId)}">终止</button>
      </div>
      <div class="compute-sub">CPU ${escapeHtml(cpu)} · 内存 ${escapeHtml(memory)} · GPU ${escapeHtml(gpu)} · PID ${job.pid}</div>
    </div>`;
  });
  body.innerHTML = [...leaseBlocks, ...requestBlocks, ...borrowBlocks, ...jobBlocks].join('');

}

async function toggleCompute() {
  if (state.center === null) return;
  const next = !state.center.compute.enabled;
  try {
    await api('POST', '/api/compute/enabled', { enabled: next });
    toast(next ? '本机已开启算力出借' : '本机已关闭算力出借');
    await refresh();
  } catch (error) {
    toast(`切换失败：${error.message}`, true);
  }
}

/** 结束一条租约（出借方=终止出借；借用方=结束使用）。对方会收到通知。 */
async function revokeComputeLease(leaseId) {
  const lending = (state.leases ?? []).some((item) => item.leaseId === leaseId);
  const ok = await confirmAction(
    lending
      ? '终止这次算力出借？\n\n请确认对方的任务可以「接续」或「重新开始」。'
      : '结束这次算力借用？\n\n结束后这条任务会从算力区消失，出借方的机器也会收到通知。',
    lending ? '终止' : '结束',
  );
  if (!ok) return;
  try {
    await api('POST', '/api/compute/revoke', {
      leaseId,
      reason: lending ? '出借方手动终止' : '借用方主动结束',
    });
    toast(lending ? '已终止出借' : '已结束借用');
    await loadJobs();
    await refresh();
  } catch (error) {
    toast(`操作失败：${error.message}`, true);
  }
}

/** 撤回还没被回应的算力征集。 */
async function cancelComputeRequest(requestId) {
  if (!(await confirmAction('撤回这条算力征集？', '撤回'))) return;
  try {
    const result = await api('POST', '/api/compute/cancel', { requestId });
    toast(result.message ?? '已撤回征集');
    await refresh();
  } catch (error) {
    toast(`撤回失败：${error.message}`, true);
  }
}

async function killJob(jobId) {
  const ok = await confirmAction(
    '终止这个任务？\n\n请确认该进程可以「接续（有 checkpoint）」或「重新开始」。',
    '终止',
  );
  if (!ok) return;
  try {
    await api('POST', `/api/compute/jobs/${encodeURIComponent(jobId)}/kill`, {});
    toast('已终止该任务');
    await loadJobs();
  } catch (error) {
    toast(`终止失败：${error.message}`, true);
  }
}

/* ------------------------------ 成员 ------------------------------ */

function dotClass(member) {
  if (!member.online) return 'offline';
  if (member.presence === 'busy') return 'busy';
  if (member.presence === 'away') return 'away';
  return 'present';
}

function renderMembers(center) {
  $('members-count').textContent = `${center.top.online}/${center.top.total} 在线`;
  $('member-list').innerHTML =
    center.members.length === 0
      ? '<div class="empty">还没有成员。</div>'
      : center.members
          .map(
            (member) => `<div class="member-item" title="${escapeHtml(dotLabel(member))}">
        <span class="dot ${dotClass(member)}"></span>
        <span class="member-name">${escapeHtml(member.displayName)}${member.role === 'leader' ? '（队长）' : ''}${member.isMe ? '<span class="me">我</span>' : ''}</span>
      </div>`,
          )
          .join('');
}

function dotLabel(member) {
  if (!member.online) return '不在线';
  if (member.presence === 'busy') return '繁忙（不接算力）';
  if (member.presence === 'away') return '离开';
  return '正常';
}

/* ------------------------------ 消息 ------------------------------ */

const KIND_LABEL = { approval: '审批', conflict: '冲突', compute: '算力', notice: '通知' };

function renderMessages(center) {
  const messages = center.messages ?? [];
  state.messages = messages;
  $('unread-badge').textContent = String(center.unread ?? 0);
  $('unread-badge').classList.toggle('unread', (center.unread ?? 0) > 0);

  const box = $('message-list');
  if (messages.length === 0) {
    box.innerHTML = '<div class="empty">没有待处理的消息。</div>';
    return;
  }
  box.innerHTML = messages
    .map((message, index) => {
      const actions = (message.actions ?? [])
        .map(
          (action) =>
            `<button class="btn tiny ${action.style === 'primary' ? 'primary' : action.style === 'danger' ? 'danger' : action.style === 'normal' ? '' : 'ghost'}" data-message="${index}" data-action="${escapeHtml(action.id)}">${escapeHtml(action.label)}</button>`,
        )
        .join(' ');
      const readButton =
        message.actions.length === 0 && message.unread
          ? `<button class="btn tiny action-read" data-message="${index}" data-action="read">已读</button>`
          : '';
      return `<div class="message-item${message.unread ? ' unread' : ' read'}">
        <div class="message-head">
          <span class="message-title">${escapeHtml(message.title)}</span>
          <span class="message-kind">${KIND_LABEL[message.kind] ?? ''}</span>
          <button class="action-delete" data-message="${index}" data-action="delete" title="删除这条消息">×</button>
        </div>
        <div class="message-detail">${escapeHtml(message.detail)}</div>
        <div class="message-foot">
          <span class="message-time">${dateTimeText(message.createdAt)}</span>
          ${message.kind === 'conflict' ? `<button class="link-btn" data-message="${index}" data-action="diff">看差异</button>` : ''}
          ${actions}
          ${readButton}
        </div>
      </div>`;
    })
    .join('');
}

/** 变动日志：提交 + 退回，一条一行，不需要交互。 */
function renderLog() {
  const box = $('change-log');
  if (state.log.length === 0) {
    box.innerHTML = '<div class="empty">还没有提交或退回记录。</div>';
    return;
  }
  box.innerHTML = state.log
    .map((item) => {
      const files = pathListText((item.paths ?? []).map(displayPath), item.total);
      const text =
        item.kind === 'reject'
          ? `${item.by ?? '某人'} 退回了 ${item.author ?? '某人'} 提交的 ${files}${item.reason ? `（${item.reason}）` : ''}`
          : `${item.by ?? '某人'} 提交了 ${files}`;
      const tone = item.kind === 'reject' ? 'reject' : 'commit';
      return `<div class="log-item ${tone}">
        <span class="log-time">${dateTimeText(item.at)}</span>
        <span class="log-text" title="${escapeHtml(text)}">${escapeHtml(text)}</span>
      </div>`;
    })
    .join('');
}

/* ------------------------------ 消息动作 ------------------------------ */

/** 标记已读：消息保留，只是不再算未读。 */
async function markRead(ids) {
  try {
    await api('POST', '/api/center/read', { ids });
    await refresh();
  } catch (error) {
    toast(`标记已读失败：${error.message}`, true);
  }
}

async function dismiss(ids, message) {
  try {
    await api('POST', '/api/center/dismiss', { ids });
    if (message !== undefined) toast(message);
    await refresh();
  } catch (error) {
    toast(`操作失败：${error.message}`, true);
  }
}

/** 冲突差异：行级 diff + 每个文件可以直接预览两边内容（代码/图片/PDF/Office）。 */
async function showConflictPreview(preview) {
  const entries = preview.entries ?? [];
  // 兜底：entry 里只带 path 时补一次 view 信息
  const renderRows = (rows) =>
    rows
      .map((row) => {
        if (row.type === 'hunk') return `<div class="diff-hunk">${escapeHtml(row.header)}</div>`;
        const kind = row.type === 'add' ? 'add' : row.type === 'remove' ? 'del' : 'ctx';
        const sign = row.type === 'add' ? '+' : row.type === 'remove' ? '−' : ' ';
        const a = row.a === null ? '' : String(row.a);
        const b = row.b === null ? '' : String(row.b);
        return `<div class="diff-line ${kind}"><span class="diff-no">${a}</span><span class="diff-no">${b}</span><span class="diff-sign">${sign}</span><span class="diff-text">${escapeHtml(row.text)}</span></div>`;
      })
      .join('');

  const html =
    `<div class="conflict-toolbar">
      <button class="btn tiny" data-materialize="${escapeHtml(preview.conflictId)}">接收两份文件到本地</button>
      <span class="muted" data-materialize-result></span>
    </div>` +
    (entries.length === 0
      ? '<div class="empty">没有可显示的差异</div>'
      : entries
          .map((entry) => {
            const stats = entry.stats ?? { add: 0, remove: 0 };
            const badText = entry.binary
              ? '二进制文件，无法显示行级差异'
              : entry.identical
                ? '两边内容一致'
                : entry.truncated
                  ? '差异太大，只显示前一部分'
                  : '';
            const body =
              entry.binary || entry.identical
                ? `<div class="diff-note">${badText}</div>`
                : `<div class="diff-body">${renderRows(entry.rows ?? [])}</div>`;
            return `<details class="diff-file" open>
              <summary>
                <span class="diff-path">${escapeHtml(entry.path)}</span>
                <span class="diff-stat"><b class="add">+${stats.add}</b> <b class="del">−${stats.remove}</b></span>
                <span class="conflict-actions">
                  <button class="link-btn" data-view-side="earlier" data-view-path="${escapeHtml(entry.path)}">看先提交版</button>
                  <button class="link-btn" data-view-side="later" data-view-path="${escapeHtml(entry.path)}">看后提交版</button>
                </span>
              </summary>
              ${body}
              <div class="conflict-preview" data-preview-for="${escapeHtml(entry.path)}"></div>
            </details>`;
          })
          .join(''));

  await showInfoModal(
    `冲突差异：${preview.earlierName}（先提交） vs ${preview.laterName}（后提交）`,
    html,
    '知道了',
  );
}

/** 渲染冲突某一边的文件预览（代码/文本、图片、PDF、Office 提取文字）。 */
async function showConflictSide(conflictId, side, path, container) {
  container.innerHTML = '<div class="diff-note">加载中…</div>';
  try {
    const data = await api(
      'GET',
      `/api/conflicts/${conflictId}/view?side=${side}&path=${encodeURIComponent(path)}`,
    );
    if (data.kind === 'text' || data.kind === 'office') {
      container.innerHTML =
        (data.kind === 'office' ? `<div class="diff-note">${escapeHtml(data.note ?? '')}</div>` : '') +
        `<pre class="conflict-pre">${escapeHtml(data.text ?? '')}</pre>`;
      return;
    }
    if (data.kind === 'image') {
      container.innerHTML = `<img class="conflict-img" src="${escapeHtml(data.rawUrl)}" alt="${escapeHtml(path)}" />`;
      return;
    }
    if (data.kind === 'pdf') {
      container.innerHTML = `<iframe class="conflict-pdf" src="${escapeHtml(data.rawUrl)}" title="${escapeHtml(path)}"></iframe>`;
      return;
    }
    container.innerHTML = `<div class="diff-note">${escapeHtml(data.note ?? '无法预览')}</div>`;
  } catch (error) {
    container.innerHTML = `<div class="diff-note">加载失败：${escapeHtml(error.message)}</div>`;
  }
}

async function runMessageAction(index, actionId) {
  const message = state.messages[index];
  if (message === undefined) return;
  const payload = message.payload ?? {};
  if (actionId === 'read') return void markRead([message.id]);
  if (actionId === 'delete') return void dismiss([message.id], '已删除这条消息');

  try {
    if (message.kind === 'approval') {
      if (actionId === 'accept') {
        if (!(await confirmAction(`接受 ${message.title}？`, '接受'))) return;
        const result = await api('POST', `/api/submissions/${payload.submissionId}/approve`, {});
        toast(result.message ?? '已接受');
      } else if (actionId === 'reject') {
        const values = await askModal({
          title: '退回这次提交',
          fields: [{ id: 'reason', label: '退回理由（选填）', placeholder: '' }],
          confirmLabel: '退回',
        });
        if (values === null) return;
        const result = await api('POST', `/api/submissions/${payload.submissionId}/reject`, { reason: values.reason });
        toast(result.message ?? '已退回');
      }
      await refresh();
      return;
    }

    if (message.kind === 'conflict') {
      if (actionId === 'diff') {
        const preview = await api('GET', `/api/conflicts/${payload.conflictId}/preview`);
        await showConflictPreview(preview);
        return;
      }
      if (actionId === 'merge') {
        if (!(await confirmAction('把这次冲突交给 AI 合并？\n合并结果会由 AI 提交，冲突随后关闭。', '交给 AI 合并'))) return;
        const result = await api('POST', `/api/conflicts/${payload.conflictId}/delegate`, {});
        toast(result.message ?? '已交给 AI 合并');
        return;
      }
      if (actionId === 'return') {
        if (!(await confirmAction('退回后提交的版本？主干保留先提交版。', '退回'))) return;
        const result = await api('POST', `/api/conflicts/${payload.conflictId}/resolve`, { action: 'rejectA' });
        toast(result.message ?? '已退回后提交版');
      } else if (actionId === 'accept') {
        if (!(await confirmAction('接受后提交的版本覆盖主干？', '接受'))) return;
        const result = await api('POST', `/api/conflicts/${payload.conflictId}/resolve`, { action: 'rejectB' });
        toast(result.message ?? '已接受后提交版');
      }
      await refresh();
      return;
    }

    if (message.kind === 'compute') {
      if (actionId === 'agree') {
        const values = await askModal({
          title: `同意借出算力给 ${payload.fromName ?? ''}`,
          fields: [
            {
              id: 'minutes',
              label: '借出时长',
              type: 'select',
              value: '30',
              options: [
                { value: '15', label: '15 分钟' },
                { value: '30', label: '30 分钟' },
                { value: '60', label: '1 小时' },
                { value: '120', label: '2 小时' },
                { value: '240', label: '4 小时（上限）' },
              ],
            },
          ],
          confirmLabel: '同意',
        });
        if (values === null) return;
        const result = await api('POST', '/api/compute/decide', {
          requestId: payload.requestId,
          accept: true,
          minutes: Number(values.minutes),
        });
        toast(result.accepted ? '已同意，租约已建立' : '已处理');
      } else if (actionId === 'decline') {
        if (!(await confirmAction('拒绝这次算力征集？', '拒绝'))) return;
        await api('POST', '/api/compute/decide', { requestId: payload.requestId, accept: false });
        toast('已拒绝');
      }
      await refresh();
      return;
    }
  } catch (error) {
    toast(`操作失败：${error.message}`, true);
  }
}

/** 全部已读 = 把所有消息标记为已读；删除已读 = 把已读的那些删掉。 */
async function dismissAll(mode) {
  const messages = state.messages;
  if (messages.length === 0) return toast('没有消息');
  if (mode === 'read') {
    await markRead(messages.map((message) => message.id));
    return;
  }
  const readIds = messages.filter((message) => message.unread === false).map((message) => message.id);
  if (readIds.length === 0) return toast('没有已读消息');
  await dismiss(readIds, '已删除已读消息');
}

/* ------------------------------ 在场状态 ------------------------------ */

async function setPresence(next) {
  // 未开算力时状态固定「正常」：点了既不改变也不提示
  if (state.center?.compute?.enabled !== true) return;
  const current = state.center?.me.presence ?? 'present';
  if (current === next) return;

  /**
   * 需要确认的两种情况：
   *  - busy → present：重新开始接单，要有富余算力
   *  - 任意 → away：离线会被无限制征集，要确认其他进程稳定
   */
  let confirmFlag = false;
  const needConfirm = (current === 'busy' && next === 'present') || (next === 'away' && current !== 'away');
  if (needConfirm) {
    const tip =
      next === 'away'
        ? current === 'busy'
          ? '解除「繁忙」并转为「离线」后，队友可向这台电脑无限制征集算力。\n\n请确认这台电脑其他进程占用资源稳定。'
          : '转为「离线」后，队友可向这台电脑无限制征集算力。\n\n请确认这台电脑其他进程占用资源稳定。'
        : '解除「繁忙」后会重新收到算力征集请求。\n\n请确认这台电脑有富余算力。';
    const ok = await confirmAction(tip, next === 'away' ? '转为离线' : '解除繁忙');
    if (!ok) return;
    confirmFlag = true;
  }
  try {
    await api('POST', '/api/presence', { state: next, confirm: confirmFlag });
    toast(next === 'away' ? '已标记为离线' : next === 'busy' ? '已标记为繁忙' : '已标记为正常');
    await refresh();
  } catch (error) {
    // 算力没开：状态固定正常，静默刷新即可，不提示
    if (error.data?.code === 'COMPUTE_OFF') {
      await refresh();
      return;
    }
    if (error.data?.needsConfirm === true) {
      const ok = await confirmAction(error.data.error, '确认');
      if (!ok) return;
      try {
        await api('POST', '/api/presence', { state: next, confirm: true });
        await refresh();
      } catch (inner) {
        toast(`状态切换失败：${inner.message}`, true);
      }
      return;
    }
    toast(`状态切换失败：${error.message}`, true);
  }
}

/* ------------------------------ 仓库位置 ------------------------------ */

/** 仓库位置：只读展示（由平台自动创建「仓库<编码>」，不允许更改）。 */
async function showRepo() {
  await loadRepo();
  const repo = state.repo;
  if (repo === null) return toast('读取仓库位置失败', true);
  const lines = [
    `仓库文件夹：${repo.name || repo.root}`,
    `完整路径：${repo.root}`,
    `工作区：${repo.workspaceDir}`,
    `当前改动：${repo.changes} 个文件`,
  ];
  const html = `<div class="repo-info">${lines
    .map((line) => `<div class="repo-line">${escapeHtml(line)}</div>`)
    .join('')}</div><div class="diff-note">仓库文件夹由平台在建队/加入时自动创建，名称按邀请包编码生成，所有队友一致；只同步这个文件夹里的文件。</div>`;
  await showInfoModal('仓库位置（只读）', html, '知道了');
}

/* ------------------------------ 团队仓库 / 邀请 ------------------------------ */

/**
 * 复制文本：优先剪贴板 API，失败退回 execCommand。
 * 传了 source（页面上已有的只读文本框）时，退回方案直接全选它：
 * 即使复制仍失败，文本也已被选中，用户按 Ctrl+C 即可。
 */
async function copyText(text, source = null) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 剪贴板 API 不可用或被拒（如 iframe 权限、非用户手势），退回下面的方法
  }
  try {
    let area = source;
    if (area === null) {
      area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
    }
    area.focus();
    area.select();
    const ok = document.execCommand('copy');
    if (source === null) area.remove();
    else area.setSelectionRange(0, area.value.length);
    return ok;
  } catch {
    return false;
  }
}

/** 邀请包弹层：显示团队仓库 + 邀请包 + 复制按钮。 */
function inviteModalHtml(invite, extraLines = []) {
  const lines = extraLines
    .map((line) => `<div class="repo-line">${escapeHtml(line)}</div>`)
    .join('');
  return `<div class="repo-info">${lines}</div>
    <label class="field">邀请包<textarea id="invite-out" rows="5" readonly>${escapeHtml(invite)}</textarea></label>
    <div class="row"><button class="btn tiny" data-copy-invite>复制邀请包</button><span class="muted">发给队友，粘贴到「加入队伍」即可</span></div>
    <div class="diff-note">邀请包里含团队仓库令牌，只发给队友，不要发到群里或公开。</div>`;
}

/** 查看团队仓库（只读）；旧项目未绑定时提供一次性绑定/导入新邀请包。 */
async function showTeamRepo() {
  let info;
  try {
    info = await api('GET', '/api/project/cloud');
  } catch (error) {
    return toast(`读取团队仓库失败：${error.message}`, true);
  }
  const cloud = info.cloud ?? null;
  const status = info.sync ?? {};
  if (cloud !== null) {
    const connected = status.connection === 'connected';
    // 管道通但写入失败（如 Gitee 拒收）也算同步异常，不能显示"已连接"了事
    const stateText = status.lastError
      ? `同步异常（${String(status.lastError).slice(0, 100)}）`
      : connected
        ? '已连接'
        : '连接中…';
    const lines = [
      `团队仓库：${cloud.webUrl}`,
      `分支：${cloud.branch ?? '默认分支'}`,
      `同步状态：${stateText}`,
      `待上传事件：${status.outbox ?? 0} 个`,
    ];
    const html = `<div class="repo-info">${lines
      .map((line) => `<div class="repo-line">${escapeHtml(line)}</div>`)
      .join('')}</div><div class="diff-note">团队仓库在建队时已经固定：地址、分支、令牌都不能更换，也不能停用。需要换仓库 = 重新发起队伍。</div>`;
    await showInfoModal('团队仓库（只读）', html, '知道了');
    return;
  }
  // 未绑定只可能是 0.4.0 之前创建的旧项目
  const values = await askModal({
    title: '团队仓库（旧项目一次性绑定）',
    note: '这是 0.4.0 之前创建的旧项目，还没有团队仓库。绑定后立即锁定，不能再换；成员请粘贴新邀请包迁移。建议由发起人操作后重新发邀请包。',
    fields: [
      {
        id: 'action',
        type: 'select',
        label: '操作',
        options: [
          { value: 'bind', label: '绑定团队仓库（一次有效，绑定后锁定）' },
          { value: 'import', label: '导入新邀请包（队友已经绑定）' },
        ],
        value: 'bind',
      },
      { id: 'repo', label: 'Gitee 仓库地址（绑定用）', placeholder: 'https://gitee.com/你的用户名/仓库名' },
      { id: 'token', type: 'password', label: 'Gitee 私人令牌（绑定用，勾选 projects）', placeholder: '粘贴令牌' },
      { id: 'invite', type: 'textarea', label: '新邀请包（导入用）', placeholder: 'TEAM1:...' },
    ],
    confirmLabel: '执行',
  });
  if (values === null) return;
  try {
    if (values.action === 'import') {
      const invite = values.invite.trim();
      if (invite === '') return toast('请粘贴新邀请包', true);
      await api('POST', '/api/join', { invite });
      toast('已导入团队仓库配置');
    } else {
      const repo = values.repo.trim();
      const token = values.token.trim();
      if (repo === '') return toast('请填写 Gitee 仓库地址', true);
      if (token === '') return toast('请填写 Gitee 私人令牌', true);
      await api('POST', '/api/project/cloud', { repo, token });
      toast('团队仓库已绑定并锁定');
    }
    await refresh();
    await loadRepo();
    const after = await api('GET', '/api/project/cloud');
    if (after.bound === true) {
      const lines = [
        `团队仓库：${after.cloud.webUrl}`,
        `分支：${after.cloud.branch ?? '默认分支'}`,
        '请点顶栏「邀请」重新复制邀请包发给队友：旧邀请包不含团队仓库。',
      ];
      const html = `<div class="repo-info">${lines
        .map((line) => `<div class="repo-line">${escapeHtml(line)}</div>`)
        .join('')}</div><div class="diff-note">绑定后不能再更换仓库。</div>`;
      await showInfoModal('团队仓库已绑定', html, '知道了');
    }
  } catch (error) {
    toast(`操作失败：${error.message}`, true);
  }
}

/** 复制邀请包（任何成员都可以）。 */
async function showInvite() {
  if (state.projectId === null) return toast('还没有加入项目', true);
  try {
    const result = await api('POST', `/api/projects/${state.projectId}/invite`, {});
    let cloud = null;
    try {
      cloud = (await api('GET', '/api/project/cloud')).cloud ?? null;
    } catch {
      cloud = null;
    }
    const lines = [
      `项目：${state.center?.top?.projectName ?? ''}`,
      cloud === null ? '团队仓库：未绑定（旧项目）' : `团队仓库：${cloud.webUrl}`,
      ...(cloud === null ? [] : [`分支：${cloud.branch ?? '默认分支'}`]),
    ];
    await showInfoModal('邀请队友', inviteModalHtml(result.invite, lines), '关闭');
  } catch (error) {
    toast(`生成邀请包失败：${error.message}`, true);
  }
}

/* ------------------------------ 建项目 / 加入 ------------------------------ */

async function createProject() {
  const name = $('new-project-name').value.trim();
  if (name === '') return toast('项目名不能为空', true);
  const repo = $('new-cloud-repo').value.trim();
  const token = $('new-cloud-token').value.trim();
  if (repo === '') return toast('请填写 Gitee 团队仓库地址', true);
  if (token === '') return toast('请填写 Gitee 私人令牌（勾选 projects）', true);
  const button = $('btn-create');
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = '创建中…';
  try {
    const result = await api('POST', '/api/projects', {
      name,
      displayName: $('new-display-name').value.trim() || undefined,
      cloud: { repo, token },
    });
    toast('队伍已创建，邀请包已生成');
    await refresh();
    await loadRepo();
    let cloud = null;
    try {
      cloud = (await api('GET', '/api/project/cloud')).cloud ?? null;
    } catch {
      cloud = null;
    }
    const lines = [
      `项目：${name}`,
      ...(cloud === null ? [] : [`团队仓库：${cloud.webUrl}`, `分支：${cloud.branch ?? '默认分支'}`]),
      '仓库已固定，不能再更换；把邀请包发给队友即可。',
    ];
    await showInfoModal('队伍已创建', inviteModalHtml(result.invite, lines), '关闭');
  } catch (error) {
    toast(`创建失败：${error.message}`, true);
  } finally {
    button.disabled = false;
    button.textContent = '创建队伍并生成邀请包';
  }
}

async function previewInvite() {
  const invite = $('invite-text').value.trim();
  if (invite === '') return toast('请先粘贴邀请包', true);
  try {
    // 只预览，不写入任何状态；确认加入走 joinProject
    const result = await api('POST', '/api/join', { invite, preview: true });
    const repo = result.cloud
      ? `团队仓库：gitee.com/${result.cloud.owner}/${result.cloud.repo}`
      : '旧项目（尚未绑定团队仓库）';
    $('invite-preview').textContent = `即将加入「${result.projectName}」 · ${repo}，确认无误请点「确认加入」`;
  } catch (error) {
    toast(`邀请包无效：${error.message}`, true);
  }
}

async function joinProject() {
  const invite = $('invite-text').value.trim();
  if (invite === '') return toast('请先粘贴邀请包', true);
  try {
    const result = await api('POST', '/api/join', {
      invite,
      displayName: $('join-display-name').value.trim() || undefined,
    });
    toast(`已加入「${result.projectName}」`);
    await refresh();
    await loadRepo();
  } catch (error) {
    toast(`加入失败：${error.message}`, true);
  }
}

/* ------------------------------ 更新仓库 ------------------------------ */

async function pullRepo() {
  try {
    const result = await api('POST', `/api/projects/${state.projectId}/pull`, {});
    toast(`已更新：补齐 ${result.materialized} 个文件`);
    await refresh();
    await loadRepo();
  } catch (error) {
    toast(`更新失败：${error.message}`, true);
  }
}

/* ------------------------------ 事件 ------------------------------ */

document.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;

  // 邀请包文本框：点一下全选（复制失败时也方便 Ctrl+C）
  if (target.id === 'invite-out') {
    target.select();
    return;
  }

  // 邀请包弹层：复制到剪贴板
  const copyInviteButton = target.closest('[data-copy-invite]');
  if (copyInviteButton !== null) {
    void (async () => {
      const area = document.getElementById('invite-out');
      if (area === null) return;
      const ok = await copyText(area.value, area);
      toast(ok ? '邀请包已复制' : '复制失败，请手动全选复制', !ok);
    })();
    return;
  }

  // 冲突弹层：接收两份文件到本地
  const materializeId = target.dataset.materialize;
  if (materializeId !== undefined) {
    void (async () => {
      try {
        const result = await api('POST', `/api/conflicts/${materializeId}/materialize`, {});
        const out = target.parentElement?.querySelector('[data-materialize-result]');
        if (out !== null && out !== undefined) {
          out.textContent = `已放到本地：${result.dir}（先提交版 ${result.earlier} 个，后提交版 ${result.later} 个）`;
        }
        toast('两份文件已落到本地，可用自己的编辑器对比');
      } catch (error) {
        toast(`接收失败：${error.message}`, true);
      }
    })();
    return;
  }

  // 冲突弹层：查看某一方的文件
  const viewSide = target.dataset.viewSide;
  if (viewSide !== undefined) {
    const path = target.dataset.viewPath ?? '';
    const fileBox = target.closest('.diff-file');
    const container = fileBox?.querySelector('.conflict-preview');
    if (container instanceof HTMLElement) {
      const conflictId = document.querySelector('[data-materialize]')?.dataset.materialize ?? '';
      void showConflictSide(conflictId, viewSide, path, container);
    }
    return;
  }

  const messageIndex = target.dataset.message;
  const action = target.dataset.action;
  if (messageIndex !== undefined && action !== undefined) {
    void runMessageAction(Number(messageIndex), action);
    return;
  }
  const removePath = target.dataset.remove;
  if (removePath !== undefined) {
    state.queue.delete(removePath);
    if (state.center !== null) renderCommit(state.center);
    saveDraft();
    return;
  }
  const killId = target.dataset.killJob;
  if (killId !== undefined) {
    void killJob(killId);
    return;
  }
  const addDir = target.dataset.addDir;
  if (addDir !== undefined) {
    void addWholeFolder(addDir);
    return;
  }
  const dir = target.dataset.dir;
  if (dir !== undefined) {
    void openPicker(dir);
    return;
  }
  const pickPath = target.dataset.pick;
  if (pickPath !== undefined) {
    if (state.picker.selected.has(pickPath)) state.picker.selected.delete(pickPath);
    else state.picker.selected.add(pickPath);
    renderPicker();
    return;
  }
  if (target.id === 'reviewer-button' || target.closest('#reviewer-dropdown') !== null) {
    if (target.id === 'reviewer-button') {
      renderReviewerMenu();
      $('reviewer-menu').classList.toggle('hidden');
      return;
    }
    if (target.closest('#reviewer-menu') === null) {
      $('reviewer-menu').classList.add('hidden');
    }
  }
});

document.addEventListener('change', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;
  const reviewerId = target.dataset.reviewer;
  if (reviewerId !== undefined) {
    // 审批人只能选一个
    state.reviewers.clear();
    if (target.checked) state.reviewers.add(reviewerId);
    saveDraft();
    renderReviewerButton();
    renderReviewerMenu();
  }
});

$('btn-commit-pick').addEventListener('click', () => void openPicker(''));
$('btn-commit-all').addEventListener('click', addAllChanges);
$('btn-commit-clear').addEventListener('click', () => {
  state.queue.clear();
  if (state.center !== null) renderCommit(state.center);
  saveDraft();
});
$('btn-submit').addEventListener('click', () => void submitChanges());
$('commit-message').addEventListener('input', saveDraft);
$('btn-refresh').addEventListener('click', () => void refresh());
$('btn-pull').addEventListener('click', () => void pullRepo());
$('btn-repo').addEventListener('click', () => void showRepo());
$('btn-team-repo').addEventListener('click', () => void showTeamRepo());
$('btn-invite').addEventListener('click', () => void showInvite());
$('btn-compute-toggle').addEventListener('click', () => void toggleCompute());

// 终止出借租约：明确提示请确认该进程可接续或重新开始
document.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const leaseId = target.dataset.revokeLease;
  if (leaseId !== undefined) {
    void revokeComputeLease(leaseId);
    return;
  }
  const cancelRequestId = target.dataset.cancelRequest;
  if (cancelRequestId !== undefined) {
    void cancelComputeRequest(cancelRequestId);
    return;
  }
});
$('btn-read-all').addEventListener('click', () => void dismissAll('read'));
$('btn-delete-read').addEventListener('click', () => void dismissAll('delete'));
$('btn-create').addEventListener('click', () => void createProject());
$('btn-preview-invite').addEventListener('click', () => void previewInvite());
$('btn-join').addEventListener('click', () => void joinProject());
$('reviewer-button').addEventListener('click', (event) => {
  event.stopPropagation();
  renderReviewerMenu();
  $('reviewer-menu').classList.toggle('hidden');
});
document.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (target.closest('#reviewer-dropdown') === null) $('reviewer-menu').classList.add('hidden');
});
for (const chip of $('presence-chips').querySelectorAll('.chip')) {
  chip.addEventListener('click', () => void setPresence(chip.dataset.presence));
}

$('picker-up').addEventListener('click', () => {
  if (state.picker.parent !== null && state.picker.parent !== undefined) void openPicker(state.picker.parent);
});
$('picker-cancel').addEventListener('click', () => $('picker').classList.add('hidden'));
$('picker-confirm').addEventListener('click', () => {
  addToQueue([...state.picker.selected]);
  state.picker.selected.clear();
  $('picker').classList.add('hidden');
  toast(`已加入提交队列（共 ${state.queue.size} 个文件）`);
});
$('picker-mkdir').addEventListener('click', async () => {
  const values = await askModal({
    title: '在当前目录下新建文件夹',
    fields: [{ id: 'name', label: '文件夹名', placeholder: '例如 results' }],
    confirmLabel: '创建',
  });
  if (values === null || values.name.trim() === '') return;
  const path = state.picker.path === '' ? values.name.trim() : `${state.picker.path}/${values.name.trim()}`;
  try {
    await api('POST', '/api/repo/mkdir', { path });
    toast(`已创建 ${path}/`);
    await openPicker(state.picker.path);
  } catch (error) {
    toast(`创建失败：${error.message}`, true);
  }
});

/* ------------------------------ 主题 / 启动 ------------------------------ */

const theme = new URLSearchParams(location.search).get('theme');
document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';

void loadRepo();
void refresh();
connectStream();
setInterval(() => void refresh(), 3000);
setInterval(() => void loadLog(), 10000);

// 切回来（窗口重新获得焦点）时，把期间新到的消息也标记已读
window.addEventListener('focus', () => {
  if (state.center !== null) void ackOnEnter(state.center);
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.center !== null) void ackOnEnter(state.center);
});

function connectStream() {
  const source = new EventSource('/api/stream');
  let timer = null;
  source.onmessage = () => {
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      void refresh();
    }, 200);
  };
  source.onerror = () => {
    $('conn-dot').className = 'dot bad';
  };
}
