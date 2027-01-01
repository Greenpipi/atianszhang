/* ============ Notion 式 Block 编辑器（复盘白板专用） ============
 * 数据结构：
 *   { id, title, blocks: [{ id, type, level?, content, checked? }] }
 *   type: text | heading(level 1-3) | todo | quote | tag | bullet | number
 * 纯 JSON 存储，content 里只保留行内格式（加粗/斜体/下划线/删除线/字号/颜色/高亮/支出 chip）。
 * 不依赖任何第三方富文本库，交互（Enter 拆块、/ 菜单、把手拖拽）全部自实现。 */
const ReviewBlocks = (function () {
  const UID = () => 'b' + Date.now().toString(36).slice(-5) + Math.random().toString(36).slice(2, 6);

  /* 菜单里的块类型（顺序即展示顺序） */
  const TYPE_LIST = [
    { key: 'text', label: '正文', icon: 'T' },
    { key: 'h1', label: '标题 1', icon: 'H1' },
    { key: 'h2', label: '标题 2', icon: 'H2' },
    { key: 'h3', label: '标题 3', icon: 'H3' },
    { key: 'todo', label: '待办', icon: '☑' },
    { key: 'quote', label: '引用', icon: '❝' },
    { key: 'tag', label: '标签', icon: '#' },
    { key: 'bullet', label: '无序列表', icon: '•' },
    { key: 'number', label: '有序列表', icon: '1.' }
  ];
  const COLORS = ['#37342D', '#8A6230', '#B08D57', '#C0553B', '#5C7050', '#3E6B8A', '#7A6E8A', '#8C8C8C'];
  const SIZES = [12, 13, 14, 15, 16, 18, 20];

  /* ---------- 数据层 ---------- */
  function newBlock(type, content, extra) {
    const b = { id: UID(), type: type || 'text', content: content || '' };
    if (type === 'heading') b.level = (extra && extra.level) || 1;
    if (type === 'todo') b.checked = !!(extra && extra.checked);
    return b;
  }
  function normBlock(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const type = ['text', 'heading', 'todo', 'quote', 'tag', 'bullet', 'number'].includes(raw.type) ? raw.type : 'text';
    const b = { id: raw.id || UID(), type, content: typeof raw.content === 'string' ? raw.content : '' };
    if (type === 'heading') b.level = Math.min(3, Math.max(1, Number(raw.level) || 1));
    if (type === 'todo') b.checked = !!raw.checked;
    return b;
  }
  function emptyModel(title) {
    return { id: UID(), title: title || '', blocks: [newBlock('text')] };
  }
  /* HTML → blocks：兼容上一版 .rblock 结构与最早的原生富文本 HTML */
  function fromHTML(html) {
    const box = document.createElement('div');
    box.innerHTML = html || '';
    const out = [];
    const push = (type, inner, extra) => {
      const body = (inner || '').trim();
      out.push(newBlock(type, body === '<br>' ? '' : body, extra));
    };
    [...box.childNodes].forEach(node => {
      if (node.nodeType === 3) {
        if (node.textContent.trim()) push('text', escText(node.textContent));
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName;
      const dataType = node.dataset ? node.dataset.type : '';
      if (dataType && node.classList && node.classList.contains('rblock')) {
        if (dataType === 'h1') push('heading', node.innerHTML, { level: 1 });
        else if (dataType === 'h2') push('heading', node.innerHTML, { level: 2 });
        else if (dataType === 'h3') push('heading', node.innerHTML, { level: 3 });
        else if (dataType === 'quote') push('quote', node.innerHTML);
        else if (dataType === 'bullet') push('bullet', node.innerHTML);
        else if (dataType === 'number') push('number', node.innerHTML);
        else push('text', node.innerHTML);
        return;
      }
      if (tag === 'H1') push('heading', node.innerHTML, { level: 1 });
      else if (tag === 'H2') push('heading', node.innerHTML, { level: 2 });
      else if (tag === 'H3' || tag === 'H4') push('heading', node.innerHTML, { level: 3 });
      else if (tag === 'BLOCKQUOTE') push('quote', node.innerHTML);
      else if (tag === 'UL') [...node.children].forEach(li => push('bullet', li.innerHTML));
      else if (tag === 'OL') [...node.children].forEach(li => push('number', li.innerHTML));
      else if (tag === 'DIV' || tag === 'P') push('text', node.innerHTML);
      else if (tag !== 'BR') push('text', node.outerHTML);
    });
    return out.length ? out : [newBlock('text')];
  }
  function escText(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  /* 读取任意历史 content（JSON / 旧 HTML / 空） */
  function parse(raw, fallbackTitle) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return emptyModel(fallbackTitle);
    if (s.charAt(0) === '{') {
      try {
        const obj = JSON.parse(s);
        if (obj && Array.isArray(obj.blocks)) {
          const blocks = obj.blocks.map(normBlock).filter(Boolean);
          return { id: obj.id || UID(), title: obj.title || '', blocks: blocks.length ? blocks : [newBlock('text')] };
        }
      } catch (e) { /* 落到 HTML 迁移 */ }
    }
    return { id: UID(), title: fallbackTitle || '', blocks: fromHTML(s) };
  }

  /* ---------- 渲染 ---------- */
  function bodyHTML(b) {
    const html = b.content || '';
    return html || '<br>';
  }
  function chipHTML(text) {
    return '<span class="nb-tag-chip"><span class="nb-tag-txt">' + escText(text) + '</span><button type="button" class="nb-tag-x" data-nb-tagdel="1" title="移除">×</button></span>';
  }
  function buildBlock(b) {
    const d = document.createElement('div');
    d.className = 'nb-block';
    d.dataset.id = b.id;
    d.dataset.type = b.type;
    if (b.type === 'heading') d.dataset.level = String(b.level || 1);
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'nb-handle';
    handle.dataset.nbHandle = '1';
    handle.title = '拖拽排序 / 更多';
    handle.textContent = '⋮⋮';
    d.appendChild(handle);

    if (b.type === 'todo') {
      const c = document.createElement('button');
      c.type = 'button';
      c.className = 'nb-check' + (b.checked ? ' on' : '');
      c.dataset.nbCheck = '1';
      c.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7"/></svg>';
      d.appendChild(c);
    }
    if (b.type === 'tag') {
      const wrap = document.createElement('div');
      wrap.className = 'nb-body nb-tags';
      wrap.innerHTML = tagChipsHTML(b.content) +
        '<input class="nb-tag-input" type="text" placeholder="输入标签，回车确认" autocomplete="off">';
      d.appendChild(wrap);
      return d;
    }
    const body = document.createElement('div');
    body.className = 'nb-body';
    body.contentEditable = 'true';
    body.spellcheck = false;
    body.dataset.nbBody = '1';
    body.innerHTML = bodyHTML(b);
    d.appendChild(body);
    return d;
  }
  function tagChipsHTML(content) {
    return String(content || '').split(',').map(s => s.trim()).filter(Boolean).map(chipHTML).join('');
  }

  /* ---------- 编辑器实例 ---------- */
  function mount(host, opts) {
    const options = opts || {};
    const sanitize = options.sanitize || (h => h);
    let model = options.model && Array.isArray(options.model.blocks) ? options.model : emptyModel('');
    let dirtyCb = options.onChange || function () {};

    host.innerHTML = '<div class="nb-title" contenteditable="true" spellcheck="false" data-nb-title data-placeholder="给这份复盘起个标题（可留空）"></div><div class="nb-blocks" data-nb-blocks></div>';
    const titleEl = host.querySelector('[data-nb-title]');
    const blocksBox = host.querySelector('[data-nb-blocks]');
    titleEl.textContent = model.title || '';
    titleEl.classList.toggle('is-empty', !model.title);

    /* 浮动格式条 */
    const float = document.createElement('div');
    float.className = 'rt-float nb-float';
    float.innerHTML = toolbarHTML();
    document.body.appendChild(float);

    /* 类型菜单（/ 菜单 与 把手菜单共用） */
    const menu = document.createElement('div');
    menu.className = 'nb-menu';
    document.body.appendChild(menu);
    const drop = document.createElement('div');
    drop.className = 'nb-drop';
    document.body.appendChild(drop);

    let menuState = null;   // { mode:'slash'|'block', block, query, active, options }

    function changed() {
      updateNumbers();
      dirtyCb(getModel());
    }
    function getModel() {
      const blocks = [...blocksBox.children].filter(el => el.classList.contains('nb-block')).map(el => {
        const id = el.dataset.id;
        const type = el.dataset.type;
        const base = model.blocks.find(b => b.id === id) || { id, type };
        if (type === 'tag') {
          const b2 = { id, type: 'tag', content: [...el.querySelectorAll('.nb-tag-chip')].map(c => c.querySelector('.nb-tag-txt').textContent).join(',') };
          return b2;
        }
        const body = el.querySelector('[data-nb-body]');
        const b = { id, type, content: sanitize(body ? body.innerHTML : '').replace(/^<br\s*\/?>$/i, '') };
        if (type === 'heading') b.level = Number(el.dataset.level) || (base.level || 1);
        if (type === 'todo') b.checked = !!el.querySelector('.nb-check.on');
        if (b.content === '<br>') b.content = '';
        return b;
      });
      return { id: model.id, title: (titleEl.textContent || '').trim(), blocks };
    }
    function syncModel() { model = getModel(); }

    function render() {
      blocksBox.innerHTML = '';
      model.blocks.forEach(b => blocksBox.appendChild(createSorted(b)));
      if (!blocksBox.children.length) blocksBox.appendChild(buildBlock(newBlock('text')));
      updateNumbers();
      updateTitleEmpty();
    }
    /* 保持 model 顺序：buildBlock 以 model 为准，渲染时同步 id */
    function createSorted(b) { return buildBlock(b); }

    function updateNumbers() {
      let n = 0;
      [...blocksBox.children].forEach(el => {
        if (el.dataset.type === 'number') { n += 1; el.dataset.num = String(n); }
        else n = 0;
        const body = el.querySelector('[data-nb-body]');
        if (!body) return;
        const empty = !(body.textContent || '').replace(/\u200b/g, '').trim();
        body.classList.toggle('is-empty', empty);
        if (empty) body.dataset.ph = el.dataset.type === 'text' ? '输入内容，或按 / 打开块菜单' : '';
        const check = el.querySelector('.nb-check');
        if (check) el.classList.toggle('is-done', check.classList.contains('on'));
      });
    }
    function updateTitleEmpty() {
      titleEl.classList.toggle('is-empty', !(titleEl.textContent || '').trim());
    }

    function blockOf(node) {
      const el = node && (node.nodeType === 1 ? node : node.parentElement);
      return el && el.closest ? el.closest('.nb-block') : null;
    }
    function bodyOf(el) { return el ? el.querySelector('[data-nb-body]') : null; }
    function placeCaret(el, atEnd) {
      if (!el) return;
      const r = document.createRange();
      r.selectNodeContents(el);
      r.collapse(!atEnd);
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(r);
      el.focus();
    }
    function focusBlock(blockEl, atEnd) {
      const body = bodyOf(blockEl);
      if (body) placeCaret(body, atEnd);
      else {
        const inp = blockEl.querySelector('.nb-tag-input');
        if (inp) inp.focus();
      }
    }
    /* 在 blockEl 后插入新块并聚焦 */
    function insertAfter(blockEl, type, content, extra) {
      const b = newBlock(type, content, extra);
      const el = buildBlock(b);
      blockEl.after(el);
      updateNumbers();
      syncModel();
      dirtyCb(getModel());
      focusBlock(el, false);
      return el;
    }
    function caretOffset(el) {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return 0;
      const range = sel.getRangeAt(0);
      if (!el.contains(range.startContainer)) return -1;
      const pre = range.cloneRange();
      pre.selectNodeContents(el);
      pre.setEnd(range.startContainer, range.startOffset);
      return pre.toString().length;
    }

    /* ---------- 菜单 ---------- */
    function menuHTML() {
      if (!menuState) return '';
      if (menuState.mode === 'block') {
        return '<div class="nb-menu-title">转换为</div>' +
          TYPE_LIST.map((t, i) => `<button type="button" class="nb-menu-item${i === menuState.active ? ' on' : ''}" data-nb-type="${t.key}"><span class="nb-menu-ico">${t.icon}</span>${t.label}</button>`).join('') +
          '<div class="nb-menu-sep"></div>' +
          '<button type="button" class="nb-menu-item" data-nb-act="duplicate">复制该块</button>' +
          '<button type="button" class="nb-menu-item" data-nb-act="up">上移</button>' +
          '<button type="button" class="nb-menu-item" data-nb-act="down">下移</button>' +
          '<button type="button" class="nb-menu-item danger" data-nb-act="remove">删除该块</button>';
      }
      const q = (menuState.query || '').trim().toLowerCase();
      const list = TYPE_LIST.filter(t => !q || t.label.toLowerCase().includes(q) || t.key.indexOf(q) === 0);
      menuState.matched = list;
      if (menuState.active >= list.length) menuState.active = Math.max(0, list.length - 1);
      if (!list.length) return '<div class="nb-menu-empty">没有匹配的块</div>';
      return '<div class="nb-menu-title">插入块</div>' +
        list.map((t, i) => `<button type="button" class="nb-menu-item${i === menuState.active ? ' on' : ''}" data-nb-type="${t.key}"><span class="nb-menu-ico">${t.icon}</span>${t.label}</button>`).join('');
    }
    function renderMenu() {
      if (!menuState || !menuState.open) return;
      menu.innerHTML = menuHTML();
      menu.classList.add('show');
      const rect = menuState.block.getBoundingClientRect();
      const mw = menu.offsetWidth, mh = menu.offsetHeight;
      let left = rect.left + 20, top = rect.bottom + 6;
      if (left + mw > window.innerWidth - 10) left = window.innerWidth - mw - 10;
      if (top + mh > window.innerHeight - 10) top = Math.max(10, rect.top - mh - 6);
      menu.style.left = Math.max(10, left) + 'px';
      menu.style.top = Math.max(10, top) + 'px';
    }
    function openMenu(el, mode, query) {
      menuState = { open: true, mode: mode || 'block', block: el, query: query || '', active: 0, matched: [] };
      renderMenu();
    }
    function closeMenu() {
      if (menuState) { menuState.open = false; menuState.block = null; }
      menu.classList.remove('show');
    }

    /* 类型 key → 块属性（保持 block 元素与其 id 不变，只换类型与内部结构） */
    function applyTypeKey(blockEl, key) {
      const target = blockEl;
      const cur = target.dataset.type;
      const wasTag = cur === 'tag';
      const plain = wasTag
        ? [...target.querySelectorAll('.nb-tag-txt')].map(c => c.textContent).join(', ')
        : (target.querySelector('[data-nb-body]') || {}).textContent || '';

      if (key === 'tag') {
        if (wasTag) return;
        target.dataset.type = 'tag';
        delete target.dataset.level;
        const c0 = target.querySelector('.nb-check');
        if (c0) c0.remove();
        const old = target.querySelector('.nb-body');
        const wrap = document.createElement('div');
        wrap.className = 'nb-body nb-tags';
        wrap.innerHTML = (plain ? plain.split(/[,，]/).map(s => s.trim()).filter(Boolean).map(chipHTML).join('') : '') +
          '<input class="nb-tag-input" type="text" placeholder="输入标签，回车确认" autocomplete="off">';
        if (old) old.replaceWith(wrap); else target.appendChild(wrap);
        updateNumbers();
        syncModel();
        dirtyCb(getModel());
        return;
      }

      if (wasTag) {
        const wrap = target.querySelector('.nb-tags');
        const body = document.createElement('div');
        body.className = 'nb-body';
        body.contentEditable = 'true';
        body.spellcheck = false;
        body.dataset.nbBody = '1';
        body.innerHTML = plain ? escText(plain) : '<br>';
        if (wrap) wrap.replaceWith(body); else target.appendChild(body);
      }

      if (key === 'h1' || key === 'h2' || key === 'h3') {
        target.dataset.type = 'heading';
        target.dataset.level = key.slice(1);
      } else {
        target.dataset.type = key;
        delete target.dataset.level;
      }
      if (key === 'todo' && !target.querySelector('.nb-check')) {
        const c = document.createElement('button');
        c.type = 'button';
        c.className = 'nb-check';
        c.dataset.nbCheck = '1';
        c.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7"/></svg>';
        target.insertBefore(c, target.querySelector('.nb-body'));
      }
      if (key !== 'todo') {
        const c = target.querySelector('.nb-check');
        if (c) c.remove();
      }
      updateNumbers();
      syncModel();
      dirtyCb(getModel());
    }

    /* ---------- 行内格式 ---------- */
    function toolbarHTML() {
      const b = (cmd, label, title) => `<button type="button" class="rt-btn" data-nbcmd="${cmd}" title="${title}">${label}</button>`;
      return `<div class="review-toolbar nb-toolbar">
        ${b('bold', '<b>B</b>', '加粗')}
        ${b('italic', '<i>I</i>', '斜体')}
        ${b('underline', '<u>U</u>', '下划线')}
        ${b('strikeThrough', '<s>S</s>', '删除线')}
        <span class="rt-sep"></span>
        <div class="rt-pop-wrap">
          <button type="button" class="rt-btn" data-nbtoggle="size" title="字号">Aa</button>
          <div class="rt-pop" data-nbpop="size"><div class="rt-size-grid">${SIZES.map(s => `<button type="button" class="rt-size-opt" data-nbsize="${s}px">${s}</button>`).join('')}</div></div>
        </div>
        <div class="rt-pop-wrap">
          <button type="button" class="rt-btn rt-color-btn" data-nbtoggle="color" title="文字颜色"><b>A</b><span class="rt-color-bar"></span></button>
          <div class="rt-pop" data-nbpop="color"><div class="rt-colors">${COLORS.map(c => `<button type="button" class="rt-swatch" data-nbcolor="${c}" style="background:${c}"></button>`).join('')}</div></div>
        </div>
        <span class="rt-sep"></span>
        <button type="button" class="rt-btn" data-nbcmd="removeFormat" title="清除格式">✕</button>
      </div>`;
    }
    function applyInline(prop, value) {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return;
      const range = sel.getRangeAt(0);
      if (range.collapsed) {
        const span = document.createElement('span');
        span.style[prop] = value;
        span.textContent = '\u200b';
        range.insertNode(span);
        const r2 = document.createRange();
        r2.setStart(span.firstChild, 1);
        r2.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r2);
        return;
      }
      const span = document.createElement('span');
      span.style[prop] = value;
      try { range.surroundContents(span); }
      catch (e) { span.appendChild(range.extractContents()); range.insertNode(span); }
      sel.removeAllRanges();
      const r2 = document.createRange();
      r2.selectNodeContents(span);
      sel.addRange(r2);
    }
    function updateFloat() {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount || sel.isCollapsed || !host.contains(sel.anchorNode)) {
        float.classList.remove('show');
        return;
      }
      const blk = blockOf(sel.anchorNode);
      if (blk && blk.dataset.type === 'tag') { float.classList.remove('show'); return; }
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      if (!rect || (!rect.width && !rect.height)) { float.classList.remove('show'); return; }
      float.classList.add('show');
      const w = float.offsetWidth, h = float.offsetHeight;
      let left = rect.left + rect.width / 2 - w / 2;
      let top = rect.top - h - 8;
      if (top < 8) top = rect.bottom + 8;
      left = Math.max(8, Math.min(window.innerWidth - w - 8, left));
      top = Math.max(8, Math.min(window.innerHeight - h - 8, top));
      float.style.left = left + 'px';
      float.style.top = top + 'px';
      const inner = float.querySelector('.nb-toolbar');
      if (inner) inner.classList.toggle('pop-up', top + h > window.innerHeight - 210);
      ['bold', 'italic', 'underline', 'strikeThrough'].forEach(cmd => {
        const btn = float.querySelector('[data-nbcmd="' + cmd + '"]');
        if (btn) btn.classList.toggle('on', document.queryCommandState(cmd));
      });
    }

    /* ---------- 事件：标题 ---------- */
    titleEl.addEventListener('input', () => { updateTitleEmpty(); dirtyCb(getModel()); });
    titleEl.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const first = blocksBox.querySelector('.nb-block');
        if (first) focusBlock(first, false);
      }
    });
    titleEl.addEventListener('paste', e => {
      e.preventDefault();
      document.execCommand('insertText', false, (e.clipboardData || window.clipboardData).getData('text/plain'));
    });
    /* 编辑器内选中文字时，屏蔽系统自带的文字服务菜单（它会盖住我们的浮动格式条）；
       光标未选中时保留原生菜单，方便粘贴 */
    host.addEventListener('contextmenu', e => {
      const sel = window.getSelection();
      if (sel && sel.rangeCount && !sel.isCollapsed && host.contains(sel.anchorNode)) {
        e.preventDefault();
        updateFloat();
      }
    });

    /* ---------- 事件：块容器（委托） ---------- */
    blocksBox.addEventListener('paste', e => {
      const body = e.target.closest && e.target.closest('[data-nb-body]');
      if (!body) return;
      e.preventDefault();
      const text = (e.clipboardData || window.clipboardData).getData('text/plain');
      document.execCommand('insertText', false, text.replace(/\r/g, ''));
    });

    blocksBox.addEventListener('input', e => {
      const body = e.target.closest && e.target.closest('[data-nb-body]');
      if (!body) return;
      const blockEl = body.closest('.nb-block');
      const text = body.textContent || '';
      if (text.charAt(0) === '/' && text.length <= 12) {
        if (!menuState || !menuState.open || menuState.mode !== 'slash' || menuState.block !== blockEl) openMenu(blockEl, 'slash', text.slice(1));
        else { menuState.query = text.slice(1); menuState.active = 0; renderMenu(); }
      } else if (menuState && menuState.open && menuState.mode === 'slash') closeMenu();
      updateNumbers();
      syncModel();
      dirtyCb(getModel());
      updateFloat();
    });

    blocksBox.addEventListener('keydown', e => {
      const body = e.target.closest && e.target.closest('[data-nb-body]');
      if (!body) return;
      const blockEl = body.closest('.nb-block');
      if (menuState && menuState.open && menuState.block === blockEl) {
        const list = menuState.mode === 'block' ? TYPE_LIST : (menuState.matched || TYPE_LIST);
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          if (!list.length) return;
          menuState.active = (menuState.active + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length;
          renderMenu();
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          const pick = list[menuState.active];
          if (pick) { applyTypeKey(blockEl, pick.key); closeMenu(); focusBlock(blockEl.closest('.nb-block') || blockEl, true); }
          return;
        }
        if (e.key === 'Escape') { e.preventDefault(); closeMenu(); return; }
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const type = blockEl.dataset.type;
        if (!(body.textContent || '').replace(/\u200b/g, '').trim() && type !== 'text') {
          /* 空块回车：标题/引用/待办/列表退回正文 */
          applyTypeKey(blockEl, 'text');
          focusBlock(blockEl, true);
          return;
        }
        const keepType = (type === 'bullet' || type === 'number' || type === 'todo') ? type : 'text';
        const sel = window.getSelection();
        const range = sel.getRangeAt(0);
        if (!range.collapsed) range.deleteContents();
        const after = range.cloneRange();
        after.selectNodeContents(body);
        after.setStart(range.endContainer, range.endOffset);
        const frag = after.extractContents();
        const tmp = document.createElement('div');
        tmp.appendChild(frag);
        const rest = tmp.innerHTML.replace(/^<br\s*\/?>$/i, '');
        if (!(body.innerHTML || '').trim()) body.innerHTML = '<br>';
        const el = insertAfter(blockEl, keepType === 'todo' ? 'todo' : keepType, rest);
        syncModel();
        dirtyCb(getModel());
        focusBlock(el, false);
        return;
      }
      if (e.key === 'Backspace') {
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount) return;
        const range = sel.getRangeAt(0);
        if (!range.collapsed) return;
        if (caretOffset(body) !== 0) return;
        const type = blockEl.dataset.type;
        if (type !== 'text') {
          e.preventDefault();
          applyTypeKey(blockEl, 'text');
          focusBlock(blockEl, false);
          return;
        }
        const prev = blockEl.previousElementSibling;
        if (!prev) return;
        e.preventDefault();
        if (!(body.textContent || '').replace(/\u200b/g, '').trim()) {
          blockEl.remove();
        } else {
          const prevBody = prev.querySelector('[data-nb-body]');
          if (prevBody) {
            const html = body.innerHTML.replace(/^<br\s*\/?>$/i, '');
            prevBody.innerHTML = (prevBody.innerHTML || '').replace(/<br\s*\/?>$/i, '') + html;
            blockEl.remove();
          }
        }
        if (!blocksBox.children.length) blocksBox.appendChild(buildBlock(newBlock('text')));
        const target = prev.querySelector('[data-nb-body]') ? prev : blocksBox.children[0];
        focusBlock(target, true);
        updateNumbers();
        syncModel();
        dirtyCb(getModel());
      }
    });

    /* 待办勾选 */
    blocksBox.addEventListener('click', e => {
      const check = e.target.closest('[data-nb-check]');
      if (check) {
        const blockEl = check.closest('.nb-block');
        check.classList.toggle('on');
        blockEl.classList.toggle('is-done', check.classList.contains('on'));
        if (blockEl.dataset.type === 'todo') { syncModel(); dirtyCb(getModel()); }
        return;
      }
      /* 点空白区域：补一个正文块并聚焦 */
      if (e.target === blocksBox) {
        const b = newBlock('text');
        const el = buildBlock(b);
        blocksBox.appendChild(el);
        syncModel();
        dirtyCb(getModel());
        focusBlock(el, false);
      }
    });

    /* 标签块：添加 / 删除 */
    blocksBox.addEventListener('keydown', e => {
      const inp = e.target.closest && e.target.closest('.nb-tag-input');
      if (!inp) return;
      const wrap = inp.closest('.nb-tags');
      if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
        e.preventDefault();
        const v = inp.value.trim().replace(/[,，]/g, '');
        if (!v) return;
        inp.insertAdjacentHTML('beforebegin', chipHTML(v));
        inp.value = '';
        syncModel();
        dirtyCb(getModel());
      } else if (e.key === 'Backspace' && !inp.value) {
        const chips = [...wrap.querySelectorAll('.nb-tag-chip')];
        if (!chips.length) return;
        e.preventDefault();
        chips[chips.length - 1].remove();
        syncModel();
        dirtyCb(getModel());
      }
    });
    blocksBox.addEventListener('click', e => {
      const del = e.target.closest('[data-nb-tagdel]');
      if (!del) return;
      del.closest('.nb-tag-chip').remove();
      syncModel();
      dirtyCb(getModel());
    });

    /* 把手：点击菜单 / 拖拽排序 */
    blocksBox.addEventListener('click', e => {
      const handle = e.target.closest('[data-nb-handle]');
      if (!handle) return;
      const blockEl = handle.closest('.nb-block');
      openMenu(blockEl, 'block');
    });
    let dragState = null;
    blocksBox.addEventListener('pointerdown', e => {
      const handle = e.target.closest('[data-nb-handle]');
      if (!handle) return;
      e.preventDefault();
      const blockEl = handle.closest('.nb-block');
      const startY = e.clientY;
      dragState = { blockEl, startY, moved: false, target: null };
      const move = ev => {
        if (!dragState) return;
        if (!dragState.moved && Math.abs(ev.clientY - dragState.startY) < 4) return;
        dragState.moved = true;
        const kids = [...blocksBox.children].filter(k => k.classList.contains('nb-block'));
        let idx = kids.length;
        for (let i = 0; i < kids.length; i++) {
          const r = kids[i].getBoundingClientRect();
          if (ev.clientY < r.top + r.height / 2) { idx = i; break; }
        }
        dragState.target = idx;
        const ref = kids[Math.min(idx, kids.length - 1)].getBoundingClientRect();
        drop.style.top = (idx >= kids.length ? ref.bottom : ref.top) + 'px';
        drop.style.left = ref.left + 'px';
        drop.style.width = ref.width + 'px';
        drop.classList.add('show');
        blockEl.classList.add('dragging');
      };
      const up = () => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        drop.classList.remove('show');
        const st = dragState;
        dragState = null;
        if (!st) return;
        st.blockEl.classList.remove('dragging');
        if (!st.moved || st.target == null) return;
        const kids = [...blocksBox.children].filter(k => k.classList.contains('nb-block'));
        const from = kids.indexOf(st.blockEl);
        const arr = kids.slice();
        arr.splice(from, 1);
        let to = st.target > from ? st.target - 1 : st.target;
        to = Math.max(0, Math.min(arr.length, to));
        arr.splice(to, 0, st.blockEl);
        arr.forEach(k => blocksBox.appendChild(k));
        updateNumbers();
        syncModel();
        dirtyCb(getModel());
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
    });

    /* 菜单点击 / 关闭 */
    menu.addEventListener('mousedown', e => { if (e.target.closest('button')) e.preventDefault(); });
    menu.addEventListener('click', e => {
      const t = e.target.closest('[data-nb-type]');
      const act = e.target.closest('[data-nb-act]');
      const blockEl = menuState && menuState.block;
      if (!blockEl) return;
      if (t) {
        if (menuState.mode === 'slash') {
          const body = bodyOf(blockEl);
          if (body) body.innerHTML = '<br>';
        }
        applyTypeKey(blockEl, t.dataset.nbType);
        closeMenu();
        focusBlock(blocksBox.querySelector('[data-id="' + blockEl.dataset.id + '"]') || blockEl, true);
        return;
      }
      if (act) {
        const kind = act.dataset.nbAct;
        if (kind === 'duplicate') {
          const clone = blockEl.cloneNode(true);
          clone.dataset.id = UID();
          clone.classList.remove('dragging');
          blockEl.after(clone);
          updateNumbers();
          syncModel();
          dirtyCb(getModel());
        } else if (kind === 'remove') {
          const prev = blockEl.previousElementSibling;
          blockEl.remove();
          if (!blocksBox.children.length) blocksBox.appendChild(buildBlock(newBlock('text')));
          updateNumbers();
          syncModel();
          dirtyCb(getModel());
          if (prev) focusBlock(prev, true);
        } else if (kind === 'up' || kind === 'down') {
          const sib = kind === 'up' ? blockEl.previousElementSibling : blockEl.nextElementSibling;
          if (sib) {
            if (kind === 'up') blocksBox.insertBefore(blockEl, sib);
            else blocksBox.insertBefore(sib, blockEl);
            updateNumbers();
            syncModel();
            dirtyCb(getModel());
          }
        }
        closeMenu();
      }
    });
    const docClick = e => {
      if (!e.target.closest('.nb-menu') && !e.target.closest('[data-nb-handle]')) closeMenu();
      if (!e.target.closest('.rt-pop-wrap')) float.querySelectorAll('.rt-pop.open').forEach(p => p.classList.remove('open'));
    };
    document.addEventListener('click', docClick);

    /* 浮动格式条交互 */
    float.addEventListener('mousedown', e => { if (e.target.closest('button')) e.preventDefault(); });
    float.querySelectorAll('[data-nbcmd]').forEach(btn => {
      btn.onclick = () => {
        if (btn.dataset.nbcmd === 'removeFormat') document.execCommand('removeFormat', false, null);
        else document.execCommand(btn.dataset.nbcmd, false, null);
        syncModel();
        dirtyCb(getModel());
        updateFloat();
      };
    });
    float.querySelectorAll('[data-nbtoggle]').forEach(btn => {
      btn.onclick = () => {
        const pop = btn.closest('.rt-pop-wrap').querySelector('.rt-pop');
        const open = pop.classList.contains('open');
        float.querySelectorAll('.rt-pop.open').forEach(p => p.classList.remove('open'));
        if (!open) pop.classList.add('open');
      };
    });
    float.querySelectorAll('[data-nbsize]').forEach(btn => {
      btn.onclick = () => {
        applyInline('fontSize', btn.dataset.nbsize);
        btn.closest('.rt-pop').classList.remove('open');
        syncModel();
        dirtyCb(getModel());
      };
    });
    float.querySelectorAll('[data-nbcolor]').forEach(btn => {
      btn.onclick = () => {
        applyInline('color', btn.dataset.nbcolor);
        btn.closest('.rt-pop').classList.remove('open');
        syncModel();
        dirtyCb(getModel());
      };
    });

    const selHandler = () => updateFloat();
    document.addEventListener('selectionchange', selHandler);
    // 兜底：双击/拖拽选完字的鼠标抬起、键盘 Shift+方向键选择，都刷新一次浮动条
    host.addEventListener('mouseup', () => setTimeout(updateFloat, 0));
    host.addEventListener('keyup', () => updateFloat());

    render();
    syncModel();

    return {
      getModel,
      render,
      /* 在光标处插入支出 chip；没有光标就插到最后一个块的末尾 */
      insertHTML(html) {
        let body = null;
        const sel = window.getSelection();
        if (sel && sel.rangeCount && host.contains(sel.anchorNode)) {
          body = bodyOf(blockOf(sel.anchorNode));
        }
        if (!body) {
          const last = blocksBox.querySelector('.nb-block:last-child [data-nb-body]');
          body = last || null;
          if (!body) {
            const el = buildBlock(newBlock('text'));
            blocksBox.appendChild(el);
            body = el.querySelector('[data-nb-body]');
          }
          placeCaret(body, true);
        } else {
          body.focus();
        }
        document.execCommand('insertHTML', false, html);
        syncModel();
        dirtyCb(getModel());
        return true;
      },
      focusEnd() {
        const last = blocksBox.querySelector('.nb-block:last-child');
        if (last) focusBlock(last, true);
      },
      destroy() {
        document.removeEventListener('selectionchange', selHandler);
        document.removeEventListener('click', docClick);
        float.remove();
        menu.remove();
        drop.remove();
      }
    };
  }

  return { parse, emptyModel, fromHTML, mount };
})();
window.ReviewBlocks = ReviewBlocks;
