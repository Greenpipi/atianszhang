/* ============ Notion 式 Block 编辑器（复盘白板专用） ============
 * 数据结构：
 *   { id, title, blocks: [{ id, type, level?, content, checked? }] }
 *   type: text | heading(level 1-3) | todo | quote | tag | bullet | number | image | column
 *   image:  { id, type:'image', content: publicUrl }        —— 只存 URL，不存 base64
 *   column: { id, type:'column', columns: [{ blocks: [...] }, { blocks: [...] }] }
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
    { key: 'number', label: '有序列表', icon: '1.' },
    { key: 'image', label: '图片', icon: '▣' },
    { key: 'col2', label: '双栏', icon: '▥' }
  ];
  const COLORS = ['#37342D', '#8A6230', '#B08D57', '#C0553B', '#5C7050', '#3E6B8A', '#7A6E8A', '#8C8C8C'];
  const SIZES = [12, 13, 14, 15, 16, 18, 20];
  const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/avif'];

  /* ---------- 数据层 ---------- */
  function newBlock(type, content, extra) {
    const b = { id: UID(), type: type || 'text', content: content || '' };
    if (type === 'heading') b.level = (extra && extra.level) || 1;
    if (type === 'todo') b.checked = !!(extra && extra.checked);
    if (type === 'column') { b.columns = [{ blocks: [newBlock('text')] }, { blocks: [newBlock('text')] }]; delete b.content; }
    return b;
  }
  function normBlock(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const type = ['text', 'heading', 'todo', 'quote', 'tag', 'bullet', 'number', 'image', 'column'].includes(raw.type) ? raw.type : 'text';
    if (type === 'column') {
      const cols = (Array.isArray(raw.columns) ? raw.columns : []).slice(0, 2).map(c => ({
        blocks: ((c && Array.isArray(c.blocks)) ? c.blocks : []).map(normBlock).filter(Boolean)
      }));
      while (cols.length < 2) cols.push({ blocks: [newBlock('text')] });
      cols.forEach(c => { if (!c.blocks.length) c.blocks.push(newBlock('text')); });
      return { id: raw.id || UID(), type: 'column', columns: cols };
    }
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
  function escAttr(s) { return escText(s).replace(/'/g, '&#39;'); }
  function handleEl() {
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'nb-handle';
    handle.dataset.nbHandle = '1';
    handle.title = '拖拽排序 / 更多（拖到相邻块左右两侧可并排）';
    handle.textContent = '⋮⋮';
    return handle;
  }
  function buildBlock(b) {
    const d = document.createElement('div');
    d.className = 'nb-block';
    d.dataset.id = b.id;
    d.dataset.type = b.type;
    if (b.type === 'heading') d.dataset.level = String(b.level || 1);
    d.appendChild(handleEl());

    /* 图片块：只存 URL，渲染圆角缩略图，点击放大 */
    if (b.type === 'image') {
      const fig = document.createElement('figure');
      fig.className = 'nb-img';
      fig.dataset.nbImg = '1';
      if (b.content) {
        d.dataset.src = b.content;
        fig.innerHTML = '<img src="' + escAttr(b.content) + '" alt="复盘图片" loading="lazy">';
      } else {
        fig.innerHTML = '<div class="nb-img-ph">上传中…</div>';
      }
      d.appendChild(fig);
      return d;
    }

    /* 双栏容器：内部再放块 */
    if (b.type === 'column') {
      const cells = document.createElement('div');
      cells.className = 'nb-col-cells';
      const cols = Array.isArray(b.columns) && b.columns.length ? b.columns : [{ blocks: [] }, { blocks: [] }];
      cols.forEach((col, i) => {
        const cell = document.createElement('div');
        cell.className = 'nb-col-cell';
        cell.dataset.nbCell = String(i);
        (col.blocks || []).forEach(cb => cell.appendChild(buildBlock(cb)));
        if (!cell.children.length) cell.appendChild(buildBlock(newBlock('text')));
        cells.appendChild(cell);
      });
      d.appendChild(cells);
      return d;
    }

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
    /* 拖成双栏时的竖向指示线 */
    const dropX = document.createElement('div');
    dropX.className = 'nb-drop nb-drop-v';
    document.body.appendChild(dropX);

    let menuState = null;   // { mode:'slash'|'block', block, query, active, options }

    function changed() {
      updateNumbers();
      dirtyCb(getModel());
    }
    /* 递归读取：支持 column 内部再放块 */
    function readBlocks(container) {
      return [...container.children].filter(el => el.classList.contains('nb-block')).map(readBlock).filter(Boolean);
    }
    function readBlock(el) {
      const id = el.dataset.id;
      const type = el.dataset.type;
      if (type === 'column') {
        const cells = [...el.querySelectorAll(':scope > .nb-col-cells > .nb-col-cell')];
        return { id, type: 'column', columns: cells.map(cell => ({ blocks: readBlocks(cell) })) };
      }
      if (type === 'image') {
        return { id, type: 'image', content: el.dataset.src || '' };
      }
      if (type === 'tag') {
        return { id, type: 'tag', content: [...el.querySelectorAll('.nb-tag-chip')].map(c => c.querySelector('.nb-tag-txt').textContent).join(',') };
      }
      const body = el.querySelector(':scope > [data-nb-body]');
      const b = { id, type, content: sanitize(body ? body.innerHTML : '').replace(/^<br\s*\/?>$/i, '') };
      if (type === 'heading') b.level = Number(el.dataset.level) || 1;
      if (type === 'todo') b.checked = !!el.querySelector(':scope > .nb-check.on');
      if (b.content === '<br>') b.content = '';
      return b;
    }
    function getModel() {
      return { id: model.id, title: (titleEl.textContent || '').trim(), blocks: readBlocks(blocksBox) };
    }
    function syncModel() { model = getModel(); }

    function render() {
      blocksBox.innerHTML = '';
      model.blocks.forEach(b => blocksBox.appendChild(buildBlock(b)));
      if (!blocksBox.children.length) blocksBox.appendChild(buildBlock(newBlock('text')));
      updateNumbers();
      updateTitleEmpty();
    }

    /* 递归刷新：有序列表编号、空块占位、待办完成态 */
    function updateNumbers() {
      refreshContainer(blocksBox);
    }
    function refreshContainer(container) {
      let n = 0;
      [...container.children].forEach(el => {
        if (!el.classList || !el.classList.contains('nb-block')) return;
        const type = el.dataset.type;
        if (type === 'number') { n += 1; el.dataset.num = String(n); }
        else n = 0;
        if (type === 'column') {
          [...el.querySelectorAll(':scope > .nb-col-cells > .nb-col-cell')].forEach(refreshContainer);
          return;
        }
        const body = el.querySelector(':scope > [data-nb-body]');
        if (!body) return;
        const empty = !(body.textContent || '').replace(/\u200b/g, '').trim();
        body.classList.toggle('is-empty', empty);
        if (empty) body.dataset.ph = type === 'text' ? '输入内容，或按 / 打开块菜单' : '';
        const check = el.querySelector(':scope > .nb-check');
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
    function bodyOf(el) { return el ? el.querySelector(':scope > [data-nb-body]') : null; }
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

    /* ---------- 图片：粘贴 / 拖拽 / 选择文件 ---------- */
    const uploadImage = options.uploadImage || null;
    const failImage = err => {
      if (options.onError) options.onError(err);
      else console.warn('图片插入失败', err);
    };
    function filesFrom(dt) {
      const out = [];
      if (!dt) return out;
      const take = f => { if (f && (/^image\//i.test(f.type) || IMAGE_TYPES.includes(f.type))) out.push(f); };
      if (dt.files && dt.files.length) [...dt.files].forEach(take);
      if (!out.length && dt.items && dt.items.length) {
        [...dt.items].forEach(it => { if (it.kind === 'file') take(it.getAsFile()); });
      }
      return out;
    }
    /* 依次插入图片块：先占位，上传成功后换成 URL */
    async function insertImages(files, anchorEl) {
      if (!files.length) return;
      if (!uploadImage) return failImage(new Error('当前不支持上传图片'));
      let anchor = anchorEl && anchorEl.isConnected ? anchorEl : null;
      for (const file of files) {
        const el = buildBlock({ id: UID(), type: 'image', content: '' });
        el.classList.add('is-loading');
        if (anchor) anchor.after(el); else blocksBox.appendChild(el);
        anchor = el;
        try {
          const url = await uploadImage(file);
          if (!url) throw new Error('上传失败');
          el.dataset.src = url;
          el.classList.remove('is-loading');
          const fig = el.querySelector('.nb-img');
          if (fig) fig.innerHTML = '<img src="' + escAttr(url) + '" alt="复盘图片" loading="lazy">';
        } catch (err) {
          el.remove();
          failImage(err);
        }
        updateNumbers();
        syncModel();
        dirtyCb(getModel());
      }
    }
    /* 斜杠菜单选「图片」：弹系统文件选择，选完替换该块 */
    function pickImage(blockEl) {
      if (!uploadImage) return failImage(new Error('当前不支持上传图片'));
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'image/*';
      input.multiple = true;
      input.style.display = 'none';
      document.body.appendChild(input);
      input.onchange = async () => {
        const files = input.files ? [...input.files] : [];
        input.remove();
        if (!files.length) return;
        const placeholder = document.createElement('div');
        placeholder.className = 'nb-block is-loading';
        placeholder.dataset.id = UID();
        placeholder.dataset.type = 'image';
        placeholder.innerHTML = '<figure class="nb-img"><div class="nb-img-ph">上传中…</div></figure>';
        blockEl.replaceWith(placeholder);
        const first = await uploadImage(files[0]).catch(err => { failImage(err); return null; });
        placeholder.remove();
        if (!first) return;
        const imgEl = buildBlock({ id: placeholder.dataset.id, type: 'image', content: first });
        placeholder.after(imgEl);
        for (let i = 1; i < files.length; i++) await insertImages([files[i]], imgEl);
        updateNumbers();
        syncModel();
        dirtyCb(getModel());
      };
      input.click();
    }

    /* ---------- 双栏容器 ---------- */
    function makeColumnEl() {
      const col = document.createElement('div');
      col.className = 'nb-block';
      col.dataset.type = 'column';
      col.dataset.id = UID();
      col.appendChild(handleEl());
      const cells = document.createElement('div');
      cells.className = 'nb-col-cells';
      [0, 1].forEach(i => {
        const cell = document.createElement('div');
        cell.className = 'nb-col-cell';
        cell.dataset.nbCell = String(i);
        cells.appendChild(cell);
      });
      col.appendChild(cells);
      return col;
    }
    /* 把 blockEl 变成双栏：原块进左栏，右栏给一个空正文 */
    function wrapInColumn(blockEl) {
      if (blockEl.dataset.type === 'column') return blockEl;
      const col = makeColumnEl();
      blockEl.replaceWith(col);
      const cells = [...col.querySelectorAll(':scope > .nb-col-cells > .nb-col-cell')];
      cells[0].appendChild(blockEl);
      const right = buildBlock(newBlock('text'));
      cells[1].appendChild(right);
      updateNumbers();
      syncModel();
      dirtyCb(getModel());
      focusBlock(right, false);
      return col;
    }
    /* 两个块并排：side=left 表示 dragged 在左侧 */
    function pairBlocks(target, dragged, side) {
      if (!target || !dragged || target === dragged) return;
      if (target.dataset.type === 'column' || dragged.dataset.type === 'column') return;
      if (target.contains(dragged) || dragged.contains(target)) return;
      const col = makeColumnEl();
      target.replaceWith(col);
      const cells = [...col.querySelectorAll(':scope > .nb-col-cells > .nb-col-cell')];
      const left = side === 'left' ? dragged : target;
      const right = side === 'left' ? target : dragged;
      cells[0].appendChild(left);
      cells[1].appendChild(right);
      updateNumbers();
      syncModel();
      dirtyCb(getModel());
    }

    /* ---------- 图片放大预览 ---------- */
    const lightbox = document.createElement('div');
    lightbox.className = 'nb-lightbox';
    lightbox.innerHTML = '<button type="button" class="nb-lb-close" title="关闭">×</button><img alt="预览">';
    document.body.appendChild(lightbox);
    function openLightbox(src) {
      const img = lightbox.querySelector('img');
      img.src = src;
      lightbox.classList.add('show');
    }
    function closeLightbox() { lightbox.classList.remove('show'); }
    lightbox.addEventListener('click', e => {
      if (e.target === lightbox || e.target.closest('.nb-lb-close') || e.target.tagName === 'IMG') closeLightbox();
    });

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

    /* 菜单选中的类型（含图片、双栏这类「动作型」类型） */
    function applyMenuKey(blockEl, key) {
      if (!blockEl) return;
      const body = bodyOf(blockEl);
      if (body && (body.textContent || '').trim().charAt(0) === '/') body.innerHTML = '<br>';
      if (key === 'col2') { wrapInColumn(blockEl); return; }
      if (key === 'image') { pickImage(blockEl); return; }
      applyTypeKey(blockEl, key);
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
      /* 图片块转成其它类型：拆掉图，换回可编辑正文 */
      const wasImage = cur === 'image';
      if (wasImage) {
        const fig = target.querySelector(':scope > .nb-img');
        if (fig) fig.remove();
        delete target.dataset.src;
        const body = document.createElement('div');
        body.className = 'nb-body';
        body.contentEditable = 'true';
        body.spellcheck = false;
        body.dataset.nbBody = '1';
        body.innerHTML = '<br>';
        target.appendChild(body);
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
      const dt = e.clipboardData || window.clipboardData;
      if (!dt) return;
      /* 剪贴板里有图片：上传后插入图片块（优先级高于文本） */
      const files = filesFrom(dt);
      if (files.length) {
        e.preventDefault();
        const body = e.target.closest && e.target.closest('[data-nb-body]');
        const anchor = body ? body.closest('.nb-block') : null;
        insertImages(files, anchor);
        return;
      }
      const body = e.target.closest && e.target.closest('[data-nb-body]');
      if (!body) return;
      e.preventDefault();
      const text = dt.getData('text/plain');
      document.execCommand('insertText', false, text.replace(/\r/g, ''));
    });

    /* 拖拽图片文件进编辑区 */
    const setDragHint = on => host.classList.toggle('is-dropzone', !!on);
    host.addEventListener('dragover', e => {
      if (!filesFrom(e.dataTransfer).length) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setDragHint(true);
    });
    host.addEventListener('dragleave', () => setDragHint(false));
    host.addEventListener('drop', e => {
      const files = filesFrom(e.dataTransfer);
      if (!files.length) return;
      e.preventDefault();
      setDragHint(false);
      const body = e.target.closest && e.target.closest('[data-nb-body]');
      const anchor = body ? body.closest('.nb-block') : null;
      insertImages(files, anchor);
    });

    /* 图片点击放大 */
    blocksBox.addEventListener('click', e => {
      const fig = e.target.closest('[data-nb-img]');
      if (!fig) return;
      const img = fig.querySelector('img');
      const src = img && (img.currentSrc || img.src);
      if (src) openLightbox(src);
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && lightbox.classList.contains('show')) closeLightbox();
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
          if (pick) {
            const target = menuState.block || blockEl;
            closeMenu();
            applyMenuKey(target, pick.key);
            if (!target.isConnected) return;
            focusBlock(target, true);
          }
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
          const prevBody = bodyOf(prev);
          if (prevBody) {
            const html = body.innerHTML.replace(/^<br\s*\/?>$/i, '');
            prevBody.innerHTML = (prevBody.innerHTML || '').replace(/<br\s*\/?>$/i, '') + html;
            blockEl.remove();
          }
        }
        const container = prev.parentElement || blocksBox;
        if (!container.children.length) container.appendChild(buildBlock(newBlock('text')));
        focusBlock(bodyOf(prev) ? prev : container.children[0], true);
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
      const container = blockEl.parentElement;
      const startX = e.clientX;
      const startY = e.clientY;
      dragState = { blockEl, container, startX, startY, moved: false, target: null, col: null, side: '' };
      const move = ev => {
        if (!dragState) return;
        if (!dragState.moved && Math.abs(ev.clientY - startY) < 4 && Math.abs(ev.clientX - startX) < 4) return;
        dragState.moved = true;
        blockEl.classList.add('dragging');
        /* 先看是否拖到某个块的左/右三分之一：落成双栏 */
        const over = document.elementFromPoint(ev.clientX, ev.clientY);
        let colTarget = over && over.closest ? over.closest('.nb-block') : null;
        if (colTarget && (colTarget === blockEl || colTarget.contains(blockEl) || blockEl.contains(colTarget))) colTarget = null;
        if (colTarget && colTarget.dataset.type === 'column') colTarget = null;
        if (colTarget) {
          const r = colTarget.getBoundingClientRect();
          const rel = (ev.clientX - r.left) / Math.max(1, r.width);
          if (rel < 0.35 || rel > 0.65) {
            dragState.col = colTarget;
            dragState.side = rel < 0.35 ? 'left' : 'right';
            dragState.target = null;
            dropX.style.top = r.top + 'px';
            dropX.style.left = (rel < 0.35 ? r.left - 2 : r.right - 2) + 'px';
            dropX.style.height = r.height + 'px';
            dropX.classList.add('show');
            drop.classList.remove('show');
            return;
          }
        }
        dragState.col = null;
        dragState.side = '';
        dropX.classList.remove('show');
        const kids = [...container.children].filter(k => k.classList.contains('nb-block'));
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
      };
      const up = () => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        drop.classList.remove('show');
        dropX.classList.remove('show');
        const st = dragState;
        dragState = null;
        if (!st) return;
        st.blockEl.classList.remove('dragging');
        if (!st.moved) return;
        if (st.col && st.side) { pairBlocks(st.col, st.blockEl, st.side); return; }
        if (st.target == null) return;
        const kids = [...container.children].filter(k => k.classList.contains('nb-block'));
        const from = kids.indexOf(st.blockEl);
        if (from < 0) return;
        const arr = kids.slice();
        arr.splice(from, 1);
        let to = st.target > from ? st.target - 1 : st.target;
        to = Math.max(0, Math.min(arr.length, to));
        arr.splice(to, 0, st.blockEl);
        arr.forEach(k => container.appendChild(k));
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
        const key = t.dataset.nbType;
        closeMenu();
        applyMenuKey(blockEl, key);
        if (!blockEl.isConnected) return;
        focusBlock(blockEl, true);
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
          const container = blockEl.parentElement || blocksBox;
          const prev = blockEl.previousElementSibling;
          blockEl.remove();
          if (!container.children.length) container.appendChild(buildBlock(newBlock('text')));
          updateNumbers();
          syncModel();
          dirtyCb(getModel());
          if (prev) focusBlock(prev, true);
        } else if (kind === 'up' || kind === 'down') {
          const container = blockEl.parentElement || blocksBox;
          const sib = kind === 'up' ? blockEl.previousElementSibling : blockEl.nextElementSibling;
          if (sib) {
            if (kind === 'up') container.insertBefore(blockEl, sib);
            else container.insertBefore(sib, blockEl);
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
          const last = [...blocksBox.querySelectorAll('[data-nb-body]')].pop();
          body = last || null;
          if (!body) {
            const el = buildBlock(newBlock('text'));
            blocksBox.appendChild(el);
            body = bodyOf(el);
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
        const last = [...blocksBox.querySelectorAll('[data-nb-body]')].pop();
        if (last) placeCaret(last, true);
      },
      /* 供外部（如粘贴首屏）插入图片文件 */
      insertImages(files) { return insertImages(files, null); },
      destroy() {
        document.removeEventListener('selectionchange', selHandler);
        document.removeEventListener('click', docClick);
        float.remove();
        menu.remove();
        drop.remove();
        dropX.remove();
        lightbox.remove();
      }
    };
  }

  return { parse, emptyModel, fromHTML, mount };
})();
window.ReviewBlocks = ReviewBlocks;
