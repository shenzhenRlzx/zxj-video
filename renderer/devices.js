const localIpInfoEl = document.getElementById('localIpInfo');
const devicesBodyEl = document.getElementById('devicesBody');
const deviceTypeSelectEl = document.getElementById('deviceTypeSelect');
const deviceNameInputEl = document.getElementById('deviceNameInput');
const deviceIdentifierInputEl = document.getElementById('deviceIdentifierInput');
const addDeviceBtnEl = document.getElementById('addDeviceBtn');
const connectEnabledBtnEl = document.getElementById('connectEnabledBtn');
const disconnectAllBtnEl = document.getElementById('disconnectAllBtn');
const openLogsBtnEl = document.getElementById('openLogsBtn');
const logModalEl = document.getElementById('logModal');
const logTextEl = document.getElementById('logText');
const closeLogsBtnEl = document.getElementById('closeLogsBtn');
const clearLogsBtnEl = document.getElementById('clearLogsBtn');
const copyLogsBtnEl = document.getElementById('copyLogsBtn');

const editDeviceModalEl = document.getElementById('editDeviceModal');
const editDeviceTypeSelectEl = document.getElementById('editDeviceTypeSelect');
const editDeviceNameInputEl = document.getElementById('editDeviceNameInput');
const editDeviceIdentifierInputEl = document.getElementById('editDeviceIdentifierInput');
const cancelEditDeviceBtnEl = document.getElementById('cancelEditDeviceBtn');
const saveEditDeviceBtnEl = document.getElementById('saveEditDeviceBtn');
const bindingRowsEl = document.getElementById('bindingRows');
const addBindingRowBtnEl = document.getElementById('addBindingRowBtn');
const editComposeModeSelectEl = document.getElementById('editComposeModeSelect');
const composeModeRowEl = document.getElementById('composeModeRow');
const bindingsTitleEl = document.getElementById('bindingsTitle');
const bindingHeaderEl = document.getElementById('bindingHeader');
const editClipBeforeInputEl = document.getElementById('editClipBeforeInput');
const editClipAfterInputEl = document.getElementById('editClipAfterInput');

// 录像窗口默认值（与主进程 DEFAULT_CLIP_BEFORE/AFTER_SECONDS 一致）
const DEFAULT_CLIP_BEFORE_SECONDS = 5;
const DEFAULT_CLIP_AFTER_SECONDS = 55;

function readClipSecondsInput(inputEl) {
  const raw = String(inputEl?.value || '').trim();
  const n = Number(raw);
  if (raw === '' || !Number.isFinite(n) || n < 0 || n > 3600) return null;
  return Math.round(n);
}

const livePreviewModalEl = document.getElementById('livePreviewModal');
const livePreviewTitleEl = document.getElementById('livePreviewTitle');
const startLivePreviewBtnEl = document.getElementById('startLivePreviewBtn');
const stopLivePreviewBtnEl = document.getElementById('stopLivePreviewBtn');
const closeLivePreviewBtnEl = document.getElementById('closeLivePreviewBtn');
const toggleMuteBtnEl = document.getElementById('toggleMuteBtn');
const streamTypeSelectEl = document.getElementById('streamTypeSelect');
const autoReconnectChkEl = document.getElementById('autoReconnectChk');
const fullscreenBtnEl = document.getElementById('fullscreenBtn');
const toastEl = document.getElementById('toast');

let videoDevices = [];
let logText = '';
let editingDevice = null;
let editingBindings = []; // [{video_device_id, channel_id}]
const channelsCache = new Map(); // videoDeviceId -> channels[]

let toastTimer = null;
function showToast(message) {
  if (!toastEl) return;
  toastEl.textContent = String(message || '');
  toastEl.classList.remove('hidden');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.add('hidden');
  }, 2200);
}

let flvJsLoadPromise = null;
function ensureFlvJsLoaded() {
  if (window.flvjs) return Promise.resolve(true);
  if (flvJsLoadPromise) return flvJsLoadPromise;
  flvJsLoadPromise = new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.bootcdn.net/ajax/libs/flv.js/1.6.2/flv.min.js';
    s.async = true;
    const timer = setTimeout(() => resolve(false), 5000);
    s.onload = () => {
      clearTimeout(timer);
      resolve(!!window.flvjs);
    };
    s.onerror = () => {
      clearTimeout(timer);
      resolve(false);
    };
    document.head.appendChild(s);
  });
  return flvJsLoadPromise;
}

// ============ 实时预览：多路网格 ============
// 每个绑定的通道一个会话（视频元素 + flv.js 播放器），同屏播放，码流类型全局统一
let liveSessions = []; // [{ videoEl, statusEl, item, player, errorHandler, retryCount, reconnectTimer, watchdogTimer, opening }]
let liveBaseItems = null;
let livePreviewTitleText = '';
let liveCurrentOrigin = null;

function setCellStatus(session, text) {
  if (session?.statusEl) session.statusEl.textContent = String(text || '');
}

