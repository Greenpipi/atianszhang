/* ============ 数据层：Supabase / 本地双模式 ============ */
const Store = {
  mode: 'local',          // 'local' | 'supabase'
  sb: null,
  user: null,             // { id, email }
  cfg: { url: '', key: '' },
  _realtimeOn: false,
  _noCols: new Set(),       // 已知缺失的「表.列」（PGRST204），后续不再发送
  billsMissing: false,      // 云端尚未创建 bills 表（true 时账单页提示补建表，但不影响账册）
  _onDataChange: null,
  _onAuthChange: null,

  /* ---------- 初始化 ---------- */
  init() {
    try {
      const c = JSON.parse(localStorage.getItem('fin_cfg') || 'null');
      if (c && c.url && c.key) this.cfg = c;
    } catch (e) { /* ignore */ }
    if (!this.cfg.url) { this.cfg = { ...DEFAULT_CFG }; }
    this._initClient();
  },

  _initClient() {
    this.mode = 'local';
    this.sb = null;
    this.billsMissing = false;
    if (this.cfg.url && this.cfg.key && window.supabase && window.supabase.createClient) {
      try {
        this.sb = window.supabase.createClient(this.cfg.url, this.cfg.key, {
          auth: { persistSession: true, autoRefreshToken: true }
        });
        this.mode = 'supabase';
      } catch (e) {
        console.warn('Supabase 初始化失败，回退本地模式', e);
      }
    }
    return this.mode;
  },

  saveCfg(cfg) {
    this.cfg = { url: (cfg.url || '').trim(), key: (cfg.key || '').trim() };
    localStorage.setItem('fin_cfg', JSON.stringify(this.cfg));
    return this._initClient();
  },

  clearCfg() {
    localStorage.removeItem('fin_cfg');
    this.cfg = { url: '', key: '' };
    return this._initClient();
  },

  setHandlers(onDataChange, onAuthChange) {
    this._onDataChange = onDataChange;
    this._onAuthChange = onAuthChange;
  },

  _emitData() { if (this._onDataChange) this._onDataChange(); },
  _emitAuth() { if (this._onAuthChange) this._onAuthChange(); },
  /* 自己刚写过库：记一个时间戳，realtime 回声在窗口内直接丢弃，
     避免「保存 → 自己收到变更 → 又全量重载」的自读回环 */
  _noteWrite() { this._lastWriteAt = Date.now(); },

  /* ---------- 认证 ---------- */
  /* 上次成功登录的邮箱：用于下一次打开页面时「暖启动」——不等网络、先用本地快照出内容 */
  _noteUser(email) {
    try { if (email) localStorage.setItem('fin_last_user', email); } catch (e) { /* ignore */ }
  },
  _forgetUser() {
    try { localStorage.removeItem('fin_last_user'); } catch (e) { /* ignore */ }
  },
  async restoreSession() {
    if (this.mode === 'supabase') {
      const { data, error } = await this.sb.auth.getSession();
      if (error) throw error;
      if (data.session && data.session.user) {
        this.user = { id: data.session.user.id, email: data.session.user.email };
        this._noteUser(this.user.email);
        this._watchAuth();
        this._subscribeRealtime();
        return this.user;
      }
      this.user = null;   // 会话已失效：清掉可能残留的暖启动临时身份
      this._watchAuth();
      return null;
    }
    const email = localStorage.getItem('fin_local_user');
    if (email) { this.user = { id: 'local-' + email, email }; this._noteUser(email); return this.user; }
    return null;
  },

  _watchAuth() {
    if (this._authWatching) return;
    this._authWatching = true;
    this.sb.auth.onAuthStateChange((event, session) => {
      const u = session && session.user;
      this.user = u ? { id: u.id, email: u.email } : null;
      this._emitAuth();
      if (u) this._subscribeRealtime();
    });
  },

  async signIn(email, password) {
    if (this.mode === 'supabase') {
      const { data, error } = await this.sb.auth.signInWithPassword({ email, password });
      if (error) throw new Error(this._authErr(error));
      this.user = { id: data.user.id, email: data.user.email };
      this._noteUser(this.user.email);
      return this.user;
    }
    localStorage.setItem('fin_local_user', email);
    this.user = { id: 'local-' + email, email };
    this._noteUser(email);
    return this.user;
  },

  async signUp(email, password) {
    if (this.mode === 'supabase') {
      const { data, error } = await this.sb.auth.signUp({ email, password });
      if (error) throw new Error(this._authErr(error));
      if (data.session) {
        this.user = { id: data.user.id, email: data.user.email };
        this._noteUser(this.user.email);
        return { needConfirm: false };
      }
      return { needConfirm: true };
    }
    localStorage.setItem('fin_local_user', email);
    this.user = { id: 'local-' + email, email };
    this._noteUser(email);
    return { needConfirm: false };
  },

  _authErr(e) {
    const m = (e && e.message) || '操作失败';
    if (/Invalid login/i.test(m)) return '邮箱或密码错误';
    if (/already registered/i.test(m)) return '该邮箱已注册，请直接登录';
    if (/Password should be/i.test(m)) return '密码至少 6 位';
    if (/Email not confirmed/i.test(m)) return '邮箱尚未验证，请先到邮箱完成确认（或在 Supabase 关闭邮箱确认）';
    return m;
  },

  async signOut() {
    if (this.mode === 'supabase') { await this.sb.auth.signOut(); }
    localStorage.removeItem('fin_local_user');
    this._forgetUser();
    this.user = null;
    this._emitAuth();
  },

  /* ---------- 本地模式存储 ---------- */
  _localKey() { return 'fin_db_' + (this.user ? this.user.email : 'anon'); },
  _localRead() {
    try { return JSON.parse(localStorage.getItem(this._localKey()) || 'null'); }
    catch (e) { return null; }
  },
  _localWrite(db) { localStorage.setItem(this._localKey(), JSON.stringify(db)); },

  /* ---------- 云端表缺失自动降级 ---------- */
  _isTableErr(e) {
    const m = (e && e.message) || String(e || '');
    // 只认「表不存在」；列缺失（PGRST204）走 _isColErr 自动剥离重试，不当成表缺失回退本地
    return /Could not find the table/i.test(m)
      || /PGRST205/i.test(m)
      || (/relation/i.test(m) && /does not exist/i.test(m));
  },
  /* 列缺失（PGRST204：Could not find the 'x' column of 't' in the schema cache）：
     记下该列后续不再发送，剥离后重试——表结构升级前功能不中断、不掉本地 */
  _isColErr(e) {
    const m = (e && e.message) || String(e || '');
    return /PGRST204/.test(m) || /Could not find the '.*' column/i.test(m);
  },
  _colName(e) {
    const mm = ((e && e.message) || '').match(/Could not find the '([^']+)' column/);
    return mm ? mm[1] : null;
  },
  _stripNoCols(table, obj) {
    const p = { ...obj };
    this._noCols.forEach(key => {
      if (key.indexOf(table + '.') === 0) delete p[key.slice(table.length + 1)];
    });
    return p;
  },
  missingCol(table, col) { return this._noCols.has(table + '.' + col); },
  _fallbackToLocal() {
    if (this.mode !== 'supabase') return;
    this.mode = 'local';
    this._realtimeOn = false;
    if (this.onCloudMissing) this.onCloudMissing();
  },

  /* ---------- 通用 CRUD（按用户隔离） ---------- */
  /* list：分页拉全。PostgREST 有单次返回行数上限（Supabase 项目默认 1000），
     一次 select('*') 只会拿到前 N 行——云端 2701 条时永远只显示最早的 1000 条，
     且导入去重比对也看不到全部，导致重复导入。按 500/页拉全。
     提速：先取首页并带回 count，其余页一次性并发发出（原来串行 6 个来回 → 现在 2 个）。 */
  async _listPaged(table, cols) {
    const PAGE = 500;
    const sel = cols || '*';
    const page = from => this.sb.from(table).select(sel, { count: 'exact' })
      .order('created_at', { ascending: true }).range(from, from + PAGE - 1);

    const first = await page(0);
    if (first.error) throw first.error;
    const rows = (first.data || []).slice();
    const total = typeof first.count === 'number' ? first.count : null;

    // 服务端没回 count（代理/旧版本）：退回顺序翻页，保证一条不漏
    if (total === null) {
      if (rows.length < PAGE) return rows;
      let from = rows.length;
      for (;;) {
        const r = await page(from);
        if (r.error) throw r.error;
        const batch = r.data || [];
        for (const x of batch) rows.push(x);
        if (batch.length < PAGE) break;
        from += PAGE;
      }
      return rows;
    }
    if (total <= rows.length) return rows;

    const rest = [];
    for (let from = rows.length; from < total; from += PAGE) rest.push(page(from));
    for (const r of await Promise.all(rest)) {
      if (r.error) throw r.error;
      for (const x of (r.data || [])) rows.push(x);
    }
    return rows;
  },

  /* records 的轻量列集：不含 images / image（base64 dataURL，单张 60–120KB）。
     列表、统计、预算、好物卡片全部用不到原图，图片改为进入页面时按需单条拉取。
     首屏因此不再下载全部图片，本地快照也不会撑爆 localStorage 配额。 */
  RECORD_COLS: 'id,ledger_id,category,sub,amount,note,remark,favorite,tags,rental,'
    + 'purchase_platform,attribute,rating,date,kind,status,status_since,list_id,list_title,created_at',

  /* 核心列兜底：云端 schema 缺 optional 列时只退到这一组，绝不再 select('*')。
     select('*') 会把 records.images 的 base64 图片全部拉下来（每条几十上百 KB），
     数据一多就是几十 MB，首页会长时间空白。 */
  RECORD_COLS_CORE: 'id,ledger_id,category,sub,amount,note,favorite,date,kind,created_at',

  /* 按已知缺失列过滤后的 records 查询列集 */
  _recordCols() {
    const base = this._recordColsOk === false ? this.RECORD_COLS_CORE : this.RECORD_COLS;
    return base.split(',').filter(c => !this._noCols.has('records.' + c));
  },

  /* 按 id 批量取图片（records.images，缺列时回退老的单图 image） */
  async fetchImages(ids) {
    const out = {};
    const list = (ids || []).filter(Boolean);
    if (!list.length) return out;
    if (this.mode !== 'supabase') {
      const db = this._localRead();
      for (const r of ((db && db.records) || [])) {
        if (list.indexOf(r.id) < 0) continue;
        out[r.id] = Array.isArray(r.images) ? r.images : (r.image ? [r.image] : []);
      }
      return out;
    }
    const take = arr => {
      for (const r of (arr || [])) {
        out[r.id] = Array.isArray(r.images) ? r.images.filter(Boolean) : (r.image ? [r.image] : []);
      }
    };
    for (let i = 0; i < list.length; i += 40) {
      const chunk = list.slice(i, i + 40);
      try {
        const { data, error } = await this.sb.from('records').select('id,images,image').in('id', chunk);
        if (error) {
          // images 列缺失：退回只取老的单图列
          if (this._isColErr(error)) {
            const r2 = await this.sb.from('records').select('id,image').in('id', chunk);
            if (!r2.error) take(r2.data);
          }
          continue;
        }
        take(data);
      } catch (e) { /* 图片取不到不影响主体数据 */ }
    }
    return out;
  },

  async list(table) {
    if (this.mode === 'supabase') {
      try {
        // 逐列降级：云端还没加新列（如 list_id）时只剥掉这一列重试，其余列照常返回，
        // 不会因为一个可选列缺失就退回核心列集、把备注/标签/评分等一起丢掉。
        const cols = table === 'records' ? this._recordCols().join(',') : null;
        try {
          return await this._listPaged(table, cols);
        } catch (e2) {
          // 只有「列缺失」才降级；网络/超时错误直接抛出，避免用更重的查询再打一次
          if (!cols || this._isTableErr(e2) || !this._isColErr(e2)) throw e2;
          const col = this._colName(e2);
          if (col) {
            this._noCols.add(table + '.' + col);
            console.warn('records 缺少列 ' + col + '，已自动跳过', e2);
            return await this.list(table);
          }
          this._recordColsOk = false;
          console.warn('records 轻量列集不可用，改用核心列集', e2);
          return await this._listPaged(table, this.RECORD_COLS_CORE);
        }
      } catch (e) {
        if (this._isTableErr(e)) this._fallbackToLocal();
        else throw new Error(this._dbErr(e));
      }
    }
    const db = this._localRead();
    return db ? (db[table] || []) : [];
  },

  /* 待办账单专用：表缺失时不回退本地（避免把整个 App 切成离线模式），
     返回空数组并置 billsMissing，由「待办账单」页提示补建表。 */
  async listBills() {
    if (this.mode === 'supabase' && this.user) {
      try {
        const rows = await this._listPaged('bills');
        this.billsMissing = false;
        return rows;
      } catch (e) {
        if (this._isTableErr(e)) { this.billsMissing = true; return []; }
        throw new Error(this._dbErr(e));
      }
    }
    const db = this._localRead();
    return db ? (db.bills || []) : [];
  },

  /* 账户盘点：每个账户一行，balances 是「期间 → 金额」的 JSON，meta 是「期间 → 备注/盘点日期」。
     云端表缺失时不回退本地，而是把数据暂存 localStorage，等建好表后自动迁移。 */
  accountsMissing: false,
  _accountLocalKey() { return 'fin_acct_' + (this.user ? this.user.email : 'anon'); },
  _accountsLocalRead() {
    try { return JSON.parse(localStorage.getItem(this._accountLocalKey()) || '[]'); }
    catch (e) { return []; }
  },
  _accountsLocalWrite(rows) {
    try { localStorage.setItem(this._accountLocalKey(), JSON.stringify(rows || [])); } catch (e) { /* 配额忽略 */ }
  },
  _visibleAccounts(rows) { return (rows || []).filter(r => r.type !== '__review__'); },
  async listAccounts() {
    if (this.mode === 'supabase' && this.user) {
      try {
        const rows = this._visibleAccounts(await this._listPaged('account_snapshots'));
        // 云端还没补 meta 列时，列表行不会带该字段；记下来让页面提示补列
        if (rows.length && rows.every(r => !('meta' in r))) this._noCols.add('account_snapshots.meta');
        this.accountsMissing = false;
        const local = this._visibleAccounts(this._accountsLocalRead());
        if (local.length) {
          // 建表前暂存在本机的数据：建好表后补传云端，避免用户重录
          let migrated = true;
          for (const r of local) {
            const { id, created_at, user_id, ...rest } = r;
            try {
              await this.sb.from('account_snapshots').insert({ ...rest, user_id: this.user.id });
            } catch (e) { migrated = false; break; }
          }
          if (migrated) this._accountsLocalWrite([]);
          this._noteWrite();
          return this._visibleAccounts(await this._listPaged('account_snapshots'));
        }
        return rows;
      } catch (e) {
        if (this._isTableErr(e)) { this.accountsMissing = true; return this._visibleAccounts(this._accountsLocalRead()); }
        throw new Error(this._dbErr(e));
      }
    }
    this.accountsMissing = false;
    return this._visibleAccounts(this._accountsLocalRead());
  },
  async saveAccount(row) {
    const clean = {
      name: row.name || '',
      type: row.type || '储蓄卡',
      balances: row.balances || {},
      sort: Number(row.sort) || 0,
      meta: row.meta || {}
    };
    if (this.mode === 'supabase' && this.user && !this.accountsMissing) {
      const write = async () => {
        if (row.id) {
          const p = this._stripNoCols('account_snapshots', clean);
          const { error } = await this.sb.from('account_snapshots').update(p).eq('id', row.id);
          if (error) throw error;
          this._noteWrite();
          return { ...row, ...clean };
        }
        const payload = this._stripNoCols('account_snapshots', { ...clean, user_id: this.user.id });
        const { data, error } = await this.sb.from('account_snapshots').insert(payload).select().single();
        if (error) throw error;
        this._noteWrite();
        return data;
      };
      try {
        try {
          return await write();
        } catch (e) {
          // 云端尚未补 meta 列时剥掉该列照常保存余额，其余字段不中断
          if (this._isColErr(e)) {
            const col = this._colName(e);
            if (col) { this._noCols.add('account_snapshots.' + col); return await write(); }
          }
          throw e;
        }
      } catch (e) {
        if (!this._isTableErr(e)) throw new Error(this._dbErr(e));
        this.accountsMissing = true;
      }
    }
    const rows = this._accountsLocalRead();
    if (row.id) {
      const i = rows.findIndex(x => x.id === row.id);
      const next = { ...(i >= 0 ? rows[i] : {}), ...clean, id: row.id };
      if (i >= 0) rows[i] = next; else rows.push(next);
      this._accountsLocalWrite(rows);
      return next;
    }
    const created = { ...clean, id: uid(), created_at: new Date().toISOString() };
    rows.push(created);
    this._accountsLocalWrite(rows);
    return created;
  },
  async removeAccount(id) {
    if (this.mode === 'supabase' && this.user && !this.accountsMissing) {
      try {
        const { error } = await this.sb.from('account_snapshots').delete().eq('id', id);
        if (error) throw error;
        this._noteWrite();
        return;
      } catch (e) {
        if (!this._isTableErr(e)) throw new Error(this._dbErr(e));
        this.accountsMissing = true;
      }
    }
    this._accountsLocalWrite(this._accountsLocalRead().filter(x => x.id !== id));
  },

  /* ---------- 统计复盘白板 ----------
     stats_reviews 暂不可见时，自动改存到 account_snapshots 的隐藏行（type=__review__），
     不再阻塞使用；stats_reviews 可用后优先读新表，并合并隐藏行里的旧复盘。 */
  reviewsMissing: false,
  reviewsFallback: false,
  _reviewLocalKey() { return 'fin_reviews_' + (this.user ? this.user.email : 'anon'); },
  _reviewsLocalRead() {
    try { return JSON.parse(localStorage.getItem(this._reviewLocalKey()) || '[]'); }
    catch (e) { return []; }
  },
  _reviewsLocalWrite(rows) {
    try { localStorage.setItem(this._reviewLocalKey(), JSON.stringify(rows || [])); } catch (e) { /* 配额忽略 */ }
  },
  _reviewKey(r) { return (r.period_type || 'month') + '::' + (r.period || ''); },
  _reviewFromAccountRow(row) {
    const meta = row.meta || {};
    let period_type = meta.period_type, period = meta.period;
    if (!period_type || !period) {
      const parts = String(row.name || '').split(':');
      if (parts[0] === '__review__') { period_type = period_type || parts[1]; period = period || parts[2]; }
    }
    return {
      id: row.id,
      period_type: period_type || 'month',
      period: period || '',
      content: meta.content || '',
      highlights: meta.highlights || {},
      updated_at: meta.updated_at || row.created_at
    };
  },
  async _listReviewFallback() {
    const { data, error } = await this.sb.from('account_snapshots').select('*').eq('type', '__review__');
    if (error) throw error;
    return (data || []).map(r => this._reviewFromAccountRow(r));
  },
  async _saveReviewFallback(clean) {
    const name = '__review__:' + clean.period_type + ':' + clean.period;
    const meta = {
      period_type: clean.period_type, period: clean.period, content: clean.content,
      highlights: clean.highlights, updated_at: clean.updated_at
    };
    const { data: exist, error: selErr } = await this.sb.from('account_snapshots').select('id')
      .eq('type', '__review__').eq('name', name).limit(1);
    if (selErr) throw selErr;
    if (exist && exist.length) {
      const { data, error } = await this.sb.from('account_snapshots').update({ meta }).eq('id', exist[0].id).select().single();
      if (error) throw error;
      return this._reviewFromAccountRow(data);
    }
    const { data, error } = await this.sb.from('account_snapshots').insert({
      user_id: this.user.id, name, type: '__review__', balances: {}, sort: 9999, meta
    }).select().single();
    if (error) throw error;
    return this._reviewFromAccountRow(data);
  },
  async listReviews() {
    if (this.mode === 'supabase' && this.user) {
      let primary = null, fallback = [], fallbackOk = false;
      try {
        primary = await this._listPaged('stats_reviews');
        this.reviewsFallback = false;
      } catch (e) {
        if (!this._isTableErr(e)) throw new Error(this._dbErr(e));
      }
      try { fallback = await this._listReviewFallback(); fallbackOk = true; }
      catch (e) { fallbackOk = false; }

      if (primary) {
        this.reviewsMissing = false;
        const byKey = new Map(primary.map(r => [this._reviewKey(r), r]));
        // 合并隐藏行里的旧复盘，避免换存储后数据像丢了
        if (fallbackOk) for (const r of fallback) {
          if (!byKey.has(this._reviewKey(r))) byKey.set(this._reviewKey(r), r);
        }
        const local = this._reviewsLocalRead();
        let migrated = true;
        for (const r of local) {
          try {
            const { id, user_id, ...rest } = r;
            const { data: exist } = await this.sb.from('stats_reviews').select('id')
              .eq('period_type', rest.period_type).eq('period', rest.period).maybeSingle();
            if (exist) await this.sb.from('stats_reviews').update(rest).eq('id', exist.id);
            else await this.sb.from('stats_reviews').insert({ ...rest, user_id: this.user.id });
            byKey.set(this._reviewKey(r), r);
          } catch (e) { migrated = false; }
        }
        if (local.length && migrated) this._reviewsLocalWrite([]);
        if (local.length) this._noteWrite();
        return Array.from(byKey.values());
      }

      if (fallbackOk) {
        this.reviewsFallback = true;
        this.reviewsMissing = false;
        const byKey = new Map(fallback.map(r => [this._reviewKey(r), r]));
        const local = this._reviewsLocalRead();
        let migrated = true;
        for (const r of local) {
          try { await this._saveReviewFallback(r); byKey.set(this._reviewKey(r), r); }
          catch (e) { migrated = false; break; }
        }
        if (local.length && migrated) this._reviewsLocalWrite([]);
        if (local.length) this._noteWrite();
        return Array.from(byKey.values());
      }

      this.reviewsMissing = true;
      return this._reviewsLocalRead();
    }
    this.reviewsMissing = false;
    return this._reviewsLocalRead();
  },
  async saveReview(row) {
    const clean = {
      period_type: row.period_type || 'month',
      period: row.period || '',
      content: row.content || '',
      highlights: row.highlights || {},
      updated_at: new Date().toISOString()
    };
    if (this.mode === 'supabase' && this.user) {
      if (!this.reviewsFallback) {
        try {
          const { data: exist, error: selErr } = await this.sb.from('stats_reviews').select('id')
            .eq('period_type', clean.period_type).eq('period', clean.period).maybeSingle();
          if (selErr) throw selErr;
          if (exist) {
            const { error } = await this.sb.from('stats_reviews').update(clean).eq('id', exist.id);
            if (error) throw error;
            this._noteWrite();
            return { ...clean, id: exist.id };
          }
          const { data, error } = await this.sb.from('stats_reviews')
            .insert({ ...clean, user_id: this.user.id }).select().single();
          if (error) throw error;
          this._noteWrite();
          return data;
        } catch (e) {
          if (!this._isTableErr(e) && !this._isColErr(e)) throw new Error(this._dbErr(e));
          this.reviewsFallback = true;
        }
      }
      try {
        const saved = await this._saveReviewFallback(clean);
        this.reviewsMissing = false;
        this._noteWrite();
        return saved;
      } catch (e) {
        if (!this._isTableErr(e) && !this._isColErr(e)) throw new Error(this._dbErr(e));
        this.reviewsMissing = true;
      }
    }
    const rows = this._reviewsLocalRead();
    const i = rows.findIndex(x => x.period_type === clean.period_type && x.period === clean.period);
    const next = { ...(i >= 0 ? rows[i] : {}), ...clean, id: i >= 0 ? rows[i].id : uid() };
    if (i >= 0) rows[i] = next; else rows.push(next);
    this._reviewsLocalWrite(rows);
    return next;
  },

  /* 复盘图片上传：Supabase Storage bucket「mindset-images」
   * 路径固定为 {userId}/{noteId}/{uuid}.{ext}，返回 public URL（数据库里只存 URL，不存 base64）。
   * 本地模式（无云端）退化为 dataURL，保证演示环境也能插图。 */
  async uploadReviewImage(file, noteId) {
    if (!file) throw new Error('没有可上传的图片');
    const ext = (String(file.name || '').split('.').pop() || 'png').toLowerCase().replace(/[^a-z0-9]/g, '') || 'png';
    if (this.mode === 'supabase' && this.user && this.sb) {
      const path = this.user.id + '/' + (noteId || 'misc') + '/' + uid() + '.' + ext;
      const { error } = await this.sb.storage.from('mindset-images').upload(path, file, {
        contentType: file.type || 'image/' + ext,
        upsert: false,
        cacheControl: '31536000'
      });
      if (error) throw new Error('图片上传失败：' + (error.message || '请确认已创建 mindset-images bucket'));
      const { data } = this.sb.storage.from('mindset-images').getPublicUrl(path);
      if (!data || !data.publicUrl) throw new Error('获取图片地址失败');
      return data.publicUrl;
    }
    /* 本地演示模式：读成 dataURL 直接内嵌（仅本地库，不上云） */
    return await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result || ''));
      r.onerror = () => reject(new Error('图片读取失败'));
      r.readAsDataURL(file);
    });
  },

  /* 批量删除（去重用）：一次删多个 id，100 个一批由调用方控制 */
  async removeMany(table, ids) {
    if (!ids || !ids.length) return 0;
    if (this.mode === 'supabase') {
      const { error } = await this.sb.from(table).delete().in('id', ids);
      if (error) throw new Error(this._dbErr(error));
      this._noteWrite();
      return ids.length;
    }
    const db = this._localRead();
    if (!db || !db[table]) return 0;
    const dead = new Set(ids);
    db[table] = db[table].filter(x => !dead.has(x.id));
    this._localWrite(db);
    return ids.length;
  },

  async insert(table, row) {
    if (this.mode === 'supabase') {
      try {
        const { data, error } = await this.sb.from(table).insert(this._stripNoCols(table, { ...row, user_id: this.user.id })).select().single();
        if (error) {
          if (this._isColErr(error)) {
            const col = this._colName(error);
            if (col) { this._noCols.add(table + '.' + col); return this.insert(table, row); }
          }
          throw error;
        }
        this._noteWrite();
        return data;
      } catch (e) {
        if (this._isTableErr(e)) this._fallbackToLocal();
        else throw new Error(this._dbErr(e));
      }
    }
    const db = this._localRead() || {};
    const r = { ...row, id: row.id || uid(), created_at: new Date().toISOString() };
    db[table] = db[table] || [];
    db[table].push(r);
    this._localWrite(db);
    return r;
  },

  async update(table, id, patch) {
    if (this.mode === 'supabase') {
      try {
        const p = this._stripNoCols(table, patch);
        if (Object.keys(p).length) {
          const { error } = await this.sb.from(table).update(p).eq('id', id);
          if (error) {
            if (this._isColErr(error)) {
              const col = this._colName(error);
              if (col) { this._noCols.add(table + '.' + col); return this.update(table, id, patch); }
            }
            throw error;
          }
          this._noteWrite();
          return true;
        }
        return false; // 字段全部缺失被剥离：未发送任何更新
      } catch (e) {
        if (this._isTableErr(e)) this._fallbackToLocal();
        else throw new Error(this._dbErr(e));
      }
    }
    const db = this._localRead() || {};
    db[table] = (db[table] || []).map(r => r.id === id ? { ...r, ...patch } : r);
    this._localWrite(db);
    return true;
  },

  /* 原子认领某一期：只有 paid_period 仍早于 occurrence 时才写入成功。
     手动「已入账」、前端自动补算、服务端定时任务都走这里，避免同一期重复入账。 */
  async claimBillPeriod(id, occurrence, patch) {
    if (this.mode === 'supabase' && this.user) {
      try {
        const p = this._stripNoCols('bills', patch);
        if (!Object.keys(p).length) return false;
        const { data, error } = await this.sb.from('bills')
          .update(p).eq('id', id).lt('paid_period', occurrence).select();
        if (error) {
          if (this._isColErr(error)) {
            const col = this._colName(error);
            if (col) { this._noCols.add('bills.' + col); return this.claimBillPeriod(id, occurrence, patch); }
          }
          throw error;
        }
        return !!(data && data.length) && (this._noteWrite(), true);
      } catch (e) {
        if (this._isTableErr(e)) this._fallbackToLocal();
        else throw new Error(this._dbErr(e));
      }
    }
    const db = this._localRead();
    if (!db) return true;   // 本地模式没有并发来源，认领直接通过
    const row = (db.bills || []).find(x => x.id === id);
    if (!row) return true;  // 内存里刚建、还没落本地库的账单，同样放行
    if ((row.paid_period || '') >= occurrence) return false;
    Object.assign(row, patch);
    this._localWrite(db);
    return true;
  },

  async remove(table, id) {
    if (this.mode === 'supabase') {
      try {
        const { error } = await this.sb.from(table).delete().eq('id', id);
        if (error) throw error;
        this._noteWrite();
        return;
      } catch (e) {
        if (this._isTableErr(e)) this._fallbackToLocal();
        else throw new Error(this._dbErr(e));
      }
    }
    const db = this._localRead() || {};
    db[table] = (db[table] || []).filter(r => r.id !== id);
    this._localWrite(db);
  },

  /* ---------- 旅行账本（整册 JSON，每用户一行，跨设备同步） ---------- */
  async getTravelState() {
    if (this.mode !== 'supabase' || !this.user) return null;
    this.travelMissing = false;
    try {
      const { data, error } = await this.sb.from('travel_state').select('data, updated_at').maybeSingle();
      if (error) {
        if (this._isTableErr(error)) { this.travelMissing = true; return null; }
        throw error;
      }
      return data || null;
    } catch (e) {
      if (this._isTableErr(e)) { this.travelMissing = true; return null; }
      throw e;
    }
  },

  async saveTravelState(data) {
    if (this.mode !== 'supabase' || !this.user) return false;
    try {
      const { error } = await this.sb.from('travel_state').upsert({
        user_id: this.user.id, data, updated_at: new Date().toISOString()
      }, { onConflict: 'user_id' });
      if (error) throw error;
      this._noteWrite();
      return true;
    } catch (e) {
      if (this._isTableErr(e)) { this.travelMissing = true; return false; }
      console.warn('旅行账本云端同步失败（已保留在本机）', e);
      return false;
    }
  },

  /* ---------- 背景头图配置（云端 banners 表；表未建时回退本地） ---------- */
  async getBanner() {
    if (this.mode === 'supabase' && this.user) {
      try {
        const { data, error } = await this.sb.from('banners').select('img, pos_x, pos_y').single();
        if (!error && data) {
          return {
            img: typeof data.img === 'string' ? data.img : '',
            x: data.pos_x == null ? 50 : Number(data.pos_x),
            y: data.pos_y == null ? 50 : Number(data.pos_y)
          };
        }
        if (error && this._isTableErr(error)) {
          // 表尚未创建：过渡期回退本地配置
          try { return JSON.parse(localStorage.getItem('fin_bg') || 'null'); } catch (e) { return null; }
        }
        if (!error && !data) {
          // 云端无配置但本地有（首次上云）：搬一份上去，避免自定义背景丢失
          try {
            const s = JSON.parse(localStorage.getItem('fin_bg') || 'null');
            if (s && typeof s === 'object') {
              await this.saveBanner(s);
              return { img: typeof s.img === 'string' ? s.img : '', x: Number(s.x) || 50, y: Number(s.y) || 50 };
            }
          } catch (e) { /* ignore */ }
        }
      } catch (e) { /* ignore */ }
      return null; // 云端模式以云端为准：无配置 = 默认背景
    }
    try { return JSON.parse(localStorage.getItem('fin_bg') || 'null'); } catch (e) { return null; }
  },
  async saveBanner(cfg) {
    const c = { img: (cfg && cfg.img) || '', x: cfg && cfg.x != null ? Number(cfg.x) : 50, y: cfg && cfg.y != null ? Number(cfg.y) : 50 };
    if (this.mode === 'supabase' && this.user) {
      try {
        const { error } = await this.sb.from('banners').upsert({
          user_id: this.user.id, img: c.img, pos_x: c.x, pos_y: c.y, updated_at: new Date().toISOString()
        }, { onConflict: 'user_id' });
        if (error) throw error;
        return true;
      } catch (e) {
        if (this._isTableErr(e)) {
          // 表尚未创建：过渡期写本地，保证功能可用
          try { localStorage.setItem('fin_bg', JSON.stringify(c)); } catch (e2) { /* ignore */ }
          return false;
        }
        console.warn('背景配置保存失败', e);
        return false;
      }
    }
    try { localStorage.setItem('fin_bg', JSON.stringify(c)); } catch (e) { /* ignore */ }
    return false;
  },

  /* ---------- 每页独立背景头图（map：page -> {img,x,y}） ----------
     本地 localStorage(fin_hero_v1) 为权威存储，并尽力把 JSON map 镜像到云端 banners 表的 img 列（不改动表结构）。
     兼容旧版单图：云端 banners.img 为 data URL 字符串、或本地 fin_bg 有值时，迁移到全部页面。 */
  async getHeroMap() {
    const readLocalMap = () => {
      try { const m = JSON.parse(localStorage.getItem('fin_hero_v1') || 'null'); return (m && typeof m === 'object') ? m : null; } catch (e) { return null; }
    };
    const norm = h => ({
      img: typeof h.img === 'string' ? h.img : '',
      x: h.x == null ? 50 : Number(h.x),
      y: h.y == null ? 50 : Number(h.y)
    });
    const localMap = readLocalMap();

    // 云端镜像：banners.img 里存的是整张 JSON map（不改表结构）；老数据是单张 data URL
    let cloudMap = null, legacy = null;
    if (this.mode === 'supabase' && this.user) {
      try {
        const { data, error } = await this.sb.from('banners').select('img, pos_x, pos_y').single();
        if (!error && data && typeof data.img === 'string' && data.img) {
          if (data.img[0] === '{') {
            try { const m = JSON.parse(data.img); if (m && typeof m === 'object') cloudMap = m; } catch (e2) { /* ignore */ }
          } else {
            legacy = { img: data.img, x: Number(data.pos_x) || 50, y: Number(data.pos_y) || 50 };
          }
        }
      } catch (e) { /* 网络/RLS 失败时按本机处理 */ }
    }
    if (!cloudMap && !legacy) {
      // 旧版本地单图（fin_bg）迁移
      try {
        const s = JSON.parse(localStorage.getItem('fin_bg') || 'null');
        if (s && typeof s === 'object' && s.img) legacy = { img: s.img, x: Number(s.x) || 50, y: Number(s.y) || 50 };
      } catch (e) { /* ignore */ }
    }
    if (!localMap && !cloudMap && !legacy) return null;

    // 逐页合并：本机有该页配置（含刻意清空）就尊重本机，否则用云端，
    // 这样换设备/换浏览器也能拿到云端图，同时不会把「已恢复默认」的页又顶回旧图
    const map = {};
    let cloudOnly = 0;
    HERO_PAGES.forEach(p => {
      const l = localMap && localMap[p];
      const c = cloudMap && cloudMap[p];
      if (l && typeof l === 'object') map[p] = norm(l);
      else if (c && typeof c === 'object') { map[p] = norm(c); cloudOnly++; }
      else if (legacy) map[p] = { img: legacy.img, x: legacy.x, y: legacy.y };
    });

    // 把只在云端存在的页面落回本机，下次离线/弱网也能直接出图
    if (cloudOnly > 0) {
      try { localStorage.setItem('fin_hero_v1', JSON.stringify(map)); } catch (e) { /* 配额不足就跳过 */ }
    }
    return map;
  },
  async saveHeroMap(map) {
    const safe = {};
    HERO_PAGES.forEach(p => {
      const h = (map && map[p]) || {};
      safe[p] = { img: typeof h.img === 'string' ? h.img : '', x: Number(h.x) || 50, y: Number(h.y) || 50 };
    });
    try { localStorage.setItem('fin_hero_v1', JSON.stringify(safe)); } catch (e) { this.lastHeroLocalErr = e; }
    if (this.mode === 'supabase' && this.user) {
      try {
        const { error } = await this.sb.from('banners').upsert({
          user_id: this.user.id,
          img: JSON.stringify(safe),
          pos_x: 50, pos_y: 50,
          updated_at: new Date().toISOString()
        }, { onConflict: 'user_id' });
        if (error) {
          // 不再静默吞掉：云端写失败时把原因带回上层，页面可提示「仅存本机」
          this.lastHeroCloudErr = error;
          console.warn('背景配置云端同步失败（已保留在本机）', error);
          return false;
        }
        this.lastHeroCloudErr = null;
        return true;
      } catch (e) {
        this.lastHeroCloudErr = e;
        console.warn('背景配置云端同步失败（已保留在本机）', e);
        return false;
      }
    }
    return false;
  },

  _dbErr(e) {
    const m = (e && e.message) || '保存失败';
    if (/row-level security/i.test(m)) return '权限不足（RLS），请检查 Supabase 安全策略';
    if (/Could not find the '.*' column/i.test(m)) return '云端数据表缺少字段，请到「设置」页重新执行建表 SQL 升级表结构';
    if (/Could not find the table/i.test(m) || (/relation/i.test(m) && /not exist/i.test(m))) return '数据表不存在，请先在「设置」中执行建表 SQL';
    if (/Failed to fetch|NetworkError/i.test(m)) return '网络不可用，保存失败';
    return m;
  },

  /* ---------- 实时同步 ---------- */
  _subscribeRealtime() {
    if (this.mode !== 'supabase' || this._realtimeOn) return;
    this._realtimeOn = true;
    const ch = this.sb.channel('fin-db-changes');
    // 只订阅高频变更、且直接决定当前视图的 3 张核心表：流水 / 预算 / 待办。
    // ledgers / categories / templates 变更频率极低（只有本机改设置时才动），
    // 而本机改完自己会 loadData 刷新，无需实时通道；
    // 去掉后每个客户端少 3 个订阅，也避免别的设备改分类时触发本机全表重载。
    ['records', 'budgets', 'bills'].forEach(t => {
      ch.on('postgres_changes', { event: '*', schema: 'public', table: t }, () => {
        // 自己刚写库（2.5s 内）的变更回声直接丢弃：保存流程本身已经本地更新过 UI，
        // 再来一轮全量 loadData 就是纯浪费（原来一次保存要拉两到三轮全表）
        if (Date.now() - (this._lastWriteAt || 0) < 2500) return;
        this._emitData();
      });
    });
    ch.subscribe();
  },

  /* ---------- 测试连接 ---------- */
  async testConnection() {
    if (this.mode !== 'supabase') return { ok: false, msg: '当前为本地模式，未连接 Supabase' };
    try {
      const { error } = await this.sb.from('ledgers').select('id').limit(1);
      if (error) {
        if (this._isTableErr(error)) {
          return { ok: true, msg: '连接成功（数据表尚未创建，请在 Supabase SQL Editor 执行建表 SQL）' };
        }
        return { ok: false, msg: this._dbErr(error) };
      }
      return { ok: true, msg: '连接成功，数据表可访问' };
    } catch (e) {
      return { ok: false, msg: '无法连接到 Supabase：' + (e.message || e) };
    }
  },

  /* ---------- 导出 / 导入 ---------- */
  async exportAll() {
    const [ledgers, categories, records, budgets, templates] = await Promise.all([
      this.list('ledgers'), this.list('categories'), this.list('records'), this.list('budgets'), this.list('templates')
    ]);
    let accounts = [];
    try { accounts = await this.listAccounts(); } catch (e) { accounts = []; }
    let reviews = [];
    try { reviews = await this.listReviews(); } catch (e) { reviews = []; }
    return { exported_at: new Date().toISOString(), mode: this.mode, ledgers, categories, records, budgets, templates, account_snapshots: accounts, stats_reviews: reviews };
  },

  async importAll(data, replace = false) {
    for (const table of ['ledgers', 'categories', 'records', 'budgets', 'templates']) {
      const rows = data[table] || [];
      if (replace) {
        const old = await this.list(table);
        for (const r of old) await this.remove(table, r.id);
      }
      for (const r of rows) {
        const row = { ...r };
        delete row.user_id; delete row.created_at;
        await this.insert(table, row);
      }
    }
    const accts = data.account_snapshots || [];
    if (accts.length) {
      if (replace) {
        for (const a of await this.listAccounts()) await this.removeAccount(a.id);
      }
      for (const r of accts) {
        const row = { ...r };
        delete row.id; delete row.user_id; delete row.created_at;
        await this.saveAccount(row);
      }
    }
    const reviews = data.stats_reviews || [];
    for (const r of reviews) {
      const row = { ...r };
      delete row.id; delete row.user_id; delete row.created_at;
      await this.saveReview(row);
    }
  }
};
