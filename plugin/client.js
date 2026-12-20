/**
 * dsh-plugin-team-platform —— 浏览器侧（左侧「团队」面板 + 工作台）。
 *
 * 这个文件是**手写的** client bundle，不是构建产物。DSH 的浏览器模块系统认的是
 * `window.__ModuleLoader__.load({ id, factory })` 这个工厂协议，工厂内部是
 * CommonJS 风格的 `require`，React 由平台 seed 表提供，所以不需要任何打包步骤。
 *
 * 三条约束（改这个文件必须守住）：
 *  1. 不能出现 `import` / `export` 语句 —— 这是经典脚本，不是 ES 模块。
 *  2. 不能写 JSX —— 只能用 `React.createElement`（下面简写成 h）。
 *  3. `id` 必须等于 package.json 的包名，否则模块解析不到。
 *
 * 与宿主侧的契约只有两个 HTTP 接口（见 lib/routes.js）：
 *   GET  /team-platform/api/state
 *   POST /team-platform/api/toggle
 *
 * @module team-platform-plugin/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-team-platform',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;

    /** 面板标识：sidebar.panellist 的 id 与 main 的 key 必须一致。 */
    const PANEL_ID = 'team-platform';
    /** 宿主路由前缀。 */
    const API = '/team-platform/api';
    /** 列表页轮询间隔。别调太小：每次轮询都会打到 teamd，高频轮询等于给它加压。 */
    const POLL_MS = 3000;
    /** 面板版本：界面右上角显示，用来确认浏览器跑的是不是新包。 */
    const VERSION = '0.4.3';

    /* ---------------------------- 诊断上报 ---------------------------- */

    /**
     * 把一条诊断事件报给宿主（落盘到 `.logs/client.log`）。
     *
     * 为什么需要：面板打不开 / 打开后空白这类问题只发生在浏览器里，宿主日志看不见。
     * 这层上报让"下次出问题"能直接查到现场，而不是靠用户去开 DevTools。
     */
    function report(step, extra) {
      try {
        const payload = { step, version: VERSION, ...(extra ?? {}) };
        if (extra && extra.error) payload.level = 'error';
        fetch(`${API}/client-log`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          keepalive: true,
        }).catch(() => {});
        if (payload.level === 'error' || step === 'window-error') {
          console.error(`[team-platform ${VERSION}] ${step}`, extra);
        } else {
          console.debug(`[team-platform ${VERSION}] ${step}`, extra);
        }
      } catch {
        // 上报本身失败绝不影响界面
      }
    }

    /** 全局兜底：把未捕获错误也留一份到宿主日志。 */
    function installErrorHooks() {
      if (typeof window === 'undefined' || window.__teamPlatformHooked === true) return;
      window.__teamPlatformHooked = true;
      window.addEventListener('error', (event) => {
        report('window-error', {
          error: String(event?.message ?? event),
          stack: String(event?.error?.stack ?? ''),
          source: String(event?.filename ?? ''),
          line: event?.lineno ?? 0,
        });
      });
      window.addEventListener('unhandledrejection', (event) => {
        report('unhandled-rejection', { error: String(event?.reason?.message ?? event?.reason ?? '') });
      });
    }

    /* ------------------------------ 样式 ------------------------------ */

    /**
     * 面板样式。
     * 颜色优先吃 DSH 的 CSS 变量（跟随主题），同时给一套"科研蓝"的兜底值。
     * 开关：**关 = 白底，开 = 科研蓝**（这是用户明确要求的辨识方式）。
     */
    const CSS = `
.tp-root{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base,#0a0e15);color:var(--dsw-alias-label-primary,#e9eef8);font-size:13px}
.tp-blue{--tp-blue:#2f6fed;--tp-blue-2:#4a86ff;--tp-blue-deep:#1b4fd0}

/* 头部 */
.tp-head{display:flex;align-items:flex-start;gap:12px;padding:18px 20px 14px;flex:none}
.tp-title{font-size:16px;font-weight:650;letter-spacing:.2px}
.tp-status{display:flex;align-items:center;gap:7px;margin-top:4px;color:var(--dsw-alias-label-tertiary,#93a1ba);font-size:12.5px}
.tp-status-dot{width:8px;height:8px;border-radius:50%;flex:none;background:#6b7891;box-shadow:0 0 0 3px rgba(255,255,255,.05)}
.tp-status-dot.on{background:#35d399;box-shadow:0 0 10px rgba(53,211,153,.55)}
.tp-status-dot.err{background:#f87373;box-shadow:0 0 10px rgba(248,115,115,.5)}
.tp-body{flex:1;min-height:0;overflow:auto;padding:0 20px 22px}

/* 区块标题 */
.tp-section{display:flex;align-items:center;gap:8px;margin:6px 0 10px;color:var(--dsw-alias-label-tertiary,#93a1ba);font-size:11.5px;letter-spacing:.6px;text-transform:uppercase}
.tp-section::after{content:"";flex:1;height:1px;background:linear-gradient(90deg,var(--dsw-alias-border-l1,rgba(255,255,255,.1)),transparent)}

/* 卡片 */
.tp-card{position:relative;border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08));border-radius:12px;padding:14px 16px;margin-bottom:10px;background:var(--dsw-specific-menu,rgba(255,255,255,.028));transition:border-color .16s ease,background .16s ease,transform .16s ease}
.tp-card:hover{border-color:var(--dsw-alias-border-l2,rgba(255,255,255,.16));background:var(--dsw-alias-fill-l1,rgba(255,255,255,.045))}
.tp-card-on{border-color:rgba(47,111,237,.55);box-shadow:inset 3px 0 0 var(--tp-blue,#2f6fed),0 6px 20px rgba(47,111,237,.1)}
.tp-row{display:flex;align-items:center;gap:12px}
.tp-row-main{flex:1;min-width:0}
.tp-name{font-weight:600;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tp-path{color:var(--dsw-alias-label-tertiary,#7d8aa3);font-size:11px;font-family:var(--dsw-font-mono,ui-monospace,Consolas,monospace);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:3px}
.tp-tags{margin-top:7px;display:flex;flex-wrap:wrap;gap:6px}

/* 状态圆点 */
.tp-state{width:8px;height:8px;border-radius:50%;flex:none;background:#4b566b}
.tp-state.on{background:var(--tp-blue,#2f6fed);box-shadow:0 0 10px rgba(47,111,237,.7)}

/* 标签 */
.tp-tag{display:inline-flex;align-items:center;gap:4px;font-size:11px;line-height:18px;padding:0 8px;border-radius:999px;background:var(--dsw-alias-fill-l2,rgba(255,255,255,.06));color:var(--dsw-alias-label-secondary,#a9b6cc)}
.tp-tag-ok{background:rgba(47,111,237,.16);color:#7aa8ff}
.tp-tag-warn{background:rgba(246,196,83,.14);color:#f6c453}

/* 开关：关=白底，开=科研蓝 */
.tp-toggle{display:flex;align-items:center;gap:10px;flex:none}
.tp-toggle-label{font-size:12px;color:var(--dsw-alias-label-tertiary,#93a1ba);min-width:36px;text-align:right}
.tp-toggle-label.on{color:#7aa8ff;font-weight:600}
.tp-switch{position:relative;flex:none;width:46px;height:26px;border-radius:999px;cursor:pointer;padding:0;border:1px solid rgba(255,255,255,.22);background:#ffffff;transition:background .18s ease,border-color .18s ease,box-shadow .18s ease}
.tp-switch[data-on="true"]{background:linear-gradient(180deg,var(--tp-blue-2,#4a86ff),var(--tp-blue-deep,#1b4fd0));border-color:transparent;box-shadow:0 4px 14px rgba(47,111,237,.45)}
.tp-switch:disabled{opacity:.45;cursor:not-allowed}
.tp-switch:focus-visible{outline:none;box-shadow:0 0 0 3px rgba(47,111,237,.45)}
.tp-knob{position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:#9aa6bb;transition:transform .18s ease,background .18s ease;box-shadow:0 1px 3px rgba(0,0,0,.3)}
.tp-switch[data-on="true"] .tp-knob{transform:translateX(20px);background:#fff}

/* 按钮 */
.tp-btn{border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.12));background:var(--dsw-specific-menu,rgba(255,255,255,.04));color:var(--dsw-alias-label-primary,#e9eef8);border-radius:10px;padding:7px 14px;font-size:12.5px;cursor:pointer;transition:background .16s ease,border-color .16s ease,transform .06s ease}
.tp-btn:hover{background:var(--dsw-alias-fill-l1,rgba(255,255,255,.07));border-color:rgba(47,111,237,.5)}
.tp-btn:active{transform:translateY(1px)}
.tp-btn:disabled{opacity:.5;cursor:not-allowed}
.tp-btn-primary{background:linear-gradient(180deg,var(--tp-blue-2,#4a86ff),var(--tp-blue-deep,#1b4fd0));border-color:transparent;color:#fff;font-weight:600;box-shadow:0 6px 18px rgba(47,111,237,.32)}
.tp-btn-primary:hover{filter:brightness(1.07);background:linear-gradient(180deg,var(--tp-blue-2,#4a86ff),var(--tp-blue-deep,#1b4fd0))}

/* 空态 / 错误 */
.tp-empty{color:var(--dsw-alias-label-tertiary,#7d8aa3);text-align:center;padding:40px 12px;line-height:1.9;font-size:12.5px}
.tp-err{border:1px solid rgba(248,115,115,.4);background:rgba(248,115,115,.1);color:#f8a3a3;border-radius:10px;padding:10px 12px;margin-bottom:12px;font-size:12px;line-height:1.7;white-space:pre-wrap}

/* 工作台 */
.tp-toolbar{display:flex;align-items:center;gap:10px;padding:12px 16px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08))}
.tp-sub{color:var(--dsw-alias-label-tertiary,#7d8aa3);font-size:12px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tp-frame{flex:1;min-height:0;border:0;width:100%;background:#0a0e15}
`;

    /** 只注入一次样式。 */
    function ensureStyles() {
      if (document.getElementById('tp-styles') !== null) return;
      const style = document.createElement('style');
      style.id = 'tp-styles';
      style.textContent = CSS;
      document.head.appendChild(style);
    }

    /* ------------------------------ 数据 ------------------------------ */

    async function fetchState() {
      const response = await fetch(`${API}/state`, { headers: { accept: 'application/json' } });
      const payload = await response.json().catch(() => null);
      if (!response.ok || payload === null) {
        throw new Error(payload?.error ?? `HTTP ${response.status}`);
      }
      return payload;
    }

    async function postToggle(path, enabled) {
      const response = await fetch(`${API}/toggle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path, enabled }),
      });
      const payload = await response.json().catch(() => null);
      if (payload === null) throw new Error(`HTTP ${response.status}`);
      if (payload.ok === false) throw new Error(payload.error ?? '操作失败');
      return payload;
    }

    /* ------------------------------ 组件 ------------------------------ */

    /** 侧边栏红点：轮询 Host 的 /unread，hasNew=true 才亮（进入工作台即确认熄灭）。 */
    const UNREAD_POLL_MS = 2000;
    async function fetchUnread() {
      try {
        const response = await fetch(`${API}/unread`, { method: 'GET' });
        if (!response.ok) return 0;
        const data = await response.json().catch(() => null);
        // 红点只看 hasNew：进入工作台确认过就熄灭，和消息"已读"是两回事
        return data?.hasNew === true ? 1 : 0;
      } catch {
        return 0;
      }
    }

    /** 侧边栏图标（团队/多人）；未读红点挂在整行最右侧（12px）。 */
    function TeamIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 18;
      const [unread, setUnread] = React.useState(0);
      const holderRef = React.useRef(null);

      React.useEffect(() => {
        let alive = true;
        const tick = () => {
          void fetchUnread().then((value) => {
            if (alive) setUnread(value);
          });
        };
        tick();
        const timer = setInterval(tick, UNREAD_POLL_MS);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, []);

      // 把红点挂到面板行（button）的最右侧；行被重渲染掉了就重新挂
      React.useEffect(() => {
        let row = null;
        let dot = null;
        const attach = () => {
          try {
            const el = holderRef.current;
            if (el === null || typeof el.closest !== 'function') return;
            row = el.closest('button');
            if (row === null) return;
            row.style.position = 'relative';
            dot = row.querySelector('[data-team-unread]');
            if (dot === null) {
              dot = document.createElement('span');
              dot.setAttribute('data-team-unread', '1');
              dot.setAttribute('aria-hidden', 'true');
              row.appendChild(dot);
            }
            dot.style.cssText = [
              'position:absolute',
              'right:8px',
              'top:50%',
              'transform:translateY(-50%)',
              'width:8px',
              'height:8px',
              'border-radius:50%',
              'background:#ff4d4f',
              'box-shadow:0 0 0 1.5px var(--dsw-alias-bg-base,#1e1e1e)',
              'pointer-events:none',
              'z-index:2',
              'display:' + (unread > 0 ? 'block' : 'none'),
            ].join(';');
          } catch {
            // 挂不上就算了，不能影响插件激活
          }
        };
        attach();
        const timer = setInterval(attach, 2000);
        return () => {
          clearInterval(timer);
          try {
            if (dot !== null && dot.parentNode !== null) dot.parentNode.removeChild(dot);
          } catch {
            // ignore
          }
        };
      }, [unread]);

      return h(
        'span',
        { ref: holderRef, style: { display: 'inline-flex', alignItems: 'center' }, title: unread > 0 ? `${unread} 条未读消息` : undefined },
        h(
          'svg',
          {
            width: size,
            height: size,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.7,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': true,
            style: { flex: 'none' },
          },
          h('circle', { cx: 9, cy: 8, r: 3.2 }),
          h('path', { d: 'M2.8 20c0-3.2 2.8-5.4 6.2-5.4s6.2 2.2 6.2 5.4' }),
          h('circle', { cx: 17.2, cy: 9.2, r: 2.4 }),
          h('path', { d: 'M15.4 14.9c2.9.2 5.1 2 5.1 4.8' }),
        ),
      );
    }

/** 一个小胶囊标签。 */
    function Tag(text, tone) {
      const className = tone ? `tp-tag tp-tag-${tone}` : 'tp-tag';
      return h('span', { className, key: text }, text);
    }

    /**
     * 一个工作区的行：状态点 + 名称/路径/标签 + 开关（关=白底，开=科研蓝）。
     */
    function WorkspaceRow(props) {
      const item = props.item;
      const busy = props.busy;
      const onToggle = props.onToggle;
      const enabled = item.enabled === true;
      const tags = [];
      if (item.bound) tags.push(Tag(`项目 · ${item.projectName || item.projectId}`, 'ok'));
      else tags.push(Tag('尚未绑定项目', 'warn'));
      if (item.active) tags.push(Tag('当前平台', 'ok'));

      return h(
        'div',
        { className: enabled ? 'tp-card tp-card-on' : 'tp-card' },
        h(
          'div',
          { className: 'tp-row' },
          h('span', { className: enabled ? 'tp-state on' : 'tp-state', title: enabled ? '已开启' : '已关闭' }),
          h(
            'div',
            { className: 'tp-row-main' },
            h('div', { className: 'tp-name' }, item.title || '(未命名工作区)'),
            h('div', { className: 'tp-path', title: item.path }, item.path),
            tags.length > 0 ? h('div', { className: 'tp-tags' }, tags) : null,
          ),
          h(
            'div',
            { className: 'tp-toggle' },
            h('span', { className: enabled ? 'tp-toggle-label on' : 'tp-toggle-label' }, enabled ? '已开启' : '已关闭'),
            h(
              'button',
              {
                className: 'tp-switch',
                'data-on': String(enabled),
                disabled: busy === true,
                'aria-label': enabled ? '关闭该工作区的平台' : '为该工作区打开平台',
                title: enabled ? '关闭平台' : '打开平台',
                onClick: () => onToggle(item, !enabled),
              },
              h('span', { className: 'tp-knob' }),
            ),
          ),
        ),
      );
    }

    /** 列表页。 */
    function ListView(props) {
      const state = props.state;
      const busy = props.busy;
      const error = props.error;
      const onToggle = props.onToggle;
      const onOpen = props.onOpen;

      const teamd = state?.teamd ?? {};
      const workspaces = Array.isArray(state?.workspaces) ? state.workspaces : [];
      /** 进程在、但 HTTP 不响应：典型的"卡死"，要给用户一条明确的出路。 */
      const stuck = teamd.running === true && teamd.healthy === false;
      const running = teamd.running === true && teamd.healthy === true;

      const dotClass = busy || stuck ? 'tp-status-dot err' : running ? 'tp-status-dot on' : 'tp-status-dot';
      const statusText = busy
        ? '正在启动平台…'
        : stuck
          ? '平台进程无响应，可在下方重启'
          : running
            ? `平台运行中 · 端口 ${teamd.port}`
            : '平台未运行';

      return h(
        'div',
        { className: 'tp-root' },
        h(
          'div',
          { className: 'tp-head' },
          h(
            'div',
            null,
            h('div', { className: 'tp-title' }, '团队协作'),
            h('div', { className: 'tp-status' }, h('span', { className: dotClass }), statusText),
          ),
        ),
        h(
          'div',
          { className: 'tp-body' },
          error !== null ? h('div', { className: 'tp-err' }, error) : null,
          stuck
            ? h(
                'div',
                { className: 'tp-card' },
                h(
                  'div',
                  { className: 'tp-row' },
                  h(
                    'div',
                    { className: 'tp-row-main' },
                    h('div', { className: 'tp-name' }, '平台卡住了'),
                    h('div', { className: 'tp-path' }, '进程还在监听端口，但 HTTP 不响应。重启即可，数据在 .team/ 里不会丢。'),
                  ),
                  h(
                    'button',
                    { className: 'tp-btn tp-btn-primary', disabled: busy, onClick: props.onRestart },
                    '重启平台',
                  ),
                ),
              )
            : null,
          state?.active
            ? h(
                'div',
                { className: 'tp-card tp-card-on' },
                h(
                  'div',
                  { className: 'tp-row' },
                  h(
                    'div',
                    { className: 'tp-row-main' },
                    h('div', { className: 'tp-name' }, state.active.projectName || '未命名项目'),
                    h('div', { className: 'tp-path', title: state.active.workspaceDir }, state.active.workspaceDir),
                  ),
                  h('button', { className: 'tp-btn tp-btn-primary', onClick: onOpen }, '打开工作台'),
                ),
              )
            : null,
          workspaces.length === 0
            ? h(
                'div',
                { className: 'tp-empty' },
                '还没有工作区',
                h('br'),
                '先在左侧「工作区」里添加一个项目目录，再回来打开开关。',
              )
            : h(
                'div',
                null,
                h('div', { className: 'tp-section' }, '工作区'),
                workspaces.map((item) =>
                  h(WorkspaceRow, {
                    key: item.path,
                    item,
                    busy,
                    onToggle,
                  }),
                ),
              ),
        ),
      );
    }

    /**
     * 判断 DSH 当前是亮色还是暗色（工作台 iframe 不继承外层 CSS 变量，必须显式传）。
     * 取 body 背景色亮度：> 0.5 视为亮色。
     */
    function detectTheme() {
      try {
        const color = String(getComputedStyle(document.body).backgroundColor ?? '');
        const match = /rgba?\(([^)]+)\)/.exec(color);
        if (match !== null) {
          const parts = match[1].split(',').map((item) => Number(item.trim()));
          const r = parts[0] ?? 255;
          const g = parts[1] ?? 255;
          const b = parts[2] ?? 255;
          const a = parts[3] ?? 1;
          if (a === 0) return 'dark';
          return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.5 ? 'light' : 'dark';
        }
      } catch {
        // 读不到按暗色处理
      }
      return 'dark';
    }

    /**
     * 主题：默认跟随 DSH；手动切换后记住选择（localStorage）。
     * 工作台 iframe 不继承外层 CSS 变量，只能通过 ?theme= 传进去。
     */
    const THEME_STORE_KEY = 'tp.theme';
    let manualTheme = null;
    try {
      const saved = window.localStorage.getItem(THEME_STORE_KEY);
      if (saved === 'dark' || saved === 'light') manualTheme = saved;
    } catch {
      manualTheme = null;
    }

    function currentTheme() {
      return manualTheme ?? detectTheme();
    }

    function toggleTheme() {
      manualTheme = currentTheme() === 'dark' ? 'light' : 'dark';
      try {
        window.localStorage.setItem(THEME_STORE_KEY, manualTheme);
      } catch {
        // 存不了就只在本次生效
      }
      return manualTheme;
    }

    /** 把主题拼到工作台地址上（已有 theme 参数就不覆盖）。 */
    function withTheme(rawUrl) {
      try {
        const url = new URL(String(rawUrl ?? ''));
        url.searchParams.set('theme', currentTheme());
        return url.toString();
      } catch {
        return rawUrl;
      }
    }

    /** 生成邀请包并复制到剪贴板（浏览器不能直连 teamd，走 Host 路由转发）。 */
    async function copyInvite() {
      try {
        const response = await fetch('/team-platform/api/invite', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        const data = await response.json().catch(() => null);
        if (!response.ok || data?.ok === false) throw new Error(data?.error ?? `HTTP ${response.status}`);
        const invite = String(data?.invite ?? '');
        try {
          await navigator.clipboard.writeText(invite);
        } catch {
          // 剪贴板不可用时让用户手动复制
        }
        window.prompt(`「${data?.projectName ?? '当前项目'}」的邀请包（已尝试复制到剪贴板）：`, invite);
      } catch (error) {
        window.alert(`生成邀请包失败：${String(error?.message ?? error)}`);
      }
    }

    /** 工作台视图（iframe 复用 team-platform 已有的 Web 工作台）。 */
    function WorkbenchView(props) {
      const url = props.url;
      const onBack = props.onBack;
      const onReload = props.onReload;
      const frameRef = React.useRef(null);
      const [theme, setThemeState] = React.useState(currentTheme());
      const src = withTheme(url);
      const switchTheme = () => {
        setThemeState(toggleTheme());
      };
      return h(
        'div',
        { className: 'tp-root' },
        h(
          'div',
          { className: 'tp-toolbar' },
          h('button', { className: 'tp-btn', onClick: onBack }, '← 返回'),
          h('span', { className: 'tp-name', style: { flex: 'none' } }, '团队工作台'),
          h('span', { className: 'tp-sub', style: { flex: 1 }, title: url ?? '' }, url ?? ''),
          h(
            'button',
            { className: 'tp-btn', onClick: switchTheme, title: '跟随 DSH 主题；点击手动切换亮/暗' },
            theme === 'dark' ? '暗色' : '亮色',
          ),
          h('button', { className: 'tp-btn', onClick: () => void copyInvite() }, '邀请队友'),
          h('button', { className: 'tp-btn', onClick: onReload }, '重新加载'),
        ),
        h('iframe', { key: src, ref: frameRef, className: 'tp-frame', src, title: '团队工作台' }),
      );
    }

    /**
     * 记住当前看到的视图。
     *
     * DSH 切到会话时会把面板组件卸载，React 的 state 随之丢失——直接后果就是
     * "去会话再回来，工作台没了"。所以视图选择必须存在组件外面，重新挂载时恢复。
     */
    let rememberedView = 'list';

    /** 面板根组件。 */
    function TeamPanel() {
      ensureStyles();
      const [state, setState] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [view, setView] = React.useState(rememberedView);
      const [frameKey, setFrameKey] = React.useState(0);

      /** 切视图并记住（跨卸载存活）。 */
      const goTo = React.useCallback((next) => {
        rememberedView = next;
        setView(next);
      }, []);

      React.useEffect(() => {
        report('panel-mounted', { view: rememberedView });
      }, []);

      const refresh = React.useCallback(async () => {
        try {
          const next = await fetchState();
          setState(next);
          setError(null);
        } catch (err) {
          const message = String(err?.message ?? err);
          setError(message);
          report('state-fetch-failed', { error: message });
        }
      }, []);

      // 无论哪个视图都轮询：工作台视图下也要能发现"平台已经停了"并退回列表
      React.useEffect(() => {
        void refresh();
        const timer = setInterval(() => void refresh(), POLL_MS);
        return () => clearInterval(timer);
      }, [refresh]);

      const onToggle = React.useCallback(
        async (item, enabled) => {
          setBusy(true);
          setError(null);
          report('toggle-click', { path: item.path, enabled });
          try {
            const next = await postToggle(item.path, enabled);
            setState(next);
            report('toggle-ok', { path: item.path, enabled, running: next?.teamd?.running === true });
            if (enabled === true && next?.teamd?.running === true) goTo('workbench');
          } catch (err) {
            const message = String(err?.message ?? err);
            setError(message);
            report('toggle-failed', { path: item.path, enabled, error: message });
            void refresh();
          } finally {
            setBusy(false);
          }
        },
        [refresh, goTo],
      );

      const onOpen = React.useCallback(() => {
        setFrameKey((value) => value + 1);
        goTo('workbench');
      }, [goTo]);

      const onBack = React.useCallback(() => {
        goTo('list');
        void refresh();
      }, [refresh, goTo]);

      const onReload = React.useCallback(() => setFrameKey((value) => value + 1), []);

      /** 重启平台：先关（会停掉卡死的进程）再开。数据都在 `.team/` 里，不会丢。 */
      const onRestart = React.useCallback(async () => {
        const target = state?.active?.workspaceDir ?? state?.teamd?.workspaceDir ?? null;
        if (target === null) {
          setError('找不到要重启的工作区：请先关掉开关再重新打开。');
          return;
        }
        setBusy(true);
        setError(null);
        report('restart-click', { path: target });
        try {
          await postToggle(target, false).catch(() => null);
          const next = await postToggle(target, true);
          setState(next);
          report('restart-ok', { path: target, running: next?.teamd?.running === true });
          if (next?.teamd?.running === true) goTo('workbench');
        } catch (err) {
          const message = String(err?.message ?? err);
          setError(message);
          report('restart-failed', { path: target, error: message });
        } finally {
          setBusy(false);
          void refresh();
        }
      }, [state, refresh, goTo]);

      if (view === 'workbench' && state?.active?.workbenchUrl) {
        return h(
          React.Fragment,
          null,
          h(WorkbenchView, {
            key: frameKey,
            url: state.active.workbenchUrl,
            onBack,
            onReload,
          }),
        );
      }

      return h(ListView, {
        state,
        error,
        busy,
        onToggle,
        onOpen,
        onRestart,
      });
    }

    /* ------------------------------ 注册 ------------------------------ */

    /** 需要的客户端服务；`slots` 提供槽位注册。 */
    const inject = ['slots'];

    /**
     * 单次槽位注册。
     *
     * **这条路径绝对不能抛错**：Cordis 的 `ctx.effect` 一旦在注册回调里抛错，
     * 会把整个插件置为 FAILED，界面上就是 DSH 启动时的
     * "Failed to load plugins / dsh-plugin-team-platform: failed"——整个 GUI 起不来。
     * 所以：只用最普通的「返回 disposer 的普通函数」，不用生成器，任何异常都只上报。
     */
    function registerSlot(ctx, slotName, options, component) {
      try {
        ctx.slots.inject(slotName, () => ctx.slots.register(options, component));
      } catch (error) {
        try {
          report(`${slotName}-inject-threw`, {
            error: String(error?.message ?? error),
            stack: String(error?.stack ?? ''),
          });
        } catch {
          // 上报失败更不能影响启动
        }
      }
    }

    /** 把"主面板到底注册上没有"这件事留成证据（延迟执行，不参与激活）。 */
    function reportTopology(ctx) {
      try {
        const entries = typeof ctx.slots.entries === 'function' ? ctx.slots.entries('main') : null;
        const mainKeys = entries === null ? 'no-entries-api' : entries.map((entry) => entry?.options?.key);
        const panels =
          typeof ctx.slots.entriesOfSlot === 'function'
            ? ctx.slots.entriesOfSlot('sidebar.panellist').map((entry) => entry?.options?.id)
            : null;
        // 注意：只能用 ctx.get()。直接读 `ctx.layout` 在 cordis 里是**硬报错**
        // （"cannot get property layout without inject"），会把整个插件置为 FAILED、
        // 让 DSH 启动画面报 "Failed to load plugins"——这正是 0.2.1 事故的原因。
        const layout = typeof ctx.get === 'function' ? ctx.get('layout') : undefined;
        report('topology', {
          mainKeys,
          panellistIds: panels,
          hasLayout: layout !== undefined && layout !== null,
          hasSelectPanel: typeof layout?.selectPanel === 'function',
        });
      } catch (error) {
        try {
          report('topology-failed', { error: String(error?.message ?? error) });
        } catch {
          // 忽略
        }
      }
    }

    function apply(ctx) {
      // 启动阶段只做"注册槽位"这一件必须成功的事，其余全部是尽力而为
      registerSlot(
        ctx,
        'sidebar.panellist',
        {
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 60,
          label: '团队',
        },
        TeamIcon,
      );

      registerSlot(
        ctx,
        'main',
        {
          name: 'main',
          key: PANEL_ID,
        },
        TeamPanel,
      );

      // 以下都是增强项：任何失败都不允许影响 DSH 启动
      try {
        ensureStyles();
      } catch {
        // 样式注入失败只是难看
      }
      try {
        installErrorHooks();
      } catch {
        // 兜底钩子装不上无所谓
      }
      try {
        setTimeout(() => reportTopology(ctx), 1200);
      } catch {
        // 环境异常时跳过自检
      }
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