function buildFlvUrlWithStreamType(rawUrl, streamType) {
  try {
    const u = new URL(String(rawUrl));
    u.searchParams.set('streamType', String(streamType));
    return u.toString();
  } catch (e) {
    return String(rawUrl);
  }
}

function updateMuteButton() {
  if (!toggleMuteBtnEl) return;
  const first = liveSessions[0]?.videoEl;
  toggleMuteBtnEl.textContent = first?.muted ? '取消静音' : '静音';
}

function destroySessionPlayer(session) {
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
  if (session.watchdogTimer) {
    clearInterval(session.watchdogTimer);
    session.watchdogTimer = null;
  }
  if (session.player) {
    try {
      if (session.errorHandler && typeof session.player.off === 'function' && window.flvjs?.Events?.ERROR) {
        session.player.off(window.flvjs.Events.ERROR, session.errorHandler);
      }
      session.player.pause();
      session.player.unload();
      session.player.detachMediaElement();
      session.player.destroy();
    } catch (e) {}
    session.player = null;
    session.errorHandler = null;
  }
  if (session.videoEl) {
    try {
      session.videoEl.pause();
      session.videoEl.removeAttribute('src');
      session.videoEl.load();
    } catch (e) {}
  }
}

async function stopLivePreview({ preserve } = {}) {
  liveSessions.forEach((s) => {
    destroySessionPlayer(s);
    if (liveCurrentOrigin && s.item?.channelId != null) {
      try {
        fetch(`${liveCurrentOrigin}/live/stop?channel=${encodeURIComponent(s.item.channelId)}`, { method: 'POST' }).catch(() => {});
      } catch (e) {}
    }
  });
  liveSessions = [];
  if (!preserve) {
    liveBaseItems = null;
    livePreviewTitleText = '';
    liveCurrentOrigin = null;
  }
}

function scheduleSessionReconnect(session, { force } = {}) {
  if (!session.item?.flvUrl) return;
  if (!autoReconnectChkEl?.checked) return;
  if (session.reconnectTimer) return;
  if (session.opening && !force) return;
  session.retryCount += 1;
  setCellStatus(session, `连接异常，重连中(${session.retryCount})`);
  const delayMs = Math.min(10_000, 2_000 + session.retryCount * 1_000);
  session.reconnectTimer = setTimeout(() => {
    session.reconnectTimer = null;
    connectSession(session);
  }, delayMs);
}

function connectSession(session) {
  if (!session.item?.flvUrl || !session.videoEl) return;
  const streamType = Number(streamTypeSelectEl?.value || 2) || 2;
  const realUrl = buildFlvUrlWithStreamType(session.item.flvUrl, streamType);
  session.opening = true;
  setCellStatus(session, '连接中...');
  try {
    session.videoEl.autoplay = true;
    session.videoEl.muted = true;
    session.videoEl.playsInline = true;
    session.videoEl.setAttribute('playsinline', '');
    session.player = window.flvjs.createPlayer(
      { type: 'flv', url: String(realUrl), isLive: true, hasAudio: false, hasVideo: true, cors: true },
      { enableWorker: false, enableStashBuffer: false, stashInitialSize: 0, isLive: true, autoCleanupSourceBuffer: true, autoCleanupMaxBackwardDuration: 30, autoCleanupMinBackwardDuration: 15 }
    );
    session.player.attachMediaElement(session.videoEl);
    session.player.load();
    const p = session.player.play?.();
    if (p && typeof p.catch === 'function') p.catch(() => {});
    setCellStatus(session, '缓冲中...');
    if (window.flvjs?.Events?.METADATA_ARRIVED) {
      session.player.on(window.flvjs.Events.METADATA_ARRIVED, () => {
        session.opening = false;
        setCellStatus(session, '播放中');
      });
    }
    if (window.flvjs?.Events?.LOADING_COMPLETE) {
      session.player.on(window.flvjs.Events.LOADING_COMPLETE, () => {
        if (session.videoEl?.readyState < 2) {
          session.opening = false;
          scheduleSessionReconnect(session, { force: true });
        }
      });
    }
    session.errorHandler = (_type, detail, info) => {
      const parts = [];
      if (detail != null) parts.push(String(detail));
      if (info != null) parts.push(String(info));
      const extraMsg = parts.length ? ` (${parts.join(' ')})` : '';
      setCellStatus(session, `播放器错误${extraMsg}`);
      session.opening = false;
      scheduleSessionReconnect(session, { force: true });
    };
    if (window.flvjs?.Events?.ERROR) {
      session.player.on(window.flvjs.Events.ERROR, session.errorHandler);
    }
    const handlers = {
      onPlaying: () => {
        session.opening = false;
        setCellStatus(session, '播放中');
      },
      onWaiting: () => setCellStatus(session, '缓冲中...'),
      onStalled: () => {
        session.opening = false;
        scheduleSessionReconnect(session, { force: true });
      },
      onError: () => {
        session.opening = false;
        scheduleSessionReconnect(session, { force: true });
      }
    };
    session.videoEl.addEventListener('playing', handlers.onPlaying);
    session.videoEl.addEventListener('waiting', handlers.onWaiting);
    session.videoEl.addEventListener('stalled', handlers.onStalled);
    session.videoEl.addEventListener('error', handlers.onError);
    const startedAt = Date.now();
    session.watchdogTimer = setInterval(() => {
      if (!session.videoEl) return;
      const elapsed = Date.now() - startedAt;
      if (elapsed < 8000) return;
      const b = session.videoEl.buffered;
      const hasBuf = b && b.length > 0;
      if (session.videoEl.readyState < 2 && !hasBuf) {
        scheduleSessionReconnect(session, { force: true });
      }
    }, 1000);
  } catch (e) {
    setCellStatus(session, `播放失败: ${e?.message || String(e)}`);
    session.opening = false;
    scheduleSessionReconnect(session, { force: true });
  }
}

