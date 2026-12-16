(function (payload) {
  'use strict';
  var HOST_ID = '__token_meter_widget_host';
  var VERSION = '7';

  function fmtNum(v) {
    var n = Number(v);
    if (!isFinite(n)) return '—';
    try { return n.toLocaleString('en-US', { maximumFractionDigits: 1 }); } catch (e) { return String(n); }
  }
  function fmtCompact(v) {
    var n = Number(v);
    if (!isFinite(n)) return '—';
    if (Math.abs(n) >= 1e9) return (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(1) + 'k';
    return fmtNum(n);
  }
  function fmtMs(v) {
    var n = Number(v);
    if (!isFinite(n) || n < 0) return '—';
    return n < 1000 ? Math.round(n) + ' ms' : (n / 1000).toFixed(2) + ' s';
  }
  function fmtDuration(ms) {
    var n = Number(ms);
    if (!isFinite(n) || n < 0) return '—';
    var sec = Math.round(n / 1000);
    if (sec < 60) return sec + ' 秒';
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    if (h > 0) return h + ' 小时 ' + m + ' 分';
    return m + ' 分 ' + s + ' 秒';
  }
  function clock(t) {
    try {
      var d = new Date(t);
      var p = function (x) { return String(x).padStart(2, '0'); };
      return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    } catch (e) { return '—'; }
  }
  function el(shadow, id) { return shadow.getElementById(id); }
  function smoothPath(pts) {
    if (!pts || pts.length < 2) return '';
    var d = 'M' + pts[0][0].toFixed(1) + ',' + pts[0][1].toFixed(1);
    for (var i = 0; i < pts.length - 1; i++) {
      var p0 = pts[Math.max(0, i - 1)];
      var p1 = pts[i];
      var p2 = pts[i + 1];
      var p3 = pts[Math.min(pts.length - 1, i + 2)];
      var c1x = p1[0] + (p2[0] - p0[0]) / 6;
      var c1y = p1[1] + (p2[1] - p0[1]) / 6;
      var c2x = p2[0] - (p3[0] - p1[0]) / 6;
      var c2y = p2[1] - (p3[1] - p1[1]) / 6;
      d += ' C' + c1x.toFixed(1) + ',' + c1y.toFixed(1) + ' ' + c2x.toFixed(1) + ',' + c2y.toFixed(1) + ' ' + p2[0].toFixed(1) + ',' + p2[1].toFixed(1);
    }
    return d;
  }

  function install() {
    var host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;display:none;';
    var shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = [
      '<style>',
      ':host{all:initial}',
      '*{box-sizing:border-box}',
      '.tm-wrap{position:relative;display:inline-flex;flex-direction:column;align-items:flex-end;font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;-webkit-font-smoothing:antialiased;}',
      '.tm-panel{position:absolute;right:0;bottom:calc(100% + 10px);display:none;width:316px;max-height:calc(100vh - 48px);overflow-y:auto;padding:14px 16px 13px;border-radius:14px;border:1px solid rgba(255,255,255,.12);background:rgba(22,24,30,.975);color:#e6e8ee;font-size:12px;line-height:1.45;box-shadow:0 18px 48px rgba(0,0,0,.55);backdrop-filter:blur(16px);}',
      '.tm-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;}',
      '.tm-title{font-size:13px;font-weight:600;display:flex;align-items:center;gap:6px;letter-spacing:.2px;}',
      '.tm-time{color:#8b93a7;font-size:11px;font-variant-numeric:tabular-nums;}',
      '.tm-label{color:#9aa3b8;font-size:11px;margin-bottom:4px;}',
      '.tm-row{display:flex;justify-content:space-between;align-items:baseline;}',
      '.tm-big{font-size:24px;font-weight:700;letter-spacing:-.4px;color:#f4f6fb;font-variant-numeric:tabular-nums;}',
      '.tm-unit{font-size:12px;font-weight:500;color:#9aa3b8;margin-left:4px;}',
      '.tm-bar{height:6px;background:#2b303b;border-radius:999px;overflow:hidden;margin:7px 0 5px;}',
      '.tm-bar-fill{height:100%;border-radius:999px;background:linear-gradient(90deg,#5b8cff,#45d0c2);transition:width .35s ease;width:0%;}',
      '.tm-muted{color:#8b93a7;font-size:11px;}',
      '.tm-section{margin-top:12px;}',
      '.tm-pill{display:inline-flex;align-items:center;gap:7px;height:27px;padding:0 11px 0 9px;border-radius:999px;border:1px solid rgba(255,255,255,.16);background:rgba(26,29,36,.94);color:#eef1f7;font-size:11.5px;font-weight:600;letter-spacing:.1px;cursor:pointer;user-select:none;white-space:nowrap;box-shadow:0 4px 14px rgba(0,0,0,.35);backdrop-filter:blur(12px);transition:border-color .18s ease,transform .18s ease,box-shadow .18s ease;}',
      '.tm-pill:hover{border-color:rgba(124,156,255,.65);transform:translateY(-1px);box-shadow:0 6px 18px rgba(0,0,0,.45);}',
      '.tm-pill #tm-pill-speed{font-variant-numeric:tabular-nums;}',
      '.tm-pill #tm-pill-quota{color:#9fb7ff;font-variant-numeric:tabular-nums;}',
      '.tm-dot{width:6px;height:6px;border-radius:50%;background:#45d0c2;box-shadow:0 0 0 3px rgba(69,208,194,.16),0 0 8px rgba(69,208,194,.7);flex:none;animation:tmPulse 2.4s ease-in-out infinite;}',
      '@keyframes tmPulse{0%,100%{opacity:1}50%{opacity:.55}}',
      '.tm-sep{width:1px;height:11px;background:rgba(255,255,255,.16);flex:none;}',
      '.tm-grid{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:8px;}',
      '.tm-stat-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:6px;}',
      '.tm-cell{background:rgba(255,255,255,.055);border-radius:8px;padding:6px 8px;}',
      '.tm-stat-grid .tm-cell{padding:6px 7px;}',
      '.tm-cell.tm-hl{background:rgba(69,208,194,.11);}',
      '.tm-cell.tm-hl .v{color:#7fe3d8;}',
      '.tm-cell .k{color:#8b93a7;font-size:10px;margin-bottom:2px;}',
      '.tm-stat-grid .tm-cell .k{font-size:9.5px;}',
      '.tm-cell .v{font-size:12px;font-weight:600;word-break:break-all;color:#e6e8ee;font-variant-numeric:tabular-nums;}',
      '.tm-stat-grid .tm-cell .v{font-size:11px;}',
      '.tm-kv{color:#9aa3b8;font-size:10.5px;margin-top:6px;line-height:1.5;font-variant-numeric:tabular-nums;}',
      '.tm-tag{display:inline-block;padding:1px 7px;border-radius:999px;background:rgba(91,140,255,.18);color:#9fb7ff;font-size:10px;font-weight:500;}',
      '.tm-chart{margin-top:10px;background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.07);border-radius:10px;padding:8px 10px 7px;}',
      '.tm-chart-head{display:flex;justify-content:space-between;align-items:baseline;color:#9aa3b8;font-size:10.5px;margin-bottom:3px;}',
      '.tm-chart svg{display:block;width:100%;height:64px;overflow:visible;}',
      '.tm-chart .tm-avg-line{stroke:rgba(255,255,255,.22);stroke-width:1;stroke-dasharray:3 4;}',
      '.tm-chart .tm-speed-line{fill:none;stroke:#6f9bff;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;}',
      '.tm-chart .tm-cache-line{fill:none;stroke:#34c7b9;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round;opacity:.9;}',
      '.tm-chart .tm-speed-dot{fill:#6f9bff;}',
      '.tm-legend{display:flex;gap:12px;font-size:10px;color:#8b93a7;margin-top:2px;}',
      '.tm-lg{display:inline-block;width:10px;height:2px;border-radius:2px;vertical-align:middle;margin-right:4px;}',
      '.tm-lg-blue{background:#6f9bff;}',
      '.tm-lg-green{background:#34c7b9;}',
      '.tm-chart-foot{display:flex;justify-content:space-between;gap:8px;color:#8b93a7;font-size:10px;margin-top:4px;white-space:nowrap;}',
      '.tm-hint{color:#c9a45c;font-size:11px;margin-top:8px;line-height:1.5;display:none;}',
      '.tm-wrap.tm-compact .tm-sep,.tm-wrap.tm-compact #tm-pill-quota{display:none!important;}',
      '.tm-light .tm-panel{background:rgba(255,255,255,.985);border-color:#e2e6ee;color:#1f2430;box-shadow:0 16px 44px rgba(15,23,42,.18);}',
      '.tm-light .tm-pill{background:linear-gradient(180deg,rgba(255,255,255,.99),rgba(246,248,253,.96));border-color:rgba(59,130,246,.22);color:#2b3346;box-shadow:0 2px 9px rgba(37,99,235,.12),inset 0 1px 0 rgba(255,255,255,.9);}',
      '.tm-light .tm-pill:hover{border-color:rgba(59,130,246,.5);box-shadow:0 4px 14px rgba(37,99,235,.18),inset 0 1px 0 rgba(255,255,255,.95);}',
      '.tm-light .tm-pill #tm-pill-quota{color:#1d63d8;}',
      '.tm-light .tm-dot{background:#10b981;box-shadow:0 0 0 3px rgba(16,185,129,.14),0 0 6px rgba(16,185,129,.5);}',
      '.tm-light .tm-sep{background:rgba(15,23,42,.12);}',
      '.tm-light .tm-label,.tm-light .tm-muted,.tm-light .tm-time,.tm-light .tm-cell .k,.tm-light .tm-kv,.tm-light .tm-chart-head,.tm-light .tm-legend,.tm-light .tm-chart-foot{color:#6b7280;}',
      '.tm-light .tm-big{color:#111827;}',
      '.tm-light .tm-bar{background:#e5e7eb;}',
      '.tm-light .tm-cell{background:rgba(15,23,42,.04);}',
      '.tm-light .tm-cell .v{color:#1f2430;}',
      '.tm-light .tm-cell.tm-hl{background:rgba(16,185,129,.1);}',
      '.tm-light .tm-cell.tm-hl .v{color:#0f766e;}',
      '.tm-light .tm-tag{background:rgba(59,130,246,.12);color:#2563eb;}',
      '.tm-light .tm-chart{background:rgba(15,23,42,.03);border-color:rgba(15,23,42,.06);}',
      '.tm-light .tm-chart .tm-avg-line{stroke:rgba(15,23,42,.2);}',
      '.tm-light .tm-hint{color:#b45309;}',
      '</style>',
      '<div class="tm-wrap" id="tm-wrap">',
      '  <div class="tm-panel" id="tm-panel">',
      '    <div class="tm-head">',
      '      <div class="tm-title"><span class="tm-dot"></span>Token Meter</div>',
      '      <div class="tm-time" id="tm-time">—</div>',
      '    </div>',
      '    <div>',
      '      <div class="tm-label">剩余额度</div>',
      '      <div class="tm-row"><div class="tm-big" id="tm-quota">—</div><div class="tm-muted" id="tm-quota-pct"></div></div>',
      '      <div class="tm-bar"><div class="tm-bar-fill" id="tm-quota-bar"></div></div>',
      '      <div class="tm-muted" id="tm-quota-detail">—</div>',
      '    </div>',
      '    <div class="tm-section">',
      '      <div class="tm-row"><div class="tm-label">输出速度（服务端解码）</div><span class="tm-tag" id="tm-speed-src">—</span></div>',
      '      <div class="tm-big"><span id="tm-speed">—</span><span class="tm-unit">tok/s</span></div>',
      '      <div class="tm-grid">',
      '        <div class="tm-cell"><div class="k">首字延迟 TTFT</div><div class="v" id="tm-ttft">—</div></div>',
      '        <div class="tm-cell"><div class="k">生成 / 总耗时</div><div class="v" id="tm-timing">—</div></div>',
      '        <div class="tm-cell"><div class="k">输出 tokens</div><div class="v" id="tm-out">—</div></div>',
      '        <div class="tm-cell"><div class="k">输入 tokens</div><div class="v" id="tm-in">—</div></div>',
      '        <div class="tm-cell"><div class="k">整体速度（含 TTFT）</div><div class="v" id="tm-overall">—</div></div>',
      '        <div class="tm-cell"><div class="k">TTFT 占比</div><div class="v" id="tm-ttft-ratio">—</div></div>',
      '      </div>',
      '      <div class="tm-muted" id="tm-model" style="margin-top:7px;"></div>',
      '    </div>',
      '    <div class="tm-section">',
      '      <div class="tm-label">本次会话统计</div>',
      '      <div class="tm-stat-grid">',
      '        <div class="tm-cell"><div class="k">轮次 / 步数</div><div class="v" id="tm-st-turns">—</div></div>',
      '        <div class="tm-cell"><div class="k">累计输入</div><div class="v" id="tm-st-in">—</div></div>',
      '        <div class="tm-cell"><div class="k">累计输出</div><div class="v" id="tm-st-out">—</div></div>',
      '        <div class="tm-cell tm-hl"><div class="k">缓存读取</div><div class="v" id="tm-st-cache">—</div></div>',
      '        <div class="tm-cell"><div class="k">缓存命中率</div><div class="v" id="tm-st-hit">—</div></div>',
      '        <div class="tm-cell"><div class="k">累计 credits</div><div class="v" id="tm-st-credits">—</div></div>',
      '      </div>',
      '      <div class="tm-kv" id="tm-st-speedline">平均 — · 峰值 — · 最近 —</div>',
      '      <div class="tm-kv" id="tm-st-timeline">平均首 Token 延迟 — · 模型用时 —</div>',
      '      <div class="tm-kv" id="tm-st-stepline">本步输入 — tokens</div>',
      '    </div>',
      '    <div class="tm-chart" id="tm-chart-wrap">',
      '      <div class="tm-chart-head"><span>近期吞吐与缓存</span><span id="tm-chart-meta">—</span></div>',
      '      <div id="tm-chart"></div>',
      '      <div class="tm-legend"><span><i class="tm-lg tm-lg-blue"></i>速度 (tok/s)</span><span><i class="tm-lg tm-lg-green"></i>缓存命中率 (%)</span></div>',
      '      <div class="tm-chart-foot"><span id="tm-chart-foot-left">—</span><span>流式</span></div>',
      '    </div>',
      '    <div class="tm-hint" id="tm-hint"></div>',
      '  </div>',
      '  <div class="tm-pill" id="tm-pill" title="点击展开 Token Meter">',
      '    <span class="tm-dot"></span>',
      '    <span id="tm-pill-speed">Token Meter</span>',
      '    <span class="tm-sep"></span>',
      '    <span id="tm-pill-quota">—</span>',
      '  </div>',
      '</div>'
    ].join('\n');
    (document.body || document.documentElement).appendChild(host);

    var pill = el(shadow, 'tm-pill');
    var panel = el(shadow, 'tm-panel');
    pill.addEventListener('click', function (e) {
      e.stopPropagation();
      panel.style.display = panel.style.display === 'block' ? 'none' : 'block';
    });
    panel.addEventListener('click', function (e) { e.stopPropagation(); });

    var wrap = el(shadow, 'tm-wrap');
    function isDarkTheme() {
      try {
        var b = document.body;
        if (b && b.classList) {
          if (b.classList.contains('light') || b.classList.contains('vscode-light')) return false;
          if (b.classList.contains('dark') || b.classList.contains('vscode-dark')) return true;
        }
        var bg = getComputedStyle(document.body).backgroundColor;
        var m = bg && bg.match(/\d+/g);
        if (m && m.length >= 3) {
          var lum = 0.299 * Number(m[0]) + 0.587 * Number(m[1]) + 0.114 * Number(m[2]);
          return lum < 128;
        }
      } catch (e) {}
      return true;
    }
    function visibleRect(node) {
      if (!node) return null;
      var r = node.getBoundingClientRect();
      if (!r || r.width <= 0 || r.height <= 0) return null;
      try {
        var cs = getComputedStyle(node);
        if (cs.display === 'none' || cs.visibility === 'hidden') return null;
      } catch (e) {}
      return r;
    }
    function restoreInputPadding() {
      var box = document.querySelector('.chat-input-v2-input-box-wrapper');
      if (box && box.dataset && box.dataset.tmPadApplied) {
        box.style.paddingRight = box.dataset.tmOrigPad || '';
        delete box.dataset.tmPadApplied;
      }
    }
    function hideWidget() {
      host.style.display = 'none';
      restoreInputPadding();
    }
    function placeWidget() {
      var input = document.querySelector('.chat-input-v2-container') || document.querySelector('.session-panel-input');
      var box = document.querySelector('.chat-input-v2-input-box-wrapper');
      var model = document.querySelector('.model-select-area');
      var ir = visibleRect(input);
      var mr = visibleRect(model);
      if (!ir || !mr || !box || !visibleRect(box)) {
        hideWidget();
        return;
      }
      // 输入框被其他页面/弹层遮挡时也隐藏
      try {
        var probeX = Math.max(0, Math.min(window.innerWidth - 1, ir.left + Math.min(ir.width / 2, 160)));
        var probeY = Math.max(0, Math.min(window.innerHeight - 1, ir.top + 16));
        var hit = document.elementFromPoint(probeX, probeY);
        if (!hit || (hit !== input && !input.contains(hit))) {
          hideWidget();
          return;
        }
      } catch (e) {}
      // 只在 Agent 对话输入框存在且可见时显示
      host.style.display = '';
      wrap.classList.remove('tm-compact');
      if (ir.width < 560) wrap.classList.add('tm-compact');
      var pw = pill.offsetWidth;
      var top = Math.round(ir.top + 13);
      var right = ir.right - 14;
      var left = Math.round(right - pw);
      if (left < ir.left + 10) {
        hideWidget();
        return;
      }
      host.style.left = left + 'px';
      host.style.top = top + 'px';
      host.style.right = 'auto';
      host.style.bottom = 'auto';
      // 给输入区域右侧预留胶囊空间，避免文字压住胶囊
      if (box.dataset) {
        if (box.dataset.tmOrigPad === undefined) box.dataset.tmOrigPad = box.style.paddingRight || '';
        var need = pw + 24;
        if (box.dataset.tmPadApplied !== String(need)) {
          box.style.paddingRight = need + 'px';
          box.dataset.tmPadApplied = String(need);
        }
      }
    }
    window.addEventListener('resize', function () {
      if (window.__tokenMeterUpdateWidgetLast) {
        try { placeWidget(); } catch (e) {}
      }
    });
    // 点击面板外 / 按 Esc 收起面板
    document.addEventListener('click', function (e) {
      if (panel.style.display !== 'block') return;
      var path = e.composedPath ? e.composedPath() : [];
      if (path.indexOf(host) === -1) panel.style.display = 'none';
    }, true);
    window.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') panel.style.display = 'none';
    });
    // 页面切换 / 输入框重建时尽快重新定位或隐藏
    var placeTimer = null;
    try {
      var mo = new MutationObserver(function () {
        if (placeTimer) return;
        placeTimer = setTimeout(function () {
          placeTimer = null;
          if (window.__tokenMeterUpdateWidgetLast) {
            try { placeWidget(); } catch (e) {}
          }
        }, 350);
      });
      mo.observe(document.body || document.documentElement, { childList: true, subtree: true });
    } catch (e) {}

    function renderChart(st) {
      var chartEl = el(shadow, 'tm-chart');
      var metaEl = el(shadow, 'tm-chart-meta');
      var footEl = el(shadow, 'tm-chart-foot-left');
      if (!chartEl) return;
      var series = (st && st.speedSeries) || [];
      if (series.length < 2) {
        chartEl.innerHTML = '<div class="tm-muted" style="padding:6px 0 2px;">采集 2 次以上调用后显示趋势图</div>';
        metaEl.textContent = series.length ? '近 ' + series.length + ' 次' : '';
        footEl.textContent = '—';
        return;
      }
      var W = 280, H = 64, padX = 4, padTop = 5, padBottom = 4;
      var speeds = series.map(function (p) { return Number(p.speed) || 0; });
      var maxSpeed = Math.max.apply(null, speeds);
      if (!(maxSpeed > 0)) maxSpeed = 1;
      var avg = speeds.reduce(function (a, b) { return a + b; }, 0) / speeds.length;
      var count = series.length;
      function px(i) { return padX + (i * (W - padX * 2) / Math.max(1, count - 1)); }
      function py(v) { return H - padBottom - (v / (maxSpeed * 1.12)) * (H - padTop - padBottom); }
      var pts = speeds.map(function (v, i) { return [px(i), py(v)]; });
      var path = smoothPath(pts);
      var area = path + ' L' + px(count - 1).toFixed(1) + ',' + (H - padBottom) + ' L' + px(0).toFixed(1) + ',' + (H - padBottom) + ' Z';
      var avgY = py(avg).toFixed(1);
      var cacheSeries = (st && st.cacheSeries) || [];
      var cachePath = '';
      if (cacheSeries.length >= 2) {
        var cachePts = cacheSeries.map(function (p, i) {
          var x = padX + (i * (W - padX * 2) / (cacheSeries.length - 1));
          var rate = Math.max(0, Math.min(100, Number(p.rate) || 0));
          var y = H - padBottom - ((rate / 100) * (H - padTop - padBottom));
          return [x, y];
        });
        cachePath = smoothPath(cachePts);
      }
      var lastPt = pts[pts.length - 1];
      chartEl.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">' +
        '<defs><linearGradient id="tmAreaGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#6f9bff" stop-opacity="0.28"/><stop offset="100%" stop-color="#6f9bff" stop-opacity="0"/></linearGradient></defs>' +
        '<line class="tm-avg-line" x1="0" y1="' + avgY + '" x2="' + W + '" y2="' + avgY + '"/>' +
        '<path d="' + area + '" fill="url(#tmAreaGrad)"/>' +
        (cachePath ? '<path class="tm-cache-line" d="' + cachePath + '"/>' : '') +
        '<path class="tm-speed-line" d="' + path + '"/>' +
        '<circle class="tm-speed-dot" cx="' + lastPt[0].toFixed(1) + '" cy="' + lastPt[1].toFixed(1) + '" r="2.6"/>' +
        '</svg>';
      metaEl.textContent = '近 ' + count + ' 次 · 均值 ' + avg.toFixed(1) + ' tok/s';
      var last = series[series.length - 1];
      footEl.textContent = '输出 ' + fmtNum(last.outputTokens) + ' · TTFT ' + fmtMs(last.ttftMs);
    }

    function renderStats(st) {
      if (!st) {
        el(shadow, 'tm-st-turns').textContent = '—';
        el(shadow, 'tm-st-in').textContent = '—';
        el(shadow, 'tm-st-out').textContent = '—';
        el(shadow, 'tm-st-cache').textContent = '—';
        el(shadow, 'tm-st-hit').textContent = '—';
        el(shadow, 'tm-st-credits').textContent = '—';
        el(shadow, 'tm-st-speedline').textContent = '平均 — · 峰值 — · 最近 —';
        el(shadow, 'tm-st-timeline').textContent = '平均首 Token 延迟 — · 模型用时 —';
        el(shadow, 'tm-st-stepline').textContent = '本步输入 — tokens';
        renderChart(null);
        return;
      }
      el(shadow, 'tm-st-turns').textContent = (st.turns != null ? st.turns : '—') + ' / ' + (st.steps != null ? st.steps : '—');
      el(shadow, 'tm-st-in').textContent = fmtCompact(st.inputTokens);
      el(shadow, 'tm-st-out').textContent = fmtCompact(st.outputTokens);
      el(shadow, 'tm-st-cache').textContent = fmtCompact(st.cacheReadTokens);
      el(shadow, 'tm-st-hit').textContent = st.cacheHitPercent != null ? Number(st.cacheHitPercent).toFixed(1) + '%' : '—';
      el(shadow, 'tm-st-credits').textContent = st.credits != null ? fmtNum(st.credits) : '—';
      el(shadow, 'tm-st-speedline').textContent = '平均 ' + (st.avgSpeed != null ? Number(st.avgSpeed).toFixed(1) : '—') + ' tok/s · 峰值 ' + (st.peakSpeed != null ? Number(st.peakSpeed).toFixed(1) : '—') + ' · 最近 ' + (st.latestSpeed != null ? Number(st.latestSpeed).toFixed(1) : '—');
      el(shadow, 'tm-st-timeline').textContent = '平均首 Token 延迟 ' + (st.avgTtftMs != null ? fmtMs(st.avgTtftMs) : '—') + ' · 模型用时 ' + (st.modelTimeMs > 0 ? fmtDuration(st.modelTimeMs) : '—');
      el(shadow, 'tm-st-stepline').textContent = '本步输入 ' + (st.stepInputTokens != null ? fmtCompact(st.stepInputTokens) : '—') + ' tokens · 实际模型：' + (st.model || '—');
      renderChart(st);
    }

    window.__tokenMeterUpdateWidget = function (p) {
      if (!p) return;
      window.__tokenMeterUpdateWidgetLast = p;
      wrap.classList.toggle('tm-light', !isDarkTheme());
      var speed = p.speed || null;
      var step = p.step || null;
      var quota = p.quota || { status: 'unknown' };
      var session = p.session || null;

      // 额度
      var quotaShort = '额度未知';
      if (quota.status === 'ok') {
        el(shadow, 'tm-quota').textContent = fmtNum(quota.remaining) + ' credits';
        var pct = Number(quota.remainingPercent);
        if (!isFinite(pct) && Number(quota.limit) > 0) pct = (Number(quota.remaining) / Number(quota.limit)) * 100;
        el(shadow, 'tm-quota-pct').textContent = isFinite(pct) ? '剩余 ' + pct.toFixed(1) + '%' : '';
        el(shadow, 'tm-quota-bar').style.width = (isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0) + '%';
        var src = quota.source === 'web' ? '网页 Cookie 接口' : quota.source === 'api' ? '官方接口' : quota.source === 'network' ? '页面请求' : (quota.source || '官方接口');
        el(shadow, 'tm-quota-detail').textContent = '已用 ' + fmtNum(quota.used) + ' / 总计 ' + fmtNum(quota.limit) + ' · 来源：' + src;
        quotaShort = isFinite(pct) ? '剩余 ' + pct.toFixed(1) + '%' : '剩余 —';
      } else if (quota.status === 'estimated') {
        var est = quota.remainingRounded != null ? quota.remainingRounded : quota.remaining;
        el(shadow, 'tm-quota').textContent = '≈ ' + fmtNum(est) + ' credits';
        el(shadow, 'tm-quota-pct').textContent = '估算';
        el(shadow, 'tm-quota-bar').style.width = '0%';
        el(shadow, 'tm-quota-detail').textContent = '来源：' + (quota.source === 'titlebar-dom' ? '标题栏显示' : quota.source === 'renderer.log' ? '本地日志' : (quota.source || '估算'));
        quotaShort = '额度估算';
      } else {
        el(shadow, 'tm-quota').textContent = '未知';
        el(shadow, 'tm-quota-pct').textContent = '';
        el(shadow, 'tm-quota-bar').style.width = '0%';
        el(shadow, 'tm-quota-detail').textContent = quota.status === 'unauthorized' ? '凭据失效' : '尚未获取到额度数据';
      }

      // 速度
      var speedPill = 'Token Meter';
      if (speed) {
        var tps = speed.tokPerSec != null ? speed.tokPerSec : speed.overallTokPerSec;
        el(shadow, 'tm-speed').textContent = tps != null ? Number(tps).toFixed(1) : '—';
        el(shadow, 'tm-speed-src').textContent = speed.source === 'debugger' ? '真实 token · 断点采集' : speed.source === 'page-hook' ? '会话用量 · 页面捕获' : '真实 token';
        el(shadow, 'tm-ttft').textContent = speed.ttftMs != null ? fmtMs(speed.ttftMs) : '—';
        el(shadow, 'tm-timing').textContent = (speed.decodeMs != null ? fmtMs(speed.decodeMs) : '—') + ' / ' + (speed.serverMs != null ? fmtMs(speed.serverMs) : '—');
        el(shadow, 'tm-out').textContent = fmtNum(speed.outputTokens);
        el(shadow, 'tm-in').textContent = fmtNum(speed.inputTokens);
        el(shadow, 'tm-overall').textContent = speed.overallTokPerSec != null ? Number(speed.overallTokPerSec).toFixed(1) + ' tok/s' : '—';
        var ttftRatio = speed.ttftMs != null && speed.serverMs > 0 ? (speed.ttftMs / speed.serverMs) * 100 : null;
        el(shadow, 'tm-ttft-ratio').textContent = ttftRatio != null ? Math.max(0, Math.min(100, ttftRatio)).toFixed(0) + '%' : '—';
        el(shadow, 'tm-model').textContent = speed.model ? '模型：' + speed.model : '';
        if (tps != null) speedPill = Number(tps).toFixed(1) + ' tok/s';
        else if (speed.ttftMs != null) speedPill = 'TTFT ' + (speed.ttftMs / 1000).toFixed(2) + 's';
      } else {
        el(shadow, 'tm-speed').textContent = '—';
        el(shadow, 'tm-speed-src').textContent = '暂无';
        el(shadow, 'tm-ttft').textContent = step ? fmtMs(step.ttftMs) : '—';
        el(shadow, 'tm-timing').textContent = step ? fmtMs(step.decodeMs) + ' / ' + fmtMs(step.totalMs) : '—';
        el(shadow, 'tm-out').textContent = '—';
        el(shadow, 'tm-in').textContent = '—';
        el(shadow, 'tm-overall').textContent = '—';
        el(shadow, 'tm-ttft-ratio').textContent = '—';
        el(shadow, 'tm-model').textContent = '';
        if (step) speedPill = 'TTFT ' + (step.ttftMs / 1000).toFixed(2) + 's';
      }

      // 会话统计
      renderStats(p.stats || null);

      el(shadow, 'tm-time').textContent = clock(p.generatedAt);
      el(shadow, 'tm-pill-speed').textContent = speedPill;
      el(shadow, 'tm-pill-quota').textContent = quotaShort;

      var hints = [];
      if (!p.reachable) hints.push('未连接 Trae CDP：需 enable-cdp 并重启 Trae。');
      else if (!p.authCaptured) hints.push('尚未捕获登录凭据：发送一条消息后自动获取精确额度。');
      if (!speed) hints.push('尚未捕获到真实 token 用量：发送一条消息后自动更新 tok/s。');
      var hintEl = el(shadow, 'tm-hint');
      if (hints.length) { hintEl.style.display = 'block'; hintEl.textContent = hints.join(' '); }
      else { hintEl.style.display = 'none'; hintEl.textContent = ''; }
      try { placeWidget(); } catch (e) {}
    };
    window.__tokenMeterWidgetInstalled = true;
  }

  var existing = document.getElementById(HOST_ID);
  if (window.__tokenMeterWidgetVersion !== VERSION) {
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    window.__tokenMeterWidgetInstalled = false;
    install();
    window.__tokenMeterWidgetVersion = VERSION;
  } else if (!window.__tokenMeterWidgetInstalled || !existing) {
    install();
    window.__tokenMeterWidgetVersion = VERSION;
  }
  if (typeof window.__tokenMeterUpdateWidget === 'function') window.__tokenMeterUpdateWidget(payload);
  return 'ok';
})
