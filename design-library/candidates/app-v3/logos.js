// acp logo candidates. Three directions, all drawn from geometry here (no fonts, no provider marks).
// Everything uses currentColor so one file serves light, dark and the app icon.
(function () {
  const f = (n) => Math.round(n * 100) / 100;

  // Lowercase monoline "acp". x-height 12..30, so it lines up with the 24px marks at any size.
  function wordmark(sw, opts = {}) {
    const r = (18 - sw) / 2, cy = 21, gap = 2.4 + sw * 0.25;
    const out = [];
    // a: bowl + right stem
    const ax = sw / 2 + r, aStem = ax + r;
    out.push(`<circle cx="${f(ax)}" cy="${cy}" r="${f(r)}"/>`);
    out.push(`<path d="M${f(aStem)} ${f(cy - r)}V${f(cy + r)}"/>`);
    // c: open arc; in the hand-off direction the arc carries on as three dots
    const cx = aStem + sw / 2 + gap + sw / 2 + r;
    const open = opts.dots ? 74 : 48;
    const t = (open * Math.PI) / 180;
    out.push(`<path d="M${f(cx + r * Math.cos(t))} ${f(cy - r * Math.sin(t))}A${f(r)} ${f(r)} 0 1 0 ${f(cx + r * Math.cos(t))} ${f(cy + r * Math.sin(t))}"/>`);
    let cRight = cx + r * Math.cos(t) + sw / 2;
    if (opts.dots) {
      const dr = sw * 0.5;
      [-38, 0, 38].forEach((d) => {
        const a = (d * Math.PI) / 180;
        out.push(`<circle class="fill" cx="${f(cx + r * Math.cos(a))}" cy="${f(cy + r * Math.sin(a))}" r="${f(dr)}"/>`);
      });
      cRight = cx + r + dr;
    }
    // p: left stem with descender + bowl
    const pStem = cRight + gap + sw / 2, px = pStem + r;
    out.push(`<path d="M${f(pStem)} ${f(cy - r)}V${f(cy + r + 7.5)}"/>`);
    out.push(`<circle cx="${f(px)}" cy="${cy}" r="${f(r)}"/>`);
    const w = px + r + sw / 2;
    return { w, body: `<g fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round">${out.join('')}</g>` };
  }

  // 24×24 symbols. Stroke weights chosen so each survives at 16px.
  const marks = {
    fan: `<g fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M7.5 12C12 12 12.5 5.5 17 5.5M7.5 12H17M7.5 12C12 12 12.5 18.5 17 18.5"/></g><g fill="currentColor"><circle cx="5" cy="12" r="3.1"/><circle cx="19.2" cy="5.5" r="2.3"/><circle cx="19.2" cy="12" r="2.3"/><circle cx="19.2" cy="18.5" r="2.3"/></g>`,
    handoff: (() => {
      const cx = 10.6, cy = 12, r = 7, t = (74 * Math.PI) / 180;
      const dots = [-40, 0, 40].map((d) => { const a = (d * Math.PI) / 180; return `<circle cx="${f(cx + r * Math.cos(a))}" cy="${f(cy + r * Math.sin(a))}" r="1.85"/>`; }).join('');
      return `<path d="M${f(cx + r * Math.cos(t))} ${f(cy - r * Math.sin(t))}A${r} ${r} 0 1 0 ${f(cx + r * Math.cos(t))} ${f(cy + r * Math.sin(t))}" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/><g fill="currentColor">${dots}</g>`;
    })(),
    lens: `<g fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><path d="M4.5 12C8 4.6 16 4.6 19.5 12C16 19.4 8 19.4 4.5 12ZM4.5 12H19.5"/></g><g fill="currentColor"><circle cx="4" cy="12" r="2.9"/><circle cx="20" cy="12" r="2.9"/></g>`,
  };

  const directions = {
    fan: { name: 'Fan', mark: marks.fan, word: wordmark(3.1) },
    handoff: { name: 'Hand-off', mark: marks.handoff, word: wordmark(3.4, { dots: true }) },
    lens: { name: 'Split & join', mark: marks.lens, word: wordmark(4.3) },
  };

  function symbol(dir, size, cls = '') {
    return `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${directions[dir].mark}</svg>`;
  }
  function word(dir, h, cls = '') {
    const wm = directions[dir].word;
    // Viewbox 10..40 holds x-height + descender; .fill dots need fill, not stroke.
    return `<svg class="${cls}" height="${h}" viewBox="0 10 ${f(wm.w)} 30" aria-label="acp" role="img" style="width:auto;overflow:visible"><style>.fill{fill:var(--accent,currentColor);stroke:none}</style>${wm.body}</svg>`;
  }
  // Lockup: symbol + word, except Hand-off, whose mark already lives inside the word.
  function lockup(dir, h) {
    if (dir === 'handoff') return `<span class="brand">${word(dir, h)}</span>`;
    return `<span class="brand" style="display:inline-flex;align-items:center;gap:${Math.round(h * 0.34)}px">${symbol(dir, Math.round(h * 1.05), 'mark')}${word(dir, h)}</span>`;
  }
  function appIcon(dir, size, theme) {
    const bg = theme === 'dark' ? '#282f2c' : '#24664e';
    const fg = theme === 'dark' ? '#b2dfc1' : '#ffffff';
    return `<svg width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="14.5" fill="${bg}"/><g color="${fg}" transform="translate(12 12) scale(1.6667)">${directions[dir].mark}</g></svg>`;
  }
  window.ACP_LOGO = { directions, symbol, word, lockup, appIcon };
})();