async function openLivePreview({ title, items } = {}) {
  if (!livePreviewModalEl) return;
  const list = (Array.isArray(items) ? items : []).filter((it) => it && it.flvUrl);
  if (!list.length) {
    showToast('没有可播放的实时流');
    return;
  }
  const ok = await ensureFlvJsLoaded();
  if (!ok || !window.flvjs || typeof window.flvjs.isSupported !== 'function' || !window.flvjs.isSupported()) {
    showToast('当前环境不支持 HTTP-FLV 播放');
    return;
  }
  await stopLivePreview();

  liveBaseItems = list;
  livePreviewTitleText = title || '实时预览';
  if (livePreviewTitleEl) livePreviewTitleEl.textContent = livePreviewTitleText;
  livePreviewModalEl.classList.remove('hidden');

  let origin = null;
  try {
    origin = new URL(String(list[0].flvUrl)).origin;
  } catch (e) {}
  liveCurrentOrigin = origin;

  const grid = document.getElementById('liveGrid');
  if (grid) {
    grid.innerHTML = '';
    grid.classList.toggle('multi', list.length > 1);
  }
  list.forEach((item) => {
    const cell = document.createElement('div');
    cell.className = 'live-cell';
    const label = document.createElement('div');
    label.className = 'live-cell-title';
    label.textContent = item.label || `通道 ${item.channelId}`;
    const video = document.createElement('video');
    video.className = 'live-video-cell';
    video.controls = true;
    video.muted = true;
    video.autoplay = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    const status = document.createElement('div');
    status.className = 'live-cell-status';
    status.textContent = '未播放';
    cell.appendChild(label);
    cell.appendChild(video);
    cell.appendChild(status);
    if (grid) grid.appendChild(cell);
    const session = {
      videoEl: video,
      statusEl: status,
      item,
      player: null,
      errorHandler: null,
      retryCount: 0,
      reconnectTimer: null,
      watchdogTimer: null,
      opening: false
    };
    liveSessions.push(session);
    connectSession(session);
  });
  updateMuteButton();
}

function formatLogEntry(entry) {
  const ts = entry?.ts ? String(entry.ts).replace('T', ' ').replace('Z', '') : '';
  const level = entry?.level ? String(entry.level).toUpperCase() : 'INFO';
  const msg = entry?.message ? String(entry.message) : '';
  return `${ts} [${level}] ${msg}`.trim();
}

