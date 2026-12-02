/* ========================================================================
 * 博智托管 - 管理工作台  (电脑 + H5 双端, 数据互通)
 * 数据存储: localStorage  (两端访问同一域名即可互通)
 * ====================================================================== */

const DB = (() => {
  const KEY = 'bozhi_trustee_data_v1';
  const CONFIG_KEY = 'bozhi_trustee_cloud_config';
  const defaults = {
    students: [],
    teachers: [],
    hourLogs: [],        // 小课课时消耗记录
    payments: [],        // 缴费记录
    teacherShares: [],   // 教师消课分享链接 [{id, teacherId, code, createdAt, revokedAt}]
    logs: [],            // 操作日志 [{id, ts, device, source, action}] 上限500条
    confirmedMonths: [], // 已确认发薪(锁定)的月份 ['2026-11', ...]
    salaryAcks: {},      // 教师工资确认反馈 { '2026-11': { teacherId: 确认时间ISO } }
    recycleBin: [],      // 回收站 [{...原档案, _deletedAt, _type}] 上限50条
    deletedLogIds: [],   // 已被手动删除的日志id, 防止同步复活
    settings: {
      orgName: '博智托管',
      // 默认分成比例: 教师拿 60%, 托管 40%
      defaultShareRate: 60,
      // 日期范围配置 (空=全年)
      eveningDateStart: '',    // 晚辅导开始日期
      eveningDateEnd: '',      // 晚辅导结束日期
      summerDateStart: '',     // 寒暑期班开始日期
      summerDateEnd: '',       // 寒暑期班结束日期
    },
  };
  let cache = null;

  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) { cache = JSON.parse(JSON.stringify(defaults)); save(); }
      else cache = JSON.parse(raw);
      // 容错
      ['students','teachers','hourLogs','payments','teacherShares','logs','confirmedMonths','recycleBin'].forEach(k => {
        if (!Array.isArray(cache[k])) cache[k] = [];
      });
      if (!cache.salaryAcks || typeof cache.salaryAcks !== 'object') cache.salaryAcks = {};
      if (!cache.settings) cache.settings = JSON.parse(JSON.stringify(defaults.settings));
    } catch (e) {
      cache = JSON.parse(JSON.stringify(defaults));
      save();
    }
    return cache;
  }
  function save() {
    if (!cache) cache = JSON.parse(JSON.stringify(defaults));
    localStorage.setItem(KEY, JSON.stringify(cache));
  }
  function get() { if (!cache) load(); return cache; }
  function persist() { save(); }
  function reset() { cache = JSON.parse(JSON.stringify(defaults)); save(); }

  /* ---- 云端配置 ---- */
  function getCloudConfig() {
    try { return JSON.parse(localStorage.getItem(CONFIG_KEY) || '{}'); }
    catch { return {}; }
  }
  function setCloudConfig(cfg) {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg));
  }
  function clearCloudConfig() {
    localStorage.removeItem(CONFIG_KEY);
  }

  /* ---- 云端同步 (Supabase) ----
   * 数据表结构 (在 Supabase SQL Editor 执行):
   *   create table bozhi_data (
   *     id text primary key,         -- 固定值 'main'
   *     payload jsonb not null,      -- 完整数据
   *     updated_at timestamptz default now()
   *   );
   *   alter table bozhi_data enable row level security;
   *   create policy "public all" on bozhi_data for all using (true) with check (true);
   *
   * 启用后: 每次 persist() 自动推送, 启动时自动拉取
   */
  async function cloudPush() {
    const cfg = getCloudConfig();
    if (!cfg.url || !cfg.key || !cfg.enabled) return { ok: false, reason: 'disabled' };
    try {
      const resp = await fetch(`${cfg.url}/rest/v1/bozhi_data?id=eq.main`, {
        method: 'PATCH',
        headers: {
          'apikey': cfg.key,
          'Authorization': `Bearer ${cfg.key}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=minimal',
        },
        body: JSON.stringify({
          payload: cache,
          updated_at: new Date().toISOString(),
        }),
      });
      if (!resp.ok) {
        // 可能记录不存在, 尝试 UPSERT
        const resp2 = await fetch(`${cfg.url}/rest/v1/bozhi_data`, {
          method: 'POST',
          headers: {
            'apikey': cfg.key,
            'Authorization': `Bearer ${cfg.key}`,
            'Content-Type': 'application/json',
            'Prefer': 'resolution=merge-duplicates',
          },
          body: JSON.stringify({
            id: 'main',
            payload: cache,
            updated_at: new Date().toISOString(),
          }),
        });
        return { ok: resp2.ok, status: resp2.status };
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  async function cloudPull() {
    const cfg = getCloudConfig();
    if (!cfg.url || !cfg.key || !cfg.enabled) return { ok: false, reason: 'disabled' };
    try {
      const resp = await fetch(`${cfg.url}/rest/v1/bozhi_data?id=eq.main&select=payload,updated_at`, {
        headers: {
          'apikey': cfg.key,
          'Authorization': `Bearer ${cfg.key}`,
        },
      });
      if (!resp.ok) return { ok: false, status: resp.status };
      const arr = await resp.json();
      if (!arr.length) return { ok: false, reason: 'empty' };
      const row = arr[0];
      const remote = row.payload;
      if (!remote || !Array.isArray(remote.students)) return { ok: false, reason: 'bad_format' };
      // 比较时间戳: 仅当远端更新时覆盖本地
      const localTs = localStorage.getItem('bozhi_trustee_last_sync') || '0';
      const remoteTs = row.updated_at || '';
      // 合并本地操作日志: 防止远端旧数据把本地尚未同步的新日志冲掉 (按id去重, 时间倒序取500)
      const localLogs = (cache && Array.isArray(cache.logs)) ? cache.logs : [];
      const remoteLogs = Array.isArray(remote.logs) ? remote.logs : [];
      const remoteIds = new Set(remoteLogs.map(l => l.id));
      // 已删除日志不参与合并 (防止其他设备旧数据复活)
      const deletedIds = new Set((Array.isArray(remote.deletedLogIds) ? remote.deletedLogIds : [])
        .concat(Array.isArray(cache.deletedLogIds) ? cache.deletedLogIds : []));
      const mergedLogs = [...localLogs.filter(l => !remoteIds.has(l.id) && !deletedIds.has(l.id)), ...remoteLogs.filter(l => !deletedIds.has(l.id))]
        .sort((a,b) => (b.ts||'').localeCompare(a.ts||'')).slice(0, 500);
      cache = remote;
      cache.logs = mergedLogs;
      if (!Array.isArray(cache.confirmedMonths)) cache.confirmedMonths = [];
      if (!cache.salaryAcks || typeof cache.salaryAcks !== 'object') cache.salaryAcks = {};
      save();
      localStorage.setItem('bozhi_trustee_last_sync', remoteTs || new Date().toISOString());
      return { ok: true, updated_at: remoteTs };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  // 包装 persist: 同时推送云端 (防抖)
  let pushTimer = null;
  function persistWithSync() {
    save();
    const cfg = getCloudConfig();
    if (!cfg.enabled) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => { cloudPush(); }, 800);
  }

  return {
    load, get, save,
    persist: persistWithSync,
    reset,
    cloudPush, cloudPull,
    getCloudConfig, setCloudConfig, clearCloudConfig,
  };
})();

/* ---------- 工具 ---------- */
const $ = (s, p=document) => p.querySelector(s);
const $$ = (s, p=document) => Array.from(p.querySelectorAll(s));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2,6);
const fmtMoney = (n) => '¥' + (Number(n)||0).toFixed(2).replace(/\.00$/,'');
const fmtDate = (ts) => ts ? new Date(ts).toLocaleDateString('zh-CN') : '-';
const today = () => new Date().toISOString().slice(0,10);
const thisMonth = () => new Date().toISOString().slice(0,7);
const monthNav = (m, d) => {
  const [y, mm] = m.split('-').map(Number);
  const dt = new Date(y, mm-1+d, 1);
  return dt.getFullYear() + '-' + String(dt.getMonth()+1).padStart(2,'0');
};

// 判断日期是否为工作日 (周一~周五为工作日, 周六日为休息日)
const isWorkday = (dateStr) => {
  const d = new Date(dateStr + 'T00:00:00');
  const w = d.getDay();
  return w >= 1 && w <= 5;  // 1=周一 ~ 5=周五
};
// 判断日期是否为周末 (周六/周日)
const isWeekendDay = (dateStr) => {
  const d = new Date(dateStr + 'T00:00:00');
  const w = d.getDay();
  return w === 0 || w === 6;
};

// 获取某个日期是否在给定的日期范围内
const inDateRange = (dateStr, rangeStart, rangeEnd) => {
  if (!rangeStart) return true;  // 未配置范围则全年有效
  if (dateStr < rangeStart) return false;
  if (rangeEnd && dateStr > rangeEnd) return false;
  return true;
};

/* Toast */
function toast(msg, type='success') {
  const box = $('#toastBox') || (() => {
    const d = document.createElement('div');
    d.id = 'toastBox';
    d.className = 'toast-container';
    document.body.appendChild(d);
    return d;
  })();
  const t = document.createElement('div');
  t.className = 'toast ' + type;
  const icons = {success:'✅',error:'❌',warning:'⚠️',info:'ℹ️'};
  t.innerHTML = `<span class="toast-icon">${icons[type]||'✅'}</span><span>${msg}</span>`;
  box.appendChild(t);
  setTimeout(() => { t.style.opacity = '0'; t.style.transform='translateX(20px)'; setTimeout(()=>t.remove(),300); }, 2500);
}

/* ---------- 常量 ---------- */
const ENROLL_TYPES = [
  { key: 'summer',    label: '寒暑期班', cls: 'tag-orange' },
  { key: 'evening',   label: '晚辅导', cls: 'tag-cyan' },
  { key: 'weekend',   label: '周末托', cls: 'tag-green' },
  { key: 'private',   label: '小课',   cls: 'tag-purple' },
];

const PAY_MODES = [
  { key: 'monthly',   label: '按月缴纳' },
  { key: 'one_time',  label: '一次性缴纳' },
];

const GRADES = ['一年级','二年级','三年级','四年级','五年级','六年级','初一','初二','初三','高一','高二','高三'];

const DEPTS = ['小学部','初中部'];

/* 消课备注快捷标签 */
const NOTE_TAGS = ['新课','复习','测验','作业讲评'];

/* 教师职级示例 */
const TEACHER_LEVELS = ['初级教师','中级教师','高级教师','骨干教师','学科带头人'];

/* ======================================================================
 *  主应用
 * ==================================================================== */
const App = {
  view: 'dashboard',
  device: 'desktop',
  shareMode: false,        // 是否为教师消课分享模式
  shareTeacherId: null,    // 分享模式对应的教师ID
  state: {
    currentMonth: thisMonth(),
    editingStudentId: null,
    editingTeacherId: null,
    detailTab: 'info',
    search: '',
    filterType: '',
    filterDept: '',
    attendanceTab: 'teacher',
    shareTab: 'consume',   // 教师分享端: 'consume' | 'attendance'
  },

  init() {
    DB.load();
    this.detectDevice();
    this.bind();
    // 异步初始化: 先拉云端, 再判定分享模式, 最后渲染
    this.asyncInit();
    // 兜底: 先用本地数据渲染一次 (避免白屏)
    this.checkShareMode();
    this.render();
    // 监听窗口尺寸切换
    window.addEventListener('resize', () => {
      const nd = window.innerWidth < 768 ? 'mobile' : 'desktop';
      if (nd !== this.device) { this.device = nd; this.render(); }
    });
    // 监听 hash 变化
    window.addEventListener('hashchange', () => {
      const wasShare = this.shareMode;
      this.checkShareMode();
      if (wasShare !== this.shareMode) this.render();
    });
    // 监听其他标签页的 localStorage 变化
    window.addEventListener('storage', (e) => {
      if (e.key === 'bozhi_trustee_data_v1') {
        DB.load();
        this.checkShareMode();
        this.render();
      }
    });
  },

  /* 一次性日志清理: 删除 2026-11-19 03:51~03:54 (北京时间) 的4条日志, 仅执行一次 */
  cleanupLogsOnce() {
    const KEY = 'bozhi_log_cleanup_20261119';
    if (localStorage.getItem(KEY)) return;
    const d = DB.get();
    const targets = new Set(['修改工资参数 (2026-11)', '保存教师: 董津', '保存教师: 金煜晨']);
    let removed = 0;
    d.logs = (d.logs || []).filter(l => {
      try {
        const bj = new Date(l.ts).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
        if (/^2026\/11\/19 03:5[1-4]/.test(bj) && targets.has(l.action)) { removed++; return false; }
      } catch (e) {}
      return true;
    });
    localStorage.setItem(KEY, '1');
    if (removed > 0) {
      if (!Array.isArray(d.deletedLogIds)) d.deletedLogIds = [];
      localStorage.setItem(KEY, 'removed:' + removed);
      DB.persist();
      console.log('已清理操作日志', removed, '条');
    }
  },

  async asyncInit() {
    const cfg = DB.getCloudConfig();
    if (!cfg.enabled) {
      this.cleanupLogsOnce();
      // 未启用云端, 如果是分享链接且本地无数据, 提示
      if (location.hash.includes('share=')) {
        this.showShareError('云端同步未启用', '请联系管理员开启云端同步，否则无法跨设备使用分享链接。');
      }
      return;
    }
    // 已启用云端: 先拉取最新数据
    const result = await DB.cloudPull();
    if (result.ok) {
      this.cleanupLogsOnce();
      // 拉取成功, 如果有待验证的分享码, 现在重新查找
      if (this._shareCodePending) {
        const share = DB.get().teacherShares.find(s => s.code === this._shareCodePending && !s.revokedAt);
        if (share) {
          this.shareTeacherId = share.teacherId;
          this._shareCodePending = null;
        } else {
          // 分享码无效
          this.shareMode = false;
          this.shareTeacherId = null;
          this._shareCodePending = null;
          this.showShareError('链接无效', '此分享链接不存在或已被作废，请联系管理员重新生成。');
          return;
        }
      }
      this.render();
      if (location.hash.includes('share=')) {
        toast('数据加载完成', 'success');
      } else {
        toast('已从云端同步最新数据', 'info');
      }
    } else if (result.reason === 'empty') {
      // 云端没数据, 推送本地上去 (管理员首次使用)
      const pushResult = await DB.cloudPush();
      if (pushResult.ok) toast('本地数据已上传云端', 'success');
      this.checkShareMode();
      this.render();
    } else {
      // 拉取失败
      console.warn('云端同步失败:', result);
      if (location.hash.includes('share=')) {
        this.showShareError('云端连接失败', '错误: ' + (result.error || result.reason || '未知') + '。请检查网络或联系管理员。');
      } else {
        toast('云端同步失败: ' + (result.error || result.reason || ''), 'error');
      }
    }
  },

  showShareError(title, msg) {
    const root = $('#app');
    if (root) {
      root.innerHTML = `
        <div class="topbar" style="background:linear-gradient(135deg,#ea4335 0%,#c5221e 100%)">
          <div class="topbar-logo">
            <span class="logo-icon" style="background:#fff;color:#ea4335">博</span>
            <span>${DB.get().settings.orgName} · 消课端</span>
          </div>
        </div>
        <div class="main" style="margin-left:0">
          <div class="card">
            <div class="empty-state">
              <div class="empty-state-icon" style="font-size:56px">🔒</div>
              <div style="font-size:18px;font-weight:600;margin:12px 0 6px">${title}</div>
              <div style="color:var(--text-light);max-width:400px;margin:0 auto 16px">${msg}</div>
              <button class="btn btn-primary" onclick="location.hash=''">返回工作台</button>
            </div>
          </div>
        </div>
      `;
    }
  },

  checkShareMode() {
    // 管理员共享链接: #admin=1&c=xxxx
    const am = location.hash.match(/admin=1/);
    if (am) {
      // 解析云端配置
      const cm = location.hash.match(/c=([^&]+)/);
      if (cm) {
        try {
          const decoded = JSON.parse(decodeURIComponent(escape(atob(cm[1]))));
          if (decoded.u && decoded.k) {
            const existing = DB.getCloudConfig();
            if (!existing.url || !existing.key || !existing.enabled) {
              DB.setCloudConfig({ url: decoded.u, key: decoded.k, enabled: true });
            }
          }
        } catch (e) { console.warn('解析管理员云端配置失败', e); }
      }
      // 管理员链接清理 hash, 进入正常工作台模式 (会自动触发 asyncInit 拉取数据)
      this.shareMode = false;
      this.shareTeacherId = null;
      // 不清理 hash, 否则刷新后又变成普通链接 (首次加载后由 asyncInit 处理)
      return;
    }

    // 教师消课分享链接: #share=xxxx&c=xxxx
    const m = location.hash.match(/share=([a-z0-9]+)/i);
    if (!m) { this.shareMode = false; this.shareTeacherId = null; return; }
    const code = m[1];

    // 从 URL 解析云端配置 (老师设备首次打开时, 本地没有配置)
    const cm = location.hash.match(/c=([^&]+)/);
    if (cm) {
      try {
        const decoded = JSON.parse(decodeURIComponent(escape(atob(cm[1]))));
        if (decoded.u && decoded.k) {
          const existing = DB.getCloudConfig();
          if (!existing.url || !existing.key) {
            DB.setCloudConfig({ url: decoded.u, key: decoded.k, enabled: true });
          }
        }
      } catch (e) { console.warn('解析云端配置失败', e); }
    }

    const share = DB.get().teacherShares.find(s => s.code === code && !s.revokedAt);
    if (share) {
      this.shareMode = true;
      this.shareTeacherId = share.teacherId;
      this.view = 'shareConsume';
    } else {
      // 分享码本地找不到 — 可能是新设备, 数据还没从云端拉下来
      this.shareMode = true;
      this.shareTeacherId = null;
      this.view = 'shareConsume';
      this._shareCodePending = code;
    }
  },

  detectDevice() {
    const ua = navigator.userAgent;
    const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua) || window.innerWidth < 768;
    this.device = isMobile ? 'mobile' : 'desktop';
  },

  bind() {
    document.addEventListener('click', (e) => {
      const nav = e.target.closest('[data-nav]');
      if (nav) {
        this.view = nav.dataset.nav;
        this.closeSidebar();
        this.render();
      }
      const close = e.target.closest('[data-close-modal]');
      if (close) this.closeModal();
    });
  },

  /* ---------- 主渲染 ---------- */
  render() {
    const root = $('#app');
    // 切换页面时滚动到顶部 (弹窗内的局部刷新不触发, 因为视图未变)
    const prevView = this._lastRenderedView;
    root.innerHTML = this.renderShell();
    this.afterRender();
    if (prevView !== undefined && prevView !== this.view + '|' + this.state.shareTab) {
      window.scrollTo(0, 0);
    }
    this._lastRenderedView = this.view + '|' + this.state.shareTab;
  },

  renderShell() {
    if (this.shareMode) {
      return `
        ${this.renderShareTopbar()}
        ${this.renderMain()}
        <div id="modalRoot"></div>
      `;
    }
    return `
      ${this.renderTopbar()}
      ${this.renderSidebar()}
      <div class="sidebar-overlay" id="sidebarOverlay" onclick="App.closeSidebar()"></div>
      ${this.renderMain()}
      <div id="modalRoot"></div>
    `;
  },

  renderShareTopbar() {
    const t = DB.get().teachers.find(x=>x.id===this.shareTeacherId);
    const tab = this.state.shareTab || 'consume';
    return `
      <div class="topbar" style="background:linear-gradient(135deg,#34a853 0%,#2d8a47 100%)">
        <div class="topbar-logo">
          <span class="logo-icon" style="background:#fff;color:#34a853">博</span>
          <span>${DB.get().settings.orgName} · 教师端</span>
        </div>
        <div class="topbar-nav" style="display:flex;gap:4px">
          <button class="btn btn-sm share-tab-btn" style="background:${tab==='consume'?'rgba(255,255,255,.25)':'rgba(255,255,255,.1)'};color:#fff;border:none" onclick="App.state.shareTab='consume'; App.render()">⏱️ 消课</button>
          <button class="btn btn-sm share-tab-btn" style="background:${tab==='attendance'?'rgba(255,255,255,.25)':'rgba(255,255,255,.1)'};color:#fff;border:none" onclick="App.state.shareTab='attendance'; App.render()">📅 考勤</button>
          <button class="btn btn-sm share-tab-btn" style="background:${tab==='salary'?'rgba(255,255,255,.25)':'rgba(255,255,255,.1)'};color:#fff;border:none" onclick="App.state.shareTab='salary'; App.render()">💰 我的工资</button>
        </div>
        <div class="topbar-actions">
          <span class="date-now">${t ? '欢迎, ' + t.name : '教师'}</span>
        </div>
      </div>
    `;
  },

  renderTopbar() {
    const now = new Date();
    const dateStr = `${now.getFullYear()}年${now.getMonth()+1}月${now.getDate()}日`;
    return `
      <div class="topbar">
        <button class="menu-toggle" onclick="App.openSidebar()">☰</button>
        <div class="topbar-logo">
          <span class="logo-icon">博</span>
          <span>${DB.get().settings.orgName}</span>
        </div>
        <div class="topbar-actions">
          <span class="date-now">${dateStr}</span>
          <button class="btn btn-sm" style="background:rgba(255,255,255,.15);color:#fff" onclick="App.toggleDevice()">
            ${this.device==='desktop' ? '🖥️ 电脑' : '📱 移动'}
          </button>
        </div>
      </div>
    `;
  },

  renderSidebar() {
    const navs = [
      { key: 'dashboard', label: '工作台',   icon: '🏠', group: '主要' },
      { key: 'students',  label: '学生管理', icon: '👥', group: '主要' },
      { key: 'teachers',  label: '教师管理', icon: '🧑‍🏫', group: '主要' },
      { key: 'attendance',label: '考勤管理', icon: '📅', group: '业务' },
      { key: 'hours',     label: '课时消耗', icon: '⏱️', group: '业务' },
      { key: 'salary',    label: '工资结算', icon: '💸', group: '业务' },
      { key: 'finance',   label: '收支总览', icon: '📊', group: '业务' },
      { key: 'logs',      label: '操作日志', icon: '📜', group: '系统' },
      { key: 'settings',  label: '系统设置', icon: '⚙️', group: '系统' },
    ];
    const groups = ['主要', '业务', '系统'];
    const cloudOn = DB.getCloudConfig().enabled;
    return `
      <div class="sidebar" id="sidebar">
        ${groups.map(g => `
          <div class="sidebar-section">
            <div class="sidebar-section-title">${g}</div>
            ${navs.filter(n=>n.group===g).map(n => `
              <div class="sidebar-item ${this.view===n.key?'active':''}" data-nav="${n.key}">
                <span class="nav-icon">${n.icon}</span>
                <span>${n.label}</span>
              </div>
            `).join('')}
          </div>
        `).join('')}
        <div class="sidebar-footer">
          ${cloudOn ? '☁️ 云端同步已启用' : '💾 本地存储模式'}<br>
          v2.0 · 博智托管
        </div>
      </div>
    `;
  },

  openSidebar() {
    $('#sidebar')?.classList.add('open');
    $('#sidebarOverlay')?.classList.add('show');
  },

  closeSidebar() {
    $('#sidebar')?.classList.remove('open');
    $('#sidebarOverlay')?.classList.remove('show');
  },

  toggleDevice() {
    this.device = this.device === 'desktop' ? 'mobile' : 'desktop';
    this.render();
  },

  renderMain() {
    const mainClass = this.device === 'mobile' ? 'main mobile-main' : 'main';
    let content = '';
    if (this.shareMode) {
      const tab = this.state.shareTab || 'consume';
      content = tab === 'attendance' ? this.viewShareAttendance()
        : tab === 'salary' ? this.viewShareSalary()
        : this.viewShareConsume();
      return `<div class="${mainClass}">${content}</div>`;
    }
    switch (this.view) {
      case 'dashboard': content = this.viewDashboard(); break;
      case 'students':  content = this.viewStudents(); break;
      case 'teachers':  content = this.viewTeachers(); break;
      case 'attendance':content = this.viewAttendance(); break;
      case 'salary':    content = this.viewSalary(); break;
      case 'hours':     content = this.viewHours(); break;
      case 'finance':   content = this.viewFinance(); break;
      case 'logs':      content = this.viewLogs(); break;
      case 'settings':  content = this.viewSettings(); break;
      default: content = this.viewDashboard();
    }
    // 非 dashboard 页统一在顶部加"回到主页"栏
    if (this.view !== 'dashboard') {
      const NAV_TITLES = { students:'学生管理', teachers:'教师管理', attendance:'考勤管理', hours:'课时消耗', salary:'工资结算', finance:'收支总览', logs:'操作日志', settings:'系统设置' };
      content = `
        <div class="back-home-bar">
          <button class="btn btn-secondary btn-sm" onclick="App.view='dashboard'; App.render()">🏠 回到主页</button>
          <span class="back-home-title">${NAV_TITLES[this.view]||''}</span>
        </div>` + content;
    }
    return `<div class="${mainClass}">${content}</div>`;
  },

  afterRender() {
    // nothing
  },

  /* ====================================================================
   *  视图: 工作台
   * ================================================================== */
  viewDashboard() {
    const d = DB.get();
    const now = new Date();
    const hour = now.getHours();
    const greet = hour < 6 ? '夜深了' : hour < 12 ? '早上好' : hour < 14 ? '中午好' : hour < 18 ? '下午好' : '晚上好';
    const dateStr = `${now.getMonth()+1}月${now.getDate()}日 星期${'日一二三四五六'[now.getDay()]}`;
    const activeTeachers = d.teachers.filter(t => t.status !== 'disabled').length;

    const groups = [
      { label: '日常管理', theme: 'gmain', items: [
        { icon:'👥', label:'学生管理', desc:'档案·缴费·课时', nav:'students' },
        { icon:'🧑‍🏫', label:'教师管理', desc:`${activeTeachers} 位在职`, nav:'teachers' },
        { icon:'📝', label:'新增学生', desc:'录入新学生', act:'App.openStudentForm()' },
        { icon:'🆕', label:'新增教师', desc:'录入新教师', act:'App.openTeacherForm()' },
      ]},
      { label: '教学业务', theme: 'gbiz', items: [
        { icon:'📅', label:'考勤管理', desc:'出勤·缺勤标记', nav:'attendance' },
        { icon:'⏱️', label:'课时消耗', desc:'小课消课记录', nav:'hours' },
        { icon:'💸', label:'工资结算', desc:'核算·确认·锁定', nav:'salary' },
        { icon:'📊', label:'收支总览', desc:'收入·支出·结余', nav:'finance' },
      ]},
      { label: '系统工具', theme: 'gsys', items: [
        { icon:'⚡', label:'快速消课', desc:'一键记课时', nav:'hours' },
        { icon:'📜', label:'操作日志', desc:'谁在何时做了什么', nav:'logs' },
        { icon:'⚙️', label:'系统设置', desc:'参数·云端·设备名', nav:'settings' },
        { icon:'📥', label:'导出Excel', desc:'全部数据备份', act:'App.exportExcel(\'all\')' },
      ]},
    ];

    return `
      <div class="dash-hero">
        <div class="dash-hero-title">${greet} 👋</div>
        <div class="dash-hero-sub">${d.settings.orgName||'博智托管'} · ${dateStr} · ${d.students.length} 名学生 / ${activeTeachers} 位教师</div>
      </div>

      ${groups.map(group => `
        <div class="dash-group">
          <div class="dash-group-title"><span class="dash-dot ${group.theme}"></span>${group.label}</div>
          <div class="dash-grid">
            ${group.items.map(it => {
              const cls = `dash-nav-btn ${group.theme}${it.solid?' dnb-solid':''}`;
              const click = it.nav ? `data-nav="${it.nav}"` : `onclick="${it.act}"`;
              return `<button class="${cls}" ${click}>
                   <span class="dnb-icon">${it.icon}</span>
                   <span class="dnb-label">${it.label}</span>
                   <span class="dnb-desc">${it.desc}</span>
                 </button>`;
            }).join('')}
          </div>
        </div>
      `).join('')}
    `;
  },

  statCard(color, icon, value, label, sub='') {
    return `
      <div class="stat-card">
        <div class="stat-icon ${color}">${icon}</div>
        <div class="stat-info">
          <div class="stat-label">${label}</div>
          <div class="stat-value">${value}</div>
          ${sub ? `<div class="stat-sub">${sub}</div>` : ''}
        </div>
      </div>
    `;
  },

  remainingThisMonth() {
    const now = new Date();
    const end = new Date(now.getFullYear(), now.getMonth()+1, 0);
    return Math.max(0, end.getDate() - now.getDate());
  },

  renderPaymentMiniTable(payments) {
    if (!payments.length) return `<div class="empty-state"><div class="empty-state-icon">📭</div><div class="empty-state-text">暂无缴费记录</div></div>`;
    return `
      <div class="table-wrap">
        <table>
          <thead><tr><th>学生</th><th>项目</th><th>金额</th><th>方式</th><th>日期</th></tr></thead>
          <tbody>
            ${payments.map(p => {
              const s = DB.get().students.find(x=>x.id===p.studentId);
              const etype = ENROLL_TYPES.find(x=>x.key===p.enrollType);
              return `<tr>
                <td>${s?s.name:'已删除'}</td>
                <td>${etype ? `<span class="tag ${etype.cls}">${etype.label}</span>` : '-'}</td>
                <td><strong>${fmtMoney(p.amount)}</strong></td>
                <td><span class="tag ${p.mode==='monthly'?'tag-blue':'tag-green'}">${p.mode==='monthly'?'按月':'一次性'}</span></td>
                <td>${fmtDate(p.date)}</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>
    `;
  },

  /* ====================================================================
   *  视图: 学生管理
   * ================================================================== */
  viewStudents() {
    const list = this.getFilteredStudents();

    return `
      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon"></span>学生列表</div>
          <div style="display:flex;gap:8px">
            <button class="btn btn-secondary btn-sm" onclick="App.openRecycleBin()">🗑️ 回收站</button>
            <button class="btn btn-primary" onclick="App.openStudentForm()">➕ 新增学生</button>
          </div>
        </div>
        <div class="toolbar">
          <div class="search-box">
            <input type="text" placeholder="搜索姓名 / 电话 / 学校" value="${this.state.search}"
              oninput="App.state.search=this.value; App.renderStudentsList()">
          </div>
          <div style="margin-left:auto;font-size:12px;color:var(--text-light)">共 ${list.length} 名 · 点击表头筛选</div>
        </div>
        <div id="studentList">${this.renderStudentTable(list)}</div>
      </div>
    `;
  },

  renderStudentsList() {
    const el = $('#studentList');
    if (el) el.innerHTML = this.renderStudentTable(this.getFilteredStudents());
  },

  // 学生排序: 在托在前、非在托靠后, 按年级从低到高 (未知年级排最后), 同年级按姓名
  sortStudents(list) {
    const gi = g => { const i = GRADES.indexOf(g||''); return i === -1 ? 999 : i; };
    const ci = s => (s.careStatus === 'inactive') ? 1 : 0;
    return [...list].sort((a,b) => ci(a) - ci(b) || gi(a.grade) - gi(b.grade) || String(a.name||'').localeCompare(String(b.name||''), 'zh'));
  },

  getFilteredStudents() {
    let list = DB.get().students;
    if (this.state.search) {
      const kw = this.state.search.toLowerCase();
      list = list.filter(s =>
        s.name.toLowerCase().includes(kw) ||
        (s.phone||'').includes(kw) ||
        (s.school||'').includes(kw)
      );
    }
    if (this.state.filterType) list = list.filter(s => (s.enrollTypes||[]).includes(this.state.filterType));
    if (this.state.filterGrade) list = list.filter(s => s.grade === this.state.filterGrade);
    if (this.state.filterCare) list = list.filter(s => (s.careStatus === 'inactive' ? 'inactive' : 'active') === this.state.filterCare);
    return this.sortStudents(list);
  },

  renderStudentTable(list) {
    if (!list.length) return `<div class="empty-state"><div class="empty-state-icon">👥</div><div class="empty-state-text">暂无学生，点击"新增学生"添加</div></div>`;
    return `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>姓名</th>
              <th>类别
                <select class="th-filter" onchange="App.state.filterCare=this.value; App.render()">
                  <option value="">全部</option>
                  <option value="active" ${this.state.filterCare==='active'?'selected':''}>在托</option>
                  <option value="inactive" ${this.state.filterCare==='inactive'?'selected':''}>非在托</option>
                </select>
              </th>
              <th>年级
                <select class="th-filter" onchange="App.state.filterGrade=this.value; App.render()">
                  <option value="">全部</option>
                  ${GRADES.map(g=>`<option value="${g}" ${this.state.filterGrade===g?'selected':''}>${g}</option>`).join('')}
                </select>
              </th>
              <th>报名类型
                <select class="th-filter" onchange="App.state.filterType=this.value; App.render()">
                  <option value="">全部</option>
                  ${ENROLL_TYPES.map(t=>`<option value="${t.key}" ${this.state.filterType===t.key?'selected':''}>${t.label}</option>`).join('')}
                </select>
              </th>
              <th>任课教师</th>
              <th>剩余课时</th>
              <th>电话</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            ${list.map(s => {
              const bindings = s.teacherBindings || [];
              const d = DB.get();
              const teacherNames = bindings.map(b => {
                const t = d.teachers.find(x=>x.id===b.teacherId);
                return t ? t.name : '';
              }).filter(Boolean);
              return `<tr>
                <td><strong>${s.name}</strong></td>
                <td>${s.careStatus === 'inactive' ? '<span class="tag tag-gray">非在托</span>' : '<span class="tag tag-green">在托</span>'}</td>
                <td>${s.grade||'-'}</td>
                <td>${(s.enrollTypes||[]).map(t => {
                  const f = ENROLL_TYPES.find(x=>x.key===t);
                  return f ? `<span class="tag ${f.cls}">${f.label}</span>` : '';
                }).join('')}</td>
                <td>${teacherNames.length ? teacherNames.map(n=>`<span class="tag tag-blue">${n}</span>`).join(' ') : '-'}</td>
                <td>${(s.enrollTypes||[]).includes('private') ? (() => {
                  const ths = s.teacherHours || [];
                  if (ths.length) {
                    return ths.map(th => {
                      const t = DB.get().teachers.find(x=>x.id===th.teacherId);
                      return `<span class="hour-badge">${th.subject&&th.subject!=='小课'?th.subject+' · ':''}${t?t.name:'?'}: ${th.hours||0}</span>`;
                    }).join(' ');
                  }
                  return `<span class="hour-badge">${s.remainHours||0} 课时</span>`;
                })() : '—'}</td>
                <td>${s.phone||'-'}</td>
                <td class="action-cell">
                  <button class="btn btn-ghost btn-sm" onclick="App.openStudentDetail('${s.id}')">详情</button>
                  <button class="btn btn-ghost btn-sm" onclick="App.openStudentForm('${s.id}')">编辑</button>
                  <button class="btn btn-ghost btn-sm" style="color:var(--danger)" onclick="App.delStudent('${s.id}')">删除</button>
                </td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>
    `;
  },

  openStudentForm(id=null) {
    this.state.editingStudentId = id;
    const s = id ? DB.get().students.find(x=>x.id===id) : null;
    const data = s || {
      name:'', grade:'', phone:'', school:'', enrollTypes:[],
      careStatus: 'active',
      projectFees: {}, remainHours:0, notes:'', guardian:'', addr:'',
      teacherBindings: [],   // [{teacherId, subject, enrollType}]
      gradeTeachers: [],     // [{teacherId}] 晚辅导/寒暑期班按年级绑定的固定老师
    };
    const projectFees = data.projectFees || {};
    const bindings = data.teacherBindings || [];
    const teacherHours = data.teacherHours || [];
    const gradeTeachers = data.gradeTeachers || [];

    // 构建教师选项 (过滤离职教师)
    const d = DB.get();
    const teacherOpts = d.teachers.filter(t=>t.status!=='disabled').map(t => `<option value="${t.id}">${t.name} · ${t.subject||'未设科目'} (${t.dept||''})</option>`).join('');

    // 生成每个报名类型对应的费用输入区
    const feeInputs = ENROLL_TYPES.map(t => {
      const pf = projectFees[t.key] || {};
      return `
        <div class="form-group" style="padding:8px 12px;background:#f9fafb;border-radius:6px;margin-bottom:10px" data-fee-type="${t.key}">
          <div style="font-weight:600;font-size:13px;margin-bottom:6px">${t.label}</div>
          <div style="display:flex;gap:8px">
            <div style="flex:1">
              <label style="font-size:11px;color:var(--text-light)">月费</label>
              <input class="form-input" type="number" id="sf_fee_${t.key}_monthly" value="${pf.monthly||0}" placeholder="0">
            </div>
            <div style="flex:1">
              <label style="font-size:11px;color:var(--text-light)">一次性</label>
              <input class="form-input" type="number" id="sf_fee_${t.key}_onetime" value="${pf.oneTime||0}" placeholder="0">
            </div>
            <div style="flex:1">
              <label style="font-size:11px;color:var(--text-light)">单课时价</label>
              <input class="form-input" type="number" id="sf_fee_${t.key}_unitPrice" value="${pf.unitPrice||''}" placeholder="小课用">
            </div>
          </div>
        </div>
      `;
    }).join('');

    // 生成已绑定的教师行
    const bindingRows = bindings.length ? bindings.map((b, i) => {
      const bt = d.teachers.find(x=>x.id===b.teacherId);
      const btName = bt ? bt.name : '已删除';
      const btSubj = b.subject || (bt?bt.subject:'');
      const enrollLabel = ENROLL_TYPES.find(x=>x.key===b.enrollType)?.label || b.enrollType || '全部';
      return `
        <div class="binding-row" style="display:flex;align-items:center;gap:8px;padding:8px;background:white;border-radius:6px;margin-bottom:6px;border:1px solid var(--border)">
          <span style="flex:1;font-size:12px"><strong>${btName}</strong> · ${btSubj}</span>
          <span class="tag tag-${ENROLL_TYPES.find(x=>x.key===b.enrollType)?.cls?.split('-')[1]||'gray'}">${enrollLabel}</span>
          <button class="btn btn-ghost btn-sm" style="color:var(--danger)" onclick="this.closest('.binding-row').remove()">✕</button>
          <input type="hidden" class="binding-data" value="${b.teacherId}|||${btSubj}|||${b.enrollType||''}">
        </div>
      `;
    }).join('') : '<div style="font-size:12px;color:var(--text-light);padding:8px 0">暂未绑定教师</div>';

    // 小课科目表: 科目 / 单价 / 老师 / 课时 (每行独立设置)
    const privateSubjects = this.getPrivateSubjects(data);
    const teacherSelectOpts = (sel) => `<option value="">老师</option>` + d.teachers.map(t =>
      `<option value="${t.id}" ${sel===t.id?'selected':''}>${t.name}</option>`).join('');
    const esc = v => String(v||'').replace(/"/g,'&quot;');
    const subjectRowHtml = r => `
      <div class="th-row" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:8px;background:white;border-radius:6px;margin-bottom:6px;border:1px solid var(--border)">
        <input class="form-input th-subject" value="${esc(r.subject)}" placeholder="科目" style="width:82px;flex:1;min-width:70px">
        <input class="form-input th-price" type="number" value="${r.unitPrice}" min="0" placeholder="单价" style="width:72px" title="每课时单价(元)">
        <select class="form-select th-teacher" style="width:100px">${teacherSelectOpts(r.teacherId)}</select>
        <input class="form-input th-hours" type="number" value="${r.hours}" min="0" step="0.5" style="width:70px" title="分配课时">
        <button class="btn btn-ghost btn-sm" style="color:var(--danger)" onclick="this.closest('.th-row').remove()">✕</button>
      </div>`;
    const teacherHourRows = privateSubjects.length ? privateSubjects.map(subjectRowHtml).join('')
      : '<div style="font-size:12px;color:var(--text-light);padding:8px 0" id="thEmpty">暂未设置科目，请在下方添加</div>';

    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">${s?'编辑学生':'新增学生'}</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">姓名<span class="required">*</span></label>
            <input class="form-input" id="sf_name" value="${data.name}" placeholder="学生姓名">
          </div>
          <div class="form-group">
            <label class="form-label">年级</label>
            <select class="form-select" id="sf_grade">
              <option value="">请选择</option>
              ${GRADES.map(g=>`<option value="${g}" ${data.grade===g?'selected':''}>${g}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">类别<span class="hint">在托/非在托</span></label>
            <select class="form-select" id="sf_care">
              <option value="active" ${(data.careStatus||'active')==='active'?'selected':''}>在托</option>
              <option value="inactive" ${data.careStatus==='inactive'?'selected':''}>非在托</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">监护人</label>
            <input class="form-input" id="sf_guardian" value="${data.guardian||''}" placeholder="家长姓名">
          </div>
          <div class="form-group">
            <label class="form-label">联系电话</label>
            <input class="form-input" id="sf_phone" value="${data.phone||''}" placeholder="手机号">
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">学校</label>
            <input class="form-input" id="sf_school" value="${data.school||''}" placeholder="就读学校">
          </div>
          <div class="form-group">
            <label class="form-label">地址</label>
            <input class="form-input" id="sf_addr" value="${data.addr||''}" placeholder="家庭地址">
          </div>
        </div>

        <div class="form-group">
          <label class="form-label">报名类型<span class="required">*</span><span class="hint">可多选</span></label>
          <div class="multi-check" id="sf_types">
            ${ENROLL_TYPES.map(t => `
              <div class="multi-check-item ${(data.enrollTypes||[]).includes(t.key)?'checked':''}" data-key="${t.key}" onclick="App.toggleFeeSection(this)">${t.label}</div>
            `).join('')}
          </div>
        </div>

        <hr class="divider">
        <div style="font-weight:600;font-size:13px;margin-bottom:10px">📋 各项目费用设置</div>
        <div id="feeSections">${feeInputs}</div>

        <div id="sf_subject_section" style="display:${(data.enrollTypes||[]).includes('private')?'':'none'}">
          <hr class="divider">
          <div style="font-weight:600;font-size:13px;margin-bottom:10px">📚 小课科目设置 <span class="hint">每个科目可设不同单价和授课老师</span></div>
          <div style="font-size:11px;color:var(--text-light);margin-bottom:8px;display:flex;gap:12px;flex-wrap:wrap">
            <span>科目</span><span>单价(元/课时)</span><span>授课老师</span><span>课时</span>
          </div>
          <div id="thList">${teacherHourRows}</div>
          <button class="btn btn-secondary btn-sm" style="margin-top:6px" onclick="App.addPrivateSubjectRow()">+ 添加科目</button>
          <div id="thTotalInfo" style="margin-top:8px;padding:8px;background:var(--primary-light);border-radius:6px;font-size:12px"></div>
        </div>

        <hr class="divider">
        <div style="font-weight:600;font-size:13px;margin-bottom:10px">🧑‍🏫 绑定任课教师 <span class="hint">一个学生可绑定多位教师（小课消课用）</span></div>
        ${d.teachers.length ? `
          <div style="display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap">
            <select class="form-select" id="sf_bind_teacher" style="flex:1;min-width:140px">
              <option value="">选择教师</option>
              ${teacherOpts}
            </select>
            <select class="form-select" id="sf_bind_type" style="width:120px">
              <option value="">所属项目</option>
              ${ENROLL_TYPES.map(t=>`<option value="${t.key}">${t.label}</option>`).join('')}
            </select>
            <button class="btn btn-primary btn-sm" onclick="App.addBinding()">+ 绑定</button>
          </div>
        ` : '<div style="color:var(--text-light);font-size:12px;margin-bottom:10px">暂无教师，请先添加教师后再绑定</div>'}
        <div id="bindingList">${bindingRows}</div>

        <hr class="divider">
        <div style="font-weight:600;font-size:13px;margin-bottom:10px">📅 年级固定老师 <span class="hint">晚辅导/寒暑期班按年级绑定的老师（可多个），负责标记缺勤</span></div>
        ${d.teachers.length ? `
          <div style="display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap">
            <select class="form-select" id="sf_gt_teacher" style="flex:1;min-width:140px">
              <option value="">选择教师</option>
              ${teacherOpts}
            </select>
            <button class="btn btn-primary btn-sm" onclick="App.addGradeTeacher()">+ 绑定</button>
          </div>
        ` : '<div style="color:var(--text-light);font-size:12px;margin-bottom:10px">暂无教师</div>'}
        <div id="gtList">${gradeTeachers.length ? gradeTeachers.map(gt => {
          const t = d.teachers.find(x=>x.id===gt.teacherId);
          const tName = t ? t.name : '已删除';
          return `
            <div class="gt-row" style="display:flex;align-items:center;gap:8px;padding:8px;background:white;border-radius:6px;margin-bottom:6px;border:1px solid var(--border)">
              <span style="flex:1;font-size:12px"><strong>${tName}</strong>${t ? ' · '+(t.subject||'') : ''}</span>
              <button class="btn btn-ghost btn-sm" style="color:var(--danger)" onclick="this.closest('.gt-row').remove()">✕</button>
              <input type="hidden" class="gt-data" value="${gt.teacherId}">
            </div>
          `;
        }).join('') : '<div style="font-size:12px;color:var(--text-light);padding:8px 0" id="gtEmpty">暂未绑定年级老师</div>'}</div>

        <div class="form-group">
          <label class="form-label">备注</label>
          <textarea class="form-textarea" id="sf_notes">${data.notes||''}</textarea>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" data-close-modal>取消</button>
        <button class="btn btn-primary" onclick="App.saveStudent()">保存</button>
      </div>
    `);

    // 多选交互
    $$('#sf_types .multi-check-item').forEach(el => {
      el.onclick = () => {
        el.classList.toggle('checked');
        this.toggleFeeSection(el);
      };
    });

    // 初始化费用区域显示
    $$('#feeSections [data-fee-type]').forEach(el => {
      const key = el.dataset.feeType;
      const checked = $('#sf_types .multi-check-item[data-key="'+key+'"]')?.classList.contains('checked');
      el.style.display = checked ? '' : 'none';
    });

    // 初始化课时分配总计
    this.updateThTotal();
  },

  toggleFeeSection(el) {
    setTimeout(() => {
      const key = el.dataset.key;
      const feeSec = $(`#feeSections [data-fee-type="${key}"]`);
      if (feeSec) feeSec.style.display = el.classList.contains('checked') ? '' : 'none';
      const subjSec = $('#sf_subject_section');
      if (subjSec && key === 'private') subjSec.style.display = $(`#sf_types .multi-check-item[data-key="private"]`)?.classList.contains('checked') ? '' : 'none';
    }, 50);
  },

  addBinding() {
    const tid = $('#sf_bind_teacher')?.value;
    const etype = $('#sf_bind_type')?.value;
    if (!tid) { toast('请选择教师', 'warning'); return; }
    if (!etype) { toast('请选择所属项目', 'warning'); return; }
    const d = DB.get();
    const t = d.teachers.find(x=>x.id===tid);
    if (!t) return;
    const enrollLabel = ENROLL_TYPES.find(x=>x.key===etype)?.label || etype;
    const cls = ENROLL_TYPES.find(x=>x.key===etype)?.cls?.split('-')[1] || 'gray';
    const row = document.createElement('div');
    row.className = 'binding-row';
    row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:8px;background:white;border-radius:6px;margin-bottom:6px;border:1px solid var(--border)';
    row.innerHTML = `
      <span style="flex:1;font-size:12px"><strong>${t.name}</strong> · ${t.subject||'未设科目'}</span>
      <span class="tag tag-${cls}">${enrollLabel}</span>
      <button class="btn btn-ghost btn-sm" style="color:var(--danger)" onclick="this.closest('.binding-row').remove()">✕</button>
      <input type="hidden" class="binding-data" value="${tid}|||${t.subject||''}|||${etype}">
    `;
    const list = $('#bindingList');
    if (list) list.appendChild(row);
    toast('已绑定');
  },

  addPrivateSubjectRow() {
    const d = DB.get();
    const opts = `<option value="">老师</option>` + d.teachers.map(t =>
      `<option value="${t.id}">${t.name}</option>`).join('');
    const row = document.createElement('div');
    row.className = 'th-row';
    row.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:8px;background:white;border-radius:6px;margin-bottom:6px;border:1px solid var(--border)';
    row.innerHTML = `
      <input class="form-input th-subject" value="" placeholder="科目" style="width:82px;flex:1;min-width:70px">
      <input class="form-input th-price" type="number" value="100" min="0" placeholder="单价" style="width:72px" title="每课时单价(元)">
      <select class="form-select th-teacher" style="width:100px">${opts}</select>
      <input class="form-input th-hours" type="number" value="0" min="0" step="0.5" style="width:70px" title="分配课时">
      <button class="btn btn-ghost btn-sm" style="color:var(--danger)" onclick="this.closest('.th-row').remove()">✕</button>
    `;
    const list = $('#thList');
    if (list) {
      const empty = $('#thEmpty');
      if (empty) empty.remove();
      list.appendChild(row);
    }
    toast('已添加科目，请填写科目名、单价、老师和课时');
  },

  updateThTotal() {
    let total = 0;
    $$('#thList .th-hours').forEach(el => {
      total += Number(el.value)||0;
    });
    const el = $('#thTotalInfo');
    if (el) el.innerHTML = `📊 合计分配课时: <strong style="color:var(--primary)">${total}</strong> 课时`;
  },

  addGradeTeacher() {
    const tid = $('#sf_gt_teacher')?.value;
    if (!tid) { toast('请选择教师', 'warning'); return; }
    // 检查是否已存在
    const existing = $$('#gtList .gt-data').find(el => el.value === tid);
    if (existing) { toast('该教师已绑定', 'warning'); return; }
    const d = DB.get();
    const t = d.teachers.find(x=>x.id===tid);
    if (!t) return;
    const row = document.createElement('div');
    row.className = 'gt-row';
    row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:8px;background:white;border-radius:6px;margin-bottom:6px;border:1px solid var(--border)';
    row.innerHTML = `
      <span style="flex:1;font-size:12px"><strong>${t.name}</strong> · ${t.subject||'未设科目'}</span>
      <button class="btn btn-ghost btn-sm" style="color:var(--danger)" onclick="this.closest('.gt-row').remove()">✕</button>
      <input type="hidden" class="gt-data" value="${tid}">
    `;
    const list = $('#gtList');
    if (list) {
      const empty = $('#gtEmpty');
      if (empty) empty.remove();
      list.appendChild(row);
    }
    $('#sf_gt_teacher').value = '';
    toast('已绑定年级老师');
  },

  // 学生的小课科目表 (统一数据源): [{id, teacherId, subject, unitPrice, hours}]
  // 兼容旧数据: teacherHours 里没有 subject/unitPrice 的按"小课" + projectFees.private.unitPrice 处理
  getPrivateSubjects(s) {
    if (!s) return [];
    const pf = s.projectFees?.private || {};
    return (s.teacherHours || []).map((th, i) => ({
      id: th.id || `${th.teacherId}_${i}`,
      teacherId: th.teacherId,
      subject: th.subject || '小课',
      unitPrice: th.unitPrice != null ? th.unitPrice : (pf.unitPrice ?? 100),
      hours: th.hours || 0,
    }));
  },

  // 消课时定位应扣的科目行: 优先 教师+科目 精确匹配, 再退回旧数据
  findSubjectRow(s, teacherId, subjectName) {
    const rows = s.teacherHours || [];
    if (subjectName) {
      const exact = rows.find(x => x.teacherId === teacherId && (x.subject || '小课') === subjectName);
      if (exact) return exact;
    }
    return rows.find(x => x.teacherId === teacherId && !x.subject)
        || rows.find(x => x.teacherId === teacherId)
        || null;
  },

  // 获取学生某老师的剩余课时 (该老师名下所有小课科目合计)
  getTeacherHours(student, teacherId) {
    if (!student || !teacherId) return 0;
    const ths = (student.teacherHours || []).filter(th => th.teacherId === teacherId);
    if (ths.length) return ths.reduce((sum, th) => sum + (th.hours || 0), 0);
    // 兼容旧数据: 没有 teacherHours 时用 remainHours
    return student.remainHours || 0;
  },

  saveStudent() {
    const name = $('#sf_name').value.trim();
    if (!name) { toast('请填写姓名', 'error'); return; }
    const enrollTypes = $$('#sf_types .multi-check-item.checked').map(x=>x.dataset.key);
    if (!enrollTypes.length) { toast('请至少选择一种报名类型', 'error'); return; }

    // 收集各项目费用
    const projectFees = {};
    ENROLL_TYPES.forEach(t => {
      const m = Number($('#sf_fee_'+t.key+'_monthly')?.value)||0;
      const o = Number($('#sf_fee_'+t.key+'_onetime')?.value)||0;
      const u = Number($('#sf_fee_'+t.key+'_unitPrice')?.value)||0;
      if (m || o || u) projectFees[t.key] = { monthly: m, oneTime: o, unitPrice: u };
    });

    // 收集教师绑定
    const bindings = [];
    $$('#bindingList .binding-data').forEach(el => {
      const parts = el.value.split('|||');
      if (parts[0]) bindings.push({ teacherId: parts[0], subject: parts[1], enrollType: parts[2] });
    });

    // 收集小课科目表: 科目 / 单价 / 老师 / 课时
    const teacherHours = [];
    let totalHours = 0;
    $$('#thList .th-row').forEach(row => {
      const subject = row.querySelector('.th-subject')?.value.trim() || '小课';
      const unitPrice = Math.max(0, Number(row.querySelector('.th-price')?.value)||0);
      const tid = row.querySelector('.th-teacher')?.value || '';
      const hrs = Math.max(0, Number(row.querySelector('.th-hours')?.value)||0);
      if (hrs > 0) {
        teacherHours.push({ id: uid(), teacherId: tid, subject, unitPrice, hours: hrs });
        totalHours += hrs;
      }
    });

    // 收集年级固定老师
    const gradeTeachers = [];
    $$('#gtList .gt-data').forEach(el => {
      if (el.value) gradeTeachers.push({ teacherId: el.value });
    });

    const obj = {
      name,
      grade: $('#sf_grade').value,
      careStatus: $('#sf_care').value === 'inactive' ? 'inactive' : 'active',
      guardian: $('#sf_guardian').value.trim(),
      phone: $('#sf_phone').value.trim(),
      school: $('#sf_school').value.trim(),
      addr: $('#sf_addr').value.trim(),
      enrollTypes,
      projectFees,
      teacherBindings: bindings,
      teacherHours,
      gradeTeachers,
      remainHours: totalHours,
      notes: $('#sf_notes').value.trim(),
    };

    const d = DB.get();
    const id = this.state.editingStudentId;
    if (id) {
      const idx = d.students.findIndex(x=>x.id===id);
      if (idx>-1) {
        // 编辑时: 如果没有 teacherHours, 保留旧的 remainHours
        if (!teacherHours.length && d.students[idx].remainHours) {
          obj.remainHours = d.students[idx].remainHours;
        }
        d.students[idx] = {...d.students[idx], ...obj};
      }
    } else {
      obj.id = uid();
      obj.createdAt = new Date().toISOString();
      obj.totalHours = obj.remainHours;
      d.students.push(obj);
    }
    this.addLog('保存学生: ' + obj.name);
    DB.persist();
    this.closeModal();
    toast('保存成功');
    this.render();
  },

  delStudent(id) {
    if (!confirm('确认删除该学生？档案会移入回收站，可随时恢复。')) return;
    const d = DB.get();
    const s = d.students.find(x=>x.id===id);
    // 删除前快照进回收站 (保留完整档案, 可恢复)
    if (s) {
      d.recycleBin = d.recycleBin || [];
      d.recycleBin.unshift({...JSON.parse(JSON.stringify(s)), _deletedAt: new Date().toISOString(), _type: 'student'});
      if (d.recycleBin.length > 50) d.recycleBin.length = 50;
    }
    this.addLog('删除学生(移入回收站): ' + (s?.name || ''));
    d.students = d.students.filter(x=>x.id!==id);
    DB.persist();
    toast('已移入回收站');
    this.render();
  },

  /* ---- 回收站 ---- */
  openRecycleBin() {
    const d = DB.get();
    const items = d.recycleBin || [];
    const rows = items.map((it, idx) => {
      const isStu = it._type === 'student';
      return `<tr>
        <td>${isStu?'<span class="tag tag-blue">学生</span>':'<span class="tag tag-green">教师</span>'}</td>
        <td><strong>${it.name||'-'}</strong></td>
        <td style="font-size:12px;color:var(--text-light)">${it._deletedAt?new Date(it._deletedAt).toLocaleString('zh-CN'):'-'}</td>
        <td>
          <button class="btn btn-ghost btn-sm" style="color:var(--success)" onclick="App.restoreRecycleItem(${idx})">♻️ 恢复</button>
          <button class="btn btn-ghost btn-sm" style="color:var(--danger)" onclick="App.purgeRecycleItem(${idx})">彻底删除</button>
        </td>
      </tr>`;
    }).join('');
    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">🗑️ 回收站 (${items.length})</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="form-hint" style="margin-bottom:10px">删除的学生/教师会在这里保留 (最多50条, 超出自动淘汰最旧)。恢复后档案原样还原。</div>
        <div class="table-wrap"><table>
          <thead><tr><th>类型</th><th>姓名</th><th>删除时间</th><th>操作</th></tr></thead>
          <tbody>${rows || `<tr><td colspan="4" class="table-empty">回收站是空的</td></tr>`}</tbody>
        </table></div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" data-close-modal>关闭</button>
      </div>
    `);
  },

  restoreRecycleItem(idx) {
    const d = DB.get();
    const it = (d.recycleBin||[])[idx];
    if (!it) return;
    const isStu = it._type === 'student';
    const arr = isStu ? d.students : d.teachers;
    // id 冲突时分配新 id
    let item = {...it};
    delete item._deletedAt; delete item._type;
    if (arr.some(x => x.id === item.id)) item.id = uid();
    arr.push(item);
    d.recycleBin.splice(idx, 1);
    this.addLog(`从回收站恢复${isStu?'学生':'教师'}: ${item.name}`);
    DB.persist();
    this.closeModal();
    toast(`已恢复 ${item.name}`);
    this.render();
  },

  purgeRecycleItem(idx) {
    const d = DB.get();
    const it = (d.recycleBin||[])[idx];
    if (!it) return;
    if (!confirm(`彻底删除 ${it.name}？此操作不可恢复！`)) return;
    d.recycleBin.splice(idx, 1);
    this.addLog(`彻底删除回收站项目: ${it.name}`);
    DB.persist();
    this.render();
    this.openRecycleBin();  // 刷新弹窗
  },

  openStudentDetail(id) {
    const s = DB.get().students.find(x=>x.id===id);
    if (!s) return;
    const d = DB.get();
    const pays = d.payments.filter(p=>p.studentId===id);
    const logs = d.hourLogs.filter(l=>l.studentId===id);
    const bindings = s.teacherBindings || [];
    const pf = s.projectFees || {};

    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">学生档案 · ${s.name}</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="info-list">
          <div class="info-item"><span class="info-label">姓名</span><span class="info-value">${s.name}</span></div>
          <div class="info-item"><span class="info-label">年级</span><span class="info-value">${s.grade||'-'}</span></div>
          <div class="info-item"><span class="info-label">监护人</span><span class="info-value">${s.guardian||'-'}</span></div>
          <div class="info-item"><span class="info-label">电话</span><span class="info-value">${s.phone||'-'}</span></div>
          <div class="info-item"><span class="info-label">学校</span><span class="info-value">${s.school||'-'}</span></div>
          <div class="info-item"><span class="info-label">地址</span><span class="info-value">${s.addr||'-'}</span></div>
          <div class="info-item"><span class="info-label">报名类型</span><span class="info-value">${(s.enrollTypes||[]).map(t=>`<span class="tag ${ENROLL_TYPES.find(x=>x.key===t)?.cls}">${ENROLL_TYPES.find(x=>x.key===t)?.label}</span>`).join('')}</span></div>
          ${ (s.enrollTypes||[]).includes('private') ? `
            <div class="info-item"><span class="info-label">总课时</span><span class="info-value">${s.totalHours||0}</span></div>
            <div class="info-item"><span class="info-label">剩余课时</span><span class="info-value"><span class="hour-badge">${s.remainHours||0}</span></span></div>
            ${(s.teacherHours||[]).length ? `
              <div class="info-item" style="flex-direction:column;align-items:flex-start">
                <span class="info-label">按老师分配</span>
                <span class="info-value" style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px">
                  ${s.teacherHours.map(th => {
                    const t = d.teachers.find(x=>x.id===th.teacherId);
                    return `<span class="tag tag-purple">${t?t.name:'已删除'}: ${th.hours||0}</span>`;
                  }).join('')}
                </span>
              </div>
            ` : ''}
          ` : ''}
          ${(s.gradeTeachers||[]).length ? `
            <div class="info-item" style="flex-direction:column;align-items:flex-start">
              <span class="info-label">年级固定老师</span>
              <span class="info-value" style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px">
                ${s.gradeTeachers.map(gt => {
                  const t = d.teachers.find(x=>x.id===gt.teacherId);
                  return `<span class="tag tag-cyan">${t?t.name:'已删除'}</span>`;
                }).join('')}
              </span>
            </div>
          ` : ''}
        </div>

        <hr class="divider">
        <div style="font-weight:600;margin-bottom:10px">💰 各项目费用</div>
        <div class="table-wrap"><table>
          <thead><tr><th>项目</th><th>月费</th><th>一次性</th><th>课时单价</th></tr></thead>
          <tbody>
            ${ENROLL_TYPES.map(t => {
              const f = pf[t.key] || {};
              return `<tr>
                <td><span class="tag ${t.cls}">${t.label}</span></td>
                <td>${f.monthly ? fmtMoney(f.monthly) : '-'}</td>
                <td>${f.oneTime ? fmtMoney(f.oneTime) : '-'}</td>
                <td>${f.unitPrice ? fmtMoney(f.unitPrice) : '-'}</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table></div>

        <hr class="divider">
        <div style="font-weight:600;margin-bottom:10px">🧑‍🏫 任课教师 (${bindings.length})</div>
        ${bindings.length ? `
          <div class="table-wrap"><table>
            <thead><tr><th>教师</th><th>科目</th><th>部门</th><th>负责项目</th></tr></thead>
            <tbody>
              ${bindings.map(b => {
                const t = d.teachers.find(x=>x.id===b.teacherId);
                const label = ENROLL_TYPES.find(x=>x.key===b.enrollType)?.label || b.enrollType || '-';
                const cls = ENROLL_TYPES.find(x=>x.key===b.enrollType)?.cls || 'tag-gray';
                return `<tr>
                  <td>${t?t.name:'已删除'}</td>
                  <td>${b.subject||(t?t.subject:'-')}</td>
                  <td>${t?t.dept:'-'}</td>
                  <td><span class="tag ${cls}">${label}</span></td>
                </tr>`;
              }).join('')}
            </tbody>
          </table></div>
        ` : '<div style="color:var(--text-light);font-size:12px">未绑定教师</div>'}

        ${pays.length ? `
          <hr class="divider">
          <div style="font-weight:600;margin-bottom:10px">缴费记录 (${pays.length})</div>
          <div class="table-wrap"><table>
            <thead><tr><th>日期</th><th>项目</th><th>金额</th><th>方式</th><th>备注</th></tr></thead>
            <tbody>
              ${pays.map(p=>{
                const etype = ENROLL_TYPES.find(x=>x.key===p.enrollType);
                return `<tr>
                  <td>${fmtDate(p.date)}</td>
                  <td>${etype ? `<span class="tag ${etype.cls}">${etype.label}</span>` : '-'}</td>
                  <td><strong>${fmtMoney(p.amount)}</strong></td>
                  <td><span class="tag ${p.mode==='monthly'?'tag-blue':'tag-green'}">${PAY_MODES.find(m=>m.key===p.mode)?.label||'-'}</span></td>
                  <td>${p.note||'-'}</td>
                </tr>`;
              }).join('')}
            </tbody>
          </table></div>
        ` : ''}

        ${logs.length ? `
          <hr class="divider">
          <div style="font-weight:600;margin-bottom:10px">课时消耗 (${logs.length})</div>
          <div class="table-wrap"><table>
            <thead><tr><th>日期</th><th>消耗</th><th>教师</th><th>剩余</th></tr></thead>
            <tbody>
              ${logs.map(l=>{
                const t = d.teachers.find(x=>x.id===l.teacherId);
                return `<tr>
                  <td>${fmtDate(l.date)}</td>
                  <td><strong style="color:var(--danger)">-${l.hours}</strong></td>
                  <td>${t?t.name:'-'}</td>
                  <td>${l.remainAfter}</td>
                </tr>`;
              }).join('')}
            </tbody>
          </table></div>
        ` : ''}
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" data-close-modal>关闭</button>
        <button class="btn btn-primary" onclick="App.closeModal(); App.openStudentForm('${id}')">编辑</button>
      </div>
    `);
  },

  /* ====================================================================
   *  视图: 教师管理
   * ================================================================== */
  viewTeachers() {
    const d = DB.get();
    let list = d.teachers;
    if (this.state.filterDept) list = list.filter(t=>t.dept===this.state.filterDept);
    if (this.state.filterJobType) list = list.filter(t => (t.jobType||'full')===this.state.filterJobType);
    if (this.state.filterStatus) list = list.filter(t => (t.status==='disabled'?'disabled':'active')===this.state.filterStatus);
    // 搜索 + 排序: 在职在前、全职前置、初中部前置, 已离职排最后
    list = list.filter(t => !this.state.search || t.name.includes(this.state.search) || (t.subject||'').includes(this.state.search));
    const rank = (t) => {
      const disabled = t.status === 'disabled' ? 1 : 0;
      const full = (t.jobType||'full') === 'full' ? 0 : 1;
      const dept = t.dept === '初中部' ? 0 : 1;
      return disabled * 100 + full * 10 + dept;
    };
    list = [...list].sort((a,b) => rank(a) - rank(b));
    const disabledCount = d.teachers.filter(t=>t.status==='disabled').length;

    return `
      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon"></span>教师列表</div>
          <div style="display:flex;gap:8px">
            <button class="btn btn-secondary btn-sm" onclick="App.openRecycleBin()">🗑️ 回收站</button>
            <button class="btn btn-primary" onclick="App.openTeacherForm()">➕ 新增教师</button>
          </div>
        </div>
        <div class="toolbar">
          <div class="search-box">
            <input type="text" placeholder="搜索姓名 / 科目" value="${this.state.search||''}"
              oninput="App.state.search=this.value">
          </div>
          <div style="margin-left:auto;font-size:12px;color:var(--text-light)">在职 ${list.length - list.filter(t=>t.status==='disabled').length} 名${disabledCount?` · 已离职 ${disabledCount} 名`:''} · 点击表头筛选</div>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr>
              <th>姓名</th>
              <th>部门
                <select class="th-filter" onchange="App.state.filterDept=this.value; App.render()">
                  <option value="">全部</option>
                  ${DEPTS.map(dp=>`<option value="${dp}" ${this.state.filterDept===dp?'selected':''}>${dp}</option>`).join('')}
                </select>
              </th>
              <th>类型
                <select class="th-filter" onchange="App.state.filterJobType=this.value; App.render()">
                  <option value="">全部</option>
                  <option value="full" ${this.state.filterJobType==='full'?'selected':''}>全职</option>
                  <option value="hourly" ${this.state.filterJobType==='hourly'?'selected':''}>时薪</option>
                  <option value="part" ${this.state.filterJobType==='part'?'selected':''}>兼职</option>
                </select>
              </th>
              <th>职级</th>
              <th>科目</th>
              <th>分成比例</th>
              <th>本月工资</th>
              <th>状态
                <select class="th-filter" onchange="App.state.filterStatus=this.value; App.render()">
                  <option value="">全部</option>
                  <option value="active" ${this.state.filterStatus==='active'?'selected':''}>在职</option>
                  <option value="disabled" ${this.state.filterStatus==='disabled'?'selected':''}>已离职</option>
                </select>
              </th>
              <th>操作</th>
            </tr></thead>
            <tbody>
              ${list.length ? list.map(t => {
                const sal = this.calcTeacherSalary(t, this.state.currentMonth);
                const isDisabled = t.status === 'disabled';
                return `                <tr ${isDisabled?'style="opacity:0.55"':''}>
                  <td><strong>${t.name}</strong>${t.isAdmin?'<span class="tag tag-orange">管理岗</span>':''}</td>
                  <td>${t.dept||'-'}</td>
                  <td>${(t.jobType||'full')==='full'?'<span class="tag tag-green">全职</span>':(t.jobType==='hourly'?'<span class="tag tag-cyan">时薪</span>':'<span class="tag tag-gray">兼职</span>')}</td>
                  <td>${t.level||'-'}</td>
                  <td>${t.subject||'-'}</td>
                  <td>${t.shareRate||DB.get().settings.defaultShareRate}%</td>
                  <td>${sal.inactive ? `<span style="color:var(--text-light)">— ${sal.inactiveLabel}</span>` : `<strong style="color:var(--primary)">${fmtMoney(sal.total)}</strong>`}</td>
                  <td>${isDisabled?'<span class="tag tag-gray">已离职</span>':'<span class="tag tag-green">在职</span>'}</td>
                  <td class="action-cell">
                    <button class="btn btn-ghost btn-sm" onclick="App.openTeacherDetail('${t.id}')">详情</button>
                    <button class="btn btn-ghost btn-sm" onclick="App.openTeacherForm('${t.id}')">编辑</button>
                    ${isDisabled
                      ? `<button class="btn btn-ghost btn-sm" style="color:var(--success)" onclick="App.openTeacherEnable('${t.id}')" title="从启用月起核算工资">✅ 启用</button>`
                      : `<button class="btn btn-ghost btn-sm" style="color:#34a853" onclick="App.openShareManager('${t.id}')" title="消课分享链接">🔗 分享</button>
                         <button class="btn btn-ghost btn-sm" style="color:#d97706" onclick="App.openTeacherDisable('${t.id}')" title="离职停薪">🚫 禁用</button>`}
                    <button class="btn btn-ghost btn-sm" style="color:var(--danger)" onclick="App.delTeacher('${t.id}')">删除</button>
                  </td>
                </tr>`;
              }).join('') : `<tr><td colspan="9" class="table-empty">暂无教师</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>
    `;
  },

  openTeacherForm(id=null) {
    this.state.editingTeacherId = id;
    const t = id ? DB.get().teachers.find(x=>x.id===id) : null;
    const data = t || {
      name:'', dept:'小学部', level:'初级教师', subject:'', phone:'',
      baseSalary: 0, perfBase: 0, shareRate: DB.get().settings.defaultShareRate,
      socialInsurance: 0, socialType: 'none', isAdmin: false, jobType: 'full', notes:'',
      effectiveMonth: thisMonth(),  // 工资参数生效月份
    };

    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">${t?'编辑教师':'新增教师'}</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">姓名<span class="required">*</span></label>
            <input class="form-input" id="tf_name" value="${data.name}">
          </div>
          <div class="form-group">
            <label class="form-label">部门</label>
            <select class="form-select" id="tf_dept">
              ${DEPTS.map(d=>`<option value="${d}" ${data.dept===d?'selected':''}>${d}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">职级</label>
            <select class="form-select" id="tf_level">
              ${TEACHER_LEVELS.map(l=>`<option value="${l}" ${data.level===l?'selected':''}>${l}</option>`).join('')}
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">科目</label>
            <input class="form-input" id="tf_subject" value="${data.subject||''}" placeholder="如: 数学">
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">教师类型</label>
            <div class="radio-group" id="tf_jobtype">
              <div class="radio-item ${(data.jobType||'full')==='full'?'checked':''}" data-key="full">全职（享全勤奖）</div>
              <div class="radio-item ${data.jobType==='part'?'checked':''}" data-key="part">兼职（无全勤奖）</div>
              <div class="radio-item ${data.jobType==='hourly'?'checked':''}" data-key="hourly">时薪制（按工时算）</div>
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">联系电话</label>
            <input class="form-input" id="tf_phone" value="${data.phone||''}">
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label" id="tf_base_label">基本工资 (元)<span class="hint">自定义</span></label>
            <input class="form-input" type="number" id="tf_base" value="${data.baseSalary||0}">
          </div>
          <div class="form-group">
            <label class="form-label" id="tf_perfbase_label">绩效基数 (元)<span class="hint">自定义</span></label>
            <input class="form-input" type="number" id="tf_perfbase" value="${data.perfBase||0}">
          </div>
        </div>
        <div class="form-row" id="tf_hourly_row" style="display:${data.jobType==='hourly'?'':'none'}">
          <div class="form-group">
            <label class="form-label">时薪 (元/小时)<span class="hint">时薪制专用</span></label>
            <input class="form-input" type="number" id="tf_hourly_rate" value="${data.hourlyRate||0}" placeholder="如 50">
          </div>
          <div class="form-group">
            <label class="form-label">每日标准工时<span class="hint">小时</span></label>
            <input class="form-input" type="number" id="tf_daily_hours" value="${data.dailyHours||8}" placeholder="如 8">
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">小课分成比例 (%)<span class="hint">教师拿的比例</span></label>
          <input class="form-input" type="number" id="tf_share" value="${data.shareRate||DB.get().settings.defaultShareRate}" min="0" max="100">
        </div>
        <div class="form-group">
          <label class="form-label">社保</label>
          <select class="form-select" id="tf_social_type" onchange="App.toggleTeacherSocialType()">
            <option value="none" ${(!t || !t.socialType || t.socialType==='none')?'selected':''}>不缴纳（发社保补贴）</option>
            <option value="pay" ${t && t.socialType==='pay'?'selected':''}>缴纳（扣个人部分）</option>
          </select>
          <div style="margin-top:8px">
            <label class="form-label" id="tf_social_label">${t && t.socialType==='pay'?'社保扣除金额 (元)':'社保补贴金额 (元)'}</label>
            <input class="form-input" type="number" id="tf_social" value="${data.socialInsurance||0}">
          </div>
          <div style="margin-top:8px">
            <label class="form-label">社保生效月份</label>
            <div style="margin-bottom:6px">
              <label style="font-size:13px;display:flex;align-items:center;gap:4px;cursor:pointer">
                <input type="checkbox" id="tf_social_follow" ${(!t || !t.socialEffectiveMonth || t.socialEffectiveMonth===thisMonth())?'checked':''} onchange="const el=$('#tf_social_eff_row'); if(el) el.style.display=this.checked?'none':''">
                跟随工资参数生效月
              </label>
            </div>
            <div id="tf_social_eff_row" style="display:${(!t || !t.socialEffectiveMonth || t.socialEffectiveMonth===thisMonth())?'none':''}">
              <input class="form-input" type="month" id="tf_social_eff" value="${data.socialEffectiveMonth||t?.socialEffectiveMonth||thisMonth()}">
              <div class="form-hint">⚠️ 仅对当月及之后生效，之前月份的社保设置不受影响。</div>
            </div>
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">工资参数生效时间 <span class="hint">本次修改从哪个月开始生效</span></label>
          <div class="radio-group" id="tf_eff_radio" onchange="const el=$('#tf_eff_custom_row'); if(el) el.style.display=($$('#tf_eff_radio .radio-item.checked')[0]?.dataset.key==='custom')?'':'none'">
            <div class="radio-item checked" data-key="this">📅 本月起</div>
            <div class="radio-item" data-key="next">📆 下月起</div>
            <div class="radio-item" data-key="custom">🗓️ 自定义</div>
          </div>
          <div id="tf_eff_custom_row" style="display:none;margin-top:8px">
            <input class="form-input" type="month" id="tf_eff_month" value="${data.effectiveMonth||t?.effectiveMonth||thisMonth()}">
          </div>
          <div class="form-hint">⚠️ 修改基本工资、绩效、分成等，仅对生效月份及以后生效，之前月份按历史参数计算，不受影响。</div>
        </div>
        <div class="form-group">
          <label class="form-label">备注</label>
          <textarea class="form-textarea" id="tf_notes">${data.notes||''}</textarea>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" data-close-modal>取消</button>
        <button class="btn btn-primary" onclick="App.saveTeacher()">保存</button>
      </div>
    `);

    $$('#tf_isadmin .radio-item').forEach(el => {
      el.onclick = () => {
        $$('#tf_isadmin .radio-item').forEach(x=>x.classList.remove('checked'));
        el.classList.add('checked');
      };
    });
    $$('#tf_eff_radio .radio-item').forEach(el => {
      el.onclick = () => {
        $$('#tf_eff_radio .radio-item').forEach(x=>x.classList.remove('checked'));
        el.classList.add('checked');
        const customRow = $('#tf_eff_custom_row');
        if (customRow) customRow.style.display = el.dataset.key === 'custom' ? '' : 'none';
      };
    });
    // 默认选中: 编辑已有教师且其生效月晚于本月 → 自定义(保留原值); 否则 → 下月起
    {
      const effM = data.effectiveMonth || t?.effectiveMonth || '';
      const items = $$('#tf_eff_radio .radio-item');
      const pick = (t && effM && effM > thisMonth()) ? 'custom' : 'next';
      items.forEach(x=>x.classList.remove('checked'));
      const target = items.find(el => el.dataset.key === pick);
      if (target) target.classList.add('checked');
      const customRow = $('#tf_eff_custom_row');
      if (customRow) customRow.style.display = pick === 'custom' ? '' : 'none';
    }
    $$('#tf_jobtype .radio-item').forEach(el => {
      el.onclick = () => {
        $$('#tf_jobtype .radio-item').forEach(x=>x.classList.remove('checked'));
        el.classList.add('checked');
        App.onJobTypeChange();
      };
    });
  },

  onJobTypeChange() {
    const jobType = $$('#tf_jobtype .radio-item.checked')[0]?.dataset.key || 'full';
    const hourlyRow = $('#tf_hourly_row');
    const baseLabel = $('#tf_base_label');
    const perfBaseLabel = $('#tf_perfbase_label');
    if (hourlyRow) hourlyRow.style.display = jobType === 'hourly' ? '' : 'none';
    if (jobType === 'hourly') {
      if (baseLabel) baseLabel.innerHTML = '基本工资<span class="hint">时薪制此项无效</span>';
      if (perfBaseLabel) perfBaseLabel.innerHTML = '绩效基数<span class="hint">时薪制此项无效</span>';
    } else {
      if (baseLabel) baseLabel.innerHTML = '基本工资 (元)<span class="hint">自定义</span>';
      if (perfBaseLabel) perfBaseLabel.innerHTML = '绩效基数 (元)<span class="hint">自定义</span>';
    }
  },

  saveTeacher() {
    const name = $('#tf_name').value.trim();
    if (!name) { toast('请填写姓名', 'error'); return; }
    // 工资参数生效月: radio 本月/下月/自定义
    const effKey = $$('#tf_eff_radio .radio-item.checked')[0]?.dataset.key || 'this';
    const ym = thisMonth();
    const nextMonth = (() => { const [yy,mm] = ym.split('-').map(Number); const dt = new Date(yy, mm, 1); return `${dt.getFullYear()}-${String(dt.getMonth()+1).padStart(2,'0')}`; })();
    let effMonth = ym;
    if (effKey === 'next') effMonth = nextMonth;
    else if (effKey === 'custom') effMonth = $('#tf_eff_month')?.value || ym;
    // 社保: 默认跟随工资参数生效月, 勾选后可单独设置
    const socialFollow = $('#tf_social_follow')?.checked;
    const socialEff = socialFollow ? effMonth : ($('#tf_social_eff')?.value || effMonth);
    const obj = {
      name,
      dept: $('#tf_dept').value,
      level: $('#tf_level').value,
      subject: $('#tf_subject').value.trim(),
      phone: $('#tf_phone').value.trim(),
      jobType: $$('#tf_jobtype .radio-item.checked')[0]?.dataset.key || 'full',
      baseSalary: Number($('#tf_base').value)||0,
      perfBase: Number($('#tf_perfbase').value)||0,
      hourlyRate: Number($('#tf_hourly_rate')?.value)||0,
      dailyHours: Number($('#tf_daily_hours')?.value)||8,
      shareRate: Number($('#tf_share').value)||0,
      socialType: $('#tf_social_type').value,
      socialInsurance: Number($('#tf_social').value)||0,
      socialEffectiveMonth: socialEff,
      effectiveMonth: effMonth,
      isAdmin: $$('#tf_isadmin .radio-item.checked')[0]?.dataset.key === '1',
      notes: $('#tf_notes').value.trim(),
    };
    const d = DB.get();
    const id = this.state.editingTeacherId;
    if (id) {
      const idx = d.teachers.findIndex(x=>x.id===id);
      if (idx>-1) {
        // 保存前先把旧值快照进 salaryRecords, 否则旧值会被覆盖丢失,
        // 导致生效月之前的月份工资计算回退找不到历史值
        this.snapshotOldParams(d.teachers[idx], obj);
        d.teachers[idx] = {...d.teachers[idx], ...obj};
      }
    } else {
      obj.id = uid();
      obj.createdAt = new Date().toISOString();
      d.teachers.push(obj);
    }
    this.addLog('保存教师: ' + name);
    DB.persist();
    this.closeModal();
    toast('保存成功');
    this.render();
  },

  // 教师参数变更时, 把旧值快照写入 salaryRecords[旧生效月]
  // 这样生效月之前的历史月份可通过"向前查找"取到变更前的参数
  snapshotOldParams(old, obj) {
    const settings = DB.get().settings;
    const defaults = { baseSalary:0, perfBase:0, shareRate:settings.defaultShareRate, hourlyRate:0, dailyHours:8, isAdmin:false, jobType:'full' };
    const norm = (k, v) => v ?? defaults[k];
    const keys = ['baseSalary','perfBase','shareRate','hourlyRate','dailyHours','isAdmin','jobType'];
    old.salaryRecords = old.salaryRecords || {};
    // 工资参数有变化 → 旧值快照到旧生效月
    const changed = keys.some(k => norm(k, old[k]) !== norm(k, obj[k]));
    if (changed) {
      const m = old.effectiveMonth || '2000-01';
      const rec = old.salaryRecords[m] = old.salaryRecords[m] || {};
      keys.forEach(k => { if (!(k in rec)) rec[k] = norm(k, old[k]); });
    }
    // 社保有独立生效月, 单独快照
    const socChanged = (old.socialType||'none') !== (obj.socialType||'none')
      || (old.socialInsurance||0) !== (obj.socialInsurance||0);
    if (socChanged) {
      const m = old.socialEffectiveMonth || '2000-01';
      const rec = old.salaryRecords[m] = old.salaryRecords[m] || {};
      if (!('socialType' in rec)) {
        rec.socialType = old.socialType || 'none';
        rec.socialInsurance = old.socialInsurance || 0;
      }
    }
  },

  delTeacher(id) {
    if (!confirm('确认删除该教师？档案会移入回收站，可随时恢复。')) return;
    const d = DB.get();
    const t = d.teachers.find(x=>x.id===id);
    if (t) {
      d.recycleBin = d.recycleBin || [];
      d.recycleBin.unshift({...JSON.parse(JSON.stringify(t)), _deletedAt: new Date().toISOString(), _type: 'teacher'});
      if (d.recycleBin.length > 50) d.recycleBin.length = 50;
    }
    this.addLog('删除教师(移入回收站): ' + (t?.name || ''));
    d.teachers = d.teachers.filter(x=>x.id!==id);
    DB.persist();
    toast('已移入回收站');
    this.render();
  },

  /* ---- 教师禁用(离职) / 启用(复职) ---- */
  openTeacherDisable(id) {
    const t = DB.get().teachers.find(x=>x.id===id);
    if (!t) return;
    const m = this.state.currentMonth;
    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">禁用教师 · ${t.name}</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="highlight-box" style="background:#fef2f2;border-color:#fecaca;color:#b91c1c">
          🚫 设置后，该教师从离职月份起<strong>不再核算工资</strong>，也不出现在消课、考勤名单中。历史月份工资不受影响。
        </div>
        <div class="form-group">
          <label class="form-label">离职月份 <span class="hint">该月起不再核算工资</span></label>
          <input class="form-input" type="month" id="td_disable_month" value="${m}">
          <div class="form-hint">如离职当月仍需结算工资，请选择下一个月</div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" data-close-modal>取消</button>
        <button class="btn btn-primary" style="background:var(--danger)" onclick="App.saveTeacherDisable('${t.id}')">确认禁用</button>
      </div>
    `);
  },

  saveTeacherDisable(id) {
    const t = DB.get().teachers.find(x=>x.id===id);
    if (!t) return;
    t.status = 'disabled';
    t.disabledFrom = $('#td_disable_month').value || thisMonth();
    this.addLog('禁用教师: ' + t.name);
    DB.persist();
    this.closeModal();
    toast(`${t.name} 已禁用，${t.disabledFrom} 起不再核算工资`);
    this.render();
  },

  openTeacherEnable(id) {
    const t = DB.get().teachers.find(x=>x.id===id);
    if (!t) return;
    const m = this.state.currentMonth;
    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">启用教师 · ${t.name}</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="highlight-box">
          ✅ 设置后，该教师从启用月份起<strong>恢复核算工资</strong>，启用之前的月份不计工资。
        </div>
        <div class="form-group">
          <label class="form-label">启用月份 <span class="hint">该月起开始核算工资，之前不计</span></label>
          <input class="form-input" type="month" id="td_enable_month" value="${m}">
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" data-close-modal>取消</button>
        <button class="btn btn-primary" style="background:var(--success)" onclick="App.saveTeacherEnable('${t.id}')">确认启用</button>
      </div>
    `);
  },

  saveTeacherEnable(id) {
    const t = DB.get().teachers.find(x=>x.id===id);
    if (!t) return;
    const m = $('#td_enable_month').value || thisMonth();
    if (t.status === 'disabled' && t.disabledFrom) {
      if (m > t.disabledFrom) {
        // 复职月晚于离职月: 记录离职空档 (该期间不核算工资)
        t.leaveGaps = t.leaveGaps || [];
        t.leaveGaps.push([t.disabledFrom, m]);
        t.activeFrom = m;
      } else {
        // 复职月不晚于离职月: 视为在职未中断, 清除离职标记
        t.disabledFrom = '';
      }
    } else {
      t.activeFrom = m;
    }
    t.status = 'active';
    this.addLog('启用教师: ' + t.name);
    DB.persist();
    this.closeModal();
    toast(`${t.name} 已启用，${t.activeFrom || '当月'} 起开始核算工资`);
    this.render();
  },

  toggleTeacherSocialType() {
    const type = $('#tf_social_type').value;
    const label = $('#tf_social_label');
    if (label) label.textContent = type === 'pay' ? '社保扣除金额 (元)' : '社保补贴金额 (元)';
  },

  openTeacherDetail(id) {
    const t = DB.get().teachers.find(x=>x.id===id);
    if (!t) return;
    this.state.editingTeacherId = id;
    this.state.detailTab = 'info';
    this.renderTeacherDetail();
  },

  renderTeacherDetail() {
    const t = DB.get().teachers.find(x=>x.id===this.state.editingTeacherId);
    if (!t) return;
    const sal = this.calcTeacherSalary(t, this.state.currentMonth);

    const tabs = [
      {key:'info', label:'基本信息'},
      {key:'salary', label:'工资明细'},
      {key:'hours', label:'课时记录'},
      {key:'share', label:'消课分享'},
    ];

    let body = '';
    if (this.state.detailTab === 'info') {
      body = `
        <div class="info-list">
          <div class="info-item"><span class="info-label">姓名</span><span class="info-value">${t.name}${t.status==='disabled'?' <span class="tag tag-gray">已离职</span>':' <span class="tag tag-green">在职</span>'}</span></div>
          <div class="info-item"><span class="info-label">在职区间</span><span class="info-value">${t.activeFrom?`${t.activeFrom} 起`:''}${t.status==='disabled'&&t.disabledFrom?` · ${t.disabledFrom} 离职`:(t.disabledFrom&&t.activeFrom?` · 曾于 ${t.disabledFrom} 离职后复职`:'')}</span></div>
          <div class="info-item"><span class="info-label">部门</span><span class="info-value">${t.dept||'-'}</span></div>
          <div class="info-item"><span class="info-label">职级</span><span class="info-value">${t.level||'-'}</span></div>
          <div class="info-item"><span class="info-label">科目</span><span class="info-value">${t.subject||'-'}</span></div>
          <div class="info-item"><span class="info-label">电话</span><span class="info-value">${t.phone||'-'}</span></div>
          <div class="info-item"><span class="info-label">基本工资</span><span class="info-value">${fmtMoney(t.baseSalary)}</span></div>
          <div class="info-item"><span class="info-label">绩效基数</span><span class="info-value">${fmtMoney(t.perfBase)}</span></div>
          <div class="info-item"><span class="info-label">小课分成</span><span class="info-value">${t.shareRate||DB.get().settings.defaultShareRate}%</span></div>
          <div class="info-item"><span class="info-label">工资参数生效月</span><span class="info-value">${t.effectiveMonth||'初始'} 起 <span class="hint">之前月份沿用历史值</span></span></div>
          <div class="info-item"><span class="info-label">社保</span><span class="info-value">${t.socialType==='pay'?`缴纳 (扣${fmtMoney(t.socialInsurance)})`:t.socialType==='none'?`不缴纳 ${t.socialInsurance>0?'(补贴'+fmtMoney(t.socialInsurance)+')':'(无补贴)'}`:'未设置'} · 自 ${t.socialEffectiveMonth||'初始'} 起生效</span></div>
          <div class="info-item"><span class="info-label">岗位</span><span class="info-value">${t.isAdmin?'管理岗':'普通教师'}</span></div>
          <div class="info-item"><span class="info-label">教师类型</span><span class="info-value">${(t.jobType||'full')==='full'?'全职':(t.jobType==='hourly'?'时薪制':'兼职')} ${(t.jobType||'full')==='part'?'<span class="tag tag-gray">无全勤奖</span>':(t.jobType==='hourly'?'<span class="tag tag-cyan">按时薪算</span>':'<span class="tag tag-green">享全勤奖</span>')}</span></div>
          ${t.jobType==='hourly' ? `
            <div class="info-item"><span class="info-label">时薪</span><span class="info-value">${fmtMoney(t.hourlyRate)} / 小时</span></div>
            <div class="info-item"><span class="info-label">每日工时</span><span class="info-value">${t.dailyHours||8} 小时</span></div>
          ` : ''}
          <div class="info-item"><span class="info-label">备注</span><span class="info-value">${t.notes||'-'}</span></div>
        </div>
      `;
    } else if (this.state.detailTab === 'salary') {
      body = this.renderTeacherSalaryDetail(t, sal);
    } else if (this.state.detailTab === 'hours') {
      const logs = DB.get().hourLogs.filter(l=>l.teacherId===t.id);
      body = `
        <div class="highlight-box">小课课时费 = 该教师本月消耗课时 × 学生单课时单价 × 分成比例(${t.shareRate||DB.get().settings.defaultShareRate}%)</div>
        ${logs.length ? `
          <div class="table-wrap"><table>
            <thead><tr><th>日期</th><th>学生</th><th>科目</th><th>消耗</th><th>单价</th><th>教师课时费</th><th>剩余</th></tr></thead>
            <tbody>
              ${logs.map(l=>{
                const s = DB.get().students.find(x=>x.id===l.studentId);
                return `<tr>
                  <td>${fmtDate(l.date)}</td>
                  <td>${s?s.name:'-'}</td>
                  <td>${l.subject||'小课'}</td>
                  <td><strong>${l.hours}</strong></td>
                  <td>${fmtMoney(l.unitPrice)}</td>
                  <td><strong style="color:var(--success)">${fmtMoney(l.hours*l.unitPrice*(t.shareRate||DB.get().settings.defaultShareRate)/100)}</strong></td>
                  <td>${l.remainAfter}</td>
                </tr>`;
              }).join('')}
            </tbody>
          </table></div>
        ` : `<div class="empty-state"><div class="empty-state-icon">⏱️</div><div class="empty-state-text">暂无课时记录</div></div>`}
      `;
    } else if (this.state.detailTab === 'share') {
      // 渲染分享链接管理 (内嵌)
      const shares = DB.get().teacherShares.filter(s => s.teacherId === t.id && !s.revokedAt);
      const baseUrl = location.origin + location.pathname + location.search;
      const cloudCfg = DB.getCloudConfig();
      const cloudParam = (cloudCfg.enabled && cloudCfg.url && cloudCfg.key)
        ? '&c=' + btoa(unescape(encodeURIComponent(JSON.stringify({u:cloudCfg.url,k:cloudCfg.key}))))
        : '';
      body = `
        <div class="highlight-box">
          📤 生成的链接发给教师，打开后只显示该教师绑定学生的姓名和剩余课时，可自行消课，其他数据全部隐藏。
        </div>
        ${!cloudCfg.enabled ? `
          <div style="background:#fff3cd;border:1px solid #ffc107;border-radius:8px;padding:12px;margin-bottom:12px;font-size:12px;color:#856404">
            ⚠️ <strong>未启用云端同步！</strong>老师用其他设备打开链接会看不到数据。请先到「系统设置 → 云端同步」配置。
          </div>
        ` : ''}
        ${shares.length ? `
          <div style="font-weight:600;margin-bottom:10px">当前有效链接 (${shares.length})</div>
          ${shares.map(sh => {
            const link = `${baseUrl}#share=${sh.code}${cloudParam}`;
            return `
            <div style="background:#f9fafb;border-radius:8px;padding:12px;margin-bottom:8px">
              <div style="font-size:11px;color:var(--text-light);margin-bottom:4px">创建于 ${fmtDate(sh.createdAt)} ${cloudParam?'· ☁️ 跨设备可用':''}</div>
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                <input class="form-input" readonly value="${link}" style="font-size:11px;flex:1;min-width:200px" onclick="this.select()">
                <button class="btn btn-primary btn-sm" onclick="navigator.clipboard.writeText('${link}').then(()=>toast('链接已复制'))">📋 复制</button>
                <button class="btn btn-danger btn-sm" onclick="App.revokeShare('${sh.id}')">作废</button>
              </div>
            </div>`;
          }).join('')}
        ` : `<div style="color:var(--text-light);font-size:13px;margin-bottom:12px">暂无有效链接</div>`}
        <button class="btn btn-primary" onclick="App.createShare('${t.id}')">➕ 生成新链接</button>
      `;
    }

    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">教师档案 · ${t.name}</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="teacher-detail-tabs">
          ${tabs.map(tt=>`<div class="detail-tab ${this.state.detailTab===tt.key?'active':''}" onclick="App.state.detailTab='${tt.key}'; App.renderTeacherDetail()">${tt.label}</div>`).join('')}
        </div>
        ${body}
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" data-close-modal>关闭</button>
        <button class="btn btn-primary" onclick="App.closeModal(); App.openTeacherForm('${t.id}')">编辑</button>
      </div>
    `, 'large');
  },

  renderTeacherSalaryDetail(t, sal) {
    const isFullTime = (t.jobType || 'full') === 'full';
    const isHourly = t.jobType === 'hourly';
    if (sal.inactive) {
      return `
        <div class="highlight-box" style="background:#f3f4f6;border-color:#d1d5db;color:#4b5563">
          ⏸️ ${this.state.currentMonth} 该教师${sal.inactiveLabel}，当月不核算工资。
          ${sal.inactiveLabel==='已离职'?`（自 ${t.disabledFrom||'-'} 起离职）`:`（${t.activeFrom||'-'} 起入职）`}
          切换到其他月份可查看在职期间的历史工资。
        </div>`;
    }
    return `
      <div class="highlight-box">
        当前结算月份: ${this.state.currentMonth} | ${isHourly?'⏱️ 时薪制':(isFullTime?'全职':'兼职')} | 修改月份请到「工资结算」页面
      </div>

      <div class="salary-section">
        <div class="salary-section-title">📅 出勤与绩效</div>
        <div class="salary-grid">
          ${isHourly
            ? this.salItem('实际工时', sal.actualHours, `${sal.actualHours} 小时${sal.hourlyFromMonthly?' (手动填入)':' (出勤×'+(t.dailyHours||8)+'h)'}`)
            : this.salItem('应出勤天数', sal.shouldDays, `${sal.shouldDays} 天`)
              + this.salItem('实际出勤天数', sal.actualDays, `${sal.actualDays} 天`)
              + this.salItem('绩效得分', sal.perfScore, `${sal.perfScore}%`)}
        </div>
        ${isHourly
          ? `<div style="margin-top:12px"><button class="btn btn-secondary btn-sm" onclick="App.openSalaryEdit('${t.id}')">✏️ 核算本月工时</button></div>`
          : `<div style="margin-top:12px"><button class="btn btn-secondary btn-sm" onclick="App.openSalaryEdit('${t.id}')">✏️ 修改本月出勤/绩效</button></div>`}
      </div>

      <div class="salary-section">
        <div class="salary-section-title">💰 工资构成</div>
        <div class="salary-grid">
          ${isHourly
            ? this.salItem('时薪工资', sal.hourlySalary, fmtMoney(sal.hourlySalary) + ` = ${fmtMoney(t.hourlyRate)} × ${sal.actualHours}h`)
            : this.salItem('基本工资', sal.baseSalary, fmtMoney(sal.baseSalary))}
          ${!isHourly ? this.salItem('绩效工资', sal.perfSalary, fmtMoney(sal.perfSalary) + ` = ${fmtMoney(sal.perfBase)} × ${sal.perfScore}%`) : ''}
          ${!isHourly ? this.salItem('全勤奖', sal.fullAttendBonus, !isFullTime
            ? `${fmtMoney(0)} (兼职)`
            : (sal.fullAttendBonus>0 ? `${fmtMoney(sal.fullAttendBonus)} ✅` : `${fmtMoney(0)} ❌`)) : ''}
          ${!isHourly ? this.salItem('绩效津贴', sal.perfAllowance, sal.perfAllowance>0?`${fmtMoney(sal.perfAllowance)} (初中部)`:`${fmtMoney(0)}`) : ''}
          ${this.salItem('课时费', sal.courseFee, fmtMoney(sal.courseFee) + ` (分成${t.shareRate||DB.get().settings.defaultShareRate}%)`)}
          ${this.salItem('岗位补助', sal.postBonus, sal.postBonus>0?`${fmtMoney(sal.postBonus)} (管理岗)`:`${fmtMoney(0)}`)}
          ${this.salItem('交通补贴', sal.transportBonus, sal.transportBonus>0?`${fmtMoney(sal.transportBonus)} (晚辅)`:`${fmtMoney(0)}`)}
          ${!isHourly && sal.leaveDeduction > 0 ? this.salItem('请假扣除', sal.leaveDeduction, `-${fmtMoney(sal.leaveDeduction)} = ${fmtMoney(sal.baseSalary)}÷${sal.shouldDays}×${sal.absentCount}`) : ''}
          ${this.salItem('社保', sal.socialType, sal.socialType==='pay'
            ? `-${fmtMoney(sal.socialDeduction)} (扣除)`
            : `${sal.socialSubsidy>0?'+'+fmtMoney(sal.socialSubsidy):''} ${sal.socialSubsidy>0?'(补贴)':'(无)'}`)}
        </div>
      </div>

      <div class="salary-total">
        <span class="salary-total-label">本月实发工资</span>
        <span class="salary-total-value">${fmtMoney(sal.total)}</span>
      </div>
    `;
  },

  salItem(label, raw, display) {
    return `
      <div class="salary-item">
        <div class="salary-item-label">${label}</div>
        <div class="salary-item-value">${display}</div>
      </div>
    `;
  },

  openSalaryEdit(teacherId) {
    if (!this.guardMonth(this.state.currentMonth)) return;
    const t = DB.get().teachers.find(x=>x.id===teacherId);
    const sal = this.calcTeacherSalary(t, this.state.currentMonth);
    const monthKey = this.state.currentMonth;
    const rec = t.salaryRecords?.[monthKey] || {};
    // 缺勤摘要 (供快捷查看/跳转)
    const absRec = rec.absentRecords || {};
    (rec.absentDays || []).forEach(dd => { if (!absRec[dd]) absRec[dd] = 'full'; });
    const absEntries = Object.entries(absRec).sort();
    const absSummary = absEntries.length
      ? absEntries.map(([dd, v]) => `${dd.slice(5)}${v==='half'?'(半天)':'(全天)'}`).join('、')
      : '本月无缺勤记录';

    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">修改 ${t.name} · ${monthKey} 工资参数</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="highlight-box" style="font-size:12px">
          📅 本月缺勤: ${absSummary}
          ${absEntries.length ? `<button class="btn btn-ghost btn-sm" style="margin-left:8px" onclick="App.openAbsentModal('${teacherId}')">✏️ 修改缺勤</button>` : `<button class="btn btn-ghost btn-sm" style="margin-left:8px" onclick="App.openAbsentModal('${teacherId}')">📅 标记缺勤</button>`}
        </div>
        <div class="form-row-3">
          <div class="form-group">
            <label class="form-label">应出勤天数</label>
            <input class="form-input" type="number" id="se_should" value="${rec.shouldDays ?? 22}">
          </div>
          <div class="form-group">
            ${(t.jobType||'full')==='hourly'
              ? `<label class="form-label">本月总工时 (小时)<span class="hint">每月核算后填入</span></label>
                 <input class="form-input" type="number" id="se_hours" value="${rec.monthlyHours ?? ''}" min="0" step="0.5" placeholder="如 60">
                 <div class="form-hint">时薪工资 = ${fmtMoney(t.hourlyRate||0)}/小时 × 本月总工时</div>`
              : `<label class="form-label">实际出勤天数<span class="hint">自动计算</span></label>
                 <input class="form-input" type="number" id="se_actual" value="${rec.actualDays ?? ((rec.shouldDays ?? 22) - (rec.absentDays||[]).length)}" readonly style="background:#f3f4f6">
                 <div class="form-hint">去「考勤管理」标记缺勤，此处自动更新</div>`}
          </div>
          <div class="form-group">
            <label class="form-label">绩效得分 (0-100%)</label>
            <input class="form-input" type="number" id="se_perf" value="${rec.perfScore ?? 0}" step="0.1" min="0" max="100">
            <div class="form-hint">如 80 表示 80%, 绩效工资 = 绩效基数 × 得分%</div>
          </div>
        </div>
        <div class="form-row-3">
          <div class="form-group">
            <label class="form-label">全勤奖 (元)</label>
            <input class="form-input" type="number" id="se_full" value="${rec.fullAttendBonus ?? 200}">
            <div class="form-hint">默认200, 应出勤=实际出勤时发放</div>
          </div>
          <div class="form-group">
            <label class="form-label">绩效津贴</label>
            <select class="form-select" id="se_perfallow">
              <option value="0" ${rec.perfAllowance===0?'selected':''}>无</option>
              <option value="200" ${rec.perfAllowance===200?'selected':''}>200 (初中部, 非寒暑假)</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">岗位补助</label>
            <select class="form-select" id="se_post">
              <option value="0">无</option>
              <option value="200" ${t.isAdmin?'selected':''}>200 (管理岗)</option>
            </select>
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">交通补贴</label>
            <select class="form-select" id="se_transport">
              <option value="0">无</option>
              <option value="300" ${rec.transportBonus===300?'selected':''}>300 (晚辅接送)</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">社保</label>
            <select class="form-select" id="se_social_type" onchange="App.toggleSocialType()">
              <option value="none" ${(!rec.socialType || rec.socialType==='none')?'selected':''}>不缴纳（发放社保补贴）</option>
              <option value="pay" ${rec.socialType==='pay'?'selected':''}>缴纳（扣除个人部分）</option>
            </select>
            <div id="se_social_amount_wrap" style="margin-top:8px">
              <label class="form-label" id="se_social_label">${rec.socialType==='pay'?'社保扣除金额 (元)':'社保补贴金额 (元)'}</label>
              <input class="form-input" type="number" id="se_social" value="${rec.socialInsurance ?? t.socialInsurance ?? 0}">
            </div>
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">备注</label>
          <input class="form-input" id="se_note" value="${rec.note||''}" placeholder="本月特殊说明">
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" data-close-modal>取消</button>
        <button class="btn btn-primary" onclick="App.saveSalaryEdit('${teacherId}')">保存</button>
      </div>
    `);
  },

  saveSalaryEdit(teacherId) {
    if (!this.guardMonth(this.state.currentMonth)) return;
    const d = DB.get();
    const t = d.teachers.find(x=>x.id===teacherId);
    if (!t) return;
    const monthKey = this.state.currentMonth;
    if (!t.salaryRecords) t.salaryRecords = {};
    const oldRec = t.salaryRecords[monthKey] || {};
    const socialType = $('#se_social_type').value;
    const shouldDays = Number($('#se_should').value)||0;
    // 保留完整的考勤记录 (absentRecords 优先于 absentDays)
    const absentRecords = oldRec.absentRecords || {};
    const absentDays = oldRec.absentDays || [];
    const fullAbsent = Object.values(absentRecords).filter(v => v === 'full').length;
    const halfAbsent = Object.values(absentRecords).filter(v => v === 'half').length;
    const absentCount = fullAbsent + halfAbsent * 0.5;
    // 时薪制: 本月总工时手动填入; 全职/兼职: 出勤天数自动 = 应出勤-缺勤
    const isHourlyT = (t.jobType||'full')==='hourly';
    const monthlyHours = isHourlyT ? Math.max(0, Number($('#se_hours')?.value)||0) : null;
    const actualDays = isHourlyT
      ? Math.round((monthlyHours / (this.getEffValue(t, monthKey, 'dailyHours', Number(t.dailyHours)||8, 8))) * 10) / 10
      : Math.max(0, shouldDays - absentCount);
    t.salaryRecords[monthKey] = {
      shouldDays,
      actualDays,
      monthlyHours,   // 时薪制: 本月总工时 (null 表示非时薪制)
      absentRecords,  // 保留半天/全天缺勤
      absentDays,     // 兼容旧格式
      perfScore: Number($('#se_perf').value)||0,
      fullAttendBonus: Number($('#se_full').value)||0,
      perfAllowance: Number($('#se_perfallow').value)||0,
      postBonus: Number($('#se_post').value)||0,
      transportBonus: Number($('#se_transport').value)||0,
      socialType,
      socialInsurance: Number($('#se_social').value)||0,
      note: $('#se_note').value.trim(),
    };
    this.addLog('修改工资参数 (' + monthKey + ')');
    DB.persist();
    this.closeModal();
    toast('工资参数已更新');
    this.renderTeacherDetail();
  },

  toggleSocialType() {
    const type = $('#se_social_type').value;
    const label = $('#se_social_label');
    if (label) label.textContent = type === 'pay' ? '社保扣除金额 (元)' : '社保补贴金额 (元)';
  },

  /* ====================================================================
   *  工资计算引擎 (核心)
   * ================================================================== */
  // 按生效月份取参数值: month>=生效月→用当前值, 否则向前查找历史 salaryRecords
  getEffValue(t, month, key, currentVal, defaultVal) {
    const effMonth = t.effectiveMonth || '2000-01';
    // 当前生效月及之后: 一律用教师当前参数
    // (月度记录里的同类值只是变更时的历史快照, 不能反过来覆盖当前参数)
    if (month >= effMonth) return currentVal;
    const rec = t.salaryRecords?.[month] || {};
    if (key in rec) return rec[key];
    // 向前查找最近一次 salaryRecords 中的历史值
    const allMonths = Object.keys(t.salaryRecords || {}).sort().reverse();
    for (const m of allMonths) {
      if (m < month && key in (t.salaryRecords[m] || {})) {
        return t.salaryRecords[m][key];
      }
    }
    // 兜底: 历史快照缺失时用当前值 (旧值已丢失时宁可沿用新值, 不能归零)
    return currentVal;
  },

  // 教师在某月是否在职 (核算工资的前提)
  // activeFrom: 启用(入职/复职)月; disabledFrom: 最近一次离职月; leaveGaps: 历史离职空档
  isEmployedInMonth(t, month) {
    const activeFrom = t.activeFrom || '2000-01';
    const disabledFrom = t.disabledFrom || '';
    const rehired = disabledFrom && activeFrom > disabledFrom;  // 复职: 复职月晚于离职月
    // 未入职: 仅"从未复职过"的教师才受入职月限制 (复职教师 activeFrom 之前还有第一次在职期)
    if (!rehired && !(t.leaveGaps||[]).length && month < activeFrom) return false;
    // 历史离职空档不核算 (复职时记录的旧离职期间)
    if ((t.leaveGaps||[]).some(([s,e]) => month >= s && month < e)) return false;
    // 当前离职待复职的空档不核算
    if (rehired && month >= disabledFrom && month < activeFrom) return false;
    // 已离职: 离职月起不核算
    if (t.status === 'disabled' && disabledFrom && month >= disabledFrom) return false;
    return true;
  },

  calcTeacherSalary(t, month) {
    // 不在职 (离职 / 未入职): 不核算工资, 返回全 0 并带标记
    if (!this.isEmployedInMonth(t, month)) {
      return {
        inactive: true,
        inactiveLabel: month < (t.activeFrom || '2000-01') ? '未入职' : '已离职',
        jobType: t.jobType || 'full',
        shouldDays: 0, actualDays: 0, absentCount: 0, actualHours: 0,
        hourlyRate: 0, hourlySalary: 0, baseSalary: 0, perfBase: 0,
        perfSalary: 0, perfScore: 0, fullAttendBonus: 0, perfAllowance: 0,
        courseFee: 0, postBonus: 0, transportBonus: 0,
        socialType: 'none', socialAmount: 0, socialDeduction: 0, socialSubsidy: 0,
        socialInsurance: 0, leaveDeduction: 0, total: 0,
      };
    }
    const rec = t.salaryRecords?.[month] || {};
    const settings = DB.get().settings;

    // ---- 按生效月份取各参数值 ----
    const jobType = this.getEffValue(t, month, 'jobType', t.jobType || 'full', 'full');
    const isHourly = jobType === 'hourly';
    const isFullTime = jobType === 'full';
    const baseSalary = this.getEffValue(t, month, 'baseSalary', Number(t.baseSalary) || 0, 0);
    const perfBase = this.getEffValue(t, month, 'perfBase', Number(t.perfBase) || 0, 0);
    const shareRate = this.getEffValue(t, month, 'shareRate', t.shareRate ?? settings.defaultShareRate, settings.defaultShareRate);
    const hourlyRate = this.getEffValue(t, month, 'hourlyRate', Number(t.hourlyRate) || 0, 0);
    const dailyHours = this.getEffValue(t, month, 'dailyHours', Number(t.dailyHours) || 8, 8);
    const isAdmin = this.getEffValue(t, month, 'isAdmin', t.isAdmin || false, false);

    const shouldDays = rec.shouldDays ?? 22;
    // 缺勤记录: absentDays 存日期字符串, absentHalfDays 存半天日期
    // 统一用 absentRecords: { '日期': 'full'|'half' }
    const absentRecords = rec.absentRecords || {};
    // 兼容旧格式 absentDays (全为全天)
    (rec.absentDays || []).forEach(d => { if (!absentRecords[d]) absentRecords[d] = 'full'; });
    const fullAbsent = Object.values(absentRecords).filter(v => v === 'full').length;
    const halfAbsent = Object.values(absentRecords).filter(v => v === 'half').length;
    const absentCount = fullAbsent + halfAbsent * 0.5;  // 缺勤天数(半天算0.5)
    // 时薪制: 出勤天数默认 0, 由管理端在工资调整中手动填写; 全职/兼职默认 = 应出勤-缺勤
    const actualDays = rec.actualDays ?? (isHourly ? 0 : (shouldDays - absentCount));

    // ---- 社保: 本月有显式保存用本月, 否则按生效月份继承 ----
    // 规则: 
    //   1. 如果 salaryRecords[month] 有 socialType 字段, 直接用 (手动设置过的)
    //   2. 如果 month >= t.socialEffectiveMonth, 用 t.socialType / t.socialInsurance (教师当前设置)
    //   3. 如果 month < t.socialEffectiveMonth, 向前查找该月之前最近一次 salaryRecords 中的设置
    //   4. 都找不到, 用 t.socialType / t.socialInsurance (教师初始默认)
    let socialType, socialAmount;
    if ('socialType' in rec) {
      // 本月手动设置过
      socialType = rec.socialType || 'none';
      socialAmount = rec.socialInsurance ?? 0;
    } else {
      const effMonth = t.socialEffectiveMonth || '2000-01';
      if (month >= effMonth) {
        // 当月 >= 生效月, 用教师当前设置
        socialType = t.socialType || 'none';
        socialAmount = t.socialInsurance ?? 0;
      } else {
        // 当月 < 生效月, 向前查找最近一次 salaryRecords 中的社保设置
        const allMonths = Object.keys(t.salaryRecords || {}).sort().reverse();
        let foundType = null, foundAmount = null;
        for (const m of allMonths) {
          if (m < month && 'socialType' in (t.salaryRecords[m] || {})) {
            foundType = t.salaryRecords[m].socialType || 'none';
            foundAmount = t.salaryRecords[m].socialInsurance ?? 0;
            break;
          }
        }
        if (foundType !== null) {
          socialType = foundType;
          socialAmount = foundAmount;
        } else {
          // 找不到历史记录, 用教师初始值 (变更前的值)
          socialType = t.socialType || 'none';
          socialAmount = t.socialInsurance ?? 0;
        }
      }
    }
    const socialDeduction = socialType === 'pay' ? socialAmount : 0;
    const socialSubsidy = socialType === 'none' ? socialAmount : 0;

    if (isHourly) {
      // ===== 时薪制兼职: 工资 = 时薪 × 本月工时 =====
      // 优先用管理端每月手动填入的月总工时 (monthlyHours); 未填时按 出勤天数×每日工时 兜底
      const fromMonthly = rec.monthlyHours != null && rec.monthlyHours !== '';
      const actualHours = fromMonthly ? Number(rec.monthlyHours) : actualDays * dailyHours;
      const hourlySalary = Math.round(hourlyRate * actualHours * 100) / 100;

      // 课时费 (时薪制也有课时费)
      const logs = DB.get().hourLogs.filter(l =>
        l.teacherId === t.id && l.date.startsWith(month)
      );
      let courseFee = 0;
      logs.forEach(l => { courseFee += l.hours * (l.unitPrice||0) * shareRate / 100; });

      const postBonus = isAdmin ? (rec.postBonus || 200) : (rec.postBonus || 0);
      const transportBonus = rec.transportBonus || 0;

      const total = hourlySalary + courseFee + postBonus + transportBonus
        + socialSubsidy - socialDeduction;

      return {
        jobType, shouldDays, actualDays, absentCount, actualHours,
        hourlyFromMonthly: fromMonthly,
        hourlyRate, hourlySalary,
        baseSalary: 0, perfBase: 0, perfSalary: 0, perfScore: 0,
        fullAttendBonus: 0, perfAllowance: 0, courseFee,
        postBonus, transportBonus,
        socialType, socialAmount, socialDeduction, socialSubsidy,
        socialInsurance: socialDeduction,
        total: Math.round(total * 100) / 100,
      };
    }

    // ===== 全职/兼职: 原有逻辑 =====
    const perfScore = rec.perfScore ?? 0;
    const perfSalary = Math.round(perfBase * perfScore / 100 * 100) / 100;

    // 请假扣除工资 = 基本工资 / 应出勤天数 × 请假天数
    const leaveDeduction = (shouldDays > 0 && absentCount > 0)
      ? Math.round(baseSalary / shouldDays * absentCount * 100) / 100 : 0;

    // 全勤奖: 全职 + 应出勤 = 实际出勤
    const fullAttendBonus = (isFullTime && shouldDays === actualDays && actualDays > 0)
      ? (rec.fullAttendBonus ?? 200) : 0;

    const isVacation = /^.*(01|02|07|08)$/.test(month);
    const perfAllowance = (t.dept === '初中部' && !isVacation)
      ? (rec.perfAllowance === 0 ? 0 : (rec.perfAllowance ?? 200)) : 0;

    const logs = DB.get().hourLogs.filter(l =>
      l.teacherId === t.id && l.date.startsWith(month)
    );
    let courseFee = 0;
    logs.forEach(l => { courseFee += l.hours * (l.unitPrice||0) * shareRate / 100; });

    const postBonus = isAdmin ? (rec.postBonus || 200) : (rec.postBonus || 0);
    const transportBonus = rec.transportBonus || 0;

    const total = baseSalary + perfSalary + fullAttendBonus + perfAllowance
      + courseFee + postBonus + transportBonus + socialSubsidy
      - socialDeduction - leaveDeduction;

    return {
      jobType, shouldDays, actualDays, absentCount,
      baseSalary, perfBase, perfSalary, perfScore,
      leaveDeduction,
      fullAttendBonus, perfAllowance, courseFee,
      postBonus, transportBonus,
      socialType, socialAmount, socialDeduction, socialSubsidy,
      socialInsurance: socialDeduction,
      total: Math.round(total * 100) / 100,
    };
  },

  /* ====================================================================
   *  视图: 考勤管理
   * ================================================================== */
  viewAttendance() {
    const d = DB.get();
    const month = this.state.currentMonth;
    // 教师考勤只显示当月在职的教师 (离职/未入职不参与考勤)
    const teachers = d.teachers.filter(t => this.isEmployedInMonth(t, month));
    const [y, m] = month.split('-').map(Number);
    const daysInMonth = new Date(y, m, 0).getDate();
    const tab = this.state.attendanceTab || 'teacher';

    const getAttendance = (t) => {
      const rec = t.salaryRecords?.[month] || {};
      const shouldDays = rec.shouldDays ?? 22;
      const absentRecords = rec.absentRecords || {};
      // 兼容旧格式
      (rec.absentDays || []).forEach(dd => { if (!absentRecords[dd]) absentRecords[dd] = 'full'; });
      const fullAbsent = Object.values(absentRecords).filter(v => v === 'full').length;
      const halfAbsent = Object.values(absentRecords).filter(v => v === 'half').length;
      const absentCount = fullAbsent + halfAbsent * 0.5;
      const actualDays = shouldDays - absentCount;
      const absentLabels = Object.entries(absentRecords).map(([dd, type]) =>
        `<span class="tag ${type==='half'?'tag-orange':'tag-red'}">${dd.slice(8)}日${type==='half'?'(半)':''}</span>`
      );
      return { shouldDays, absentCount, actualDays, absentLabels, hasAbsent: Object.keys(absentRecords).length > 0 };
    };

    // 晚辅导/寒暑期班学生 (默认出勤, 标记缺勤)
    const eveningSummerStudents = d.students.filter(s =>
      (s.enrollTypes||[]).some(t => t === 'evening' || t === 'summer')
    );

    // 周末托学生 (默认缺勤, 标记出勤)
    const weekendStudents = d.students.filter(s =>
      (s.enrollTypes||[]).includes('weekend')
    );

    const settings = d.settings || {};

    // 统计某月的有效天数 (日期范围内 + 匹配工作日/休息日)
    const countValidDays = (type) => {
      let count = 0;
      for (let day = 1; day <= daysInMonth; day++) {
        const dateStr = `${month}-${String(day).padStart(2,'0')}`;
        if (type === 'evening_summer') {
          // 晚辅导/寒暑期班: 需要日期范围内 + 工作日
          const inEvening = inDateRange(dateStr, settings.eveningDateStart, settings.eveningDateEnd);
          const inSummer = inDateRange(dateStr, settings.summerDateStart, settings.summerDateEnd);
          if ((inEvening || inSummer) && isWorkday(dateStr)) count++;
        } else {
          // 周末托: 需要周末
          if (isWeekendDay(dateStr)) count++;
        }
      }
      return count;
    };

    // 检查某天是否为该考勤类型的有效日期
    const isValidAttDay = (dateStr, type) => {
      if (type === 'evening_summer') {
        const inEvening = inDateRange(dateStr, settings.eveningDateStart, settings.eveningDateEnd);
        const inSummer = inDateRange(dateStr, settings.summerDateStart, settings.summerDateEnd);
        return (inEvening || inSummer) && isWorkday(dateStr);
      }
      return isWeekendDay(dateStr);
    };

    // 获取学生考勤记录
    const getStudentAttendance = (s, type) => {
      const records = s.attendanceRecords?.[month]?.[type] || {};
      return records;
    };

    // 统计学生考勤 (只统计有效天数)
    const countStudentAtt = (s, type, defaultPresent) => {
      const records = getStudentAttendance(s, type);
      const totalValid = countValidDays(type);
      let absent = 0, halfAbsent = 0, present = 0;
      let marked = 0;

      for (let day = 1; day <= daysInMonth; day++) {
        const dateStr = `${month}-${String(day).padStart(2,'0')}`;
        if (!isValidAttDay(dateStr, type)) continue; // 跳过无效日期
        const status = records[dateStr];
        if (defaultPresent) {
          if (status === 'absent') absent++;
          else if (status === 'half') { halfAbsent++; marked++; }
          else present++;
          if (status) marked++;
        } else {
          if (status === 'present') { present++; marked++; }
          else absent++;
        }
      }
      return { absent, halfAbsent, marked, present, totalValid };
    };

    const tabBtn = (key, label, icon) => `
      <button class="btn ${tab===key?'btn-primary':'btn-secondary'} btn-sm" onclick="App.state.attendanceTab='${key}'; App.render()">
        ${icon} ${label}
      </button>
    `;

    return `
      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon"></span>考勤管理</div>
          <div class="month-selector">
            <button class="month-nav-btn" onclick="App.state.currentMonth=monthNav(App.state.currentMonth,-1); App.render()">‹</button>
            <input type="month" value="${month}" onchange="App.state.currentMonth=this.value; App.render()">
            <button class="month-nav-btn" onclick="App.state.currentMonth=monthNav(App.state.currentMonth,1); App.render()">›</button>
          </div>
        </div>

        <div style="display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap">
          ${tabBtn('teacher','教师考勤','🧑‍🏫')}
          ${tabBtn('evening_summer','晚辅导/寒暑期班','📚')}
          ${tabBtn('weekend','周末托','📅')}
        </div>

        ${tab === 'teacher' ? `
          <div class="highlight-box">
            📅 ${month} 共 ${daysInMonth} 天 | 点击日期循环切换：出勤 → 半天缺勤 → 全天缺勤 → 出勤<br>
            实际出勤 = 应出勤 - 缺勤天数（半天算 0.5 天）
          </div>

          ${teachers.length ? `
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>教师</th>
                    <th>类型</th>
                    <th>应出勤</th>
                    <th>缺勤天数</th>
                    <th>实际出勤</th>
                    <th>缺勤日期</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  ${teachers.map(t => {
                    const att = getAttendance(t);
                    const typeTag = (t.jobType||'full')==='full'?'<span class="tag tag-green">全职</span>'
                      :(t.jobType==='hourly'?'<span class="tag tag-cyan">时薪</span>':'<span class="tag tag-gray">兼职</span>');
                    return `<tr>
                      <td><strong>${t.name}</strong></td>
                      <td>${typeTag}</td>
                      <td>
                        <input type="number" class="salary-item-input" style="width:60px;text-align:center" value="${att.shouldDays}" min="0" max="${daysInMonth}" onchange="App.setShouldDays('${t.id}', this.value)">
                      </td>
                      <td><strong style="color:${att.absentCount>0?'var(--danger)':'var(--success)'}">${att.absentCount}</strong></td>
                      <td><strong>${att.actualDays}</strong></td>
                      <td>${att.hasAbsent ? att.absentLabels.join(' ') : '<span style="color:var(--text-light)">无缺勤</span>'}</td>
                      <td>
                        <button class="btn btn-ghost btn-sm" onclick="App.openAbsentModal('${t.id}')">${att.hasAbsent?'编辑缺勤':'标记缺勤'}</button>
                      </td>
                    </tr>`;
                  }).join('')}
                </tbody>
              </table>
            </div>
          ` : `<div class="empty-state"><div class="empty-state-icon">📅</div><div class="empty-state-text">暂无教师，请先添加教师</div></div>`}
        ` : ''}

        ${tab === 'evening_summer' ? `
          <div class="highlight-box">
            📚 <strong>晚辅导/寒暑期班考勤</strong> — 仅工作日默认出勤，由年级固定老师标记缺勤<br>
            日期范围在系统设置中配置（晚辅导和寒暑期班分别设置），非工作日不参与考勤
          </div>
          ${eveningSummerStudents.length ? `
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>学生</th>
                    <th>年级</th>
                    <th>年级老师</th>
                    <th>有效天数</th>
                    <th>出勤</th>
                    <th>缺勤</th>
                    <th>半天缺</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  ${eveningSummerStudents.map(s => {
                    const att = countStudentAtt(s, 'evening_summer', true);
                    const gts = (s.gradeTeachers||[]).map(gt => {
                      const t = d.teachers.find(x=>x.id===gt.teacherId);
                      return t ? t.name : null;
                    }).filter(Boolean);
                    const types = (s.enrollTypes||[]).filter(t => t === 'evening' || t === 'summer')
                      .map(t => `<span class="tag ${ENROLL_TYPES.find(x=>x.key===t)?.cls}">${ENROLL_TYPES.find(x=>x.key===t)?.label}</span>`).join(' ');
                    return `<tr>
                      <td><strong>${s.name}</strong></td>
                      <td>${s.grade||'-'} ${types}</td>
                      <td>${gts.length ? gts.map(n=>`<span class="tag tag-cyan">${n}</span>`).join(' ') : '<span style="color:var(--danger)">未绑定</span>'}</td>
                      <td><strong>${att.totalValid}</strong></td>
                      <td><strong style="color:var(--success)">${att.present}</strong></td>
                      <td><strong style="color:${att.absent>0?'var(--danger)':'var(--text-light)'}">${att.absent}</strong></td>
                      <td><strong style="color:${att.halfAbsent>0?'var(--accent)':'var(--text-light)'}">${att.halfAbsent||0}</strong></td>
                      <td>
                        <button class="btn btn-ghost btn-sm" onclick="App.openStudentAbsentModal('${s.id}', 'evening_summer')">${att.marked>0?'编辑':'标记缺勤'}</button>
                      </td>
                    </tr>`;
                  }).join('')}
                </tbody>
              </table>
            </div>
          ` : `<div class="empty-state"><div class="empty-state-icon">📚</div><div class="empty-state-text">暂无晚辅导/寒暑期班学生</div></div>`}
        ` : ''}

        ${tab === 'weekend' ? `
          <div class="highlight-box">
            📅 <strong>周末托考勤</strong> — 仅休息日（周六日）默认缺勤，由任意老师标记出勤<br>
            工作日不参与周末托考勤
          </div>
          ${weekendStudents.length ? `
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>学生</th>
                    <th>年级</th>
                    <th>有效天数</th>
                    <th>已标记出勤</th>
                    <th>缺勤</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  ${weekendStudents.map(s => {
                    const att = countStudentAtt(s, 'weekend', false);
                    return `<tr>
                      <td><strong>${s.name}</strong> <span class="tag tag-green">周末托</span></td>
                      <td>${s.grade||'-'}</td>
                      <td><strong>${att.totalValid}</strong></td>
                      <td><strong style="color:var(--success)">${att.present}</strong></td>
                      <td><strong style="color:var(--text-light)">${att.absent}</strong></td>
                      <td>
                        <button class="btn btn-ghost btn-sm" onclick="App.openStudentAbsentModal('${s.id}', 'weekend')">${att.marked>0?'编辑':'标记出勤'}</button>
                      </td>
                    </tr>`;
                  }).join('')}
                </tbody>
              </table>
            </div>
          ` : `<div class="empty-state"><div class="empty-state-icon">📅</div><div class="empty-state-text">暂无周末托学生</div></div>`}
        ` : ''}
      </div>
    `;
  },

  setShouldDays(teacherId, val) {
    if (!this.guardMonth(this.state.currentMonth)) { this.render(); return; }
    const d = DB.get();
    const t = d.teachers.find(x=>x.id===teacherId);
    if (!t) return;
    const month = this.state.currentMonth;
    if (!t.salaryRecords) t.salaryRecords = {};
    if (!t.salaryRecords[month]) t.salaryRecords[month] = {};
    t.salaryRecords[month].shouldDays = Number(val)||0;
    this.addLog('修改应出勤天数 → ' + val);
    DB.persist();
    toast('应出勤天数已更新');
    this.render();
  },

  openAbsentModal(teacherId) {
    if (!this.guardMonth(this.state.currentMonth)) return;
    const d = DB.get();
    const t = d.teachers.find(x=>x.id===teacherId);
    if (!t) return;
    const month = this.state.currentMonth;
    const [y, m] = month.split('-').map(Number);
    const daysInMonth = new Date(y, m, 0).getDate();
    const rec = t.salaryRecords?.[month] || {};
    const absentRecords = rec.absentRecords || {};
    // 兼容旧格式
    (rec.absentDays || []).forEach(dd => { if (!absentRecords[dd]) absentRecords[dd] = 'full'; });

    const dayCells = [];
    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${month}-${String(day).padStart(2,'0')}`;
      const status = absentRecords[dateStr] || 'present';  // present | half | full
      const weekday = new Date(y, m-1, day).getDay();
      const isWeekend = weekday === 0 || weekday === 6;
      const cls = status === 'full' ? 'absent' : (status === 'half' ? 'half-absent' : '');
      const label = status === 'full' ? '全天缺' : (status === 'half' ? '半天缺' : '出');
      dayCells.push(`
        <div class="absent-day-cell ${cls} ${isWeekend?'weekend':''}" data-date="${dateStr}" data-status="${status}" onclick="App.cycleAbsentDay(this)">
          <div class="day-num">${day}</div>
          <div class="day-status">${label}</div>
        </div>
      `);
    }

    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">标记缺勤 · ${t.name} (${month})</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="highlight-box">
          点击日期循环切换：<strong>出勤 → 半天缺 → 全天缺 → 出勤</strong><br>
          灰色=周末，橙色=半天缺勤，红色=全天缺勤
        </div>
        <div class="absent-calendar">${dayCells.join('')}</div>
        <div style="margin-top:12px;display:flex;gap:12px;font-size:12px;flex-wrap:wrap">
          <span><span class="dot dot-green"></span>出勤</span>
          <span><span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--accent);margin-right:6px"></span>半天缺勤</span>
          <span><span class="dot dot-red"></span>全天缺勤</span>
          <span style="color:var(--text-light)">灰色背景=周末</span>
        </div>
        <div id="absentSummary" style="margin-top:12px;padding:10px;background:var(--primary-light);border-radius:8px;font-size:13px"></div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" onclick="App.clearAllAbsent()">全部出勤</button>
        <button class="btn btn-secondary" data-close-modal>取消</button>
        <button class="btn btn-primary" onclick="App.saveAbsent('${teacherId}')">保存</button>
      </div>
    `);

    this.updateAbsentSummary();
  },

  cycleAbsentDay(el) {
    // 循环: present → half → full → present
    const cur = el.dataset.status || 'present';
    let next, cls, label;
    if (cur === 'present') { next = 'half'; cls = 'half-absent'; label = '半天缺'; }
    else if (cur === 'half') { next = 'full'; cls = 'absent'; label = '全天缺'; }
    else { next = 'present'; cls = ''; label = '出'; }
    el.dataset.status = next;
    el.className = 'absent-day-cell ' + cls + (el.classList.contains('weekend') ? ' weekend' : '');
    el.querySelector('.day-status').textContent = label;
    this.updateAbsentSummary();
  },

  updateAbsentSummary() {
    const cells = $$('.absent-day-cell');
    let full = 0, half = 0;
    cells.forEach(el => {
      const s = el.dataset.status;
      if (s === 'full') full++;
      else if (s === 'half') half++;
    });
    const total = full + half * 0.5;
    const el = $('#absentSummary');
    if (el) el.innerHTML = `全天缺勤 <strong style="color:var(--danger)">${full}</strong> 天，半天缺勤 <strong style="color:var(--accent)">${half}</strong> 天，合计 <strong style="color:var(--danger)">${total}</strong> 天`;
  },

  clearAllAbsent() {
    $$('.absent-day-cell').forEach(el => {
      el.dataset.status = 'present';
      el.classList.remove('absent', 'half-absent');
      el.querySelector('.day-status').textContent = '出';
    });
    this.updateAbsentSummary();
  },

  saveAbsent(teacherId) {
    if (!this.guardMonth(this.state.currentMonth)) return;
    const d = DB.get();
    const t = d.teachers.find(x=>x.id===teacherId);
    if (!t) return;
    const month = this.state.currentMonth;
    if (!t.salaryRecords) t.salaryRecords = {};
    if (!t.salaryRecords[month]) t.salaryRecords[month] = {};
    // 收集缺勤记录
    const absentRecords = {};
    $$('.absent-day-cell').forEach(el => {
      const s = el.dataset.status;
      if (s === 'full' || s === 'half') absentRecords[el.dataset.date] = s;
    });
    const shouldDays = t.salaryRecords[month].shouldDays ?? 22;
    const fullAbsent = Object.values(absentRecords).filter(v => v === 'full').length;
    const halfAbsent = Object.values(absentRecords).filter(v => v === 'half').length;
    t.salaryRecords[month].absentRecords = absentRecords;
    t.salaryRecords[month].absentDays = Object.keys(absentRecords); // 兼容
    t.salaryRecords[month].actualDays = shouldDays - fullAbsent - halfAbsent * 0.5;
    this.addLog('保存教师考勤: ' + t.name);
    DB.persist();
    this.closeModal();
    toast(`已保存 ${t.name} 的考勤记录`);
    this.render();
  },

  /* ---- 学生考勤 (晚辅导/寒暑期班 + 周末托) ---- */
  openStudentAbsentModal(studentId, attType) {
    const d = DB.get();
    const s = d.students.find(x=>x.id===studentId);
    if (!s) return;
    const month = this.state.currentMonth;
    const [y, m] = month.split('-').map(Number);
    const daysInMonth = new Date(y, m, 0).getDate();
    const isWeekend = attType === 'weekend';
    const records = s.attendanceRecords?.[month]?.[attType] || {};
    const settings = d.settings || {};

    const dayCells = [];
    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${month}-${String(day).padStart(2,'0')}`;
      const weekday = new Date(y, m-1, day).getDay();
      const isWeekendDay = weekday === 0 || weekday === 6;

      // 检查是否为有效考勤日
      let isValid = false;
      if (isWeekend) {
        isValid = isWeekendDay;
      } else {
        const inEvening = inDateRange(dateStr, settings.eveningDateStart, settings.eveningDateEnd);
        const inSummer = inDateRange(dateStr, settings.summerDateStart, settings.summerDateEnd);
        isValid = (inEvening || inSummer) && !isWeekendDay;
      }

      if (!isValid) {
        // 无效日期: 灰掉不可点击
        dayCells.push(`
          <div class="absent-day-cell disabled" data-date="${dateStr}" data-status="disabled" data-type="${attType}">
            <div class="day-num">${day}</div>
            <div class="day-status">-</div>
          </div>
        `);
        continue;
      }

      let status, cls, label;
      if (isWeekend) {
        status = records[dateStr] || 'absent';
        if (status === 'present') { cls = 'present'; label = '出'; }
        else { cls = 'absent'; label = '缺'; }
      } else {
        status = records[dateStr] || 'present';
        if (status === 'absent') { cls = 'absent'; label = '全天缺'; }
        else if (status === 'half') { cls = 'half-absent'; label = '半天缺'; }
        else { cls = ''; label = '出'; }
      }
      dayCells.push(`
        <div class="absent-day-cell ${cls} ${isWeekendDay?'weekend':''}" data-date="${dateStr}" data-status="${status}" data-type="${attType}" onclick="App.cycleStudentAbsentDay(this)">
          <div class="day-num">${day}</div>
          <div class="day-status">${label}</div>
        </div>
      `);
    }

    const title = isWeekend ? `标记出勤 · ${s.name} (${month})` : `标记缺勤 · ${s.name} (${month})`;
    const hint = isWeekend
      ? '点击日期切换：<strong>缺勤 → 出勤 → 缺勤</strong>（仅周末可标记，工作日不参与）'
      : '点击日期切换：<strong>出勤 → 半天缺 → 全天缺 → 出勤</strong>（仅工作日可标记，周末不参与）';

    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">${title}</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="highlight-box">${hint}</div>
        <div class="absent-calendar">${dayCells.join('')}</div>
        <div style="margin-top:12px;display:flex;gap:12px;font-size:12px;flex-wrap:wrap">
          ${isWeekend ? `
            <span><span class="dot dot-green"></span>出勤</span>
            <span><span class="dot dot-red"></span>缺勤（默认）</span>
          ` : `
            <span><span class="dot dot-green"></span>出勤（默认）</span>
            <span><span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--accent);margin-right:6px"></span>半天缺勤</span>
            <span><span class="dot dot-red"></span>全天缺勤</span>
          `}
          <span style="color:var(--text-light)">灰色=不参与考勤</span>
        </div>
        <div id="absentSummary" style="margin-top:12px;padding:10px;background:var(--primary-light);border-radius:8px;font-size:13px"></div>
      </div>
      <div class="modal-footer">
        ${isWeekend ? '<button class="btn btn-secondary" onclick="App.clearAllStudentAbsent()">全部缺勤</button>' : '<button class="btn btn-secondary" onclick="App.clearAllStudentAbsent()">全部出勤</button>'}
        <button class="btn btn-secondary" data-close-modal>取消</button>
        <button class="btn btn-primary" onclick="App.saveStudentAbsent('${studentId}', '${attType}')">保存</button>
      </div>
    `);

    this.updateStudentAbsentSummary(attType);
  },

  cycleStudentAbsentDay(el) {
    // 跳过 disabled 日期
    if (el.dataset.status === 'disabled') return;
    const cur = el.dataset.status || 'present';
    const attType = el.dataset.type;
    let next, cls, label;
    if (attType === 'weekend') {
      if (cur === 'absent') { next = 'present'; cls = 'present'; label = '出'; }
      else { next = 'absent'; cls = 'absent'; label = '缺'; }
    } else {
      if (cur === 'present') { next = 'half'; cls = 'half-absent'; label = '半天缺'; }
      else if (cur === 'half') { next = 'absent'; cls = 'absent'; label = '全天缺'; }
      else { next = 'present'; cls = ''; label = '出'; }
    }
    el.dataset.status = next;
    el.className = 'absent-day-cell ' + cls + (el.classList.contains('weekend') ? ' weekend' : '');
    el.querySelector('.day-status').textContent = label;
    this.updateStudentAbsentSummary(attType);
  },

  updateStudentAbsentSummary(attType) {
    const cells = $$('.absent-day-cell');
    let present = 0, absent = 0, half = 0, valid = 0;
    cells.forEach(el => {
      const s = el.dataset.status;
      if (s === 'disabled') return;
      valid++;
      if (s === 'present') present++;
      else if (s === 'absent') absent++;
      else if (s === 'half') half++;
    });
    const el = $('#absentSummary');
    if (el) {
      if (attType === 'weekend') {
        el.innerHTML = `有效日期 <strong>${valid}</strong> 天 | 出勤 <strong style="color:var(--success)">${present}</strong> 天，缺勤 <strong style="color:var(--text-light)">${absent}</strong> 天`;
      } else {
        const totalAbsent = absent + half * 0.5;
        el.innerHTML = `有效日期 <strong>${valid}</strong> 天 | 出勤 <strong style="color:var(--success)">${present}</strong> 天，全天缺勤 <strong style="color:var(--danger)">${absent}</strong> 天，半天缺勤 <strong style="color:var(--accent)">${half}</strong> 天，合计缺勤 <strong style="color:var(--danger)">${totalAbsent}</strong> 天`;
      }
    }
  },

  clearAllStudentAbsent() {
    const attType = $$('.absent-day-cell')[0]?.dataset.type;
    $$('.absent-day-cell').forEach(el => {
      if (el.dataset.status === 'disabled') return;
      if (attType === 'weekend') {
        el.dataset.status = 'absent';
        el.classList.remove('present');
        el.classList.add('absent');
        el.querySelector('.day-status').textContent = '缺';
      } else {
        el.dataset.status = 'present';
        el.classList.remove('absent', 'half-absent');
        el.querySelector('.day-status').textContent = '出';
      }
    });
    this.updateStudentAbsentSummary(attType);
  },

  saveStudentAbsent(studentId, attType) {
    const d = DB.get();
    const s = d.students.find(x=>x.id===studentId);
    if (!s) return;
    const month = this.state.currentMonth;
    if (!s.attendanceRecords) s.attendanceRecords = {};
    if (!s.attendanceRecords[month]) s.attendanceRecords[month] = {};
    // 收集考勤记录 (跳过 disabled 日期)
    const records = {};
    $$('.absent-day-cell').forEach(el => {
      if (el.dataset.status === 'disabled') return;
      const status = el.dataset.status;
      const date = el.dataset.date;
      if (attType === 'weekend') {
        if (status === 'present') records[date] = 'present';
      } else {
        if (status === 'absent' || status === 'half') records[date] = status;
      }
    });
    s.attendanceRecords[month][attType] = records;
    this.addLog('保存学生考勤: ' + s.name);
    DB.persist();
    this.closeModal();
    toast(`已保存 ${s.name} 的考勤记录`);
    this.render();
  },

  /* ====================================================================
   *  视图: 工资结算
   * ================================================================== */
  viewSalary() {
    const d = DB.get();
    const month = this.state.currentMonth;

    // 名单规则同教师管理页: 表头筛选(部门/类型/状态) + 排序(在职全职初中部前置, 已离职最后)
    let list = d.teachers;
    if (this.state.filterDept) list = list.filter(t=>t.dept===this.state.filterDept);
    if (this.state.filterJobType) list = list.filter(t => (t.jobType||'full')===this.state.filterJobType);
    if (this.state.filterStatus) list = list.filter(t => (t.status==='disabled'?'disabled':'active')===this.state.filterStatus);
    const rank = (t) => {
      const disabled = t.status === 'disabled' ? 1 : 0;
      const full = (t.jobType||'full') === 'full' ? 0 : 1;
      const dept = t.dept === '初中部' ? 0 : 1;
      return disabled * 100 + full * 10 + dept;
    };
    list = [...list].sort((a,b) => rank(a) - rank(b));

    const rows = list.map(t => {
      const sal = this.calcTeacherSalary(t, month);
      return { t, sal };
    });
    // 合计/统计始终基于全部教师, 不受筛选影响
    const allRows = d.teachers.map(t => ({ t, sal: this.calcTeacherSalary(t, month) }));
    const grandTotal = allRows.reduce((s,r)=>s+r.sal.total, 0);
    const activeCount = allRows.filter(r => !r.sal.inactive).length;
    const inactiveRows = allRows.filter(r => r.sal.inactive);
    // 教师确认反馈
    const acks = d.salaryAcks?.[month] || {};
    const ackedSet = new Set(Object.keys(acks));
    const ackedActive = allRows.filter(r => !r.sal.inactive && ackedSet.has(r.t.id)).length;

    return `
      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon"></span>工资结算</div>
          <div class="month-selector">
            <button class="month-nav-btn" onclick="App.state.currentMonth=monthNav(App.state.currentMonth,-1); App.render()">‹</button>
            <input type="month" value="${month}" onchange="App.state.currentMonth=this.value; App.render()">
            <button class="month-nav-btn" onclick="App.state.currentMonth=monthNav(App.state.currentMonth,1); App.render()">›</button>
          </div>
        </div>

        <div class="highlight-box" ${this.isMonthLocked(month)?'style="background:#f0fdf4;border-color:#86efac"':''}>
          结算月份: <strong>${month}</strong> | 在职核算: ${activeCount} 人 | 教师已确认: <strong style="color:${ackedActive>=activeCount&&activeCount>0?'var(--success)':'var(--danger)'}">${ackedActive}/${activeCount}</strong>${activeCount>0&&ackedActive>=activeCount&&!this.isMonthLocked(month)?' (全部确认, 可锁定)':''}${inactiveRows.length?` | 当月不核算: ${inactiveRows.map(r=>`${r.t.name}(${r.sal.inactiveLabel})`).join('、')}`:''} | 工资合计: <strong>${fmtMoney(grandTotal)}</strong>
          ${this.isMonthLocked(month)
            ? ` | ✅ <strong style="color:var(--success)">已确认发薪</strong> <button class="btn btn-ghost btn-sm" style="color:var(--danger)" onclick="App.unlockMonth('${month}')">🔓 解锁</button>`
            : ` | <button class="btn btn-success btn-sm" onclick="App.confirmMonth('${month}')">✅ 确认发薪</button>`}
        </div>

        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>教师
                  <select class="th-filter" onchange="App.state.filterDept=this.value; App.render()">
                    <option value="">全部部门</option>
                    ${DEPTS.map(dp=>`<option value="${dp}" ${this.state.filterDept===dp?'selected':''}>${dp}</option>`).join('')}
                  </select>
                  <select class="th-filter" onchange="App.state.filterJobType=this.value; App.render()">
                    <option value="">全部类型</option>
                    <option value="full" ${this.state.filterJobType==='full'?'selected':''}>全职</option>
                    <option value="hourly" ${this.state.filterJobType==='hourly'?'selected':''}>时薪</option>
                    <option value="part" ${this.state.filterJobType==='part'?'selected':''}>兼职</option>
                  </select>
                  <select class="th-filter" onchange="App.state.filterStatus=this.value; App.render()">
                    <option value="">在职+离职</option>
                    <option value="active" ${this.state.filterStatus==='active'?'selected':''}>仅在职</option>
                    <option value="disabled" ${this.state.filterStatus==='disabled'?'selected':''}>仅离职</option>
                  </select>
                </th>
                <th>基本工资</th>
                <th>绩效工资</th>
                <th>全勤奖</th>
                <th>绩效津贴</th>
                <th>课时费</th>
                <th>岗位补助</th>
                <th>交通补贴</th>
                <th>请假扣除</th>
                <th>社保</th>
                <th>实发</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              ${rows.length ? rows.map(({t,sal}) => {
                const isHourly = t.jobType === 'hourly';
                if (sal.inactive) {
                  return `
                  <tr style="opacity:0.5">
                    <td><strong>${t.name}</strong> <span class="tag tag-gray">${sal.inactiveLabel}</span><br><span style="font-size:11px;color:var(--text-light)">${t.dept||''} · ${sal.inactiveLabel==='已离职'?`自 ${t.disabledFrom} 起离职`:`${t.activeFrom} 入职`}</span></td>
                    <td colspan="10" style="color:var(--text-light)">当月${sal.inactiveLabel}，不核算工资</td>
                    <td><strong style="color:var(--text-light)">—</strong></td>
                    <td>
                      <button class="btn btn-ghost btn-sm" onclick="App.openTeacherDetail('${t.id}')">详情</button>
                    </td>
                  </tr>`;
                }
                return `
                <tr>
                  <td><strong>${t.name}</strong>${ackedSet.has(t.id)?'<span class="tag tag-green">已确认</span>':''}<br><span style="font-size:11px;color:var(--text-light)">${t.dept} · ${isHourly?'时薪':(t.level||'')} ${isHourly?`(${fmtMoney(t.hourlyRate)}/h)`:''}</span></td>
                  <td>${isHourly ? `<span style="color:var(--text-light)">—</span>` : fmtMoney(sal.baseSalary)}</td>
                  <td>${isHourly ? `<span style="color:var(--cyan)">${fmtMoney(sal.hourlySalary)}</span><br><span style="font-size:10px;color:var(--text-light)">${fmtMoney(t.hourlyRate)}×${sal.actualHours}h</span>` : `${fmtMoney(sal.perfSalary)}<br><span style="font-size:10px;color:var(--text-light)">${sal.perfBase}×${sal.perfScore}%</span>`}</td>
                  <td>${isHourly ? '<span style="color:var(--text-light)">—</span>' : ((t.jobType||'full')==='part'?'<span style="color:var(--text-light)">兼职</span>':(sal.fullAttendBonus>0?`<span style="color:var(--success)">${fmtMoney(sal.fullAttendBonus)}</span>`:'-'))}</td>
                  <td>${isHourly ? '-' : (sal.perfAllowance>0?fmtMoney(sal.perfAllowance):'-')}</td>
                  <td>${sal.courseFee>0?fmtMoney(sal.courseFee):'-'}</td>
                  <td>${sal.postBonus>0?fmtMoney(sal.postBonus):'-'}</td>
                  <td>${sal.transportBonus>0?fmtMoney(sal.transportBonus):'-'}</td>
                  <td>${(!isHourly && sal.leaveDeduction>0) ? `<span style="color:var(--danger)">-${fmtMoney(sal.leaveDeduction)}</span><br><span style="font-size:10px;color:var(--text-light)">${sal.absentCount}天</span>` : '-'}</td>
                  <td>${sal.socialType==='pay'
                    ? `<span style="color:var(--danger)">-${fmtMoney(sal.socialDeduction)}</span>`
                    : (sal.socialSubsidy>0
                      ? `<span style="color:var(--success)">+${fmtMoney(sal.socialSubsidy)}</span>`
                      : '-')}</td>
                  <td><strong style="color:var(--primary);font-size:15px">${fmtMoney(sal.total)}</strong></td>
                  <td>
                    <button class="btn btn-ghost btn-sm" onclick="App.openSalaryEdit('${t.id}')">调整</button>
                    <button class="btn btn-ghost btn-sm" onclick="App.openTeacherDetail('${t.id}')">详情</button>
                  </td>
                </tr>
              `;}).join('') : `<tr><td colspan="12" class="table-empty">暂无教师</td></tr>`}
            </tbody>
            <tfoot>
              <tr style="background:var(--primary-light);font-weight:700">
                <td>合计</td>
                <td colspan="9"></td>
                <td style="color:var(--primary);font-size:16px">${fmtMoney(grandTotal)}</td>
                <td></td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    `;
  },

  /* ====================================================================
   *  视图: 课时消耗
   * ================================================================== */
  viewHours() {
    const d = DB.get();
    const privateStudents = d.students.filter(s => (s.enrollTypes||[]).includes('private'));
    const month = this.state.currentMonth;
    const allMonthLogs = d.hourLogs.filter(l => l.date.startsWith(month));
    // 消课明细表头筛选 (学生/教师)
    const ft = this.state.hoursFilterTeacher || '';
    const fs = this.state.hoursFilterStudent || '';
    let monthLogs = allMonthLogs;
    if (ft) monthLogs = monthLogs.filter(l => l.teacherId === ft);
    if (fs) monthLogs = monthLogs.filter(l => l.studentId === fs);
    const studentOpts = [...new Set(allMonthLogs.map(l => l.studentId))]
      .map(id => d.students.find(x=>x.id===id)).filter(Boolean);
    const teacherOpts = [...new Set(allMonthLogs.map(l => l.teacherId))]
      .map(id => d.teachers.find(x=>x.id===id)).filter(Boolean);
    const monthHoursSum = monthLogs.reduce((s,l)=>s+l.hours, 0);
    const monthFeeSum = monthLogs.reduce((s,l)=>{
      const t = d.teachers.find(x=>x.id===l.teacherId);
      return s + l.hours*(l.unitPrice||0)*(t?(t.shareRate||d.settings.defaultShareRate):0)/100;
    }, 0);

    return `
      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon"></span>课时消耗记录</div>
          <div class="month-selector">
            <button class="month-nav-btn" onclick="App.state.currentMonth=monthNav(App.state.currentMonth,-1); App.render()">‹</button>
            <input type="month" value="${month}" onchange="App.state.currentMonth=this.value; App.render()">
            <button class="month-nav-btn" onclick="App.state.currentMonth=monthNav(App.state.currentMonth,1); App.render()">›</button>
          </div>
        </div>

        <div class="consume-panel">
          <div class="consume-panel-header">
            <div class="consume-panel-title">⚡ 快速消课 — 点击学生即可记录</div>
            <button class="btn btn-primary btn-sm" onclick="App.openConsumeForm()">+ 手动记录</button>
          </div>
          ${privateStudents.length ? `
            <div class="consume-quick-grid">
              ${privateStudents.map(s => {
                const ths = s.teacherHours || [];
                const remainInfo = ths.length
                  ? ths.map(th => {
                      const t = d.teachers.find(x=>x.id===th.teacherId);
                      return `${t?t.name:'?'}:${th.hours||0}`;
                    }).join(' | ')
                  : `${s.remainHours||0} 课时`;
                return `
                <div class="consume-quick-item">
                  <div class="consume-quick-name">${s.name}</div>
                  <div class="consume-quick-info">剩余 ${remainInfo}</div>
                  <div class="consume-quick-actions">
                    <button class="consume-mini-btn" onclick="App.openConsumeForm('${s.id}')">消课</button>
                  </div>
                </div>`;
              }).join('')}
            </div>
          ` : `<div style="text-align:center;padding:12px;color:#5a4500">暂无小课学生，请先在学生管理中添加报名"小课"</div>`}
        </div>

        <div class="card-title" style="margin:16px 0 10px"><span class="title-icon"></span>${month} 消课明细 <span style="font-size:12px;color:var(--text-light);font-weight:400">共 ${monthLogs.length} 条 · 消耗 ${monthHoursSum} 课时 · 课时费 ${fmtMoney(monthFeeSum)}</span></div>
        ${monthLogs.length ? `
          <div class="table-wrap">
            <table>
              <thead><tr>
                <th>日期</th>
                <th>学生
                  <select class="th-filter" onchange="App.state.hoursFilterStudent=this.value; App.render()">
                    <option value="">全部</option>
                    ${studentOpts.map(s=>`<option value="${s.id}" ${fs===s.id?'selected':''}>${s.name}</option>`).join('')}
                  </select>
                </th>
                <th>教师
                  <select class="th-filter" onchange="App.state.hoursFilterTeacher=this.value; App.render()">
                    <option value="">全部</option>
                    ${teacherOpts.map(t=>`<option value="${t.id}" ${ft===t.id?'selected':''}>${t.name}</option>`).join('')}
                  </select>
                </th>
                <th>消耗</th><th>单价</th><th>教师课时费</th><th>备注</th><th>剩余</th><th>操作</th>
              </tr></thead>
              <tbody>
                ${monthLogs.slice().reverse().map(l => {
                  const s = d.students.find(x=>x.id===l.studentId);
                  const t = d.teachers.find(x=>x.id===l.teacherId);
                  return `<tr>
                    <td>${fmtDate(l.date)}${l.createdAt?`<br><span style="font-size:10px;color:var(--text-light)">记于 ${fmtDate(l.createdAt)}${(l.edits&&l.edits.length)?` · <span style="color:var(--warning,#d97706)">已改${l.edits.length}次(末次改于 ${fmtDate(l.edits[l.edits.length-1].ts)})</span>`:''}</span>`:''}</td>
                    <td>${s?s.name:'已删除'}</td>
                    <td>${t?t.name:'-'}</td>
                    <td><strong style="color:var(--danger)">-${l.hours}</strong></td>
                    <td>${fmtMoney(l.unitPrice)}</td>
                    <td><strong style="color:var(--success)">${fmtMoney(l.hours*l.unitPrice*(t?(t.shareRate||DB.get().settings.defaultShareRate):0)/100)}</strong></td>
                    <td style="max-width:120px;font-size:12px;color:var(--text-light)">${l.subject?`<span class="tag tag-cyan" style="font-size:10px">${l.subject}</span> `:''}${l.note||'-'}</td>
                    <td>${l.remainAfter}</td>
                    <td>
                      <button class="btn btn-ghost btn-sm" onclick="App.openHourLogEdit('${l.id}')">修改</button>
                      <button class="btn btn-ghost btn-sm" style="color:var(--danger)" onclick="App.delHourLog('${l.id}')">删除</button>
                    </td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        ` : `<div class="empty-state"><div class="empty-state-icon">⏱️</div><div class="empty-state-text">本月暂无消课记录</div></div>`}
      </div>
    `;
  },

  openConsumeForm(studentId=null) {
    const d = DB.get();
    const privateStudents = d.students.filter(s => (s.enrollTypes||[]).includes('private'));
    if (!privateStudents.length) { toast('暂无小课学生', 'warning'); return; }

    const s = studentId ? d.students.find(x=>x.id===studentId) : null;
    const preStudent = s ? s.id : '';

    // 根据学生获取绑定教师列表 (小课绑定 + 有课时分配的老师)
    const getBoundTeachers = (sid) => {
      const stu = d.students.find(x=>x.id===sid);
      if (!stu) return [];
      // 优先: teacherHours 中有分配的老师
      const ths = stu.teacherHours || [];
      if (ths.length) {
        return ths.map(th => {
          const t = d.teachers.find(x=>x.id===th.teacherId);
          return t ? { id: t.id, name: t.name, rate: t.shareRate || d.settings.defaultShareRate, hours: th.hours } : null;
        }).filter(Boolean);
      }
      // 兼容旧数据: 没有 teacherHours, 用绑定的小课老师
      const bindings = (stu.teacherBindings || []).filter(b => b.enrollType === 'private' || !b.enrollType);
      if (bindings.length) {
        return bindings.map(b => {
          const t = d.teachers.find(x=>x.id===b.teacherId);
          return t ? { id: t.id, name: t.name, rate: t.shareRate || d.settings.defaultShareRate, hours: stu.remainHours||0 } : null;
        }).filter(Boolean);
      }
      const all = (stu.teacherBindings || []).map(b => {
        const t = d.teachers.find(x=>x.id===b.teacherId);
        return t ? { id: t.id, name: t.name, rate: t.shareRate || d.settings.defaultShareRate, hours: stu.remainHours||0 } : null;
      }).filter(Boolean);
      return all.length ? all : d.teachers.map(t => ({ id: t.id, name: t.name, rate: t.shareRate || d.settings.defaultShareRate, hours: stu.remainHours||0 }));
    };

    // 初始教师列表 (过滤离职教师)
    const notDisabled = (x) => {
      const full = d.teachers.find(tt=>tt.id===x.id);
      return !full || full.status !== 'disabled';
    };
    const initTeachers = (preStudent ? getBoundTeachers(preStudent) : []).filter(notDisabled);
    const preTeacher = initTeachers.length ? initTeachers[0].id : (d.teachers.find(t=>t.status!=='disabled')?.id || '');

    const pf = s?.projectFees?.private || {};
    const initHours = initTeachers.length ? initTeachers[0].hours : 0;

    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">记录课时消耗</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="form-row-3">
          <div class="form-group">
            <label class="form-label">学生<span class="required">*</span></label>
            <select class="form-select" id="cf_student" onchange="App.onConsumeStudentChange()">
              ${privateStudents.map(s=>`<option value="${s.id}" ${preStudent===s.id?'selected':''}>${s.name} (剩${s.remainHours||0})</option>`).join('')}
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">小课科目</label>
            <select class="form-select" id="cf_subject" onchange="App.onConsumeSubjectChange()">
              ${s ? this.getPrivateSubjects(s).map(sub=>`<option value="${sub.subject}">${sub.subject} · ¥${sub.unitPrice}/课时 · 剩${sub.hours}</option>`).join('') : '<option value="小课">小课</option>'}
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">授课教师<span class="required">*</span></label>
            <select class="form-select" id="cf_teacher" onchange="App.updateConsumeRemaining()">
              ${initTeachers.map(t=>`<option value="${t.id}" ${preTeacher===t.id?'selected':''}>${t.name} (${t.rate}%) 剩${t.hours}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="form-row-3">
          <div class="form-group">
            <label class="form-label">消耗课时<span class="required">*</span></label>
            <input class="form-input" type="number" id="cf_hours" value="1" min="0.5" step="0.5">
          </div>
          <div class="form-group">
            <label class="form-label">单课时单价 (元)</label>
            <input class="form-input" type="number" id="cf_price" value="${pf.unitPrice||100}">
          </div>
          <div class="form-group">
            <label class="form-label">日期</label>
            <input class="form-input" type="date" id="cf_date" value="${today()}">
          </div>
        </div>
        <div class="highlight-box" id="cf_preview">填写后将显示课时费预览</div>
        <div class="form-group">
          <label class="form-label">备注</label>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px">
            ${NOTE_TAGS.map(tag=>`<button type="button" class="btn btn-secondary btn-sm" style="padding:2px 10px;font-size:12px" onclick="App.appendNote('cf_note','${tag}')">${tag}</button>`).join('')}
          </div>
          <input class="form-input" id="cf_note" placeholder="可选，点击上方标签快速填写">
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" data-close-modal>取消</button>
        <button class="btn btn-primary" onclick="App.saveConsume()">确认消课</button>
        <button class="btn btn-secondary" style="border-color:var(--primary);color:var(--primary)" onclick="App.saveConsume(true)" title="保存后继续记下一笔，不用重新打开">保存并记下一笔</button>
      </div>
    `);

    ['cf_hours','cf_price'].forEach(id => {
      const el = $('#'+id);
      if (el) el.oninput = () => this.updateConsumeRemaining();
    });
    this.updateConsumeRemaining();
  },

  onConsumeStudentChange() {
    const sid = $('#cf_student')?.value;
    if (!sid) return;
    const d = DB.get();
    const s = d.students.find(x=>x.id===sid);
    if (!s) return;
    // 获取该学生的老师+课时分配
    const ths = s.teacherHours || [];
    let teachers;
    if (ths.length) {
      teachers = ths.map(th => {
        const t = d.teachers.find(x=>x.id===th.teacherId);
        return t ? { id: t.id, name: t.name, rate: t.shareRate || d.settings.defaultShareRate, hours: th.hours } : null;
      }).filter(Boolean);
    } else {
      const bindings = (s.teacherBindings || []).filter(b => b.enrollType === 'private' || !b.enrollType);
      if (bindings.length) {
        teachers = bindings.map(b => {
          const t = d.teachers.find(x=>x.id===b.teacherId);
          return t ? { id: t.id, name: t.name, rate: t.shareRate || d.settings.defaultShareRate, hours: s.remainHours||0 } : null;
        }).filter(Boolean);
      } else {
        const all = (s.teacherBindings || []).map(b => {
          const t = d.teachers.find(x=>x.id===b.teacherId);
          return t ? { id: t.id, name: t.name, rate: t.shareRate || d.settings.defaultShareRate, hours: s.remainHours||0 } : null;
        }).filter(Boolean);
        teachers = all.length ? all : d.teachers.map(t => ({ id: t.id, name: t.name, rate: t.shareRate || d.settings.defaultShareRate, hours: s.remainHours||0 }));
      }
    }
    // 过滤离职教师 (离职后不可再消课)
    teachers = (teachers || []).filter(x => {
      const full = d.teachers.find(tt=>tt.id===x.id);
      return !full || full.status !== 'disabled';
    });
    const sel = $('#cf_teacher');
    if (sel) {
      sel.innerHTML = teachers.map(t => `<option value="${t.id}">${t.name} (${t.rate}%) 剩${t.hours}</option>`).join('');
    }
    // 更新科目下拉
    const subSel = $('#cf_subject');
    if (subSel) {
      const subs = this.getPrivateSubjects(s);
      subSel.innerHTML = subs.length
        ? subs.map(sub=>`<option value="${sub.subject}">${sub.subject} · ¥${sub.unitPrice}/课时 · 剩${sub.hours}</option>`).join('')
        : '<option value="小课">小课</option>';
    }
    this.onConsumeSubjectChange();
  },

  // 选择科目后: 自动带出该科目的老师和单价
  onConsumeSubjectChange() {
    const sid = $('#cf_student')?.value;
    const subj = $('#cf_subject')?.value;
    const s = DB.get().students.find(x=>x.id===sid);
    if (!s || !subj) { this.updateConsumeRemaining(); return; }
    const row = this.getPrivateSubjects(s).find(x => x.subject === subj) || null;
    if (row) {
      const tsel = $('#cf_teacher');
      if (tsel && row.teacherId) tsel.value = row.teacherId;
      const pe = $('#cf_price');
      if (pe && row.unitPrice) pe.value = row.unitPrice;
    }
    this.updateConsumeRemaining();
  },

  updateConsumeRemaining() {
    const sid = $('#cf_student')?.value;
    const tid = $('#cf_teacher')?.value;
    const hours = Number($('#cf_hours')?.value)||0;
    const price = Number($('#cf_price')?.value)||0;
    if (!sid || !tid) return;
    const s = DB.get().students.find(x=>x.id===sid);
    const t = DB.get().teachers.find(x=>x.id===tid);
    if (!s || !t) return;
    // 从该老师的分配课时中扣减
    const teacherHours = this.getTeacherHours(s, tid);
    const remain = teacherHours - hours;
    const fee = hours * price * (t.shareRate||DB.get().settings.defaultShareRate) / 100;
    const el = $('#cf_preview');
    if (el) el.innerHTML = `
      ${t.name} 课时: <strong>${teacherHours}</strong> → 消耗后 <strong style="color:${remain<0?'var(--danger)':'var(--success)'}">${remain}</strong> |
      教师课时费: <strong>${fmtMoney(fee)}</strong> = ${hours} × ${fmtMoney(price)} × ${t.shareRate||DB.get().settings.defaultShareRate}%
    `;
  },

  /* ---- 操作日志 ---- */
  // 设备名: localStorage 本机保存 (不随云端同步, 每台设备各自命名)
  getDeviceName() {
    let name = localStorage.getItem('bozhi_device_name');
    if (name) return name;
    const ua = navigator.userAgent;
    let dev = '未知设备', browser = '';
    if (/iPhone/.test(ua)) dev = 'iPhone';
    else if (/iPad/.test(ua)) dev = 'iPad';
    else if (/Android/.test(ua)) dev = 'Android';
    else if (/Macintosh/.test(ua)) dev = 'Mac';
    else if (/Windows/.test(ua)) dev = 'Windows';
    else if (/Linux/.test(ua)) dev = 'Linux';
    if (/MicroMessenger/.test(ua)) browser = '微信';
    else if (/Edg\//.test(ua)) browser = 'Edge';
    else if (/Chrome\//.test(ua)) browser = 'Chrome';
    else if (/Safari\//.test(ua)) browser = 'Safari';
    else if (/Firefox\//.test(ua)) browser = 'Firefox';
    name = browser ? `${dev}·${browser}` : dev;
    localStorage.setItem('bozhi_device_name', name);
    return name;
  },

  // 当前操作来源: 管理端 / 教师分享端(带教师名)
  logSource() {
    if (this.shareMode && this.shareTeacherId) {
      const t = DB.get().teachers.find(x=>x.id===this.shareTeacherId);
      return `share:${t?t.name:'未知教师'}`;
    }
    return 'admin';
  },

  // 记录操作日志 (写内存后立即落盘并触发云端同步, 不依赖业务代码的 persist 顺序)
  addLog(action) {
    try {
      const d = DB.get();
      d.logs.unshift({
        id: uid(),
        ts: new Date().toISOString(),
        device: this.getDeviceName(),
        source: this.logSource(),
        action,
      });
      if (d.logs.length > 500) d.logs.length = 500;  // 上限500条
      DB.persist();  // 立即保存到本机并排队推送云端 (防抖)
    } catch (e) { /* 日志失败不影响业务 */ }
  },

  /* ---- 发薪确认 + 月份锁定 ---- */
  isMonthLocked(m) {
    return (DB.get().confirmedMonths || []).includes(m);
  },
  // 统一守卫: 该月已确认发薪时拦截修改操作
  guardMonth(m) {
    if (this.isMonthLocked(m)) {
      toast(`⚠️ ${m} 已确认发薪并锁定，如需修改请先在「工资结算」页解锁`, 'warning');
      return false;
    }
    return true;
  },
  confirmMonth(m) {
    if (this.isMonthLocked(m)) return;
    const total = DB.get().teachers.reduce((s,t)=>s+this.calcTeacherSalary(t,m).total,0);
    if (!confirm(`确认 ${m} 月已发薪？\n\n工资合计: ${fmtMoney(total)}\n\n确认后该月的工资参数、考勤将被锁定，不可再修改（解锁后才能改）。`)) return;
    const d = DB.get();
    if (!d.confirmedMonths) d.confirmedMonths = [];
    d.confirmedMonths.push(m);
    this.addLog('确认发薪并锁定: ' + m);
    DB.persist();
    toast(`${m} 已确认发薪 🔒`);
    this.render();
  },
  unlockMonth(m) {
    if (!confirm(`解锁 ${m} 月？解锁后该月的工资和考勤恢复可修改，修改后请重新确认发薪。`)) return;
    const d = DB.get();
    d.confirmedMonths = (d.confirmedMonths||[]).filter(x=>x!==m);
    this.addLog('解锁发薪月份: ' + m);
    DB.persist();
    toast(`${m} 已解锁`);
    this.render();
  },

  /* ====================================================================
   *  视图: 操作日志
   * ================================================================== */
  viewLogs() {
    const d = DB.get();
    const filter = this.state.logFilter || '';
    let logs = d.logs || [];
    if (filter === 'admin') logs = logs.filter(l => l.source === 'admin');
    else if (filter === 'share') logs = logs.filter(l => (l.source||'').startsWith('share:'));
    const rows = logs.slice(0, 300).map(l => {
      const isShare = (l.source||'').startsWith('share:');
      return `<tr>
        <td style="white-space:nowrap">${new Date(l.ts).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})}</td>
        <td>${l.device||'-'}</td>
        <td>${isShare?`<span class="tag tag-cyan">${(l.source||'').slice(6)}</span>`:'<span class="tag tag-orange">管理端</span>'}</td>
        <td>${l.action||''}</td>
      </tr>`;
    }).join('');
    return `
      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon"></span>操作日志</div>
          <div style="display:flex;gap:8px">
            <button class="btn btn-secondary btn-sm" onclick="App.exportLogsCsv()">⬇️ 导出</button>
          </div>
        </div>
        <div class="toolbar">
          <select class="filter-select" onchange="App.state.logFilter=this.value; App.render()">
            <option value="">全部来源</option>
            <option value="admin" ${filter==='admin'?'selected':''}>仅管理端</option>
            <option value="share" ${filter==='share'?'selected':''}>仅教师端</option>
          </select>
          <div style="margin-left:auto;font-size:12px;color:var(--text-light)">共 ${logs.length} 条 (最多保留500条) · 本机设备名: ${this.getDeviceName()}</div>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>时间</th><th>设备</th><th>来源</th><th>操作内容</th></tr></thead>
            <tbody>${rows || `<tr><td colspan="4" class="table-empty">暂无日志</td></tr>`}</tbody>
          </table>
        </div>
      </div>
    `;
  },

  exportLogsCsv() {
    const d = DB.get();
    const lines = [['时间','设备','来源','操作内容'].join(',')];
    (d.logs||[]).forEach(l => {
      lines.push([
        new Date(l.ts).toLocaleString('zh-CN'),
        `"${(l.device||'').replace(/"/g,'""')}"`,
        `"${(l.source||'').replace(/"/g,'""')}"`,
        `"${(l.action||'').replace(/"/g,'""')}"`,
      ].join(','));
    });
    const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `操作日志_${today()}.csv`;
    a.click();
    this.addLog('导出操作日志');
    toast('已导出');
  },

  // 备注快捷标签: 追加到输入框
  appendNote(inputId, tag) {
    const el = $('#'+inputId);
    if (!el) return;
    const cur = el.value.trim();
    el.value = cur ? (cur.includes(tag) ? cur : cur + ' ' + tag) : tag;
    el.focus();
  },

  saveConsume(keepOpen=false) {
    const sid = $('#cf_student').value;
    const tid = $('#cf_teacher').value;
    const hours = Number($('#cf_hours').value)||0;
    const price = Number($('#cf_price').value)||0;
    const date = $('#cf_date').value;
    const note = $('#cf_note').value.trim();

    if (hours <= 0) { toast('请填写正确的课时数', 'error'); return; }
    const d = DB.get();
    const s = d.students.find(x=>x.id===sid);
    if (!s) return;
    const subject = $('#cf_subject')?.value || '小课';
    // 检查该科目/老师的课时
    const teacherHours = this.getTeacherHours(s, tid);
    if (teacherHours < hours) { toast(`${d.teachers.find(x=>x.id===tid)?.name} 的剩余课时不足 (${teacherHours})`, 'error'); return; }

    // 从该科目的分配课时中扣减
    if (!s.teacherHours) s.teacherHours = [];
    const th = this.findSubjectRow(s, tid, subject);
    if (th) {
      th.subject = th.subject || subject;
      th.unitPrice = th.unitPrice ?? price;
      th.hours -= hours;
    } else {
      // 兼容旧数据: 创建 teacherHours
      s.teacherHours.push({ id: uid(), teacherId: tid, subject, unitPrice: price, hours: (s.remainHours||0) - hours });
    }
    // 更新汇总 remainHours
    s.remainHours = (s.teacherHours || []).reduce((sum, x) => sum + (x.hours||0), 0);

    const log = {
      id: uid(),
      studentId: sid,
      teacherId: tid,
      hours, unitPrice: price, subject,
      date: new Date(date).toISOString(),   // 上课时间 (可补录历史日期)
      createdAt: new Date().toISOString(),  // 操作时间 (实际记录时刻)
      remainAfter: teacherHours - hours,
      note,
    };
    d.hourLogs.push(log);
    DB.persist();
    const tName = d.teachers.find(x=>x.id===tid)?.name || '';
    this.addLog(`管理端消课: ${s.name} · ${tName} · ${hours}课时${note?' · '+note:''}`);

    if (keepOpen) {
      // 批量连续消课: 保留学生/教师/单价, 清空课时和备注, 日期重置今天
      $('#cf_hours').value = '1';
      $('#cf_note').value = '';
      $('#cf_date').value = today();
      const remain = this.getTeacherHours(s, tid);
      toast(`已记录 ${s.name} 消课 ${hours} 课时 · ${tName}剩余 ${remain} 课时`);
      this.updateConsumeRemaining();
    } else {
      this.closeModal();
      toast(`已记录 ${s.name} 消课 ${hours} 课时`);
      this.render();
    }
  },

  delHourLog(id) {
    const d = DB.get();
    const log0 = d.hourLogs.find(x=>x.id===id);
    if (log0) {
      const logMonth = new Date(log0.date).toISOString().slice(0,7);
      if (this.isMonthLocked(logMonth)) { toast(`该消课记录所属月份 ${logMonth} 已确认发薪并锁定，请先解锁`, 'warning'); return; }
    }
    if (!confirm('确认删除该消课记录？课时会退回给对应老师。')) return;
    const log = d.hourLogs.find(x=>x.id===id);
    if (!log) return;
    const s = d.students.find(x=>x.id===log.studentId);
    if (s) {
      // 课时退回给该老师
      if (!s.teacherHours) s.teacherHours = [];
      const th = this.findSubjectRow(s, log.teacherId, log.subject);
      if (th) {
        th.hours += log.hours;
      } else {
        s.teacherHours.push({ id: uid(), teacherId: log.teacherId, subject: log.subject||'小课', unitPrice: log.unitPrice||0, hours: log.hours });
      }
      s.remainHours = (s.teacherHours || []).reduce((sum, x) => sum + (x.hours||0), 0);
    }
    d.hourLogs = d.hourLogs.filter(x=>x.id!==id);
    this.addLog('删除消课记录 (课时已退回)');
    DB.persist();
    toast('已删除, 课时已退回');
    this.render();
  },

  /* ---- 修改已消课记录 ---- */
  openHourLogEdit(id) {
    const d = DB.get();
    const log = d.hourLogs.find(x=>x.id===id);
    if (!log) return;
    const logMonth = new Date(log.date).toISOString().slice(0,7);
    if (this.isMonthLocked(logMonth)) { toast(`该记录所属月份 ${logMonth} 已确认发薪并锁定，请先解锁`, 'warning'); return; }
    const s = d.students.find(x=>x.id===log.studentId);
    if (!s) { toast('原学生已被删除，无法修改', 'error'); return; }
    // 该学生可选教师 (在职优先)
    const teacherOpts = d.teachers.map(t =>
      `<option value="${t.id}" ${t.id===log.teacherId?'selected':''}>${t.name}${t.status==='disabled'?' (已离职)':''}</option>`
    ).join('');
    const dateStr = new Date(log.date).toISOString().slice(0,10);
    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">修改消课记录 · ${s.name}</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="form-row-3">
          <div class="form-group">
            <label class="form-label">消耗课时</label>
            <input class="form-input" type="number" id="hl_hours" value="${log.hours}" min="0.5" step="0.5">
          </div>
          <div class="form-group">
            <label class="form-label">单课时单价 (元)</label>
            <input class="form-input" type="number" id="hl_price" value="${log.unitPrice}">
          </div>
          <div class="form-group">
            <label class="form-label">日期</label>
            <input class="form-input" type="date" id="hl_date" value="${dateStr}">
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">授课教师 <span class="hint">更换教师会从新教师的分配课时中扣减</span></label>
          <select class="form-select" id="hl_teacher">${teacherOpts}</select>
        </div>
        <div class="form-group">
          <label class="form-label">备注</label>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px">
            ${NOTE_TAGS.map(tag=>`<button type="button" class="btn btn-secondary btn-sm" style="padding:2px 10px;font-size:12px" onclick="App.appendNote('hl_note','${tag}')">${tag}</button>`).join('')}
          </div>
          <input class="form-input" id="hl_note" value="${(log.note||'').replace(/"/g,'&quot;')}">
        </div>
        <div class="form-hint">保存后自动重新计算各教师的剩余课时，原记录的课时会先退回再重新扣减。</div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" data-close-modal>取消</button>
        <button class="btn btn-primary" onclick="App.saveHourLogEdit('${id}')">保存修改</button>
      </div>
    `);
  },

  saveHourLogEdit(id) {
    const d = DB.get();
    const log = d.hourLogs.find(x=>x.id===id);
    if (!log) return;
    const s = d.students.find(x=>x.id===log.studentId);
    if (!s) { toast('原学生已被删除', 'error'); return; }
    const newHours = Number($('#hl_hours').value)||0;
    const newPrice = Number($('#hl_price').value)||0;
    const newDate = $('#hl_date').value;
    const newTid = $('#hl_teacher').value;
    const newNote = $('#hl_note').value.trim();
    if (newHours <= 0) { toast('请填写正确的课时数', 'error'); return; }

    if (!s.teacherHours) s.teacherHours = [];
    // 1) 回退旧记录: 课时退回旧科目
    const oldTh = this.findSubjectRow(s, log.teacherId, log.subject);
    if (oldTh) oldTh.hours += log.hours;
    else s.teacherHours.push({ id: uid(), teacherId: log.teacherId, subject: log.subject||'小课', unitPrice: log.unitPrice||0, hours: log.hours });
    // 2) 校验新教师/科目余量并扣减
    const newTh = this.findSubjectRow(s, newTid, log.subject);
    const newAvail = newTh ? newTh.hours : this.getTeacherHours(s, newTid);
    if (newAvail < newHours) {
      // 余额不足: 回滚 restore, 保持原状
      const backTh = this.findSubjectRow(s, log.teacherId, log.subject);
      if (backTh) backTh.hours -= log.hours;
      s.remainHours = (s.teacherHours||[]).reduce((sum,x)=>sum+(x.hours||0), 0);
      toast(`该科目剩余课时不足 (仅剩 ${newAvail})`, 'error');
      return;
    }
    if (newTh) newTh.hours -= newHours;
    else s.teacherHours.push({ id: uid(), teacherId: newTid, subject: log.subject||'小课', unitPrice: newPrice, hours: -newHours });
    // 3) 更新记录
    log.hours = newHours;
    log.unitPrice = newPrice;
    log.date = new Date(newDate).toISOString();
    log.teacherId = newTid;
    log.note = newNote;
    log.remainAfter = this.getTeacherHours(s, newTid);
    // 4) 汇总
    s.remainHours = (s.teacherHours || []).reduce((sum, x) => sum + (x.hours||0), 0);
    const tName = d.teachers.find(x=>x.id===newTid)?.name || '';
    this.addLog(`修改消课记录: ${s.name} · ${tName} · ${newHours}课时${newNote?' · '+newNote:''}`);
    DB.persist();
    this.closeModal();
    toast('消课记录已修改, 剩余课时已重算');
    this.render();
  },

  /* 快速消课面板 (dashboard入口) */
  openConsumePanel() {
    this.view = 'hours';
    this.render();
  },

  /* ====================================================================
   *  视图: 收支总览
   * ================================================================== */
  viewFinance() {
    const d = DB.get();
    const month = this.state.currentMonth;
    const monthPays = d.payments.filter(p => p.date.startsWith(month));
    const income = monthPays.reduce((s,p)=>s+(Number(p.amount)||0),0);
    const salary = d.teachers.reduce((s,t)=>s+this.calcTeacherSalary(t,month).total,0);
    const net = income - salary;

    // 学生缴费列表
    return `
      <div class="stats-grid">
        ${this.statCard('green','💰', fmtMoney(income), '本月收入', `${monthPays.length} 笔`)}
        ${this.statCard('red','💸', fmtMoney(salary), '本月工资', `${d.teachers.length} 名教师`)}
        ${this.statCard(net>=0?'blue':'orange','📊', fmtMoney(net), '本月结余', net>=0?'盈利':'亏损')}
        ${this.statCard('purple','📋', fmtMoney(d.payments.reduce((s,p)=>s+p.amount,0)), '累计收入', '全部月份')}
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon"></span>${month} 缴费明细</div>
          <button class="btn btn-primary btn-sm" onclick="App.openPaymentForm()">+ 登记缴费</button>
        </div>
        ${monthPays.length ? `
          <div class="table-wrap">
            <table>
              <thead><tr><th>日期</th><th>学生</th><th>项目</th><th>金额</th><th>方式</th><th>备注</th><th>操作</th></tr></thead>
              <tbody>
                ${monthPays.slice().reverse().map(p => {
                  const s = d.students.find(x=>x.id===p.studentId);
                  const etype = ENROLL_TYPES.find(x=>x.key===p.enrollType);
                  return `<tr>
                    <td>${fmtDate(p.date)}</td>
                    <td>${s?s.name:'已删除'}</td>
                    <td>${etype ? `<span class="tag ${etype.cls}">${etype.label}</span>` : (p.enrollType||'-')}</td>
                    <td><strong style="color:var(--success)">${fmtMoney(p.amount)}</strong></td>
                    <td><span class="tag ${p.mode==='monthly'?'tag-blue':'tag-green'}">${PAY_MODES.find(m=>m.key===p.mode)?.label||'-'}</span></td>
                    <td>${p.note||'-'}</td>
                    <td><button class="btn btn-ghost btn-sm" style="color:var(--danger)" onclick="App.delPayment('${p.id}')">删除</button></td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        ` : `<div class="empty-state"><div class="empty-state-icon">💰</div><div class="empty-state-text">本月暂无缴费</div></div>`}
      </div>
    `;
  },

  openPaymentForm() {
    const d = DB.get();
    if (!d.students.length) { toast('请先添加学生', 'warning'); return; }
    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">登记缴费</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">学生<span class="required">*</span></label>
            <select class="form-select" id="pf_student" onchange="App.updatePaymentDefault()">
              ${d.students.map(s=>`<option value="${s.id}">${s.name} (${s.grade||'-'})</option>`).join('')}
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">缴费项目<span class="required">*</span></label>
            <select class="form-select" id="pf_enrollType" onchange="App.updatePaymentDefault()">
              ${ENROLL_TYPES.map(t=>`<option value="${t.key}">${t.label}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">金额 (元)<span class="required">*</span></label>
            <input class="form-input" type="number" id="pf_amount" value="0">
          </div>
          <div class="form-group">
            <label class="form-label">缴费方式</label>
            <select class="form-select" id="pf_mode">
              ${PAY_MODES.map(m=>`<option value="${m.key}">${m.label}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">日期</label>
            <input class="form-input" type="date" id="pf_date" value="${today()}">
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">备注</label>
          <input class="form-input" id="pf_note" placeholder="如: 7月晚辅导学费">
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" data-close-modal>取消</button>
        <button class="btn btn-primary" onclick="App.savePayment()">保存</button>
      </div>
    `);
    this.updatePaymentDefault();
  },

  updatePaymentDefault() {
    const sid = $('#pf_student')?.value;
    const etype = $('#pf_enrollType')?.value;
    if (!sid) return;
    const s = DB.get().students.find(x=>x.id===sid);
    if (!s) return;
    const pf = s.projectFees?.[etype] || {};
    const modeEl = $('#pf_mode');
    const amtEl = $('#pf_amount');
    // 根据项目自动填费用
    if (amtEl && (!amtEl.value || amtEl.value === '0')) {
      amtEl.value = pf.monthly || pf.oneTime || 0;
    }
    // 有月费默认按月, 只有一次性费用默认一次性
    if (modeEl) {
      if (pf.monthly && !pf.oneTime) modeEl.value = 'monthly';
      else if (!pf.monthly && pf.oneTime) modeEl.value = 'one_time';
    }
    // 更新该学生的项目列表
    const typeSel = $('#pf_enrollType');
    if (typeSel && s.enrollTypes) {
      // 保留当前选中项, 重新生成选项(仅显示学生报名的类型)
      const curVal = typeSel.value;
      typeSel.innerHTML = (s.enrollTypes||[]).map(t => {
        const f = ENROLL_TYPES.find(x=>x.key===t);
        return f ? `<option value="${t}" ${curVal===t?'selected':''}>${f.label}</option>` : '';
      }).join('');
    }
  },

  savePayment() {
    const sid = $('#pf_student').value;
    const amount = Number($('#pf_amount').value)||0;
    const mode = $('#pf_mode').value;
    const enrollType = $('#pf_enrollType').value;
    const date = $('#pf_date').value;
    const note = $('#pf_note').value.trim();
    if (amount <= 0) { toast('请填写正确金额', 'error'); return; }
    if (!enrollType) { toast('请选择缴费项目', 'error'); return; }
    const d = DB.get();
    d.payments.push({
      id: uid(),
      studentId: sid,
      amount, mode,
      enrollType,
      date: new Date(date).toISOString(),
      note,
    });
    this.addLog('登记缴费: ' + amount + '元');
    DB.persist();
    this.closeModal();
    toast('缴费已登记');
    this.render();
  },

  delPayment(id) {
    if (!confirm('确认删除该缴费记录？')) return;
    const d = DB.get();
    d.payments = d.payments.filter(x=>x.id!==id);
    this.addLog('删除缴费记录');
    DB.persist();
    toast('已删除');
    this.render();
  },

  /* ====================================================================
   *  视图: 系统设置
   * ================================================================== */
  viewSettings() {
    const s = DB.get().settings;
    const d = DB.get();
    return `
      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon"></span>系统设置</div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">机构名称</label>
            <input class="form-input" id="set_orgname" value="${s.orgName}">
          </div>
          <div class="form-group">
            <label class="form-label">默认分成比例 (%)<span class="hint">教师默认拿多少</span></label>
            <input class="form-input" type="number" id="set_share" value="${s.defaultShareRate}" min="0" max="100">
          </div>
        </div>
        <button class="btn btn-primary" onclick="App.saveSettings()">保存设置</button>
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon"></span>📅 项目日期范围</div>
        </div>
        <div class="highlight-box">
          设置各项目的有效日期范围。空着表示全年有效。<br>
          考勤只会标记<strong>日期范围内且匹配工作日/休息日</strong>的日期。
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">晚辅导日期范围 <span class="hint">仅工作日生效</span></label>
            <div style="display:flex;gap:8px;align-items:center">
              <input class="form-input" type="date" id="set_evening_start" value="${s.eveningDateStart||''}" style="flex:1">
              <span>至</span>
              <input class="form-input" type="date" id="set_evening_end" value="${s.eveningDateEnd||''}" style="flex:1">
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">寒暑期班日期范围 <span class="hint">仅工作日生效</span></label>
            <div style="display:flex;gap:8px;align-items:center">
              <input class="form-input" type="date" id="set_summer_start" value="${s.summerDateStart||''}" style="flex:1">
              <span>至</span>
              <input class="form-input" type="date" id="set_summer_end" value="${s.summerDateEnd||''}" style="flex:1">
            </div>
          </div>
        </div>
        <div class="form-hint" style="margin-top:8px">
          💡 例如暑假班设为 2026-07-01 至 2026-08-31，则只在这段时间内标记工作日出勤，周末和范围外的日期不参与考勤。
        </div>
        <button class="btn btn-primary" onclick="App.saveSettings()">保存日期范围</button>
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon" style="background:#0ea5e9"></span>📜 操作日志</div>
        </div>
        <div class="highlight-box">
          所有增删改操作（学生/教师/缴费/消课/工资/考勤/设置）都会记录<strong>时间、设备、来源和内容</strong>，最多保留 500 条，可在「操作日志」页面查看和导出。
        </div>
        <div class="form-group">
          <label class="form-label">本机设备名称 <span class="hint">仅本设备生效，日志中显示，便于区分哪台手机/电脑</span></label>
          <div style="display:flex;gap:8px">
            <input class="form-input" id="set_device_name" value="${this.getDeviceName()}" placeholder="如：前台电脑 / 校长手机" style="flex:1">
            <button class="btn btn-primary" onclick="App.saveDeviceName()">保存</button>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon" style="background:#9333ea"></span>☁️ 云端同步 (Supabase)</div>
          ${DB.getCloudConfig().enabled ? '<span class="tag tag-green">已启用</span>' : '<span class="tag tag-gray">未启用</span>'}
        </div>
        <div class="highlight-box">
          📌 启用后，所有数据（学生/教师/缴费/消课/工资）实时同步到云端，<strong>电脑、手机、教师分享端跨设备互通</strong>。<br>
          需要先去 <a href="https://supabase.com" target="_blank" style="color:var(--primary)">supabase.com</a> 免费注册一个项目，填入下方信息即可。
        </div>
        <div class="form-group">
          <label class="form-label">Project URL <span class="hint">形如 https://xxxx.supabase.co</span></label>
          <input class="form-input" id="cloud_url" value="${DB.getCloudConfig().url||''}" placeholder="https://xxxx.supabase.co">
        </div>
        <div class="form-group">
          <label class="form-label">anon public key <span class="hint">Project Settings → API → anon public</span></label>
          <input class="form-input" id="cloud_key" value="${DB.getCloudConfig().key||''}" placeholder="eyJhbGciOi..." style="font-size:11px">
        </div>
        <div class="form-hint" style="margin-bottom:12px">
          ⚠️ 填好后请先点击「创建数据表」按钮（只需一次），再点「保存并启用」。
        </div>
        <div class="data-actions">
          <button class="btn btn-secondary" onclick="App.cloudCreateTable()">🛠️ 创建数据表</button>
          <button class="btn btn-primary" onclick="App.saveCloudConfig()">💾 保存并启用</button>
          <button class="btn btn-secondary" onclick="App.cloudSyncNow()">🔄 立即同步</button>
          ${DB.getCloudConfig().enabled ? '<button class="btn btn-danger" onclick="App.disableCloud()">禁用云端</button>' : ''}
        </div>
        <div class="form-hint" style="margin-top:12px">
          ${DB.getCloudConfig().enabled ? '✅ 已启用。每次修改数据会自动推送云端（防抖800ms），打开页面会自动拉取最新数据。' : '未启用时，数据仅存本地浏览器。'}
        </div>

        ${DB.getCloudConfig().enabled ? `
          <hr class="divider">
          <div style="font-weight:600;font-size:13px;margin-bottom:10px">🔗 管理员共享链接</div>
          <div class="form-hint" style="margin-bottom:10px">
            把这个链接发给其他管理员，打开后自动连接云端、拉取数据，无需再手动配置。
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <input class="form-input" readonly id="admin_share_link" value="${location.origin + location.pathname + location.search}#admin=1&c=${btoa(unescape(encodeURIComponent(JSON.stringify({u:DB.getCloudConfig().url,k:DB.getCloudConfig().key}))))}" style="font-size:11px;flex:1;min-width:200px" onclick="this.select()">
            <button class="btn btn-primary btn-sm" onclick="App.copyAdminLink()">📋 复制链接</button>
          </div>
        ` : ''}
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon"></span>导出 Excel</div>
        </div>
        <div class="data-actions">
          <button class="btn btn-secondary" onclick="App.exportExcel('students')">📋 学生数据</button>
          <button class="btn btn-secondary" onclick="App.exportExcel('teachers')">🧑‍🏫 教师数据</button>
          <button class="btn btn-secondary" onclick="App.exportExcel('payments')">💰 缴费记录</button>
          <button class="btn btn-secondary" onclick="App.exportExcel('hours')">⏱️ 消课记录</button>
          <button class="btn btn-secondary" onclick="App.exportExcel('attendance')">📅 考勤记录</button>
          <button class="btn btn-secondary" onclick="App.exportExcel('salary')">💸 工资结算</button>
          <button class="btn btn-primary" onclick="App.exportExcel('all')">📦 全部导出</button>
        </div>
        <div class="form-hint" style="margin-top:12px">
          点击按钮即可导出对应 Excel 文件 (.xlsx)。"全部导出"会把所有数据汇总到一个多 Sheet 工作簿。
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon"></span>数据备份</div>
        </div>
        <div class="data-actions">
          <button class="btn btn-secondary" onclick="App.exportData()">⬇️ 导出 JSON 备份</button>
          <button class="btn btn-secondary" onclick="App.importData()">⬆️ 导入 JSON</button>
          <input type="file" id="importFile" accept=".json" style="display:none" onchange="App.handleImport(this)">
          <button class="btn btn-danger" onclick="App.resetData()">🗑️ 重置全部数据</button>
        </div>
        <div class="form-hint" style="margin-top:12px">
          数据存储在浏览器本地 (localStorage), 同一浏览器/域名下电脑和手机端可共享。建议定期导出备份。
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon"></span>数据统计</div>
        </div>
        <div class="info-list">
          <div class="info-item"><span class="info-label">学生总数</span><span class="info-value">${d.students.length}</span></div>
          <div class="info-item"><span class="info-label">教师总数</span><span class="info-value">${d.teachers.length}</span></div>
          <div class="info-item"><span class="info-label">缴费记录</span><span class="info-value">${d.payments.length} 条</span></div>
          <div class="info-item"><span class="info-label">消课记录</span><span class="info-value">${d.hourLogs.length} 条</span></div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon"></span>关于</div>
        </div>
        <div style="font-size:13px;color:var(--text-light);line-height:1.8">
          <strong>博智托管管理工作台</strong> v2.0<br>
          功能涵盖: 学生管理 / 教师管理 / 工资结算 / 课时消耗 / 收支总览 / 教师消课分享 / Excel 导出 / 云端同步<br>
          适配设备: 🖥️ 电脑 / 📱 H5 移动端<br>
          数据互通: 本地存储 + Supabase 云端同步, 跨设备实时互通
        </div>
      </div>
    `;
  },

  saveDeviceName() {
    const name = $('#set_device_name').value.trim() || this.getDeviceName();
    localStorage.setItem('bozhi_device_name', name);
    this.addLog('修改本机设备名称: ' + name);
    DB.persist();  // 让日志随同步分发
    toast('设备名称已保存');
    this.render();
  },

  saveSettings() {
    const d = DB.get();
    d.settings.orgName = $('#set_orgname').value.trim() || '博智托管';
    d.settings.defaultShareRate = Number($('#set_share').value)||60;
    d.settings.eveningDateStart = $('#set_evening_start')?.value || '';
    d.settings.eveningDateEnd = $('#set_evening_end')?.value || '';
    d.settings.summerDateStart = $('#set_summer_start')?.value || '';
    d.settings.summerDateEnd = $('#set_summer_end')?.value || '';
    this.addLog('修改系统设置');
    DB.persist();
    toast('设置已保存');
    this.render();
  },

  /* ---- 云端同步相关 ---- */
  async cloudCreateTable() {
    const url = $('#cloud_url')?.value.trim();
    const key = $('#cloud_key')?.value.trim();
    if (!url || !key) { toast('请先填写 URL 和 key', 'error'); return; }
    toast('正在创建数据表...', 'info');
    const sql = `CREATE TABLE IF NOT EXISTS bozhi_data (
  id TEXT PRIMARY KEY,
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE bozhi_data ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "public all" ON bozhi_data;
CREATE POLICY "public all" ON bozhi_data FOR ALL USING (true) WITH CHECK (true);
INSERT INTO bozhi_data (id, payload, updated_at)
VALUES ('main', '{"students":[],"teachers":[],"hourLogs":[],"payments":[],"teacherShares":[],"settings":{"orgName":"博智托管","defaultShareRate":60}}'::jsonb, NOW())
ON CONFLICT (id) DO NOTHING;`;
    // Supabase 新版没有 exec_sql RPC, 所以直接弹出 SQL 让用户手动执行
    this.showSqlHelp(url, key, sql, true);
  },

  showSqlHelp(url, key, sql, isCreateTable=false) {
    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">${isCreateTable?'🛠️ 创建数据表':'📋 SQL 指引'}</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="highlight-box">
          <strong>操作步骤：</strong><br>
          1. 打开 <a href="${url.replace('/rest/v1','')}" target="_blank" style="color:var(--primary)">Supabase Dashboard</a><br>
          2. 左侧菜单点「SQL Editor」<br>
          3. 点「New query」新建查询<br>
          4. 粘贴下方 SQL，点「Run」执行<br>
          5. 看到 Success 后，回到这里点「💾 保存并启用」
        </div>
        <textarea class="form-textarea" readonly style="min-height:240px;font-family:monospace;font-size:12px;background:#1e293b;color:#86efac;padding:12px;border-radius:8px" onclick="this.select()">${sql}</textarea>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" data-close-modal>关闭</button>
        <button class="btn btn-primary" onclick="navigator.clipboard.writeText(\`${sql.replace(/`/g,'\\`')}\`).then(()=>toast('SQL已复制, 去Supabase执行'))">📋 复制 SQL</button>
      </div>
    `);
  },

  async saveCloudConfig() {
    const url = $('#cloud_url')?.value.trim();
    const key = $('#cloud_key')?.value.trim();
    if (!url || !key) { toast('请填写完整', 'error'); return; }
    // 简单验证 URL
    try { new URL(url); } catch { toast('URL 格式不正确', 'error'); return; }

    DB.setCloudConfig({ url, key, enabled: true });
    toast('云端同步已启用, 正在上传数据...');
    // 立即推送一次
    const r = await DB.cloudPush();
    if (r.ok) {
      toast('数据已上传云端, 跨设备同步生效', 'success');
      localStorage.setItem('bozhi_trustee_last_sync', new Date().toISOString());
    } else {
      toast('上传失败: 请先点「创建数据表」', 'error');
    }
    this.render();
  },

  async cloudSyncNow() {
    const cfg = DB.getCloudConfig();
    if (!cfg.enabled) { toast('请先保存并启用云端', 'warning'); return; }
    toast('正在拉取云端数据...', 'info');
    const r = await DB.cloudPull();
    if (r.ok) {
      toast('同步成功', 'success');
      this.render();
    } else {
      toast('拉取失败: ' + (r.reason || r.error || '未知错误') + ', 尝试推送...', 'warning');
      const r2 = await DB.cloudPush();
      if (r2.ok) toast('已推送本地数据到云端', 'success');
      else toast('推送也失败: ' + (r2.error || ''), 'error');
    }
  },

  disableCloud() {
    if (!confirm('禁用云端同步？本地数据保留, 但不再自动同步。')) return;
    DB.clearCloudConfig();
    toast('已禁用云端同步');
    this.render();
  },

  copyAdminLink() {
    const link = $('#admin_share_link').value;
    navigator.clipboard.writeText(link).then(() => toast('管理员链接已复制'));
  },

  exportData() {
    this.addLog('导出 JSON 备份');
    const data = JSON.stringify(DB.get(), null, 2);
    const blob = new Blob([data], {type:'application/json'});
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `博智托管_数据备份_${today()}.json`;
    a.click();
    toast('已导出');
  },

  importData() {
    $('#importFile').click();
  },

  handleImport(input) {
    const file = input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const obj = JSON.parse(e.target.result);
        if (!obj.students || !obj.teachers) throw new Error('格式不对');
        if (!confirm('导入将覆盖现有数据, 确认继续？')) return;
        localStorage.setItem('bozhi_trustee_data_v1', JSON.stringify(obj));
        DB.load();
        toast('导入成功');
        this.render();
      } catch (err) {
        toast('文件格式错误: ' + err.message, 'error');
      }
    };
    reader.readAsText(file);
  },

  resetData() {
    if (!confirm('⚠️ 确认重置全部数据？此操作不可恢复！')) return;
    if (!confirm('再次确认: 所有学生、教师、缴费、课时记录将被清空！')) return;
    DB.reset();
    toast('已重置');
    this.render();
  },

  /* ====================================================================
   *  模态框
   * ================================================================== */
  openModal(html, size='') {
    const root = $('#modalRoot');
    root.innerHTML = `<div class="modal-overlay" onclick="if(event.target===this)App.closeModal()"><div class="modal ${size}">${html}</div></div>`;
    document.body.style.overflow = 'hidden';
  },

  closeModal() {
    $('#modalRoot').innerHTML = '';
    document.body.style.overflow = '';
  },

  /* ====================================================================
   *  教师消课分享模式 (独立视图, 数据隔离)
   * ================================================================== */
  viewShareConsume() {
    const d = DB.get();
    // shareTeacherId 为 null = 正在从云端拉取数据
    if (!this.shareTeacherId) {
      const cloudOn = DB.getCloudConfig().enabled;
      if (!cloudOn) {
        return `<div class="empty-state" style="padding:80px 20px">
          <div class="empty-state-icon" style="font-size:56px">🔒</div>
          <div style="font-size:16px;font-weight:600;margin:12px 0 6px">无法访问</div>
          <div style="color:var(--text-light);max-width:360px;margin:0 auto 16px">
            此分享链接需要云端同步支持，但当前未配置云端。<br>请联系管理员开启云端同步后重试。
          </div>
          <button class="btn btn-primary" onclick="location.hash=''">返回工作台</button>
        </div>`;
      }
      return `<div class="empty-state" style="padding:80px 20px">
        <div style="font-size:40px;animation:spin 1s linear infinite;display:inline-block">⏳</div>
        <div style="font-size:14px;margin-top:12px;color:var(--text-light)">正在从云端加载学生数据...</div>
      </div>
      <style>@keyframes spin{from{transform:rotate(0)}to{transform:rotate(360deg)}}</style>`;
    }
    const t = d.teachers.find(x=>x.id===this.shareTeacherId);
    if (!t) {
      return `<div class="empty-state"><div class="empty-state-icon">🔒</div><div class="empty-state-text">链接已失效或教师不存在</div>
        <button class="btn btn-primary" onclick="location.hash=''">返回工作台</button></div>`;
    }

    // 该教师绑定的学生 (只显示小课绑定 或 有课时分配的)
    const myStudents = d.students.filter(s =>
      (s.enrollTypes||[]).includes('private') && (
        (s.teacherBindings||[]).some(b => b.teacherId === t.id) ||
        (s.teacherHours||[]).some(th => th.teacherId === t.id)
      )
    );

    // 本月消课记录
    const month = this.state.currentMonth;
    const myLogs = d.hourLogs.filter(l =>
      l.teacherId === t.id && l.date.startsWith(month)
    );
    const monthHours = myLogs.reduce((s,l)=>s+l.hours, 0);

    return `
      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon" style="background:#34a853"></span>${t.name} 老师的消课台</div>
          <div class="month-selector">
            <button class="month-nav-btn" onclick="App.state.currentMonth=monthNav(App.state.currentMonth,-1); App.render()">‹</button>
            <input type="month" value="${month}" onchange="App.state.currentMonth=this.value; App.render()">
            <button class="month-nav-btn" onclick="App.state.currentMonth=monthNav(App.state.currentMonth,1); App.render()">›</button>
          </div>
        </div>

        <div class="stats-grid">
          ${this.statCard('green','👥', myStudents.length, '我的学生', '小课绑定')}
          ${this.statCard('orange','⏱️', monthHours, '本月消课', '课时')}
          ${this.statCard('blue','📚', myLogs.length, '消课次数', month)}
        </div>

        <div class="highlight-box">
          👋 点击学生下方的按钮即可快速消课。仅显示学生姓名与你分配的剩余课时，其他数据已隐藏。
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon" style="background:#34a853"></span>我的学生</div>
        </div>
        ${myStudents.length ? `
          <div class="consume-quick-grid">
            ${myStudents.map(s => {
              const myHours = this.getTeacherHours(s, t.id);
              return `
              <div class="consume-quick-item">
                <div class="consume-quick-name">${s.name}</div>
                <div class="consume-quick-info">剩余 <strong style="color:${myHours<=2?'var(--danger)':'var(--success)'}">${myHours}</strong> 课时</div>
                <select class="form-select" id="sp_sub_${s.id}" style="width:100%;font-size:12px;padding:4px 6px;margin-bottom:4px">
                  ${this.getPrivateSubjects(s).filter(sub=>sub.teacherId===t.id).map(sub=>`<option value="${sub.subject}" data-price="${sub.unitPrice}" data-hours="${sub.hours}">${sub.subject} · ¥${sub.unitPrice}/课时 · 剩${sub.hours}</option>`).join('') || '<option value="小课">小课</option>'}
                </select>
                <div class="consume-quick-actions">
                  <button class="consume-mini-btn" onclick="App.shareQuickConsume('${s.id}', 1, document.getElementById('sp_sub_${s.id}').value)">-1</button>
                  <button class="consume-mini-btn" onclick="App.shareQuickConsume('${s.id}', 2, document.getElementById('sp_sub_${s.id}').value)">-2</button>
                  <button class="consume-mini-btn" onclick="App.shareConsumeForm('${s.id}', document.getElementById('sp_sub_${s.id}').value)">自定义</button>
                </div>
              </div>`;
            }).join('')}
          </div>
        ` : `<div class="empty-state"><div class="empty-state-icon">👥</div><div class="empty-state-text">暂无绑定的小课学生</div></div>`}
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon" style="background:#34a853"></span>${month} 消课记录</div>
        </div>
        ${myLogs.length ? `
          <div class="table-wrap">
            <table>
              <thead><tr><th>上课时间</th><th>学生</th><th>消耗</th><th>剩余</th><th>操作</th></tr></thead>
              <tbody>
                ${myLogs.slice().reverse().map(l => {
                  const s = d.students.find(x=>x.id===l.studentId);
                  const logMonth = new Date(l.date).toISOString().slice(0,7);
                  const canEdit = !this.isMonthLocked(logMonth);
                  return `<tr>
                    <td>${fmtDate(l.date)}${(l.edits&&l.edits.length)?'<span class="tag tag-orange" style="font-size:10px;margin-left:4px">已改</span>':''}${l.createdAt?`<br><span style="font-size:10px;color:var(--text-light)">记于 ${fmtDate(l.createdAt)}</span>`:''}</td>
                    <td>${s?s.name:'-'}${l.subject?`<br><span class="tag tag-cyan" style="font-size:10px">${l.subject}</span>`:''}</td>
                    <td><strong style="color:var(--danger)">-${l.hours}</strong></td>
                    <td>${l.remainAfter}</td>
                    <td>${canEdit?`<button class="btn btn-ghost btn-sm" onclick="App.shareEditHourLogDate('${l.id}')">改时间</button>`:'<span style="font-size:11px;color:var(--text-light)">已锁定</span>'}</td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        ` : `<div class="empty-state"><div class="empty-state-icon">⏱️</div><div class="empty-state-text">本月暂无消课记录</div></div>`}
      </div>
    `;
  },

  shareQuickConsume(studentId, hours, subjectName) {
    const s = DB.get().students.find(x=>x.id===studentId);
    if (!s) return;
    const tid = this.shareTeacherId;
    const subject = subjectName || '小课';
    const teacherHours = this.getTeacherHours(s, tid);
    if (teacherHours < hours) { toast('你的剩余课时不足', 'error'); return; }
    const d = DB.get();
    const pf = s.projectFees?.private || {};
    const row = this.getPrivateSubjects(s).find(x => x.teacherId===tid && x.subject===subject);
    const unitPrice = row ? row.unitPrice : (pf.unitPrice || 100);
    // 从该科目的分配课时中扣减
    if (!s.teacherHours) s.teacherHours = [];
    const th = this.findSubjectRow(s, tid, subject);
    if (th) {
      th.subject = th.subject || subject;
      th.unitPrice = th.unitPrice ?? unitPrice;
      th.hours -= hours;
    } else {
      s.teacherHours.push({ id: uid(), teacherId: tid, subject, unitPrice, hours: teacherHours - hours });
    }
    s.remainHours = (s.teacherHours || []).reduce((sum, x) => sum + (x.hours||0), 0);
    const log = {
      id: uid(),
      studentId,
      teacherId: tid,
      hours,
      unitPrice,
      subject,
      date: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      remainAfter: teacherHours - hours,
    };
    d.hourLogs.push(log);
    this.addLog(`教师端消课: ${d.teachers.find(x=>x.id===tid)?.name || ''} 快捷记录 ${s.name}${subject!=='小课'?' · '+subject:''} · ${hours}课时`);
    DB.persist();
    toast(`已为 ${s.name} 消课 ${hours} 课时`);
    this.render();
  },

  shareConsumeForm(studentId=null, subjectName=null) {
    const d = DB.get();
    const t = d.teachers.find(x=>x.id===this.shareTeacherId);
    const myStudents = d.students.filter(s =>
      (s.enrollTypes||[]).includes('private') && (
        (s.teacherBindings||[]).some(b => b.teacherId === this.shareTeacherId) ||
        (s.teacherHours||[]).some(th => th.teacherId === this.shareTeacherId)
      )
    );
    if (!myStudents.length) { toast('暂无可消课学生', 'warning'); return; }

    const s = studentId ? d.students.find(x=>x.id===studentId) : null;
    const preStudent = s ? s.id : '';

    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">记录课时消耗</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="form-group">
          <label class="form-label">学生<span class="required">*</span></label>
          <select class="form-select" id="cf_student" onchange="App.updateShareConsume()">
            ${myStudents.map(s=>`<option value="${s.id}" ${preStudent===s.id?'selected':''}>${s.name} (剩${this.getTeacherHours(s, this.shareTeacherId)})</option>`).join('')}
          </select>
        </div>
        <div class="form-group">
          <label class="form-label">小课科目</label>
          <select class="form-select" id="cf_subject" onchange="App.updateShareConsume()">
            ${s ? this.getPrivateSubjects(s).filter(sub=>sub.teacherId===this.shareTeacherId).map(sub=>`<option value="${sub.subject}" ${subjectName===sub.subject?'selected':''}>${sub.subject} · ¥${sub.unitPrice}/课时 · 剩${sub.hours}</option>`).join('') || '<option value="小课">小课</option>' : '<option value="小课">小课</option>'}
          </select>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">消耗课时<span class="required">*</span></label>
            <input class="form-input" type="number" id="cf_hours" value="1" min="0.5" step="0.5" oninput="App.updateShareConsume()">
          </div>
          <div class="form-group">
            <label class="form-label">上课时间 <span class="hint">默认今天, 记错了之后可改</span></label>
            <input class="form-input" type="date" id="cf_date" value="${today()}">
          </div>
        </div>
        <div class="highlight-box" id="cf_preview">填写后将显示剩余课时</div>
        <div class="form-group">
          <label class="form-label">备注</label>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px">
            ${NOTE_TAGS.map(tag=>`<button type="button" class="btn btn-secondary btn-sm" style="padding:2px 10px;font-size:12px" onclick="App.appendNote('cf_note','${tag}')">${tag}</button>`).join('')}
          </div>
          <input class="form-input" id="cf_note" placeholder="可选，点击上方标签快速填写">
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" data-close-modal>取消</button>
        <button class="btn btn-primary" onclick="App.saveShareConsume()">确认消课</button>
      </div>
    `);
    this.updateShareConsume();
  },

  updateShareConsume() {
    const sid = $('#cf_student')?.value;
    const hours = Number($('#cf_hours')?.value)||0;
    const subj = $('#cf_subject')?.value || '小课';
    if (!sid) return;
    const s = DB.get().students.find(x=>x.id===sid);
    if (!s) return;
    const subSel = $('#cf_subject');
    if (subSel && subSel.options.length <= 1) {
      const subs = this.getPrivateSubjects(s).filter(x=>x.teacherId===this.shareTeacherId);
      if (subs.length) subSel.innerHTML = subs.map(x=>`<option value="${x.subject}">${x.subject} · ¥${x.unitPrice}/课时 · 剩${x.hours}</option>`).join('');
    }
    const row = this.getPrivateSubjects(s).find(x => x.teacherId===this.shareTeacherId && x.subject===subj);
    const myHours = row ? row.hours : this.getTeacherHours(s, this.shareTeacherId);
    const remain = myHours - hours;
    const el = $('#cf_preview');
    if (el) el.innerHTML = `
      ${subj} 剩余课时: <strong>${myHours}</strong> → 消耗后 <strong style="color:${remain<0?'var(--danger)':'var(--success)'}">${remain}</strong>
      ${row?` · 单价 <strong>${fmtMoney(row.unitPrice)}</strong>/课时`:''}
    `;
  },

  saveShareConsume() {
    const sid = $('#cf_student').value;
    const hours = Number($('#cf_hours').value)||0;
    const date = $('#cf_date').value;
    const note = $('#cf_note').value.trim();
    const subject = $('#cf_subject')?.value || '小课';
    if (hours <= 0) { toast('请填写正确的课时数', 'error'); return; }
    const d = DB.get();
    const s = d.students.find(x=>x.id===sid);
    if (!s) return;
    const tid = this.shareTeacherId;
    const teacherHours = this.getTeacherHours(s, tid);
    if (teacherHours < hours) { toast('你的剩余课时不足', 'error'); return; }
    const pf = s.projectFees?.private || {};
    const row = this.getPrivateSubjects(s).find(x => x.teacherId===tid && x.subject===subject);
    const unitPrice = row ? row.unitPrice : (pf.unitPrice || 100);
    // 从该科目的分配课时中扣减
    if (!s.teacherHours) s.teacherHours = [];
    const th = this.findSubjectRow(s, tid, subject);
    if (th) {
      th.subject = th.subject || subject;
      th.unitPrice = th.unitPrice ?? unitPrice;
      th.hours -= hours;
    } else {
      s.teacherHours.push({ id: uid(), teacherId: tid, subject, unitPrice, hours: teacherHours - hours });
    }
    s.remainHours = (s.teacherHours || []).reduce((sum, x) => sum + (x.hours||0), 0);
    const log = {
      id: uid(),
      studentId: sid,
      teacherId: tid,
      hours,
      unitPrice,
      subject,
      date: new Date(date).toISOString(),   // 上课时间
      createdAt: new Date().toISOString(),  // 操作时间
      remainAfter: teacherHours - hours,
      note,
    };
    d.hourLogs.push(log);
    DB.persist();
    const tName = d.teachers.find(x=>x.id===tid)?.name || '';
    this.addLog(`教师端消课: ${tName} 记录 ${s.name}${subject!=='小课'?' · '+subject:''} · ${hours}课时${note?' · '+note:''}`);
    this.closeModal();
    toast(`已记录 ${s.name} 消课 ${hours} 课时`);
    this.render();
  },

  /* ====================================================================
   *  教师分享端 - 考勤管理
   *  规则: 
   *    - 晚辅导/寒暑期班: 只有学生的年级固定老师可以标记缺勤 (仅工作日)
   *    - 周末托: 所有老师都可以标记出勤 (仅休息日)
   * ================================================================== */
  /* 教师分享端: 我的工资 (只读, 只能看自己) */
  viewShareSalary() {
    const t = DB.get().teachers.find(x=>x.id===this.shareTeacherId);
    if (!t) {
      return `<div class="empty-state"><div class="empty-state-icon">🔒</div><div class="empty-state-text">链接已失效</div>
        <button class="btn btn-primary" onclick="location.hash=''">返回工作台</button></div>`;
    }
    const month = this.state.currentMonth;
    const locked = this.isMonthLocked(month);
    const sal = this.calcTeacherSalary(t, month);
    const isHourly = t.jobType === 'hourly';

    // 月度切换器
    const nav = `
      <div class="card-header">
        <div class="card-title"><span class="title-icon" style="background:#34a853"></span>我的工资</div>
        <div class="month-selector">
          <button class="month-nav-btn" onclick="App.state.currentMonth=monthNav(App.state.currentMonth,-1); App.render()">‹</button>
          <input type="month" value="${month}" onchange="App.state.currentMonth=this.value; App.render()">
          <button class="month-nav-btn" onclick="App.state.currentMonth=monthNav(App.state.currentMonth,1); App.render()">›</button>
        </div>
      </div>`;

    if (sal.inactive) {
      return `<div class="card">${nav}
        <div class="empty-state"><div class="empty-state-icon">⏸️</div>
        <div class="empty-state-text">${month} 您当月${sal.inactiveLabel}，不核算工资</div></div></div>`;
    }

    // 教师确认反馈状态
    const acks = DB.get().salaryAcks?.[month] || {};
    const myAck = acks[t.id];
    let ackBar;
    if (locked) {
      ackBar = `<div class="highlight-box" style="background:#f0fdf4;border-color:#86efac">✅ ${month} 工资已由机构确认发薪，以下金额为最终核算结果${myAck?`<br><span style="font-size:12px">你已于 ${new Date(myAck).toLocaleString('zh-CN')} 核对确认</span>`:''}</div>`;
    } else if (myAck) {
      ackBar = `<div class="highlight-box" style="background:#f0fdf4;border-color:#86efac">✅ 你已于 ${new Date(myAck).toLocaleString('zh-CN')} 确认该月工资无误，机构已收到反馈
        <button class="btn btn-ghost btn-sm" style="color:var(--danger);margin-left:8px" onclick="App.shareUnackSalary('${month}')">撤销确认</button></div>`;
    } else {
      ackBar = `<div class="highlight-box">⏳ ${month} 工资为预估值，请核对下方明细
        <button class="btn btn-success btn-sm" style="margin-left:8px" onclick="App.shareAckSalary('${month}')">✅ 我已核对无误</button>
        <div class="form-hint" style="margin-top:4px">点击确认后机构会收到你的反馈，确认后如发现错误可撤销再联系机构修改</div></div>`;
    }

    const item = (label, val, sub='') => `
      <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 4px;border-bottom:1px solid #f1f5f9">
        <div><div style="font-size:13px">${label}</div>${sub?`<div style="font-size:11px;color:var(--text-light)">${sub}</div>`:''}</div>
        <div style="font-weight:600;color:${val>0?'var(--primary)':'var(--text-light)'}">${fmtMoney(val)}</div>
      </div>`;

    return `
      <div class="card">
        ${nav}
        ${ackBar}
        <div class="salary-section">
          <div class="salary-section-title">💰 本月工资构成</div>
          ${isHourly
            ? item('时薪工资', sal.hourlySalary, `${fmtMoney(sal.hourlyRate)}/h × ${sal.actualHours}小时${sal.hourlyFromMonthly?' (手动填入)':''}`)
            : item('基本工资', sal.baseSalary) + item('绩效工资', sal.perfSalary, `${sal.perfBase} × ${sal.perfScore}%`)}
          ${!isHourly && (t.jobType||'full')==='full' ? item('全勤奖', sal.fullAttendBonus) : ''}
          ${sal.perfAllowance>0 ? item('绩效津贴', sal.perfAllowance) : ''}
          ${item('小课课时费', sal.courseFee)}
          ${item('岗位补助', sal.postBonus)}
          ${item('交通补贴', sal.transportBonus)}
          ${sal.socialType==='pay'
            ? item('社保扣除', -sal.socialDeduction, '个人缴纳部分')
            : (sal.socialSubsidy>0 ? item('社保补贴', sal.socialSubsidy) : '')}
          ${sal.leaveDeduction>0 ? item('请假扣除', -sal.leaveDeduction, `缺勤 ${sal.absentCount} 天`) : ''}
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;padding:14px 4px;background:var(--primary-light);border-radius:8px;margin-top:12px">
          <div style="font-weight:700">实发工资</div>
          <div style="font-weight:800;font-size:22px;color:var(--primary)">${fmtMoney(sal.total)}</div>
        </div>
      </div>
    `;
  },

  /* 教师端: 确认/撤销 确认本月工资 */
  shareAckSalary(month) {
    const t = DB.get().teachers.find(x=>x.id===this.shareTeacherId);
    if (!t || this.isMonthLocked(month)) return;
    const d = DB.get();
    if (!d.salaryAcks) d.salaryAcks = {};
    if (!d.salaryAcks[month]) d.salaryAcks[month] = {};
    d.salaryAcks[month][t.id] = new Date().toISOString();
    this.addLog(`确认 ${month} 月工资无误 (已反馈机构)`);
    DB.persist();
    toast('已确认, 机构将收到你的反馈 ✅');
    this.render();
  },

  shareUnackSalary(month) {
    const t = DB.get().teachers.find(x=>x.id===this.shareTeacherId);
    if (!t || this.isMonthLocked(month)) return;
    if (!confirm('撤销确认？如工资有误请联系机构修改。')) return;
    const d = DB.get();
    if (d.salaryAcks?.[month]) delete d.salaryAcks[month][t.id];
    this.addLog(`撤销 ${month} 月工资确认`);
    DB.persist();
    toast('已撤销确认');
    this.render();
  },

  /* 教师端: 修改自己消课记录的上课时间 (保留首次操作时间, 记录修改历史) */
  shareEditHourLogDate(id) {
    const d = DB.get();
    const log = d.hourLogs.find(x=>x.id===id);
    if (!log || log.teacherId !== this.shareTeacherId) return;
    const logMonth = new Date(log.date).toISOString().slice(0,7);
    if (this.isMonthLocked(logMonth)) { toast('该记录所属月份已确认发薪并锁定，请联系机构修改', 'warning'); return; }
    const s = d.students.find(x=>x.id===log.studentId);
    const dateStr = new Date(log.date).toISOString().slice(0,10);
    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">修改上课时间 · ${s?s.name:''}</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="highlight-box" style="font-size:12px">
          该记录上课时间: <strong>${fmtDate(log.date)}</strong> · 首次记录于 ${log.createdAt?fmtDate(log.createdAt):'-'}${(log.edits&&log.edits.length)?`<br>已修改 ${log.edits.length} 次: ${log.edits.map(e=>new Date(e.ts).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})+' 改为 '+e.date.slice(5)).join('；')}`:''}
        </div>
        <div class="form-group">
          <label class="form-label">新的上课时间</label>
          <input class="form-input" type="date" id="she_date" value="${dateStr}">
          <div class="form-hint">仅可修改上课时间，课时数等请联系机构修改。系统会保留你的首次操作时间和每次修改记录。</div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" data-close-modal>取消</button>
        <button class="btn btn-primary" onclick="App.saveShareHourLogDate('${id}')">保存</button>
      </div>
    `);
  },

  saveShareHourLogDate(id) {
    const d = DB.get();
    const log = d.hourLogs.find(x=>x.id===id);
    if (!log || log.teacherId !== this.shareTeacherId) return;
    const logMonth = new Date(log.date).toISOString().slice(0,7);
    if (this.isMonthLocked(logMonth)) { toast('该记录所属月份已锁定，请联系机构修改', 'warning'); return; }
    const newDate = $('#she_date').value;
    if (!newDate) { toast('请选择日期', 'error'); return; }
    const oldDateStr = new Date(log.date).toISOString().slice(0,10);
    if (newDate === oldDateStr) { toast('上课时间没有变化，请先选择新的日期', 'warning'); return; }
    // 记录修改历史 (首次操作时间 createdAt 不变)
    if (!log.edits) log.edits = [];
    log.edits.push({ ts: new Date().toISOString(), date: oldDateStr });
    log.date = new Date(newDate).toISOString();
    const s = d.students.find(x=>x.id===log.studentId);
    this.addLog(`教师修改上课时间: ${s?s.name:'?'} → ${newDate}`);
    DB.persist();
    this.closeModal();
    toast('上课时间已修改');
    this.render();
  },

  viewShareAttendance() {
    const d = DB.get();
    const t = d.teachers.find(x=>x.id===this.shareTeacherId);
    if (!t) {
      return `<div class="empty-state"><div class="empty-state-icon">🔒</div><div class="empty-state-text">链接已失效</div>
        <button class="btn btn-primary" onclick="location.hash=''">返回工作台</button></div>`;
    }
    const month = this.state.currentMonth;
    const [y, m] = month.split('-').map(Number);
    const daysInMonth = new Date(y, m, 0).getDate();
    const settings = d.settings || {};

    // 晚辅导/寒暑期班: 该老师是年级固定老师的学生
    const eveningSummerStudents = d.students.filter(s =>
      (s.enrollTypes||[]).some(et => et === 'evening' || et === 'summer') &&
      (s.gradeTeachers||[]).some(gt => gt.teacherId === t.id)
    );

    // 周末托: 所有学生（任意老师可标记出勤）
    const weekendStudents = d.students.filter(s =>
      (s.enrollTypes||[]).includes('weekend')
    );

    const isValidAttDay = (dateStr, type) => {
      if (type === 'evening_summer') {
        const inEvening = inDateRange(dateStr, settings.eveningDateStart, settings.eveningDateEnd);
        const inSummer = inDateRange(dateStr, settings.summerDateStart, settings.summerDateEnd);
        return (inEvening || inSummer) && isWorkday(dateStr);
      }
      return isWeekendDay(dateStr);
    };

    const countValidDays = (type) => {
      let count = 0;
      for (let day = 1; day <= daysInMonth; day++) {
        if (isValidAttDay(`${month}-${String(day).padStart(2,'0')}`, type)) count++;
      }
      return count;
    };

    const getStudentAttendance = (s, type) => {
      return s.attendanceRecords?.[month]?.[type] || {};
    };

    const countStudentAtt = (s, type, defaultPresent) => {
      const records = getStudentAttendance(s, type);
      const totalValid = countValidDays(type);
      let absent = 0, halfAbsent = 0, present = 0, marked = 0;
      for (let day = 1; day <= daysInMonth; day++) {
        const dateStr = `${month}-${String(day).padStart(2,'0')}`;
        if (!isValidAttDay(dateStr, type)) continue;
        const status = records[dateStr];
        if (defaultPresent) {
          if (status === 'absent') absent++;
          else if (status === 'half') { halfAbsent++; marked++; }
          else present++;
          if (status) marked++;
        } else {
          if (status === 'present') { present++; marked++; }
          else absent++;
        }
      }
      return { absent, halfAbsent, marked, present, totalValid };
    };

    return `
      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon" style="background:#34a853"></span>${t.name} 的考勤台</div>
          <div class="month-selector">
            <button class="month-nav-btn" onclick="App.state.currentMonth=monthNav(App.state.currentMonth,-1); App.render()">‹</button>
            <input type="month" value="${month}" onchange="App.state.currentMonth=this.value; App.render()">
            <button class="month-nav-btn" onclick="App.state.currentMonth=monthNav(App.state.currentMonth,1); App.render()">›</button>
          </div>
        </div>

        <div class="stats-grid">
          ${this.statCard('green','📚', eveningSummerStudents.length, '晚辅导/寒暑期班学生', '固定老师')}
          ${this.statCard('orange','📅', weekendStudents.length, '周末托学生', '全员可标记')}
        </div>
      </div>

      <!-- 晚辅导/寒暑期班 -->
      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon" style="background:#1890ff"></span>📚 晚辅导/寒暑期班 — 工作日出勤，标记缺勤</div>
        </div>
        <div class="highlight-box">
          你是以下学生的<strong>年级固定老师</strong>，可为其标记缺勤。仅工作日有效。
        </div>
        ${eveningSummerStudents.length ? `
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>学生</th>
                  <th>年级</th>
                  <th>有效天数</th>
                  <th>出勤</th>
                  <th>缺勤</th>
                  <th>半天缺</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                ${eveningSummerStudents.map(s => {
                  const att = countStudentAtt(s, 'evening_summer', true);
                  const types = (s.enrollTypes||[]).filter(et => et === 'evening' || et === 'summer')
                    .map(et => `<span class="tag ${ENROLL_TYPES.find(x=>x.key===et)?.cls}">${ENROLL_TYPES.find(x=>x.key===et)?.label}</span>`).join(' ');
                  return `<tr>
                    <td><strong>${s.name}</strong> ${types}</td>
                    <td>${s.grade||'-'}</td>
                    <td><strong>${att.totalValid}</strong></td>
                    <td><strong style="color:var(--success)">${att.present}</strong></td>
                    <td><strong style="color:${att.absent>0?'var(--danger)':'var(--text-light)'}">${att.absent}</strong></td>
                    <td><strong style="color:${att.halfAbsent>0?'var(--accent)':'var(--text-light)'}">${att.halfAbsent||0}</strong></td>
                    <td>
                      <button class="btn btn-ghost btn-sm" onclick="App.shareOpenStudentAbsentModal('${s.id}', 'evening_summer')">${att.marked>0?'编辑':'标记缺勤'}</button>
                    </td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        ` : `<div class="empty-state"><div class="empty-state-icon">📚</div><div class="empty-state-text">暂无你作为固定老师的晚辅导/寒暑期班学生</div></div>`}
      </div>

      <!-- 周末托 -->
      <div class="card">
        <div class="card-header">
          <div class="card-title"><span class="title-icon" style="background:#fa8c16"></span>📅 周末托 — 休息日出勤，标记出勤</div>
        </div>
        <div class="highlight-box">
          所有老师都可以标记周末托学生的出勤。仅休息日（周六日）有效，工作日不参与。
        </div>
        ${weekendStudents.length ? `
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>学生</th>
                  <th>年级</th>
                  <th>有效天数</th>
                  <th>已标记出勤</th>
                  <th>缺勤</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                ${weekendStudents.map(s => {
                  const att = countStudentAtt(s, 'weekend', false);
                  return `<tr>
                    <td><strong>${s.name}</strong> <span class="tag tag-green">周末托</span></td>
                    <td>${s.grade||'-'}</td>
                    <td><strong>${att.totalValid}</strong></td>
                    <td><strong style="color:var(--success)">${att.present}</strong></td>
                    <td><strong style="color:var(--text-light)">${att.absent}</strong></td>
                    <td>
                      <button class="btn btn-ghost btn-sm" onclick="App.shareOpenStudentAbsentModal('${s.id}', 'weekend')">${att.marked>0?'编辑':'标记出勤'}</button>
                    </td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        ` : `<div class="empty-state"><div class="empty-state-icon">📅</div><div class="empty-state-text">暂无周末托学生</div></div>`}
      </div>
    `;
  },

  shareOpenStudentAbsentModal(studentId, attType) {
    const d = DB.get();
    const s = d.students.find(x=>x.id===studentId);
    if (!s) return;
    const month = this.state.currentMonth;
    const [y, m] = month.split('-').map(Number);
    const daysInMonth = new Date(y, m, 0).getDate();
    const isWeekend = attType === 'weekend';
    const records = s.attendanceRecords?.[month]?.[attType] || {};
    const settings = d.settings || {};

    const dayCells = [];
    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${month}-${String(day).padStart(2,'0')}`;
      const weekday = new Date(y, m-1, day).getDay();
      const isWeekendDay = weekday === 0 || weekday === 6;

      let isValid = false;
      if (isWeekend) {
        isValid = isWeekendDay;
      } else {
        const inEvening = inDateRange(dateStr, settings.eveningDateStart, settings.eveningDateEnd);
        const inSummer = inDateRange(dateStr, settings.summerDateStart, settings.summerDateEnd);
        isValid = (inEvening || inSummer) && !isWeekendDay;
      }

      if (!isValid) {
        dayCells.push(`
          <div class="absent-day-cell disabled" data-date="${dateStr}" data-status="disabled" data-type="${attType}">
            <div class="day-num">${day}</div>
            <div class="day-status">-</div>
          </div>
        `);
        continue;
      }

      let status, cls, label;
      if (isWeekend) {
        status = records[dateStr] || 'absent';
        if (status === 'present') { cls = 'present'; label = '出'; }
        else { cls = 'absent'; label = '缺'; }
      } else {
        status = records[dateStr] || 'present';
        if (status === 'absent') { cls = 'absent'; label = '全天缺'; }
        else if (status === 'half') { cls = 'half-absent'; label = '半天缺'; }
        else { cls = ''; label = '出'; }
      }
      dayCells.push(`
        <div class="absent-day-cell ${cls} ${isWeekendDay?'weekend':''}" data-date="${dateStr}" data-status="${status}" data-type="${attType}" onclick="App.cycleStudentAbsentDay(this)">
          <div class="day-num">${day}</div>
          <div class="day-status">${label}</div>
        </div>
      `);
    }

    const title = isWeekend ? `标记出勤 · ${s.name} (${month})` : `标记缺勤 · ${s.name} (${month})`;
    const hint = isWeekend
      ? '点击日期切换：<strong>缺勤 → 出勤 → 缺勤</strong>（仅周末有效）'
      : '点击日期切换：<strong>出勤 → 半天缺 → 全天缺 → 出勤</strong>（仅工作日有效）';

    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">${title}</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="highlight-box">${hint}</div>
        <div class="absent-calendar">${dayCells.join('')}</div>
        <div style="margin-top:12px;display:flex;gap:12px;font-size:12px;flex-wrap:wrap">
          ${isWeekend ? `
            <span><span class="dot dot-green"></span>出勤</span>
            <span><span class="dot dot-red"></span>缺勤（默认）</span>
          ` : `
            <span><span class="dot dot-green"></span>出勤（默认）</span>
            <span><span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--accent);margin-right:6px"></span>半天缺勤</span>
            <span><span class="dot dot-red"></span>全天缺勤</span>
          `}
          <span style="color:var(--text-light)">灰色=不参与考勤</span>
        </div>
        <div id="absentSummary" style="margin-top:12px;padding:10px;background:var(--primary-light);border-radius:8px;font-size:13px"></div>
      </div>
      <div class="modal-footer">
        ${isWeekend ? '<button class="btn btn-secondary" onclick="App.clearAllStudentAbsent()">全部缺勤</button>' : '<button class="btn btn-secondary" onclick="App.clearAllStudentAbsent()">全部出勤</button>'}
        <button class="btn btn-secondary" data-close-modal>取消</button>
        <button class="btn btn-primary" onclick="App.saveShareStudentAbsent('${studentId}', '${attType}')">保存</button>
      </div>
    `);

    this.updateStudentAbsentSummary(attType);
  },

  saveShareStudentAbsent(studentId, attType) {
    if (!this.guardMonth(this.state.currentMonth)) return;
    const d = DB.get();
    const s = d.students.find(x=>x.id===studentId);
    if (!s) return;
    const month = this.state.currentMonth;
    if (!s.attendanceRecords) s.attendanceRecords = {};
    if (!s.attendanceRecords[month]) s.attendanceRecords[month] = {};
    const records = {};
    $$('.absent-day-cell').forEach(el => {
      if (el.dataset.status === 'disabled') return;
      const status = el.dataset.status;
      const date = el.dataset.date;
      if (attType === 'weekend') {
        if (status === 'present') records[date] = 'present';
      } else {
        if (status === 'absent' || status === 'half') records[date] = status;
      }
    });
    s.attendanceRecords[month][attType] = records;
    this.addLog('保存学生考勤: ' + s.name);
    DB.persist();
    this.closeModal();
    toast(`已保存 ${s.name} 的考勤记录`);
    this.render();
  },

  /* ====================================================================
   *  教师分享链接管理 (后台)
   * ================================================================== */
  openShareManager(teacherId) {
    const d = DB.get();
    const t = d.teachers.find(x=>x.id===teacherId);
    if (!t) return;
    const shares = d.teacherShares.filter(s => s.teacherId === teacherId && !s.revokedAt);
    const baseUrl = location.origin + location.pathname + location.search;
    const cloudCfg = DB.getCloudConfig();
    // 如果启用了云端, 把配置编码进链接 (base64), 这样老师设备打开后能自动连接云端
    const cloudParam = (cloudCfg.enabled && cloudCfg.url && cloudCfg.key)
      ? '&c=' + btoa(unescape(encodeURIComponent(JSON.stringify({u:cloudCfg.url,k:cloudCfg.key}))))
      : '';

    this.openModal(`
      <div class="modal-header">
        <div class="modal-title">教师消课分享链接 · ${t.name}</div>
        <button class="modal-close" data-close-modal>×</button>
      </div>
      <div class="modal-body">
        <div class="highlight-box">
          📤 生成专属链接发给教师，打开后只能看到自己绑定学生的姓名和剩余课时，可自行消课。其他数据（费用、分成、工资）全部隐藏。
        </div>

        ${!cloudCfg.enabled ? `
          <div style="background:#fff3cd;border:1px solid #ffc107;border-radius:8px;padding:12px;margin-bottom:12px;font-size:12px;color:#856404">
            ⚠️ <strong>未启用云端同步！</strong>老师用自己的手机/电脑打开链接会看不到数据。<br>
            请先到「系统设置 → 云端同步」配置 Supabase，否则分享链接只能在同一浏览器使用。
          </div>
        ` : ''}

        ${shares.length ? `
          <div style="font-weight:600;margin-bottom:10px">当前有效链接 (${shares.length})</div>
          ${shares.map(sh => {
            const link = `${baseUrl}#share=${sh.code}${cloudParam}`;
            return `
            <div style="background:#f9fafb;border-radius:8px;padding:12px;margin-bottom:8px">
              <div style="font-size:11px;color:var(--text-light);margin-bottom:4px">创建于 ${fmtDate(sh.createdAt)} ${cloudParam?'· ☁️ 跨设备可用':''}</div>
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                <input class="form-input" readonly value="${link}" style="font-size:11px;flex:1;min-width:200px" onclick="this.select()">
                <button class="btn btn-primary btn-sm" onclick="navigator.clipboard.writeText('${link}').then(()=>toast('链接已复制'))">📋 复制</button>
                <button class="btn btn-danger btn-sm" onclick="App.revokeShare('${sh.id}')">作废</button>
              </div>
            </div>
            `;
          }).join('')}
        ` : `<div style="color:var(--text-light);font-size:13px;margin-bottom:12px">暂无有效链接</div>`}

        <button class="btn btn-primary" onclick="App.createShare('${teacherId}')">➕ 生成新链接</button>

        <hr class="divider">
        <div style="font-size:12px;color:var(--text-light);line-height:1.7">
          <strong>📌 使用说明：</strong><br>
          1. 复制链接发给老师（微信/短信均可）<br>
          2. 老师在任意手机/电脑浏览器打开即可看到自己绑定的学生<br>
          3. 老师消课后，数据自动同步到你的工作台<br>
          4. 作废链接后，该链接将无法再访问
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" data-close-modal>关闭</button>
      </div>
    `);
  },

  createShare(teacherId) {
    const d = DB.get();
    const code = uid() + uid().slice(0,4);
    d.teacherShares.push({
      id: uid(),
      teacherId,
      code,
      createdAt: new Date().toISOString(),
    });
    this.addLog('生成消课分享链接');
    DB.persist();
    toast('链接已生成');
    this.openShareManager(teacherId);
  },

  revokeShare(shareId) {
    if (!confirm('确认作废该链接？作废后教师将无法通过此链接访问。')) return;
    const d = DB.get();
    const sh = d.teacherShares.find(x=>x.id===shareId);
    if (sh) sh.revokedAt = new Date().toISOString();
    this.addLog('撤销消课分享链接');
    DB.persist();
    toast('已作废');
    this.openShareManager(sh.teacherId);
  },

  /* ====================================================================
   *  Excel 导出
   * ================================================================== */
  exportExcel(type) {
    if (typeof XLSX === 'undefined') { toast('Excel库加载失败', 'error'); return; }
    this.addLog('导出Excel: ' + type);
    const d = DB.get();
    const wb = XLSX.utils.book_new();
    const ws2a = (data, name) => {
      const ws = XLSX.utils.aoa_to_sheet(data);
      XLSX.utils.book_append_sheet(wb, ws, name);
    };

    if (type === 'students' || type === 'all') {
      const rows = [['姓名','年级','监护人','电话','学校','地址','报名类型','绑定教师','年级固定老师','小课课时分配','小课剩余总课时','备注','建档日期']];
      d.students.forEach(s => {
        const teachers = (s.teacherBindings||[]).map(b => {
          const t = d.teachers.find(x=>x.id===b.teacherId);
          return t ? t.name + (b.subject?`(${b.subject})`:'') : '';
        }).join('; ');
        const gts = (s.gradeTeachers||[]).map(gt => {
          const t = d.teachers.find(x=>x.id===gt.teacherId);
          return t ? t.name : '';
        }).join('; ');
        const thStr = (s.teacherHours||[]).map(th => {
          const t = d.teachers.find(x=>x.id===th.teacherId);
          return (t?t.name:'已删除')+':'+(th.hours||0);
        }).join('; ');
        rows.push([
          s.name, s.grade||'', s.guardian||'', s.phone||'', s.school||'', s.addr||'',
          (s.enrollTypes||[]).map(t=>ENROLL_TYPES.find(x=>x.key===t)?.label||t).join('/'),
          teachers, gts, thStr || (s.remainHours||0), s.remainHours||0, s.notes||'',
          s.createdAt ? new Date(s.createdAt).toLocaleDateString('zh-CN') : ''
        ]);
      });
      ws2a(rows, '学生列表');
    }

    if (type === 'teachers' || type === 'all') {
      const rows = [['姓名','状态','部门','类型','职级','科目','电话','基本工资','绩效基数','小课分成(%)','时薪(元/h)','每日工时','社保','管理岗','备注']];
      d.teachers.forEach(t => {
        rows.push([
          t.name, t.status==='disabled'?`已离职(${t.disabledFrom||''})`:(t.activeFrom?`在职(${t.activeFrom}起)`:'在职'),
          t.dept||'', (t.jobType||'full')==='full'?'全职':(t.jobType==='hourly'?'时薪制':'兼职'), t.level||'', t.subject||'', t.phone||'',
          t.baseSalary||0, t.perfBase||0, t.shareRate||d.settings.defaultShareRate,
          t.hourlyRate||0, t.dailyHours||8,
          t.socialType==='pay'?'缴纳'+(t.socialInsurance||0):'不缴纳'+(t.socialInsurance||0),
          t.isAdmin?'是':'否', t.notes||''
        ]);
      });
      ws2a(rows, '教师列表');
    }

    if (type === 'payments' || type === 'all') {
      const rows = [['日期','学生','项目','金额','缴费方式','备注']];
      d.payments.slice().reverse().forEach(p => {
        const s = d.students.find(x=>x.id===p.studentId);
        rows.push([
          fmtDate(p.date), s?s.name:'已删除',
          ENROLL_TYPES.find(x=>x.key===p.enrollType)?.label || p.enrollType || '-',
          p.amount, PAY_MODES.find(m=>m.key===p.mode)?.label || p.mode, p.note||''
        ]);
      });
      ws2a(rows, '缴费记录');
    }

    if (type === 'hours' || type === 'all') {
      const rows = [['日期','上课时间','操作时间','学生','授课教师','消耗课时','课时单价','教师课时费','剩余课时','备注','记录来源']];
      d.hourLogs.slice().reverse().forEach(l => {
        const s = d.students.find(x=>x.id===l.studentId);
        const t = d.teachers.find(x=>x.id===l.teacherId);
        const rate = t ? (t.shareRate||d.settings.defaultShareRate) : 0;
        const fee = l.hours * (l.unitPrice||0) * rate / 100;
        rows.push([
          fmtDate(l.date).split(' ')[0],
          fmtDate(l.date),
          l.createdAt ? fmtDate(l.createdAt) : '',
          s?s.name:'已删除', t?t.name:'-',
          l.hours, l.unitPrice||0, fee.toFixed(2), l.remainAfter, l.note||'',
          l.createdAt && l.createdAt !== l.date ? (Math.abs(new Date(l.date)-new Date(l.createdAt))>86400000?'补录':'当天') : ''
        ]);
      });
      ws2a(rows, '消课记录');
    }

    if (type === 'attendance' || type === 'all') {
      const month = this.state.currentMonth;
      const [y, m] = month.split('-').map(Number);
      const daysInMonth = new Date(y, m, 0).getDate();
      const settings = d.settings || {};
      const header = ['学生','年级','类型'];
      for (let day = 1; day <= daysInMonth; day++) header.push(`${day}日`);
      header.push('有效天数','出勤天数','缺勤天数');
      const rows = [header];
      d.students.forEach(s => {
        // 晚辅导/寒暑期班: 仅工作日有效
        if ((s.enrollTypes||[]).some(t => t === 'evening' || t === 'summer')) {
          const recs = s.attendanceRecords?.[month]?.evening_summer || {};
          const row = [s.name, s.grade||'', '晚辅导/寒暑期班'];
          let present = 0, absent = 0, validCount = 0;
          for (let day = 1; day <= daysInMonth; day++) {
            const ds = `${month}-${String(day).padStart(2,'0')}`;
            const inEvening = inDateRange(ds, settings.eveningDateStart, settings.eveningDateEnd);
            const inSummer = inDateRange(ds, settings.summerDateStart, settings.summerDateEnd);
            if (!(inEvening || inSummer) || !isWorkday(ds)) { row.push(''); continue; }
            validCount++;
            const status = recs[ds] || 'present';
            if (status === 'absent') { row.push('缺'); absent++; }
            else if (status === 'half') { row.push('半缺'); absent += 0.5; }
            else { row.push('出'); present++; }
          }
          row.push(validCount, present, absent);
          rows.push(row);
        }
        // 周末托: 仅休息日有效
        if ((s.enrollTypes||[]).includes('weekend')) {
          const recs = s.attendanceRecords?.[month]?.weekend || {};
          const row = [s.name, s.grade||'', '周末托'];
          let present = 0, absent = 0, validCount = 0;
          for (let day = 1; day <= daysInMonth; day++) {
            const ds = `${month}-${String(day).padStart(2,'0')}`;
            if (!isWeekendDay(ds)) { row.push(''); continue; }
            validCount++;
            const status = recs[ds] || 'absent';
            if (status === 'present') { row.push('出'); present++; }
            else { row.push('缺'); absent++; }
          }
          row.push(validCount, present, absent);
          rows.push(row);
        }
      });
      ws2a(rows, '学生考勤_'+month);
    }

    if (type === 'salary' || type === 'all') {
      const month = this.state.currentMonth;
      const rows = [['教师','部门','类型','职级','基本工资/时薪','绩效基数','绩效得分(%)','绩效工资/时薪工资','应出勤','实际出勤','请假天数','请假扣除','全勤奖','绩效津贴','课时费','岗位补助','交通补贴','社保类型','社保金额','实发工资','月份']];
      d.teachers.forEach(t => {
        const sal = this.calcTeacherSalary(t, month);
        const isHourly = t.jobType === 'hourly';
        if (sal.inactive) {
          rows.push([`${t.name}(${sal.inactiveLabel}·不核算)`, t.dept||'', '', t.level||'','','','','','','','','','','','','','',0,month]);
          return;
        }
        rows.push([
          t.name, t.dept||'', (t.jobType||'full')==='full'?'全职':(t.jobType==='hourly'?'时薪制':'兼职'), t.level||'',
          isHourly ? (t.hourlyRate||0)+'元/h' : sal.baseSalary,
          isHourly ? '-' : sal.perfBase,
          isHourly ? '-' : sal.perfScore,
          isHourly ? sal.hourlySalary : sal.perfSalary,
          sal.shouldDays, sal.actualDays,
          isHourly ? '-' : sal.absentCount,
          isHourly ? '-' : sal.leaveDeduction,
          isHourly ? '-' : sal.fullAttendBonus,
          isHourly ? '-' : sal.perfAllowance,
          sal.courseFee, sal.postBonus, sal.transportBonus,
          sal.socialType==='pay'?'缴纳扣除':'不缴纳补贴',
          sal.socialType==='pay'?sal.socialDeduction:sal.socialSubsidy,
          sal.total, month
        ]);
      });
      // 合计行
      const total = d.teachers.reduce((s,t)=>s+this.calcTeacherSalary(t,month).total,0);
      rows.push(['合计','','','','','','','','','','','','','','',total.toFixed(2),month]);
      ws2a(rows, '工资结算_'+month);
    }

    const fn = type === 'all' ? `博智托管_全部数据_${today()}.xlsx` : `博智托管_${type}_${today()}.xlsx`;
    XLSX.writeFile(wb, fn);
    toast('Excel 已导出');
  },
};

/* 启动 */
document.addEventListener('DOMContentLoaded', () => App.init());
