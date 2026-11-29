// The clickable desktop-app preview on the landing page. It is an illustration:
// no agent runs, nothing is sent anywhere. Plain JS with no build step, so the
// page stays a folder of static files that any host can serve.
(function () {
  var root = document.getElementById('app-demo');
  if (!root) return;

  var state = { view: 'thread', orch: { claude: true, codex: false, antigravity: false, opencode: false }, cat: 'All', ref: 'calm', mem: 'acp', note: '', open: 'api', handoff: '', rv: 'api', tab: 'guide', stop: 0, approved: {}, made: {}, logs: true, halted: {}, sent: 0 };
  var handlers = [];

  function set(patch) { for (var k in patch) state[k] = patch[k]; render(); }
  // Each render registers its click handlers by index; one listener on the root dispatches them.
  function on(fn) { handlers.push(fn); return ' data-h="' + (handlers.length - 1) + '"'; }
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function go(view) { return function () { set({ view: view, note: '' }); }; }
  function copy(o) { var r = {}; for (var k in o) r[k] = o[k]; return r; }

  var taskDefs = [
    { id: 'screens', name: 'Onboarding screens', agent: 'Antigravity', initial: 'A', tint: '#7DD3C0', st: 'running', cps: [['Screens 1–2 done', '4 min ago'], ['Started', '12 min ago']], handoff: function () { return 'goal   onboarding screens\nscope  app/onboarding/**\nskill  design/' + state.ref + '\nnext   memory picker step'; } },
    { id: 'api', name: 'Account API', agent: 'Codex', initial: 'X', tint: '#8AA4FF', st: 'ready', swapped: true, cps: [['Tests pass · ready to review', '1 min ago'], ['Codex took over', '6 min ago'], ['Tests failed twice', '9 min ago']], handoff: function () { return 'goal     account API\nscope    src/api/account/**\ndone     schema, routes · a1b2c3\nfailing  tests/account.test.ts:41\nnext     hash password before save'; } },
    { id: 'mem', name: 'Memory picker', agent: 'Nemotron 3 Super', initial: 'N', tint: '#A3E635', st: 'running', cps: [['Folder picker works', '3 min ago']], handoff: function () { return 'goal   memory location picker\nscope  src/memory/storage/**\nnext   validate folder permissions'; } },
    { id: 'copy', name: 'Empty states', agent: 'Big Pickle · free', initial: 'B', tint: '#86EFAC', st: 'ready', cps: [['Ready to review', '2 min ago']], handoff: function () { return 'goal   empty states\nscope  app/onboarding/copy.ts'; } },
    { id: 'tests', name: 'Tests', agent: 'Llama 3.1 · local', initial: 'L', tint: '#FCD34D', st: 'waiting', cps: [['Waiting for the other 4', '']], handoff: function () { return 'waiting on screens, api, mem, copy'; } }
  ];
  var stMeta = { running: ['working', '#8AA4FF'], ready: ['ready', '#FBBF24'], approved: ['queued', '#4ADE80'], waiting: ['waiting', '#6B6B74'], stopped: ['stopped', '#F87171'] };
  var meta = {
    claude: { name: 'Claude Code', initial: 'C', tint: '#E8A87C', h5: 64, wk: 31 },
    codex: { name: 'Codex', initial: 'X', tint: '#8AA4FF', h5: 40, wk: 92 },
    antigravity: { name: 'Antigravity', initial: 'A', tint: '#7DD3C0', h5: 12, wk: 20 },
    opencode: { name: 'OpenCode', initial: 'O', tint: '#C4B5FD', h5: 5, wk: 8 }
  };
  var reviewDefs = {
    api: { name: 'Account API', agent: 'Codex', plus: '+38', minus: '−4', preview: 'docker run acp:pr-14',
      checks: [['✓', 'Tests', '41 passed'], ['✓', 'Types', ''], ['✓', 'Scope', 'src/api/account'], ['✓', 'Secrets', 'none'], ['!', 'Security', 'login.ts:18 uses ==='], ['✓', 'AI slop', 'no new dependencies']],
      report: [['Problem', 'New accounts stored the password as plain text.'], ['Change', 'Hash the password before saving, using the existing helper.'], ['Scope', 'src/api/account/** · no new dependencies'], ['Verification', 'npm test, 41 passed. The new test fails on main and passes here.']],
      stops: [
        { title: 'Start with the failing test', file: 'account.test.ts', why: 'Why DeepSeek Flash failed twice.', lines: [[' ', 'expect(row.password).not.toBe("hunter2")']] },
        { title: 'The fix', file: 'account/create.ts', why: 'Uses the existing helper. No new dependency.', lines: [['-', 'await db.insert({ email, password })'], ['+', 'const hash = await hashPassword(password)'], ['+', 'await db.insert({ email, password: hash })']] },
        { title: 'Check: login compare', file: 'account/login.ts', why: 'Security note, from a tool: line 18 uses ===.', lines: [[' ', 'if (row.password === hash) {']] }
      ] },
    copy: { name: 'Empty states', agent: 'Big Pickle · free', plus: '+22', minus: '−9', preview: 'pr-15 preview',
      checks: [['✓', 'Tests', '12 passed'], ['✓', 'Types', ''], ['✓', 'Scope', 'copy.ts'], ['✓', 'Secrets', 'none'], ['✓', 'Security', ''], ['✓', 'AI slop', 'reuses Empty']],
      report: [['Problem', 'Empty screens showed nothing.'], ['Change', 'A title and one action on each empty state.'], ['Scope', 'app/onboarding/copy.ts'], ['Verification', 'npm test, 12 passed.']],
      stops: [{ title: 'Reuses the Empty component', file: 'copy.ts', why: 'No new component.', lines: [['+', 'agents: { title: "No agents yet", action: "Connect" }']] }] }
  };
  var refsAll = [
    { id: 'calm', name: 'Calm settings', cat: 'Minimal', bg: '#FFFFFF', fg: '#222222', accent: '#16A34A', font: 'Inter, sans-serif', radius: '6px' },
    { id: 'mono', name: 'Mono grid', cat: 'Minimal', bg: '#F4F4F2', fg: '#111111', accent: '#2F5BEA', font: 'Inter, sans-serif', radius: '3px' },
    { id: 'raw', name: 'Raw poster', cat: 'Brutalist', bg: '#FFE600', fg: '#000000', accent: '#FF3B00', font: "'Archivo Black', sans-serif", radius: '0px' },
    { id: 'orbit', name: 'Orbital UI', cat: 'Futuristic', bg: '#05060A', fg: '#9EF0FF', accent: '#7B5CFF', font: "'Space Grotesk', sans-serif", radius: '10px' },
    { id: 'garden', name: 'Garden boutique', cat: 'Floral', bg: '#F6EDE6', fg: '#3B2A22', accent: '#C2577A', font: "'Fraunces', serif", radius: '10px' },
    { id: 'kinetic', name: 'Kinetic type', cat: 'Motion', bg: '#141414', fg: '#FFFFFF', accent: '#FF6A3D', font: "'Space Grotesk', sans-serif", radius: '4px' }
  ];

  function stOf(t) { return state.approved[t.id] ? 'approved' : state.halted[t.id] && t.st === 'running' ? 'stopped' : t.st; }
  function setHalt(ids, onOff) { var h = copy(state.halted); ids.forEach(function (id) { if (onOff) h[id] = true; else delete h[id]; }); set({ halted: h }); }
  function chosen() { return Object.keys(state.orch).filter(function (k) { return state.orch[k]; }); }

  var BTN = 'border: 0; font: inherit; cursor: pointer;';
  var H1 = 'margin: 0; font-size: 21px; font-weight: 600; letter-spacing: -0.02em;';

  function sidebar(ready) {
    var threads = ['Onboarding flow', 'Import design references', 'handoff.md writer', 'Add Ollama models'].map(function (t, i) {
      return '<button type="button"' + on(go('thread')) + ' style="' + BTN + ' display: flex; align-items: center; gap: 9px; padding: 8px; border-radius: 7px; font-size: 13.5px; text-align: left; background: ' + (i === 0 && state.view === 'thread' ? '#18181C' : 'transparent') + '; color: ' + (i === 0 ? '#EDEDEF' : '#A1A1AA') + ';"><span style="width: 6px; height: 6px; border-radius: 3px; background: ' + (i === 0 ? '#4ADE80' : '#2E2E34') + '; flex: none;" aria-hidden="true"></span><span style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">' + esc(t) + '</span></button>';
    }).join('');
    var nav = [
      { id: 'review', label: 'Review', badge: ready ? String(ready) : '', fg: '#FBBF24' },
      { id: 'project', label: 'Project', badge: '1 failing', fg: '#F87171' },
      { id: 'agents', label: 'Agents', badge: '', fg: '#8A8A93' },
      { id: 'design', label: 'Design library', badge: '', fg: '#8A8A93' },
      { id: 'memory', label: 'Memory', badge: '', fg: '#8A8A93' }
    ].map(function (n) {
      var cur = state.view === n.id;
      return '<button type="button"' + on(go(n.id)) + (cur ? ' aria-current="page"' : '') + ' style="' + BTN + ' display: flex; align-items: center; gap: 10px; padding: 8px; border-radius: 7px; font-size: 13.5px; text-align: left; background: ' + (cur ? '#18181C' : 'transparent') + '; color: ' + (cur ? '#FFFFFF' : '#A1A1AA') + ';"><span style="flex: 1;">' + n.label + '</span><span style="font-size: 11.5px; color: ' + n.fg + ';">' + n.badge + '</span></button>';
    }).join('');
    return '<aside aria-label="App navigation" style="flex: 0 0 220px; background: #0D0D0F; border-right: 1px solid #1B1B1F; display: flex; flex-direction: column; padding: 14px 10px; box-sizing: border-box; gap: 18px;">' +
      '<div style="display: flex; align-items: center; justify-content: space-between; padding: 0 8px;"><span style="display: flex; align-items: center; gap: 9px; font-weight: 600;"><span style="width: 20px; height: 20px; border-radius: 5px; background: #EDEDEF;" aria-hidden="true"></span>ACP</span>' +
      '<button type="button"' + on(go('thread')) + ' aria-label="New thread" title="New thread" style="' + BTN + ' width: 28px; height: 28px; border-radius: 7px; background: #18181C; color: #EDEDEF; display: flex; align-items: center; justify-content: center;"><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M7 2v10M2 7h10"></path></svg></button></div>' +
      '<nav aria-label="Threads" style="display: flex; flex-direction: column; gap: 1px;">' + threads + '</nav><div style="flex: 1;"></div>' +
      '<nav aria-label="Sections" style="display: flex; flex-direction: column; gap: 1px;">' + nav + '</nav>' +
      '<div style="display: flex; align-items: center; justify-content: space-between; padding: 10px 8px 0; border-top: 1px solid #1B1B1F;"><span style="display: flex; align-items: center; gap: 8px; font-size: 13px; color: #A1A1AA;"><span style="width: 22px; height: 22px; border-radius: 11px; background: #26262B; color: #EDEDEF; display: flex; align-items: center; justify-content: center; font-size: 11px;">Y</span>you</span>' +
      '<button type="button"' + on(go('report')) + ' aria-label="Report a problem" title="Report a problem" style="' + BTN + ' width: 28px; height: 28px; border-radius: 7px; background: transparent; color: #8A8A93; display: flex; align-items: center; justify-content: center;"><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M3 13V2h7l-1.5 2.5L10 7H3"></path></svg></button></div></aside>';
  }

  function threadView(ready, runningIds) {
    var ch = chosen();
    var newHalted = !!state.halted.newwork;
    var working = runningIds.length + (state.sent > 0 && !newHalted ? 1 : 0);
    var stoppedN = taskDefs.filter(function (t) { return stOf(t) === 'stopped'; }).length + (state.sent > 0 && newHalted ? 1 : 0);
    var status = [working ? working + ' working' : '', ready ? ready + ' ready to review' : '', stoppedN ? stoppedN + ' stopped' : ''].filter(Boolean).join(' · ');
    var avatars = ch.map(function (k) { return '<span style="width: 22px; height: 22px; border-radius: 11px; background: ' + meta[k].tint + '; color: #09090A; font-size: 11px; font-weight: 600; display: flex; align-items: center; justify-content: center; border: 2px solid #09090A; margin-right: -6px;">' + meta[k].initial + '</span>'; }).join('');
    var orchLabel = ch.length ? ch.map(function (k) { return meta[k].name; }).join(' + ') : 'You';
    var orchShort = ch.length ? '★ ' + ch.map(function (k) { return meta[k].name.split(' ')[0]; }).join(' + ') : '★ None';

    var rows = taskDefs.map(function (t) {
      var st = stOf(t), m = stMeta[st], open = state.open === t.id, showH = state.handoff === t.id;
      var act = st === 'ready' ? ['Review', '#FBBF24', function () { set({ view: 'review', rv: t.id, tab: 'guide', stop: 0 }); }]
        : st === 'stopped' ? ['Resume', '#4ADE80', function () { setHalt([t.id], false); }] : null;
      var out = '<div style="border-bottom: 1px solid #17171A;"><div style="display: flex; align-items: center; gap: 10px; padding-right: 14px; background: ' + (open ? '#111114' : 'transparent') + ';">' +
        '<button type="button"' + on(function () { set({ open: open ? '' : t.id, handoff: '' }); }) + ' aria-expanded="' + open + '" style="' + BTN + ' flex: 1; min-width: 0; display: flex; align-items: center; gap: 12px; background: transparent; color: #EDEDEF; padding: 12px 0 12px 14px; text-align: left;"><span style="width: 8px; height: 8px; border-radius: 4px; background: ' + m[1] + '; flex: none;" aria-hidden="true"></span><span style="flex: 1;">' + esc(t.name) + '</span><span style="font-size: 12px; color: ' + m[1] + ';">' + m[0] + '</span></button>' +
        (act ? '<button type="button"' + on(act[2]) + ' style="font: inherit; cursor: pointer; border: 1px solid #2A2A30; background: transparent; color: ' + act[1] + '; border-radius: 6px; padding: 3px 9px; font-size: 12px;">' + act[0] + '</button>' : '') +
        '<span title="' + esc(t.agent) + '" style="width: 22px; height: 22px; border-radius: 6px; background: ' + t.tint + '; color: #09090A; font-size: 11px; font-weight: 600; display: flex; align-items: center; justify-content: center; flex: none;">' + t.initial + '</span></div>';
      if (open) {
        out += '<div style="padding: 0 14px 14px 34px; display: flex; flex-direction: column; gap: 10px;"><span style="font-size: 13px; color: #A1A1AA;">' + esc(t.agent) + (t.swapped ? '<span style="color: #FBBF24;"> · took over from DeepSeek Flash</span>' : '') + '</span><div style="display: flex; flex-direction: column; gap: 2px;">' +
          t.cps.map(function (c, i) { return '<div style="display: flex; align-items: center; gap: 10px; font-size: 12.5px; color: #8A8A93; padding: 4px 0;"><span style="width: 6px; height: 6px; border-radius: 3px; border: 1.5px solid ' + (i === 0 ? '#8AA4FF' : '#3A3A42') + '; box-sizing: border-box;" aria-hidden="true"></span><span style="flex: 1; color: ' + (i === 0 ? '#C9C9CF' : '#8A8A93') + ';">' + esc(c[0]) + '</span><span>' + esc(c[1]) + '</span></div>'; }).join('') +
          '</div><span style="display: flex; align-items: center; gap: 18px;"><button type="button"' + on(function () { set({ handoff: showH ? '' : t.id }); }) + ' aria-expanded="' + showH + '" style="' + BTN + ' background: transparent; color: #8A8A93; padding: 0; font-size: 12.5px; font-family: \'JetBrains Mono\', monospace;">' + (showH ? '− handoff.md' : '+ handoff.md') + '</button>' +
          (st === 'running' ? '<button type="button"' + on(function () { setHalt([t.id], true); }) + ' style="' + BTN + ' background: transparent; color: #8A8A93; padding: 0; font-size: 12.5px;">Stop this task</button>' : '') + '</span>' +
          (showH ? '<pre style="margin: 0; background: #0F0F12; border: 1px solid #1E1E22; border-radius: 8px; padding: 10px 12px; font-family: \'JetBrains Mono\', monospace; font-size: 11.5px; line-height: 1.65; color: #B4B4BC; white-space: pre-wrap;">' + esc(t.handoff()) + '</pre>' : '') + '</div>';
      }
      return out + '</div>';
    }).join('');

    var sent = '';
    if (state.sent > 0) {
      var dot = newHalted ? '#F87171' : '#8AA4FF';
      sent = '<div style="align-self: flex-end; background: #17171A; border-radius: 14px; padding: 11px 15px; max-width: 440px; line-height: 1.55;">Add a dark mode toggle to settings.</div><div style="display: flex; flex-direction: column; gap: 12px;"><div style="display: flex; align-items: center; gap: 10px; font-size: 13px; color: #8A8A93;"><span style="width: 8px; height: 8px; border-radius: 4px; background: ' + dot + ';" aria-hidden="true"></span>' + (newHalted ? 'Stopped' : state.sent === 2 ? 'Claude Code split this into 2 tasks' : 'Claude Code is working…') + '</div>' +
        (state.sent === 2 ? '<div style="border: 1px solid #1E1E22; border-radius: 12px; overflow: hidden;">' + [['Toggle in settings', 'Claude Code', 'C', '#E8A87C'], ['Dark colour tokens', 'DeepSeek Flash · free', 'D', '#93C5FD']].map(function (n) {
          return '<div style="display: flex; align-items: center; gap: 12px; padding: 12px 14px; border-bottom: 1px solid #17171A;"><span style="width: 8px; height: 8px; border-radius: 4px; background: ' + dot + ';" aria-hidden="true"></span><span style="flex: 1;">' + n[0] + '</span><span style="font-size: 12px; color: ' + dot + ';">' + (newHalted ? 'stopped' : 'working') + '</span><span title="' + n[1] + '" style="width: 22px; height: 22px; border-radius: 6px; background: ' + n[3] + '; color: #09090A; font-size: 11px; font-weight: 600; display: flex; align-items: center; justify-content: center;">' + n[2] + '</span></div>';
        }).join('') + '</div>' : '') + '</div>';
    }
    var send = function () { if (state.sent) return; set({ sent: 1 }); setTimeout(function () { set({ sent: 2 }); }, 1600); };

    return '<div style="display: flex; flex-direction: column; height: 900px;"><header style="display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 20px; border-bottom: 1px solid #1B1B1F;"><span style="font-size: 13.5px; color: #8A8A93;">acp-web <span style="color: #3A3A42;">/</span> <span style="color: #EDEDEF;">Onboarding flow</span></span><span style="font-size: 12.5px; color: #6B6B74;">' + status + '</span></header>' +
      '<div style="flex: 1; overflow: auto;"><div style="max-width: 640px; margin: 0 auto; padding: 44px 24px 24px; display: flex; flex-direction: column; gap: 28px;"><div style="align-self: flex-end; background: #17171A; border-radius: 14px; padding: 11px 15px; max-width: 440px; line-height: 1.55;">Build onboarding: sign up, connect agents, pick where memory lives.</div>' +
      '<div style="display: flex; flex-direction: column; gap: 12px;"><div style="display: flex; align-items: center; gap: 10px; font-size: 13px; color: #8A8A93;"><span style="display: flex;">' + avatars + '</span><span style="margin-left: 6px;">' + esc(orchLabel) + ' split this into ' + taskDefs.length + ' tasks</span></div><div style="border: 1px solid #1E1E22; border-radius: 12px; overflow: hidden;">' + rows + '</div></div>' + sent + '</div></div>' +
      '<div style="margin: 0 auto 22px; width: calc(100% - 48px); max-width: 640px; border: 1px solid #222227; background: #111114; border-radius: 16px; padding: 12px 12px 10px; display: flex; flex-direction: column; gap: 8px; box-sizing: border-box;"><label for="demo-ask" style="position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0);">Message</label><textarea id="demo-ask" rows="2" placeholder="Ask or build anything. @ picks an agent" style="border: 0; background: transparent; color: #EDEDEF; resize: none; font: inherit; font-size: 15px; outline: none; padding: 2px 4px;"></textarea>' +
      '<div style="display: flex; align-items: center; justify-content: space-between; gap: 8px;"><button type="button"' + on(go('agents')) + ' style="' + BTN + ' background: #1A1A1E; color: #C9C9CF; border-radius: 999px; padding: 6px 11px; font-size: 12.5px;">' + esc(orchShort) + '</button><span style="display: flex; align-items: center; gap: 8px;">' +
      (working > 0 ? '<button type="button"' + on(function () { setHalt(runningIds.concat(state.sent ? ['newwork'] : []), true); }) + ' aria-label="Stop all agents" title="Stop all agents" style="cursor: pointer; width: 32px; height: 32px; border: 1px solid #2A2A30; background: transparent; color: #EDEDEF; border-radius: 9px; display: flex; align-items: center; justify-content: center;"><span style="width: 10px; height: 10px; border-radius: 2px; background: currentColor;" aria-hidden="true"></span></button>' : '') +
      '<button type="button"' + on(send) + ' aria-label="Send" style="' + BTN + ' width: 32px; height: 32px; background: #EDEDEF; color: #09090A; border-radius: 9px; display: flex; align-items: center; justify-content: center;"><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M7 12V2M3 6l4-4 4 4"></path></svg></button></span></div></div></div>';
  }

  function reviewView() {
    var key = reviewDefs[state.rv] ? state.rv : 'api', rv = reviewDefs[key], approved = !!state.approved[key];
    var notes = rv.checks.filter(function (c) { return c[0] !== '✓'; }).length;
    var lineColor = { '+': ['#86EFAC', 'rgba(74,222,128,0.08)'], '-': ['#FCA5A5', 'rgba(248,113,113,0.08)'], ' ': ['#9A9AA3', 'transparent'] };
    var patches = ['api', 'copy', 'screens', 'mem'].map(function (id) {
      var t = taskDefs.filter(function (x) { return x.id === id; })[0], cur = key === id;
      return '<button type="button"' + on(reviewDefs[id] ? function () { set({ rv: id, stop: 0 }); } : function () {}) + (cur ? ' aria-current="page"' : '') + ' style="' + BTN + ' display: flex; align-items: center; gap: 10px; padding: 9px 8px; border-radius: 8px; background: ' + (cur ? '#18181C' : 'transparent') + '; color: #EDEDEF; font-size: 13.5px; text-align: left;"><span style="width: 7px; height: 7px; border-radius: 4px; background: ' + stMeta[stOf(t)][1] + '; flex: none;" aria-hidden="true"></span><span style="flex: 1;">' + t.name + '</span></button>';
    }).join('');
    var tabs = [['guide', 'Guide'], ['checks', notes ? 'Checks · ' + notes : 'Checks'], ['report', 'Report']].map(function (t) {
      var a = state.tab === t[0];
      return '<button type="button" role="tab" aria-selected="' + a + '"' + on(function () { set({ tab: t[0] }); }) + ' style="font: inherit; cursor: pointer; border: 0; border-bottom: 2px solid ' + (a ? '#EDEDEF' : 'transparent') + '; background: transparent; color: ' + (a ? '#FFFFFF' : '#8A8A93') + '; padding: 8px 10px; font-size: 13.5px; margin-bottom: -1px;">' + t[1] + '</button>';
    }).join('');
    var body;
    if (state.tab === 'checks') {
      body = '<div style="border: 1px solid #1E1E22; border-radius: 12px; overflow: hidden;">' + rv.checks.map(function (c) { return '<div style="display: flex; align-items: center; gap: 12px; padding: 11px 14px; border-bottom: 1px solid #17171A; font-size: 13.5px;"><span style="color: ' + (c[0] === '✓' ? '#4ADE80' : '#FBBF24') + '; font-family: \'JetBrains Mono\', monospace; width: 12px;">' + c[0] + '</span><span style="flex: 1;">' + c[1] + '</span><span style="font-size: 12px; color: #8A8A93;">' + esc(c[2]) + '</span></div>'; }).join('') + '</div>';
    } else if (state.tab === 'report') {
      body = '<div style="display: flex; flex-direction: column; gap: 16px; font-size: 14px; line-height: 1.55;">' + rv.report.map(function (r) { return '<div><p style="margin: 0 0 3px; font-size: 12px; color: #6B6B74;">' + r[0] + '</p><p style="margin: 0;">' + esc(r[1]) + '</p></div>'; }).join('') + '</div>';
    } else {
      body = '<div style="border: 1px solid #1E1E22; border-radius: 12px; overflow: hidden;">' + rv.stops.map(function (g, i) {
        var open = state.stop === i;
        return '<div style="border-bottom: 1px solid #17171A;"><button type="button"' + on(function () { set({ stop: open ? -1 : i }); }) + ' aria-expanded="' + open + '" style="' + BTN + ' width: 100%; display: flex; align-items: center; gap: 12px; background: ' + (open ? '#111114' : 'transparent') + '; color: #EDEDEF; padding: 12px 14px; text-align: left;"><span style="width: 20px; height: 20px; border-radius: 10px; background: #1A1A1E; color: #A1A1AA; font-size: 11px; display: flex; align-items: center; justify-content: center; flex: none;">' + (i + 1) + '</span><span style="flex: 1;">' + esc(g.title) + '</span><span style="font-family: \'JetBrains Mono\', monospace; font-size: 11.5px; color: #6B6B74;">' + esc(g.file) + '</span></button>' +
          (open ? '<div style="padding: 0 14px 14px 46px; display: flex; flex-direction: column; gap: 8px;"><span style="font-size: 13px; color: #A1A1AA; line-height: 1.5;">' + esc(g.why) + '</span><pre style="margin: 0; background: #0F0F12; border: 1px solid #1E1E22; border-radius: 8px; padding: 10px 12px; font-family: \'JetBrains Mono\', monospace; font-size: 11.5px; line-height: 1.7; white-space: pre-wrap;">' + g.lines.map(function (l) { return '<span style="display: block; color: ' + lineColor[l[0]][0] + '; background: ' + lineColor[l[0]][1] + ';">' + esc(l[0] + ' ' + l[1]) + '</span>'; }).join('') + '</pre></div>' : '') + '</div>';
      }).join('') + '</div>';
    }
    return '<div style="display: flex; height: 900px;"><div style="flex: 0 0 230px; border-right: 1px solid #1B1B1F; padding: 20px 10px; box-sizing: border-box; display: flex; flex-direction: column; gap: 2px;"><p style="margin: 0 8px 8px; font-size: 12px; color: #6B6B74;">Merge queue</p>' + patches + '</div>' +
      '<div style="flex: 1; min-width: 0; overflow: auto;"><div style="max-width: 720px; margin: 0 auto; padding: 32px; display: flex; flex-direction: column; gap: 22px;"><div style="display: flex; align-items: center; justify-content: space-between; gap: 16px;"><div><h3 style="' + H1 + ' margin-bottom: 4px;">' + rv.name + '</h3><p style="margin: 0; color: #8A8A93; font-size: 13px;">' + esc(rv.agent) + ' · <span style="font-family: \'JetBrains Mono\', monospace; color: #4ADE80;">' + rv.plus + '</span> <span style="font-family: \'JetBrains Mono\', monospace; color: #F87171;">' + rv.minus + '</span> · ' + (notes ? (rv.checks.length - notes) + ' checks passed · ' + notes + ' note' : 'all checks passed') + '</p></div>' +
      '<span style="display: flex; gap: 8px;"><button type="button" title="' + esc(rv.preview) + '" style="font: inherit; cursor: pointer; border: 1px solid #26262B; background: transparent; color: #EDEDEF; border-radius: 8px; padding: 8px 12px; font-size: 13px;">Preview</button><button type="button"' + on(function () { var n = copy(state.approved); n[key] = true; set({ approved: n }); }) + ' style="' + BTN + ' background: ' + (approved ? '#1A1A1E' : '#EDEDEF') + '; color: ' + (approved ? '#4ADE80' : '#09090A') + '; border-radius: 8px; padding: 8px 14px; font-size: 13px; font-weight: 600;">' + (approved ? 'Queued' : 'Approve') + '</button></span></div>' +
      '<div role="tablist" aria-label="Review" style="display: flex; gap: 4px; border-bottom: 1px solid #1B1B1F;">' + tabs + '</div>' + body + '</div></div></div>';
  }

  function agentsView() {
    var ch = chosen();
    var toggle = function (key) { return function () {
      var onNow = !state.orch[key];
      if (onNow && ch.length >= 2) { set({ note: 'Two at most. Unstar one first.' }); return; }
      var next = copy(state.orch); next[key] = onNow; set({ orch: next, note: '' });
    }; };
    var plans = Object.keys(meta).map(function (k) {
      var m = meta[k], used = Math.max(m.h5, m.wk), which = m.wk >= m.h5 ? 'weekly' : '5-hour', near = used >= 85, star = !!state.orch[k];
      return '<div style="border: 1px solid ' + (star ? '#3A3220' : '#1E1E22') + '; background: #0F0F12; border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 12px;"><div style="display: flex; align-items: center; justify-content: space-between;"><span style="display: flex; align-items: center; gap: 9px; font-weight: 500;"><span style="width: 24px; height: 24px; border-radius: 6px; background: ' + m.tint + '; color: #09090A; font-weight: 600; font-size: 12px; display: flex; align-items: center; justify-content: center;" aria-hidden="true">' + m.initial + '</span>' + m.name + '</span>' +
        '<button type="button"' + on(toggle(k)) + ' aria-pressed="' + star + '" aria-label="Orchestrator: ' + m.name + '" title="Orchestrator" style="' + BTN + ' background: transparent; color: ' + (star ? '#FBBF24' : '#3A3A42') + '; font-size: 17px; line-height: 1; padding: 4px;">★</button></div>' +
        '<div title="5-hour ' + m.h5 + '% · weekly ' + m.wk + '%" style="display: flex; flex-direction: column; gap: 6px;"><span style="height: 4px; border-radius: 2px; background: #1A1A1E; overflow: hidden;"><span style="display: block; height: 4px; width: ' + used + '%; background: ' + (near ? '#F87171' : used >= 65 ? '#FBBF24' : '#4ADE80') + ';"></span></span><span style="font-size: 12px; color: ' + (near ? '#FBBF24' : '#8A8A93') + ';">' + which + ' ' + used + '%' + (near ? ' · paused for new work' : '') + '</span></div></div>';
    }).join('');
    var workers = [['Nemotron 3 Super', '#A3E635', 'reasoning'], ['Big Pickle', '#86EFAC', 'code · free'], ['DeepSeek Flash', '#93C5FD', 'fast'], ['MiniMax', '#FDA4AF', 'image'], ['Llama 3.1 8B', '#FCD34D', 'local · private']].map(function (w) {
      return '<div style="display: flex; align-items: center; gap: 12px; padding: 10px 14px; border-bottom: 1px solid #17171A; font-size: 13.5px;"><span style="width: 8px; height: 8px; border-radius: 4px; background: ' + w[1] + ';" aria-hidden="true"></span><span style="flex: 1;">' + w[0] + '</span><span style="font-size: 12px; color: #8A8A93;">' + w[2] + '</span></div>';
    }).join('');
    return '<div style="padding: 44px 56px; max-width: 860px; box-sizing: border-box; display: flex; flex-direction: column; gap: 26px; height: 900px; overflow: auto;"><div style="display: flex; align-items: center; justify-content: space-between; gap: 16px;"><h3 style="' + H1 + '">Agents</h3><button type="button" style="font: inherit; cursor: pointer; border: 1px solid #26262B; background: transparent; color: #EDEDEF; padding: 7px 12px; border-radius: 8px; font-size: 13px;">Connect</button></div>' +
      (state.note ? '<p style="margin: -12px 0 0; color: #FBBF24; font-size: 13px;">' + esc(state.note) + '</p>' : '') +
      '<section style="display: flex; flex-direction: column; gap: 10px;"><h4 style="margin: 0; font-size: 12px; font-weight: 500; color: #6B6B74;">Your plans · ★ plans the work</h4><div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 10px;">' + plans + '</div></section>' +
      '<section style="display: flex; flex-direction: column; gap: 10px;"><h4 style="margin: 0; font-size: 12px; font-weight: 500; color: #6B6B74;">Free and local models · via OpenCode</h4><div style="border: 1px solid #1E1E22; border-radius: 12px; overflow: hidden;">' + workers + '</div></section></div>';
  }

  function projectView() {
    var feed = [
      { id: 'pr13', dot: '#F87171', title: 'PR #13 · Memory picker', sub: 'CI failed: 2 tests', subFg: '#F87171', label: 'Fix it' },
      { id: 'i21', dot: '#FBBF24', title: 'Issue #21 · Approve button does nothing', sub: 'bug · p1 · from the website', subFg: '#8A8A93', label: 'Make task' },
      { id: 'pr14', dot: '#4ADE80', title: 'PR #14 · Hash passwords before save', sub: 'CI passed · preview ready', subFg: '#8A8A93', label: '' },
      { id: 'i19', dot: '#6B6B74', title: 'Issue #19 · Add Ollama models list', sub: 'feature · needs triage', subFg: '#8A8A93', label: 'Make task' },
      { id: 'c1', dot: '#3A3A42', title: '60d2ab6 · ci: add check workflow', sub: 'merged to main', subFg: '#8A8A93', label: '' }
    ].map(function (f) {
      var made = !!state.made[f.id];
      return '<div style="display: flex; align-items: center; gap: 14px; padding-bottom: 14px; border-bottom: 1px solid #141417;"><span style="width: 8px; height: 8px; border-radius: 4px; background: ' + f.dot + '; flex: none;" aria-hidden="true"></span><span style="flex: 1; display: flex; flex-direction: column; gap: 2px;"><span style="font-size: 14px;">' + f.title + '</span><span style="font-size: 12.5px; color: ' + f.subFg + ';">' + f.sub + '</span></span>' +
        (f.label ? '<button type="button"' + on(function () { var m = copy(state.made); m[f.id] = true; set({ made: m }); }) + ' style="font: inherit; cursor: pointer; border: 1px solid #26262B; background: transparent; color: ' + (made ? '#4ADE80' : '#EDEDEF') + '; border-radius: 7px; padding: 6px 10px; font-size: 12.5px; white-space: nowrap;">' + (made ? 'Task created' : f.label) + '</button>' : '') + '</div>';
    }).join('');
    return '<div style="padding: 44px 56px; max-width: 760px; box-sizing: border-box; display: flex; flex-direction: column; gap: 26px; height: 900px; overflow: auto;"><div style="display: flex; align-items: center; justify-content: space-between; gap: 16px;"><h3 style="' + H1 + '">acp-web</h3><span style="font-size: 12px; color: #6B6B74;" title="Read with your own GitHub login. ACP asks before writing anything.">GitHub · read-only</span></div>' + feed + '</div>';
  }

  function designView() {
    var cats = ['All', 'Minimal', 'Brutalist', 'Futuristic', 'Floral', 'Motion'].map(function (c) {
      var a = state.cat === c;
      return '<button type="button" role="tab" aria-selected="' + a + '"' + on(function () { set({ cat: c }); }) + ' style="' + BTN + ' background: ' + (a ? '#1E1E23' : 'transparent') + '; color: ' + (a ? '#FFFFFF' : '#8A8A93') + '; border-radius: 7px; padding: 6px 11px; font-size: 13px;">' + c + '</button>';
    }).join('');
    var refs = refsAll.filter(function (r) { return state.cat === 'All' || r.cat === state.cat; }).map(function (r) {
      var a = state.ref === r.id;
      return '<button type="button"' + on(function () { set({ ref: r.id }); }) + ' aria-pressed="' + a + '" style="font: inherit; cursor: pointer; border: 1px solid ' + (a ? '#8AA4FF' : '#1E1E22') + '; background: #0F0F12; border-radius: 12px; padding: 6px; color: #EDEDEF; text-align: left; display: flex; flex-direction: column; gap: 8px;"><span style="height: 150px; border-radius: 8px; background: ' + r.bg + '; display: flex; align-items: flex-end; justify-content: space-between; padding: 14px; box-sizing: border-box;"><span style="font-family: ' + r.font.replace(/'/g, '&#39;') + '; font-size: 38px; line-height: 1; color: ' + r.fg + ';">Aa</span><span style="width: 20px; height: 20px; border-radius: ' + r.radius + '; background: ' + r.accent + ';"></span></span><span style="padding: 0 6px 6px; font-size: 13px;">' + r.name + '</span></button>';
    }).join('');
    var sel = refsAll.filter(function (r) { return r.id === state.ref; })[0] || refsAll[0];
    return '<div style="padding: 44px 56px 0; box-sizing: border-box; display: flex; flex-direction: column; gap: 20px; height: 900px;"><div style="display: flex; align-items: center; justify-content: space-between; gap: 16px;"><h3 style="' + H1 + '">Design library</h3><button type="button" style="font: inherit; cursor: pointer; border: 1px solid #26262B; background: transparent; color: #EDEDEF; padding: 7px 12px; border-radius: 8px; font-size: 13px;">Import</button></div>' +
      '<div role="tablist" aria-label="Styles" style="display: flex; gap: 4px;">' + cats + '</div><div style="flex: 1; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; align-content: start;">' + refs + '</div>' +
      '<div style="display: flex; align-items: center; justify-content: flex-end; gap: 12px; border-top: 1px solid #1B1B1F; padding: 14px 0 18px;"><span style="font-size: 13px; color: #8A8A93;">' + sel.name + '</span><button type="button"' + on(function () { set({ view: 'thread' }); }) + ' style="' + BTN + ' background: #EDEDEF; color: #09090A; border-radius: 8px; padding: 8px 14px; font-size: 13px; font-weight: 600;">Use in thread</button></div></div>';
  }

  function memoryView() {
    var mems = [['acp', 'ACP storage', '~/Library/ACP'], ['folder', 'A folder you pick', '~/Projects/memory'], ['db', 'Your database', 'postgres://…']].map(function (m) {
      var a = state.mem === m[0];
      return '<button type="button" role="radio" aria-checked="' + a + '"' + on(function () { set({ mem: m[0] }); }) + ' style="' + BTN + ' width: 100%; display: flex; align-items: center; gap: 14px; border-bottom: 1px solid #17171A; background: ' + (a ? '#111114' : 'transparent') + '; color: #EDEDEF; padding: 13px 16px; text-align: left;"><span style="width: 16px; height: 16px; border-radius: 8px; border: 1.5px solid ' + (a ? '#8AA4FF' : '#3A3A42') + '; display: flex; align-items: center; justify-content: center; box-sizing: border-box; flex: none;"><span style="width: 8px; height: 8px; border-radius: 4px; background: ' + (a ? '#8AA4FF' : 'transparent') + ';"></span></span><span style="flex: 1;">' + m[1] + '</span><span style="font-family: \'JetBrains Mono\', monospace; font-size: 12px; color: #6B6B74;">' + m[2] + '</span></button>';
    }).join('');
    return '<div style="padding: 44px 56px; max-width: 660px; box-sizing: border-box; display: flex; flex-direction: column; gap: 26px;"><h3 style="' + H1 + '">Memory</h3><div role="radiogroup" aria-label="Memory location" style="border: 1px solid #1E1E22; border-radius: 12px; overflow: hidden;">' + mems + '</div>' +
      '<div style="display: flex; align-items: center; justify-content: space-between; border: 1px solid #1E1E22; border-radius: 12px; padding: 13px 16px;"><span style="font-family: \'JetBrains Mono\', monospace; font-size: 13px;">knowledge.md</span><button type="button" style="font: inherit; cursor: pointer; border: 1px solid #26262B; background: transparent; color: #EDEDEF; padding: 6px 12px; border-radius: 8px; font-size: 13px;">Export</button></div></div>';
  }

  function reportView() {
    return '<div style="padding: 44px 56px; max-width: 580px; box-sizing: border-box; display: flex; flex-direction: column; gap: 16px;"><h3 style="' + H1 + '">Report a problem</h3><label for="demo-rp" style="font-size: 13.5px; color: #A1A1AA;">What happened?</label><textarea id="demo-rp" rows="4" style="margin-top: -8px; background: #0F0F12; border: 1px solid #26262B; border-radius: 10px; padding: 12px; color: #EDEDEF; font: inherit; resize: vertical;"></textarea>' +
      '<button type="button"' + on(function () { set({ logs: !state.logs }); }) + ' role="checkbox" aria-checked="' + state.logs + '" style="' + BTN + ' display: flex; align-items: center; gap: 10px; background: transparent; color: #EDEDEF; padding: 0; font-size: 13.5px; text-align: left;"><span style="width: 16px; height: 16px; border-radius: 4px; border: 1.5px solid #3A3A42; background: ' + (state.logs ? '#8AA4FF' : 'transparent') + '; flex: none;"></span>Include app details</button>' +
      (state.logs ? '<pre style="margin: 0; background: #0F0F12; border: 1px solid #1E1E22; border-radius: 8px; padding: 10px 12px; font-family: \'JetBrains Mono\', monospace; font-size: 11.5px; line-height: 1.65; color: #9A9AA3; white-space: pre-wrap;">ACP 0.3 · macOS 15 · arm64\nagent codex: exit 1 after 41s\nNVIDIA_API_KEY=[removed]</pre>' : '') +
      '<button type="button" style="' + BTN + ' align-self: flex-start; background: #EDEDEF; color: #09090A; border-radius: 8px; padding: 9px 14px; font-size: 13px; font-weight: 600;">Send</button></div>';
  }

  function render() {
    handlers = [];
    var ready = taskDefs.filter(function (t) { return stOf(t) === 'ready'; }).length;
    var runningIds = taskDefs.filter(function (t) { return stOf(t) === 'running'; }).map(function (t) { return t.id; });
    var views = { thread: function () { return threadView(ready, runningIds); }, review: reviewView, agents: agentsView, project: projectView, design: designView, memory: memoryView, report: reportView };
    root.innerHTML = '<div style="background: #09090A; color: #EDEDEF; font-family: Inter, system-ui, sans-serif; font-size: 14px; height: 900px; display: flex; overflow: hidden; text-align: left;">' + sidebar(ready) + '<div style="flex: 1; min-width: 0; display: flex; flex-direction: column;">' + (views[state.view] || views.thread)() + '</div></div>';
  }

  root.addEventListener('click', function (event) {
    var el = event.target && event.target.closest ? event.target.closest('[data-h]') : null;
    if (el && root.contains(el)) handlers[Number(el.getAttribute('data-h'))]();
  });

  window.acpDemo = { show: function (view) { set({ view: view }); } };
  render();
})();