// 主进程传来的是 ISO(UTC) 字符串，展示前转为本地时间 "MM-DD HH:mm:ss"
function formatLocalBrief(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return String(iso).replace('T', ' ').slice(5, 19);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function appendLog(entry) {
  const line = formatLogEntry(entry);
  if (!line) return;
  logText = logText ? `${logText}\n${line}` : line;
  if (logTextEl) {
    logTextEl.textContent = logText;
    logTextEl.scrollTop = logTextEl.scrollHeight;
  }
}

async function openLogs() {
  if (!logModalEl) return;
  logModalEl.classList.remove('hidden');
  logText = '';
  if (logTextEl) logTextEl.textContent = '加载中...';
  const res = await window.api.getLogs?.();
  const list = Array.isArray(res?.logs) ? res.logs : [];
  logText = list.map(formatLogEntry).filter(Boolean).join('\n');
  if (logTextEl) {
    logTextEl.textContent = logText || '暂无日志';
    logTextEl.scrollTop = logTextEl.scrollHeight;
  }
}

function closeLogs() {
  if (!logModalEl) return;
  logModalEl.classList.add('hidden');
}

function videoDeviceNameById(id) {
  const safeId = Number(id);
  if (!Number.isFinite(safeId)) return '--';
  const found = videoDevices.find((v) => Number(v.id) === safeId);
  return found?.name || `ID:${safeId}`;
}

async function loadChannelsForVideoDevice(videoDeviceId) {
  const safeId = Number(videoDeviceId);
  if (!Number.isFinite(safeId)) return [];
  if (channelsCache.has(safeId)) return channelsCache.get(safeId) || [];
  const res = await window.api.listVideoChannels?.(safeId);
  const list = res?.ok ? (Array.isArray(res.channels) ? res.channels : []) : [];
  channelsCache.set(safeId, list);
  return list;
}

// ============ 编辑弹窗：多相机绑定行 ============
// 每行 = 一路相机（录像设备 + 通道号）。通道从该设备的通道列表下拉选择。
// 绑定 ≥2 路时显示合成方式选择，说明文字随合成方式联动；单路无需合成
const BINDING_HINTS = {
  pip: '相机绑定（第 1 行 = 主画面，其余为右上角小窗）',
  grid: '相机绑定（多画面宫格同屏、等分铺满）',
  sequence: '相机绑定（按顺序首尾相接拼接）'
};

function updateBindingsUi() {
  const multi = editingBindings.length >= 2;
  if (composeModeRowEl) composeModeRowEl.style.display = multi ? '' : 'none';
  if (bindingHeaderEl) bindingHeaderEl.style.display = editingBindings.length ? '' : 'none';
  if (bindingsTitleEl) {
    const mode = ['pip', 'grid', 'sequence'].includes(String(editComposeModeSelectEl?.value))
      ? String(editComposeModeSelectEl.value)
      : 'pip';
    bindingsTitleEl.textContent = multi ? (BINDING_HINTS[mode] || BINDING_HINTS.pip) : '相机绑定';
  }
}

function renderBindingRows() {
  if (!bindingRowsEl) return;
  bindingRowsEl.innerHTML = '';
  editingBindings.forEach((b, i) => {
    const row = document.createElement('div');
    row.className = 'binding-row';
    row.dataset.index = String(i);

    const select = document.createElement('select');
    select.className = 'binding-device-select';
    const optNone = document.createElement('option');
    optNone.value = '';
    optNone.textContent = '选择录像设备';
    select.appendChild(optNone);
    videoDevices.forEach((d) => {
      const opt = document.createElement('option');
      opt.value = String(d.id);
      const enabled = Boolean(d.enabled);
      opt.textContent = enabled ? d.name : `${d.name} (已禁用)`;
      if (!enabled) opt.disabled = true;
      if (String(b.video_device_id || '') === String(d.id)) opt.selected = true;
      select.appendChild(opt);
    });
    select.addEventListener('change', () => {
      editingBindings[i].video_device_id = select.value;
      editingBindings[i].channel_id = '';
      renderChannelFieldInto(channelWrap, i);
    });

    const channelWrap = document.createElement('span');
    channelWrap.className = 'binding-channel-wrap';
    channelWrap.dataset.deviceId = String(b.video_device_id || '');

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'mini-btn';
    upBtn.textContent = '↑';
    upBtn.title = '上移（靠前 = 主画面）';
    upBtn.disabled = i === 0;
    upBtn.addEventListener('click', () => {
      if (i === 0) return;
      [editingBindings[i - 1], editingBindings[i]] = [editingBindings[i], editingBindings[i - 1]];
      renderBindingRows();
    });

    const downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'mini-btn';
    downBtn.textContent = '↓';
    downBtn.title = '下移';
    downBtn.disabled = i === editingBindings.length - 1;
    downBtn.addEventListener('click', () => {
      if (i >= editingBindings.length - 1) return;
      [editingBindings[i + 1], editingBindings[i]] = [editingBindings[i], editingBindings[i + 1]];
      renderBindingRows();
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'mini-btn';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', () => {
      editingBindings.splice(i, 1);
      renderBindingRows();
    });

    row.appendChild(select);
    row.appendChild(channelWrap);
    row.appendChild(upBtn);
    row.appendChild(downBtn);
    row.appendChild(delBtn);
    bindingRowsEl.appendChild(row);
    renderChannelFieldInto(channelWrap, i);
  });
  if (!editingBindings.length) {
    const empty = document.createElement('div');
    empty.className = 'binding-empty';
    empty.textContent = '未配置相机绑定（该工位将不下视频）';
    bindingRowsEl.appendChild(empty);
  }
  updateBindingsUi();
}

// 把某行的通道字段渲染成下拉框（取该录像设备的通道列表）；列表拉不到时仅显示占位，不支持手填
async function renderChannelFieldInto(container, index) {
  if (!container || !container.isConnected) return;
  const b = editingBindings[index];
  if (!b) return;
  const deviceId = String(b.video_device_id || '');
  container.dataset.deviceId = deviceId;
  const list = await loadChannelsForVideoDevice(b.video_device_id);
  // 等待期间设备已切换或行已重建：放弃本次渲染
  if (!container.isConnected || container.dataset.deviceId !== deviceId) return;
  const channels = Array.isArray(list) ? list : [];

  const select = document.createElement('select');
  select.className = 'binding-channel-select';
  const ph = document.createElement('option');
  ph.value = '';
  ph.textContent = channels.length ? '请选择通道' : '未获取到通道(检查后端)';
  select.appendChild(ph);
  let hasCurrent = false;
  channels.forEach((ch) => {
    const id = String(ch.id || '').trim();
    if (!id) return;
    if (id === String(b.channel_id || '')) hasCurrent = true;
    const opt = document.createElement('option');
    opt.value = id;
    const name = ch.name ? ` (${String(ch.name).trim()})` : '';
    const statusText = ch.online === true ? ' - 在线' : ch.online === false ? ' - 离线' : '';
    opt.textContent = `${id}${name}${statusText}`;
    if (ch.online === false) opt.disabled = true;
    select.appendChild(opt);
  });
  if (!hasCurrent && b.channel_id) {
    const opt = document.createElement('option');
    opt.value = String(b.channel_id);
    opt.textContent = `${b.channel_id} (当前保存值)`;
    opt.selected = true;
    select.appendChild(opt);
  }
  select.value = String(b.channel_id || '');
  select.addEventListener('change', () => {
    editingBindings[index].channel_id = select.value;
  });
  container.innerHTML = '';
  container.appendChild(select);
}

function openEditDeviceModal(device) {
  if (!editDeviceModalEl) return;
  editingDevice = device || null;
  if (editDeviceTypeSelectEl) editDeviceTypeSelectEl.value = String(device?.type || 'tcp').toLowerCase() === 'usb' ? 'usb' : 'tcp';
  if (editDeviceNameInputEl) editDeviceNameInputEl.value = device?.name || '';
  if (editDeviceIdentifierInputEl) editDeviceIdentifierInputEl.value = device?.identifier || '';
  if (editComposeModeSelectEl) {
    editComposeModeSelectEl.value = ['pip', 'grid', 'sequence'].includes(String(device?.compose_mode))
      ? String(device.compose_mode)
      : 'pip';
  }
  if (editClipBeforeInputEl) editClipBeforeInputEl.value = String(device?.clip_before_seconds ?? DEFAULT_CLIP_BEFORE_SECONDS);
  if (editClipAfterInputEl) editClipAfterInputEl.value = String(device?.clip_after_seconds ?? DEFAULT_CLIP_AFTER_SECONDS);
  // 绑定行初始化：优先取多行绑定；没有则从旧单绑定字段转一行
  const fromBindings = Array.isArray(device?.bindings) && device.bindings.length
    ? device.bindings.map((b) => ({ video_device_id: b.video_device_id == null ? '' : String(b.video_device_id), channel_id: b.channel_id || '' }))
    : [];
  if (fromBindings.length) {
    editingBindings = fromBindings;
  } else if (device?.video_device_id && device?.channel_id) {
    editingBindings = [{ video_device_id: String(device.video_device_id), channel_id: device.channel_id || '' }];
  } else {
    editingBindings = [];
  }
  renderBindingRows();
  editDeviceModalEl.classList.remove('hidden');
}

function closeEditDeviceModal() {
  if (!editDeviceModalEl) return;
  editingDevice = null;
  editDeviceModalEl.classList.add('hidden');
}

function deviceStatusText(state) {
  if (state === 'connected') return '已连接';
  if (state === 'connecting') return '连接中';
  if (state === 'waiting_connection') return '等待连接';
  if (state === 'stale') return '已连接(长时间无数据)';
  if (state === 'error') return '异常';
  return '未连接';
}

function renderDevices(devices) {
  if (!devicesBodyEl) return;
  devicesBodyEl.innerHTML = '';
  const list = Array.isArray(devices) ? devices : [];
  if (!list.length) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 8;
    cell.textContent = '暂无工作台，请先添加';
    cell.style.color = '#888';
    row.appendChild(cell);
    devicesBodyEl.appendChild(row);
    return;
  }

  list.forEach((d) => {
    const row = document.createElement('tr');

    const nameCell = document.createElement('td');
    nameCell.textContent = d.name || `${d.type.toUpperCase()}:${d.identifier}`;
    row.appendChild(nameCell);

    const typeCell = document.createElement('td');
    typeCell.textContent = d.type === 'usb' ? 'USB虚拟串口' : 'TCP';
    row.appendChild(typeCell);

    const idCell = document.createElement('td');
    idCell.textContent = d.identifier || '--';
    row.appendChild(idCell);

    const videoCell = document.createElement('td');
    const bindingList = Array.isArray(d.bindings) ? d.bindings : [];
    const deviceNames = bindingList.length
      ? [...new Set(bindingList.map((b) => videoDeviceNameById(b.video_device_id)))].join('、')
      : (d.video_device_id ? videoDeviceNameById(d.video_device_id) : '--');
    videoCell.textContent = deviceNames.length > 24 ? `${deviceNames.slice(0, 24)}…` : deviceNames;
    row.appendChild(videoCell);

    const channelCell = document.createElement('td');
    const channelText = bindingList.length
      ? bindingList.map((b, i) => `${i === 0 && bindingList.length > 1 ? '主:' : ''}${b.channel_id || '--'}`).join('、')
      : (d.channel_id || '--');
    channelCell.textContent = channelText;
    row.appendChild(channelCell);

    const enabledCell = document.createElement('td');
    const enabledInput = document.createElement('input');
    enabledInput.type = 'checkbox';
    enabledInput.checked = Boolean(d.enabled);
    enabledInput.addEventListener('change', async () => {
      const result = await window.api.updateDevice({ id: d.id, enabled: enabledInput.checked ? 1 : 0 });
      if (!result?.ok) showToast(`更新失败: ${result?.message || 'unknown error'}`);
    });
    enabledCell.appendChild(enabledInput);
    row.appendChild(enabledCell);

    const statusCell = document.createElement('td');
    const base = deviceStatusText(d.state);
    const clientPortText = d?.client?.port ? ` 客户端:${String(d.client.port)}` : '';
    const lastSeen = d?.client?.last_seen_at
      ? ` 最近收数:${formatLocalBrief(d.client.last_seen_at)}`
      : '';
    statusCell.textContent = d.lastError
      ? `${base}: ${d.lastError}${clientPortText}`
      : `${base}${clientPortText}${lastSeen}`;
    row.appendChild(statusCell);

    const actionCell = document.createElement('td');
    const connectBtn = document.createElement('button');
    connectBtn.className = 'mini-btn';
    const isOnline = ['connected', 'waiting_connection', 'stale', 'connecting'].includes(d.state);
    connectBtn.textContent = isOnline ? '断开' : '连接';
    connectBtn.addEventListener('click', async () => {
      const res = isOnline
          ? await window.api.disconnectDevice(d.id)
          : await window.api.connectDevice(d.id);
      if (!res?.ok) showToast(`操作失败: ${res?.message || 'unknown error'}`);
    });
    actionCell.appendChild(connectBtn);

    const previewBtn = document.createElement('button');
    previewBtn.className = 'mini-btn';
    previewBtn.textContent = '实时预览';
    previewBtn.disabled = !(bindingList.length || (d.video_device_id && d.channel_id));
    previewBtn.addEventListener('click', async () => {
      const bindings = bindingList.length
        ? bindingList
        : (d.video_device_id && d.channel_id ? [{ video_device_id: d.video_device_id, channel_id: d.channel_id }] : []);
      if (!bindings.length) {
        showToast('请先在「编辑」里配置相机绑定');
        return;
      }
      const items = [];
      for (let i = 0; i < bindings.length; i++) {
        const b = bindings[i];
        const dev = videoDevices.find((v) => Number(v.id) === Number(b.video_device_id)) || null;
        if (dev && !dev.enabled) {
          showToast(`第${i + 1}路录像设备已禁用`);
          continue;
        }
        const channels = await loadChannelsForVideoDevice(b.video_device_id);
        const found = (channels || []).find((c) => String(c.id) === String(b.channel_id));
        if (found?.online === false) {
          showToast(`第${i + 1}路通道 ${b.channel_id} 离线，跳过`);
          continue;
        }
        if (!found?.flv) {
          showToast(`第${i + 1}路通道 ${b.channel_id} 未获取到实时流地址`);
          continue;
        }
        const isMain = i === 0 && bindings.length > 1;
        items.push({
          label: isMain ? `主画面 - 通道 ${b.channel_id}` : `通道 ${b.channel_id}`,
          channelId: b.channel_id,
          videoDeviceId: b.video_device_id,
          flvUrl: found.flv
        });
      }
      if (!items.length) {
        showToast('没有可播放的实时流，请检查后端与通道在线状态');
        return;
      }
      await openLivePreview({ title: `${d.name || '工作台'} - 实时预览`, items });
    });
    actionCell.appendChild(previewBtn);

    const editBtn = document.createElement('button');
    editBtn.className = 'mini-btn';
    editBtn.textContent = '编辑';
    editBtn.addEventListener('click', async () => {
      openEditDeviceModal(d);
    });
    actionCell.appendChild(editBtn);

    const delBtn = document.createElement('button');
    delBtn.className = 'action-btn';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', async () => {
      const ok = window.confirm(`确定删除工作台 ${d.name || d.identifier} 吗？`);
      if (!ok) return;
      const result = await window.api.deleteDevice(d.id);
      if (!result?.ok) showToast(`删除失败: ${result?.message || 'unknown error'}`);
    });
    actionCell.appendChild(delBtn);

    row.appendChild(actionCell);
    devicesBodyEl.appendChild(row);
  });
}

