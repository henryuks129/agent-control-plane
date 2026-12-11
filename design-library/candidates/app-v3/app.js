// acp app v3 — prototype only. Sample data, no network, no storage beyond theme.
(function () {
  const $ = (s, el = document) => el.querySelector(s);
  const P = new URLSearchParams(location.search);
  const LOGO = ['fan', 'handoff', 'lens'].includes(P.get('logo')) ? P.get('logo') : 'fan';
  const MEM = P.get('mem') === '2' ? '2' : '1'; // 1: panel + full pages · 2: panel only
  const theme = P.get('theme') || localStorage.getItem('acp-theme') || 'dark';
  document.documentElement.dataset.theme = theme;

  /* ---------- icons ---------- */
  const I = {
    plus: 'M12 5v14M5 12h14', chev: 'm9 6 6 6-6 6', down: 'm6 9 6 6 6-6', check: 'm5 12.5 4.5 4.5L19 7',
    review: 'M9 11.5l2.2 2.2L15.5 9.5M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z',
    agents: 'M7 4.5h3.5V8H7zM13.5 16h3.5v3.5h-3.5zM13.5 4.5H17V8h-3.5zM8.75 8v4.25a3 3 0 0 0 3 3h1.75M10.5 6.25h3',
    memory: 'M12 3.5 3.5 8l8.5 4.5L20.5 8zM3.5 12l8.5 4.5 8.5-4.5M3.5 16l8.5 4.5 8.5-4.5',
    library: 'M5 4h4v16H5zM10.5 4h4v16h-4zM16 5.2l3.4-.9 3 14.6-3.4.9z',
    bookmark: 'M7 4h10v16l-5-3.5L7 20z', settings: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4',
    folder: 'M3.5 6.5a1.5 1.5 0 0 1 1.5-1.5h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5V17a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 17z',
    branch: 'M7 4v11M7 15a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM17 4a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM17 9c0 4-10 2-10 6',
    mic: 'M12 4a2.5 2.5 0 0 1 2.5 2.5v5a2.5 2.5 0 0 1-5 0v-5A2.5 2.5 0 0 1 12 4zM6.5 11.5a5.5 5.5 0 0 0 11 0M12 17v3',
    send: 'M12 19V5M6 11l6-6 6 6', clip: 'M15.5 7.5 9 14a2 2 0 0 0 2.8 2.8l7-7a4 4 0 0 0-5.6-5.6l-7 7a6 6 0 0 0 8.5 8.5L19 15',
    plan: 'M5 7h14M5 12h10M5 17h6', sun: 'M12 4v2M12 18v2M4 12h2M18 12h2M6.3 6.3l1.4 1.4M16.3 16.3l1.4 1.4M6.3 17.7l1.4-1.4M16.3 7.7l1.4-1.4M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z',
    moon: 'M19 14.5A7.5 7.5 0 0 1 9.5 5a7.5 7.5 0 1 0 9.5 9.5z', menu: 'M4 7h16M4 12h16M4 17h16', close: 'M6 6l12 12M18 6 6 18',
    image: 'M4 5h16v14H4zM4 16l5-5 4 4 2.5-2.5L20 17M15.5 9.5h.01', globe: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM4 12h16M12 4c2.5 2.5 2.5 13.5 0 16M12 4c-2.5 2.5-2.5 13.5 0 16',
    swap: 'M7 7h11l-3-3M17 17H6l3 3', copy: 'M9 9h10v10H9zM5 15V5h10', alert: 'M12 8v5M12 16.5h.01M10.3 4.5 3.2 17a2 2 0 0 0 1.7 3h14.2a2 2 0 0 0 1.7-3L13.7 4.5a2 2 0 0 0-3.4 0z',
    search: 'M11 5a6 6 0 1 0 0 12 6 6 0 0 0 0-12zM20 20l-4.5-4.5', panel: 'M4 5h16v14H4zM14.5 5v14', dots: 'M6 12h.01M12 12h.01M18 12h.01',
    stop: 'M7 7h10v10H7z', wifi: 'M4.5 9.5a11 11 0 0 1 15 0M7.5 12.8a6.5 6.5 0 0 1 9 0M12 17h.01M3 3l18 18', expand: 'M14 4h6v6M10 20H4v-6M20 4l-6 6M4 20l6-6',
    back: 'm15 6-6 6 6 6', star: 'm12 4 2.4 4.9 5.4.8-3.9 3.8.9 5.4-4.8-2.5-4.8 2.5.9-5.4-3.9-3.8 5.4-.8z', file: 'M7 3.5h7l4 4V20.5H7zM14 3.5v4h4',
    refresh: 'M19 12a7 7 0 1 1-2-4.9M19 4.5V8h-3.5', lock: 'M7 11h10v9H7zM9 11V8a3 3 0 0 1 6 0v3', link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  };
  const ic = (n, cls = '') => `<svg class="icon ${cls}" viewBox="0 0 24 24" aria-hidden="true"><path d="${I[n]}"/></svg>`;

  /* ---------- sample data ---------- */
  const PROV = {
    claude: { name: 'Claude Code', short: 'Claude', img: 'assets/claude-mark.svg' },
    codex: { name: 'Codex', short: 'Codex', img: 'assets/openai-mark.svg' },
    opencode: { name: 'OpenCode', short: 'OpenCode', img: 'assets/opencode-light.svg' },
    local: { name: 'Local model', short: 'Local', img: null },
  };
  const prov = (k, size = '') => {
    const p = PROV[k];
    return p.img ? `<span class="prov ${size}"><img src="${p.img}" alt="${p.name}"></span>` : `<span class="prov local ${size}">${ic('agents')}</span>`;
  };
  const AGENTS = [
    { k: 'claude', plan: 'Pro plan', ver: '2.1.19', state: 'Limit reached', cls: 'wait', h5: 100, wk: 31, reset5: '1 h 48 min', resetWk: '4 days', planner: true },
    { k: 'codex', plan: 'Plus plan', ver: '0.160.0', state: 'Ready', cls: 'ok', h5: 39, wk: 48, reset5: '37 min', resetWk: '2 days', planner: true },
    { k: 'opencode', plan: 'Free and local models', ver: '1.0.4', state: 'Ready', cls: 'ok', models: ['Free coding model', 'Free reasoning model', 'Local model · on this computer'] },
  ];
  const WORKERS = [
    { k: 'codex', title: 'Codex', task: 'Page structure', via: 'Subscription', st: 'done' },
    { k: 'opencode', title: 'Free coding model', task: 'Pricing components', via: 'via OpenCode · 2 subagents', st: 'work' },
    { k: 'opencode', title: 'Free reasoning model', task: 'Responsive checks', via: 'via OpenCode · 2 subagents', st: 'work' },
    { k: 'local', title: 'Local model', task: 'Review & tests', via: 'via OpenCode · local', st: 'work' },
  ];
  const REVIEWS = [
    { k: 'opencode', title: 'Pricing page', sub: '6 files · +212 −4', checks: '6 of 6 checks', st: 'ok', label: 'Ready' },
    { k: 'codex', title: 'Account settings form', sub: '3 files · +86 −12', checks: '5 of 5 checks', st: 'ok', label: 'Ready' },
    { k: 'claude', title: 'Footer links', sub: '1 file · +14 −3', checks: '4 of 4 checks · 1 design note', st: 'ok', label: 'Ready' },
  ];

  /* ---------- routing ---------- */
  function route() {
    const [path, q] = (location.hash.slice(1) || 'thread').split('?');
    const [page, id] = path.split('/');
    return { page, id, s: new URLSearchParams(q || '').get('s') || '' };
  }
  const go = (h) => { location.hash = h; };
  const withParam = (k, v) => { const p = new URLSearchParams(location.search); p.set(k, v); return `?${p}${location.hash}`; };

  /* ---------- shell ---------- */
  function sidebar(r) {
    const nav = (h, icon, label, count, extra = '') => `<a class="nav-item ${r.page === h ? 'active' : ''}" href="#${h}" ${extra}>${ic(icon)}<span>${label}</span>${count ? `<span class="count">${count}</span>` : ''}</a>`;
    const th = (title, dot, active) => `<a class="nav-item thread-link ${active ? 'active' : ''}" href="#thread">${title}${dot ? `<span class="dot ${dot}"></span>` : ''}</a>`;
    return `<aside class="sidebar" id="sidebar">
      <div class="row" style="padding-right:4px"><a class="brand" href="#thread" aria-label="acp home" style="margin-bottom:0">${ACP_LOGO.lockup(LOGO, 24)}</a><button class="quiet icon-btn spacer" id="sideClose" aria-label="Hide sidebar" title="Hide sidebar">${ic('panel')}</button></div><div style="height:18px"></div>
      <a class="nav-item new-thread" href="#thread?s=empty" style="border:1px solid var(--line)">${ic('plus')}New thread</a>
      <button class="project" aria-label="Switch project">${ic('folder')}Fieldwork<span class="chev">${ic('down')}</span></button>
      <nav class="threads" aria-label="Threads">
        ${th('Pricing page', r.page === 'thread' && r.s === 'blocked' ? 'wait' : '', r.page === 'thread' && r.s !== 'empty')}
        ${th('Account settings', 'wait', false)}
        ${th('Footer links', '', false)}
      </nav>
      <nav class="nav-group" aria-label="Workspace">
        ${nav('review', 'review', 'Review', 3)}
        ${nav('agents', 'agents', 'Agents')}
        ${MEM === '1' ? nav('memory', 'memory', 'Memory', 2) : ''}
        ${nav('library', 'library', 'Library')}
        ${nav('saved', 'bookmark', 'Saved')}
      </nav>
      <div class="sidebar-foot">
        <a class="nav-item account" href="#settings"><span class="avatar">H</span><span class="grow">Your workspace</span></a>
        <button class="quiet icon-btn" id="themeBtn" aria-label="Switch theme">${ic(theme === 'dark' ? 'sun' : 'moon')}</button>
      </div>
    </aside>`;
  }
  function top(crumb, title, actions = '') {
    return `<header class="top">
      <button class="quiet icon-btn menu-btn" id="menuBtn" aria-label="Show or hide sidebar" title="Sidebar">${ic('panel')}</button>
      <div class="grow"><div class="crumb">${crumb}</div><h1>${title}</h1></div>
      <div class="actions">${actions}</div>
    </header>`;
  }
  // Preview controls are for comparing options only; hidden unless ?controls=1.
  const CONTROLS = P.get('controls') === '1';
  function strip(r) {
    if (!CONTROLS) return '';
    const states = {
      thread: ['working', 'plan', 'blocked', 'review', 'offline', 'voice', 'empty'],
      review: ['', 'empty', 'loading'], agents: ['', 'empty', 'loading'], memory: ['', 'empty', 'loading'],
      library: ['', 'empty'], saved: ['', 'empty'], welcome: ['1', '2', '3'], error: ['server', 'git'],
    }[r.page] || [];
    const cur = r.s || states[0];
    const st = states.map((s) => `<a class="${s === cur ? 'on' : ''}" href="#${r.page}${r.id ? '/' + r.id : ''}${s ? '?s=' + s : ''}">${s || 'default'}</a>`).join('');
    const logos = [['fan', 'Fan'], ['handoff', 'Hand-off'], ['lens', 'Split & join']].map(([k, n]) => `<a class="${k === LOGO ? 'on' : ''}" href="${withParam('logo', k)}">${n}</a>`).join('');
    return `<footer class="strip" aria-label="Design preview controls">
      <span>Design preview · sample data</span><span class="sep"></span>
      <span>Memory &amp; usage:</span><a class="${MEM === '1' ? 'on' : ''}" href="${withParam('mem', '1')}">1 · panel + pages</a><a class="${MEM === '2' ? 'on' : ''}" href="${withParam('mem', '2')}">2 · panel only</a><span class="sep"></span>
      ${states.length ? `<span>State:</span>${st}<span class="sep"></span>` : ''}
      <span>Logo:</span>${logos}<span class="sep"></span>
      <a href="#welcome">First run</a><a href="#error">Error</a><a href="logos.html">Logo page</a>
    </footer>`;
  }

  /* ---------- thread ---------- */
  // The typed message is app state: pages and samples without a message box must not lose it.
  let draft = '';
  let sideCollapsed = localStorage.getItem('acp-side') === 'closed';
  let panelTab = ['work', 'usage', 'context'].includes(P.get('panel')) ? P.get('panel') : 'work', panelOpen = window.innerWidth > 1000, panelWide = false, workerOpen = -1, popover = '';

  function workerState(st) {
    return { done: `<span class="state">${ic('check')}Done</span>`, work: `<span class="state"><span class="dot"></span>Working</span>`, wait: `<span class="state wait"><span class="dot wait"></span>Needs you</span>`, queued: `<span class="state off">Queued</span>`, unknown: `<span class="state off">Unknown</span>` }[st];
  }
  function threadWorkers(s) {
    return WORKERS.map((w, i) => {
      let st = w.st;
      if (s === 'plan') st = 'queued';
      if (s === 'review') st = 'done';
      if (s === 'offline' && st !== 'done') st = 'unknown';
      if (s === 'blocked' && i === 1) st = 'wait';
      return { ...w, st };
    });
  }
  function usageBlock(full) {
    if (!full) {
      return `<h3>Plan usage ${MEM === '1' ? '<a class="link" href="#agents">All usage</a>' : ''}</h3>
        <div class="kv"><b>Claude</b><span>Limit reached</span></div><div class="meter warn"><span style="width:100%"></span></div>
        <div class="kv"><b>Codex</b><span class="num">61% left</span></div><div class="meter"><span style="width:61%"></span></div>
        <div class="kv"><b>Free &amp; local</b><span>Available</span></div>`;
    }
    return AGENTS.map((a) => `<div class="coord" style="flex-direction:column;align-items:stretch;gap:2px;margin-bottom:10px">
        <div class="row">${prov(a.k, 'sm')}<strong class="sm grow" style="font-weight:550">${PROV[a.k].short}</strong><span class="pill ${a.cls}">${a.state}</span></div>
        ${a.h5 != null ? `<div class="kv"><span>5-hour</span><span class="num">${a.h5}% · resets ${a.reset5}</span></div><div class="meter ${a.h5 >= 100 ? 'warn' : ''}"><span style="width:${a.h5}%"></span></div>
        <div class="kv"><span>Weekly</span><span class="num">${a.wk}%</span></div><div class="meter"><span style="width:${a.wk}%"></span></div>` : `<div class="kv"><span>No plan limits</span><span>3 models</span></div>`}
      </div>`).join('') + `<p class="xs muted" style="margin:6px 0 0">New tasks skip a plan at its limit. Running tasks continue from their checkpoint.</p>`;
  }
  function contextBlock() {
    return `<h3>Layers · narrower wins</h3>
      <div>${[['You', 'user.md', '6 lines'], ['Project', '.acp/knowledge.md', '1.2 KB'], ['Folder rules', '.acp/rules/', '2 match'], ['Task', 'checkpoint', '14:02']].map(([n, w, v], i) => `<div class="layer"><span class="n">${i + 1}</span><span class="grow">${n}<span class="sub mono muted" style="display:block;font-size:11px">${w}</span></span><span class="xs secondary num">${v}</span></div>`).join('')}</div>
      <h3>This task also gets</h3>
      <div class="row wrap" style="flex-wrap:wrap;gap:6px"><span class="pill">${ic('image')}Fieldwork reference</span><span class="pill">impeccable</span><span class="pill">docker-env rule</span></div>
      <h3>Proposed <span class="count" style="margin:0">2</span></h3>
      <div class="coord" style="flex-direction:column;align-items:stretch;gap:8px"><span class="sm">“Prices live in <span class="mono">src/data/plans.ts</span>.”</span><span class="xs muted">From Codex · to project knowledge</span><div class="row"><button class="primary" style="min-height:28px;font-size:12px">Accept</button><button class="quiet" style="min-height:28px;font-size:12px">Decline</button></div></div>`;
  }
  function workerDetail(i, s) {
    const w = threadWorkers(s)[i];
    return `<button class="link" data-act="worker-back" style="display:inline-flex;gap:4px;align-items:center">${ic('back')}All work</button>
      <div class="row" style="margin:14px 0 4px">${prov(w.k, 'lg')}<div class="grow"><h2>${w.title}</h2><span class="xs muted">${w.via}</span></div>${workerState(w.st)}</div>
      <h3>Scope</h3><p class="sm" style="margin:0">${w.task}. Only <span class="mono">src/pages/pricing/</span>.</p>
      <h3>Subagents</h3><p class="sm" style="margin:0">${w.via.includes('2') ? '2 of 2 allowed' : 'None'}</p>
      <h3>Checkpoint</h3><div class="coord" style="flex-direction:column;align-items:stretch;gap:4px"><span class="sm">Cards and toggle built. Next: annual prices.</span><span class="xs muted mono">rev 8f3c21a · 14:02</span></div>
      <h3>Changes</h3>${['PricingCard.tsx +64', 'PlanToggle.tsx +31', 'pricing.css +48'].map((f) => `<div class="layer"><span class="mono grow" style="font-size:12px">${f.split(' ')[0]}</span><span class="diff-add mono">${f.split(' ')[1]}</span></div>`).join('')}`;
  }
  function inspector(s) {
    const head = { plan: 'Waiting for your OK', review: 'Work complete', offline: 'Last known state', empty: 'Ready to work' }[s] || 'Parallel work';
    const sub = { plan: 'Nothing starts until you approve the plan.', review: 'Ready for your review.', offline: 'Kept from the last checkpoint.', empty: 'Who can take this thread.' }[s] || 'One plan, shared across your models.';
    let inner;
    if (workerOpen >= 0) inner = workerDetail(workerOpen, s);
    else if (s === 'empty') {
      inner = `<h3>Planner</h3><div class="coord">${prov('codex')}<div class="grow"><strong class="sm" style="font-weight:550">Codex</strong><span class="xs muted" style="display:block">Plans and routes the work</span></div><button class="quiet" style="font-size:12px">Change</button></div>
        <h3>Available</h3>${AGENTS.map((a) => `<div class="worker" style="cursor:default">${prov(a.k)}<span class="grow"><strong>${PROV[a.k].name}</strong><span class="sub">${a.plan}</span></span><span class="state ${a.cls === 'wait' ? 'wait' : ''}">${a.cls === 'wait' ? 'At limit' : 'Ready'}</span></div>`).join('')}
        <div style="margin-top:20px">${usageBlock(false)}</div>`;
    } else {
      const ws = threadWorkers(s);
      const work = `<h3>Coordinating</h3>
        <div class="coord">${prov(s === 'plan' ? 'claude' : 'codex')}<div class="grow"><strong class="sm" style="font-weight:550">${s === 'plan' ? 'Claude' : 'Codex'}</strong><span class="xs muted" style="display:block">${s === 'plan' ? 'Planning' : 'Continuing from checkpoint'}</span></div></div>
        <h3>Delegated</h3>
        ${ws.map((w, i) => `<button class="worker" data-worker="${i}">${prov(w.k)}<span class="grow"><strong>${w.title}</strong><span class="sub">${w.task}</span><span class="via">${w.via}</span></span>${workerState(w.st)}</button>`).join('')}`;
      if (MEM === '1') {
        inner = work + `<div style="margin-top:22px;padding-top:2px;border-top:1px solid var(--line)">${usageBlock(false)}</div>
          <div class="context-link">${ic('memory')}<span class="grow">Same memory for every model.</span><a class="link" href="#memory">View</a></div>`;
      } else {
        inner = `<div class="seg" role="tablist">${['work', 'usage', 'context'].map((t) => `<button role="tab" class="${panelTab === t ? 'on' : ''}" data-tab="${t}">${t[0].toUpperCase() + t.slice(1)}${t === 'context' ? ' · 2' : ''}</button>`).join('')}</div>` +
          (panelTab === 'work' ? work + `<div style="margin-top:20px">${usageBlock(false)}</div>` : panelTab === 'usage' ? `<h3>By plan</h3>${usageBlock(true)}` : contextBlock());
      }
    }
    return `<aside class="panel ${panelOpen ? 'open' : ''}" id="panel" aria-label="Agent activity">
      <div class="scroll">
        <div class="row"><div class="grow"><h2>${head}</h2><span class="xs muted">${sub}</span></div>
          ${MEM === '2' ? `<button class="quiet icon-btn" data-act="wide" aria-label="${panelWide ? 'Narrow' : 'Widen'} panel">${ic('expand')}</button>` : ''}
          <button class="quiet icon-btn" data-act="panel" aria-label="Close panel">${ic('close')}</button></div>
        ${inner}
      </div></aside>`;
  }
  function composer(s) {
    const voice = s === 'voice';
    return `<div class="composer-wrap"><div class="composer">
      ${popover === 'slash' ? `<div class="popover" role="menu">${[['/plan', 'Plan first'], ['/review', 'Open review'], ['/remember', 'Save to memory'], ['/impeccable', 'Design skill'], ['/handoff', 'Move to another model']].map(([a, b]) => `<button role="menuitem"><span class="mono">${a}</span><span class="k">${b}</span></button>`).join('')}</div>` : ''}
      ${popover === 'at' ? `<div class="popover" role="menu">${['claude', 'codex', 'opencode', 'local'].map((k) => `<button role="menuitem">${prov(k, 'sm')}${PROV[k].name}<span class="k">${k === 'claude' ? 'at limit' : 'ready'}</span></button>`).join('')}</div>` : ''}
      ${voice ? `<div class="voice-live"><span class="wave">${[6, 12, 16, 9, 14, 7, 11, 5].map((h) => `<i style="height:${h}px"></i>`).join('')}</span><span class="grow">Make the yearly toggle the default<span class="muted">…</span></span><span class="xs muted">English · release to finish</span></div>`
        : `<label class="sr-only" for="ask">Message</label><textarea id="ask" rows="2" placeholder="Ask acp to build, fix, or explore…"></textarea>`}
      <div class="bar">
        <button class="quiet icon-btn" aria-label="Attach">${ic('plus')}</button>
        <button class="quiet" aria-label="Planner">${prov(s === 'plan' ? 'claude' : 'codex', 'sm')}<span class="lbl">1 planner</span>${ic('down')}</button>
        <button class="quiet ${s === 'plan' ? 'on' : ''}" aria-pressed="${s === 'plan'}">${ic('plan')}<span class="lbl">Plan first</span></button>
        <span class="spacer"></span>
        <button class="quiet icon-btn ${voice ? 'on' : ''}" aria-label="Hold to talk">${ic('mic')}</button>
        ${s === 'working' || s === 'blocked' ? `<button class="quiet icon-btn" aria-label="Pause all work">${ic('stop')}</button>` : ''}
        <button class="primary send" aria-label="Send">${ic('send')}</button>
      </div></div>
      <div class="hint"><span><button class="link" data-pop="slash" style="color:inherit">/ words &amp; skills</button> · <button class="link" data-pop="at" style="color:inherit">@ choose a model</button></span><span class="row" style="gap:4px">${ic('lock', 'xs')}Changes need your approval</span></div></div>`;
  }
  function conversation(s) {
    if (s === 'empty') {
      return `<div class="center"><div class="hero" style="max-width:560px">
        <span class="mark">${ACP_LOGO.symbol(LOGO, 36)}</span>
        <h2>What should we build in Fieldwork?</h2>
        <p>Every plan and model you've connected can help.</p>
        <div class="row" style="flex-wrap:wrap">${['Fix the failing test', 'Add a dark mode', 'Explain this project'].map((t) => `<button>${t}</button>`).join('')}</div>
      </div></div>`;
    }
    const by = (k, role) => `<div class="by"><span class="mark">${ACP_LOGO.symbol(LOGO, 20)}</span><strong>acp</strong>${PROV[k].short} · ${role}</div>`;
    const actions = `<div class="msg-actions"><button class="quiet" aria-label="Save reply">${ic('bookmark')}</button><button class="quiet" aria-label="Copy">${ic('copy')}</button></div>`;
    let h = `<div class="msg user"><p>Build a responsive pricing page. Use the design reference I saved, and keep it consistent with the rest of the project.</p><span class="chip">${ic('image')}Fieldwork reference</span></div>`;
    if (s === 'plan') {
      return h + `<div class="msg">${by('claude', 'planning')}<p>Here's the plan. Nothing starts until you approve it.</p>
        <div class="plan"><ol>
          <li>${prov('codex', 'sm')}<span class="grow">Page structure</span><span class="xs muted">Codex</span></li>
          <li>${prov('opencode', 'sm')}<span class="grow">Pricing components</span><span class="xs muted">Free coding model</span></li>
          <li>${prov('opencode', 'sm')}<span class="grow">Desktop and phone checks</span><span class="xs muted">Free reasoning model</span></li>
          <li>${prov('local', 'sm')}<span class="grow">Review &amp; tests</span><span class="xs muted">Local model</span></li>
        </ol><div class="foot"><button class="quiet">Edit</button><button class="primary">${ic('check')}Approve plan</button></div></div></div>`;
    }
    h += `<div class="msg">${by('claude', 'planning')}<p>I'll use the saved reference, build the page, and check it at desktop and phone sizes.</p>
      <div class="status-line">${ic('check')}Plan approved · 4 models<button class="link spacer" data-act="panel">Details</button></div>${actions}</div>
      <div class="event">${ic('swap')}<div class="grow">Codex continued from Claude's checkpoint.<small>Claude reached its plan limit. The others kept working.</small></div>${ic('chev')}</div>`;
    if (s === 'offline') {
      return `<div class="banner bad" style="margin-bottom:22px">${ic('wifi')}Connection lost. Work is saved at the 14:02 checkpoint.<button>${ic('refresh')}Reconnect</button></div>` + h;
    }
    if (s === 'review') {
      return h + `<div class="msg">${by('codex', 'coordinating')}<p>Done. 6 files changed; all 6 checks pass.</p>
        <div class="result">${ic('globe')}<div class="grow"><strong class="sm">Pricing page</strong><div class="xs muted">Preview · checks passed</div></div><button class="quiet">Preview</button><a class="nav-item primary" href="#review/1" style="width:auto;color:var(--on-accent)">Review changes</a></div>${actions}</div>`;
    }
    h += `<div class="msg">${by('codex', 'coordinating')}<p>The structure is in place. Components and responsive checks are running in parallel.</p>
      <div class="result">${ic('globe')}<div class="grow"><strong class="sm">Pricing page</strong><div class="xs muted">Preview available · checks running</div></div><button class="quiet">${ic('chev')}Preview</button></div>`;
    if (s === 'blocked') {
      h += `<div class="ask"><div class="row">${prov('opencode', 'sm')}<span class="sm"><b style="font-weight:550">Free coding model</b> asks</span></div><p style="margin:8px 0 0">Show monthly or yearly prices first?</p><div class="opts"><button>Monthly</button><button>Yearly</button><button class="quiet">Something else…</button></div></div>`;
    }
    return h + actions + '</div>';
  }
  function threadView(r) {
    const s = r.s || 'working';
    const panelBtn = `<button class="${panelOpen ? 'on' : ''}" data-act="panel">${ic('agents')}<span class="lbl">Agents</span> ${s === 'empty' ? 3 : 4}</button>`;
    return top('Fieldwork', s === 'empty' ? 'New thread' : 'Pricing page', `${s === 'empty' ? '' : `<a class="nav-item" href="#review/1" style="width:auto;border:1px solid var(--line);font-size:12px">${ic('branch')}<span class="lbl">Changes</span> 6</a>`}${panelBtn}`) +
      `<div class="body ${panelOpen ? 'with-panel' : ''} ${panelWide ? 'wide' : ''}">
        <section class="main" style="min-width:0"><div class="scroll" style="flex:1"><div class="convo" style="${s === 'empty' ? 'height:100%;padding:0' : ''}">${conversation(s)}</div></div>${composer(s)}</section>
        ${panelOpen ? inspector(s) : ''}
      </div>`;
  }

  /* ---------- pages ---------- */
  const page = (crumb, title, inner) => top(crumb, title) + `<div class="body"><section class="main scroll"><div class="page">${inner}</div></section></div>`;
  const tabs = (list, cur, base) => `<div class="tabs" role="tablist">${list.map(([k, n, c]) => `<a role="tab" class="tab ${cur === k ? 'on' : ''}" href="#${base}/${k}" style="text-decoration:none">${n}${c ? `<span class="count">${c}</span>` : ''}</a>`).join('')}</div>`;
  const skel = (n = 3) => `<div class="list">${Array.from({ length: n }, () => `<div class="item"><span class="skel" style="width:26px;height:26px"></span><span class="grow"><span class="skel" style="display:block;height:10px;width:40%"></span><span class="skel" style="display:block;height:8px;width:25%;margin-top:7px"></span></span></div>`).join('')}</div>`;
  const empty = (icon, title, text, btn = '') => `<div class="empty">${ic(icon)}<strong>${title}</strong><span class="sm">${text}</span>${btn ? `<div style="margin-top:14px">${btn}</div>` : ''}</div>`;

  function reviewView(r) {
    if (r.id && /^\d+$/.test(r.id)) return reviewDetail(r);
    const t = r.id || 'queue';
    let inner = `<div class="page-head"><div><h2>Review</h2><p>Nothing reaches your project until you approve it.</p></div></div>` +
      tabs([['queue', 'Waiting', 3], ['applied', 'Applied'], ['runs', 'Runs']], t, 'review');
    if (r.s === 'loading') return page('Fieldwork', 'Review', inner + skel());
    if (r.s === 'empty') return page('Fieldwork', 'Review', inner + empty('review', 'Nothing to review', 'Finished work shows up here.'));
    if (t === 'queue') {
      inner += `<div class="list">${REVIEWS.map((v, i) => `<a class="item" href="#review/${i + 1}" style="text-decoration:none;color:inherit">${prov(v.k)}<span class="grow"><strong>${v.title}</strong><span class="sub">${v.sub} · ${v.checks}</span></span><span class="pill ok">${v.label}</span>${ic('chev', 'muted')}</a>`).join('')}</div>
        <div class="section-title">Can't be approved yet</div>
        <div class="list"><a class="item" href="#review/4" style="text-decoration:none;color:inherit">${prov('claude')}<span class="grow"><strong>Patch report checks</strong><span class="sub">3 files · +148 −22 · secret scan failed</span></span><span class="pill bad">Check failed</span>${ic('chev', 'muted')}</a></div>`;
    } else if (t === 'applied') {
      inner += `<table class="table"><thead><tr><th>Change</th><th class="hide-sm">By</th><th>Commit</th><th class="hide-sm">When</th></tr></thead><tbody>
        ${[['Keep container paths with .env', 'codex', '8e09dc1', 'Today'], ['Memory guide: describe check', 'opencode', 'b5193e3', 'Yesterday'], ['Tests for rules', 'local', '7d2a90f', 'Mon']].map(([a, k, c, w]) => `<tr><td>${a}</td><td class="hide-sm"><span class="row">${prov(k, 'sm')}${PROV[k].short}</span></td><td class="mono">${c}</td><td class="hide-sm muted">${w}</td></tr>`).join('')}</tbody></table>`;
    } else {
      inner += `<table class="table"><thead><tr><th>Run</th><th>Models</th><th class="hide-sm">Time</th><th>Result</th></tr></thead><tbody>
        ${[['Pricing page', ['codex', 'opencode', 'local'], '18 min', '<span class="pill">Running</span>'], ['Account settings', ['codex'], '6 min', '<span class="pill warn">Needs you</span>'], ['Footer links', ['claude'], '3 min', '<span class="pill ok">Ready</span>']].map(([a, ks, tm, st]) => `<tr><td>${a}</td><td><span class="row" style="gap:4px">${ks.map((k) => prov(k, 'sm')).join('')}</span></td><td class="hide-sm num muted">${tm}</td><td>${st}</td></tr>`).join('')}</tbody></table>`;
    }
    return page('Fieldwork', 'Review', inner);
  }
  function reviewDetail(r) {
    const failed = r.id === '4';
    const v = failed ? { k: 'claude', title: 'Patch report checks', sub: '3 files · +148 −22' } : REVIEWS[(+r.id - 1) % 3];
    const checks = failed ? [['Tests', '18 passed', 'ok'], ['Types', 'No errors', 'ok'], ['Secret scan', '1 token in report.ts', 'bad'], ['Design check', 'Not run', '']] : [['Tests', '24 passed', 'ok'], ['Types', 'No errors', 'ok'], ['Secret scan', 'Clean', 'ok'], ['Design check', '1 note · spacing', 'warn'], ['Desktop & phone', 'Screenshots match rev 8f3c21a', 'ok']];
    const files = [['src/pages/pricing/index.tsx', 64, 0], ['src/components/PricingCard.tsx', 58, 0], ['src/components/PlanToggle.tsx', 31, 0], ['src/data/plans.ts', 22, 0], ['src/styles/pricing.css', 33, 2], ['src/nav.ts', 4, 2]];
    return top('Review', v.title, `<a class="nav-item" href="#review" style="width:auto;border:1px solid var(--line);font-size:12px">${ic('back')}Queue</a>`) +
      `<div class="body"><section class="main scroll"><div class="page">
        ${failed ? `<div class="banner bad">${ic('alert')}A required check failed. Approval is off until it passes.<button>Send back to Claude</button></div>` : ''}
        <div class="page-head"><div class="row">${prov(v.k, 'lg')}<div><h2>${v.title}</h2><p>${v.sub} · rev <span class="mono">8f3c21a</span></p></div></div>
          <div class="actions"><button class="quiet">Request changes</button><button class="primary" ${failed ? 'disabled' : ''}>${ic('check')}Approve &amp; apply</button></div></div>
        <div class="grid g2" style="margin-bottom:22px">${[['Problem', 'No pricing page.'], ['Change', 'New page, cards and a monthly/yearly toggle.'], ['Scope', 'src/pages/pricing, 2 components'], ['Verification', 'Tests, types, screenshots at 1440 and 390']].map(([a, b]) => `<div class="card"><div class="xs muted">${a}</div><div class="sm" style="margin-top:3px">${b}</div></div>`).join('')}</div>
        <div class="grid g2">
          <div><div class="section-title">${ic('check')}Checks · evidence</div><div class="list">${checks.map(([a, b, c]) => `<div class="item"><span class="dot ${c === 'ok' ? '' : c === 'bad' ? 'bad' : c === 'warn' ? 'wait' : 'off'}"></span><span class="grow">${a}<span class="sub">${b}</span></span></div>`).join('')}</div></div>
          <div><div class="section-title">${ic('agents')}Agent's view · model judgment</div><div class="card sm secondary" style="line-height:1.6">Matches the reference's spacing and type. Yearly prices are hard-coded; worth moving to the CMS later.<div class="xs muted" style="margin-top:8px">Local model · not a check</div></div></div>
        </div>
        <div class="section-title">Files</div>
        <table class="table"><tbody>${files.slice(0, failed ? 3 : 6).map(([f, a, d]) => `<tr><td class="mono">${f}</td><td class="num mono" style="text-align:right;width:110px"><span class="diff-add">+${a}</span> <span class="diff-del">−${d}</span></td></tr>`).join('')}</tbody></table>
      </div></section></div>`;
  }

  function agentsView(r) {
    let inner = `<div class="page-head"><div><h2>Agents</h2><p>${MEM === '1' ? 'Your plans and how much is left.' : 'The agents on this computer.'}</p></div><div class="actions"><button class="quiet">${ic('refresh')}Check again</button><button>${ic('plus')}Connect</button></div></div>`;
    if (r.s === 'loading') return page('Workspace', 'Agents', inner + skel());
    if (r.s === 'empty') return page('Workspace', 'Agents', inner + empty('agents', 'No agents found', 'Install one, then check again.', `<code class="mono">npm i -g @openai/codex</code>`));
    inner += `<div class="grid">${AGENTS.map((a) => `<div class="card">
        <div class="row">${prov(a.k, 'lg')}<div class="grow"><strong style="font-weight:600">${PROV[a.k].name}</strong><div class="xs muted">${a.plan} · <span class="mono">${a.ver}</span></div></div>
          <span class="pill ${a.cls}">${a.state}</span>
          <button class="quiet ${a.planner ? 'on' : ''}" aria-pressed="${!!a.planner}" style="font-size:12px">${ic('star')}${a.planner ? 'Planner' : 'Make planner'}</button></div>
        ${MEM === '1' && a.h5 != null ? `<div class="grid g2" style="margin-top:12px">
            <div><div class="kv"><span>5-hour window</span><b class="num">${a.h5}%</b></div><div class="meter ${a.h5 >= 100 ? 'warn' : ''}"><span style="width:${a.h5}%"></span></div><div class="xs muted" style="margin-top:4px">Resets in ${a.reset5}</div></div>
            <div><div class="kv"><span>Weekly</span><b class="num">${a.wk}%</b></div><div class="meter"><span style="width:${a.wk}%"></span></div><div class="xs muted" style="margin-top:4px">Resets in ${a.resetWk}</div></div></div>` : ''}
        ${a.models ? `<div style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap">${a.models.map((m) => `<span class="pill">${m}</span>`).join('')}</div>` : ''}
      </div>`).join('')}</div>
      ${MEM === '1' ? `<p class="xs muted" style="margin-top:12px">Read from each agent's own plan. Where a model has no plan, acp counts its own requests.</p>` : `<p class="xs muted" style="margin-top:12px">Usage lives in each thread's panel.</p>`}`;
    return page('Workspace', 'Agents', inner);
  }

  function memoryView(r) {
    if (MEM === '2') { panelTab = 'context'; go('thread'); return ''; }
    const t = r.id || 'layers';
    let inner = `<div class="page-head"><div><h2>Memory</h2><p>One memory every agent reads. Plain files; you approve changes.</p></div></div>`;
    if (r.s === 'loading') return page('Fieldwork', 'Memory', inner + skel(4));
    if (r.s === 'empty') return page('Fieldwork', 'Memory', inner + empty('memory', 'No memory yet', 'acp found AGENTS.md and CLAUDE.md in this project.', `<button class="primary">Set up from those files</button>`));
    inner += tabs([['layers', 'Layers'], ['knowledge', 'Knowledge'], ['rules', 'Rules', 2], ['proposed', 'Proposed', 2], ['receives', 'What a file gets'], ['import', 'Import', 5], ['sync', 'AGENTS.md']], t, 'memory');
    if (t === 'layers') {
      inner += `<table class="table"><thead><tr><th>Layer</th><th class="hide-sm">Holds</th><th>Where</th><th class="hide-sm">In Git</th><th>Now</th></tr></thead><tbody>
        ${[['You', 'Preferences', 'user.md', 'No', '6 lines'], ['Project', 'Goals, rules, decisions', '.acp/knowledge.md', 'Yes', '1.2 KB'], ['Folder rules', 'Per-path rules, past mistakes', '.acp/rules/*.md', 'Yes', '2 rules'], ['Task', 'Checkpoints, handoff.md', '.acp/local/', 'No', '4 tasks']].map(([a, b, c, d, e], i) => `<tr><td><span class="row"><span class="layer" style="padding:0;border:0"><span class="n">${i + 1}</span></span>${a}</span></td><td class="hide-sm secondary">${b}</td><td class="mono">${c}</td><td class="hide-sm">${d}</td><td class="num">${e}</td></tr>`).join('')}</tbody></table>
        <div class="section-title">When layers disagree · task on <span class="mono">compose.yaml</span></div>
        <table class="table"><tbody>${[['You', 'Keep settings in .env', 'Overridden', ''], ['Project', 'Use Docker for local runs', 'Kept', ''], ['docker-env', 'Use env_file in compose', 'Wins', 'win']].map(([a, b, c, w]) => `<tr><td style="width:24%">${a}</td><td class="secondary">${b}</td><td class="${w}" style="text-align:right">${c}</td></tr>`).join('')}</tbody></table>`;
    } else if (t === 'knowledge') {
      inner += `<div class="list">${[['Goals', 'Free workspace; agents share one memory.'], ['Rules', 'Branch → PR → dev. Test first.'], ['Decisions', 'Memory is layered; narrower wins.']].map(([a, b]) => `<div class="item"><span class="grow"><strong>${a}</strong><span class="sub">${b}</span></span><button class="quiet">Edit</button></div>`).join('')}</div><p class="xs muted mono" style="margin-top:10px">.acp/knowledge.md · 1.2 KB · in Git</p>`;
    } else if (t === 'rules') {
      inner += `<table class="table"><thead><tr><th>Rule</th><th>Applies to</th><th class="hide-sm">From</th></tr></thead><tbody>${[['docker-env', 'compose.yaml, Dockerfile', 'A past mistake'], ['memory-module', 'src/memory/**', 'You']].map(([a, b, c]) => `<tr><td class="mono">${a}</td><td class="mono secondary">${b}</td><td class="hide-sm">${c}</td></tr>`).join('')}</tbody></table>`;
    } else if (t === 'proposed') {
      inner += `<div class="grid">${[['codex', 'Prices live in src/data/plans.ts.', 'Project knowledge'], ['claude', 'Never commit .env files in compose examples.', 'Rule · docker-env']].map(([k, a, b]) => `<div class="card row">${prov(k)}<div class="grow"><div class="sm">“${a}”</div><div class="xs muted">To ${b}</div></div><button class="quiet">Decline</button><button class="primary">Accept</button></div>`).join('')}</div>`;
    } else if (t === 'receives') {
      inner += `<div class="row" style="margin-bottom:14px"><input class="mono" value="compose.yaml" aria-label="File path" style="width:280px"></div>
        <div class="list">${[['1', 'You', '6 lines'], ['2', 'Project knowledge', '1.2 KB'], ['3', 'docker-env rule', 'matches compose.yaml'], ['4', 'Task checkpoint', '14:02']].map(([n, a, b]) => `<div class="item"><span class="layer" style="padding:0;border:0"><span class="n">${n}</span></span><span class="grow">${a}</span><span class="xs muted">${b}</span></div>`).join('')}</div>`;
    } else if (t === 'import') {
      inner += `<div class="list">${[['AGENTS.md', 'Project root'], ['CLAUDE.md', 'Project root'], ['.cursor/rules/', '3 files'], ['GEMINI.md', 'Project root'], ['~/.claude/CLAUDE.md', 'Your preferences']].map(([a, b]) => `<div class="item">${ic('file', 'muted')}<span class="grow"><span class="mono">${a}</span><span class="sub">${b}</span></span><button>Review &amp; import</button></div>`).join('')}</div>`;
    } else {
      inner += `<div class="card row">${ic('refresh', 'muted')}<div class="grow"><strong class="sm" style="font-weight:550">AGENTS.md is in sync</strong><div class="xs muted">acp writes one marked block. Your text stays yours.</div></div><button class="toggle on" aria-pressed="true" aria-label="Keep AGENTS.md in sync"></button></div>`;
    }
    return page('Fieldwork', 'Memory', inner);
  }

  const ART = [
    { n: 'Fieldwork reference', c: ['#1f3b2f', '#e8efe9', '#d9a441', '#7fa68e'], tag: 'Skill attached', ok: true },
    { n: 'Quiet dashboard', c: ['#f4f2ee', '#2b2b2b', '#c4532c', '#d8d2c6'], tag: 'Analyzing…' },
    { n: 'Editorial type', c: ['#fbfaf7', '#141414', '#2f55d4', '#e3e0d8'], tag: 'Needs review' },
  ];
  const art = (c) => `<svg class="art" viewBox="0 0 160 100" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><rect width="160" height="100" fill="${c[1]}"/><rect x="0" y="0" width="160" height="14" fill="${c[0]}"/><rect x="12" y="24" width="64" height="8" rx="2" fill="${c[0]}"/><rect x="12" y="36" width="44" height="4" rx="2" fill="${c[3]}"/><rect x="12" y="52" width="40" height="36" rx="4" fill="${c[3]}"/><rect x="60" y="52" width="40" height="36" rx="4" fill="${c[0]}"/><rect x="108" y="52" width="40" height="36" rx="4" fill="${c[3]}"/><rect x="66" y="78" width="28" height="6" rx="3" fill="${c[2]}"/></svg>`;
  function libraryView(r) {
    const t = r.id || 'designs';
    let inner = `<div class="page-head"><div><h2>Library</h2><p>References become skills your agents can use.</p></div><div class="actions"><button>${ic('plus')}${t === 'designs' ? 'Add reference' : 'Import'}</button></div></div>` +
      tabs([['designs', 'Designs', 3], ['skills', 'Skills & plugins', 5]], t, 'library');
    if (r.s === 'empty') return page('Workspace', 'Library', inner + empty('image', 'No references yet', 'Add an image, video or link.', `<button class="primary">${ic('plus')}Add reference</button>`));
    if (t === 'designs') {
      const a = ART[0];
      inner += `<div class="grid g3">${ART.map((x) => `<button class="ref">${art(x.c)}<span class="meta"><strong>${x.n}</strong><span class="pill ${x.ok ? 'ok' : ''}" style="margin-top:6px">${x.tag}</span></span></button>`).join('')}</div>
        <div class="section-title">${a.n} · what acp read</div>
        <table class="table"><tbody>
          <tr><td style="width:28%">Palette</td><td><span class="swatches" style="margin:0">${a.c.map((c) => `<i style="background:${c}"></i>`).join('')}</span></td><td class="xs muted" style="text-align:right">From source</td></tr>
          <tr><td>Type</td><td>Grotesk sans, 2 weights</td><td class="xs muted" style="text-align:right">Estimate</td></tr>
          <tr><td>Spacing</td><td class="mono">8 · 16 · 24 · 48</td><td class="xs muted" style="text-align:right">Estimate</td></tr>
          <tr><td>Components</td><td>Cards, toggle, nav</td><td class="xs muted" style="text-align:right">From source</td></tr>
          <tr><td>Motion</td><td class="muted">Needs a video</td><td></td></tr>
        </tbody></table>
        <div class="row" style="margin-top:12px"><span class="pill ok">${ic('check')}Skill accepted</span><span class="xs muted">Attached to Pricing page</span><button class="quiet spacer">Edit skill</button></div>`;
    } else {
      inner += `<table class="table"><thead><tr><th>Name</th><th class="hide-sm">From</th><th class="hide-sm">Works with</th><th>On</th></tr></thead><tbody>
        ${[['impeccable', 'Built in · Apache-2.0', 'All', true], ['huashu-design', 'Built in · MIT', 'All', true], ['awwwards', 'Built in · MIT', 'All', false], ['fieldwork-style', 'Your reference', 'All', true], ['github', 'Imported from Claude Code', 'Claude, Codex', true]].map(([a, b, c, on]) => `<tr><td class="mono">${a}</td><td class="hide-sm secondary">${b}</td><td class="hide-sm secondary">${c}</td><td><button class="toggle ${on ? 'on' : ''}" aria-pressed="${on}" aria-label="${a}"></button></td></tr>`).join('')}</tbody></table>`;
    }
    return page('Workspace', 'Library', inner);
  }

  function savedView(r) {
    let inner = `<div class="page-head"><div><h2>Saved</h2><p>Replies and excerpts you kept.</p></div></div>
      <div class="row" style="margin-bottom:16px;flex-wrap:wrap"><label class="row grow" style="min-width:200px;border:1px solid var(--line);border-radius:var(--radius-md);padding:0 10px;background:var(--surface)">${ic('search', 'muted')}<input placeholder="Search saved" style="border:0;flex:1;background:transparent" aria-label="Search saved"></label>
      <div class="seg" style="margin:0;width:auto">${['All', 'This project', 'This thread'].map((x, i) => `<button class="${i === 0 ? 'on' : ''}" style="padding:0 10px">${x}</button>`).join('')}</div></div>`;
    if (r.s === 'empty') return page('Workspace', 'Saved', inner + empty('bookmark', 'Nothing saved', 'Use the bookmark under any reply.'));
    inner += `<div class="grid">${[['claude', '“Use the saved reference, build the page, and check it at desktop and phone sizes.”', 'Pricing page', 'Project', 'Good default for page work'], ['codex', '“Prices live in src/data/plans.ts; the toggle reads from there.”', 'Pricing page', 'Thread', ''], ['opencode', '“Run the docker check before changing compose.yaml.”', 'Docker setup', 'Project', 'Pair with docker-env rule']].map(([k, q, th, sc, note]) => `<div class="card">
        <div class="sm" style="line-height:1.6">${q}</div>
        ${note ? `<div class="xs secondary" style="margin-top:6px">${ic('plan', 'xs')} ${note}</div>` : ''}
        <div class="row" style="margin-top:10px">${prov(k, 'sm')}<span class="xs muted grow">${th} · ${sc}</span><button class="quiet" style="font-size:12px">${ic('link')}Source</button><button style="font-size:12px">Use</button></div></div>`).join('')}</div>`;
    return page('Workspace', 'Saved', inner);
  }

  function settingsView() {
    const row = (a, b, ctl) => `<div class="item"><span class="grow">${a}${b ? `<span class="sub">${b}</span>` : ''}</span>${ctl}</div>`;
    const seg = (opts, on) => `<div class="seg" style="margin:0">${opts.map((o) => `<button class="${o === on ? 'on' : ''}" style="padding:0 10px">${o}</button>`).join('')}</div>`;
    const inner = `<div class="page-head"><div><h2>Settings</h2></div></div>
      <div class="section-title">Appearance</div><div class="list">${row('Theme', '', seg(['Dark', 'Light', 'System'], theme === 'dark' ? 'Dark' : 'Light'))}</div>
      <div class="section-title">Work</div><div class="list">
        ${row('Planner', 'Plans big tasks and routes the parts', `<button class="quiet">${prov('codex', 'sm')}Codex ${ic('down')}</button>`)}
        ${row('Plan first', 'Show the plan before work starts', '<button class="toggle on" aria-pressed="true" aria-label="Plan first"></button>')}
        ${row('Small tasks to small models', 'Skips the planner for quick fixes', '<button class="toggle on" aria-pressed="true" aria-label="Small tasks to small models"></button>')}
        ${row('Changes need your approval', 'Always on', `<span class="muted">${ic('lock')}</span>`)}</div>
      <div class="section-title">Data</div><div class="list">${row('acp data folder', '<span class="mono">~/Library/Application Support/acp</span>', '<button class="quiet">Open</button>')}</div>
      <div class="section-title">Help</div><div class="list">${row('Report a problem', 'Opens a prefilled issue. You see it before it is sent.', '<button>Report</button>')}</div>`;
    return page('Workspace', 'Settings', inner);
  }

  function welcomeView(r) {
    const step = ['1', '2', '3'].includes(r.s) ? +r.s : 1;
    const steps = `<div class="steps">${[1, 2, 3].map((i) => `<i class="${i <= step ? 'on' : ''}"></i>`).join('')}</div><span class="xs muted">Step ${step} of 3</span>`;
    let body;
    if (step === 1) body = `<h2>Your agents</h2><p>Found on this computer. acp never asks for your passwords.</p>
      <div class="list">${AGENTS.map((a) => `<div class="item">${prov(a.k)}<span class="grow"><strong>${PROV[a.k].name}</strong><span class="sub">${a.plan}</span></span><span class="pill ok">${ic('check')}Signed in</span></div>`).join('')}</div>
      <div class="row" style="margin-top:20px"><button class="quiet">${ic('refresh')}Check again</button><a class="nav-item primary spacer" href="#welcome?s=2" style="width:auto;color:var(--on-accent)">Continue</a></div>`;
    else if (step === 2) body = `<h2>Pick a project</h2><p>Any Git folder.</p>
      <div class="list">${[['fieldwork', '~/code/fieldwork'], ['personal-site', '~/code/personal-site']].map(([a, b], i) => `<button class="item">${ic('folder', 'muted')}<span class="grow"><strong>${a}</strong><span class="sub mono">${b}</span></span>${i === 0 ? `<span class="pill ok">${ic('check')}</span>` : ''}</button>`).join('')}</div>
      <div class="row" style="margin-top:20px"><button class="quiet">${ic('folder')}Open another folder</button><a class="nav-item primary spacer" href="#welcome?s=3" style="width:auto;color:var(--on-accent)">Continue</a></div>`;
    else body = `<h2>Memory</h2><p>acp found notes your agents already use.</p>
      <div class="list">${['AGENTS.md', 'CLAUDE.md'].map((a) => `<div class="item">${ic('file', 'muted')}<span class="grow mono">${a}</span><button class="toggle on" aria-pressed="true" aria-label="Use ${a}"></button></div>`).join('')}</div>
      <div class="row" style="margin-top:20px"><a class="nav-item quiet" href="#thread?s=empty" style="width:auto">Skip</a><a class="nav-item primary spacer" href="#thread?s=empty" style="width:auto;color:var(--on-accent)">Start</a></div>`;
    return `<div class="scroll" style="height:100%;background:var(--surface)"><div class="center"><div class="hero"><span class="mark">${ACP_LOGO.lockup(LOGO, 30)}</span><div style="margin-top:28px">${steps}</div>${body}</div></div></div>`;
  }
  function errorView(r) {
    const git = r.s === 'git';
    return `<div class="scroll" style="height:100%;background:var(--surface)"><div class="center"><div class="hero">
      <span class="mark">${ACP_LOGO.lockup(LOGO, 26)}</span>
      <h2 style="margin-top:28px">${git ? 'That folder isn’t a Git project' : 'Can’t reach acp'}</h2>
      <p>${git ? 'acp keeps each task in its own Git worktree, so it needs Git.' : 'The local server stopped. Your work is saved at the last checkpoint.'}</p>
      ${git ? `<code class="mono card" style="display:block">git init</code>` : `<code class="mono card" style="display:block">acp ui</code>`}
      <div class="row" style="margin-top:18px"><button class="primary">${ic('refresh')}${git ? 'Check again' : 'Try again'}</button><button class="quiet">Report a problem</button></div>
    </div></div></div>`;
  }

  /* ---------- render ---------- */
  const VIEWS = { thread: threadView, review: reviewView, agents: agentsView, memory: memoryView, library: libraryView, saved: savedView, settings: settingsView, welcome: welcomeView, error: errorView };
  function render() {
    const r = route();
    const view = VIEWS[r.page] || threadView;
    const full = r.page === 'welcome' || r.page === 'error';
    const html = view(r);
    if (!html) return;
    $('#root').innerHTML = full
      ? `<div style="height:${CONTROLS ? 'calc(100dvh - 30px)' : '100dvh'}">${html}</div>${strip(r)}`
      : `<div class="app ${sideCollapsed ? 'collapsed' : ''}">${sidebar(r)}<div class="scrim" id="scrim"></div><div class="main" style="min-height:0">${html}</div></div>${strip(r)}`;
    if ($('#ask')) $('#ask').value = draft;
    document.querySelectorAll('#root .table').forEach((t) => { const w = document.createElement('div'); w.className = 'tw'; t.replaceWith(w); w.appendChild(t); });
    document.title = `acp · ${r.page[0].toUpperCase() + r.page.slice(1)}`;
  }
  document.addEventListener('click', (e) => {
    const t = e.target.closest('button,[data-act]');
    if (!t) return;
    if (t.id === 'themeBtn') { const n = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; localStorage.setItem('acp-theme', n); const p = new URLSearchParams(location.search); p.delete('theme'); location.search = p.toString(); return; }
    if (t.id === 'menuBtn' || t.id === 'sideClose') {
      if (window.innerWidth <= 650) { const open = t.id === 'menuBtn'; $('#sidebar').classList.toggle('open', open); $('#scrim').classList.toggle('open', open); return; }
      sideCollapsed = !sideCollapsed; localStorage.setItem('acp-side', sideCollapsed ? 'closed' : 'open'); render(); return;
    }
    if (t.dataset.act === 'panel') { panelOpen = !panelOpen; render(); return; }
    if (t.dataset.act === 'wide') { panelWide = !panelWide; render(); return; }
    if (t.dataset.act === 'worker-back') { workerOpen = -1; render(); return; }
    if (t.dataset.worker) { workerOpen = +t.dataset.worker; render(); return; }
    if (t.dataset.tab) { panelTab = t.dataset.tab; render(); return; }
    if (t.dataset.pop) { popover = popover === t.dataset.pop ? '' : t.dataset.pop; render(); return; }
    if (t.classList.contains('toggle')) { t.classList.toggle('on'); t.setAttribute('aria-pressed', t.classList.contains('on')); }
  });
  document.addEventListener('click', (e) => { if (e.target.id === 'scrim') { $('#sidebar').classList.remove('open'); e.target.classList.remove('open'); } });
  document.addEventListener('input', (e) => { if (e.target.id === 'ask') draft = e.target.value; });
  window.addEventListener('hashchange', () => { workerOpen = -1; popover = ''; render(); });
  if (CONTROLS) document.body.classList.add('controls');
  render();
})();
