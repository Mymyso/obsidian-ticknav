const { Plugin, MarkdownView, PluginSettingTab, Setting, debounce } = require('obsidian');

const MIN_W = 8;      // 最远处刻度长度(px)
const MAX_W = 36;     // 当前位置刻度长度(px)
const SIGMA = 2.2;    // 渐变范围：越大，受影响的相邻刻度越多
const REF = 0.3;      // 参考线位置：视口高度的 30% 处（点击跳转也会把标题放到这里）
const PILL_H = 22;    // 数值胶囊高度(px)；数字只有 1 位时是正圆
const PILL_PAD = 16;  // 数值胶囊左右留白合计(px)；位数增加时胶囊按此拉长
const TOTAL_SHOW_MS = 5000; // 悬停/点击数值后，总数胶囊停留多久自动消失(毫秒)

// 插件设置默认值：颜色留空 = 使用主题默认的陶土色（深浅色主题各一套）
const DEFAULT_SETTINGS = { enabled: true, showPill: true, tickColor: '', pillColor: '' };
const defaultColor = () => document.body.classList.contains('theme-light') ? '#c6613f' : '#d97757';

// 距离 d 对应的“影响力”，当前项为 1，向两侧平滑衰减到 0
const falloff = (d) => Math.exp(-Math.pow(d / SIGMA, 2));

class TickNavSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();
    const change = (patch) => {
      Object.assign(s, patch);
      this.plugin.saveSoon();
      this.plugin.applySettings();
    };

    new Setting(containerEl)
      .setName('启用刻度导航')
      .setDesc('关闭后，右侧的刻度和数值都会隐藏。')
      .addToggle(t => t.setValue(s.enabled).onChange(v => change({ enabled: v })));

    new Setting(containerEl)
      .setName('显示数值')
      .setDesc('刻度下方的阅读进度圆形胶囊；悬停或点击它，会滑出标题总数。')
      .addToggle(t => t.setValue(s.showPill).onChange(v => change({ showPill: v })));

    new Setting(containerEl)
      .setName('当前位置刻度颜色')
      .setDesc('高亮刻度（你当前所在标题）的颜色。')
      .addColorPicker(c => c.setValue(s.tickColor || defaultColor())
        .onChange(v => change({ tickColor: v })))
      .addExtraButton(b => b.setIcon('rotate-ccw').setTooltip('恢复默认')
        .onClick(() => { change({ tickColor: '' }); this.display(); }));

    new Setting(containerEl)
      .setName('数值颜色')
      .setDesc('数值胶囊的颜色（数字、淡底和描边一起变）。')
      .addColorPicker(c => c.setValue(s.pillColor || defaultColor())
        .onChange(v => change({ pillColor: v })))
      .addExtraButton(b => b.setIcon('rotate-ccw').setTooltip('恢复默认')
        .onClick(() => { change({ pillColor: '' }); this.display(); }));
  }
}