function applyRuntimeInfo(info) {
  if (localIpInfoEl) {
    const ips = Array.isArray(info?.localIps) ? info.localIps.filter(Boolean) : [];
    const port = info?.tcpListenPort ? Number(info.tcpListenPort) : 2006;
    localIpInfoEl.textContent = ips.length ? `本机IP: ${ips.join(' / ')} (TCP监听端口: ${port})` : '本机IP: --';
  }
  const unknownBar = document.getElementById('unknownClientsBar');
  if (unknownBar) {
    const unknown = Array.isArray(info?.unknownClients) ? info.unknownClients : [];
    if (unknown.length) {
      unknownBar.textContent = `未知设备尝试连接: ${unknown.map((u) => `${u.ip}(${u.count}次)`).join('、')} —— 若为扫码枪请将其 IP 添加为工作台，或检查其地址是否变化`;
      unknownBar.classList.remove('hidden');
    } else {
      unknownBar.classList.add('hidden');
    }
  }
  renderDevices(info?.devices);
}

addDeviceBtnEl?.addEventListener('click', async () => {
  const type = String(deviceTypeSelectEl?.value || 'tcp').trim();
  const name = String(deviceNameInputEl?.value || '').trim() || null;
  const identifier = String(deviceIdentifierInputEl?.value || '').trim();

  if (!identifier) {
    showToast('标识(IP/COM)不能为空');
    return;
  }

  const result = await window.api.addDevice({ name, type, identifier, enabled: 1 });
  if (!result?.ok) {
    showToast(`添加失败: ${result?.message || 'unknown error'}`);
    return;
  }
  showToast('已添加，请在「编辑」里配置相机绑定');
  if (deviceNameInputEl) deviceNameInputEl.value = '';
  if (deviceIdentifierInputEl) deviceIdentifierInputEl.value = '';
});

