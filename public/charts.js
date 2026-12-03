'use strict';
(() => {
  const NS = 'http://www.w3.org/2000/svg';
  const colors = ['#9ac2ff', '#73d6a1', '#eaca85', '#ff9098', '#c3b0ff', '#7fd4e6'];
  const el = (tag, text = '', cls = '') => {
    const n = document.createElement(tag); n.textContent = text; n.className = cls; return n;
  };
  const svg = (tag, attrs = {}, text) => {
    const n = document.createElementNS(NS, tag);
    for (const [key, value] of Object.entries(attrs)) n.setAttribute(key, String(value));
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const number = n => Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: 1 }) : '—';
  function line({ series = [], height = 220, yLabel = '', invert = false, xFormat = number, yFormat = number } = {}) {
    const root = el('div', '', 'x-chart');
    const canvas = el('div', '', 'x-chart-canvas');
    const tooltip = el('div', '', 'x-chart-tooltip');
    tooltip.setAttribute('role', 'status'); tooltip.hidden = true;
    // Drawn at its real width (re-measured on resize), so text stays the same size on any screen.
    let width = 640;
    const h = Math.max(160, Number(height) || 220);
    const left = 68, right = 20, top = 28, bottom = h - 36;
    const graphic = svg('svg', { viewBox: '0 0 ' + width + ' ' + h, width: '100%', class: 'x-line', role: 'group', 'aria-label': yLabel || 'History chart' });
    graphic.append(svg('title', {}, (yLabel || 'History') + ': ' + series.map(s => s.name).join(', ') + (invert ? '. Lower values are better.' : '')));
    canvas.append(graphic, tooltip); root.append(canvas);
    const legend = el('div', '', 'x-chart-legend'); legend.setAttribute('aria-label', 'Visible series');
    root.append(legend);
    const data = series.map((s, i) => ({
      name: s.name || 'Series ' + (i + 1), color: s.color || colors[i % colors.length],
      points: (s.points || []).filter(p => Number.isFinite(p.x)), enabled: true
    }));
    const all = data.flatMap(s => s.points);
    let minX = all.length ? Math.min(...all.map(p => p.x)) : 0;
    let maxX = all.length ? Math.max(...all.map(p => p.x)) : 1;
    if (minX === maxX) { minX -= .5; maxX += .5; }
    const sx = x => left + (x - minX) / (maxX - minX) * (width - left - right);
    const plot = svg('g'); graphic.append(plot);
    let hits = [];
    function hide() { tooltip.hidden = true; }
    function show(hit) {
      tooltip.textContent = hit.series.name + ' · ' + xFormat(hit.point.x) + ' · ' + yFormat(hit.point.y);
      tooltip.style.left = Math.max(20, Math.min(80, hit.x / width * 100)) + '%';
      tooltip.style.top = Math.max(28, hit.y / h * 100) + '%';
      tooltip.hidden = false;
    }
    function draw() {
      hide(); hits = []; plot.replaceChildren();
      const values = data.filter(s => s.enabled).flatMap(s => s.points.map(p => p.y)).filter(Number.isFinite);
      let low = values.length ? Math.min(...values) : 0, high = values.length ? Math.max(...values) : 1;
      if (low === high) { const margin = Math.max(1, Math.abs(low) * .05); low -= margin; high += margin; }
      const sy = y => invert ? top + (y - low) / (high - low) * (bottom - top) : bottom - (y - low) / (high - low) * (bottom - top);
      if (yLabel) plot.append(svg('text', { x: left, y: 14, class: 'x-axis-title' }, yLabel));
      for (let i = 0; i < 4; i++) {
        const y = top + (bottom - top) * i / 3;
        const value = invert ? low + (high - low) * i / 3 : high - (high - low) * i / 3;
        plot.append(svg('line', { x1: left, x2: width - right, y1: y, y2: y, class: 'x-grid-line' }));
        if (!values.length) continue;   // no readings: grid only, no made-up numbers
        const label = svg('text', { x: left - 9, y: y + 4, 'text-anchor': 'end', class: 'x-axis-label' }, yFormat(value));
        label.append(svg('title', {}, yFormat(value))); plot.append(label);
      }
      const xs = [...new Set(all.map(p => p.x))].sort((a,b) => a-b);
      const ticks = xs.length < 4 ? Array.from({ length: 4 }, (_,i) => minX + (maxX - minX) * i / 3)
        : Array.from({ length: Math.min(5, xs.length) }, (_,i) => xs[Math.round(i * (xs.length - 1) / (Math.min(5, xs.length) - 1))]);
      if (values.length) for (const x of ticks) plot.append(svg('text', { x: sx(x), y: h - 10, 'text-anchor': 'middle', class: 'x-axis-label' }, xFormat(x)));
      for (const s of data.filter(s => s.enabled)) {
        let path = '', gap = true;
        for (const p of s.points) {
          if (!Number.isFinite(p.y)) { gap = true; continue; }
          path += (gap ? 'M' : 'L') + sx(p.x) + ' ' + sy(p.y) + ' '; gap = false;
        }
        plot.append(svg('path', { d: path, fill: 'none', stroke: s.color, 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke' }));
        for (const p of s.points) {
          if (!Number.isFinite(p.y)) continue;
          const hit = { series: s, point: p, x: sx(p.x), y: sy(p.y) }; hits.push(hit);
          const dot = svg('circle', { cx: hit.x, cy: hit.y, r: 3.5, fill: s.color, class: 'x-chart-point', tabindex: 0, role: 'img', 'aria-label': s.name + ', ' + xFormat(p.x) + ', ' + yFormat(p.y) });
          dot.append(svg('title', {}, s.name + ' · ' + xFormat(p.x) + ' · ' + yFormat(p.y)));
          dot.addEventListener('focus', () => show(hit)); dot.addEventListener('blur', hide);
          dot.addEventListener('pointerenter', () => show(hit));
          plot.append(dot);
        }
      }
      if (!values.length) plot.append(svg('text', { x: width / 2, y: (top + bottom) / 2, 'text-anchor': 'middle', class: 'x-axis-label' }, 'No readings yet'));
    }
    graphic.addEventListener('pointermove', event => {
      const bounds = graphic.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const x = (event.clientX - bounds.left) / bounds.width * width;
      const y = (event.clientY - bounds.top) / bounds.height * h;
      let nearest, distance = Infinity;
      for (const hit of hits) {
        const d = Math.hypot((hit.x - x) * bounds.width / width, (hit.y - y) * bounds.height / h);
        if (d < distance) { nearest = hit; distance = d; }
      }
      if (nearest && distance <= 28) show(nearest); else hide();
    });
    graphic.addEventListener('pointerleave', hide);
    for (const s of data) {
      const b = el('button', '', 'btn quiet small x-legend-button'); b.type = 'button'; b.setAttribute('aria-pressed', 'true');
      const swatch = el('span', '', 'x-swatch'); swatch.style.backgroundColor = s.color; swatch.setAttribute('aria-hidden', 'true');
      b.append(swatch, document.createTextNode(s.name));
      b.addEventListener('click', () => { s.enabled = !s.enabled; b.setAttribute('aria-pressed', String(s.enabled)); draw(); });
      legend.append(b);
    }
    draw();
    if (window.ResizeObserver) new ResizeObserver(() => {
      const measured = Math.round(canvas.clientWidth);
      if (measured < 200 || Math.abs(measured - width) < 8) return;
      width = measured; graphic.setAttribute('viewBox', '0 0 ' + width + ' ' + h); draw();
    }).observe(canvas);
    return root;
  }
  function bars({ items = [], format = number } = {}) {
    const root = el('div', '', 'x-bars-scroll');
    root.setAttribute('role', 'group'); root.setAttribute('aria-label', 'Bar chart');
    if (!items.length) { root.append(el('p', 'No daily values recorded yet.', 'empty')); return root; }
    const plot = el('div', '', 'x-bars');
    const valid = items.map(i => i.value).filter(Number.isFinite);
    const low = Math.min(0, ...valid), high = Math.max(0, ...valid);
    const span = high - low || 1, zero = high / span * 100;
    for (const item of items) {
      const column = el('div', '', 'x-bar-column');
      const track = el('div', '', 'x-bar-track');
      const value = Number.isFinite(item.value) ? item.value : null;
      const fill = el('div', '', 'x-bar-fill');
      fill.style.height = (value === null ? 0 : Math.abs(value) / span * 100) + '%';
      fill.style.top = (value === null || value < 0 ? zero : (high - value) / span * 100) + '%';
      if (value < 0) fill.classList.add('x-bar-negative');
      track.append(fill); column.tabIndex = 0;
      column.title = String(item.label) + ': ' + (value === null ? 'Unknown' : format(value));
      column.setAttribute('aria-label', column.title);
      column.append(el('span', value === null ? '—' : format(value), 'x-bar-value'), track, el('span', String(item.label), 'x-bar-label'));
      plot.append(column);
    }
    root.append(plot); return root;
  }
  function spark(values = []) {
    const graphic = svg('svg', { viewBox: '0 0 100 24', width: 100, height: 24, class: 'x-spark', role: 'img', 'aria-label': 'Value history' });
    const valid = values.filter(Number.isFinite);
    graphic.append(svg('title', {}, valid.length ? 'History: ' + number(valid[0]) + ' to ' + number(valid[valid.length - 1]) : 'No history'));
    if (!valid.length) return graphic;
    const low = Math.min(...valid), high = Math.max(...valid), span = high - low || 1;
    let path = '', gap = true;
    values.forEach((v, i) => {
      if (!Number.isFinite(v)) { gap = true; return; }
      const x = values.length === 1 ? 50 : 2 + i / (values.length - 1) * 96, y = high === low ? 12 : 22 - (v - low) / span * 20;
      path += (gap ? 'M' : 'L') + x + ' ' + y + ' '; gap = false;
      if (valid.length === 1) graphic.append(svg('circle', { cx: x, cy: y, r: 2, fill: colors[0] }));
    });
    graphic.append(svg('path', { d: path, fill: 'none', stroke: colors[0], 'stroke-width': 1.5 }));
    return graphic;
  }
  window.PanelCharts = { line, bars, spark };
})();