module.exports = class TickNav extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.saveSoon = debounce(() => this.saveData(this.settings), 400, true);
    this.addSettingTab(new TickNavSettingTab(this.app, this));

    this.cleanup = null;
    this.ctl = null;
    this.lastPath = null;
    this.timer = null;

    const r = () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.refresh(), 60);
    };
    this.registerEvent(this.app.workspace.on('active-leaf-change', r));
    this.registerEvent(this.app.workspace.on('layout-change', r));
    // 只响应当前笔记的变化，其他文件索引更新不再触发重建
    this.registerEvent(this.app.metadataCache.on('changed', (file) => {
      if (file === this.app.workspace.getActiveFile()) r();
    }));
    this.app.workspace.onLayoutReady(r);
  }

  onunload() {
    clearTimeout(this.timer);
    this.clear();
  }

  // 把设置里的颜色 / 显示开关应用到刻度条上
  applyStyle(wrap) {
    const s = this.settings;
    const set = (k, v) => (v ? wrap.style.setProperty(k, v) : wrap.style.removeProperty(k));
    set('--tn-tick', s.tickColor);
    set('--tn-pill', s.pillColor);
    set('--tn-pill-text', s.pillColor);
    wrap.toggleClass('no-pill', !s.showPill);
  }

  // 设置改变后立即生效，不需要重启
  applySettings() {
    if (!this.settings.enabled) { this.clear(); return; }
    if (this.ctl && this.ctl.wrap.isConnected) {
      this.applyStyle(this.ctl.wrap);
    } else {
      this.lastPath = null;      // 重新开启时再播放一次滑入动画
      this.refresh();
    }
  }

  clear() {
    if (this.cleanup) this.cleanup();
    this.cleanup = null;
    this.ctl = null;
    document.querySelectorAll('.ticknav').forEach(e => e.remove());
  }

  refPx(view) {
    return Math.round((view.contentEl.clientHeight || 600) * REF);
  }

  getPreviewHeadings(view) {
    return [...view.contentEl.querySelectorAll('h1,h2,h3,h4,h5,h6')]
      .filter(el => !el.closest('.markdown-embed') && !el.classList.contains('inline-title'));
  }

  // 在阅读模式里找到某个标题对应的元素
  findPreviewHeading(view, h, index, heads, rendered) {
    const elements = rendered || this.getPreviewHeadings(view);
    const line = String(h.position.start.line);
    const byLine = elements.find(el => el.getAttribute('data-line') === line);
    if (byLine) return byLine;

    // 按层级 + 文字 + 同名次序匹配（同名标题不会都跳到第一个）
    const text = h.heading.trim();
    const same = elements.filter(el =>
      Number(el.tagName.slice(1)) === h.level && el.textContent.trim() === text);
    const occurrence = heads.slice(0, index + 1)
      .filter(item => item.level === h.level && item.heading.trim() === text).length - 1;
    if (same[occurrence]) return same[occurrence];

    // 只有当渲染出的标题数量和大纲完全一致时才按序号兜底
    // （阅读模式是分段懒渲染的，数量不一致时按序号会匹配错）
    return elements.length === heads.length ? elements[index] : null;
  }

  atBottom(el) {
    return el.scrollHeight > el.clientHeight + 10
      && el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
  }

  getPreviewActiveIndex(view, heads) {
    const scroller = view.contentEl.querySelector('.markdown-preview-view');
    if (!scroller) return null;

    const rendered = this.getPreviewHeadings(view);
    const top = scroller.getBoundingClientRect().top + this.refPx(view);
    let index = 0;
    heads.forEach((h, i) => {
      const el = this.findPreviewHeading(view, h, i, heads, rendered);
      if (el && el.getBoundingClientRect().top <= top) index = i;
    });
    if (this.atBottom(scroller)) index = heads.length - 1;
    return index;
  }

  getSourceActiveIndex(view, heads) {
    const cm = view.editor && view.editor.cm;
    if (!cm) return null;
    const sc = cm.scrollDOM;
    const y = sc.scrollTop + this.refPx(view);
    const line = cm.state.doc.lineAt(cm.lineBlockAtHeight(y).from).number - 1;
    let index = 0;
    heads.forEach((h, i) => { if (h.position.start.line <= line) index = i; });
    if (this.atBottom(sc)) index = heads.length - 1;
    return index;
  }

  // 平滑跳转，目标标题落在参考线位置（与高亮判定一致，不会跳完又变回上一项）
  goTo(view, h, index, heads) {
    const line = h.position.start.line;
    const offset = this.refPx(view);
    try {
      if (view.getMode() === 'source') {
        const cm = view.editor.cm;
        const pos = view.editor.posToOffset({ line, ch: 0 });
        const block = cm.lineBlockAt(pos);
        cm.scrollDOM.scrollTo({ top: block.top - offset, behavior: 'smooth' });
        return;
      }
      const el = this.findPreviewHeading(view, h, index, heads);
      if (el) {
        el.style.scrollMarginTop = offset + 'px';
        el.scrollIntoView({ behavior: 'smooth', block: 'start', inline: 'nearest' });
        return;
      }
    } catch (e) { /* ignore */ }
    view.currentMode.applyScroll(line);
  }

  // 当前笔记的阅读进度 0-100（编辑 / 阅读模式通用）
  getProgress(view) {
    const sc = view.getMode() === 'preview'
      ? view.contentEl.querySelector('.markdown-preview-view')
      : (view.editor && view.editor.cm ? view.editor.cm.scrollDOM : null);
    if (!sc) return 0;
    const max = sc.scrollHeight - sc.clientHeight;
    if (max <= 0) return 0;
    return Math.max(0, Math.min(100, (sc.scrollTop / max) * 100));
  }

  refresh() {
    if (!this.settings.enabled) { this.clear(); return; }
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    // 焦点在侧边栏等非笔记面板时，保留现有刻度，不要清掉
    if (!view || !view.file) return;

    const heads = this.app.metadataCache.getFileCache(view.file)?.headings || [];
    if (!heads.length) {
      this.clear();
      this.lastPath = view.file.path;
      return;
    }

    // 标题结构没变（只是行号随编辑移动）时，不重建 DOM，避免打字时闪烁
    const sig = view.file.path + '\n' + heads.map(h => h.level + '|' + h.heading).join('\n');
    const old = this.ctl;
    if (old && old.view === view && old.sig === sig && old.wrap.isConnected) {
      old.heads = heads;
      old.update();
      return;
    }

    this.clear();
    const isNewFile = this.lastPath !== view.file.path;
    this.lastPath = view.file.path;

    const ctl = { view, sig, heads };
    this.ctl = ctl;

    const wrap = view.contentEl.createDiv({ cls: 'ticknav' });
    wrap.style.setProperty('--max', MAX_W + 'px');
    if (isNewFile) wrap.addClass('enter');
    ctl.wrap = wrap;
    this.applyStyle(wrap);
    const list = wrap.createDiv({ cls: 'ticknav-list' });
    const label = wrap.createDiv({ cls: 'ticknav-label' });
    // 刻度下方的数值显示：圆形，数字位数变多时被拉长成胶囊
    // 做成手机电池的样子：按进度填充，带充电流光动画
    const pill = wrap.createDiv({ cls: 'ticknav-pill ticknav-battery' });
    pill.setAttribute('title', '阅读进度');
    const pillClip = pill.createDiv({ cls: 'ticknav-pill-clip' });
    const pillFill = pillClip.createDiv({ cls: 'ticknav-pill-fill' });
    const pillText = pill.createSpan({ cls: 'ticknav-pill-text' });
    let pillValue = null;
    const canHover = typeof window.matchMedia === 'function'
      && window.matchMedia('(hover: hover) and (pointer: fine)').matches;

    // 悬停 / 点击数值：复制出一个向下滑出的胶囊，显示标题总数，5 秒后自动消失
    const totalPill = wrap.createDiv({ cls: 'ticknav-pill ticknav-pill-total' });
    totalPill.setAttribute('title', '标题总数');
    const totalText = totalPill.createSpan({ cls: 'ticknav-pill-text' });
    let totalTimer = null;
    const showTotal = () => {
      const text = String(ctl.heads.length);
      totalText.setText(text);
      const w = totalText.offsetWidth || text.length * 7;
      totalPill.style.width = Math.max(PILL_H, Math.ceil(w) + PILL_PAD) + 'px';
      totalPill.style.top = (pill.offsetTop + pill.offsetHeight + 8) + 'px';
      totalPill.addClass('show');
      clearTimeout(totalTimer);               // 再次触发则重新计时，不会叠出第二个
      totalTimer = setTimeout(() => totalPill.removeClass('show'), TOTAL_SHOW_MS);
    };
    pill.addEventListener('click', showTotal);
    if (canHover) pill.addEventListener('mouseenter', showTotal);

    let active = -1;
    let pinned = null;       // 点击刻度后锁定的索引，直到用户手动滚动/点击内容
    let isNavigating = false;

    const hideLabel = () => label.removeClass('show');
    const showLabel = (tick, text) => {
      const wr = wrap.getBoundingClientRect();
      const tr = tick.getBoundingClientRect();
      label.setText(text);
      label.style.top = (tr.top - wr.top + tr.height / 2) + 'px';
      label.addClass('show');
    };

    const ticks = heads.map((h, i) => {
      const t = list.createDiv({ cls: 'ticknav-tick' });
      t.style.setProperty('--i', String(i));
      t.style.setProperty('--w', MIN_W + 'px');
      t.addEventListener('click', () => {
        pinned = i;
        isNavigating = true;
        setActive(i);
        if (!canHover) showLabel(t, ctl.heads[i].heading);
        this.goTo(view, ctl.heads[i], i, ctl.heads);
      });
      if (canHover) {
        t.addEventListener('mouseenter', () => showLabel(t, ctl.heads[i]?.heading ?? ''));
        t.addEventListener('mouseleave', hideLabel);
      }
      return t;
    });

    // 按到当前项的距离，渐变设置长度和亮度
    const setActive = (idx) => {
      if (idx === active) return;
      active = idx;
      ticks.forEach((t, i) => {
        const f = falloff(Math.abs(i - idx));
        t.toggleClass('active', i === idx);
        t.style.setProperty('--w', (MIN_W + (MAX_W - MIN_W) * f).toFixed(1) + 'px');
        t.style.setProperty('--o', (0.22 + 0.45 * f).toFixed(2));
      });
      // 刻度很多、列表可滚动时，保证当前项可见
      const lr = list.getBoundingClientRect();
      const tr = ticks[idx].getBoundingClientRect();
      if (tr.top < lr.top) list.scrollTop -= lr.top - tr.top;
      else if (tr.bottom > lr.bottom) list.scrollTop += tr.bottom - lr.bottom;
    };

    const updatePill = () => {
      const prog = this.getProgress(view);
      pillFill.style.width = prog.toFixed(1) + '%';   // 电池填充
      pill.toggleClass('is-full', prog >= 99.5);
      const text = String(Math.round(prog));
      if (text === pillValue) return;
      pillValue = text;
      pillText.setText(text);
      const w = pillText.offsetWidth || text.length * 7;
      pill.style.width = Math.max(PILL_H, Math.ceil(w) + PILL_PAD) + 'px';
    };

    const update = () => {
      updatePill();   // 数值始终跟随滚动，不受点击锁定影响
      if (pinned !== null) return;
      const idx = view.getMode() === 'preview'
        ? this.getPreviewActiveIndex(view, ctl.heads)
        : this.getSourceActiveIndex(view, ctl.heads);
      if (idx !== null) setActive(idx);
    };
    ctl.update = update;

    const onManualInteraction = (event) => {
      // 点按刻度本身不收起标题预览；点按内容、滚轮、键盘才收起并恢复跟随
      if (event.target && wrap.contains(event.target)) return;
      hideLabel();
      pinned = null;
      isNavigating = false;
      update();
    };
    const onScroll = () => {
      if (!isNavigating) hideLabel();
      update();
    };

    const el = view.contentEl;
    el.addEventListener('scroll', onScroll, true);
    el.addEventListener('touchstart', onManualInteraction, true);
    el.addEventListener('mousedown', onManualInteraction, true);
    el.addEventListener('wheel', onManualInteraction, true);
    el.addEventListener('keydown', onManualInteraction, true);

    setActive(0);
    update();
    // 阅读模式刚切换时内容还在渲染，稍后再校准一次
    setTimeout(() => { if (this.ctl === ctl) update(); }, 250);

    this.cleanup = () => {
      clearTimeout(totalTimer);
      el.removeEventListener('scroll', onScroll, true);
      el.removeEventListener('touchstart', onManualInteraction, true);
      el.removeEventListener('mousedown', onManualInteraction, true);
      el.removeEventListener('wheel', onManualInteraction, true);
      el.removeEventListener('keydown', onManualInteraction, true);
    };
  }
};