// ============ 开机自启 / 每日定时重启 ============
const autoStartCheckboxEl = document.getElementById('autoStartCheckbox');
const autoRestartCheckboxEl = document.getElementById('autoRestartCheckbox');
const autoRestartTimeEl = document.getElementById('autoRestartTime');
const saveRuntimeSettingsBtnEl = document.getElementById('saveRuntimeSettingsBtn');
const runtimeSettingsHintEl = document.getElementById('runtimeSettingsHint');

async function loadRuntimeSettings() {
  if (!autoStartCheckboxEl || !autoRestartCheckboxEl) return;
  try {
    const autoStart = await window.api.getAutoStart?.();
    autoStartCheckboxEl.checked = !!(autoStart?.ok && autoStart.enabled);
    if (autoStart && !autoStart.ok && autoStart.message) {
      runtimeSettingsHintEl.textContent = autoStart.message;
    }
    const autoRestart = await window.api.getAutoRestart?.();
    if (autoRestart?.ok) {
      autoRestartCheckboxEl.checked = !!autoRestart.enabled;
      if (autoRestartTimeEl && autoRestart.time) autoRestartTimeEl.value = autoRestart.time;
    }
  } catch (e) { }
}

saveRuntimeSettingsBtnEl?.addEventListener('click', async () => {
  if (!runtimeSettingsHintEl) return;
  runtimeSettingsHintEl.textContent = '';
  const autoStartResult = await window.api.setAutoStart?.(autoStartCheckboxEl?.checked);
  if (autoStartResult && !autoStartResult.ok) {
    runtimeSettingsHintEl.textContent = `开机自启设置失败: ${autoStartResult.message || 'unknown'}`;
    return;
  }
  const restartResult = await window.api.setAutoRestart?.({
    enabled: autoRestartCheckboxEl?.checked,
    time: autoRestartTimeEl?.value || '04:00'
  });
  if (restartResult?.ok) {
    runtimeSettingsHintEl.textContent = '已保存';
    setTimeout(() => { if (runtimeSettingsHintEl) runtimeSettingsHintEl.textContent = ''; }, 2500);
  } else {
    runtimeSettingsHintEl.textContent = `定时重启设置失败: ${restartResult?.message || 'unknown'}`;
  }
});

connectEnabledBtnEl?.addEventListener('click', async () => {
  const result = await window.api.connectEnabledDevices();
  if (!result?.ok) showToast(`操作失败: ${result?.message || 'unknown error'}`);
});

const openLogsFolderBtnEl = document.getElementById('openLogsFolderBtn');

openLogsFolderBtnEl?.addEventListener('click', async () => {
  const result = await window.api.openLogsFolder?.();
  if (result && !result.ok) showToast(`打开日志文件夹失败: ${result.message || 'unknown'}`);
});

disconnectAllBtnEl?.addEventListener('click', async () => {
  const result = await window.api.disconnectAllDevices();
  if (!result?.ok) showToast(`操作失败: ${result?.message || 'unknown error'}`);
});

openLogsBtnEl?.addEventListener('click', openLogs);
closeLogsBtnEl?.addEventListener('click', closeLogs);
logModalEl?.addEventListener('click', (e) => {
  if (e.target === logModalEl) closeLogs();
});
clearLogsBtnEl?.addEventListener('click', async () => {
  await window.api.clearLogs?.();
  logText = '';
  if (logTextEl) logTextEl.textContent = '已清空';
});
copyLogsBtnEl?.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(logText || '');
  } catch (e) {
    showToast('复制失败');
    return;
  }
  showToast('已复制到剪贴板');
});

window.api.onScannersStatus?.((info) => {
  applyRuntimeInfo(info);
});

window.api.onLogBatch?.((batch) => {
  if (logModalEl && !logModalEl.classList.contains('hidden')) {
    for (const entry of Array.isArray(batch) ? batch : []) {
      appendLog(entry);
    }
  }
});

window.addEventListener('DOMContentLoaded', async () => {
  videoDevices = (await window.api.listVideoDevices?.()) || [];
  loadRuntimeSettings();
  const info = await window.api.getRuntimeInfo();
  applyRuntimeInfo(info);
});

livePreviewModalEl?.addEventListener('click', (e) => {
  if (e.target === livePreviewModalEl) {
    stopLivePreview().then(() => livePreviewModalEl.classList.add('hidden'));
  }
});
closeLivePreviewBtnEl?.addEventListener('click', () => {
  stopLivePreview().then(() => livePreviewModalEl?.classList.add('hidden'));
});
startLivePreviewBtnEl?.addEventListener('click', () => {
  if (!liveBaseItems?.length) {
    showToast('暂无可播放的实时流');
    return;
  }
  openLivePreview({ title: livePreviewTitleText, items: liveBaseItems });
});
stopLivePreviewBtnEl?.addEventListener('click', () => {
  stopLivePreview({ preserve: true });
});
toggleMuteBtnEl?.addEventListener('click', () => {
  const first = liveSessions[0]?.videoEl;
  if (!first) return;
  const muted = !first.muted;
  liveSessions.forEach((s) => { if (s.videoEl) s.videoEl.muted = muted; });
  updateMuteButton();
});
streamTypeSelectEl?.addEventListener('change', () => {
  if (!liveBaseItems?.length) return;
  openLivePreview({ title: livePreviewTitleText, items: liveBaseItems });
});
fullscreenBtnEl?.addEventListener('click', () => {
  const el = liveSessions[0]?.videoEl;
  if (!el) return;
  const fn = el.requestFullscreen || el.webkitRequestFullscreen || el.mozRequestFullScreen || el.msRequestFullscreen;
  if (typeof fn !== 'function') {
    showToast('当前环境不支持全屏');
    return;
  }
  fn.call(el);
});

editDeviceModalEl?.addEventListener('click', (e) => {
  if (e.target === editDeviceModalEl) closeEditDeviceModal();
});
cancelEditDeviceBtnEl?.addEventListener('click', closeEditDeviceModal);
saveEditDeviceBtnEl?.addEventListener('click', async () => {
  const d = editingDevice;
  if (!d) return;
  const id = d.id;
  const type = String(editDeviceTypeSelectEl?.value || 'tcp').trim();
  const name = String(editDeviceNameInputEl?.value || '').trim() || null;
  const identifier = String(editDeviceIdentifierInputEl?.value || '').trim();

  if (!identifier) {
    showToast('标识(IP/COM)不能为空');
    return;
  }

  // 录像窗口按工位保存：0-3600 秒且总时长 > 0
  const clipBeforeSeconds = readClipSecondsInput(editClipBeforeInputEl);
  const clipAfterSeconds = readClipSecondsInput(editClipAfterInputEl);
  if (clipBeforeSeconds == null || clipAfterSeconds == null || clipBeforeSeconds + clipAfterSeconds <= 0) {
    showToast('扫码前/扫码后录制请输入 0-3600 秒，且总时长需大于 0');
    return;
  }

  // 相机绑定行先校验再落库：绑定列表是唯一配置入口；
  // 第一路同步写回旧单绑定字段（列表展示/预览回退兼容），清空则旧字段一并清空
  const rows = editingBindings
    .map((b) => ({ video_device_id: Number(b.video_device_id), channel_id: String(b.channel_id || '').trim() }))
    .filter((b) => Number.isFinite(b.video_device_id) && b.video_device_id > 0);
  const hasIncompleteRow = editingBindings.some((b) => !String(b.video_device_id || '').trim() || !String(b.channel_id || '').trim());
  if (hasIncompleteRow) {
    showToast('有相机绑定行未选择设备或未填通道ID');
    return;
  }

  const result = await window.api.updateDevice({
    id,
    name,
    type,
    identifier,
    compose_mode: String(editComposeModeSelectEl?.value || 'pip'),
    clip_before_seconds: clipBeforeSeconds,
    clip_after_seconds: clipAfterSeconds,
    video_device_id: rows.length ? String(rows[0].video_device_id) : '',
    channel_id: rows.length ? rows[0].channel_id : ''
  });
  if (!result?.ok) {
    showToast(`更新失败: ${result?.message || 'unknown error'}`);
    return;
  }
  const bindingResult = await window.api.saveDeviceBindings?.(id, rows);
  if (bindingResult && !bindingResult.ok) {
    showToast(`相机绑定保存失败: ${bindingResult.message || 'unknown error'}`);
    return;
  }
  closeEditDeviceModal();
});

addBindingRowBtnEl?.addEventListener('click', () => {
  editingBindings.push({ video_device_id: '', channel_id: '' });
  renderBindingRows();
});

editComposeModeSelectEl?.addEventListener('change', updateBindingsUi);
